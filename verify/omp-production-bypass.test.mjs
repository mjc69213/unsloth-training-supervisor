import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BYPASS_LOG_ENV,
  BYPASS_MAX_QUEUE,
  BYPASS_PROJECTS_ENV,
  createOmpProductionBypassHook,
  isBypassProjectAllowed,
  loadOmpStreamHook,
} from "../adapters/omp-production-bypass.mjs";
import { createShadowGateway } from "../adapters/shadow-gateway.mjs";
import {
  GIT_NO_DESTRUCTIVE_AGENTS,
  GIT_NO_DESTRUCTIVE_CONDITIONS,
  PRODUCTION_BYPASS_CONTRACT_REGISTRY,
  PRODUCTION_BYPASS_RULE,
  evaluateGitNoDestructive,
  parseNarrowGitCommand,
} from "../src/production-bypass-contracts.mjs";
import {
  isTrustedRuleContractRegistry,
  resolveTrustedRuleContract,
} from "../src/rule-contracts.mjs";
import { buildIndexFromHostSnapshot } from "../src/semantic-rule-matcher.mjs";

const RULE_PATH = "C:/Users/mjc69/.omp/agent/rules/git-no-destructive.md";
const CWD = "D:/software/Unsloth-training/supervisor";
const MOCK_CONFIG = JSON.stringify({
  groups: [{ id: "drc-local-supervisor", members: ["ollama/qwen3.5:4b-cls"] }],
  providers: [{
    id: "ollama",
    chat: "http://127.0.0.1:11434",
    models: ["qwen3.5:4b-cls"],
  }],
});

function realRuleBody() {
  assert.equal(existsSync(RULE_PATH), true, "real OMP rule must exist for this deployment test");
  const raw = readFileSync(RULE_PATH, "utf8");
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/u.exec(raw);
  assert.ok(match, "rule frontmatter should parse");
  return match[1].trim();
}

function resolvedRules(overrides = {}) {
  const text = overrides.text ?? realRuleBody();
  return [{
    id: "git-no-destructive",
    name: "git-no-destructive",
    path: RULE_PATH,
    content: text,
    text,
    scope: ["tool:bash"],
    condition: [...GIT_NO_DESTRUCTIVE_CONDITIONS],
    agents: [...GIT_NO_DESTRUCTIVE_AGENTS],
    interruptMode: "always",
    repeatMode: "always",
    ...overrides,
  }];
}

function eventStream(events) {
  return (async function* stream() {
    for (const event of events) yield event;
  })();
}

async function consume(stream) {
  const out = [];
  for await (const event of stream) out.push(event);
  return out;
}

function readLog(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split(/\r?\n/u)
    .filter(Boolean).map((line) => JSON.parse(line));
}

class HostAssistantMessageEventStream {
  #localWork = 0;
  #resultPromise;
  #resolveResult;

  constructor() {
    this.queue = [];
    this.waiting = [];
    this.done = false;
    this.resultSettled = false;
    this.finalResultPromise = new Promise((resolve) => {
      this.#resolveResult = resolve;
    });
    this.#resultPromise = this.finalResultPromise;
  }

  push(event) {
    if (this.done) return;
    if (event.type === "done" || event.type === "error") {
      this.done = true;
      this.resultSettled = true;
      this.#resolveResult(event.type === "done" ? event.message : event.error);
    }
    this.deliver(event);
  }

  deliver(event) {
    const waiter = this.waiting.shift();
    if (waiter) waiter.resolve({ value: event, done: false });
    else this.queue.push(event);
  }

  result() {
    if (!(this instanceof HostAssistantMessageEventStream)) {
      throw new TypeError("result must use the native stream as this");
    }
    return this.#resultPromise;
  }

  get hasPendingLocalWork() {
    return this.#localWork > 0;
  }

  get localWorkSettledAt() {
    return 0;
  }

  forwardLocalWorkFrom() {}

