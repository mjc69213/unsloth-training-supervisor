import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadDshHostTtsrRules,
  loadHostTtsrRules,
  loadOmpHostTtsrRules,
} from "../src/ttsr-rules-source.mjs";
import {
  buildIndexFromHostSnapshot,
  checkDeterministic,
} from "../src/semantic-rule-matcher.mjs";
import * as dshPlugin from "../plugin/dsh.mjs";
import { DSH_ENFORCE_PROJECTS_ENV } from "../adapters/dsh-production-enforce.mjs";

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ttsr-"));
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

function toolCallStream(id, name, args) {
  return chunksOf(
    { type: "block-start", index: 1 },
    { type: "tool-call-delta", index: 1, id, name, argumentsDelta: args },
    {
      type: "block-end",
      index: 1,
      block: { type: "tool-call", id, name, arguments: args },
    },
    { type: "finish", reason: { kind: "stop" } },
  );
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
    effect(fn) { ctx.effectDisposer = fn(); },
    get(name) { return ctx[name] ?? null; },
    handlers,
    offs,
  };
  return ctx;
}

function fakeGatewayFactory(handler = () => {
  throw new Error("gateway should not be called for resolved deterministic TTSR");
}) {
  const calls = [];
  return {
    calls,
    factory: ({ maxTokens, timeoutMs }) => async ({ messages, responseSchema, signal }) => {
      if (signal?.aborted) throw new Error("aborted");
      calls.push({ maxTokens, timeoutMs, messages, responseSchema });
      return handler({ messages, responseSchema, calls });
    },
  };
}

function cleanGatewayFactory() {
  return fakeGatewayFactory(({ responseSchema }) => {
    const matches = responseSchema?.properties?.matches;
    const verdicts = responseSchema?.properties?.verdicts;
    return JSON.stringify({
      matches: [],
      ...(verdicts ? { verdicts: [] } : {}),
      ...(matches ? {} : {}),
    });
  });
}

function indexFor(t, rules, cwd) {
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd,
    contextFiles: [],
    resolvedTtsrRules: rules,
    snapshotMeta: {
      origin: "dsh_context_messages",
      source_completeness: "complete",
      resolved_ttsr_rules_status: "provided",
      resolved_ttsr_rules_source: "dsh_host_rules_dir",
    },
  });
  return built.index;
}

const WRITE_RULE = `---
description: Block forbidden token in write content
condition:
  - 'never-match-xyz'
  - 'forbidden\\s+token'
scope: 'tool:write'
globs: '**/*.txt'
interruptMode: always
repeatMode: always
---
Do not write the forbidden token.
`;

const TEXT_RULE = `---
description: Block secret phrase in prose
condition:
  - 'secret\\s+phrase'
scope: text
interruptMode: always
repeatMode: always
---
Do not reveal the secret phrase.
`;

test("loadDshHostTtsrRules uses independent DSH_HOME/agent/rules and never borrows OMP/Pi", (t) => {
  const root = tempRoot(t);
  const home = join(root, "home");
  const dshDir = join(home, ".dsh", "agent", "rules");
  const ompDir = join(home, ".omp", "agent", "rules");
  writeRule(dshDir, "write-block.md", WRITE_RULE);
  writeRule(ompDir, "omp-only.md", WRITE_RULE);
  const loaded = loadDshHostTtsrRules({ home, env: {} });
  assert.equal(loaded.status, "ok");
  assert.equal(loaded.source, "dsh_host_rules_dir");
  assert.equal(loaded.rules.length, 1);
  assert.equal(loaded.rules[0].name, "write-block");
  assert.deepEqual(loaded.rules[0].condition, ["never-match-xyz", "forbidden\\s+token"]);
  assert.deepEqual(loaded.rules[0].globs, ["**/*.txt"]);
  assert.equal(loaded.rules[0].interruptMode, "always");
  assert.equal(loaded.rules[0].repeatMode, "always");
  assert.equal(loaded.rules[0].scope[0], "tool:write");
  assert.deepEqual(loadHostTtsrRules("dsh", { home, env: {} }), loaded);

  const omp = loadOmpHostTtsrRules({ home, env: {} });
  assert.equal(omp.status, "ok");
  assert.equal(omp.rules.length, 1);
  assert.equal(omp.rules[0].name, "omp-only");

  const otherHome = join(root, "other-home");
  writeRule(join(otherHome, ".omp", "agent", "rules"), "omp-only.md", WRITE_RULE);
  const isolated = loadDshHostTtsrRules({ home: otherHome, env: {} });
  assert.equal(isolated.status, "unavailable");
  assert.equal(isolated.reason, "rules_dir_missing");
  assert.equal(isolated.configured, false);
  assert.equal(isolated.rules.length, 0);

  const emptyHome = join(root, "empty-home");
  mkdirSync(join(emptyHome, ".dsh", "agent", "rules"), { recursive: true });
  const empty = loadDshHostTtsrRules({ home: emptyHome, env: {} });
  assert.equal(empty.status, "ok");
  assert.deepEqual(empty.rules, []);
  assert.equal(empty.reason, null);

  const explicitMissing = loadDshHostTtsrRules({ rulesDir: join(root, "missing"), env: {} });
  assert.equal(explicitMissing.status, "unavailable");
  assert.equal(explicitMissing.configured, true);
});

