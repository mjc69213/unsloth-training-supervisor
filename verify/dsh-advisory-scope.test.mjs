import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDshStreamFilter, requestTextOf } from "../adapters/dsh-stream-filter.mjs";
import { createDshPlugin } from "../plugin/dsh.mjs";

const request = { sessionId: "scope-test", messages: [{ role: "user", content: "check" }] };

test("supervisor reminders do not replace the original user request", () => {
  const messages = [
    { role: "user", content: "original request" },
    { role: "user", content: "Runtime context\n[supervisor-reminder: correction] Revise your response." },
  ];
  assert.equal(requestTextOf({ messages }), "original request");
});

async function collect(stream) {
  const result = [];
  for await (const chunk of stream) result.push(chunk);
  return result;
}

test("DSH supervisor does not inspect or block tool calls", async () => {
  let checks = 0;
  const coordinator = {
    beginInteraction() {}, finishInteraction() {},
    async checkCheckpoint() { return { action: "allow", status: "clean" }; },
    async preflightToolCall() { checks++; throw new Error("must not be called"); },
  };
  const gate = {
    beforeAttempt() { return { allow: true }; },
    beforeRelease() { return { allow: false, reason: "rule_snapshot_missing" }; },
    finishInteraction() {},
  };
  const filter = createDshStreamFilter({ coordinator, gate, upstreamFactory: () => (async function* () {
    yield { type: "block-start", index: 0, blockType: "tool-call" };
    yield { type: "block-end", index: 0, block: { type: "tool-call", id: "call-1", name: "pwsh", arguments: '{"command":"Get-Date"}' } };
    yield { type: "finish", reason: { kind: "tool-calls" } };
  })() });
  const result = await collect(filter({ id: "model" }, request, {}));
  assert.equal(checks, 0);
  assert.equal(result.at(-1).reason.kind, "tool-calls");
  assert.equal(result.some((chunk) => chunk.block?.type === "tool-call"), true);
});

test("DSH supervisor does not review reasoning blocks as public replies", async () => {
  let checks = 0;
  const coordinator = {
    beginInteraction() {}, finishInteraction() {},
    async checkCheckpoint() { checks++; return { action: "stop", status: "violation" }; },
  };
  const filter = createDshStreamFilter({ coordinator, upstreamFactory: () => (async function* () {
    yield { type: "block-start", index: 0, blockType: "reasoning" };
    yield { type: "reasoning-delta", index: 0, text: "example" };
    yield { type: "block-end", index: 0, block: { type: "reasoning", text: "example" } };
    yield { type: "finish", reason: { kind: "stop" } };
  })() });
  const result = await collect(filter({ id: "model" }, request, {}));
  assert.equal(checks, 0);
  assert.equal(result.at(-1).reason.kind, "stop");
});

test("DSH supervisor passes pre-execution to native middleware", async () => {
  const handlers = new Map();
  const ctx = { llm: {}, tools: {}, agents: {}, on(event, fn) { handlers.set(event, fn); } };
  const plugin = createDshPlugin(ctx, { env: { SUPERVISOR_DSH_ENFORCE_PROJECTS: "*" } });
  let nextCalled = false;
  const result = await handlers.get("tools/pre-execute")({ name: "pwsh" }, () => {
    nextCalled = true;
    return { kind: "deny", reason: "native denial" };
  });
  assert.equal(nextCalled, true);
  assert.deepEqual(result, { kind: "deny", reason: "native denial" });
  plugin.dispose();
});

test("correction context is declared as required literal runtime context", () => {
  let registered;
  let disposed = false;
  const ctx = {
    llm: {}, tools: {}, agents: {},
    systemPrompt: { context(value) { registered = value; return () => { disposed = true; }; } },
    on() {},
  };
  const plugin = createDshPlugin(ctx, { env: {} });
  assert.equal(registered.name, "supervisor-correction");
  assert.equal(registered.required, true);
  assert.equal(registered.interpolate, false);
  assert.equal(registered.text({ session: { id: "unrelated-session" } }), "");
  plugin.dispose();
  assert.equal(disposed, true);
});

