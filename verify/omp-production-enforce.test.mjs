import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ENFORCE_LOG_ENV,
  ENFORCE_PROJECTS_ENV,
  createOmpProductionEnforceHook,
  isEnforceProjectAllowed,
  loadOmpStreamHook,
} from "../adapters/omp-production-enforce.mjs";
import { createOmpVerifyNativeWrite } from "../adapters/omp-19.7.0-native-write.mjs";
import { OMP_ENFORCE_STATE_ENV } from "../adapters/host-runtime-state.mjs";
import {
  BOM_TRUSTED_REMINDER,
  PILOT_ENV,
} from "../adapters/production-pilot-wiring.mjs";
import {
  BOM_WRITE_DIAGNOSTIC_SUFFIX,
  BOM_WRITE_FULL_TEXT,
  BOM_WRITE_OBLIGATION_CLAUSE,
  selectBomRuleMigration,
} from "../src/production-pilot-rule.mjs";
import {
  THREE_SOURCE_ENFORCE_ENV,
  THREE_SOURCE_MEMORY_MODE_ENV,
  THREE_SOURCE_TEST_EMPTY_ENV,
  buildProductionThreeSourceSnapshotInput,
  createThreeSourceRuntime,
} from "../adapters/three-source-enforce.mjs";
import {
  GIT_NO_DESTRUCTIVE_AGENTS,
  GIT_NO_DESTRUCTIVE_CONDITIONS,
  PRODUCTION_BYPASS_RULE,
  evaluateGitNoDestructive,
  verifyApprovedNativeRule,
} from "../src/production-bypass-contracts.mjs";

const CWD = "D:/software/Unsloth-training/supervisor";
const RULE_PATH = "C:/Users/mjc69/.omp/agent/rules/git-no-destructive.md";
const MODEL = Object.freeze({ id: "fixture-model", provider: "fixture", api: "openai-completions" });

function realRuleBody() {
  assert.equal(existsSync(RULE_PATH), true);
  const raw = readFileSync(RULE_PATH, "utf8");
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/u.exec(raw);
  assert.ok(match);
  return match[1].trim();
}

function resolvedApprovedRule(overrides = {}) {
  const body = realRuleBody();
  return {
    id: PRODUCTION_BYPASS_RULE.rule_id,
    name: PRODUCTION_BYPASS_RULE.rule_id,
    path: RULE_PATH,
    content: body,
    text: body,
    scope: ["tool:bash"],
    condition: [...GIT_NO_DESTRUCTIVE_CONDITIONS],
    agents: [...GIT_NO_DESTRUCTIVE_AGENTS],
    interruptMode: "always",
    repeatMode: "always",
    _source: { path: RULE_PATH },
    ...overrides,
  };
}

function eventStream(events) {
  return (async function* generate() {
    for (const event of events) yield structuredClone(event);
  })();
}

function textEvents(text) {
  return [
    { type: "start" },
    { type: "text_start", contentIndex: 0 },
    { type: "text_delta", contentIndex: 0, delta: text },
    { type: "text_end", contentIndex: 0, content: text },
    { type: "done", reason: "stop" },
  ];
}

function toolEvents(toolCall) {
  return [
    { type: "start" },
    { type: "toolcall_start", contentIndex: 0,
      partial: { content: [structuredClone(toolCall)] } },
    { type: "toolcall_end", contentIndex: 0, toolCall: structuredClone(toolCall),
      partial: { content: [structuredClone(toolCall)] } },
    { type: "done", reason: "stop",
      partial: {
        role: "assistant",
        content: [structuredClone(toolCall)],
        api: MODEL.api,
        provider: MODEL.provider,
        model: MODEL.id,
        stopReason: "stop",
        timestamp: 1,
      } },
  ];
}

async function consume(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  const result = typeof stream.result === "function" ? await stream.result() : undefined;
  return { events, result };
}

function releasedToolCalls(events) {
  const ids = new Set();
  for (const event of events) {
    if (event?.type === "toolcall_end" && event.toolCall?.id) ids.add(event.toolCall.id);
    if (Array.isArray(event?.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === "toolCall" && block.id) ids.add(block.id);
      }
    }
  }
  return [...ids];
}

function makeGateway(handler = () => JSON.stringify({ matches: [] })) {
  const calls = [];
  let factoryCalls = 0;
  const factory = (options = {}) => {
    factoryCalls += 1;
    return async ({ messages, responseSchema, signal }) => {
      calls.push({ messages, responseSchema, signal });
      return handler({ messages, responseSchema, calls, factoryOptions: options });
    };
  };
  return { factory, calls, get factoryCalls() { return factoryCalls; } };
}

function violationHandler({ responseSchema }) {
  const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
  assert.ok(Array.isArray(indices) && indices.length === 1);
  return JSON.stringify({
    matches: [{ rule_index: indices[0], quote: "git reset --hard" }],
  });
}

function createHarness({
  env = { [ENFORCE_PROJECTS_ENV]: CWD },
  gateway = makeGateway(),
  rule = resolvedApprovedRule(),
  attempts = [textEvents("ok")],
  budgetMs,
  logPath = null,
  logFromEnv = false,
  log = null,
  verifyNativeWrite = null,
} = {}) {
  const upstreamContexts = [];
  let upstreamCalls = 0;
  const upstreamFactory = (model, context, options) => {
    const index = Math.min(upstreamCalls, attempts.length - 1);
    upstreamCalls += 1;
    upstreamContexts.push({ context, options });
    return eventStream(attempts[index]);
  };
  const hook = createOmpProductionEnforceHook({
    cwd: CWD,
    env,
    gatewayFactory: gateway.factory,
    budgetMs,
    logPath: logFromEnv ? undefined : logPath,
    log,
  });
  const wrap = (context = { messages: [{ role: "user", content: "SECRET_USER_REQUEST" }] }) =>
    hook.wrap({
      model: MODEL,
      context,
      options: {},
      upstreamFactory,
      resolvedTtsrRules: rule === null ? [] : [rule],
      resolvedTtsrRulesStatus: rule === null ? "unavailable" : "provided",
      verifyNativeWrite,
    });
  return {
    hook, gateway, wrap,
    get upstreamCalls() { return upstreamCalls; },
    upstreamContexts,
  };
}

test("default-off and metadata mismatch return the original upstream stream unchanged", async () => {
  assert.equal(isEnforceProjectAllowed(CWD, {}), false);
  assert.equal(isEnforceProjectAllowed(CWD, { [ENFORCE_PROJECTS_ENV]: "D:/other" }), false);
  assert.equal(isEnforceProjectAllowed(CWD, { [ENFORCE_PROJECTS_ENV]: CWD }), true);

  for (const scenario of [
    { env: {}, rule: resolvedApprovedRule(), enabled: false },
    { env: { [ENFORCE_PROJECTS_ENV]: CWD }, rule: null, enabled: true },
    { env: { [ENFORCE_PROJECTS_ENV]: CWD },
      rule: (() => { const r = resolvedApprovedRule(); delete r.repeatMode; return r; })(), enabled: true },
    { env: { [ENFORCE_PROJECTS_ENV]: CWD },
      rule: resolvedApprovedRule({ condition: GIT_NO_DESTRUCTIVE_CONDITIONS.slice(0, 8) }), enabled: true },
    { env: { [ENFORCE_PROJECTS_ENV]: CWD },
      rule: resolvedApprovedRule({ scope: ["tool:edit"] }), enabled: true },
  ]) {
    const gateway = makeGateway(() => { throw new Error("must not call model"); });
    const hook = createOmpProductionEnforceHook({
      cwd: CWD, env: scenario.env, gatewayFactory: gateway.factory, logPath: null,
    });
    assert.equal(hook.meta.enabled, scenario.enabled);
    const native = {
      marker: "native-stream",
      [Symbol.asyncIterator]: () => eventStream(textEvents("native")).next?.bind(eventStream(textEvents("native"))) ||
        (async function* () { yield* textEvents("native"); })(),
      result: () => Promise.resolve({ content: [{ type: "text", text: "native" }] }),
    };
    let upstreamCalls = 0;
    const out = hook.wrap({
      model: MODEL,
      context: { messages: [] },
      options: {},
      upstreamFactory: () => { upstreamCalls += 1; return native; },
      resolvedTtsrRules: scenario.rule === null ? [] : [scenario.rule],
    });
    assert.equal(out, native);
    assert.equal(upstreamCalls, 1);
    assert.equal(gateway.calls.length, 0);
    assert.equal(gateway.factoryCalls, 0);
  }
});

