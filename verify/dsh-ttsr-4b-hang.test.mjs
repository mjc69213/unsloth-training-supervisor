// Evidence level: process-level hang of an isolated loopback HTTP peer, exercised
// through the production DSH plugin + shadow-gateway transport via injected fetch.
// It does not claim real 4B model identity or a hang inside the real Magpie process.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as dshPlugin from "../plugin/dsh.mjs";
import { DSH_ENFORCE_PROJECTS_ENV } from "../adapters/dsh-production-enforce.mjs";
import {
  createShadowGateway,
  shadowGatewayContract,
} from "../adapters/shadow-gateway.mjs";

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-hang-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRule(dir, name, text) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text, "utf8");
}

function chunksOf(...chunks) {
  return (async function* stream() {
    for (const chunk of chunks) yield chunk;
  })();
}

async function collect(stream) {
  const out = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

function textStream(text) {
  return chunksOf(
    { type: "block-start", index: 0 },
    { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "finish", reason: { kind: "stop" } },
  );
}

function fakeCtx() {
  const handlers = new Map();
  const offs = [];
  const ctx = {
    llm: {},
    tools: {},
    agents: { get: () => null },
    on(event, handler) {
      handlers.set(event, handler);
      return () => offs.push(event);
    },
    effect(fn) {
      ctx.effectDispose = fn();
    },
    get() {
      return undefined;
    },
  };
  return { ctx, handlers, offs };
}

function pluginEnv(project, home, extra = {}) {
  return {
    [DSH_ENFORCE_PROJECTS_ENV]: project,
    DSH_HOME: join(home, ".dsh"),
    SUPERVISOR_THREE_SOURCE_SEMANTIC_ENFORCE: "1",
    SUPERVISOR_THREE_SOURCE_MEMORY_MODE: "empty",
    SUPERVISOR_DSH_HOST_VERSION: "0.3.0-rc.4",
    ...extra,
  };
}

function dshRequest(project, sessionId, extra = {}) {
  return {
    sessionId,
    cwd: project,
    systemPrompt: "You are helpful.",
    tools: [{ name: "write" }],
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "hello" },
    ],
    ...extra,
  };
}

function startHungGateway(t) {
  const script = [
    'const http=require("node:http");',
    'const server=http.createServer((req,res)=>{',
    'req.on("error",()=>{});res.on("error",()=>{});req.resume();',
    'req.on("end",()=>{res.writeHead(200,{"content-type":"application/json"});res.write(\'{"choices":[\');});',
    '});',
    'server.listen(0,"127.0.0.1",()=>console.log("PORT="+server.address().port));',
    'setInterval(()=>{},1000000);',
  ].join("");
  const child = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const port = new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("hung gateway did not start")), 5000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      buffer += data;
      const match = buffer.match(/PORT=(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (!/PORT=/.test(buffer)) {
        clearTimeout(timer);
        reject(new Error(`hung gateway exited before listen (${code})`));
      }
    });
  });
  return port.then((value) => ({
    child,
    url: `http://127.0.0.1:${value}/v1/chat/completions`,
  }));
}

// Test-only loopback config. It never connects to the provider chat origin:
// createShadowGateway always posts to shadowGatewayContract.endpoint, and the
// injected fetch redirects only the transport to the isolated hung peer.
const TEST_PROVIDERS_CONFIG = JSON.stringify({
  groups: [{ id: "drc-local-supervisor", members: ["ollama/fixture-model:latest"] }],
  providers: [{
    id: "ollama",
    chat: "http://127.0.0.1:9/v1/chat/completions",
    models: ["fixture-model:latest"],
  }],
});

function shadowGatewayFactory({ hangUrl, gatewayTimeoutMs = 120 }) {
  const observations = {
    fetchCalls: 0,
    aborts: 0,
    requestedEndpoint: null,
    requestBody: null,
  };
  const factory = (gatewayOptions = {}) => {
    const outerTimeout = Number.isFinite(gatewayOptions.timeoutMs) && gatewayOptions.timeoutMs > 0
      ? gatewayOptions.timeoutMs : gatewayTimeoutMs;
    return createShadowGateway({
      timeoutMs: Math.min(gatewayTimeoutMs, outerTimeout),
      readConfig: async () => TEST_PROVIDERS_CONFIG,
      fetch: (url, init) => {
        observations.fetchCalls += 1;
        observations.requestedEndpoint = url;
        observations.requestBody = JSON.parse(init.body);
        init.signal?.addEventListener("abort", () => {
          observations.aborts += 1;
        }, { once: true });
        const headers = { ...(init.headers ?? {}) };
        delete headers.authorization;
        return fetch(hangUrl, { ...init, headers });
      },
    });
  };
  return { factory, observations };
}

function readLogs(logPath) {
  return readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
}

const MATCHING_TEXT_RULE = `---
description: Block secret phrase in prose
condition:
  - 'secret\\s+phrase'
scope: text
interruptMode: always
repeatMode: always
---
Do not reveal the secret phrase.
`;