test("DSH records missing snapshot without ending a checked reply", async () => {
  const logs = [];
  const coordinator = {
    beginInteraction() {}, finishInteraction() {},
    async checkCheckpoint() { return { action: "allow", status: "clean" }; },
    async preflightToolCall() { throw new Error("unexpected"); },
  };
  const gate = {
    beforeAttempt() { return { allow: true }; },
    beforeRelease() { return { allow: false, reason: "rule_snapshot_missing" }; },
    finishInteraction() {},
  };
  const filter = createDshStreamFilter({ coordinator, gate, log: (event, data) => logs.push({ event, ...data }), upstreamFactory: () => (async function* () {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "checked" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "checked" } };
    yield { type: "finish", reason: { kind: "stop" } };
  })() });
  const result = await collect(filter({ id: "model" }, request, {}));
  assert.equal(result.at(-1).reason.kind, "stop");
  assert.ok(logs.some((item) => item.reason === "rule_snapshot_missing" && item.status === "degraded"));
});

test("DSH records unavailable review without terminating the response", async () => {
  const coordinator = {
    beginInteraction() {}, finishInteraction() {},
    async checkCheckpoint() { return { action: "stop", status: "incomplete", incomplete: true, reason: "unstructured_rules_unverified", ruleIds: ["unverified.rule"] }; },
    async preflightToolCall() { throw new Error("unexpected"); },
  };
  const gate = {
    beforeAttempt() { return { allow: false, reason: "hook_handshake_missing" }; },
    beforeRelease() { return { allow: false, reason: "rule_snapshot_missing" }; },
    finishInteraction() {},
  };
  const filter = createDshStreamFilter({ coordinator, gate, upstreamFactory: () => (async function* () {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "response" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "response" } };
    yield { type: "finish", reason: { kind: "stop" } };
  })() });
  const result = await collect(filter({ id: "model" }, request, {}));
  assert.equal(result.at(-1).reason.kind, "stop");
  assert.equal(result.some((chunk) => chunk.text === "response"), true);
});

test("interleaved tool call does not release unchecked response text", async () => {
  let checked = false;
  const corrections = [];
  const coordinator = {
    beginInteraction() {}, finishInteraction() {},
    async checkCheckpoint() { checked = true; return { action: "stop", status: "violation", reason: "revise", ruleIds: ["test.rule"] }; },
    async preflightToolCall() { throw new Error("unexpected"); },
  };
  const filter = createDshStreamFilter({ coordinator, onStreamViolation: (record) => corrections.push(record), upstreamFactory: () => (async function* () {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "unchecked" };
    yield { type: "block-start", index: 1, blockType: "tool-call" };
    yield { type: "block-end", index: 1, block: { type: "tool-call", id: "call-1", name: "pwsh", arguments: '{"command":"Get-Date"}' } };
    yield { type: "block-end", index: 0, block: { type: "text", text: "unchecked" } };
    yield { type: "finish", reason: { kind: "stop" } };
  })() });
  const result = await collect(filter({ id: "model" }, request, {}));
  assert.equal(checked, true);
  assert.equal(result.some((chunk) => chunk.text === "unchecked"), false);
  assert.equal(result.at(-1).reason.failure.code, "SUPERVISOR_4B_BLOCKED");
  assert.deepEqual(corrections[0].ruleIds, ["test.rule"]);
});

test("exhausted review recovery records degradation and allows progress", async () => {
  const logs = [];
  const coordinator = {
    beginInteraction() {}, finishInteraction() {},
    async checkCheckpoint() { return { action: "retry", status: "violation", reason: "revise", ruleIds: ["test.rule"] }; },
    async preflightToolCall() { throw new Error("unexpected"); },
  };
  const filter = createDshStreamFilter({ coordinator, log: (event, data) => logs.push({ event, ...data }),
    onStreamViolation: () => false,
    upstreamFactory: () => (async function* () {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: "response" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "response" } };
      yield { type: "finish", reason: { kind: "stop" } };
    })(),
  });
  const result = await collect(filter({ id: "model" }, request, {}));
  assert.equal(result.at(-1).reason.kind, "stop");
  assert.ok(logs.some((item) => item.reason === "review_recovery_unavailable" && item.status === "degraded"));
});