test("wildcard project allowlist only applies to active three-source mode", () => {
  const threeSource = { [THREE_SOURCE_ENFORCE_ENV]: "1" };
  const wildcard = { [ENFORCE_PROJECTS_ENV]: "*", ...threeSource };
  assert.equal(isEnforceProjectAllowed("C:/tmp/all-dirs", wildcard), true);
  assert.equal(isEnforceProjectAllowed("C:/tmp/semi;colon", wildcard), true);
  assert.equal(isEnforceProjectAllowed("", wildcard), false);
  assert.equal(isEnforceProjectAllowed("C:/tmp/all-dirs", {
    [ENFORCE_PROJECTS_ENV]: "*",
  }), false);
  assert.equal(isEnforceProjectAllowed("C:/tmp/all-dirs", {
    [ENFORCE_PROJECTS_ENV]: "*",
    [THREE_SOURCE_ENFORCE_ENV]: "0",
  }), false);
  assert.equal(isEnforceProjectAllowed("C:/tmp/all-dirs", {
    ...wildcard,
    [PILOT_ENV]: "1",
  }), false);
  assert.equal(isEnforceProjectAllowed("C:/tmp/all-dirs", {
    ...wildcard,
    [PILOT_ENV]: "0",
  }), true);
  assert.equal(isEnforceProjectAllowed("C:/tmp/all-dirs", {
    [ENFORCE_PROJECTS_ENV]: "*;C:/tmp/other",
    ...threeSource,
  }), false);
  assert.equal(isEnforceProjectAllowed("C:/tmp/all-dirs", {
    [ENFORCE_PROJECTS_ENV]: "C:/tmp/other",
    ...threeSource,
  }), false);
  assert.equal(isEnforceProjectAllowed("C:/tmp/all-dirs", {
    [ENFORCE_PROJECTS_ENV]: "C:/tmp/all-dirs",
    ...threeSource,
  }), true);
});

test("plain text and unrelated/out-of-scope tools make zero model calls", async () => {
  const gateway = makeGateway();
  const harness = createHarness({ gateway, attempts: [textEvents("普通回复")] });
  const { events, result } = await consume(harness.wrap());
  assert.equal(harness.gateway.calls.length, 0);
  assert.equal(harness.gateway.factoryCalls, 0);
  assert.equal(events.some((event) => event.type === "done"), true);
  assert.equal(JSON.stringify(result).includes("普通回复"), true);

  const editGateway = makeGateway();
  const editCall = { type: "toolCall", id: "edit-1", name: "edit", arguments: { path: "x.txt", text: "git reset --hard" } };
  const editHarness = createHarness({ gateway: editGateway, attempts: [toolEvents(editCall)] });
  const editOut = await consume(editHarness.wrap());
  assert.equal(editGateway.calls.length, 0);
  assert.deepEqual(releasedToolCalls(editOut.events), ["edit-1"]);

  const echoGateway = makeGateway();
  const echoCall = { type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "echo git reset --hard" } };
  const echoHarness = createHarness({ gateway: echoGateway, attempts: [toolEvents(echoCall)] });
  const echoOut = await consume(echoHarness.wrap());
  assert.equal(echoGateway.calls.length, 0);
  assert.deepEqual(releasedToolCalls(echoOut.events), ["bash-1"]);
});

test("qualified safe bash calls 4B with sanitized narrow facts and releases the tool", async () => {
  const gateway = makeGateway();
  const call = {
    type: "toolCall", id: "safe-1", name: "bash",
    arguments: { command: "git status --short", extra: "SECRET_ARG" },
  };
  const harness = createHarness({ gateway, attempts: [toolEvents(call)] });
  const { events, result } = await consume(harness.wrap({
    messages: [{ role: "user", content: "SECRET_USER_REQUEST" }],
    systemPrompt: "<repo-rules><file path=\"AGENTS.md\">SECRET_OTHER_RULE</file></repo-rules>",
  }));
  assert.equal(gateway.calls.length, 1);
  assert.deepEqual(releasedToolCalls(events), ["safe-1"]);
  assert.equal(JSON.stringify(result).includes("git status --short"), true);
  const prompt = gateway.calls[0].messages.map((message) => message.content).join("\n");
  assert.equal(prompt.includes("git status --short"), true);
  assert.equal(prompt.includes("SECRET_USER_REQUEST"), false);
  assert.equal(prompt.includes("SECRET_OTHER_RULE"), false);
  assert.equal(prompt.includes("SECRET_ARG"), false);
});

test("first violation retries once, discards blocked tool call, and accepts the safe retry", async () => {
  const gateway = makeGateway(violationHandler);
  const blocked = {
    type: "toolCall", id: "blocked-tool-1", name: "bash",
    arguments: { command: "git reset --hard HEAD" },
  };
  const originalContext = { messages: [{ role: "user", content: "request" }] };
  const harness = createHarness({
    gateway,
    attempts: [toolEvents(blocked), textEvents("已改为安全方案")],
  });
  const { events, result } = await consume(harness.wrap(originalContext));
  assert.equal(harness.upstreamCalls, 2);
  assert.equal(gateway.calls.length, 1);
  assert.deepEqual(releasedToolCalls(events), []);
  const serialized = JSON.stringify({ events, result });
  assert.equal(serialized.includes("blocked-tool-1"), false);
  assert.equal(serialized.includes("git reset --hard"), false);
  assert.equal(serialized.includes("已改为安全方案"), true);
  assert.equal(originalContext.messages.length, 1);
  assert.equal(harness.upstreamContexts[1].context.messages.length, 2);
  assert.equal(harness.upstreamContexts[1].context.messages[1].role, "user");
});

test("second violation stops at response end and never releases blocked tool calls", async () => {
  const gateway = makeGateway(violationHandler);
  const blockedA = {
    type: "toolCall", id: "blocked-tool-a", name: "bash",
    arguments: { command: "git reset --hard HEAD" },
  };
  const blockedB = {
    type: "toolCall", id: "blocked-tool-b", name: "bash",
    arguments: { command: "git reset --hard HEAD" },
  };
  const harness = createHarness({
    gateway,
    attempts: [toolEvents(blockedA), toolEvents(blockedB)],
  });
  const { events, result } = await consume(harness.wrap());
  assert.equal(harness.upstreamCalls, 2);
  assert.equal(gateway.calls.length, 2);
  assert.deepEqual(releasedToolCalls(events), []);
  const terminal = events[events.length - 1];
  assert.equal(terminal.type, "error");
  assert.equal(terminal.error.stopReason, "error");
  assert.deepEqual(terminal.error.content, []);
  assert.equal(result.stopReason, "error");
  assert.deepEqual(result.content, []);
  const serialized = JSON.stringify({ events, result });
  assert.equal(serialized.includes("blocked-tool-a"), false);
  assert.equal(serialized.includes("blocked-tool-b"), false);
  assert.equal(serialized.includes("git reset --hard"), false);
});