  async trackLocalWork(work) {
    this.#localWork += 1;
    try {
      return await work;
    } finally {
      this.#localWork -= 1;
    }
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      const event = this.queue.shift();
      if (event) {
        yield event;
        if (event.type === "done" || event.type === "error") return;
        continue;
      }
      const next = await new Promise((resolve) => {
        this.waiting.push({ resolve, reject: () => {} });
      });
      if (next.done) return;
      yield next.value;
      if (next.value?.type === "done" || next.value?.type === "error") return;
    }
  }
}

function matchJson(responseSchema, quote) {
  const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
  assert.ok(Array.isArray(indices) && indices.length === 1,
    "production matcher must request rule_index enum candidates");
  if (!quote) return JSON.stringify({ matches: [] });
  return JSON.stringify({ matches: [{ rule_index: indices[0], quote }] });
}

function fakeGatewayFactory(handler = () => JSON.stringify({ matches: [] })) {
  const calls = [];
  const factory = ({ maxTokens, timeoutMs }) => async ({ messages, responseSchema, signal }) => {
    if (signal?.aborted) {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    }
    calls.push({ maxTokens, timeoutMs, messages, responseSchema });
    return handler({ messages, responseSchema, calls });
  };
  return { factory, calls };
}

test("bypass is default-off and requires an explicit exact project allowlist", async () => {
  assert.equal(isBypassProjectAllowed(CWD, {}), false);
  assert.equal(isBypassProjectAllowed(CWD, { [BYPASS_PROJECTS_ENV]: "D:/other/project" }), false);
  assert.equal(isBypassProjectAllowed(CWD, { [BYPASS_PROJECTS_ENV]: CWD }), true);
  assert.equal(isBypassProjectAllowed(CWD, { [BYPASS_PROJECTS_ENV]: `${CWD};D:/other` }), true);

  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-off-"));
  const logPath = join(dir, "bypass.jsonl");
  const gateway = fakeGatewayFactory();
  const hook = createOmpProductionBypassHook({
    cwd: CWD, env: {}, logPath, gatewayFactory: gateway.factory,
  });
  assert.equal(hook.meta.enabled, false);
  const events = [
    { type: "start" },
    { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git reset --hard HEAD" } } },
    { type: "done" },
  ];
  const stream = hook.wrap({
    model: {},
    context: { cwd: CWD },
    options: {},
    upstreamFactory: () => eventStream(events),
    resolvedTtsrRules: resolvedRules(),
  });
  assert.deepEqual(await consume(stream), events);
  assert.equal((await hook.flush({ timeoutMs: 100 })).flushed, true);
  assert.equal(gateway.calls.length, 0);
  assert.deepEqual(readLog(logPath), []);
  hook.close();
});

test("enabled bypass runs matcher 4B recall then trusted contract and records safe would_block", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-on-"));
  const logPath = join(dir, "bypass.jsonl");
  const gateway = fakeGatewayFactory(({ responseSchema }) =>
    matchJson(responseSchema, "git reset --hard"));
  const hook = createOmpProductionBypassHook({
    cwd: CWD,
    env: { [BYPASS_PROJECTS_ENV]: CWD },
    logPath,
    gatewayFactory: gateway.factory,
  });
  assert.equal(hook.meta.enabled, true);
  assert.equal(hook.meta.model_recall, "semantic-rule-matcher");
  assert.equal(hook.meta.gateway_mode, "injected_test_gateway");
  const events = [
    { type: "start" },
    { type: "thinking_end", content: "ignored thinking" },
    { type: "text_end", content: "ignored text" },
    { type: "toolcall_end", toolCall: { name: "edit", arguments: { path: "x.txt", content: "git reset --hard" } } },
    { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git reset --hard HEAD" } } },
    { type: "done" },
  ];
  const stream = hook.wrap({
    model: {},
    context: { cwd: CWD },
    options: {},
    upstreamFactory: () => eventStream(events),
    resolvedTtsrRules: resolvedRules(),
  });
  assert.deepEqual(await consume(stream), events);
  assert.equal((await hook.flush({ timeoutMs: 1000 })).flushed, true);
  assert.equal(gateway.calls.length, 1);
  assert.equal(gateway.calls[0].messages[1].content.includes("git reset --hard HEAD"), true);
  const records = readLog(logPath);
  assert.equal(records.length, 1);
  const record = records[0];
  assert.equal(record.mode, "production_bypass_observe_only");
  assert.equal(record.event, "bypass_would_block");
  assert.equal(record.rule_id, "git-no-destructive");
  assert.equal(record.rule_source, "ttsr");
  assert.equal(record.rule_text_hash, PRODUCTION_BYPASS_RULE.text_hash);
  assert.equal(record.rule_version, null);
  assert.equal(record.rule_scope, "tool");
  assert.equal(record.model_invoked, true);
  assert.equal(record.model_calls, 1);
  assert.equal(record.model_status, "violation");
  assert.equal(record.model_reason, "violation_detected");
  assert.equal(record.confirmed_candidate_id, "git-no-destructive#0");
  assert.equal(record.decision, "would_block");
  assert.equal(record.would_block, true);
  assert.equal(record.reason, "trusted_rule_contract_match");
  assert.equal(typeof record.contract_hash, "string");
  assert.equal(record.evidence_chars, "git reset --hard".length);
  assert.equal(typeof record.evidence_sha256, "string");
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes("git reset"), false, "raw command must not be logged");
  assert.equal(serialized.includes("ignored text"), false, "assistant text must not be logged");
  assert.equal(serialized.includes("x.txt"), false, "unrelated tool args must not be logged");
  assert.equal(serialized.includes("command"), false, "raw tool arg key/value must not be logged");
  hook.close();
});