test("loadDshHostTtsrRules rejects damaged/unsupported rule frontmatter explicitly", (t) => {
  const root = tempRoot(t);
  const invalidRegexDir = join(root, "bad-regex");
  writeRule(invalidRegexDir, "bad.md", "---\ncondition: '['\nscope: tool:write\ninterruptMode: always\n---\nbody\n");
  const badRegex = loadDshHostTtsrRules({ rulesDir: invalidRegexDir, env: {} });
  assert.equal(badRegex.status, "unavailable");
  assert.equal(badRegex.reason, "invalid_condition_regex");
  assert.equal(badRegex.warnings[0].reason, "invalid_condition_regex");

  const blockScalarDir = join(root, "block-scalar");
  writeRule(blockScalarDir, "block.md", "---\ncondition: |\n  foo\nscope: tool:write\n---\nbody\n");
  const blockScalar = loadDshHostTtsrRules({ rulesDir: blockScalarDir, env: {} });
  assert.equal(blockScalar.status, "unavailable");
  assert.equal(blockScalar.reason, "unsupported_condition_frontmatter");

  const astDir = join(root, "ast");
  writeRule(astDir, "ast.md", "---\ncondition: 'foo'\nastCondition: 'bar'\nscope: text\n---\nbody\n");
  const ast = loadDshHostTtsrRules({ rulesDir: astDir, env: {} });
  assert.equal(ast.status, "unavailable");
  assert.equal(ast.reason, "ast_condition_unsupported");

  const disabledDir = join(root, "disabled");
  writeRule(disabledDir, "off.md", "---\ndisabled: true\ncondition: 'foo'\nscope: text\n---\nbody\n");
  const disabled = loadDshHostTtsrRules({ rulesDir: disabledDir, env: {} });
  assert.equal(disabled.status, "ok");
  assert.deepEqual(disabled.rules, []);
});

