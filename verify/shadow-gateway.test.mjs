// Local unit tests for adapters/shadow-gateway.mjs. All network I/O is
// injected via a fake fetch; no live chat inference, no training, no
// production config edits, no deployments. Uses WHATWG Response + ReadableStream
// so stalled/chunked/overflow paths are exercised against real stream
// semantics. Fixture shape is derived from the real
// ~/.config/magpie/providers.json on this host (read-only).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createShadowGateway, ShadowGatewayError, shadowGatewayContract } from "../adapters/shadow-gateway.mjs";

// Real production-shape fixture (member carries the :none selector per
// providers.json grammar observed on this host).
const NONE_FIXTURE = {
  providers: [
    {
      id: "ollama",
      name: "Ollama",
      chat: "http://127.0.0.1:11434/v1",
      models: ["qwen3.5:2b-supervisor-v2"],
    },
  ],
  groups: [
    { id: "drc-local-supervisor", members: ["ollama/qwen3.5:2b-supervisor-v2:none"], routing: "order", affinity: "off" },
  ],
};

function makeFixture(doc = NONE_FIXTURE) {
  const dir = mkdtempSync(join(tmpdir(), "shadow-gw-"));
  const file = join(dir, "providers.json");
  writeFileSync(file, JSON.stringify(doc));
  return { dir, file };
}

function readConfigFrom(file) {
  return async () => readFileSync(file, "utf8");
}

function okBody(content = '{"ok":true}') {
  return {
    id: "shadow-test",
    object: "chat.completion",
    model: shadowGatewayContract.group,
    system_fingerprint: shadowGatewayContract.ollamaFingerprint,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
  };
}

function streamResponse(text, { status = 200, headers = {}, chunks = 1 } = {}) {
  const enc = new TextEncoder();
  const bytes = enc.encode(text);
  const size = Math.ceil(bytes.length / chunks);
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (i >= chunks) { controller.close(); return; }
      controller.enqueue(bytes.subarray(i * size, Math.min(bytes.length, (i + 1) * size)));
      i += 1;
    },
  });
  return new Response(body, { status, headers: { "content-type": "application/json", ...headers } });
}

// Real fetch wires the request signal to error the response body stream,
// which makes reader.read() reject with AbortError. The fake fetch here must
// emulate that: when the adapter's AbortController fires, error the stream
// (works even while locked by a reader).
function abortableResponse(executor, signal) {
  let controllerRef;
  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
      executor.start?.(controller);
    },
    pull(c) { return executor.pull?.(c); },
  });
  signal.addEventListener("abort", () => {
    try {
      const err = new Error("aborted"); err.name = "AbortError";
      controllerRef.error(err);
    } catch { /* already closed/errored */ }
  });
  return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
}

test("contract pins the fixed loopback group, endpoint, Ollama fingerprint", () => {
  assert.equal(shadowGatewayContract.group, "group/drc-local-supervisor");
  assert.equal(shadowGatewayContract.endpoint, "http://127.0.0.1:3425/v1/chat/completions");
  assert.equal(shadowGatewayContract.ollamaFingerprint, "fp_ollama");
});