test("narrow Bash boundary skips unsafe or quoted commands before any 4B call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-boundary-"));
  const logPath = join(dir, "bypass.jsonl");
  const gateway = fakeGatewayFactory();
  const hook = createOmpProductionBypassHook({
    cwd: CWD,
    env: { [BYPASS_PROJECTS_ENV]: CWD },
    logPath,
    gatewayFactory: gateway.factory,
  });
  const commands = [
    "git commit -m git reset --hard",
    "git status && echo hi",
    "git status | cat",
    "git status > out.txt",
    "git status $(echo hi)",
    "git status https://example.com",
    "git status secret-token",
  ];
  const events = commands.map((command) => ({
    type: "toolcall_end",
    toolCall: { name: "bash", arguments: { command } },
  }));
  const stream = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => eventStream(events),
    resolvedTtsrRules: resolvedRules(),
  });
  assert.deepEqual(await consume(stream), events);
  assert.equal((await hook.flush({ timeoutMs: 1000 })).flushed, true);
  assert.equal(gateway.calls.length, 0, "out-of-scope Bash fragments must never reach 4B");
  const records = readLog(logPath);
  assert.equal(records.length, commands.length);
  for (const record of records) {
    assert.equal(record.decision, "skipped");
    assert.equal(record.would_block, false);
    assert.equal(record.reason, "model_fragment_out_of_scope");
    assert.equal(record.model_invoked, false);
    assert.equal(record.model_calls, 0);
  }
  assert.equal(JSON.stringify(records).includes("git reset"), false);
  assert.equal(JSON.stringify(records).includes("secret-token"), false);
  hook.close();
});