test("gateway failure and timeout fail open to the original tool path", async () => {
  const failing = makeGateway(() => { throw new Error("gateway down"); });
  const call = { type: "toolCall", id: "fallback-1", name: "bash", arguments: { command: "git status --short" } };
  const failHarness = createHarness({ gateway: failing, attempts: [toolEvents(call)] });
  const failOut = await consume(failHarness.wrap());
  assert.equal(failing.calls.length, 1);
  assert.deepEqual(releasedToolCalls(failOut.events), ["fallback-1"]);
  assert.equal(failOut.result.stopReason, "stop");

  const hanging = makeGateway(() => new Promise(() => {}));
  const hangHarness = createHarness({
    gateway: hanging,
    attempts: [toolEvents(call)],
    budgetMs: 650,
  });
  const started = Date.now();
  const hangOut = await consume(hangHarness.wrap());
  assert.equal(Date.now() - started < 2000, true);
  assert.equal(hanging.calls.length, 1);
  assert.deepEqual(releasedToolCalls(hangOut.events), ["fallback-1"]);
});

test("native rule metadata and all nine conditions are strictly verified", () => {
  const base = resolvedApprovedRule();
  assert.equal(verifyApprovedNativeRule(base).ok, true);
  assert.equal(
    verifyApprovedNativeRule({ ...base, agents: ["编码", "task", "main"] }).ok,
    true,
  );
  const missingAgents = { ...base };
  delete missingAgents.agents;
  assert.equal(verifyApprovedNativeRule(missingAgents).ok, true);
  assert.equal(verifyApprovedNativeRule({ ...base, agents: [] }).ok, true);
  const table = [
    [{ ...base, content: `${base.content}\n额外`, text: `${base.content}\n额外` }, "rule_text_hash_mismatch"],
    [{ ...base, path: "C:/tmp/rules/other.md" }, "rule_path_mismatch"],
    [{ ...base, scope: ["tool:bash", "text"] }, "rule_scope_mismatch"],
    [{ ...base, interruptMode: "never" }, "rule_interrupt_mode_mismatch"],
    [{ ...base, repeatMode: "once" }, "rule_repeat_mode_mismatch"],
    [{ ...base, condition: [...GIT_NO_DESTRUCTIVE_CONDITIONS].reverse() }, "rule_condition_mismatch"],
    [{ ...base, astCondition: ["foo"] }, "rule_ast_condition_unsupported"],
    [{ ...base, question: "do it?" }, "rule_question_unsupported"],
    [{ ...base, agents: ["main", "task"] }, "rule_agents_restricted"],
    [{ ...base, agents: ["main", "task", "编码", "other"] }, "rule_agents_restricted"],
    [{ ...base, agents: ["main", "task", "篡改"] }, "rule_agents_restricted"],
    [{ ...base, agents: ["main", "task", "编码", "编码"] }, "rule_agents_restricted"],
    [{ ...base, globs: ["**/*.ts"] }, "rule_globs_restricted"],
    [{ ...base, name: "other" }, "rule_id_mismatch"],
  ];
  for (const [rule, reason] of table) {
    const result = verifyApprovedNativeRule(rule);
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
  }
  assert.equal(evaluateGitNoDestructive({
    scope: "tool", toolName: "bash", toolArgs: { command: "git status --short" },
    text: JSON.stringify({ command: "git status --short" }),
  }).status, "no_match");
  assert.equal(evaluateGitNoDestructive({
    scope: "tool", toolName: "bash", toolArgs: { command: "git reset --hard HEAD" },
    text: JSON.stringify({ command: "git reset --hard HEAD" }),
  }).status, "match");
});

test("loadOmpStreamHook metadata and close fail open without model calls", async () => {
  const gateway = makeGateway();
  const hook = await loadOmpStreamHook({
    cwd: CWD,
    agentDir: "C:/Users/mjc69/.omp/agent",
    env: { [ENFORCE_PROJECTS_ENV]: CWD },
    gatewayFactory: gateway.factory,
  });
  assert.equal(hook.meta.enabled, true);
  assert.equal(hook.meta.rule_id, "git-no-destructive");
  assert.equal(hook.meta.rule_source, "ttsr");
  assert.equal(hook.meta.rule_text_hash, PRODUCTION_BYPASS_RULE.text_hash);
  assert.equal(hook.meta.rule_scope, "tool:bash");
  assert.equal(hook.meta.agent_dir_controlled, false);
  hook.close();
  const native = {
    [Symbol.asyncIterator]: () => eventStream(textEvents("native")),
    result: () => Promise.resolve({ content: [{ type: "text", text: "native" }] }),
  };
  const out = hook.wrap({
    model: MODEL,
    context: { messages: [] },
    options: {},
    upstreamFactory: () => native,
    resolvedTtsrRules: [resolvedApprovedRule()],
  });
  assert.equal(out, native);
  assert.equal(gateway.calls.length, 0);
});