test("per-dispatch preflight rejects bad config shapes and non-none selectors", async () => {
  const cases = [
    { providers: [], groups: [] },
    { providers: NONE_FIXTURE.providers, groups: [{ id: "drc-local-supervisor", members: ["ollama/a:none", "ollama/b:none"] }] },
    { providers: NONE_FIXTURE.providers, groups: [{ id: "drc-local-supervisor", members: ["openai/gpt:none"] }] },
    { providers: [{ id: "ollama", chat: "http://127.0.0.1:11434/v1", models: [] }], groups: NONE_FIXTURE.groups },
    { providers: [{ id: "ollama", chat: "http://example.com/v1", models: ["qwen3.5:2b-supervisor-v2"] }], groups: NONE_FIXTURE.groups },
    // Production :low selector is rejected: we force reasoning_effort=none.
    { providers: NONE_FIXTURE.providers, groups: [{ id: "drc-local-supervisor", members: ["ollama/qwen3.5:2b-supervisor-v2:low"] }] },
    // Account override must also stay loopback.
    {
      providers: [{ id: "ollama", chat: "http://127.0.0.1:11434/v1", models: ["qwen3.5:2b-supervisor-v2"], accounts: [{ chat: "http://example.com/v1" }] }],
      groups: NONE_FIXTURE.groups,
    },
  ];
  for (const doc of cases) {
    const fx = makeFixture(doc);
    const request = createShadowGateway({
      readConfig: readConfigFrom(fx.file),
      fetch: async () => streamResponse("{}"),
    });
    await assert.rejects(
      () => request({ messages: [{ role: "user", content: "x" }] }),
      (err) => err instanceof ShadowGatewayError && err.code === "preflight_failed",
    );
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("routes POST to the fixed endpoint with reasoning_effort none and json_object", async () => {
  const fx = makeFixture();
  const seen = [];
  const request = createShadowGateway({
    readConfig: readConfigFrom(fx.file),
    fetch: async (url, init) => {
      seen.push({ url: String(url), init });
      return streamResponse(JSON.stringify(okBody()));
    },
  });
  const out = await request({ group: shadowGatewayContract.group, messages: [{ role: "user", content: "ping" }] });
  assert.equal(out, '{"ok":true}');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, shadowGatewayContract.endpoint);
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].init.redirect, "error");
  const sent = JSON.parse(seen[0].init.body);
  assert.equal(sent.model, shadowGatewayContract.group);
  assert.equal(sent.reasoning_effort, "none");
  assert.deepEqual(sent.response_format, { type: "json_object" });
  assert.equal(sent.stream, false);
  assert.equal(sent.temperature, 0);
  assert.doesNotMatch(seen[0].init.body, /llama|qwen|deepseek|gemma|mistral/i);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("honors MAGPIE_GATEWAY_KEY env without logging it", async () => {
  const fx = makeFixture();
  const old = process.env.MAGPIE_GATEWAY_KEY;
  process.env.MAGPIE_GATEWAY_KEY = "test-key-do-not-log";
  try {
    let auth = null;
    const request = createShadowGateway({
      readConfig: readConfigFrom(fx.file),
      fetch: async (_u, init) => { auth = init.headers.authorization; return streamResponse(JSON.stringify(okBody())); },
    });
    await request({ messages: [{ role: "user", content: "x" }] });
    assert.equal(auth, "Bearer test-key-do-not-log");
  } finally {
    if (old === undefined) delete process.env.MAGPIE_GATEWAY_KEY;
    else process.env.MAGPIE_GATEWAY_KEY = old;
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("rejects a caller-supplied group drift before dispatch", async () => {
  const fx = makeFixture();
  let calls = 0;
  const request = createShadowGateway({
    readConfig: readConfigFrom(fx.file),
    fetch: async () => { calls += 1; return streamResponse(JSON.stringify(okBody())); },
  });
  await assert.rejects(
    () => request({ group: "group/some-other", messages: [{ role: "user", content: "x" }] }),
    (err) => err instanceof ShadowGatewayError && err.code === "group_mismatch",
  );
  assert.equal(calls, 0);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("does not retry on HTTP error and cancels body without awaiting", async () => {
  const fx = makeFixture();
  let calls = 0;
  const request = createShadowGateway({
    readConfig: readConfigFrom(fx.file),
    fetch: async () => { calls += 1; return streamResponse("", { status: 503 }); },
  });
  await assert.rejects(
    () => request({ messages: [{ role: "user", content: "x" }] }),
    (err) => err instanceof ShadowGatewayError && err.code === "http_status",
  );
  assert.equal(calls, 1);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("maps fetch rejection to transport_error and releases timer (regression)", async () => {
  const fx = makeFixture();
  let calls = 0;
  const request = createShadowGateway({
    readConfig: readConfigFrom(fx.file),
    timeoutMs: 30_000,
    fetch: async () => { calls += 1; throw new Error("connection refused"); },
  });
  const start = performance.now();
  await assert.rejects(
    () => request({ messages: [{ role: "user", content: "x" }] }),
    (err) => err instanceof ShadowGatewayError && err.code === "transport_error",
  );
  const elapsed = performance.now() - start;
  assert.equal(calls, 1);
  assert.ok(elapsed < 2_000, `fetch-reject path leaked a 30s timer (elapsed=${elapsed.toFixed(0)}ms)`);
  rmSync(fx.dir, { recursive: true, force: true });
});

test("enforces Ollama identity markers and X-Magpie-Model header cross-check", async () => {
  const fx = makeFixture();
  const request = (extra) => createShadowGateway({ readConfig: readConfigFrom(fx.file), ...extra });
  const expectedMember = "ollama/qwen3.5:2b-supervisor-v2:none";
  const cases = [
    { body: { ...okBody(), system_fingerprint: "fp_other" }, code: "identity_mismatch" },
    { body: { ...okBody(), model: "ollama/qwen" }, code: "identity_mismatch" },
    { body: { ...okBody(), choices: [] }, code: "invalid_response" },
    { body: "not-json", code: "invalid_response" },
    { body: okBody(), headers: { "x-magpie-model": "ollama/some-other:none" }, code: "identity_mismatch" },
  ];
  for (const c of cases) {
    const req = request({ fetch: async () => streamResponse(typeof c.body === "string" ? c.body : JSON.stringify(c.body), { headers: c.headers ?? {} }) });
    await assert.rejects(
      () => req({ messages: [{ role: "user", content: "x" }] }),
      (err) => err instanceof ShadowGatewayError && err.code === c.code,
    );
  }
  const okReq = request({
    fetch: async () => streamResponse(JSON.stringify(okBody()), { headers: { "x-magpie-model": expectedMember } }),
  });
  assert.equal(await okReq({ messages: [{ role: "user", content: "x" }] }), '{"ok":true}');
  rmSync(fx.dir, { recursive: true, force: true });
});

test("bounded body overflow is rejected mid-chunked stream without awaiting cancel", async () => {
  const fx = makeFixture();
  const payload = JSON.stringify(okBody("x".repeat(4096)));
  const request = createShadowGateway({
    readConfig: readConfigFrom(fx.file),
    maxBodyBytes: 512,
    fetch: async () => streamResponse(payload, { chunks: 8 }),
  });
  await assert.rejects(
    () => request({ messages: [{ role: "user", content: "x" }] }),
    (err) => err instanceof ShadowGatewayError && err.code === "response_too_large",
  );
  rmSync(fx.dir, { recursive: true, force: true });
});

test("timer aborts a stalled body read (not just headers)", async () => {
  const fx = makeFixture();
  const request = createShadowGateway({
    readConfig: readConfigFrom(fx.file),
    timeoutMs: 50,
    fetch: async (_url, init) => abortableResponse({
      start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
    }, init.signal),
  });
  await assert.rejects(
    () => request({ messages: [{ role: "user", content: "x" }] }),
    (err) => err instanceof ShadowGatewayError && err.code === "timeout",
  );
  rmSync(fx.dir, { recursive: true, force: true });
});

test("caller signal abort cancels mid body read", async () => {
  const fx = makeFixture();
  const controller = new AbortController();
  let released = false;
  const request = createShadowGateway({
    readConfig: readConfigFrom(fx.file),
    fetch: async (_url, init) => abortableResponse({
      async start(_inner) {
        await new Promise((r) => setTimeout(r, 120));
        released = true;
      },
      pull() { /* never enqueues; abort should stop us */ },
    }, init.signal),
  });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(
    () => request({ messages: [{ role: "user", content: "x" }], signal: controller.signal }),
    (err) => err instanceof ShadowGatewayError && err.code === "aborted",
  );
  assert.equal(released, false, "body read should not have continued past abort");
  rmSync(fx.dir, { recursive: true, force: true });
});

test("aborts if parent signal fires during deferred preflight read", async () => {
  const fx = makeFixture();
  const controller = new AbortController();
  const deferredReadConfig = () => new Promise((resolve) => {
    setTimeout(() => { controller.abort(); resolve(readFileSync(fx.file, "utf8")); }, 30);
  });
  const request = createShadowGateway({
    readConfig: deferredReadConfig,
    fetch: async () => { throw new Error("fetch should not have been called"); },
  });
  await assert.rejects(
    () => request({ messages: [{ role: "user", content: "x" }], signal: controller.signal }),
    (err) => err instanceof ShadowGatewayError && err.code === "aborted",
  );
  rmSync(fx.dir, { recursive: true, force: true });
});

test("rejects structurally invalid request shapes", async () => {
  const fx = makeFixture();
  const request = createShadowGateway({
    readConfig: readConfigFrom(fx.file),
    fetch: async () => streamResponse(JSON.stringify(okBody())),
  });
  await assert.rejects(
    () => request({ messages: [] }),
    (err) => err instanceof ShadowGatewayError && err.code === "invalid_request",
  );
  await assert.rejects(
    () => request({ messages: "not-an-array" }),
    (err) => err instanceof ShadowGatewayError && err.code === "invalid_request",
  );
  const early = new AbortController(); early.abort();
  await assert.rejects(
    () => request({ messages: [{ role: "user", content: "x" }], signal: early.signal }),
    (err) => err instanceof ShadowGatewayError && err.code === "aborted",
  );
  rmSync(fx.dir, { recursive: true, force: true });
});