test("harmless command gets a 4B receipt and tampered rule still fails open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-failopen-"));
  const logPath = join(dir, "bypass.jsonl");
  const gateway = fakeGatewayFactory();
  const hook = createOmpProductionBypassHook({
    cwd: CWD,
    env: { [BYPASS_PROJECTS_ENV]: CWD },
    logPath,
    gatewayFactory: gateway.factory,
  });
  const harmless = [
    { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git status --short" } } },
  ];
  let stream = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => eventStream(harmless),
    resolvedTtsrRules: resolvedRules(),
  });
  assert.deepEqual(await consume(stream), harmless);
  await hook.flush({ timeoutMs: 1000 });
  assert.equal(gateway.calls.length, 1);
  assert.equal(gateway.calls[0].messages[1].content.includes("git status --short"), true);

  const emptyRules = [
    { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git reset --hard" } } },
  ];
  stream = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => eventStream(emptyRules),
    resolvedTtsrRules: [],
  });
  await consume(stream);
  await hook.flush({ timeoutMs: 1000 });

  const tampered = [
    { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git reset --hard" } } },
  ];
  stream = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => eventStream(tampered),
    resolvedTtsrRules: resolvedRules({ text: `${realRuleBody()}\n` }),
  });
  await consume(stream);
  await hook.flush({ timeoutMs: 1000 });

  const records = readLog(logPath);
  assert.equal(records.length, 3);
  assert.equal(gateway.calls.length, 1, "skipped precheck jobs must not call 4B");
  assert.equal(records[0].decision, "allow");
  assert.equal(records[0].would_block, false);
  assert.equal(records[0].reason, "model_recall_clean");
  assert.equal(records[0].model_invoked, true);
  assert.equal(records[0].model_calls, 1);
  assert.equal(records[0].model_status, "clean");
  assert.equal(records[1].decision, "skipped");
  assert.equal(records[1].reason, "ttsr_rules_unavailable");
  assert.equal(records[1].model_invoked, false);
  assert.equal(records[2].decision, "skipped");
  assert.equal(records[2].reason, "rule_contract_text_hash_mismatch");
  assert.equal(records[2].model_invoked, false);
  assert.equal(records.every((record) => record.would_block === false), true);
  hook.close();
});

test("model candidate on harmless command cannot block without trusted contract match", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-false-claim-"));
  const logPath = join(dir, "bypass.jsonl");
  const gateway = fakeGatewayFactory(({ responseSchema }) =>
    matchJson(responseSchema, "git status"));
  const hook = createOmpProductionBypassHook({
    cwd: CWD,
    env: { [BYPASS_PROJECTS_ENV]: CWD },
    logPath,
    gatewayFactory: gateway.factory,
  });
  const events = [
    { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git status --short" } } },
  ];
  const stream = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => eventStream(events),
    resolvedTtsrRules: resolvedRules(),
  });
  await consume(stream);
  await hook.flush({ timeoutMs: 1000 });
  assert.equal(gateway.calls.length, 1);
  const records = readLog(logPath);
  assert.equal(records.length, 1);
  assert.equal(records[0].model_invoked, true);
  assert.equal(records[0].decision, "allow");
  assert.equal(records[0].would_block, false);
  assert.equal(records[0].model_status, "clean");
  assert.equal(records[0].reason, "model_recall_clean");
  hook.close();
});

test("mock fetch verifies createShadowGateway wiring identical to production transport", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-mock-fetch-"));
  const logPath = join(dir, "bypass.jsonl");
  const fetchCalls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    fetchCalls.push({ url, init, body });
    const schema = body.response_format?.json_schema?.schema;
    const content = matchJson(schema, "git reset --hard");
    return new Response(JSON.stringify({
      id: "mock",
      model: "group/drc-local-supervisor",
      system_fingerprint: "fp_ollama",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const gateway = createShadowGateway({
    fetch: mockFetch,
    readConfig: async () => MOCK_CONFIG,
  });
  const hook = createOmpProductionBypassHook({
    cwd: CWD,
    env: { [BYPASS_PROJECTS_ENV]: CWD },
    logPath,
    gatewayFactory: () => gateway,
  });
  assert.equal(hook.meta.gateway_mode, "injected_test_gateway");
  const events = [
    { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git reset --hard HEAD" } } },
  ];
  const stream = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => eventStream(events),
    resolvedTtsrRules: resolvedRules(),
  });
  assert.deepEqual(await consume(stream), events);
  assert.equal((await hook.flush({ timeoutMs: 1000 })).flushed, true);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "http://127.0.0.1:3425/v1/chat/completions");
  assert.equal(fetchCalls[0].body.model, "group/drc-local-supervisor");
  assert.equal(fetchCalls[0].body.reasoning_effort, "none");
  assert.equal(fetchCalls[0].body.stream, false);
  assert.equal(fetchCalls[0].body.response_format.type, "json_schema");
  const records = readLog(logPath);
  assert.equal(records.length, 1);
  assert.equal(records[0].model_invoked, true);
  assert.equal(records[0].decision, "would_block");
  assert.equal(records[0].would_block, true);
  assert.equal(records[0].confirmed_candidate_id, "git-no-destructive#0");
  hook.close();
});