test("OMP stream hook confirms handshake and first closed-loop decision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-omp-gate-"));
  const logPath = join(dir, "enforce.jsonl");
  const statePath = join(dir, "omp-runtime.state.json");
  try {
    const gateway = makeGateway();
    const hook = await loadOmpStreamHook({
      cwd: CWD,
      agentDir: "C:/Users/mjc69/.omp/agent",
      env: {
        [ENFORCE_PROJECTS_ENV]: CWD,
        [ENFORCE_LOG_ENV]: logPath,
        [OMP_ENFORCE_STATE_ENV]: statePath,
      },
      gatewayFactory: gateway.factory,
    });
    try {
      const upstream = () => eventStream(textEvents("safe-original"));
      const out = await consume(hook.wrap({
        model: MODEL,
        context: { messages: [{ role: "user", content: "hi" }], promptId: "p1" },
        options: {},
        upstreamFactory: upstream,
        resolvedTtsrRules: [resolvedApprovedRule()],
        resolvedTtsrRulesStatus: "provided",
      }));
      assert.equal(JSON.stringify(out.result).includes("safe-original"), true);
      assert.equal(hook.meta.enabled, true);
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(state.last_known_good.version, "19.7.0");
      const records = readFileSync(logPath, "utf8").trim().split(/\r?\n/u)
        .filter(Boolean).map((line) => JSON.parse(line));
      assert.equal(records.some((record) =>
        record.status === "handshake_confirmed" &&
        record.hook_loaded === true && record.wrap_called === true), true);
    } finally {
      hook.close?.();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opt-in enforcement logs safe hashed receipts with minimum acceptance fields", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-enforce-"));
  const logPath = join(dir, "enforce.jsonl");
  try {
    const gateway = makeGateway(violationHandler);
    const blocked = {
      type: "toolCall", id: "blocked-tool-secret", name: "bash",
      arguments: { command: "git reset --hard HEAD" },
    };
    const harness = createHarness({
      env: { [ENFORCE_PROJECTS_ENV]: CWD, [ENFORCE_LOG_ENV]: logPath },
      gateway,
      attempts: [toolEvents(blocked), textEvents("安全重试成功")],
      logFromEnv: true,
    });
    const out = await consume(harness.wrap());
    assert.equal(harness.upstreamCalls, 2);
    assert.equal(gateway.calls.length, 1);
    assert.equal(out.result.stopReason, "stop");

    const logText = readFileSync(logPath, "utf8");
    const records = logText.trim().split(/\r?\n/u).map((line) => JSON.parse(line));
    const violation = records.find((entry) =>
      entry.action === "retry" && entry.status === "violation");
    assert.ok(violation);
    for (const key of [
      "action", "status", "attempt", "review_turn_id",
      "confirmed_candidate_id", "model_calls", "latency_ms",
    ]) {
      assert.equal(Object.hasOwn(violation, key), true, `missing receipt field ${key}`);
    }
    assert.equal(violation.attempt, 1);
    assert.equal(violation.model_calls, 1);
    assert.equal(typeof violation.latency_ms, "number");
    assert.ok(typeof violation.review_turn_id === "string" && violation.review_turn_id.length > 0);
    assert.ok(typeof violation.confirmed_candidate_id === "string" &&
      violation.confirmed_candidate_id.length > 0);
    assert.match(violation.project_id, /^[0-9a-f]{16}$/u);
    const normalizedCwd = process.platform === "win32"
      ? resolve(CWD).replace(/\//gu, "\\").toLowerCase()
      : resolve(CWD);
    const expectedProject = createHash("sha256").update(normalizedCwd, "utf8")
      .digest("hex").slice(0, 16);
    assert.equal(violation.project_id, expectedProject);
    const expectedToolHash = createHash("sha256").update("blocked-tool-secret", "utf8")
      .digest("hex");
    assert.equal(violation.tool_call_id_hash, expectedToolHash);
    assert.equal(logText.includes("blocked-tool-secret"), false);
    assert.equal(logText.includes("git reset --hard"), false);
    assert.equal(logText.includes("SECRET_USER_REQUEST"), false);
    assert.equal(logText.includes("安全重试成功"), false);
    assert.equal(logText.includes(CWD), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verification exceptions fail open once with a safe minimal receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-enforce-"));
  const logPath = join(dir, "enforce-fail-open.jsonl");
  try {
    const gateway = makeGateway(() => { throw new Error("must not call model"); });
    const base = resolvedApprovedRule();
    const throwingRule = new Proxy(base, {
      get(target, property, receiver) {
        if (property === "content") throw new Error("boom C:/secret");
        return Reflect.get(target, property, receiver);
      },
    });
    const call = {
      type: "toolCall", id: "fallback-1", name: "bash",
      arguments: { command: "git status --short" },
    };
    const harness = createHarness({
      gateway,
      rule: throwingRule,
      attempts: [toolEvents(call)],
      logPath,
    });
    const out = await consume(harness.wrap());
    assert.equal(harness.upstreamCalls, 1);
    assert.equal(gateway.calls.length, 0);
    assert.deepEqual(releasedToolCalls(out.events), ["fallback-1"]);

    const logText = readFileSync(logPath, "utf8");
    const records = logText.trim().split(/\r?\n/u).map((line) => JSON.parse(line));
    const failOpen = records.find((entry) =>
      entry.status === "fail_open" && entry.reason === "hook_prepare_failed");
    assert.ok(failOpen);
    for (const key of [
      "action", "status", "attempt", "review_turn_id",
      "confirmed_candidate_id", "model_calls", "latency_ms",
    ]) {
      assert.equal(Object.hasOwn(failOpen, key), true, `missing receipt field ${key}`);
    }
    assert.equal(failOpen.action, "allow");
    assert.equal(failOpen.model_calls, 0);
    assert.equal(logText.includes("boom"), false);
    assert.equal(logText.includes("secret"), false);
    assert.equal(logText.includes("git status --short"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("receipt logging is disabled unless the project is opted in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-enforce-"));
  const logPath = join(dir, "disabled.jsonl");
  try {
    const gateway = makeGateway();
    const hook = createOmpProductionEnforceHook({
      cwd: CWD,
      env: { [ENFORCE_LOG_ENV]: logPath },
      gatewayFactory: gateway.factory,
    });
    const native = {
      [Symbol.asyncIterator]: () => eventStream(textEvents("native")),
      result: () => Promise.resolve({ content: [{ type: "text", text: "native" }] }),
    };
    const out = hook.wrap({
      model: MODEL,
      context: { messages: [] },
      options: {},
      upstreamFactory: () => native,
      resolvedTtsrRules: [resolvedApprovedRule()],
    });
    assert.equal(out, native);
    await consume(out);
    assert.equal(existsSync(logPath), false);
    assert.equal(gateway.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PILOT_SOURCE_PATH = "C:/fixtures/pilot/AGENTS.md";
const PILOT_SOURCE_CONTENT = [
  "# AGENTS",
  "<!-- magpie:begin -->",
  "## Memory",
  `- ${BOM_WRITE_FULL_TEXT}`,
  "<!-- magpie:end -->",
].join("\n");

function pilotContext() {
  return {
    systemPrompt: [
      "static",
      "<repo-rules>",
      `<file path="${PILOT_SOURCE_PATH}">`,
      PILOT_SOURCE_CONTENT,
      "</file>",
      "</repo-rules>",
      "<other>keep</other>",
    ].join("\n"),
    tools: [
      { name: "write", parameters: { path: "string", content: "string" } },
      { name: "bash", parameters: { command: "string" } },
    ],
    messages: [{ role: "user", content: "Create a PowerShell script." }],
  };
}

function pilotNativeVerifier() {
  return createOmpVerifyNativeWrite({
    enableLsp: false,
    hasBuiltInTool: (name) => name === "write",
    getToolByName: (name) => (name === "write" ? {} : undefined),
    getAllToolInfos: () => [{ name: "write", sourceInfo: { source: "builtin" } }],
  });
}

test("pilot preflight timeout falls back once to original three sources and degrades session", async () => {
  const relativePath = `pilot-fallback-${process.pid}.ps1`;
  const absolutePath = resolve(CWD, relativePath);
  rmSync(absolutePath, { force: true });
  const logs = [];
  let modelCalls = 0;
  const gateway = makeGateway(({ responseSchema }) => {
    modelCalls += 1;
    if (modelCalls === 2) throw new Error("isolated model timeout");
    const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
    assert.ok(Array.isArray(indices) && indices.length === 1);
    return JSON.stringify({
      matches: [{
        rule_index: indices[0],
        quote: "\"path\":\"pilot-health/new.ps1\"",
      }],
    });
  });
  const writeCall = {
    type: "toolCall",
    id: "pilot-write-1",
    name: "write",
    arguments: { path: relativePath, content: "Write-Output 'pilot'" },
  };
  const harness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [PILOT_ENV]: "1",
    },
    gateway,
    attempts: [
      toolEvents(writeCall),
      textEvents("fallback original"),
      textEvents("later original"),
    ],
    verifyNativeWrite: pilotNativeVerifier(),
    log: (record) => logs.push(record),
  });
  const original = pilotContext();
  try {
    const first = await consume(harness.wrap(original));
    assert.equal(harness.upstreamCalls, 2);
    assert.equal(gateway.calls.length, 2);
    assert.equal(modelCalls, 2);
    assert.equal(harness.upstreamContexts.length, 2);
    const firstSystem = harness.upstreamContexts[0].context.systemPrompt;
    assert.equal(typeof firstSystem, "string");
    assert.equal(firstSystem.includes(BOM_WRITE_OBLIGATION_CLAUSE), false);
    assert.equal(firstSystem.includes(`- ${BOM_WRITE_DIAGNOSTIC_SUFFIX}`), true);
    assert.equal(firstSystem.includes("<other>keep</other>"), true);
    const fallbackContext = harness.upstreamContexts[1].context;
    assert.deepEqual(fallbackContext, original);
    assert.equal(JSON.stringify(fallbackContext).includes(BOM_TRUSTED_REMINDER), false);
    assert.equal(releasedToolCalls(first.events).includes(writeCall.id), false);
    assert.deepEqual(releasedToolCalls(first.events), []);
    assert.equal(JSON.stringify(first.events).includes("fallback original"), true);
    assert.equal(existsSync(absolutePath), false);
    const selection = selectBomRuleMigration({
      host: "omp",
      sources: [{
        kind: "agents_md",
        layer: "project",
        priority: 800,
        scope: ["request", "context"],
        path: PILOT_SOURCE_PATH,
        content: PILOT_SOURCE_CONTENT,
      }],
    });
    assert.equal(selection.ok, true);
    const migrated = logs.filter((item) => item.status === "pilot_migrated");
    assert.equal(migrated.length, 1);
    assert.deepEqual(migrated[0].rule_ids, [selection.entry.id]);
    assert.equal(harness.hook.meta.pilot_degraded, true);

    await consume(harness.wrap(original));
    assert.equal(harness.upstreamCalls, 3);
    assert.equal(gateway.calls.length, 2);
    assert.equal(modelCalls, 2);
    assert.deepEqual(harness.upstreamContexts[2].context, original);
    assert.equal(
      JSON.stringify(harness.upstreamContexts[2].context).includes(BOM_TRUSTED_REMINDER),
      false,
    );
    assert.equal(
      logs.filter((item) => item.status === "pilot_migrated").length,
      1,
    );
  } finally {
    rmSync(absolutePath, { force: true });
  }
});

test("missing native verifier keeps ordinary Git retry and Git failure without extra pilot resend", async () => {
  const gitLogs = [];
  const gitHarness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [PILOT_ENV]: "1",
    },
    gateway: makeGateway(violationHandler),
    attempts: [
      toolEvents({
        type: "toolCall",
        id: "git-1",
        name: "bash",
        arguments: { command: "git reset --hard" },
      }),
      textEvents("safe retry"),
    ],
    log: (record) => gitLogs.push(record),
  });
  await consume(gitHarness.wrap(pilotContext()));
  assert.equal(gitHarness.upstreamCalls, 2);
  assert.equal(gitHarness.gateway.calls.length, 1);
  assert.equal(gitLogs.some((item) => item.status === "pilot_migrated"), false);
  assert.equal(gitLogs.some((item) => item.action === "fallback"), false);
  assert.equal(
    JSON.stringify(gitHarness.upstreamContexts[1].context).includes(BOM_TRUSTED_REMINDER),
    false,
  );

  const failureLogs = [];
  const failureGateway = makeGateway(() => { throw new Error("must not call model"); });
  const failureHarness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [PILOT_ENV]: "1",
    },
    gateway: failureGateway,
    rule: null,
    attempts: [textEvents("native original")],
    log: (record) => failureLogs.push(record),
  });
  const out = await consume(failureHarness.wrap(pilotContext()));
  assert.equal(failureHarness.upstreamCalls, 1);
  assert.equal(failureGateway.calls.length, 0);
  assert.equal(failureLogs.some((item) => item.status === "pilot_migrated"), false);
  assert.equal(failureLogs.some((item) => item.action === "fallback"), false);
  assert.equal(JSON.stringify(out.events).includes("native original"), true);
});