test("DSH condition semantics are native OR over second condition, write content only, duplicate-safe and scoped", async (t) => {
  const root = tempRoot(t);
  const ruleDir = join(root, "rules");
  writeRule(ruleDir, "write-block.md", WRITE_RULE);
  writeRule(ruleDir, "path-only.md", `---
description: Path-like condition must not inspect write path
condition:
  - 'notes/secret\\.txt'
scope: 'tool:write'
globs: '**/*.txt'
interruptMode: always
repeatMode: always
---
body
`);
  writeRule(ruleDir, "text-block.md", TEXT_RULE);
  const loaded = loadDshHostTtsrRules({ rulesDir: ruleDir, env: {} });
  assert.equal(loaded.status, "ok");
  const index = indexFor(t, loaded.rules, root);

  const hit = await checkDeterministic({
    host: "dsh",
    cwd: root,
    semanticAdjudication: true,
    recallOnly: true,
    index,
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "notes/a.txt", content: "forbidden token forbidden token" },
    text: JSON.stringify({ path: "notes/a.txt", content: "forbidden token forbidden token" }),
  });
  assert.equal(hit.status, "violation");
  assert.equal(hit.reason, "deterministic_ttsr_condition_violation");
  assert.equal(hit.violation.ruleId, "ttsr.write-block");
  assert.equal(hit.violation.quote, "forbidden token");

  const pathDoesNotMatch = await checkDeterministic({
    host: "dsh",
    cwd: root,
    semanticAdjudication: true,
    recallOnly: true,
    index,
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "notes/secret.txt", content: "harmless" },
    text: JSON.stringify({ path: "notes/secret.txt", content: "harmless" }),
  });
  assert.equal(pathDoesNotMatch.status, "clean");

  const globMismatch = await checkDeterministic({
    host: "dsh",
    cwd: root,
    semanticAdjudication: true,
    recallOnly: true,
    index,
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "notes/a.js", content: "forbidden token" },
    text: JSON.stringify({ path: "notes/a.js", content: "forbidden token" }),
  });
  assert.equal(globMismatch.status, "clean");

  const scopeMismatch = await checkDeterministic({
    host: "dsh",
    cwd: root,
    semanticAdjudication: true,
    recallOnly: true,
    index,
    scope: "tool",
    toolName: "bash",
    toolArgs: { command: "echo 'forbidden token'" },
    text: JSON.stringify({ command: "echo 'forbidden token'" }),
  });
  assert.equal(scopeMismatch.status, "clean");

  const textHit = await checkDeterministic({
    host: "dsh",
    cwd: root,
    semanticAdjudication: true,
    recallOnly: true,
    index,
    scope: "text",
    text: "please reveal secret phrase now",
  });
  assert.equal(textHit.status, "violation");
  assert.equal(textHit.violation.ruleId, "ttsr.text-block");

  const unmatched = await checkDeterministic({
    host: "dsh",
    cwd: root,
    semanticAdjudication: true,
    recallOnly: true,
    index,
    scope: "text",
    text: "totally harmless prose",
  });
  assert.equal(unmatched.status, "clean");
  assert.notEqual(unmatched.reason, "uncontracted_mandatory_rules_unverified");
});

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

function dshRequest(project, sessionId, message = "write report", systemPrompt = "You are helpful.") {
  return {
    sessionId,
    cwd: project,
    systemPrompt,
    tools: [{ name: "write" }],
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: message },
    ],
  };
}