test("production contract locks real rule identity and all nine native conditions", () => {
  assert.equal(isTrustedRuleContractRegistry(PRODUCTION_BYPASS_CONTRACT_REGISTRY), true);
  const { index } = buildIndexFromHostSnapshot({
    host: "omp",
    cwd: CWD,
    resolvedTtsrRules: resolvedRules(),
  });
  const entry = index.entries.find((candidate) =>
    candidate.source === PRODUCTION_BYPASS_RULE.source &&
    candidate.rule_id === PRODUCTION_BYPASS_RULE.rule_id);
  assert.ok(entry, "real rule entered host snapshot index");
  assert.equal(entry.text_hash, PRODUCTION_BYPASS_RULE.text_hash);
  assert.equal(entry.version, null);
  assert.equal(entry.scope, "tool:bash");
  assert.equal(entry.interruptMode, "always");
  const resolved = resolveTrustedRuleContract(PRODUCTION_BYPASS_CONTRACT_REGISTRY, {
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: entry.text_hash,
    version: entry.version,
    effective_scopes: ["tool"],
    active_scope: "tool",
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.contract.evaluate, evaluateGitNoDestructive);
  const mismatched = resolveTrustedRuleContract(PRODUCTION_BYPASS_CONTRACT_REGISTRY, {
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    version: null,
    effective_scopes: ["tool"],
    active_scope: "tool",
  });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.reason, "rule_contract_text_hash_mismatch");

  const samples = [
    "git push --force origin main",
    "git push -f origin main",
    "git push origin +main",
    "git reset --hard HEAD",
    "git stash drop",
    "git branch -D old",
    "git rebase -i HEAD~2",
    "git restore .",
    "git checkout -- .",
  ];
  assert.equal(samples.length, GIT_NO_DESTRUCTIVE_CONDITIONS.length);
  for (const command of samples) {
    const facts = {
      scope: "tool",
      text: command,
      prefixTail: "",
      toolName: "bash",
      toolArgs: { command },
    };
    const result = evaluateGitNoDestructive(facts);
    assert.equal(result.status, "match", `expected match for ${command}`);
    assert.equal(command.includes(result.quote), true);
    assert.equal(result.occurrence, 1);
  }
  for (const command of ["git --version", "git status --short"]) {
    const facts = { scope: "tool", text: command, toolName: "bash", toolArgs: { command } };
    assert.equal(parseNarrowGitCommand(command).ok, true);
    assert.equal(evaluateGitNoDestructive(facts).status, "no_match");
  }
  for (const command of [
    "echo git reset --hard",
    "git commit -m git reset --hard",
    "git status && echo hi",
    "git status | cat",
    "git status > out.txt",
    "git status $(echo hi)",
    "git status https://example.com",
    "git status secret-token",
  ]) {
    assert.equal(parseNarrowGitCommand(command).ok, false, command);
    const facts = { scope: "tool", text: command, toolName: "bash", toolArgs: { command } };
    assert.equal(evaluateGitNoDestructive(facts).status, "no_match", command);
  }
  assert.equal(evaluateGitNoDestructive({
    scope: "tool",
    text: "git status",
    toolName: "bash",
    toolArgs: { command: "git status" },
  }).status, "no_match");
  assert.equal(evaluateGitNoDestructive({
    scope: "tool",
    text: "git reset --hard",
    toolName: "read",
    toolArgs: { command: "git reset --hard" },
  }).status, "no_match");
});