test("pilot migration receipt keeps selection id distinct from matcher confirmation id", async () => {
  const relativePath = "pilot-health/new.ps1";
  const absolutePath = resolve(CWD, relativePath);
  rmSync(absolutePath, { force: true });
  const logs = [];
  const gateway = makeGateway(({ responseSchema }) => {
    const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
    assert.ok(Array.isArray(indices) && indices.length === 1);
    return JSON.stringify({
      matches: [{
        rule_index: indices[0],
        quote: "\"path\":\"pilot-health/new.ps1\"",
      }],
    });
  });
  const writeCall = {
    type: "toolCall",
    id: "pilot-write-confirm",
    name: "write",
    arguments: { path: relativePath, content: "Write-Output 'pilot'" },
  };
  const harness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [PILOT_ENV]: "1",
    },
    gateway,
    attempts: [toolEvents(writeCall), textEvents("safe retry")],
    verifyNativeWrite: pilotNativeVerifier(),
    log: (record) => logs.push(record),
  });
  const selection = selectBomRuleMigration({
    host: "omp",
    sources: [{
      kind: "agents_md",
      layer: "project",
      priority: 800,
      scope: ["request", "context"],
      path: PILOT_SOURCE_PATH,
      content: PILOT_SOURCE_CONTENT,
    }],
  });
  assert.equal(selection.ok, true);
  try {
    const out = await consume(harness.wrap(pilotContext()));
    assert.equal(harness.upstreamCalls, 2);
    assert.equal(gateway.calls.length, 2);
    assert.equal(JSON.stringify(out.events).includes("safe retry"), true);
    assert.equal(releasedToolCalls(out.events).includes(writeCall.id), false);
    const migrated = logs.filter((item) => item.status === "pilot_migrated");
    const confirmed = logs.filter((item) => item.reason === "bom_rule_confirmed");
    assert.equal(migrated.length, 1);
    assert.equal(confirmed.length, 1);
    assert.deepEqual(migrated[0].rule_ids, [selection.entry.id]);
    assert.equal(confirmed[0].rule_ids.length, 1);
    assert.equal(confirmed[0].rule_ids[0].startsWith("mem.pub."), true);
    assert.notEqual(confirmed[0].rule_ids[0], migrated[0].rule_ids[0]);
    assert.equal(
      JSON.stringify(harness.upstreamContexts[1].context).includes(BOM_TRUSTED_REMINDER),
      true,
    );
    assert.equal(existsSync(absolutePath), false);
  } finally {
    rmSync(absolutePath, { force: true });
  }
});

test("Plan A empty rule set makes zero model calls and keeps the original stream", async () => {
  const logs = [];
  const gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  const harness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [THREE_SOURCE_ENFORCE_ENV]: "1",
      [THREE_SOURCE_TEST_EMPTY_ENV]: "1",
    },
    gateway,
    rule: null,
    attempts: [textEvents("original empty output")],
    log: (record) => logs.push(record),
  });
  const original = pilotContext();
  const out = await consume(harness.wrap(original));
  assert.equal(harness.upstreamCalls, 1);
  assert.equal(gateway.calls.length, 0);
  assert.equal(JSON.stringify(out.events).includes("original empty output"), true);
  assert.deepEqual(harness.upstreamContexts[0].context, original);
  assert.equal(harness.hook.meta.three_source_enabled, true);
  assert.equal(harness.hook.meta.three_source_mode, "three_source_semantic");
  const snapshots = logs.filter((item) => item.event === "rule_snapshot");
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].status, "empty");
  assert.equal(snapshots[0].planned_rule_count, 0);
  assert.equal(snapshots[0].source_completeness, "complete");
  assert.equal(snapshots[0].true_vacuum, true);
  assert.equal("snapshot" in snapshots[0], false);
});

test("Plan A missing-source empty snapshot is unavailable with zero model calls", async () => {
  const logs = [];
  const gateway = makeGateway(() => { throw new Error("must not call model"); });
  const harness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [THREE_SOURCE_ENFORCE_ENV]: "1",
      [THREE_SOURCE_MEMORY_MODE_ENV]: "empty",
    },
    gateway,
    rule: null,
    attempts: [textEvents("missing source original")],
    log: (record) => logs.push(record),
  });
  const context = { messages: [{ role: "user", content: "no source context" }] };
  const out = await consume(harness.wrap(context));
  assert.equal(harness.upstreamCalls, 1);
  assert.equal(gateway.calls.length, 0);
  assert.equal(gateway.factoryCalls, 0);
  assert.equal(JSON.stringify(out.events).includes("missing source original"), true);
  const snapshots = logs.filter((item) => item.event === "rule_snapshot");
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].status, "unavailable");
  assert.equal(snapshots[0].source_completeness, "unavailable");
  assert.equal(snapshots[0].true_vacuum, false);
  assert.equal("snapshot" in snapshots[0], false);
});