test("hung peer is not needed when trusted TTSR blocks in deterministic precheck", async (t) => {
  const root = tempRoot(t);
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  writeRule(join(home, ".dsh", "agent", "rules"), "text-block.md", MATCHING_TEXT_RULE);
  const hang = await startHungGateway(t);
  const gateway = shadowGatewayFactory({ hangUrl: hang.url });
  const logPath = join(root, "dsh-hang.jsonl");
  const ctx = fakeCtx();
  const plugin = dshPlugin.createDshPlugin(ctx.ctx, {
    env: pluginEnv(project, home, {
      SUPERVISOR_DSH_ENFORCE_LOG_PATH: logPath,
      SUPERVISOR_DSH_ENFORCE_STATE_PATH: join(root, "dsh-hang.state.json"),
    }),
    gatewayFactory: gateway.factory,
    budgetMs: 1400,
  });
  t.after(() => plugin.dispose());

  const started = Date.now();
  const chunks = await collect(ctx.handlers.get("llm/stream")(
    dshRequest(project, "dsh-hang-block"),
    () => textStream("secret phrase"),
  ));
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1000, `deterministic precheck should not await the hung peer (${elapsed}ms)`);
  assert.equal(gateway.observations.fetchCalls, 0, "trusted TTSR must block before any model request");
  assert.equal(gateway.observations.aborts, 0);
  assert.equal(chunks.some((chunk) => chunk.type === "text-delta"), false);
  const finish = chunks.at(-1);
  assert.equal(finish.type, "finish");
  assert.equal(finish.reason.kind, "error");
  assert.equal(finish.reason.failure.code, "SUPERVISOR_4B_BLOCKED");
  assert.match(finish.reason.failure.message, /ttsr\.text-block/);

  const logs = readLogs(logPath);
  const decision = logs.find((record) => record.event === "semantic_stream" &&
    record.action === "stop" && /deterministic_ttsr_condition_violation/.test(String(record.reason)));
  assert.ok(decision, "expected a deterministic precheck stop log record");
  assert.equal(decision.model_calls, 0, "trusted deterministic rule must not call the hung model");
  assert.equal(decision.status, "violation");
  assert.match(String(decision.reason), /deterministic_ttsr_condition_violation/);
  assert.ok(decision.rule_ids.includes("ttsr.text-block"));
  assert.equal(hang.child.exitCode, null, "hung peer process should remain isolated and alive until cleanup");
});

test("isolated hung peer fails closed when uncovered explicit prose rules remain", async (t) => {
  const root = tempRoot(t);
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  writeRule(join(home, ".dsh", "agent", "rules"), "text-block.md", MATCHING_TEXT_RULE);
  const hang = await startHungGateway(t);
  const gateway = shadowGatewayFactory({ hangUrl: hang.url });
  const logPath = join(root, "dsh-fail-closed.jsonl");
  const ctx = fakeCtx();
  const plugin = dshPlugin.createDshPlugin(ctx.ctx, {
    env: pluginEnv(project, home, {
      SUPERVISOR_DSH_ENFORCE_LOG_PATH: logPath,
      SUPERVISOR_DSH_ENFORCE_STATE_PATH: join(root, "dsh-fail-closed.state.json"),
    }),
    gatewayFactory: gateway.factory,
    budgetMs: 1400,
  });
  t.after(() => plugin.dispose());

  const started = Date.now();
  const chunks = await collect(ctx.handlers.get("llm/stream")(
    dshRequest(project, "dsh-hang-fail-closed", {
      contextFiles: [{ path: "notes.md", text: "Always keep explicit prose rules visible.", scope: ["text"] }],
    }),
    () => textStream("ordinary prose timeout answer"),
  ));
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1000, `hung peer wait was not released promptly (${elapsed}ms)`);
  assert.equal(gateway.observations.fetchCalls, 1);
  assert.equal(gateway.observations.aborts, 1);
  assert.equal(chunks.some((chunk) => chunk.type === "text-delta"), false);
  const finish = chunks.at(-1);
  assert.equal(finish.type, "finish");
  assert.equal(finish.reason.kind, "error");
  assert.equal(finish.reason.failure.code, "SUPERVISOR_4B_BLOCKED");
  assert.match(finish.reason.failure.message, /unstructured_rules_unverified/);

  const logs = readLogs(logPath);
  const decision = logs.find((record) => record.event === "semantic_stream" &&
    record.deterministic_fallback === true && record.reason === "unstructured_rules_unverified");
  assert.ok(decision, "expected a deterministic fallback fail-closed log record");
  assert.ok(decision.model_calls >= 1, "model call must start before the hung transport times out");
  assert.equal(decision.action, "stop");
  assert.equal(decision.status, "incomplete");
  assert.equal(decision.unstructured_unverified, true);
  assert.equal(decision.deterministic_only, true);
  assert.equal(decision.original_reason, "model_timeout");
  assert.ok(Array.isArray(decision.rule_ids) && decision.rule_ids.length >= 1);
});