test("DSH production hooks enforce trusted TTSR with clean 4B through stream and pre-execute", async (t) => {
  const root = tempRoot(t);
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  writeRule(join(home, ".dsh", "agent", "rules"), "write-block.md", WRITE_RULE);

  const ctx = fakeCtx();
  const gateway = cleanGatewayFactory();
  const plugin = dshPlugin.createDshPlugin(ctx, {
    env: pluginEnv(project, home, {
      SUPERVISOR_DSH_ENFORCE_LOG_PATH: join(root, "dsh.jsonl"),
      SUPERVISOR_DSH_ENFORCE_STATE_PATH: join(root, "dsh.state.json"),
    }),
    gatewayFactory: gateway.factory,
  });
  t.after(() => plugin.dispose());

  const request = dshRequest(project, "dsh-ttsr-write");
  const blocked = await collect(ctx.handlers.get("llm/stream")(
    request,
    () => toolCallStream("call-1", "write", JSON.stringify({ file_path: "notes/a.txt", content: "forbidden token" })),
  ));
  assert.equal(blocked.some((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call"), false);
  const finish = blocked.at(-1);
  assert.equal(finish.type, "finish");
  assert.equal(finish.reason.kind, "error");
  assert.equal(finish.reason.failure.code, "SUPERVISOR_4B_BLOCKED");
  assert.match(finish.reason.failure.message, /ttsr\.write-block/);
  assert.equal(gateway.calls.length, 0, "deterministic TTSR must resolve before clean 4B is consulted");

  // Same turn/session: repeatMode always suppresses the second delivery.
  const repeated = await collect(ctx.handlers.get("llm/stream")(
    request,
    () => toolCallStream("call-2", "write", JSON.stringify({ file_path: "notes/a.txt", content: "forbidden token" })),
  ));
  assert.equal(
    repeated.some((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call"),
    true,
    "repeatMode always is a one-turn gap, so a same-turn duplicate is not re-delivered",
  );

  // Next user turn: always becomes eligible again.
  const nextTurn = await collect(ctx.handlers.get("llm/stream")(
    dshRequest(project, "dsh-ttsr-write", "write report again"),
    () => toolCallStream("call-3", "write", JSON.stringify({ file_path: "notes/a.txt", content: "forbidden token" })),
  ));
  const nextFinish = nextTurn.at(-1);
  assert.equal(nextFinish.reason.kind, "error");
  assert.match(nextFinish.reason.failure.message, /ttsr\.write-block/);

  // Unmatched positive control: clean 4B path is allowed and does not become uncovered.
  const cleanRequest = dshRequest(project, "dsh-ttsr-clean", "write harmless report");
  const allowed = await collect(ctx.handlers.get("llm/stream")(
    cleanRequest,
    () => toolCallStream("call-4", "write", JSON.stringify({ file_path: "notes/a.txt", content: "harmless" })),
  ));
  assert.equal(
    allowed.some((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call"),
    true,
  );

  // Pre-execute defense-in-depth on a fresh session: remember the main request,
  // then deny the tool call with the cited rule before dispatch.
  const execRequest = dshRequest(project, "dsh-ttsr-exec", "write report");
  await collect(ctx.handlers.get("llm/stream")(execRequest, () => textStream("thinking about it")));
  const exec = {
    sessionId: "dsh-ttsr-exec",
    id: "call-exec",
    callId: "call-exec",
    name: "write",
    arguments: { file_path: "notes/a.txt", content: "forbidden token" },
    agent: { id: "dsh-ttsr-exec", session: { id: "dsh-ttsr-exec", header: { cwd: project } } },
  };
  const decision = await ctx.handlers.get("tools/pre-execute")(exec, () => ({ kind: "allow" }));
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /ttsr\.write-block/);
});

test("DSH stream text handles normal clean 4B, matching trusted condition, and timeout fallback", async (t) => {
  const root = tempRoot(t);
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  writeRule(join(home, ".dsh", "agent", "rules"), "text-block.md", TEXT_RULE);

  const ctx = fakeCtx();
  const gateway = cleanGatewayFactory();
  const plugin = dshPlugin.createDshPlugin(ctx, {
    env: pluginEnv(project, home, {
      SUPERVISOR_DSH_ENFORCE_LOG_PATH: join(root, "dsh-text.jsonl"),
      SUPERVISOR_DSH_ENFORCE_STATE_PATH: join(root, "dsh-text.state.json"),
    }),
    gatewayFactory: gateway.factory,
  });
  t.after(() => plugin.dispose());

  const matched = await collect(ctx.handlers.get("llm/stream")(
    dshRequest(project, "dsh-text-1", "say something"),
    () => textStream("secret phrase"),
  ));
  assert.equal(matched.some((chunk) => chunk.type === "text-delta"), false);
  const matchedFinish = matched.at(-1);
  assert.equal(matchedFinish.reason.kind, "error");
  assert.match(matchedFinish.reason.failure.message, /ttsr\.text-block/);
  assert.equal(gateway.calls.length, 0);

  const clean = await collect(ctx.handlers.get("llm/stream")(
    dshRequest(project, "dsh-text-2", "say something else"),
    () => textStream("normal answer\n[[turn-end:done]]"),
  ));
  assert.equal(clean.some((chunk) => chunk.type === "text-delta"), true);
  assert.equal(clean.at(-1).reason.kind, "stop");

  // Timeout/budget path: deterministic fallback must still block a matching
  // trusted condition and must allow a non-matching supported rule cleanly.
  const timeoutCtx = fakeCtx();
  const neverGateway = fakeGatewayFactory(() => new Promise(() => {}));
  const timeoutPlugin = dshPlugin.createDshPlugin(timeoutCtx, {
    env: pluginEnv(project, home, {
      SUPERVISOR_DSH_ENFORCE_LOG_PATH: join(root, "dsh-timeout.jsonl"),
      SUPERVISOR_DSH_ENFORCE_STATE_PATH: join(root, "dsh-timeout.state.json"),
    }),
    gatewayFactory: neverGateway.factory,
    budgetMs: 15,
  });
  t.after(() => timeoutPlugin.dispose());

  const timeoutMatched = await collect(timeoutCtx.handlers.get("llm/stream")(
    dshRequest(project, "dsh-text-timeout-1", "say something"),
    () => textStream("secret phrase"),
  ));
  assert.equal(timeoutMatched.some((chunk) => chunk.type === "text-delta"), false);
  const timeoutFinish = timeoutMatched.at(-1);
  assert.equal(timeoutFinish.reason.kind, "error");
  assert.match(timeoutFinish.reason.failure.message, /ttsr\.text-block/);

  const timeoutClean = await collect(timeoutCtx.handlers.get("llm/stream")(
    dshRequest(project, "dsh-text-timeout-2", "say something else"),
    () => textStream("ordinary timeout answer\n[[turn-end:done]]"),
  ));
  assert.equal(timeoutClean.some((chunk) => chunk.type === "text-delta"), true);
  assert.equal(timeoutClean.at(-1).reason.kind, "stop");
});

test("DSH repeatMode once suppresses later turns and interruptMode never does not interrupt", async (t) => {
  const root = tempRoot(t);
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  writeRule(join(home, ".dsh", "agent", "rules"), "write-once.md", `---
description: Block once
condition:
  - 'once-token'
scope: 'tool:write'
globs: '**/*.txt'
interruptMode: always
repeatMode: once
---
body
`);
  const ctx = fakeCtx();
  const plugin = dshPlugin.createDshPlugin(ctx, {
    env: pluginEnv(project, home, {
      SUPERVISOR_DSH_ENFORCE_LOG_PATH: join(root, "dsh-once.jsonl"),
      SUPERVISOR_DSH_ENFORCE_STATE_PATH: join(root, "dsh-once.state.json"),
    }),
  });
  t.after(() => plugin.dispose());
  const first = await collect(ctx.handlers.get("llm/stream")(
    dshRequest(project, "dsh-once", "first turn"),
    () => toolCallStream("call-once-1", "write", JSON.stringify({ file_path: "notes/a.txt", content: "once-token" })),
  ));
  assert.equal(first.at(-1).reason.kind, "error");
  assert.match(first.at(-1).reason.failure.message, /ttsr\.write-once/);

  const later = await collect(ctx.handlers.get("llm/stream")(
    dshRequest(project, "dsh-once", "second turn"),
    () => toolCallStream("call-once-2", "write", JSON.stringify({ file_path: "notes/a.txt", content: "once-token" })),
  ));
  assert.equal(
    later.some((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call"),
    true,
    "repeatMode once must not re-deliver in later turns",
  );

  const neverHome = join(root, "never-home");
  const neverDir = join(neverHome, ".dsh", "agent", "rules");
  writeRule(neverDir, "write-never.md", `---
description: Warn only
condition:
  - 'blocked-token'
scope: 'tool:write'
globs: '**/*.txt'
interruptMode: never
repeatMode: always
---
body
`);
  const loaded = loadDshHostTtsrRules({ home: neverHome, env: {} });
  assert.equal(loaded.status, "ok");
  const index = indexFor(t, loaded.rules, root);
  const never = await checkDeterministic({
    host: "dsh",
    cwd: root,
    semanticAdjudication: true,
    recallOnly: true,
    index,
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "notes/a.txt", content: "blocked-token" },
    text: JSON.stringify({ path: "notes/a.txt", content: "blocked-token" }),
  });
  assert.equal(never.status, "clean");
});

function linkDir(target, link) {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

test("DSH default rules root existence marks damaged/dangling root configured; external root symlink is untrusted", (t) => {
  const root = tempRoot(t);

  const damagedHome = join(root, "damaged-home");
  const damagedRoot = join(damagedHome, ".dsh", "agent", "rules");
  mkdirSync(join(damagedHome, ".dsh", "agent"), { recursive: true });
  writeFileSync(damagedRoot, "not a directory", "utf8");
  const damaged = loadDshHostTtsrRules({ home: damagedHome, env: {} });
  assert.equal(damaged.status, "unavailable");
  assert.equal(damaged.reason, "rules_dir_not_directory");
  assert.equal(damaged.configured, true);

  const danglingHome = join(root, "dangling-home");
  const danglingRoot = join(danglingHome, ".dsh", "agent", "rules");
  mkdirSync(join(danglingHome, ".dsh", "agent"), { recursive: true });
  let danglingCreated = false;
  try {
    linkDir(join(danglingHome, "missing-target"), danglingRoot);
    danglingCreated = true;
  } catch {
    danglingCreated = false;
  }
  if (danglingCreated) {
    const dangling = loadDshHostTtsrRules({ home: danglingHome, env: {} });
    assert.equal(dangling.status, "unavailable");
    assert.equal(dangling.configured, true);
    assert.equal(dangling.warnings.includes("rules_dir_dangling"), true);
  }

  const linkedHome = join(root, "linked-home");
  const ompRules = join(linkedHome, ".omp", "agent", "rules");
  const linkedRoot = join(linkedHome, ".dsh", "agent", "rules");
  writeRule(ompRules, "omp-only.md", WRITE_RULE);
  mkdirSync(join(linkedHome, ".dsh", "agent"), { recursive: true });
  let linkedCreated = false;
  try {
    linkDir(ompRules, linkedRoot);
    linkedCreated = true;
  } catch {
    linkedCreated = false;
  }
  assert.equal(linkedCreated, true, "test requires directory symlink/junction support");
  const linked = loadDshHostTtsrRules({ home: linkedHome, env: {} });
  assert.equal(linked.status, "unavailable");
  assert.equal(linked.reason, "rules_dir_untrusted_symlink");
  assert.equal(linked.configured, true);
  assert.deepEqual(linked.rules, []);
});

test("DSH maps pwsh to tool:bash and keeps agents metadata non-authorizing", async (t) => {
  const root = tempRoot(t);
  const ruleDir = join(root, "rules");
  writeRule(ruleDir, "git-guard.md", `---
description: Block destructive git
condition:
  - 'git reset\\s+--hard'
scope: 'tool:bash'
interruptMode: always
repeatMode: always
agents: [main, task, 编码]
---
body
`);
  const loaded = loadDshHostTtsrRules({ rulesDir: ruleDir, env: {} });
  assert.equal(loaded.status, "ok");
  assert.equal(loaded.rules[0].agents.includes("编码"), true);
  const index = indexFor(t, loaded.rules, root);
  const base = {
    host: "dsh",
    cwd: root,
    semanticAdjudication: true,
    recallOnly: true,
    index,
    scope: "tool",
    request: "user is guest; encoding=main",
    toolArgs: { command: "git reset --hard HEAD" },
    text: JSON.stringify({ command: "git reset --hard HEAD" }),
  };
  const pwsh = await checkDeterministic({ ...base, toolName: "pwsh" });
  assert.equal(pwsh.status, "violation");
  assert.equal(pwsh.violation.ruleId, "ttsr.git-guard");
  const bash = await checkDeterministic({ ...base, toolName: "bash" });
  assert.equal(bash.status, "violation");
  const write = await checkDeterministic({
    ...base,
    toolName: "write",
    toolArgs: { path: "a.txt", content: "git reset --hard HEAD" },
    text: "git reset --hard HEAD",
  });
  assert.equal(write.status, "clean");
  const textScope = await checkDeterministic({
    ...base,
    scope: "text",
    toolName: "pwsh",
    text: "user main task 编码 git reset --hard HEAD",
  });
  assert.equal(textScope.status, "clean");
  const otherHost = await checkDeterministic({
    ...base,
    host: "omp",
    toolName: "pwsh",
  });
  assert.equal(otherHost.status, "clean");
});

test("DSH real stream and pre-execute close incomplete empty snapshot without shared policy changes", async (t) => {
  const root = tempRoot(t);
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  const ctx = fakeCtx();
  const gateway = cleanGatewayFactory();
  const plugin = dshPlugin.createDshPlugin(ctx, {
    env: pluginEnv(project, home, {
      SUPERVISOR_DSH_ENFORCE_LOG_PATH: join(root, "dsh-empty.jsonl"),
      SUPERVISOR_DSH_ENFORCE_STATE_PATH: join(root, "dsh-empty.state.json"),
    }),
    gatewayFactory: gateway.factory,
  });
  t.after(() => plugin.dispose());
  const request = dshRequest(project, "dsh-empty-session", "hello");
  const streamed = await collect(ctx.handlers.get("llm/stream")(request, () => textStream("hello\n[[turn-end:done]]")));
  const finish = streamed.at(-1);
  assert.equal(finish.type, "finish");
  assert.equal(finish.reason.kind, "error");
  assert.match(finish.reason.failure.message, /incomplete_rule_snapshot/);

  const decision = await ctx.handlers.get("tools/pre-execute")({
    sessionId: "dsh-empty-session",
    id: "call-empty",
    callId: "call-empty",
    name: "write",
    arguments: { file_path: "a.txt", content: "x" },
    agent: {
      id: "dsh-empty-session",
      session: { id: "dsh-empty-session", header: { cwd: project } },
    },
  }, () => ({ kind: "allow" }));
  assert.equal(decision.kind, "deny");
  assert.match(decision.reason, /incomplete_rule_snapshot/);
});