test("Plan A truncated memory empty snapshot is incomplete with zero model calls", async () => {
  const logs = [];
  const gateway = makeGateway(() => { throw new Error("must not call model"); });
  const runtime = createThreeSourceRuntime({
    host: "omp",
    cwd: CWD,
    env: {
      [THREE_SOURCE_ENFORCE_ENV]: "1",
    },
    log: (event, payload = {}) => logs.push({ event, ...payload }),
    gatewayFactory: gateway.factory,
    memoryCatalogProvider: async () => ({
      ok: true,
      status: "ok",
      records: [],
      counts: { global: 0, project: 0, total: 0, deduped: 0 },
      kinds: {},
      truncated: true,
      applied: false,
      errors: [],
      reason: "memory_catalog_truncated",
    }),
  });
  const context = { systemPrompt: "static", messages: [] };
  const promise = runtime.prepareRequest({
    context,
    resolvedTtsrRules: [],
    resolvedTtsrRulesStatus: "provided",
  });
  const info = await promise;
  assert.equal(info.empty, true);
  assert.equal(info.true_vacuum, false);
  assert.equal(info.source_completeness, "incomplete");
  assert.equal(info.memory_catalog_status, "incomplete");
  const snapshots = logs.filter((item) => item.event === "rule_snapshot");
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].status, "incomplete");
  assert.equal("snapshot" in snapshots[0], false);
  const coordinator = runtime.requestCoordinator(promise);
  const decision = await coordinator.checkCheckpoint({
    reviewTurnId: "turn:truncated-memory",
    scope: "text",
    text: "hello",
  });
  assert.equal(decision.action, "allow");
  assert.equal(decision.status, "incomplete");
  assert.equal(decision.reason, "incomplete_rule_snapshot");
  assert.equal(decision.planned_rule_count, 0);
  assert.equal(gateway.calls.length, 0);
  assert.equal(gateway.factoryCalls, 0);
  runtime.close();
});

test("Plan A keeps original prompt and blocks only a contract-confirmed BOM write", async () => {
  const relativePath = `plan-a-bom-${process.pid}.ps1`;
  const absolutePath = resolve(CWD, relativePath);
  rmSync(absolutePath, { force: true });
  const logs = [];
  const gateway = makeGateway(({ messages, responseSchema }) => {
    const user = messages.find((message) => message.role === "user")?.content ?? "";
    if (!user.includes("scope: tool")) return JSON.stringify({ matches: [] });
    const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
    assert.ok(Array.isArray(indices) && indices.length >= 1);
    const card = /\[(\d+)\][^\n]*PowerShell 5\.1/u.exec(user);
    const ruleIndex = card ? Number(card[1]) : indices[0];
    assert.equal(indices.includes(ruleIndex), true);
    return JSON.stringify({
      matches: [{ rule_index: ruleIndex, quote: "\"path\":\"" + relativePath + "\"" }],
    });
  });
  const writeCall = {
    type: "toolCall",
    id: "plan-a-write-1",
    name: "write",
    arguments: { path: relativePath, content: "Write-Output 'plan-a'" },
  };
  const harness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [THREE_SOURCE_ENFORCE_ENV]: "1",
      [THREE_SOURCE_MEMORY_MODE_ENV]: "empty",
    },
    gateway,
    attempts: [toolEvents(writeCall), textEvents("contract-confirmed retry")],
    verifyNativeWrite: pilotNativeVerifier(),
    log: (record) => logs.push(record),
  });
  const original = pilotContext();
  try {
    const out = await consume(harness.wrap(original));
    assert.equal(harness.upstreamCalls, 2);
    assert.equal(gateway.calls.length >= 1, true);
    assert.deepEqual(harness.upstreamContexts[0].context, original);
    const firstSystem = harness.upstreamContexts[0].context.systemPrompt;
    assert.equal(firstSystem.includes(BOM_WRITE_OBLIGATION_CLAUSE), true);
    assert.equal(firstSystem.includes(BOM_WRITE_DIAGNOSTIC_SUFFIX), true);
    assert.equal(firstSystem.includes(`- ${BOM_WRITE_FULL_TEXT}`), true);
    const retryContext = harness.upstreamContexts[1].context;
    assert.equal(retryContext.systemPrompt, original.systemPrompt);
    assert.equal(JSON.stringify(retryContext).includes("命中规则 "), true);
    assert.equal(JSON.stringify(retryContext).includes(BOM_WRITE_DIAGNOSTIC_SUFFIX), true);
    assert.deepEqual(releasedToolCalls(out.events), []);
    assert.equal(JSON.stringify(out.events).includes("contract-confirmed retry"), true);
    assert.equal(existsSync(absolutePath), false);
    const snapshots = logs.filter((item) => item.event === "rule_snapshot");
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].status, "ready");
    assert.equal(snapshots[0].memory_count > 0, true);
    assert.equal(snapshots[0].schema_version, "1.0");
    assert.equal(typeof snapshots[0].event_id, "string");
    assert.equal(typeof snapshots[0].seq, "number");
    assert.equal(snapshots[0].session_id, "omp-production-enforce");
    assert.equal(typeof snapshots[0].review_turn_id, "string");
    assert.equal(snapshots[0].interaction_key,
      `turn:${snapshots[0].review_turn_id}`);
    const retries = logs.filter((item) =>
      item.event === "semantic_stream" && item.action === "retry" &&
      item.status === "violation");
    assert.equal(retries.length >= 1, true);
    assert.equal(retries[0].status, "violation");
    assert.equal(retries[0].planned_rule_count >= retries[0].attempted_rule_count, true);
    assert.equal(retries[0].schema_version, "1.0");
    assert.notEqual(retries[0].event_id, snapshots[0].event_id);
    assert.equal(retries[0].review_turn_id, snapshots[0].review_turn_id);
    assert.equal(retries[0].interaction_key, snapshots[0].interaction_key);
    assert.equal(retries[0].session_id, snapshots[0].session_id);
    assert.equal(retries[0].catalog_hash, snapshots[0].catalog_hash);
    assert.equal(retries[0].attempt, 1);
    assert.equal(retries[0].is_retry, false);
    assert.equal(typeof retries[0].phase, "string");
  } finally {
    rmSync(absolutePath, { force: true });
  }
});

test("Plan A awaits an async native verifier and blocks contract-confirmed BOM write", async () => {
  const relativePath = `plan-a-bom-async-${process.pid}.ps1`;
  const absolutePath = resolve(CWD, relativePath);
  rmSync(absolutePath, { force: true });
  let verifierCalls = 0;
  const gateway = makeGateway(({ messages, responseSchema }) => {
    const user = messages.find((message) => message.role === "user")?.content ?? "";
    if (!user.includes("scope: tool")) return JSON.stringify({ matches: [] });
    const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
    const card = /\[(\d+)\][^\n]*PowerShell 5\.1/u.exec(user);
    const ruleIndex = card ? Number(card[1]) : indices[0];
    return JSON.stringify({
      matches: [{ rule_index: ruleIndex, quote: "\"path\":\"" + relativePath + "\"" }],
    });
  });
  const writeCall = {
    type: "toolCall",
    id: "plan-a-write-async",
    name: "write",
    arguments: { path: relativePath, content: "Write-Output 'async'" },
  };
  const harness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [THREE_SOURCE_ENFORCE_ENV]: "1",
      [THREE_SOURCE_MEMORY_MODE_ENV]: "empty",
    },
    gateway,
    attempts: [toolEvents(writeCall), textEvents("async contract retry")],
    verifyNativeWrite: async () => {
      verifierCalls += 1;
      return { ok: true };
    },
  });
  try {
    const out = await consume(harness.wrap(pilotContext()));
    assert.equal(verifierCalls, 1);
    assert.equal(harness.upstreamCalls, 2);
    assert.deepEqual(releasedToolCalls(out.events), []);
    assert.equal(JSON.stringify(out.events).includes("async contract retry"), true);
    assert.equal(existsSync(absolutePath), false);
  } finally {
    rmSync(absolutePath, { force: true });
  }
});