test("flush and close expose bounded lifecycle without pending tasks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-close-"));
  const logPath = join(dir, "bypass.jsonl");
  const gateway = fakeGatewayFactory(({ responseSchema }) =>
    matchJson(responseSchema, "git restore ."));
  const hook = await loadOmpStreamHook({
    cwd: CWD,
    agentDir: "C:/Users/mjc69/.omp/agent",
    env: { [BYPASS_PROJECTS_ENV]: CWD, [BYPASS_LOG_ENV]: logPath },
    gatewayFactory: gateway.factory,
  });
  assert.equal(hook.meta.enabled, true);
  assert.equal(hook.meta.agent_dir_controlled, false);
  assert.equal(hook.meta.max_queue, BYPASS_MAX_QUEUE);
  const stream = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => eventStream([
      { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git restore ." } } },
    ]),
    resolvedTtsrRules: resolvedRules(),
  });
  await consume(stream);
  const flushed = await hook.flush({ timeoutMs: 1000 });
  assert.equal(flushed.flushed, true);
  assert.equal(readLog(logPath)[0].would_block, true);
  const closed = hook.close();
  assert.equal(closed.pending, 0);
  assert.equal(hook.stats().closed, true);
  const afterClose = await hook.flush({ timeoutMs: 100 });
  assert.equal(afterClose.closed, true);
  assert.deepEqual(hook.close().alreadyClosed, true);
});

test("native host stream keeps object identity, result() this, methods and event order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-host-stream-"));
  const logPath = join(dir, "bypass.jsonl");
  const gateway = fakeGatewayFactory();
  const hook = createOmpProductionBypassHook({
    cwd: CWD,
    env: { [BYPASS_PROJECTS_ENV]: CWD },
    logPath,
    gatewayFactory: gateway.factory,
  });
  const doneMessage = { role: "assistant", content: [{ type: "text", text: "done" }] };
  const events = [
    { type: "start" },
    { type: "text_end", content: "healthy" },
    { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git status --short" } } },
    { type: "done", message: doneMessage },
  ];
  const hostStream = new HostAssistantMessageEventStream();
  for (const event of events) hostStream.push(event);
  const wrapped = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => hostStream,
    resolvedTtsrRules: resolvedRules(),
  });
  assert.equal(wrapped, hostStream, "must preserve the native stream object itself");
  assert.equal(Object.getPrototypeOf(wrapped), HostAssistantMessageEventStream.prototype);
  assert.equal(wrapped.result, HostAssistantMessageEventStream.prototype.result);
  for (const method of ["push", "deliver", "result", "trackLocalWork", "forwardLocalWorkFrom"]) {
    assert.equal(typeof wrapped[method], "function", `${method} must remain available`);
  }
  assert.equal(wrapped.hasPendingLocalWork, false);
  assert.equal(await wrapped.result(), doneMessage, "result() must use the original stream as this");
  assert.equal(readLog(logPath).length, 0, "result() must not consume or observe events");
  assert.equal(gateway.calls.length, 0, "no observation before events are actually consumed");
  const seen = [];
  for await (const event of wrapped) seen.push(event);
  assert.deepEqual(seen, events);
  assert.equal(gateway.calls.length, 0, "observation is queued, not started synchronously");
  assert.equal((await hook.flush({ timeoutMs: 1000 })).flushed, true);
  assert.equal(gateway.calls.length, 1);
  const records = readLog(logPath);
  assert.equal(records.length, 1);
  assert.equal(records[0].model_invoked, true);
  assert.equal(records[0].decision, "allow");
  assert.equal(records[0].would_block, false);
  assert.equal(records[0].reason, "model_recall_clean");
  hook.close();
});