test("malformed review decisions are logged without stopping the task", async () => {
  const logs = [];
  const coordinator = {
    beginInteraction() {}, finishInteraction() {},
    async checkCheckpoint() { return { status: "error" }; },
  };
  const filter = createDshStreamFilter({ coordinator, log: (event, data) => logs.push({ event, ...data }),
    upstreamFactory: () => (async function* () {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: "response" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "response" } };
      yield { type: "finish", reason: { kind: "stop" } };
    })(),
  });
  const result = await collect(filter({ id: "model" }, request, {}));
  assert.equal(result.at(-1).reason.kind, "stop");
  assert.ok(logs.some((item) => item.reason === "review_decision_unavailable"));
});

test("successful response reports its own session for correction cleanup", async () => {
  const successes = [];
  const coordinator = {
    beginInteraction() {}, finishInteraction() {},
    async checkCheckpoint() { return { action: "allow", status: "clean" }; },
  };
  const filter = createDshStreamFilter({ coordinator, onStreamSuccess: (value) => successes.push(value),
    upstreamFactory: () => (async function* () {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: "response" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "response" } };
      yield { type: "finish", reason: { kind: "stop" } };
    })(),
  });
  await collect(filter({ id: "model" }, request, {}));
  assert.equal(successes.length, 1);
  assert.equal(successes[0].sessionId, request.sessionId);
  assert.match(successes[0].reviewTurnId, /^interaction-/);
});

test("upstream failure does not report a successful response", async () => {
  const successes = [];
  const coordinator = {
    beginInteraction() {}, finishInteraction() {},
    async checkCheckpoint() { return { action: "allow", status: "clean" }; },
  };
  const filter = createDshStreamFilter({ coordinator, onStreamSuccess: (value) => successes.push(value),
    upstreamFactory: () => (async function* () {
      yield { type: "finish", reason: { kind: "error", failure: { code: "TRANSPORT", message: "connection failed" } } };
    })(),
  });
  const result = await collect(filter({ id: "model" }, request, {}));
  assert.equal(result.at(-1).reason.failure.code, "TRANSPORT");
  assert.deepEqual(successes, []);
});

test("same-step retry refreshes per-session correction context", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-retry-context-"));
  const handlers = new Map();
  let contextProvider;
  const ctx = {
    llm: {}, tools: {}, agents: { get: () => null },
    systemPrompt: { context(value) { contextProvider = value; return () => {}; } },
    on(event, fn) { handlers.set(event, fn); },
  };
  const plugin = createDshPlugin(ctx, {
    env: {
      SUPERVISOR_DSH_ENFORCE_PROJECTS: dir,
      SUPERVISOR_THREE_SOURCE_SEMANTIC_ENFORCE: "1",
      SUPERVISOR_THREE_SOURCE_TEST_EMPTY: "1",
      SUPERVISOR_THREE_SOURCE_MEMORY_MODE: "empty",
      SUPERVISOR_DSH_ENFORCE_LOG_PATH: join(dir, "dsh.jsonl"),
      SUPERVISOR_DSH_ENFORCE_STATE_PATH: join(dir, "dsh.state.json"),
    },
    makeStreamFilter(options) {
      return createDshStreamFilter({
        ...options,
        coordinator: {
          ...options.coordinator,
          async checkCheckpoint() {
            return {
              action: "stop",
              status: "violation",
              reason: "semantic_violation_detected",
              ruleIds: ["test.rule"],
              reminder: "Revise {{literal}}",
            };
          },
        },
      });
    },
  });
  try {
    const req = {
      sessionId: "retry-session",
      cwd: dir,
      messages: [{ role: "user", content: "check" }],
    };
    const output = await collect(handlers.get("llm/stream")(req, () => (async function* () {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: "bad reply" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "bad reply" } };
      yield { type: "finish", reason: { kind: "stop" } };
    })()));
    assert.equal(output.at(-1).reason.failure.code, "SUPERVISOR_4B_BLOCKED");
    const action = await handlers.get("agent/request-error")(
      { agent: { id: "retry-session" }, failure: { code: "SUPERVISOR_4B_BLOCKED" } },
      async () => undefined,
    );
    assert.deepEqual(action, { kind: "retry" });
    assert.equal(contextProvider.interpolate, false);
    assert.match(contextProvider.text({ session: { id: "retry-session" } }), /Revise \{\{literal\}\}/);
    assert.equal(contextProvider.text({ session: { id: "other-session" } }), "");
  } finally {
    plugin.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