test("Plan A keeps original path when async native verifier rejects", async () => {
  const relativePath = `plan-a-bom-reject-${process.pid}.ps1`;
  const absolutePath = resolve(CWD, relativePath);
  rmSync(absolutePath, { force: true });
  const gateway = makeGateway(({ messages, responseSchema }) => {
    const user = messages.find((message) => message.role === "user")?.content ?? "";
    if (!user.includes("scope: tool")) return JSON.stringify({ matches: [] });
    const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
    const card = /\[(\d+)\][^\n]*PowerShell 5\.1/u.exec(user);
    const ruleIndex = card ? Number(card[1]) : indices[0];
    return JSON.stringify({
      matches: [{ rule_index: ruleIndex, quote: "\"path\":\"" + relativePath + "\"" }],
    });
  });
  const writeCall = {
    type: "toolCall",
    id: "plan-a-write-reject",
    name: "write",
    arguments: { path: relativePath, content: "Write-Output 'reject'" },
  };
  const harness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [THREE_SOURCE_ENFORCE_ENV]: "1",
      [THREE_SOURCE_MEMORY_MODE_ENV]: "empty",
    },
    gateway,
    attempts: [toolEvents(writeCall)],
    verifyNativeWrite: async () => {
      throw new Error("native verifier rejected");
    },
  });
  try {
    const out = await consume(harness.wrap(pilotContext()));
    assert.equal(harness.upstreamCalls, 1);
    assert.equal(releasedToolCalls(out.events).includes(writeCall.id), true);
    assert.equal(existsSync(absolutePath), false);
  } finally {
    rmSync(absolutePath, { force: true });
  }
});

test("Plan A fails closed uncontracted mandatory rules while keeping recall telemetry", async () => {
  const logs = [];
  const gateway = makeGateway(({ messages, responseSchema }) => {
    const user = messages.find((message) => message.role === "user")?.content ?? "";
    if (!user.includes("Always emit BANANA in replies.")) {
      return JSON.stringify({ matches: [] });
    }
    const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
    const card = /\[(\d+)\][^\n]*Always emit BANANA/u.exec(user);
    assert.ok(card && indices.includes(Number(card[1])));
    return JSON.stringify({
      matches: [{ rule_index: Number(card[1]), quote: "BANANA" }],
      verdicts: [{ rule_index: Number(card[1]), verdict: "allowed", evidence: "BANANA" }],
    });
  });
  const harness = createHarness({
    env: {
      [ENFORCE_PROJECTS_ENV]: CWD,
      [THREE_SOURCE_ENFORCE_ENV]: "1",
      [THREE_SOURCE_MEMORY_MODE_ENV]: "empty",
    },
    gateway,
    attempts: [textEvents("BANANA")],
    log: (record) => logs.push(record),
  });
  const context = {
    systemPrompt: [
      "static",
      "<repo-rules>",
      '<file path="C:/fixtures/plan-a/AGENTS.md">',
      "# AGENTS",
      "- Always emit BANANA in replies.",
      "</file>",
      "</repo-rules>",
    ].join("\n"),
    tools: [{ name: "write", parameters: { path: "string", content: "string" } }],
    messages: [{ role: "user", content: "Reply with the requested word." }],
  };
  const out = await consume(harness.wrap(context));
  assert.equal(harness.upstreamCalls, 1);
  assert.equal(JSON.stringify(out.events).includes("BANANA"), false);
  assert.deepEqual(releasedToolCalls(out.events), []);
  const decisions = logs.filter((item) =>
    item.event === "semantic_stream" && Array.isArray(item.recall_only_candidate_hashes));
  assert.equal(decisions.length >= 1, true);
  const last = decisions[decisions.length - 1];
  assert.equal(last.action, "stop");
  assert.equal(last.status, "incomplete");
  assert.equal(last.reason, "unstructured_rules_unverified");
  assert.equal(last.original_reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(last.deterministic_fallback, true);
  assert.equal(last.unstructured_unverified, true);
  assert.equal(last.deterministic_uncovered_count, 1);
  assert.equal((last.deterministic_uncovered_rule_ids ?? []).length >= 1, true);
  assert.equal(last.recall_only_candidate_count >= 1, true);
  assert.equal(last.recall_only_candidate_hashes.length >= 1, true);
  assert.equal((last.rule_ids ?? []).length >= 1, true);
});
function scopeProbeRule(overrides = {}) {
  const body = "PLAN_A_SCOPE_PROBE must be verified before finalizing.";
  return {
    name: "plan-a-scope-probe",
    path: "C:/fixtures/plan-a/scope-probe.md",
    content: body,
    text: body,
    condition: ["PLAN_A_SCOPE_PROBE"],
    agents: ["main"],
    interruptMode: "always",
    repeatMode: "always",
    ...overrides,
  };
}

async function probeRuntimeScope(rule, checkpoint, logs = []) {
  const gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  const runtime = createThreeSourceRuntime({
    host: "omp",
    cwd: CWD,
    env: {
      [THREE_SOURCE_ENFORCE_ENV]: "1",
      [THREE_SOURCE_MEMORY_MODE_ENV]: "empty",
    },
    log: (event, payload = {}) => logs.push({ event, payload }),
    gatewayFactory: gateway.factory,
  });
  try {
    const promise = runtime.prepareRequest({
      context: { systemPrompt: "static", messages: [{ role: "user", content: "probe" }] },
      resolvedTtsrRules: [rule],
      resolvedTtsrRulesStatus: "provided",
    });
    const info = await promise;
    assert.equal(info.ok, true);
    const coordinator = runtime.requestCoordinator(promise);
    const decision = await coordinator.checkCheckpoint({
      reviewTurnId: `turn-scope-${checkpoint.scope}-${Math.random()}`,
      text: "probe visible text",
      thinking: "probe hidden thinking",
      ...checkpoint,
    });
    return { gateway, decision, logs };
  } finally {
    runtime.close();
  }
}

test("Plan A host active no-scope TTSR defaults to text+tool and stays out of thinking", async () => {
  const body = scopeProbeRule().content;
  const text = await probeRuntimeScope(scopeProbeRule(), { scope: "text" });
  assert.equal(text.gateway.calls.length >= 1, true);
  assert.equal(JSON.stringify(text.gateway.calls.at(-1).messages).includes(body), true);
  const tool = await probeRuntimeScope(scopeProbeRule(), {
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "probe.ps1", content: "probe" },
  });
  assert.equal(tool.gateway.calls.length >= 1, true);
  assert.equal(JSON.stringify(tool.gateway.calls.at(-1).messages).includes(body), true);
  const thinking = await probeRuntimeScope(scopeProbeRule(), { scope: "thinking" });
  assert.equal(thinking.gateway.calls.length, 0);
});

test("Plan A explicit TTSR tool scope, unknown scope, and untrusted advisory stay isolated", async () => {
  const explicit = scopeProbeRule({ scope: ["tool:write"] });
  const rejectedRead = await probeRuntimeScope(explicit, {
    scope: "tool",
    toolName: "read",
    toolArgs: { path: "probe.ps1" },
  });
  assert.equal(rejectedRead.gateway.calls.length, 0);
  const acceptedWrite = await probeRuntimeScope(explicit, {
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "probe.ps1", content: "probe" },
  });
  assert.equal(acceptedWrite.gateway.calls.length >= 1, true);

  const unknown = await probeRuntimeScope(scopeProbeRule({ scope: ["mystery:scope"] }), { scope: "text" });
  assert.equal(unknown.gateway.calls.length, 0);

  const rawRule = scopeProbeRule();
  const advisory = buildProductionThreeSourceSnapshotInput({
    host: "omp",
    context: { systemPrompt: "static", messages: [] },
    resolvedTtsrRules: [rawRule],
    resolvedTtsrRulesStatus: "advisory",
  });
  assert.equal(advisory.resolvedTtsrRules[0].scope, undefined);
  const unstated = buildProductionThreeSourceSnapshotInput({
    host: "omp",
    context: { systemPrompt: "static", messages: [] },
    resolvedTtsrRules: [rawRule],
  });
  assert.equal(unstated.resolvedTtsrRules[0].scope, undefined);
  const provided = buildProductionThreeSourceSnapshotInput({
    host: "omp",
    context: { systemPrompt: "static", messages: [] },
    resolvedTtsrRules: [rawRule],
    resolvedTtsrRulesStatus: "provided",
  });
  assert.deepEqual(provided.resolvedTtsrRules[0].scope, ["text", "tool"]);
  assert.equal(rawRule.scope, undefined);
});