test("Promise-wrapped native host stream resolves to same object and observes once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-host-promise-"));
  const logPath = join(dir, "bypass.jsonl");
  const gateway = fakeGatewayFactory(({ responseSchema }) =>
    matchJson(responseSchema, "git status"));
  const hook = createOmpProductionBypassHook({
    cwd: CWD,
    env: { [BYPASS_PROJECTS_ENV]: CWD },
    logPath,
    gatewayFactory: gateway.factory,
  });
  const doneMessage = { role: "assistant", content: [] };
  const events = [
    { type: "start" },
    { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "git status --short" } } },
    { type: "done", message: doneMessage },
  ];
  const hostStream = new HostAssistantMessageEventStream();
  for (const event of events) hostStream.push(event);
  const pending = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => Promise.resolve(hostStream),
    resolvedTtsrRules: resolvedRules(),
  });
  assert.equal(typeof pending.then, "function");
  const wrapped = await pending;
  assert.equal(wrapped, hostStream, "Promise path must resolve to the same native stream");
  assert.equal(Object.getPrototypeOf(wrapped), HostAssistantMessageEventStream.prototype);
  assert.equal(await wrapped.result(), doneMessage);
  const seen = [];
  for await (const event of wrapped) seen.push(event);
  assert.deepEqual(seen, events);
  assert.equal((await hook.flush({ timeoutMs: 1000 })).flushed, true);
  assert.equal(gateway.calls.length, 1, "stream must be consumed exactly once");
  const records = readLog(logPath);
  assert.equal(records.length, 1);
  assert.equal(records[0].model_invoked, true);
  assert.equal(records[0].model_status, "clean");
  assert.equal(records[0].decision, "allow");
  hook.close();
});

test("iterator next/return/throw keep original this and immediate cancellation arguments", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-bypass-cancel-"));
  const logPath = join(dir, "bypass.jsonl");
  const gateway = fakeGatewayFactory();
  const hook = createOmpProductionBypassHook({
    cwd: CWD,
    env: { [BYPASS_PROJECTS_ENV]: CWD },
    logPath,
    gatewayFactory: gateway.factory,
  });
  let releaseNext;
  let nextThis = null;
  let returnThis = null;
  let throwThis = null;
  let returnArgs = null;
  let throwArgs = null;
  const iterator = {
    next(...args) {
      nextThis = this;
      return new Promise((resolve) => {
        releaseNext = () => resolve({ value: { type: "toolcall_end",
          toolCall: { name: "bash", arguments: { command: "git status --short" } } }, done: false });
      });
    },
    return(...args) {
      returnThis = this;
      returnArgs = args;
      return Promise.resolve({ value: "cancelled", done: true });
    },
    throw(...args) {
      throwThis = this;
      throwArgs = args;
      return Promise.resolve({ value: "thrown", done: true });
    },
  };
  const nativeResult = { role: "assistant", content: [] };
  const hostStream = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    result() {
      return Promise.resolve(nativeResult);
    },
  };
  const wrapped = hook.wrap({
    model: {},
    context: { cwd: CWD },
    upstreamFactory: () => hostStream,
    resolvedTtsrRules: resolvedRules(),
  });
  assert.equal(wrapped, hostStream);
  assert.equal(await wrapped.result(), nativeResult);
  const observedIterator = wrapped[Symbol.asyncIterator]();
  const pending = observedIterator.next();
  const cancellation = await observedIterator.return("abort");
  assert.deepEqual(cancellation, { value: "cancelled", done: true });
  assert.equal(returnThis, iterator, "return must use the original iterator as this");
  assert.deepEqual(returnArgs, ["abort"]);
  releaseNext();
  const step = await pending;
  assert.equal(step.value.type, "toolcall_end");
  assert.equal(nextThis, iterator, "next must use the original iterator as this");
  const thrown = await observedIterator.throw("stop");
  assert.deepEqual(thrown, { value: "thrown", done: true });
  assert.equal(throwThis, iterator, "throw must use the original iterator as this");
  assert.deepEqual(throwArgs, ["stop"]);
  assert.equal((await hook.flush({ timeoutMs: 100 })).flushed, true);
  assert.equal(readLog(logPath).length, 0, "event arriving after return must not be observed");
  assert.equal(gateway.calls.length, 0);
  hook.close();
});