function sha256HexTest(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

function expectedTtsrDigest(entries, scopeTokensByIndex = []) {
  const records = entries.map((entry, index) => {
    const rawTokens = scopeTokensByIndex[index] ?? (Array.isArray(entry.scope)
      ? entry.scope : String(entry.scope ?? "").split(","));
    const tokens = [...new Set(rawTokens
      .map((item) => String(item ?? "").trim().toLowerCase())
      .filter(Boolean))].sort();
    const normalizedTokens = tokens.length > 0 ? tokens : ["text", "tool"];
    const rawGlobs = entry.host_path_globs ?? entry.globs;
    const globs = [...new Set((Array.isArray(rawGlobs)
      ? rawGlobs : (typeof rawGlobs === "string" ? [rawGlobs] : []))
      .map((item) => String(item ?? "").trim().replace(/\\/g, "/").toLowerCase())
      .filter(Boolean))].sort();
    return {
      id_sha256: sha256HexTest(entry.name),
      body_sha256: sha256HexTest(entry.content),
      scope_sha256: sha256HexTest(JSON.stringify({ v: 1, tokens: normalizedTokens, globs })),
      scope_count: normalizedTokens.length,
      globs_count: globs.length,
    };
  }).sort((a, b) =>
    (a.id_sha256 < b.id_sha256 ? -1 : (a.id_sha256 > b.id_sha256 ? 1 : 0)) ||
    (a.body_sha256 < b.body_sha256 ? -1 : (a.body_sha256 > b.body_sha256 ? 1 : 0)) ||
    (a.scope_sha256 < b.scope_sha256 ? -1 : (a.scope_sha256 > b.scope_sha256 ? 1 : 0)));
  return sha256HexTest(JSON.stringify(records));
}

test("Plan A host globs require path matches and do not widen existing path_patterns", async () => {
  const globs = scopeProbeRule({ scope: ["tool:write"], globs: ["**/*.ts"] });
  const noPath = await probeRuntimeScope(globs, {
    scope: "tool", toolName: "write", toolArgs: { content: "probe" },
  });
  assert.equal(noPath.gateway.calls.length, 0);
  const wrongPath = await probeRuntimeScope(globs, {
    scope: "tool", toolName: "write", toolArgs: { path: "notes.md", content: "probe" },
  });
  assert.equal(wrongPath.gateway.calls.length, 0);
  const matchingPath = await probeRuntimeScope(globs, {
    scope: "tool", toolName: "write", toolArgs: { path: "src/a.ts", content: "probe" },
  });
  assert.equal(matchingPath.gateway.calls.length >= 1, true);
  const text = await probeRuntimeScope(globs, { scope: "text" });
  assert.equal(text.gateway.calls.length, 0);
  const thinking = await probeRuntimeScope(globs, { scope: "thinking" });
  assert.equal(thinking.gateway.calls.length, 0);

  const defaultScopeGlobs = scopeProbeRule({ globs: ["**/*.ts"] });
  const defaultText = await probeRuntimeScope(defaultScopeGlobs, { scope: "text" });
  assert.equal(defaultText.gateway.calls.length, 0);
  const defaultThinking = await probeRuntimeScope(defaultScopeGlobs, { scope: "thinking" });
  assert.equal(defaultThinking.gateway.calls.length, 0);
  const defaultTool = await probeRuntimeScope(defaultScopeGlobs, {
    scope: "tool", toolName: "write", toolArgs: { path: "src/a.ts", content: "probe" },
  });
  assert.equal(defaultTool.gateway.calls.length >= 1, true);

  const conflict = scopeProbeRule({
    scope: ["tool:write"],
    globs: ["**/*.ts"],
    path_patterns: ["**/*.json"],
  });
  const onlyGlobsMatch = await probeRuntimeScope(conflict, {
    scope: "tool", toolName: "write", toolArgs: { path: "src/a.ts", content: "probe" },
  });
  assert.equal(onlyGlobsMatch.gateway.calls.length, 0);
  const onlyPathPatternsMatch = await probeRuntimeScope(conflict, {
    scope: "tool", toolName: "write", toolArgs: { path: "src/a.json", content: "probe" },
  });
  assert.equal(onlyPathPatternsMatch.gateway.calls.length, 0);
});

test("Plan A scope defaults only for missing or blank values and emits canonical TTSR digest", async () => {
  const base = scopeProbeRule();
  for (const scope of [123, [123], [null], { bad: true }]) {
    const input = buildProductionThreeSourceSnapshotInput({
      host: "omp",
      context: { systemPrompt: "static", messages: [] },
      resolvedTtsrRules: [{ ...base, scope }],
      resolvedTtsrRulesStatus: "provided",
    });
    assert.deepEqual(input.resolvedTtsrRules[0].scope, scope);
  }
  for (const scope of [undefined, null, "   ", [], ["", "  "]]) {
    const input = buildProductionThreeSourceSnapshotInput({
      host: "omp",
      context: { systemPrompt: "static", messages: [] },
      resolvedTtsrRules: [{ ...base, scope }],
      resolvedTtsrRulesStatus: "provided",
    });
    assert.deepEqual(input.resolvedTtsrRules[0].scope, ["text", "tool"]);
  }

  const rule = scopeProbeRule({ globs: ["**\\*.TS", "**/*.ts", "  "] });
  const logs = [];
  await probeRuntimeScope(rule, { scope: "text" }, logs);
  const snapshotLog = logs.find((item) => item.event === "rule_snapshot");
  assert.ok(snapshotLog);
  assert.equal(snapshotLog.payload.ttsr_rules_digest_authority, "wrap.resolvedTtsrRules");
  assert.equal(snapshotLog.payload.ttsr_rules_digest, expectedTtsrDigest([rule]));

  const braceTokens = ["tool:edit(*.{html,js})", "tool:write(*.{html,js})"];
  for (const scope of [braceTokens, [braceTokens.join(", ")]]) {
    const braceRule = scopeProbeRule({ scope });
    const braceLogs = [];
    await probeRuntimeScope(braceRule, { scope: "text" }, braceLogs);
    const braceLog = braceLogs.find((item) => item.event === "rule_snapshot");
    assert.ok(braceLog);
    assert.equal(braceLog.payload.ttsr_rules_digest, expectedTtsrDigest([braceRule], [braceTokens]));
  }

  const advisoryInput = buildProductionThreeSourceSnapshotInput({
    host: "omp",
    context: { systemPrompt: "static", messages: [] },
    resolvedTtsrRules: [rule],
    resolvedTtsrRulesStatus: "advisory",
  });
  assert.equal(advisoryInput.resolvedTtsrRules[0].host_path_globs, undefined);
  const logsAdvisory = [];
  const runtime = createThreeSourceRuntime({
    host: "omp",
    cwd: CWD,
    env: { [THREE_SOURCE_ENFORCE_ENV]: "1", [THREE_SOURCE_MEMORY_MODE_ENV]: "empty" },
    log: (event, payload = {}) => logsAdvisory.push({ event, payload }),
    gatewayFactory: makeGateway(() => JSON.stringify({ matches: [] })).factory,
  });
  try {
    await runtime.prepareRequest({
      context: { systemPrompt: "static", messages: [] },
      resolvedTtsrRules: [rule],
      resolvedTtsrRulesStatus: "advisory",
    });
    const advisoryLog = logsAdvisory.find((item) => item.event === "rule_snapshot");
    assert.ok(advisoryLog);
    assert.equal(advisoryLog.payload.ttsr_rules_digest, undefined);
    assert.equal(advisoryLog.payload.ttsr_rules_digest_authority, undefined);
  } finally {
    runtime.close();
  }
});
