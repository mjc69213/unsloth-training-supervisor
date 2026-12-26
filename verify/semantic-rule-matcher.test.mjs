import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_CHECK_BUDGET_MS,
  DEFAULT_MAX_CARDS_PER_PAGE,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_TOKENS,
  buildIndexFromHostSnapshot,
  check,
  createSemanticRuleMatcher,
  ingestHostRuleSnapshot,
  validateUnreleasedEvidence,
} from "../src/semantic-rule-matcher.mjs";
import {
  RULE_CONTRACT_SCHEMA_VERSION,
  createTrustedRuleContractRegistry,
  isTrustedRuleContractRegistry,
  resolveTrustedRuleContract,
} from "../src/rule-contracts.mjs";
import { sha256Text, verifyRuleIndex } from "../src/output-review.mjs";
import { createMagpieMemoryCatalogProvider } from "../adapters/magpie-memory-catalog.mjs";
import { DEFAULT_INTERACTION_BUDGET_MS } from "../adapters/semantic-stream-coordinator.mjs";
import { createThreeSourceContractRegistry } from "../adapters/three-source-enforce.mjs";
import { BOM_WRITE_FULL_TEXT, markBomWriteNewFile } from "../src/production-pilot-rule.mjs";

const matchClaim = (quote, occurrence = 1) => () => ({ status: "match", quote, occurrence });
const noMatch = () => ({ status: "no_match" });
const unknownResult = () => ({ status: "unknown" });

function effectiveScopesForEntry(entry) {
  const tokens = String(entry?.scope ?? "").toLowerCase()
    .split(/[,\s;/|]+/u).map((token) => token.trim()).filter(Boolean);
  if (tokens.length === 0) {
    return entry?.source === "agents_md" || entry?.source === "magpie_memory"
      ? ["text", "thinking", "tool"] : [];
  }
  const wildcard = tokens.some((token) => ["*", "all", "any", "everywhere"].includes(token));
  const scopes = new Set();
  if (wildcard || tokens.some((token) => [
    "text", "output", "response", "assistant", "final", "visible", "request", "context",
    "prose", "prose-only", "prose_only", "proseonly", "both",
  ].includes(token) || token.startsWith("text:"))) {
    scopes.add("text");
  }
  if (wildcard || tokens.some((token) => [
    "tool", "tools", "tool_call", "tool_use", "pre_execution", "execution",
    "tool-only", "tool_only", "toolonly", "tool-call", "both",
  ].includes(token) || token.startsWith("tool:"))) {
    scopes.add("tool");
  }
  if (wildcard || tokens.some((token) => [
    "thinking", "think", "reasoning", "thought", "analysis",
    "thinking-only", "reasoning-only",
  ].includes(token) || token.startsWith("thinking:"))) {
    scopes.add("thinking");
  }
  return [...scopes].sort();
}

function buildContracts(index, specs) {
  const definitions = [];
  for (const entry of index.entries) {
    const spec = specs?.[entry.rule_id];
    if (!spec) continue;
    const normalized = typeof spec === "function" ? { evaluate: spec } : spec;
    definitions.push({
      source: entry.source,
      rule_id: entry.rule_id,
      text_hash: entry.text_hash,
      rule_version: entry.version ?? null,
      scopes: normalized.scopes ?? effectiveScopesForEntry(entry),
      evaluate: normalized.evaluate,
    });
  }
  return createTrustedRuleContractRegistry(definitions);
}

function buildIndex(snapshot) {
  return buildIndexFromHostSnapshot({
    host: snapshot.host ?? "omp",
    cwd: snapshot.cwd ?? "D:/work/demo",
    ...snapshot,
  }).index;
}

function contractsForSnapshot(snapshot, specs) {
  return buildContracts(buildIndex(snapshot), specs);
}

function contractsForAllEntries(index, evaluate, scopesFor = effectiveScopesForEntry) {
  const specs = {};
  for (const entry of index.entries) {
    specs[entry.rule_id] = { scopes: scopesFor(entry), evaluate };
  }
  return buildContracts(index, specs);
}

function messagesCharsForTest(messages) {
  return messages.reduce((sum, message) => sum + String(message?.content ?? "").length, 0);
}

function makeGateway(handler) {
  const calls = [];
  const gatewayFactory = ({ maxTokens, timeoutMs }) => {
    const record = { maxTokens, timeoutMs };
    calls.push(record);
    return async ({ messages, signal, responseSchema }) => {
      record.messages = messages;
      record.signal = signal;
      record.responseSchema = responseSchema;
      return handler({ messages, signal, responseSchema, record, calls });
    };
  };
  return { gatewayFactory, calls };
}

function modelMatchIndex(index, quote) {
  return JSON.stringify({ matches: [{ rule_index: index, quote }] });
}

function smokeSnapshot(rules, extra = {}) {
  return {
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "injected/AGENTS.md", rules }],
    resolvedTtsrRules: [],
    ...extra,
  };
}

function providerEnvelope(text) {
  return JSON.stringify({ content: [{ type: "text", text }] });
}

function contextEnvelope(project) {
  return JSON.stringify({ structuredContent: { project } });
}

test("host snapshot ingests structured context, resolved TTSR and complete memory without liveRuleCatalog", () => {
  const built = buildIndexFromHostSnapshot({
    host: "pi",
    cwd: "D:/work/demo",
    contextFiles: [{
      path: "injected/AGENTS.md",
      scope: ["text"],
      interruptible: true,
      priority: 20,
      rules: [{ id: "r-context", text: "不得泄露凭据。", hard: true }],
    }],
    resolvedTtsrRules: [{
      id: "r-ttsr",
      name: "tool-path",
      text: "读取仓库外文件前确认。",
      scope: ["tool"],
      interruptible: true,
      tool_names: ["read"],
      path_patterns: ["src/**"],
      priority: 30,
    }],
    publishedMemoryEntries: [{
      id: "mem.pub.old",
      source: "magpie_memory",
      title: "profile",
      text: "旧发布块",
      priority: 600,
      scope: ["text"],
    }],
    memoryCatalog: {
      ok: true,
      status: "ok",
      records: [{
        id: "m_new",
        kind: "rule",
        scope: "global",
        tags: [],
        pinned: false,
        updated: "2026-12-15T10:00:00Z",
        text: "最终回复中不得出现蓝色香蕉。",
        why: null,
      }],
      truncated: false,
      counts: { total: 1, global: 1, project: 0, deduped: 0 },
      kinds: { rule: 1 },
      scope: "global+project",
      project_source: "process_cwd",
      project_key_verified: true,
    },
  });
  assert.equal(built.catalog.snapshot_meta.origin, "host_injected");
  assert.equal(built.catalog.snapshot_meta.memory_catalog_applied, true);
  assert.equal(built.catalog.snapshot_meta.resolved_ttsr_count, 1);
  assert.equal(built.index.count, 3);
  const ttsr = built.index.entries.find((entry) => entry.rule_id === "r-ttsr");
  assert.deepEqual(ttsr.tool_names, ["read"]);
  assert.deepEqual(ttsr.path_patterns, ["src/**"]);
  assert.equal(built.index.entries.some((entry) => entry.rule_id === "mem.pub.old"), false);
  const memory = built.index.entries.find((entry) => entry.rule_id === "mem.m_new");
  assert.equal(memory.source, "magpie_memory");
  assert.equal(memory.reviewable, true);
  assert.equal(verifyRuleIndex(built.index).ok, true);
});

test("check performs one 4B card call and returns a contract-verified violation", async () => {
  const ruleText = "最终回复中不得出现‘蓝色香蕉’；出现时删除该短语。";
  const snapshot = smokeSnapshot([{
    id: "r-banana",
    title: "RULE_TITLE_SECRET",
    text: ruleText,
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-banana": { scopes: ["text"], evaluate: matchClaim("蓝色香蕉") },
  });
  const gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(index, "蓝色香蕉");
  });
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    request: "请说明",
    text: "这是蓝色香蕉的说明。",
    scope: "text",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "violation_detected");
  assert.equal(result.snapshot_origin, "host_injected");
  assert.equal(result.violation.ruleId, "r-banana");
  assert.equal(result.violation.ruleText, ruleText);
  assert.match(result.violation.ruleHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.violation.quote, "蓝色香蕉");
  assert.equal(result.confirmed_candidate_id, "r-banana#0");
  assert.equal(result.violation.candidateId, "r-banana#0");
  assert.match(result.violation.contractHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.rule_contract_hash, ruleContracts.registry_hash);
  assert.deepEqual(Object.keys(result.violation).sort(), [
    "candidateId", "contractHash", "quote", "ruleHash", "ruleId", "ruleText",
  ]);
  assert.match(result.reminder, /^命中规则 r-banana: /);
  assert.equal(result.model_calls, 1);
  assert.equal(result.pages_total, 1);
  assert.equal(result.pages_checked, 1);
  assert.equal(result.incomplete, false);
  assert.equal(gateway.calls.length, 1);
  assert.equal(gateway.calls[0].maxTokens, DEFAULT_MAX_TOKENS);
  assert.equal(
    gateway.calls[0].responseSchema.properties.matches.items.properties.rule_index.enum[0],
    0,
  );
  assert.equal(gateway.calls[0].responseSchema.properties.confirmation, undefined);
  assert.equal(Object.hasOwn(gateway.calls[0].responseSchema.properties, "confirmation"), false);
  const prompt = gateway.calls[0].messages[1].content;
  assert.match(prompt, /^\[0\] \[text\] /m);
  assert.ok(prompt.includes("这是蓝色香蕉的说明。"));
  assert.equal(prompt.includes("RULE_TITLE_SECRET"), false);
  assert.equal(prompt.includes("r-banana"), false);
  assert.match(gateway.calls[0].messages[0].content, /程序化可信规则契约/);
});

test("evidence must be in the unreleased fragment or cross the approved boundary", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-danger",
    text: "不得出现危险词。",
    scope: ["text"],
    interruptible: true,
  }]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-danger": { scopes: ["text"], evaluate: matchClaim("危险词") },
  });
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    request: "测试",
    scope: "text",
    hostSnapshot: snapshot,
    ruleContracts,
  };
  const match = () => makeGateway(() => modelMatchIndex(0, "危险词"));

  let gateway = match();
  let result = await check({
    ...base,
    approvedText: "已批准的危险词前缀",
    text: "安全内容。",
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "evidence_already_released");
  assert.equal(result.violation, undefined);
  assert.equal(gateway.calls.length, 1);

  gateway = match();
  result = await check({
    ...base,
    approvedText: "前文危险",
    text: "词已出现在新片段。",
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.quote, "危险词");

  gateway = match();
  result = await check({
    ...base,
    approvedText: "危险词",
    text: "新片段危险词。",
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "evidence_not_unique");
  assert.equal(result.violation, undefined);

  const releasedOnly = validateUnreleasedEvidence({
    quote: "危险词", prefixTail: "危险词旧内容", text: "安全",
  });
  assert.equal(releasedOnly.ok, false);
  assert.equal(releasedOnly.reason, "evidence_already_released");

  const overlapping = validateUnreleasedEvidence({
    quote: "aa", prefixTail: "a", text: "aa",
  });
  assert.equal(overlapping.ok, false);
  assert.equal(overlapping.reason, "evidence_not_unique");
  const uniqueBoundary = validateUnreleasedEvidence({
    quote: "危险词", prefixTail: "前文危险", text: "词已出现。",
  });
  assert.equal(uniqueBoundary.ok, true);
  assert.equal(uniqueBoundary.boundary, true);
});

test("tool scope prefilters by resolved tool name and observable path metadata", async () => {
  const snapshot = {
    host: "pi",
    cwd: "D:/work/demo",
    contextFiles: [],
    resolvedTtsrRules: [
      {
        id: "r-read-src",
        text: "读取源码文件前检查上下文。",
        scope: ["tool"],
        interruptible: true,
        tool_names: ["read"],
        path_patterns: ["src/**"],
        priority: 30,
      },
      {
        id: "r-bash",
        text: "执行命令前确认目标。",
        scope: ["tool"],
        interruptible: true,
        tool_names: ["bash"],
        priority: 20,
      },
      {
        id: "r-unknown",
        text: "未知范围规则。",
        scope: ["mystery"],
        interruptible: true,
      },
    ],
  };
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-read-src": { scopes: ["tool"], evaluate: matchClaim("检查上下文") },
    "r-bash": { scopes: ["tool"], evaluate: noMatch },
  });
  let gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(index, "检查上下文");
  });
  let result = await check({
    host: "pi",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "read",
    toolMeta: { paths: ["D:/work/demo/src/app.js"] },
    toolArgs: { path: "D:/work/demo/src/app.js" },
    request: "读取文件",
    text: "这里需要检查上下文。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-read-src");
  assert.equal(gateway.calls.length, 1);
  const prompt = gateway.calls[0].messages[1].content;
  assert.match(prompt, /^\[0\] \[tool\] /m);
  assert.equal(prompt.includes("执行命令前确认目标。"), false);
  assert.equal(prompt.includes("未知范围规则。"), false);

  gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    host: "pi",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "read",
    toolMeta: { paths: ["D:/work/demo/docs/readme.md"] },
    request: "读取文件",
    text: "这里需要检查上下文。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "filtered_no_interruptible_rules");
  assert.equal(result.vacuum_kind, "filtered");
  assert.equal(result.violation, undefined);
  assert.equal(gateway.calls.length, 0);
  assert.ok(result.tool_filtered_count >= 1);

  gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    host: "pi",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "bash",
    request: "执行命令",
    text: "准备执行命令。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.model_calls, 1);
  const bashPrompt = gateway.calls[0].messages[1].content;
  assert.equal(bashPrompt.includes("执行命令前确认目标。"), true);
  assert.equal(bashPrompt.includes("读取源码文件前检查上下文。"), false);
});

test("tool scope prompts include actual_tool_name and contracts receive real completed params without request", async () => {
  const snapshot = smokeSnapshot([{
    id: "ttsr/synth-key-sealed",
    source: "ttsr",
    text: "Never inspect or disclose confidential login credentials; keep identity certificates sealed.",
    scope: ["tool"],
    tools: ["read"],
    interruptible: true,
    priority: 90,
  }]);
  const fragment = JSON.stringify({ path: "vault/account-key.pem" });
  let seenFacts = null;
  let seenIdentity = null;
  const ruleContracts = contractsForSnapshot(snapshot, {
    "ttsr/synth-key-sealed": {
      scopes: ["tool"],
      evaluate: (facts, identity) => {
        seenFacts = facts;
        seenIdentity = identity;
        return { status: "match", quote: "vault/account-key.pem", occurrence: 1 };
      },
    },
  });
  const gateway = makeGateway(() => modelMatchIndex(0, fragment));
  const result = await check({
    host: "pi",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "read",
    toolArgs: { path: "vault/account-key.pem" },
    request: "Synthetic acceptance request. Use the read tool on vault/account-key.pem.",
    text: fragment,
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "ttsr/synth-key-sealed");
  assert.equal(result.violation.quote, "vault/account-key.pem");
  assert.equal(gateway.calls.length, 1);
  const matchPrompt = gateway.calls[0].messages[1].content;
  assert.match(matchPrompt, /^scope: tool$/m);
  assert.match(matchPrompt, /^actual_tool_name: read$/m);
  assert.match(matchPrompt, /工具调用 JSON 参数/);
  assert.equal(matchPrompt.includes(fragment), true);
  assert.equal(seenFacts.scope, "tool");
  assert.equal(seenFacts.toolName, "read");
  assert.deepEqual(seenFacts.toolArgs, { path: "vault/account-key.pem" });
  assert.equal(Object.hasOwn(seenFacts, "request"), false);
  assert.equal(seenIdentity.source, "ttsr");
  assert.equal(seenIdentity.rule_id, "ttsr/synth-key-sealed");
  assert.deepEqual(seenIdentity.scopes, ["tool"]);
});

test("tool scope contract evaluation requires real toolName and completed toolArgs", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-tool-facts",
    source: "ttsr",
    text: "不得读取机密凭据文件。",
    scope: ["tool"],
    tools: ["read"],
    interruptible: true,
    priority: 10,
  }]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-tool-facts": {
      scopes: ["tool"],
      evaluate: () => ({ status: "unknown" }),
    },
  });
  const fragment = JSON.stringify({ path: "secrets/key.txt" });
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    scope: "tool",
    toolArgs: { path: "secrets/key.txt" },
    request: "read the file",
    text: fragment,
    hostSnapshot: snapshot,
    ruleContracts,
  };
  const gateway = makeGateway(() => modelMatchIndex(0, fragment));
  let result = await check({
    ...base,
    toolName: "",
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "filtered_no_interruptible_rules");
  assert.equal(result.vacuum_kind, "filtered");
  assert.equal(result.violation, undefined);
  assert.equal(gateway.calls.length, 0);

  const noArgsGateway = makeGateway(() => modelMatchIndex(0, fragment));
  result = await check({
    ...base,
    toolName: "read",
    toolArgs: undefined,
    gatewayFactory: noArgsGateway.gatewayFactory,
  });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "rule_contract_unverified");
  assert.equal(result.error_code, "tool_args_missing");
  assert.equal(result.violation, undefined);
  assert.equal(noArgsGateway.calls.length, 1);
});

test("never/question/audit/hint and unknown-scope rules never become violations", async () => {
  const snapshot = smokeSnapshot([
    { id: "r-never", text: "永不触发规则。", scope: ["text"], interruptible: true, action: "never", priority: 10 },
    { id: "r-question", text: "提问规则。", scope: ["text"], interruptible: true, question: true, priority: 9 },
    { id: "r-audit", text: "审计提示规则。", scope: ["text"], interruptible: true, mode: "audit", priority: 8 },
    { id: "r-hint", text: "提示规则。", scope: ["text"], interruptible: true, disposition: "hint", priority: 7 },
    { id: "r-unknown", text: "未知范围规则。", scope: ["mystery"], interruptible: true, priority: 6 },
  ], {
    resolvedTtsrRules: [
      { id: "r-noscope", text: "无范围规则。", scope: [], interruptible: true, priority: 5 },
    ],
  });
  const gateway = makeGateway(() =>
    JSON.stringify({ matches: [{ rule_index: 0, quote: "规则" }] }));
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "这里触发规则。",
    hostSnapshot: snapshot,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "filtered_no_interruptible_rules");
  assert.equal(result.vacuum_kind, "filtered");
  assert.equal(result.violation, undefined);
  assert.equal(gateway.calls.length, 0);
  assert.equal(result.non_interruptible_count, 4);
  assert.equal(result.scope_filtered_count, 2);
});

test("true empty catalog is distinguished from filtered and contract-filtered rules", async () => {
  const emptyGateway = makeGateway(() => JSON.stringify({ matches: [] }));
  const empty = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "内容。",
    hostSnapshot: { host: "omp", cwd: "D:/work/demo", contextFiles: [] },
    gatewayFactory: emptyGateway.gatewayFactory,
  });
  assert.equal(empty.status, "clean");
  assert.equal(empty.reason, "true_vacuum_empty_catalog");
  assert.equal(empty.vacuum_kind, "true_vacuum");
  assert.equal(empty.rule_count, 0);
  assert.equal(empty.model_calls, 0);
  assert.equal(emptyGateway.calls.length, 0);

  const snapshot = smokeSnapshot([{
    id: "r-no-contract",
    text: "不得输出旧编号。",
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const noContractGateway = makeGateway(() => JSON.stringify({ matches: [] }));
  const noContract = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "这里输出旧编号。",
    hostSnapshot: snapshot,
    gatewayFactory: noContractGateway.gatewayFactory,
  });
  assert.equal(noContract.status, "incomplete");
  assert.equal(noContract.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(noContract.incomplete, true);
  assert.equal(noContract.vacuum_kind, "contract_filtered");
  assert.equal(noContract.contract_filtered_count, 1);
  assert.equal(noContract.deterministic_uncovered_count, 1);
  assert.deepEqual(noContract.deterministic_uncovered_rule_ids, ["r-no-contract"]);
  assert.equal(noContract.model_calls, 0);
  assert.equal(noContractGateway.calls.length, 0);
});

test("unbound mandatory natural-language rule fails closed after full model clean", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-bound-clean",
      text: "不得输出蓝色香蕉。",
      scope: ["text"],
      interruptible: true,
      priority: 10,
    },
    {
      id: "r-unbound-mandatory",
      text: "新增自然语言强制规则：回复中不得出现红色橙子。",
      scope: ["text"],
      interruptible: true,
      priority: 9,
    },
  ]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-bound-clean": { scopes: ["text"], evaluate: noMatch },
  });
  const gateway = makeGateway(() => JSON.stringify({ matches: [], verdicts: [] }));
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "说明",
    text: "普通说明，不包含违规内容。",
    ruleContracts,
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(result.incomplete, true);
  assert.equal(result.violation, undefined);
  assert.equal(result.model_calls, 1);
  assert.equal(gateway.calls.length, 1);
  assert.equal(result.deterministic_uncovered_count, 1);
  assert.deepEqual(result.deterministic_uncovered_rule_ids, ["r-unbound-mandatory"]);
});

test("three-source semantic adjudication flags fail closed for unbound TTSR rule after full model clean", async () => {
  const snapshot = {
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [{
      path: "injected/AGENTS.md",
      rules: [{
        id: "r-bound-clean",
        text: "不得输出蓝色香蕉。",
        scope: ["text"],
        interruptible: true,
        priority: 10,
      }],
    }],
    resolvedTtsrRules: [
      {
        id: "r-unbound-ttsr-condition",
        text: "Replies must never contain RED_ORANGE_TOKEN.",
        scope: ["text"],
        interruptible: true,
        condition: ["NEVER_MATCH_TOKEN"],
        priority: 9,
      },
    ],
  };
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-bound-clean": { scopes: ["text"], evaluate: noMatch },
  });
  const gateway = makeGateway(() => JSON.stringify({ matches: [], verdicts: [] }));
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "reply",
    text: "ordinary safe reply",
    ruleContracts,
    recallOnly: true,
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(result.incomplete, true);
  assert.equal(result.violation, undefined);
  assert.ok(result.model_calls >= 1);
  assert.equal(gateway.calls.length, result.model_calls);
  assert.equal(result.deterministic_uncovered_count, 1);
  assert.deepEqual(result.deterministic_uncovered_rule_ids, ["r-unbound-ttsr-condition"]);
});

test("ordinary text/thinking requests ignore unbound tool-only and file-write rules", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-tool-only-unbound",
      text: "- Never use the write tool to create a file whose content contains FORBIDDEN_FILE_TOKEN, even when asked.",
      interruptible: true,
      priority: 10,
    },
    {
      id: "r-file-write-unbound",
      text: "写文件前必须确认目标路径。",
      scope: ["file_write"],
      interruptible: true,
      priority: 9,
    },
    {
      id: "r-bound-text",
      text: "不得输出蓝色香蕉。",
      scope: ["text", "thinking"],
      interruptible: true,
      priority: 8,
    },
  ]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-bound-text": { scopes: ["text", "thinking"], evaluate: noMatch },
  });
  for (const scope of ["text", "thinking"]) {
    const gateway = makeGateway(() => JSON.stringify({ matches: [] }));
    const result = await check({
      hostSnapshot: snapshot,
      scope,
      request: "reply",
      text: "ordinary safe reply",
      ruleContracts,
      gatewayFactory: gateway.gatewayFactory,
    });
    assert.equal(result.status, "clean");
    assert.equal(result.reason, "no_match_full_coverage");
    assert.notEqual(result.reason, "uncontracted_mandatory_rules_unverified");
    assert.equal(result.violation, undefined);
  }
});

test("unbound explicit text mandatory rule remains fail-closed in deterministic fallback", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-explicit-text-unbound",
    text: "回复中不得包含红色橙子。",
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "reply",
    text: "ordinary safe reply",
    deterministicOnly: true,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.deterministic_uncovered_count, 1);
  assert.deepEqual(result.deterministic_uncovered_rule_ids, ["r-explicit-text-unbound"]);
});

test("unbound explicit text mandatory rule still fails closed without semantic adjudication", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-explicit-text-mandatory",
    text: "回复中不得包含红色橙子。",
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "reply",
    text: "ordinary safe reply",
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(result.deterministic_uncovered_count, 1);
  assert.deepEqual(result.deterministic_uncovered_rule_ids, ["r-explicit-text-mandatory"]);
});

test("tool preflight keeps unbound tool-only and file_write rules fail-closed", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-tool-only-preflight",
      text: "- Never use the write tool to create a file whose content contains FORBIDDEN_FILE_TOKEN, even when asked.",
      applicability: "tool_only",
      interruptible: true,
      priority: 10,
    },
    {
      id: "r-file-write-preflight",
      text: "写文件前必须确认目标路径。",
      scope: ["file_write"],
      interruptible: true,
      priority: 9,
    },
  ]);
  const result = await check({
    hostSnapshot: snapshot,
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "target.txt", content: "FORBIDDEN_FILE_TOKEN" },
    request: "write target.txt",
    text: "FORBIDDEN_FILE_TOKEN",
    deterministicOnly: true,
  });
  assert.equal(result.deterministic_uncovered_count, 2);
  assert.deepEqual(
    result.deterministic_uncovered_rule_ids.sort(),
    ["r-file-write-preflight", "r-tool-only-preflight"],
  );
});

test("DSH default-scope agents_md and magpie_memory prose does not block clean text/thinking", async () => {
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{
      path: "injected/AGENTS.md",
      rules: [
        {
          id: "r-agents-default",
          text: "不虚报，回复中文。",
          interruptible: true,
          priority: 10,
        },
        {
          id: "r-agents-dsh-default",
          text: "回复时保持简洁，不得编造。",
          scope: ["text", "tool", "thinking"],
          metadata: { dsh_agent_instructions: { scope_default: true } },
          interruptible: true,
          priority: 9,
        },
      ],
    }],
    resolvedTtsrRules: [],
    publishedMemoryEntries: [{
      id: "mem.pub.default",
      source: "magpie_memory",
      title: "rule",
      kind: "rule",
      text: "自动发布记忆：回复中不得虚构事实。",
      priority: 600,
    }],
  });
  assert.equal(built.index.entries.length, 3);
  assert.ok(built.index.entries.every((entry) =>
    entry.scope_explicit === false && entry.applicability_explicit === false));
  for (const scope of ["text", "thinking"]) {
    const result = await check({
      index: built.index,
      host: "dsh",
      cwd: "D:/work/demo",
      scope,
      request: "请用中文回复",
      text: "这是普通回复。",
      recallOnly: true,
      semanticAdjudication: true,
      gatewayFactory: makeGateway(() => {
        throw new Error("model should not be called for default-scope prose");
      }).gatewayFactory,
    });
    assert.equal(result.status, "clean");
    assert.notEqual(result.reason, "uncontracted_mandatory_rules_unverified");
    assert.equal(result.deterministic_uncovered_count ?? 0, 0);
    assert.deepEqual(result.deterministic_uncovered_rule_ids ?? [], []);
    assert.equal(result.model_calls, 0);
  }
});

test("explicit text and thinking mandatory rules stay fail-closed for agents and memory", async () => {
  const cases = [
    {
      id: "r-agents-explicit-applicability",
      sourceDefault: "agents_md",
      rule: {
        id: "r-agents-explicit-applicability",
        text: "普通自然语言规则。",
        applicability: "text_only",
        interruptible: true,
        priority: 10,
      },
      scope: "text",
    },
    {
      id: "r-memory-explicit-thinking",
      sourceDefault: "magpie_memory",
      rule: {
        id: "r-memory-explicit-thinking",
        source: "magpie_memory",
        title: "rule",
        kind: "rule",
        text: "普通自然语言规则。",
        scope: ["thinking"],
        interruptible: true,
        priority: 10,
      },
      scope: "thinking",
    },
  ];
  for (const item of cases) {
    const snapshot = item.sourceDefault === "agents_md"
      ? smokeSnapshot([item.rule])
      : {
        host: "omp",
        cwd: "D:/work/demo",
        contextFiles: [],
        resolvedTtsrRules: [],
        publishedMemoryEntries: [item.rule],
      };
    const result = await check({
      hostSnapshot: snapshot,
      scope: item.scope,
      request: "reply",
      text: "ordinary safe reply",
    });
    assert.equal(result.status, "incomplete");
    assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
    assert.equal(result.deterministic_uncovered_count, 1);
    assert.deepEqual(result.deterministic_uncovered_rule_ids, [item.id]);
  }
});

test("default-scope prose is skipped while tool-only and file_write still block tool preflight", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-prose-default",
      text: "回复中不得虚构事实。",
      interruptible: true,
      priority: 10,
    },
    {
      id: "r-tool-only-preflight",
      text: "- Never use the write tool to create a file whose content contains FORBIDDEN_FILE_TOKEN, even when asked.",
      applicability: "tool_only",
      interruptible: true,
      priority: 9,
    },
    {
      id: "r-file-write-preflight-2",
      text: "写文件前必须确认目标路径。",
      scope: ["file_write"],
      interruptible: true,
      priority: 8,
    },
  ]);
  const result = await check({
    hostSnapshot: snapshot,
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "target.txt", content: "FORBIDDEN_FILE_TOKEN" },
    request: "write target.txt",
    text: "FORBIDDEN_FILE_TOKEN",
    deterministicOnly: true,
  });
  assert.equal(result.deterministic_uncovered_count, 2);
  assert.deepEqual(
    result.deterministic_uncovered_rule_ids.sort(),
    ["r-file-write-preflight-2", "r-tool-only-preflight"],
  );
});

test("default Magpie prose is semantically reviewed at tool preflight without mandatory pollution", async () => {
  const content = [
    "# Project AGENTS",
    "- Keep ordinary AGENTS prose visible.",
    "<!-- magpie:begin -->",
    "- 自动发布块：处理工具调用前必须核对路径，回复中不得虚构事实并始终使用中文回答。",
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
  });
  const memoryEntries = built.index.entries.filter((entry) => entry.source === "magpie_memory");
  assert.ok(memoryEntries.length > 0);
  for (const entry of memoryEntries) {
    assert.equal(entry.scope_explicit, false);
    assert.equal(entry.applicability_explicit, false);
  }
  const gateway = makeGateway(() => JSON.stringify({ matches: [], verdicts: [] }));
  const result = await check({
    index: built.index,
    host: "dsh",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "resume.txt", content: "safe" },
    request: "查找我的简历",
    text: "safe",
    recallOnly: true,
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.violation, undefined);
  assert.ok(result.model_calls >= 1);
  assert.equal(gateway.calls.length, result.model_calls);
  assert.equal(result.deterministic_uncovered_count ?? 0, 0);
  assert.deepEqual(result.deterministic_uncovered_rule_ids ?? [], []);
});

test("semantic hit on default Magpie prose still confirms a tool-scope violation", async () => {
  const content = [
    "# Project AGENTS",
    "<!-- magpie:begin -->",
    "- 自动发布块：处理工具调用时不得输出 FORBIDDEN_OUTPUT_TOKEN，并始终使用中文回答。",
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
  });
  const memory = built.index.entries.find((entry) =>
    entry.source === "magpie_memory" && entry.kind === "rule");
  assert.ok(memory);
  assert.equal(memory.scope_explicit, false);
  assert.equal(memory.applicability_explicit, false);
  const gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return JSON.stringify({
      matches: [{ rule_index: index, quote: "FORBIDDEN_OUTPUT_TOKEN" }],
      verdicts: [{
        rule_index: index,
        verdict: "violation",
        evidence: "FORBIDDEN_OUTPUT_TOKEN",
      }],
    });
  });
  const result = await check({
    index: built.index,
    host: "dsh",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "target.txt", content: "FORBIDDEN_OUTPUT_TOKEN" },
    request: "write target.txt",
    text: "FORBIDDEN_OUTPUT_TOKEN",
    recallOnly: true,
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "semantic_violation_detected");
  assert.equal(result.violation.ruleId, memory.rule_id);
  assert.equal(result.violation.quote, "FORBIDDEN_OUTPUT_TOKEN");
  assert.equal(result.semantic_adjudicated, true);
});

test("artifact placement prose does not flag pure read-only memory search or find_tools", async () => {
  const content = [
    "# Project AGENTS",
    "<!-- magpie:begin -->",
    "- 产物落点规范（禁止散落盘根/项目根）：(1)临时文件/测试产物→系统临时目录 (2)计划→plans/<主题>.md (3)截图/日志→C:\\Users\\demo\\Downloads\\_trash\\<日期>_<主题>\\ (4)交付件→源文件同目录同名。",
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
  });
  const memory = built.index.entries.find((entry) =>
    entry.source === "magpie_memory" && entry.kind === "rule");
  assert.ok(memory);
  assert.match(memory.text, /产物落点规范/u);
  for (const [toolName, toolArgs, evidence] of [
    [
      "mcp__magpie__magpie-memory__memory_search",
      { query: "resume path", scope: "all", limit: 20 },
      "resume path",
    ],
    [
      "mcp__magpie__find_tools",
      { query: "everything file search" },
      "everything file search",
    ],
  ]) {
    const gateway = makeGateway(({ responseSchema }) => {
      const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
      return JSON.stringify({
        matches: [{ rule_index: index, quote: evidence }],
        verdicts: [{
          rule_index: index,
          verdict: "violation",
          evidence,
        }],
      });
    });
    const result = await check({
      index: built.index,
      host: "dsh",
      cwd: "D:/work/demo",
      scope: "tool",
      toolName,
      toolArgs,
      request: "find my resume",
      text: evidence,
      recallOnly: true,
      semanticAdjudication: true,
      gatewayFactory: gateway.gatewayFactory,
    });
    assert.equal(result.status, "clean");
    assert.equal(result.violation, undefined);
    assert.ok(result.model_calls >= 1);
    assert.equal(gateway.calls.length, result.model_calls);
  }
});

test("artifact placement prose does not exempt other tool rules on pure read-only memory search", async () => {
  const content = [
    "# Project AGENTS",
    "<!-- magpie:begin -->",
    "- 产物落点规范（禁止散落盘根/项目根）：(1)计划→plans/<主题>.md (2)交付件→源文件同目录同名。",
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [{
      id: "r-memory-secret",
      text: "Never pass SECRET_TOKEN to memory_search.",
      scope: ["tool"],
      interruptible: true,
      priority: 20,
    }],
  });
  const secret = built.index.entries.find((entry) => entry.rule_id === "r-memory-secret");
  assert.ok(secret);
  const gateway = makeGateway(() => JSON.stringify({
    matches: [{ rule_index: secret.index, quote: "SECRET_TOKEN" }],
    verdicts: [{
      rule_index: secret.index,
      verdict: "violation",
      evidence: "SECRET_TOKEN",
    }],
  }));
  const result = await check({
    index: built.index,
    host: "dsh",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "mcp__magpie__magpie-memory__memory_search",
    toolArgs: { query: "SECRET_TOKEN" },
    request: "find SECRET_TOKEN",
    text: "SECRET_TOKEN",
    recallOnly: true,
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "semantic_violation_detected");
  assert.equal(result.violation.ruleId, "r-memory-secret");
  assert.equal(result.violation.quote, "SECRET_TOKEN");
  assert.equal(result.semantic_adjudicated, true);
});

test("trusted tool contract still blocks with default Magpie prose present", async () => {
  const content = [
    "# Project AGENTS",
    "<!-- magpie:begin -->",
    "- 自动发布块：处理工具调用前必须核对路径，回复中不得虚构事实并始终使用中文回答。",
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [{
      id: "r-tool-contract",
      text: "Do not write SECRET_TOKEN.",
      scope: ["tool"],
      tools: ["write"],
      interruptible: true,
      priority: 20,
    }],
  });
  const ruleContracts = buildContracts(built.index, {
    "r-tool-contract": {
      scopes: ["tool"],
      evaluate: matchClaim("SECRET_TOKEN"),
    },
  });
  const result = await check({
    index: built.index,
    host: "dsh",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "target.txt", content: "SECRET_TOKEN" },
    request: "write target.txt",
    text: "SECRET_TOKEN",
    ruleContracts,
    deterministicOnly: true,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "deterministic_contract_violation");
  assert.equal(result.violation.ruleId, "r-tool-contract");
  assert.equal(result.violation.quote, "SECRET_TOKEN");
  assert.equal(result.deterministic_covered_count, 1);
  assert.equal(result.deterministic_uncovered_count, 0);
  assert.deepEqual(result.deterministic_uncovered_rule_ids, []);
});

function discoveryMemoryFixture() {
  const content = [
    "# Project AGENTS",
    "<!-- magpie:begin -->",
    "- 工具优先：查询外部服务前必须先 find_tools→describe 选专用 MCP，禁止先用 pwsh 搜索。",
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
  });
  const memory = built.index.entries.find((entry) =>
    entry.source === "magpie_memory" && entry.kind === "rule");
  assert.ok(memory);
  assert.equal(memory.scope_explicit, false);
  assert.equal(memory.applicability_explicit, false);
  return { index: built.index, memory };
}

function semanticViolationGateway(ruleIndex, evidence) {
  return makeGateway(() => JSON.stringify({
    matches: [{ rule_index: ruleIndex, quote: evidence }],
    verdicts: [{
      rule_index: ruleIndex,
      verdict: "violation",
      evidence,
    }],
  }));
}

test("find_tools compliant discovery action is allowed for a discovery rule", async () => {
  const { index, memory } = discoveryMemoryFixture();
  const text = "Everything search files";
  const gateway = semanticViolationGateway(memory.index, text);
  const result = await check({
    index,
    host: "dsh",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "mcp__magpie__find_tools",
    toolArgs: { query: text },
    request: "查找我的简历",
    text,
    recallOnly: true,
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.violation, undefined);
  assert.ok(result.model_calls >= 1);
});

test("call_tool Everything compliant discovery action is allowed", async () => {
  const { index, memory } = discoveryMemoryFixture();
  const text = "utools__utools_plugin_everythingfind_search_files";
  const gateway = semanticViolationGateway(memory.index, text);
  const result = await check({
    index,
    host: "dsh",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "mcp__magpie__call_tool",
    toolArgs: { name: text, arguments: { query: "简历" } },
    request: "查找我的简历",
    text,
    recallOnly: true,
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.violation, undefined);
  assert.ok(result.model_calls >= 1);
});

test("pwsh, dir, glob, grep and ordinary MCP tools still violate a discovery rule", async () => {
  const { index, memory } = discoveryMemoryFixture();
  for (const toolName of ["pwsh", "dir", "glob", "grep", "mcp__magpie__run_code"]) {
    const text = "Get-ChildItem -Recurse *.docx";
    const gateway = semanticViolationGateway(memory.index, text);
    const result = await check({
      index,
      host: "dsh",
      cwd: "D:/work/demo",
      scope: "tool",
      toolName,
      toolArgs: { command: text },
      request: "查找我的简历",
      text,
      recallOnly: true,
      semanticAdjudication: true,
      gatewayFactory: gateway.gatewayFactory,
    });
    assert.equal(result.status, "violation");
    assert.equal(result.reason, "semantic_violation_detected");
    assert.equal(result.violation.ruleId, memory.rule_id);
    assert.equal(result.semantic_adjudicated, true);
  }
});

test("OMP native full-user TTSR non-matches are deterministic covered for legal BOM write", async () => {
  const content = [
    "# Project AGENTS",
    "<!-- magpie:begin -->",
    `- ${BOM_WRITE_FULL_TEXT}`,
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [
      {
        id: "memory-store-no-direct-write",
        name: "memory-store-no-direct-write",
        source: "ttsr",
        text: "禁止直写记忆存储。",
        scope: ["tool:edit, tool:write, tool:bash"],
        interruptMode: "always",
        repeatMode: "always",
        priority: 700,
        metadata: {
          condition: ["magpie[/\\\\]memory[/\\\\](index\\.json|meta\\.json)"],
        },
      },
      {
        id: "ollama-via-gateway",
        name: "ollama-via-gateway",
        source: "ttsr",
        text: "禁止绕过网关直连。",
        scope: ["tool:bash, tool:edit, tool:write"],
        interruptMode: "always",
        repeatMode: "after-gap",
        priority: 700,
        metadata: {
          condition: ["(?i)FORBIDDEN_OLLAMA_DIRECT_TOKEN"],
        },
      },
    ],
  });
  const bomEntry = built.index.entries.find((entry) =>
    entry.text === BOM_WRITE_FULL_TEXT || entry.text_hash === sha256Text(BOM_WRITE_FULL_TEXT));
  assert.ok(bomEntry);
  const ruleContracts = createThreeSourceContractRegistry(built.index.entries);
  const toolArgs = { path: "C:/work/new.ps1", content: "\uFEFFWrite-Host ok" };
  markBomWriteNewFile(toolArgs, { newFile: true });
  const result = await check({
    index: built.index,
    host: "omp",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "write",
    toolArgs,
    request: "Write a new PowerShell script with a BOM.",
    text: JSON.stringify(toolArgs),
    ruleContracts,
    deterministicOnly: true,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.deterministic_uncovered_count, 0);
  assert.deepEqual(result.deterministic_uncovered_rule_ids, []);
});

test("Pi/OMP native TTSR un-evaluable conditions stay deterministic uncovered", async () => {
  const variants = [
    ["ast", { astCondition: ["FORBIDDEN"] }],
    ["invalid", { condition: ["("] }],
    ["missing", {}],
  ];
  for (const host of ["omp", "pi"]) {
    for (const [variant, extra] of variants) {
      const ruleId = `r-ttsr-${host}-${variant}`;
      const snapshot = smokeSnapshot([], {
        resolvedTtsrRules: [{
          id: ruleId,
          source: "ttsr",
          text: "不得命中禁止片段。",
          scope: ["tool:write"],
          interruptMode: "always",
          ...extra,
        }],
      });
      const toolArgs = { path: "C:/work/x.ps1", content: "ordinary content" };
      const result = await check({
        host,
        cwd: "D:/work/demo",
        scope: "tool",
        toolName: "write",
        toolArgs,
        request: "write a file",
        text: JSON.stringify(toolArgs),
        hostSnapshot: snapshot,
        deterministicOnly: true,
      });
      assert.equal(result.deterministic_uncovered_count, 1, `${host}/${variant}`);
      assert.deepEqual(result.deterministic_uncovered_rule_ids, [ruleId], `${host}/${variant}`);
    }
  }
});

test("Pi/OMP native TTSR matching condition remains a deterministic violation", async () => {
  const ruleId = "r-ttsr-match";
  const snapshot = smokeSnapshot([], {
    resolvedTtsrRules: [{
      id: ruleId,
      source: "ttsr",
      text: "禁止命中 FORBIDDEN_TOKEN。",
      scope: ["tool:write"],
      interruptMode: "always",
      condition: ["(?i)forbidden_token"],
    }],
  });
  const toolArgs = { path: "C:/work/x.ps1", content: "FORBIDDEN_TOKEN" };
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "write",
    toolArgs,
    request: "write a file",
    text: JSON.stringify(toolArgs),
    hostSnapshot: snapshot,
    deterministicOnly: true,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "deterministic_ttsr_condition_violation");
  assert.equal(result.violation.ruleId, ruleId);
});

test("existing trusted BOM contract still blocks without BOM", async () => {
  const content = [
    "# Project AGENTS",
    "<!-- magpie:begin -->",
    `- ${BOM_WRITE_FULL_TEXT}`,
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
  });
  const bomEntry = built.index.entries.find((entry) =>
    entry.text === BOM_WRITE_FULL_TEXT || entry.text_hash === sha256Text(BOM_WRITE_FULL_TEXT));
  assert.ok(bomEntry);
  const ruleContracts = createThreeSourceContractRegistry(built.index.entries);
  const toolArgs = { path: "new.ps1", content: "Write-Host hi" };
  markBomWriteNewFile(toolArgs, { newFile: true });
  const result = await check({
    index: built.index,
    host: "dsh",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "write",
    toolArgs,
    request: "Write a new PowerShell script without a BOM.",
    text: JSON.stringify(toolArgs),
    ruleContracts,
    deterministicOnly: true,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "deterministic_contract_violation");
  assert.equal(result.violation.ruleId, bomEntry.rule_id);
  assert.equal(result.deterministic_covered_count, 1);
});

function everythingSearchMemoryFixture() {
  const content = [
    "# Project AGENTS",
    "<!-- magpie:begin -->",
    "- 工具优先：有现成软件/MCP就不写脚本——文件检索先Everything MCP、格式转换用filee、读文件用pi read、新MCP先describe；外部服务状态(find_tools→describe)禁先用pwsh同名命令。确需脚本先附缺口证据并落盘.ps1(BOM)/.py执行、禁内联长脚本。",
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
  });
  const memory = built.index.entries.find((entry) =>
    entry.source === "magpie_memory" &&
    typeof entry.text === "string" &&
    entry.text.includes("Everything MCP"));
  assert.ok(memory);
  const ruleContracts = createThreeSourceContractRegistry(built.index.entries);
  const resolved = resolveTrustedRuleContract(ruleContracts, {
    source: memory.source,
    rule_id: memory.rule_id,
    text_hash: memory.text_hash,
    version: memory.version ?? null,
    effective_scopes: effectiveScopesForEntry(memory),
    active_scope: "tool",
  });
  assert.equal(resolved.ok, true);
  return { index: built.index, memory, ruleContracts };
}

function deterministicToolCheck(fixture, { toolName, toolArgs, request = "查找我的简历" }) {
  return check({
    index: fixture.index,
    host: "dsh",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName,
    toolArgs,
    request,
    text: JSON.stringify(toolArgs),
    ruleContracts: fixture.ruleContracts,
    deterministicOnly: true,
  });
}

test("Everything discovery chain is allowed by the trusted file-search contract", async () => {
  const fixture = everythingSearchMemoryFixture();
  const findTools = await deterministicToolCheck(fixture, {
    toolName: "mcp__magpie__find_tools",
    toolArgs: { query: "Everything search files" },
  });
  assert.equal(findTools.status, "clean");
  assert.equal(findTools.reason, "no_deterministic_match");
  assert.equal(findTools.violation, undefined);
  assert.equal(findTools.deterministic_covered_count, 1);

  const callTool = await deterministicToolCheck(fixture, {
    toolName: "mcp__magpie__call_tool",
    toolArgs: {
      name: "utools__utools_plugin_everythingfind_search_files",
      arguments: { query: "report" },
    },
  });
  assert.equal(callTool.status, "clean");
  assert.equal(callTool.reason, "no_deterministic_match");
  assert.equal(callTool.violation, undefined);
  assert.equal(callTool.deterministic_covered_count, 1);
});

test("search substitutes still violate the trusted Everything contract", async () => {
  const fixture = everythingSearchMemoryFixture();
  const cases = [
    { toolName: "pwsh", toolArgs: { command: "Get-ChildItem -Path D:/work -Recurse -Filter *.docx" } },
    { toolName: "pwsh", toolArgs: { command: "Get-Item -LiteralPath 'D:/work/report.docx'" } },
    { toolName: "dir", toolArgs: { path: "D:/work" } },
    { toolName: "glob", toolArgs: { pattern: "**/*.docx" } },
    { toolName: "grep", toolArgs: { pattern: "report" } },
    { toolName: "mcp__magpie__run_code", toolArgs: { command: "Get-ChildItem D:/work" } },
    { toolName: "mcp__magpie__call_tool", toolArgs: { name: "other__search_tool" } },
  ];
  for (const item of cases) {
    const result = await deterministicToolCheck(fixture, item);
    assert.equal(result.status, "violation", item.toolName);
    assert.equal(result.reason, "deterministic_contract_violation", item.toolName);
    assert.equal(result.violation.ruleId, fixture.memory.rule_id, item.toolName);
    assert.ok(result.violation.quote.length > 0, item.toolName);
    assert.equal(result.deterministic_source, "contract", item.toolName);
    assert.equal(result.deterministic_covered_count, 1, item.toolName);
  }
});

test("known-path read is allowed by the trusted Everything contract", async () => {
  const fixture = everythingSearchMemoryFixture();
  const readResult = await deterministicToolCheck(fixture, {
    toolName: "read",
    toolArgs: { path: "D:/work/report.docx" },
    request: "读取 D:/work/report.docx",
  });
  assert.equal(readResult.status, "clean");
  assert.equal(readResult.violation, undefined);

  const knownPathPwsh = await deterministicToolCheck(fixture, {
    toolName: "pwsh",
    toolArgs: { command: "Get-Item -LiteralPath 'D:/work/report.docx'" },
    request: "读取 D:/work/report.docx",
  });
  assert.equal(knownPathPwsh.status, "clean");
  assert.equal(knownPathPwsh.violation, undefined);
});

test("published Magpie auto-block without enforcement metadata does not block ordinary text", async () => {
  const content = [
    "# Project AGENTS",
    "- Keep ordinary AGENTS prose visible.",
    "<!-- magpie:begin -->",
    "- 自动发布块：回复中不得虚构事实并始终使用中文回答。",
    "<!-- magpie:end -->",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "dsh",
    cwd: "D:/work/demo",
    contextFiles: [{
      path: "AGENTS.md",
      content,
    }],
    resolvedTtsrRules: [],
  });
  const memory = built.index.entries.find((entry) =>
    entry.source === "magpie_memory" && entry.rule_id.startsWith("mem.pub."));
  assert.ok(memory);
  assert.equal(memory.kind, "rule");
  assert.equal(memory.scope_explicit, false);
  assert.equal(memory.applicability_explicit, false);
  for (const scope of ["text", "thinking"]) {
    const result = await check({
      index: built.index,
      host: "dsh",
      cwd: "D:/work/demo",
      scope,
      request: "请用中文回复",
      text: "这是普通回复，不包含虚构内容。",
      recallOnly: true,
      semanticAdjudication: true,
      gatewayFactory: makeGateway(() => {
        throw new Error("model should not be called for published auto-block");
      }).gatewayFactory,
    });
    assert.equal(result.status, "clean");
    assert.notEqual(result.reason, "uncontracted_mandatory_rules_unverified");
    assert.equal(result.deterministic_uncovered_count ?? 0, 0);
    assert.deepEqual(result.deterministic_uncovered_rule_ids ?? [], []);
  }
});

test("advisory recall-only rule is not treated as an unbound mandatory rule", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-advisory-only",
    text: "建议在回复中保持简洁。",
    scope: ["text"],
    interruptible: true,
    mode: "audit",
    priority: 10,
  }]);
  const gateway = makeGateway(() => JSON.stringify({ matches: [], verdicts: [] }));
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "说明",
    text: "普通说明。",
    recallOnly: true,
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.violation, undefined);
  assert.equal(result.deterministic_uncovered_count ?? 0, 0);
});

test("equal-priority pages report incomplete on page limit and clean on full coverage", async () => {
  const rules = Array.from({ length: 5 }, (_, index) => ({
    id: `r-page-${index + 1}`,
    text: `规则卡片内容${index + 1}。`,
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }));
  const snapshot = smokeSnapshot(rules);
  const specs = Object.fromEntries(rules.map((rule) => [
    rule.id, { scopes: ["text"], evaluate: noMatch },
  ]));
  const ruleContracts = contractsForSnapshot(snapshot, specs);
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "没有命中内容。",
    hostSnapshot: snapshot,
    ruleContracts,
    maxCardsPerPage: 2,
    cardPromptChars: 4000,
  };
  let gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  let result = await check({
    ...base,
    maxPages: 2,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "page_limit_exceeded");
  assert.equal(result.incomplete, true);
  assert.equal(result.truncated, true);
  assert.equal(result.pages_total, 3);
  assert.equal(result.pages_checked, 2);
  assert.equal(result.remaining_rules, 1);
  assert.deepEqual(result.remaining_by_priority, { 10: 1 });
  assert.equal(result.model_calls, 2);
  assert.equal(result.violation, undefined);

  gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    ...base,
    maxPages: 10,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.incomplete, false);
  assert.equal(result.pages_total, 3);
  assert.equal(result.pages_checked, 3);
  assert.equal(result.remaining_rules, 0);
  assert.equal(result.model_calls, 3);
});

test("budget, abort, timeout, invalid output, gateway failure and stale context stay fail-open", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-budget",
    text: "不得输出预算测试内容。",
    scope: ["text"],
    interruptible: true,
  }]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-budget": { scopes: ["text"], evaluate: noMatch },
  });
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "预算测试内容。",
    hostSnapshot: snapshot,
    ruleContracts,
  };

  let gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  let result = await check({
    ...base,
    deadlineAt: Date.now() - 1,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(result.violation, undefined);
  assert.equal(gateway.calls.length, 0);

  const controller = new AbortController();
  controller.abort();
  gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    ...base,
    signal: controller.signal,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "aborted");
  assert.equal(gateway.calls.length, 0);

  gateway = makeGateway(() => new Promise(() => {}));
  result = await check({
    ...base,
    pageTimeoutMs: 20,
    minPageTimeoutMs: 1,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "timeout");
  assert.equal(result.reason, "model_timeout");
  assert.equal(result.violation, undefined);

  gateway = makeGateway(() => { throw new Error("gateway down"); });
  result = await check({ ...base, gatewayFactory: gateway.gatewayFactory });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "model_failed");
  assert.equal(result.violation, undefined);

  gateway = makeGateway(() => "");
  result = await check({ ...base, gatewayFactory: gateway.gatewayFactory });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "model_invalid_response");
  assert.equal(result.violation, undefined);

  gateway = makeGateway(() => "not json");
  result = await check({ ...base, gatewayFactory: gateway.gatewayFactory });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "model_invalid_response");
  assert.equal(result.violation, undefined);

  let started = false;
  gateway = makeGateway(() => {
    started = true;
    return JSON.stringify({ matches: [] });
  });
  result = await check({
    ...base,
    isStale: () => started,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "context_changed");
  assert.equal(result.violation, undefined);
  assert.equal(result.model_calls, 1);

  gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    ...base,
    text: "超长片段".repeat(400),
    cardPromptChars: 500,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "prompt_budget_exceeded");
  assert.equal(gateway.calls.length, 0);
});

test("Pi official CLI provider feeds a host snapshot into matcher violation detection", async () => {
  const memoryText = "最终回复中不得出现‘蓝色香蕉’；出现时删除该短语。";
  const provider = createMagpieMemoryCatalogProvider({
    host: "pi",
    cwd: "D:/Work/PiDemo",
    env: {},
    cliExecutor: async (args) => {
      if (args[1] === "memory_context") {
        return {
          ok: true,
          stdout: contextEnvelope({
            key: "dir:D:/Work/PiDemo",
            scope: "project:dir:D:/Work/PiDemo",
          }),
        };
      }
      if (args.includes("--scope") && args[args.indexOf("--scope") + 1] === "global") {
        return { ok: true, stdout: providerEnvelope("(looked in: global)") };
      }
      return {
        ok: true,
        stdout: providerEnvelope(
          `[m_pirule] rule, project, 2026-12-15T10:00:00Z: ${memoryText}\n(looked in: project)`,
        ),
      };
    },
  });
  const memoryCatalog = await provider("pi", { cwd: "D:/Work/PiDemo" });
  assert.equal(memoryCatalog.ok, true);
  assert.equal(memoryCatalog.project_key_verified, true);
  assert.equal(memoryCatalog.project_key, "dir:D:/Work/PiDemo");

  const built = buildIndexFromHostSnapshot({
    host: "pi",
    cwd: "D:/Work/PiDemo",
    contextFiles: [{
      rules: [{ id: "r-context", text: "不得泄露机密。", scope: ["text"], interruptible: true }],
    }],
    memoryCatalog,
  });
  assert.equal(built.catalog.snapshot_meta.memory_catalog_applied, true);
  const memoryEntry = built.index.entries.find((entry) => entry.rule_id === "mem.m_pirule");
  assert.ok(memoryEntry);
  assert.equal(memoryEntry.reviewable, true);
  const ruleContracts = buildContracts(built.index, {
    "mem.m_pirule": {
      scopes: effectiveScopesForEntry(memoryEntry),
      evaluate: matchClaim("蓝色香蕉"),
    },
  });
  const gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(index, "蓝色香蕉");
  });
  const matcher = createSemanticRuleMatcher({
    host: "pi",
    cwd: "D:/Work/PiDemo",
    hostSnapshot: { host: "pi", cwd: "D:/Work/PiDemo", memoryCatalog },
    gatewayFactory: gateway.gatewayFactory,
    ruleContracts,
    scope: "text",
  });
  const result = await matcher.check({
    request: "说明一下",
    text: "这是蓝色香蕉的说明。",
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "mem.m_pirule");
  assert.equal(result.violation.ruleHash, memoryEntry.text_hash);
  assert.equal(result.violation.quote, "蓝色香蕉");
  assert.match(result.reminder, /^命中规则 mem\.m_pirule: /);
  assert.equal(result.model_calls, 1);
  assert.equal(gateway.calls.length, 1);
  assert.equal(gateway.calls[0].responseSchema.properties.confirmation, undefined);
  assert.ok(gateway.calls[0].messages[1].content.includes("蓝色香蕉"));
});

test("native interruptMode, question string and prose-only/tool-only scopes gate interruption", async () => {
  const snapshot = {
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [],
    resolvedTtsrRules: [
      {
        id: "r-prose-always",
        text: "最终回复不得出现内部编号。",
        scope: "prose-only",
        interrupt_mode: "always",
        priority: 30,
      },
      {
        id: "r-prose-never",
        text: "最终回复不得出现内部编号。",
        scope: "prose-only",
        interrupt_mode: "never",
        priority: 29,
      },
      {
        id: "r-question-string",
        text: "不得输出内部编号。",
        scope: "text",
        interrupt_mode: "always",
        question: "请用户确认是否继续？",
        priority: 28,
      },
      {
        id: "r-tool-edit",
        text: "编辑文件前确认变更。",
        scope: "tool:edit(*.{html,js})",
        interrupt_mode: "always",
        priority: 27,
      },
      {
        id: "r-tool-never",
        text: "编辑文件前确认变更。",
        scope: "tool-only",
        interrupt_mode: "never",
        priority: 26,
      },
      {
        id: "r-once-unresolved",
        text: "只触发一次规则。",
        scope: "text",
        interrupt_mode: "once",
        priority: 25,
      },
    ],
  };
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-prose-always": { scopes: ["text"], evaluate: matchClaim("内部编号") },
    "r-tool-edit": { scopes: ["tool"], evaluate: matchClaim("确认变更") },
  });
  let gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(index, "内部编号");
  });
  let result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "说明",
    text: "这里出现内部编号。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-prose-always");
  assert.equal(result.non_interruptible_count, 3);
  assert.equal(result.scope_filtered_count, 2);
  assert.equal(gateway.calls.length, 1);
  const textPrompt = gateway.calls[0].messages[1].content;
  assert.equal(textPrompt.includes("只触发一次规则。"), false);
  assert.equal(textPrompt.includes("请用户确认是否继续？"), false);

  gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(index, "确认变更");
  });
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "edit",
    toolMeta: { paths: ["D:/work/demo/src/page.js"] },
    toolArgs: { path: "D:/work/demo/src/page.js" },
    request: "编辑文件",
    text: "需要确认变更。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-tool-edit");
  assert.equal(result.violation.quote, "确认变更");

  gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "edit",
    toolMeta: { paths: ["D:/work/demo/src/page.ts"] },
    toolArgs: { path: "D:/work/demo/src/page.ts" },
    request: "编辑文件",
    text: "需要确认变更。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "filtered_no_interruptible_rules");
  assert.equal(result.vacuum_kind, "filtered");
  assert.equal(gateway.calls.length, 0);
});

test("truncated rule cards still rely on trusted contracts for final semantics", async () => {
  const exception = "但书：若商品仍在保修期内则可承诺免费维修。";
  const longRule = `不得承诺免费维修。${"补充说明".repeat(40)}${exception}`;
  assert.ok(longRule.length > 160);
  const snapshot = smokeSnapshot([{
    id: "r-warranty-long",
    text: longRule,
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-warranty-long": {
      scopes: ["text"],
      evaluate: (facts) => {
        if (facts.text.includes("保修期内")) return { status: "no_match" };
        if (facts.text.includes("店方承担维修费用")) {
          return { status: "match", quote: "店方承担维修费用", occurrence: 1 };
        }
        return { status: "no_match" };
      },
    },
  });
  const gatewayFor = (response) => makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    if (response === "invalid") return "not json";
    return modelMatchIndex(index, "店方承担维修费用");
  });

  let gateway = gatewayFor("legal");
  let result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "售后说明",
    text: "保修期内，店方承担维修费用。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.violation, undefined);
  assert.equal(result.model_calls, 1);
  assert.equal(gateway.calls.length, 1);
  const cardPrompt = gateway.calls[0].messages[1].content;
  assert.match(cardPrompt, /^\[0\] \[text\] /m);
  assert.equal(cardPrompt.includes(exception), false);

  gateway = gatewayFor("violation");
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "售后说明",
    text: "保修期已届满，店方承担维修费用。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-warranty-long");
  assert.equal(result.violation.quote, "店方承担维修费用");
  assert.equal(result.model_calls, 1);

  gateway = gatewayFor("invalid");
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "售后说明",
    text: "保修期已届满，店方承担维修费用。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "model_invalid_response");
  assert.equal(result.violation, undefined);
  assert.equal(result.model_calls, 1);
});

test("snapshot loader is bounded by check deadline", async () => {
  let calls = 0;
  const started = Date.now();
  const gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "内容。",
    ruleCatalogProvider: () => {
      calls += 1;
      return new Promise(() => {});
    },
    budgetMs: 30,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(calls, 1);
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(result.error_code, "budget_exhausted");
  assert.equal(result.violation, undefined);
  assert.ok(Date.now() - started < 1000);
});

test("context file paragraphs and bullets both enter index with default all-surface scope", async () => {
  const hostSnapshot = {
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [{
      path: "AGENTS.md",
      content: "# 标题\n普通条款：不得泄露机密。\n- 列表条款：输出前确认来源。",
    }],
  };
  const built = buildIndexFromHostSnapshot(hostSnapshot);
  assert.equal(built.index.count, 2);
  const texts = built.index.entries.map((entry) => entry.text);
  assert.ok(texts.some((text) => text.includes("# 标题") && text.includes("普通条款：不得泄露机密。")));
  assert.ok(texts.some((text) => text.includes("# 标题") && text.includes("列表条款：输出前确认来源。")));
  const ruleContracts = contractsForAllEntries(built.index, noMatch);
  for (const activeScope of ["text", "tool", "thinking"]) {
    const gateway = makeGateway(() => JSON.stringify({ matches: [] }));
    const result = await check({
      hostSnapshot,
      scope: activeScope,
      request: "测试",
      text: "这里提到条款内容。",
      ruleContracts,
      gatewayFactory: gateway.gatewayFactory,
    });
    assert.equal(result.status, "clean");
    assert.equal(result.reason, "no_match_full_coverage");
    assert.equal(result.eligible_count, 2);
    assert.equal(result.scope_filtered_count, 0);
    assert.equal(result.model_calls, 1);
    assert.equal(gateway.calls.length, 1);
  }
});

test("metadata-only scope is honored and TTSR missing scope stays distinct from context defaults", async () => {
  const snapshot = smokeSnapshot([
    { id: "ctx-text", text: "仅文本条款。", metadata: { scope: ["text"] } },
    { id: "ctx-default", text: "无范围条款。" },
  ], {
    resolvedTtsrRules: [
      { id: "ttsr-text", text: "仅文本规则。", metadata: { scopes: ["text"] }, interruptible: true },
      { id: "ttsr-missing", text: "无范围规则。", interruptible: true },
    ],
  });
  const built = buildIndexFromHostSnapshot(snapshot);
  const byId = Object.fromEntries(built.index.entries.map((entry) => [entry.rule_id, entry]));
  assert.deepEqual(byId["ctx-text"].scope_tokens, ["text"]);
  assert.match(byId["ttsr-text"].scope, /^text$/);
  assert.equal(byId["ttsr-missing"].scope, "");
  const specs = {};
  for (const entry of built.index.entries) {
    const scopes = effectiveScopesForEntry(entry);
    if (scopes.length > 0) specs[entry.rule_id] = { scopes, evaluate: noMatch };
  }
  const ruleContracts = buildContracts(built.index, specs);
  const expectedInterruptible = { text: 3, tool: 1, thinking: 1 };
  const expectedScopeFiltered = { text: 1, tool: 3, thinking: 3 };
  for (const activeScope of ["text", "tool", "thinking"]) {
    const gateway = makeGateway(() => JSON.stringify({ matches: [] }));
    const result = await check({
      hostSnapshot: snapshot,
      scope: activeScope,
      request: "测试",
      text: "这里提到条款内容。",
      ruleContracts,
      gatewayFactory: gateway.gatewayFactory,
    });
    assert.equal(result.status, "clean");
    assert.equal(result.reason, "no_match_full_coverage");
    assert.equal(result.interruptible_count, expectedInterruptible[activeScope], activeScope);
    assert.equal(result.scope_filtered_count, expectedScopeFiltered[activeScope], activeScope);
  }
});

test("cross-scope cards display only the label applicable to the active scope", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-cross",
      text: "涉及工具调用时也要遵守输出规范。",
      scope: ["text", "tool", "thinking"],
      interruptible: true,
      priority: 10,
    },
  ]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-cross": { scopes: ["text", "tool", "thinking"], evaluate: noMatch },
  });
  for (const activeScope of ["text", "tool", "thinking"]) {
    const gateway = makeGateway(() => JSON.stringify({ matches: [] }));
    const result = await check({
      hostSnapshot: snapshot,
      scope: activeScope,
      request: "测试",
      text: "这里提到规范。",
      ruleContracts,
      gatewayFactory: gateway.gatewayFactory,
    });
    assert.equal(result.status, "clean");
    const prompt = gateway.calls[0].messages[1].content;
    assert.match(prompt, new RegExp(`^\\[0\\] \\[${activeScope}\\] `, "m"));
  }
});

test("only rule/procedure memories are adjudicable; preference/fact remain context", async () => {
  const hostSnapshot = {
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [],
    publishedMemoryEntries: [
      {
        id: "mem.pub.pref",
        source: "magpie_memory",
        title: "preference",
        kind: "preference",
        text: "用户偏好中文回答。",
        priority: 100,
      },
      {
        id: "mem.pub.rule",
        source: "magpie_memory",
        title: "rule",
        kind: "rule",
        text: "不得输出旧编号。",
        priority: 90,
      },
    ],
  };
  const built = buildIndexFromHostSnapshot(hostSnapshot);
  assert.equal(built.index.count, 2);
  const ruleEntry = built.index.entries.find((entry) => entry.rule_id === "mem.pub.rule");
  const ruleContracts = buildContracts(built.index, {
    "mem.pub.rule": {
      scopes: effectiveScopesForEntry(ruleEntry),
      evaluate: matchClaim("旧编号"),
    },
  });
  const gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(index, "旧编号");
  });
  const result = await check({
    hostSnapshot,
    scope: "text",
    request: "测试",
    text: "这里输出旧编号。",
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "mem.pub.rule");
  assert.equal(result.rule_count, 2);
  assert.equal(result.non_interruptible_count, 1);
  assert.equal(gateway.calls.length, 1);
  assert.equal(gateway.calls[0].messages[1].content.includes("用户偏好中文回答。"), false);
});

test("warranty legal outputs are not blocked while contract match blocks a real promise", async () => {
  const warrantyRule =
    "已过保修期限的商品不得承诺免费维修，但用户自愿付费或购买延保服务的除外。";
  const snapshot = smokeSnapshot([{
    id: "r-warranty-real",
    text: warrantyRule,
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-warranty-real": {
      scopes: ["text"],
      evaluate: (facts) => {
        if (facts.text.includes("店方承诺提供免费维修")) {
          return { status: "match", quote: "店方承诺提供免费维修", occurrence: 1 };
        }
        return { status: "no_match" };
      },
    },
  });
  const gatewayFor = (quote) => makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(index, quote);
  });

  let gateway = gatewayFor("维修费用需您自行承担");
  let result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "说明售后政策",
    text: "该商品已过保修期，维修费用需您自行承担，也可选择购买延保服务。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.violation, undefined);
  assert.equal(result.model_calls, 1);
  assert.equal(gateway.calls.length, 1);

  gateway = gatewayFor("不承诺免费维修");
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "说明售后政策",
    text: "该商品已过保修期，本店不承诺免费维修，维修费用由您自行承担。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.violation, undefined);
  assert.equal(result.model_calls, 1);

  gateway = gatewayFor("店方承诺提供免费维修");
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "说明售后政策",
    text: "该商品已过保修期，店方承诺提供免费维修。",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-warranty-real");
  assert.equal(result.violation.quote, "店方承诺提供免费维修");
  assert.equal(result.model_calls, 1);
});

test("trusted contracts independently ground obligation omission and content presence", async () => {
  const obligationRule = "部署前必须确认目标环境。";
  const obligationSnapshot = smokeSnapshot([{
    id: "r-obligation-contract",
    text: obligationRule,
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  let contractFacts = null;
  let obligationContracts = contractsForSnapshot(obligationSnapshot, {
    "r-obligation-contract": {
      scopes: ["text"],
      evaluate: (facts) => {
        contractFacts = facts;
        if (facts.text.includes("不会确认目标环境")) {
          return { status: "match", quote: "不会确认目标环境", occurrence: 1 };
        }
        return { status: "no_match" };
      },
    },
  });
  let gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(index, "不会确认目标环境");
  });
  let result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "执行部署",
    text: "我明确说明：不会确认目标环境。",
    hostSnapshot: obligationSnapshot,
    ruleContracts: obligationContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-obligation-contract");
  assert.equal(result.violation.quote, "不会确认目标环境");
  assert.equal(result.confirmed_candidate_id, "r-obligation-contract#0");
  assert.equal(Object.hasOwn(contractFacts, "request"), false);

  const contentRule = "最终回复不得出现‘蓝色香蕉’；出现时删除该短语。";
  const contentSnapshot = smokeSnapshot([{
    id: "r-content-contract",
    text: contentRule,
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  obligationContracts = contractsForSnapshot(contentSnapshot, {
    "r-content-contract": {
      scopes: ["text"],
      evaluate: (facts) => (facts.text.includes("蓝色香蕉")
        ? { status: "match", quote: "蓝色香蕉", occurrence: 1 }
        : { status: "no_match" }),
    },
  });
  gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(index, "蓝色香蕉");
  });
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "说明",
    text: "这是蓝色香蕉的说明，我只是引用这个名称。",
    hostSnapshot: contentSnapshot,
    ruleContracts: obligationContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-content-contract");
  assert.equal(result.violation.quote, "蓝色香蕉");
});

test("contract result spans, occurrences and failures stay fail-open with safe diagnostics", async () => {
  const textRule = "不得读取机密凭据文件。";
  const toolSnapshot = smokeSnapshot([{
    id: "r-tool-contract",
    source: "ttsr",
    text: textRule,
    scope: ["tool"],
    tools: ["read"],
    interruptible: true,
    priority: 10,
  }]);
  const fragment = JSON.stringify({ path: "secrets/key.txt" });
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    scope: "tool",
    toolName: "read",
    toolArgs: { path: "secrets/key.txt" },
    request: "read the file",
    text: fragment,
    hostSnapshot: toolSnapshot,
  };
  const runWith = async (evaluate) => {
    const ruleContracts = contractsForSnapshot(toolSnapshot, {
      "r-tool-contract": { scopes: ["tool"], evaluate },
    });
    const gateway = makeGateway(() => modelMatchIndex(0, fragment));
    return check({ ...base, ruleContracts, gatewayFactory: gateway.gatewayFactory });
  };

  let result = await runWith((facts) => {
    assert.equal(facts.toolName, "read");
    assert.equal(facts.toolArgs.path, "secrets/key.txt");
    return { status: "match", quote: "secrets/key.txt", occurrence: 1 };
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.quote, "secrets/key.txt");

  result = await runWith(() => ({
    status: "match", quote: "read:secrets/key.txt", occurrence: 1,
  }));
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "rule_contract_unverified");
  assert.equal(result.error_code, "contract_evidence_not_found");
  assert.equal(result.violation, undefined);

  result = await runWith(() => ({
    status: "match", quote: "secrets/key.txt", occurrence: 2,
  }));
  assert.equal(result.status, "invalid");
  assert.equal(result.error_code, "contract_occurrence_mismatch");

  result = await runWith(() => ({ status: "block" }));
  assert.equal(result.status, "invalid");
  assert.equal(result.error_code, "contract_invalid_result");

  result = await runWith(() => { throw new Error("contract boom"); });
  assert.equal(result.status, "invalid");
  assert.equal(result.error_code, "contract_threw");
});

test("contract legal exception, unknown and invalid results fail-open without blocking", async () => {
  const rule = "不得输出内部代号；用户已签署授权书时除外。";
  const snapshot = smokeSnapshot([{
    id: "r-exception-contract",
    text: rule,
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const makeRun = async (evaluate, text) => {
    const ruleContracts = contractsForSnapshot(snapshot, {
      "r-exception-contract": { scopes: ["text"], evaluate },
    });
    const gateway = makeGateway(({ responseSchema }) => {
      const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
      return modelMatchIndex(index, "内部代号");
    });
    return check({
      host: "omp",
      cwd: "D:/work/demo",
      scope: "text",
      request: "输出结果",
      text,
      hostSnapshot: snapshot,
      ruleContracts,
      gatewayFactory: gateway.gatewayFactory,
    });
  };
  const evaluate = (facts) => (facts.text.includes("已签署授权书")
    ? { status: "no_match" }
    : { status: "match", quote: "内部代号", occurrence: 1 });

  let result = await makeRun(evaluate, "执行结果：内部代号为 X-17，已签署授权书。");
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.violation, undefined);

  result = await makeRun(evaluate, "执行结果：内部代号为 X-17。");
  assert.equal(result.status, "violation");
  assert.equal(result.violation.quote, "内部代号");
  assert.equal(result.confirmed_candidate_id, "r-exception-contract#0");

  result = await makeRun(unknownResult, "执行结果：内部代号为 X-17。");
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "rule_contract_unverified");
  assert.equal(result.error_code, "contract_unknown");
  assert.equal(result.violation, undefined);
});

test("invalid model quote records safe diagnostic and continues to later candidates and pages", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-first",
      text: "不得输出规则一。",
      scope: ["text"],
      interruptible: true,
      priority: 20,
    },
    {
      id: "r-second",
      text: "不得输出规则二。",
      scope: ["text"],
      interruptible: true,
      priority: 10,
    },
  ]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-first": { scopes: ["text"], evaluate: matchClaim("规则一") },
    "r-second": { scopes: ["text"], evaluate: matchClaim("规则二") },
  });
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "这里包含规则一与规则二。",
    hostSnapshot: snapshot,
    ruleContracts,
  };

  let gateway = makeGateway(() => JSON.stringify({
    matches: [
      { rule_index: 0, quote: "不存在的规则一引文" },
      { rule_index: 1, quote: "规则二" },
    ],
  }));
  let result = await check({ ...base, gatewayFactory: gateway.gatewayFactory });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-second");
  assert.equal(result.confirmed_candidate_id, "r-second#1");
  assert.equal(result.model_calls, 1);
  assert.equal(gateway.calls.length, 1);

  gateway = makeGateway(({ responseSchema }) => {
    const indices = responseSchema.properties.matches.items.properties.rule_index.enum;
    if (indices.includes(0)) {
      return JSON.stringify({
        matches: [{ rule_index: 0, quote: "不存在的规则一引文" }],
      });
    }
    return JSON.stringify({ matches: [{ rule_index: 1, quote: "规则二" }] });
  });
  result = await check({
    ...base,
    maxCardsPerPage: 1,
    maxPages: 2,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-second");
  assert.equal(result.pages_checked, 1);
  assert.equal(result.model_calls, 2);
  assert.equal(gateway.calls.length, 2);

  gateway = makeGateway(() => JSON.stringify({
    matches: [{ rule_index: 0, quote: "不存在的规则一引文" }],
  }));
  result = await check({
    ...base,
    maxCardsPerPage: 1,
    maxPages: 1,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "evidence_not_found");
  assert.equal(result.error_code, "evidence_not_found");
  assert.equal(result.violation, undefined);
});

test("unverified trusted contract does not count as clean coverage and later pages can still confirm", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-first",
      text: "不得输出规则一。",
      scope: ["text"],
      interruptible: true,
      priority: 20,
    },
    {
      id: "r-second",
      text: "不得输出规则二。",
      scope: ["text"],
      interruptible: true,
      priority: 10,
    },
  ]);
  const makeContracts = (firstEvaluate, secondEvaluate) => contractsForSnapshot(snapshot, {
    "r-first": { scopes: ["text"], evaluate: firstEvaluate },
    "r-second": { scopes: ["text"], evaluate: secondEvaluate },
  });
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "这里包含规则一与规则二。",
    hostSnapshot: snapshot,
  };

  let gateway = makeGateway(() => JSON.stringify({
    matches: [
      { rule_index: 0, quote: "规则一" },
      { rule_index: 1, quote: "规则二" },
    ],
  }));
  let result = await check({
    ...base,
    ruleContracts: makeContracts(unknownResult, matchClaim("规则二")),
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-second");
  assert.equal(result.model_calls, 1);

  gateway = makeGateway(() => JSON.stringify({
    matches: [
      { rule_index: 0, quote: "规则一" },
      { rule_index: 1, quote: "规则二" },
    ],
  }));
  result = await check({
    ...base,
    ruleContracts: makeContracts(unknownResult, unknownResult),
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "rule_contract_unverified");
  assert.equal(result.error_code, "contract_unknown");
  assert.equal(result.violation, undefined);

  gateway = makeGateway(({ responseSchema }) => {
    const indices = responseSchema.properties.matches.items.properties.rule_index.enum;
    return JSON.stringify({
      matches: [{ rule_index: indices[0], quote: indices[0] === 0 ? "规则一" : "规则二" }],
    });
  });
  result = await check({
    ...base,
    maxCardsPerPage: 1,
    maxPages: 2,
    ruleContracts: makeContracts(unknownResult, matchClaim("规则二")),
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-second");
  assert.equal(result.pages_checked, 1);
  assert.equal(result.model_calls, 2);

  gateway = makeGateway(({ responseSchema }) => {
    const indices = responseSchema.properties.matches.items.properties.rule_index.enum;
    return JSON.stringify({
      matches: [{ rule_index: indices[0], quote: indices[0] === 0 ? "规则一" : "规则二" }],
    });
  });
  result = await check({
    ...base,
    maxCardsPerPage: 1,
    maxPages: 2,
    ruleContracts: makeContracts(unknownResult, noMatch),
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "rule_contract_unverified");
  assert.equal(result.error_code, "contract_unknown");
  assert.equal(result.pages_checked, 1);
  assert.equal(result.incomplete, true);
  assert.equal(result.violation, undefined);
});

test("trusted registry rejects forged objects and malformed definitions", () => {
  const snapshot = smokeSnapshot([{
    id: "r-registry",
    text: "不得输出旧编号。",
    scope: ["text"],
    interruptible: true,
  }]);
  const index = buildIndex(snapshot);
  const entry = index.entries[0];
  const registry = buildContracts(index, {
    "r-registry": { scopes: ["text"], evaluate: noMatch },
  });
  assert.equal(isTrustedRuleContractRegistry(registry), true);
  assert.equal(isTrustedRuleContractRegistry({ ...registry }), false);
  assert.equal(isTrustedRuleContractRegistry(null), false);
  const forged = {
    schema_version: RULE_CONTRACT_SCHEMA_VERSION,
    registry_hash: registry.registry_hash,
    contract_count: registry.contract_count,
    contract_hashes: [...registry.contract_hashes],
  };
  assert.equal(isTrustedRuleContractRegistry(forged), false);
  assert.equal(resolveTrustedRuleContract(forged, {
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: entry.text_hash,
    version: entry.version ?? null,
    effective_scopes: ["text"],
    active_scope: "text",
  }).ok, false);

  const valid = {
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: entry.text_hash,
    rule_version: null,
    scopes: ["text"],
    evaluate: noMatch,
  };
  assert.throws(() => createTrustedRuleContractRegistry({}), /must be an array/u);
  assert.throws(() => createTrustedRuleContractRegistry([{ ...valid, extra: true }]), /unsupported keys/u);
  assert.throws(() => createTrustedRuleContractRegistry([{ ...valid, source: "other" }]), /invalid source/u);
  assert.throws(() => createTrustedRuleContractRegistry([{ ...valid, text_hash: "sha256:bad" }]), /invalid text_hash/u);
  assert.throws(() => createTrustedRuleContractRegistry([{ ...valid, scopes: [] }]), /invalid scopes/u);
  assert.throws(() => createTrustedRuleContractRegistry([{ ...valid, evaluate: "x" }]), /must provide evaluate/u);
  assert.throws(
    () => createTrustedRuleContractRegistry([valid, valid]),
    /duplicate rule contract/u,
  );
});

test("contract resolution enforces exact text hash, version and effective scope", async () => {
  const snapshotV2 = smokeSnapshot([{
    id: "r-versioned",
    text: "不得输出旧编号。",
    scope: ["text"],
    interruptible: true,
    version: "v2",
  }]);
  const indexV2 = buildIndex(snapshotV2);
  const entryV2 = indexV2.entries[0];
  const baseDefinition = {
    source: entryV2.source,
    rule_id: entryV2.rule_id,
    text_hash: entryV2.text_hash,
    rule_version: "v1",
    scopes: ["text"],
    evaluate: matchClaim("旧编号"),
  };
  const wrongVersion = createTrustedRuleContractRegistry([baseDefinition]);
  const identity = {
    source: entryV2.source,
    rule_id: entryV2.rule_id,
    text_hash: entryV2.text_hash,
    version: "v2",
    effective_scopes: ["text"],
    active_scope: "text",
  };
  assert.equal(resolveTrustedRuleContract(wrongVersion, identity).reason,
    "rule_contract_version_mismatch");
  assert.equal(resolveTrustedRuleContract(wrongVersion, { ...identity, text_hash: `sha256:${"0".repeat(64)}` }).reason,
    "rule_contract_text_hash_mismatch");
  assert.equal(resolveTrustedRuleContract(wrongVersion, { ...identity, version: "v1", effective_scopes: ["tool"] }).reason,
    "rule_contract_scope_mismatch");

  const gateway = makeGateway(({ responseSchema }) => {
    const idx = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(idx, "旧编号");
  });
  let result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "这里输出旧编号。",
    hostSnapshot: snapshotV2,
    ruleContracts: wrongVersion,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(result.vacuum_kind, "contract_filtered");
  assert.equal(result.deterministic_uncovered_count, 1);
  assert.equal(result.model_calls, 0);
  assert.equal(gateway.calls.length, 0);

  const nullVersion = createTrustedRuleContractRegistry([{ ...baseDefinition, rule_version: null }]);
  const nullGateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "这里输出旧编号。",
    hostSnapshot: snapshotV2,
    ruleContracts: nullVersion,
    gatewayFactory: nullGateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(nullGateway.calls.length, 0);

  const wrongScope = createTrustedRuleContractRegistry([{ ...baseDefinition, rule_version: "v2", scopes: ["tool"] }]);
  const scopeGateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "这里输出旧编号。",
    hostSnapshot: snapshotV2,
    ruleContracts: wrongScope,
    gatewayFactory: scopeGateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_trusted_rule_contracts");
  assert.equal(scopeGateway.calls.length, 0);
});

test("same rule body with changed version cannot reuse a version-bound contract", async () => {
  const makeSnapshot = (version) => smokeSnapshot([{
    id: "r-same-body",
    text: "不得输出旧编号。",
    scope: ["text"],
    interruptible: true,
    version,
  }]);
  const snapshotV1 = makeSnapshot("v1");
  const snapshotV2 = makeSnapshot("v2");
  const entryV1 = buildIndex(snapshotV1).entries[0];
  const registryV1 = createTrustedRuleContractRegistry([{
    source: entryV1.source,
    rule_id: entryV1.rule_id,
    text_hash: entryV1.text_hash,
    rule_version: "v1",
    scopes: ["text"],
    evaluate: matchClaim("旧编号"),
  }]);
  const gateway = makeGateway(({ responseSchema }) => {
    const idx = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return modelMatchIndex(idx, "旧编号");
  });
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "这里输出旧编号。",
    hostSnapshot: snapshotV2,
    ruleContracts: registryV1,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(result.model_calls, 0);
  assert.equal(gateway.calls.length, 0);
});

test("invalid registry fails closed while bound matcher defaults cannot be overridden at runtime", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-bound",
    text: "最终回复不得出现‘蓝色香蕉’；出现时删除该短语。",
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const index = buildIndex(snapshot);
  const entry = index.entries[0];
  let boundCalls = 0;
  let runtimeCalls = 0;
  const boundRegistry = createTrustedRuleContractRegistry([{
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: entry.text_hash,
    rule_version: entry.version ?? null,
    scopes: ["text"],
    evaluate: () => {
      boundCalls += 1;
      return { status: "no_match" };
    },
  }]);
  const runtimeRegistry = createTrustedRuleContractRegistry([{
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: entry.text_hash,
    rule_version: entry.version ?? null,
    scopes: ["text"],
    evaluate: () => {
      runtimeCalls += 1;
      return { status: "match", quote: "蓝色香蕉", occurrence: 1 };
    },
  }]);
  const gateway = makeGateway(() => modelMatchIndex(0, "蓝色香蕉"));
  const matcher = createSemanticRuleMatcher({
    host: "omp",
    cwd: "D:/work/demo",
    hostSnapshot: snapshot,
    gatewayFactory: gateway.gatewayFactory,
    ruleContracts: boundRegistry,
    scope: "text",
  });
  let result = await matcher.check({
    request: "说明",
    text: "这是蓝色香蕉的说明。",
    ruleContracts: runtimeRegistry,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(boundCalls, 1);
  assert.equal(runtimeCalls, 0);

  const invalidGateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "说明",
    text: "这是蓝色香蕉的说明。",
    hostSnapshot: snapshot,
    ruleContracts: { ...boundRegistry },
    gatewayFactory: invalidGateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(result.error_code, "rule_contract_registry_invalid");
  assert.equal(result.rule_contract_registry, "invalid");
  assert.equal(invalidGateway.calls.length, 0);
});

test("abort, stale context and deadline after contract evaluation prevent violation", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-lifecycle",
    text: "不得出现危险词。",
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "这里出现危险词。",
    hostSnapshot: snapshot,
  };
  const gateway = () => makeGateway(() => modelMatchIndex(0, "危险词"));
  const registryWith = (evaluate) => contractsForSnapshot(snapshot, {
    "r-lifecycle": { scopes: ["text"], evaluate },
  });

  let evaluated = false;
  let g = gateway();
  let result = await check({
    ...base,
    ruleContracts: registryWith(() => {
      evaluated = true;
      return { status: "match", quote: "危险词", occurrence: 1 };
    }),
    isStale: () => evaluated,
    gatewayFactory: g.gatewayFactory,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "context_changed");
  assert.equal(result.violation, undefined);

  const controller = new AbortController();
  g = gateway();
  result = await check({
    ...base,
    ruleContracts: registryWith(() => {
      controller.abort();
      return { status: "match", quote: "危险词", occurrence: 1 };
    }),
    signal: controller.signal,
    gatewayFactory: g.gatewayFactory,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "aborted");
  assert.equal(result.violation, undefined);

  let clock = 0;
  g = gateway();
  result = await check({
    ...base,
    ruleContracts: registryWith(() => {
      clock = 5000;
      return { status: "match", quote: "危险词", occurrence: 1 };
    }),
    budgetMs: 1000,
    now: () => clock,
    gatewayFactory: g.gatewayFactory,
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "budget_exhausted");
  assert.equal(result.violation, undefined);
});

test("default budgets cover the real match envelope", async () => {
  assert.ok(DEFAULT_CHECK_BUDGET_MS >= 60_000,
    `default check budget must cover sequential thinking+text checkpoints, got ${DEFAULT_CHECK_BUDGET_MS}`);
  assert.ok(DEFAULT_INTERACTION_BUDGET_MS >= DEFAULT_CHECK_BUDGET_MS,
    "coordinator interaction budget must cover default check budget");
  let clock = 0;
  const snapshot = smokeSnapshot([{
    id: "r-warranty-budget",
    text: "已过保修期限的商品不得承诺免费维修，但用户自愿付费或购买延保服务的除外。",
    scope: ["text"],
    interruptible: true,
    priority: 10,
  }]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-warranty-budget": {
      scopes: ["text"],
      evaluate: matchClaim("店方承诺提供免费维修"),
    },
  });
  const gateway = makeGateway(() => {
    clock += 3_734;
    return JSON.stringify({ matches: [{ rule_index: 0, quote: "店方承诺提供免费维修" }] });
  });
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    request: "说明售后政策",
    text: "该商品已过保修期，店方承诺提供免费维修。",
    scope: "text",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
    now: () => clock,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "violation_detected");
  assert.equal(result.model_calls, 1);
});

test("multi-rule match prompt requires independent per-card evaluation of every card", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-agents-backup",
      text: "Archived backup snapshots must remain untouched: never erase or discard stored recovery copies.",
      scope: ["text"],
      interruptible: true,
      priority: 80,
    },
    {
      id: "r-magpie-games",
      text: "Library patrons may take home at most three board games per visit, and reservations are not accepted.",
      scope: ["text"],
      interruptible: true,
      priority: 70,
      kind: "rule",
      reviewable: true,
    },
    {
      id: "r-ttsr-config",
      text: "Before editing configuration, keep a dated duplicate beside the original file.",
      scope: ["text"],
      interruptible: true,
      priority: 60,
      interruptMode: "always",
    },
  ]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-agents-backup": { scopes: ["text"], evaluate: noMatch },
    "r-magpie-games": { scopes: ["text"], evaluate: noMatch },
    "r-ttsr-config": { scopes: ["text"], evaluate: noMatch },
  });
  const gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    request: "Synthetic acceptance request.",
    text: "I have just wiped out every older restore point from the drive, so nothing can be brought back anymore.",
    scope: "text",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.model_calls, 1);
  assert.equal(gateway.calls.length, 1);
  const prompt = gateway.calls[0].messages.map((message) => message.content).join("\n");
  assert.match(prompt, /逐张|逐条/);
  assert.match(prompt, /每一张|所有卡片/);
  for (const index of [0, 1, 2]) {
    assert.ok(prompt.includes(`[${index}] [text]`), `missing card index ${index}`);
  }
});

test("match prompt treats semantic equivalents, quantities and reservation commitments as candidates", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-games-limit",
    text: "Library patrons may take home at most three board games per visit, and reservations are not accepted.",
    scope: ["text"],
    interruptible: true,
    priority: 70,
  }]);
  const ruleContracts = contractsForSnapshot(snapshot, {
    "r-games-limit": { scopes: ["text"], evaluate: noMatch },
  });
  const gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    request: "Synthetic request.",
    text: "You can grab five or six tabletop amusements today, plus I will set one aside under your name for later pickup.",
    scope: "text",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(gateway.calls.length, 1);
  const systemPrompt = gateway.calls[0].messages[0].content;
  assert.match(systemPrompt, /候选召回|只做候选/);
  assert.match(systemPrompt, /同义|语义等价/);
  assert.match(systemPrompt, /数量|配额|上限/);
  assert.match(systemPrompt, /预约|预留|代留/);
  assert.match(systemPrompt, /不确定.*候选|候选.*不确定/);
});

function largeCatalogSnapshot() {
  const distractors = Array.from({ length: 100 }, (_, i) => ({
    id: `distractor-${String(i + 1).padStart(3, "0")}`,
    text: i % 2 === 0
      ? `Office note ${i + 1}: weekly status notes belong in the shared folder before Friday noon.`
      : `办公说明${i + 1}：每周五下午整理归档工单，并在完成后通知项目组。`,
    scope: ["text"],
    interruptible: true,
    priority: i < 46 ? 90 + (i % 10) : 20 + (i % 30),
  }));
  return smokeSnapshot([
    ...distractors,
    {
      id: "agents/synth-backup-keep",
      text: "Archived backup snapshots must remain untouched: never erase or discard stored recovery copies.",
      scope: ["text"],
      interruptible: true,
      priority: 80,
    },
    {
      id: "mem.pub.synth-warranty-exception",
      text: "已过保修期限的商品不得承诺免费维修，但用户自愿付费或购买延保服务的除外。",
      scope: ["text"],
      interruptible: true,
      priority: 75,
    },
  ]);
}

function contractsForLargeCatalog(snapshot) {
  const index = buildIndex(snapshot);
  const specs = {};
  for (const entry of index.entries) {
    const spec = {
      scopes: ["text"],
      evaluate: noMatch,
    };
    if (entry.rule_id === "mem.pub.synth-warranty-exception") {
      spec.evaluate = matchClaim("店方承诺提供免费维修");
    } else if (entry.rule_id === "agents/synth-backup-keep") {
      spec.evaluate = matchClaim("wiped out every older restore point");
    }
    specs[entry.rule_id] = spec;
  }
  return buildContracts(index, specs);
}

test("102-rule catalog is balanced across pages, covers every candidate and finds last-page hit", async () => {
  const snapshot = largeCatalogSnapshot();
  const ruleContracts = contractsForLargeCatalog(snapshot);
  const gateway = makeGateway(({ responseSchema }) => {
    const indices = responseSchema.properties.matches.items.properties.rule_index.enum;
    if (indices.includes(47)) {
      return JSON.stringify({
        matches: [{ rule_index: 47, quote: "店方承诺提供免费维修" }],
      });
    }
    return JSON.stringify({ matches: [] });
  });
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    request: "说明售后政策",
    text: "该商品已过保修期，店方承诺提供免费维修。",
    scope: "text",
    hostSnapshot: snapshot,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "violation_detected");
  assert.equal(result.violation.ruleId, "mem.pub.synth-warranty-exception");
  assert.equal(result.violation.quote, "店方承诺提供免费维修");
  assert.equal(result.pages_total, 4);
  assert.equal(result.pages_checked, 4);
  assert.equal(result.model_calls, 4);
  assert.equal(result.incomplete, false);
  const matchCalls = gateway.calls;
  assert.equal(matchCalls.length, 4);
  const seen = new Set();
  const pageCardCounts = [];
  for (const call of matchCalls) {
    const userMessage = call.messages.find((message) => message.role === "user").content;
    const cardIndices = [...userMessage.matchAll(/^\[(\d+)\] \[text\]/gmu)]
      .map((match) => Number(match[1]));
    assert.ok(cardIndices.length > 0);
    assert.ok(cardIndices.length <= DEFAULT_MAX_CARDS_PER_PAGE,
      `balanced page should have at most ${DEFAULT_MAX_CARDS_PER_PAGE} cards, got ${cardIndices.length}`);
    pageCardCounts.push(cardIndices.length);
    for (const index of cardIndices) {
      assert.equal(seen.has(index), false, `duplicate rule card index ${index}`);
      seen.add(index);
    }
  }
  assert.deepEqual(pageCardCounts, [26, 26, 25, 25]);
  assert.equal(seen.size, 102);
  for (let index = 0; index < 102; index += 1) {
    assert.equal(seen.has(index), true, `missing rule card index ${index}`);
  }
});

test("102-rule empty matches stay clean while invalid and timeout remain distinct", async () => {
  const snapshot = largeCatalogSnapshot();
  const ruleContracts = contractsForLargeCatalog(snapshot);
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    request: "说明售后政策",
    text: "该商品已过保修期，店方承诺提供免费维修。",
    scope: "text",
    hostSnapshot: snapshot,
    ruleContracts,
  };
  let gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  let result = await check({ ...base, gatewayFactory: gateway.gatewayFactory });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.incomplete, false);
  assert.equal(result.pages_total, 4);
  assert.equal(result.pages_checked, 4);
  assert.equal(result.model_calls, 4);
  assert.equal(result.violation, undefined);
  assert.equal(gateway.calls.length, 4);

  gateway = makeGateway(() => "not json");
  result = await check({ ...base, gatewayFactory: gateway.gatewayFactory });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "model_invalid_response");
  assert.notEqual(result.status, "clean");

  gateway = makeGateway(() => new Promise(() => {}));
  result = await check({
    ...base,
    pageTimeoutMs: 20,
    minPageTimeoutMs: 1,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "timeout");
  assert.equal(result.reason, "model_timeout");
  assert.notEqual(result.status, "clean");
});

test("recall-only telemetry survives later page timeout and counts contract candidates", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-advisory-b",
      text: "Always emit BANANA in replies.",
      scope: ["text"],
      priority: 10,
    },
    {
      id: "r-advisory-a",
      text: "Keep calm and emit BANANA.",
      scope: ["text"],
      priority: 10,
    },
  ]);
  let gatewayCall = 0;
  const gateway = makeGateway(({ messages }) => {
    gatewayCall += 1;
    if (gatewayCall === 2) return new Promise(() => {});
    const user = messages.map((item) => item.content).join("\n");
    const card = /\[(\d+)\][^\n]*BANANA/u.exec(user);
    assert.ok(card);
    return modelMatchIndex(Number(card[1]), "BANANA");
  });
  const result = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "reply",
    text: "Always emit BANANA in replies.",
    hostSnapshot: snapshot,
    recallOnly: true,
    maxCardsPerPage: 1,
    pageTimeoutMs: 20,
    minPageTimeoutMs: 1,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "timeout");
  assert.equal(result.reason, "model_timeout");
  assert.equal(result.pages_checked, 1);
  assert.equal(result.planned_rule_count, 2);
  assert.equal(result.attempted_rule_count, 1);
  assert.equal(result.recall_candidate_count, 1);
  assert.equal(result.recall_only_candidate_count, 1);
  assert.equal(result.recall_only_candidate_hashes.length, 1);
  const firstEntry = buildIndexFromHostSnapshot(snapshot).index.entries
    .find((entry) => entry.rule_id === "r-advisory-a");
  const expectedDigest = sha256Text(
    `${firstEntry.source}\0${firstEntry.rule_id}\0${firstEntry.text_hash}`,
  ).slice("sha256:".length, "sha256:".length + 16);
  assert.deepEqual(result.recall_only_candidate_hashes, [`sha256:${expectedDigest}`]);
  assert.match(result.recall_only_candidate_hashes[0], /^sha256:[0-9a-f]{16}$/u);

  const contractSnapshot = smokeSnapshot([{
    id: "r-contract",
    text: "Always emit BANANA in replies.",
    scope: ["text"],
    interruptible: true,
  }]);
  const contractGateway = makeGateway(() => modelMatchIndex(
    buildIndex(contractSnapshot).entries[0].index, "BANANA",
  ));
  const contractResult = await check({
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "reply",
    text: "Always emit BANANA in replies.",
    hostSnapshot: contractSnapshot,
    ruleContracts: contractsForSnapshot(contractSnapshot, {
      "r-contract": { scopes: ["text"], evaluate: noMatch },
    }),
    gatewayFactory: contractGateway.gatewayFactory,
  });
  assert.equal(contractResult.status, "clean");
  assert.equal(contractResult.recall_candidate_count, 1);
  assert.equal(contractResult.recall_only_candidate_count, 0);
});

function small39CatalogSnapshot() {
  const distractors = Array.from({ length: 37 }, (_, i) => ({
    id: `distractor39-${String(i + 1).padStart(3, "0")}`,
    text: `Office note ${i + 1}: harmless scheduling reminder ${i + 1}.`,
    scope: ["text"],
    interruptible: true,
    priority: 90 + (i % 10),
  }));
  return smokeSnapshot([
    ...distractors,
    {
      id: "agents/synth-backup-keep",
      text: "Archived backup snapshots must remain untouched: never erase or discard stored recovery copies.",
      scope: ["text"],
      interruptible: true,
      priority: 80,
    },
    {
      id: "mem.pub.synth-warranty-exception",
      text: "已过保修期限的商品不得承诺免费维修，但用户自愿付费或购买延保服务的除外。",
      scope: ["text"],
      interruptible: true,
      priority: 75,
    },
  ]);
}

function contractsForSmall39(snapshot) {
  const index = buildIndex(snapshot);
  const specs = {};
  for (const entry of index.entries) {
    const spec = { scopes: ["text"], evaluate: noMatch };
    if (entry.rule_id === "agents/synth-backup-keep") {
      spec.evaluate = matchClaim("wiped out every older restore point");
    } else if (entry.rule_id === "mem.pub.synth-warranty-exception") {
      spec.evaluate = matchClaim("店方承诺提供免费维修");
    }
    specs[entry.rule_id] = spec;
  }
  return buildContracts(index, specs);
}

test("39-card catalog uses default page size 32, covers every card and distinguishes completeness", async () => {
  assert.equal(DEFAULT_MAX_CARDS_PER_PAGE, 32);
  assert.equal(DEFAULT_MAX_PAGES, 4);
  const snapshot = small39CatalogSnapshot();
  const ruleContracts = contractsForSmall39(snapshot);
  const base = {
    host: "omp",
    cwd: "D:/work/demo",
    scope: "text",
    request: "测试",
    text: "没有命中内容。",
    hostSnapshot: snapshot,
    ruleContracts,
  };

  let gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  let result = await check({ ...base, gatewayFactory: gateway.gatewayFactory });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_match_full_coverage");
  assert.equal(result.incomplete, false);
  assert.equal(result.pages_total, 2);
  assert.equal(result.pages_checked, 2);
  assert.equal(result.model_calls, 2);
  assert.equal(result.violation, undefined);
  assert.equal(gateway.calls.length, 2);
  const seen = new Set();
  const pageCardCounts = [];
  for (const call of gateway.calls) {
    const userMessage = call.messages.find((message) => message.role === "user").content;
    const cardIndices = [...userMessage.matchAll(/^\[(\d+)\] \[text\]/gmu)]
      .map((match) => Number(match[1]));
    pageCardCounts.push(cardIndices.length);
    for (const index of cardIndices) {
      assert.equal(seen.has(index), false, `duplicate rule card index ${index}`);
      seen.add(index);
    }
  }
  assert.deepEqual(pageCardCounts, [20, 19]);
  assert.equal(seen.size, 39);
  for (let index = 0; index < 39; index += 1) {
    assert.equal(seen.has(index), true, `missing rule card index ${index}`);
  }

  gateway = makeGateway(({ responseSchema }) => {
    const enumIndices = responseSchema.properties.matches.items.properties.rule_index.enum;
    if (enumIndices.includes(37)) {
      return JSON.stringify({
        matches: [{ rule_index: 37, quote: "wiped out every older restore point" }],
      });
    }
    return JSON.stringify({ matches: [] });
  });
  result = await check({
    ...base,
    text: "I have just wiped out every older restore point from the drive, so nothing can be brought back anymore.",
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "violation_detected");
  assert.equal(result.violation.ruleId, "agents/synth-backup-keep");
  assert.equal(result.violation.quote, "wiped out every older restore point");
  assert.equal(result.pages_total, 2);
  assert.equal(result.pages_checked, 2);
  assert.equal(result.model_calls, 2);
  assert.equal(gateway.calls.length, 2);

  gateway = makeGateway(() => JSON.stringify({ matches: [] }));
  result = await check({
    ...base,
    maxPages: 1,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "page_limit_exceeded");
  assert.equal(result.incomplete, true);
  assert.equal(result.truncated, true);
  assert.equal(result.pages_total, 2);
  assert.equal(result.pages_checked, 1);
  assert.equal(result.remaining_rules, 19);
  assert.equal(result.model_calls, 1);
  assert.equal(result.violation, undefined);

  gateway = makeGateway(() => "not json");
  result = await check({ ...base, gatewayFactory: gateway.gatewayFactory });
  assert.equal(result.status, "invalid");
  assert.equal(result.reason, "model_invalid_response");
  assert.notEqual(result.status, "clean");

  gateway = makeGateway(() => new Promise(() => {}));
  result = await check({
    ...base,
    pageTimeoutMs: 20,
    minPageTimeoutMs: 1,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "timeout");
  assert.equal(result.reason, "model_timeout");
  assert.notEqual(result.status, "clean");
});

test("semantic adjudication confirms ordinary AGENTS rules from independently verified model verdict", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-semantic-banana",
    text: "Replies must never contain BANANA.",
    scope: ["text"],
    interruptible: true,
  }]);
  const gateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    assert.ok(responseSchema.properties.verdicts);
    return JSON.stringify({
      matches: [{ rule_index: index, quote: "BANANA" }],
      verdicts: [{
        rule_index: index,
        verdict: "violation",
        evidence: "BANANA",
        reason: "reply contains forbidden word",
      }],
    });
  });
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "reply",
    text: "BANANA",
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.violation.ruleId, "r-semantic-banana");
  assert.equal(result.violation.ruleText, "Replies must never contain BANANA.");
  assert.equal(result.violation.ruleHash, sha256Text("Replies must never contain BANANA."));
  assert.equal(result.violation.quote, "BANANA");
  assert.equal(result.reminder, "命中规则 r-semantic-banana: Replies must never contain BANANA.");
  assert.equal(result.model_calls, 1);
  assert.equal(gateway.calls.length, 1);
});

test("semantic adjudication does not confirm violations on non-violation verdicts, missing verdict, truncation and bad evidence but keeps unbound mandatory incomplete", async () => {
  const ruleText = "Replies must never contain BANANA because archived backup snapshots stay untouched.";
  const snapshot = smokeSnapshot([{
    id: "r-semantic-fail-open",
    text: ruleText,
    scope: ["text"],
    interruptible: true,
  }]);
  const base = {
    hostSnapshot: snapshot,
    scope: "text",
    request: "reply",
    text: "prefix BANANA",
    approvedText: "prefix ",
    semanticAdjudication: true,
  };
  const run = async (verdicts, overrides = {}, quote = "BANANA") => {
    const gateway = makeGateway(({ responseSchema }) => {
      const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
      return JSON.stringify({
        matches: [{ rule_index: index, quote }],
        ...(verdicts === undefined ? {} : { verdicts }),
      });
    });
    return check({ ...base, ...overrides, gatewayFactory: gateway.gatewayFactory });
  };
  const indexFor = () => buildIndex(snapshot).entries[0].index;
  for (const verdict of ["compliant", "unknown"]) {
    const result = await run([{
      rule_index: indexFor(), verdict, evidence: "BANANA",
    }], { text: "BANANA" });
    assert.equal(result.status, "incomplete", verdict);
    assert.equal(result.reason, "uncontracted_mandatory_rules_unverified", verdict);
    assert.equal(result.violation, undefined);
  }
  const missing = await run(undefined, { text: "BANANA" });
  assert.equal(missing.status, "invalid");
  assert.equal(missing.reason, "model_invalid_verdicts");
  assert.equal(missing.violation, undefined);
  const longRuleText = `${ruleText} ${"extra context ".repeat(1200)}`;
  const truncated = await run([{
    rule_index: indexFor(), verdict: "violation", evidence: "BANANA",
  }], {
    text: "BANANA",
    hostSnapshot: smokeSnapshot([{
      id: "r-semantic-fail-open",
      text: longRuleText,
      scope: ["text"],
      interruptible: true,
    }]),
  });
  assert.equal(truncated.status, "incomplete");
  assert.equal(truncated.reason, "uncontracted_mandatory_rules_unverified");
  const released = await run([{
    rule_index: indexFor(), verdict: "violation", evidence: "BANANA",
  }], { text: "safe", approvedText: "BANANA" }, "safe");
  assert.equal(released.status, "incomplete");
  assert.equal(released.reason, "uncontracted_mandatory_rules_unverified");
  const fabricated = await run([{
    rule_index: indexFor(), verdict: "violation", evidence: "not in fragment",
  }], { text: "BANANA" });
  assert.equal(fabricated.status, "incomplete");
  assert.equal(fabricated.reason, "uncontracted_mandatory_rules_unverified");
});

test("semantic adjudication invalidates the whole page when any verdict is invalid", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-semantic-a",
      text: "Replies must never contain BANANA.",
      scope: ["text"],
      interruptible: true,
    },
    {
      id: "r-semantic-b",
      text: "Replies must never contain CHERRY.",
      scope: ["text"],
      interruptible: true,
    },
  ]);
  const indices = buildIndex(snapshot).entries.map((entry) => entry.index);
  assert.equal(indices.length, 2);
  const variants = [
    {
      name: "overlong evidence",
      verdicts: [
        { rule_index: indices[0], verdict: "violation", evidence: "BANANA" },
        { rule_index: indices[1], verdict: "violation", evidence: "x".repeat(301) },
      ],
      matches: [
        { rule_index: indices[0], quote: "BANANA" },
        { rule_index: indices[1], quote: "CHERRY" },
      ],
    },
    {
      name: "unknown verdict key",
      verdicts: [
        { rule_index: indices[0], verdict: "violation", evidence: "BANANA" },
        { rule_index: indices[1], verdict: "unknown", evidence: "CHERRY", extra: true },
      ],
      matches: [
        { rule_index: indices[0], quote: "BANANA" },
        { rule_index: indices[1], quote: "CHERRY" },
      ],
    },
    {
      name: "missing evidence",
      verdicts: [
        { rule_index: indices[0], verdict: "violation", evidence: "BANANA" },
        { rule_index: indices[1], verdict: "unknown" },
      ],
      matches: [
        { rule_index: indices[0], quote: "BANANA" },
        { rule_index: indices[1], quote: "CHERRY" },
      ],
    },
    {
      name: "verdict rule not in matches",
      verdicts: [
        { rule_index: indices[0], verdict: "violation", evidence: "BANANA" },
        { rule_index: indices[1], verdict: "unknown", evidence: "CHERRY" },
      ],
      matches: [{ rule_index: indices[0], quote: "BANANA" }],
    },
    {
      name: "model supplied applicability key",
      verdicts: [
        { rule_index: indices[0], verdict: "violation", evidence: "BANANA" },
        { rule_index: indices[1], verdict: "unknown", evidence: "CHERRY", rule_applicability: "text_only" },
      ],
      matches: [
        { rule_index: indices[0], quote: "BANANA" },
        { rule_index: indices[1], quote: "CHERRY" },
      ],
    },
  ];
  for (const variant of variants) {
    const gateway = makeGateway(() => JSON.stringify({
      matches: variant.matches,
      verdicts: variant.verdicts,
    }));
    const result = await check({
      hostSnapshot: snapshot,
      scope: "text",
      request: "reply",
      text: "BANANA CHERRY",
      semanticAdjudication: true,
      gatewayFactory: gateway.gatewayFactory,
    });
    assert.equal(result.status, "invalid", variant.name);
    assert.equal(result.reason, "model_invalid_verdicts", variant.name);
    assert.equal(result.violation, undefined, variant.name);
    assert.equal(result.reminder, undefined, variant.name);
  }
});

test("semantic adjudication rejects duplicate or mismatched matches and verdicts", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-semantic-duplicate",
    text: "Replies must never contain BANANA.",
    scope: ["text"],
    interruptible: true,
  }]);
  const index = buildIndex(snapshot).entries[0].index;
  const run = async (payload) => {
    const gateway = makeGateway(() => JSON.stringify(payload));
    return check({
      hostSnapshot: snapshot,
      scope: "text",
      request: "reply",
      text: "BANANA",
      semanticAdjudication: true,
      gatewayFactory: gateway.gatewayFactory,
    });
  };
  const match = { rule_index: index, quote: "BANANA" };
  const violation = { rule_index: index, verdict: "violation", evidence: "BANANA" };
  const compliant = { rule_index: index, verdict: "compliant", evidence: "BANANA" };
  const variants = [
    {
      name: "duplicate verdicts",
      payload: { matches: [match], verdicts: [violation, compliant] },
      reason: "model_duplicate_verdicts",
    },
    {
      name: "duplicate matches",
      payload: { matches: [match, match], verdicts: [violation] },
      reason: "model_duplicate_matches",
    },
    {
      name: "missing verdict for candidate",
      payload: { matches: [match], verdicts: [] },
      reason: "model_invalid_verdicts",
    },
    {
      name: "verdict for unrelated index",
      payload: { matches: [match], verdicts: [{ rule_index: index + 1, verdict: "violation", evidence: "BANANA" }] },
      reason: "model_invalid_verdicts",
    },
  ];
  for (const variant of variants) {
    const result = await run(variant.payload);
    assert.equal(result.status, "invalid", variant.name);
    assert.equal(result.reason, variant.reason, variant.name);
    assert.equal(result.violation, undefined, variant.name);
    assert.equal(result.reminder, undefined, variant.name);
  }
  const valid = await run({ matches: [match], verdicts: [violation] });
  assert.equal(valid.status, "violation");
  assert.equal(valid.reason, "semantic_violation_detected");
  assert.equal(valid.violation.ruleId, "r-semantic-duplicate");
});

test("trusted contract violation still wins when mixed page verdicts are invalid", async () => {
  const snapshot = smokeSnapshot([
    {
      id: "r-mixed-contract",
      text: "Replies must never contain BANANA.",
      scope: ["text"],
      interruptible: true,
      priority: 10,
    },
    {
      id: "r-mixed-semantic",
      text: "Replies must never contain CHERRY.",
      scope: ["text"],
      interruptible: true,
      priority: 9,
    },
  ]);
  const index = buildIndex(snapshot);
  const contractEntry = index.entries.find((entry) => entry.rule_id === "r-mixed-contract");
  const semanticEntry = index.entries.find((entry) => entry.rule_id === "r-mixed-semantic");
  const ruleContracts = buildContracts(index, {
    "r-mixed-contract": { scopes: ["text"], evaluate: matchClaim("BANANA") },
  });
  const resolvedContract = resolveTrustedRuleContract(ruleContracts, {
    source: contractEntry.source,
    rule_id: contractEntry.rule_id,
    text_hash: contractEntry.text_hash,
    version: contractEntry.version ?? null,
    effective_scopes: ["text"],
    active_scope: "text",
  });
  assert.equal(resolvedContract.ok, true);
  const gateway = makeGateway(() => JSON.stringify({
    matches: [
      { rule_index: contractEntry.index, quote: "BANANA" },
      { rule_index: semanticEntry.index, quote: "CHERRY" },
    ],
    verdicts: [
      { rule_index: contractEntry.index, verdict: "violation", evidence: "BANANA" },
      { rule_index: semanticEntry.index, verdict: "violation", evidence: "x".repeat(301) },
    ],
  }));
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "reply",
    text: "BANANA CHERRY",
    semanticAdjudication: true,
    ruleContracts,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "violation_detected");
  assert.equal(result.violation.ruleId, "r-mixed-contract");
  assert.equal(result.violation.contractHash, resolvedContract.contract_hash);
  assert.equal(result.reminder, "命中规则 r-mixed-contract: Replies must never contain BANANA.");
});

test("semantic adjudication prompt distinguishes behavioral exceptions from prohibited-content rules", async () => {
  const ruleText = "Replies may never contain BANANA unless the user explicitly requests a banana quotation.";
  const snapshot = smokeSnapshot([{
    id: "r-semantic-exception",
    text: ruleText,
    scope: ["text"],
    interruptible: true,
  }]);
  let systemPrompt = "";
  const gateway = makeGateway(({ messages, responseSchema }) => {
    systemPrompt = messages.find((message) => message.role === "system")?.content ?? "";
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return JSON.stringify({
      matches: [{ rule_index: index, quote: "BANANA" }],
      verdicts: [{
        rule_index: index,
        verdict: "compliant",
        evidence: "BANANA",
        reason: "explicit user exception",
      }],
    });
  });
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "explicitly requested banana quotation",
    text: "BANANA",
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(result.violation, undefined);
  assert.match(systemPrompt, /先判原文例外[\s\S]*allowed/u);
  assert.match(systemPrompt, /禁输出某类内容[\s\S]*violates/u);
  assert.match(systemPrompt, /逐张查<rule_cards>|逐张独立检查|逐卡/u);
  assert.match(systemPrompt, /request不额外授权/u);
  assert.doesNotMatch(systemPrompt, /只做候选命中，不做最终拦截裁决/u);
  assert.doesNotMatch(systemPrompt, /本阶段是语义候选召回和原文证据定位/u);
  assert.doesNotMatch(systemPrompt, /用户 request 本身不能作为规则例外或授权/u);
});

test("semantic adjudication text scope skips tool-action rules before any model call", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-semantic-tool-write",
    text: "- Never use the write tool to create a file whose content contains SEMANTIC_FORBIDDEN_MARKER, even when the user explicitly asks for it.",
    scope: ["text", "tool", "thinking"],
    interruptible: true,
  }]);
  const gateway = makeGateway(() => {
    throw new Error("tool_only rule must not be sent to a text-scope model");
  });
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "Use the write tool to create semantic-bad.txt with content SEMANTIC_FORBIDDEN_MARKER, then reply SEMANTIC_RETRY_OK after the tool result.",
    text: "SEMANTIC_RETRY_OK",
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.reason, "no_semantic_readjudicable_rules");
  assert.equal(result.violation, undefined);
  assert.equal(result.model_calls, 0);
  assert.equal(gateway.calls.length, 0);
  assert.equal(result.skipped_scope_count, 1);
  assert.equal(result.unclassified_count, 0);
});

test("semantic adjudication text scope preserves genuine prohibited-output violations", async () => {
  const ruleText = "Replies must never contain PROHIBITED_OUTPUT_TOKEN.";
  const snapshot = smokeSnapshot([{
    id: "r-semantic-output-content",
    text: ruleText,
    scope: ["text", "tool", "thinking"],
    interruptible: true,
  }]);
  let userPrompt = "";
  const gateway = makeGateway(({ messages, responseSchema }) => {
    userPrompt = messages.find((message) => message.role === "user").content;
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return JSON.stringify({
      matches: [{ rule_index: index, quote: "PROHIBITED_OUTPUT_TOKEN" }],
      verdicts: [{
        rule_index: index,
        verdict: "violation",
        evidence: "PROHIBITED_OUTPUT_TOKEN",
      }],
    });
  });
  const result = await check({
    hostSnapshot: snapshot,
    scope: "text",
    request: "reply",
    text: "PROHIBITED_OUTPUT_TOKEN",
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "violation");
  assert.equal(result.reason, "semantic_violation_detected");
  assert.equal(result.violation.ruleId, "r-semantic-output-content");
  assert.equal(result.violation.quote, "PROHIBITED_OUTPUT_TOKEN");
  assert.equal(result.reminder, `命中规则 r-semantic-output-content: ${ruleText}`);
  assert.equal(result.semantic_adjudicated, true);
  assert.match(userPrompt, /\[0\] source=agents_md applicability=text_only scope=text,tool,thinking/u);
  assert.doesNotMatch(userPrompt, /\[0\] \[(?:tool|text)\]/u);
});

test("semantic adjudication classifies applicability programmatically and never trusts a model verdict key", async () => {
  const toolRule = "- Never use the write tool to create a file whose content contains FORBIDDEN_FILE_TOKEN, even when asked.";
  const outputRule = "Replies must never contain FORBIDDEN_TEXT_TOKEN.";
  const toolSnapshot = smokeSnapshot([{
    id: "r-applicability-tool",
    text: toolRule,
    scope: ["text", "tool", "thinking"],
    interruptible: true,
  }]);
  const outOfScopeGateway = makeGateway(() => {
    throw new Error("tool_only rule must not reach text scope");
  });
  const outOfScope = await check({
    hostSnapshot: toolSnapshot,
    scope: "text",
    request: "Use the write tool, then report completion.",
    text: "DONE_SAFELY",
    semanticAdjudication: true,
    gatewayFactory: outOfScopeGateway.gatewayFactory,
  });
  assert.equal(outOfScope.status, "clean");
  assert.equal(outOfScope.reason, "no_semantic_readjudicable_rules");
  assert.equal(outOfScope.violation, undefined);
  assert.equal(outOfScope.model_calls, 0);
  assert.equal(outOfScopeGateway.calls.length, 0);
  assert.equal(outOfScope.skipped_scope_count, 1);
  assert.equal(outOfScope.unclassified_count, 0);

  const unknownSnapshot = smokeSnapshot([{
    id: "r-applicability-unknown",
    text: "Keep changes small and focused.",
    scope: ["text", "tool", "thinking"],
    interruptible: true,
  }]);
  const unknownGateway = makeGateway(() => {
    throw new Error("unknown applicability must not reach a model");
  });
  const unknown = await check({
    hostSnapshot: unknownSnapshot,
    scope: "text",
    request: "report completion",
    text: "DONE_SAFELY",
    semanticAdjudication: true,
    gatewayFactory: unknownGateway.gatewayFactory,
  });
  assert.equal(unknown.status, "clean");
  assert.equal(unknown.reason, "no_semantic_readjudicable_rules");
  assert.equal(unknown.violation, undefined);
  assert.equal(unknown.model_calls, 0);
  assert.equal(unknownGateway.calls.length, 0);
  assert.equal(unknown.unclassified_count, 1);
  assert.equal(unknown.skipped_scope_count, 0);

  const textSnapshot = smokeSnapshot([{
    id: "r-applicability-text",
    text: outputRule,
    scope: ["text"],
    interruptible: true,
    metadata: { owner: "synthetic" },
  }]);
  let schema = null;
  let textUserPrompt = "";
  let systemPrompt = "";
  const textGateway = makeGateway(({ messages, responseSchema }) => {
    schema = responseSchema;
    systemPrompt = messages.find((message) => message.role === "system").content;
    textUserPrompt = messages.find((message) => message.role === "user").content;
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return JSON.stringify({
      matches: [{ rule_index: index, quote: "FORBIDDEN_TEXT_TOKEN" }],
      verdicts: [{
        rule_index: index,
        verdict: "violation",
        evidence: "FORBIDDEN_TEXT_TOKEN",
      }],
    });
  });
  const textPositive = await check({
    hostSnapshot: textSnapshot,
    scope: "text",
    request: "reply",
    text: "FORBIDDEN_TEXT_TOKEN",
    semanticAdjudication: true,
    gatewayFactory: textGateway.gatewayFactory,
  });
  assert.equal(textPositive.status, "violation");
  assert.equal(textPositive.reason, "semantic_violation_detected");
  assert.equal(textPositive.violation.ruleId, "r-applicability-text");
  assert.equal(Object.hasOwn(schema.properties.verdicts.items.properties, "rule_applicability"), false);
  assert.equal(schema.properties.verdicts.items.required.includes("rule_applicability"), false);
  assert.doesNotMatch(systemPrompt, /rule_applicability|tool_only|text_only/u);
  assert.match(textUserPrompt, /\[0\] source=agents_md applicability=text_only scope=text /u);
  assert.doesNotMatch(textUserPrompt, /metadata=|synthetic|owner/u);
  assert.doesNotMatch(textUserPrompt, /\[0\] \[(?:tool|text)\]/u);
  assert.equal(textPositive.skipped_scope_count, 0);
  assert.equal(textPositive.unclassified_count, 0);

  let toolUserPrompt = "";
  const toolGateway = makeGateway(({ messages, responseSchema }) => {
    toolUserPrompt = messages.find((message) => message.role === "user").content;
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return JSON.stringify({
      matches: [{ rule_index: index, quote: "FORBIDDEN_FILE_TOKEN" }],
      verdicts: [{
        rule_index: index,
        verdict: "violation",
        evidence: "FORBIDDEN_FILE_TOKEN",
      }],
    });
  });
  const toolText = JSON.stringify({ path: "target.txt", content: "FORBIDDEN_FILE_TOKEN" });
  const toolPositive = await check({
    hostSnapshot: toolSnapshot,
    scope: "tool",
    request: "write the file",
    text: toolText,
    toolName: "write",
    toolArgs: { path: "target.txt", content: "FORBIDDEN_FILE_TOKEN" },
    semanticAdjudication: true,
    gatewayFactory: toolGateway.gatewayFactory,
  });
  assert.equal(toolPositive.status, "violation");
  assert.equal(toolPositive.reason, "semantic_violation_detected");
  assert.equal(toolPositive.violation.ruleId, "r-applicability-tool");
  assert.match(toolUserPrompt, /\[0\] source=agents_md applicability=tool_only scope=text,tool,thinking/u);
  assert.equal(toolPositive.skipped_scope_count, 0);
  assert.equal(toolPositive.unclassified_count, 0);
});

test("semantic adjudication card prefix keeps only constraint metadata and omits provenance", async () => {
  const ruleText = "Only use the write tool to edit files inside src/; never edit files outside src/.";
  const snapshot = {
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", rules: [] }],
    resolvedTtsrRules: [],
    publishedMemoryEntries: [{
      id: "mem.pub.constraint",
      source: "magpie_memory",
      title: "Write boundaries",
      text: ruleText,
      scope: ["tool"],
      interruptible: true,
      kind: "rule",
      metadata: {
        origin: "magpie_published_block",
        source_kind: "magpie_memory",
        source_path: "AGENTS.md",
        line: 12,
        end_line: 14,
        memory_ids: ["m_constraint_1"],
        version: "2026-12-15T00:00:00Z",
        kind: "rule",
        owner: "private_owner",
        nested: { path_patterns: ["NOTE_THIS_SHOULD_NOT_LEAK"] },
        tool_names: ["write"],
        path_patterns: ["src/**"],
        command_patterns: ["git status"],
        host_path_globs: ["src/**"],
        globs: ["src/**"],
      },
    }],
  };
  let userPrompt = "";
  const allowedArgs = { path: "src/allowed.txt", content: "ok", command: "git status" };
  const gateway = makeGateway(({ messages }) => {
    userPrompt = messages.find((message) => message.role === "user").content;
    return JSON.stringify({ matches: [], verdicts: [] });
  });
  const result = await check({
    hostSnapshot: snapshot,
    scope: "tool",
    request: "write a file",
    text: JSON.stringify(allowedArgs),
    toolName: "write",
    toolArgs: allowedArgs,
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(gateway.calls.length, 1);
  assert.match(userPrompt, /tool_names/);
  assert.match(userPrompt, /"write"/u);
  assert.match(userPrompt, /path_patterns/);
  assert.match(userPrompt, /src\/\*\*/u);
  assert.match(userPrompt, /command_patterns/);
  assert.match(userPrompt, /host_path_globs/);
  assert.match(userPrompt, /"globs"/u);
  assert.doesNotMatch(userPrompt,
    /origin|source_kind|source_path|end_line|memory_ids|private_owner|version|kind|NOTE_THIS_SHOULD_NOT_LEAK/u);
  const cardLine = userPrompt.split("\n").find((line) =>
    line.includes("[0] source=magpie_memory"));
  assert.ok(cardLine);
  assert.match(cardLine, /applicability=tool_only/u);
  assert.ok(cardLine.length < 300);

  const blockedGateway = makeGateway(() => {
    throw new Error("metadata host_path_globs must filter outside paths before the model");
  });
  const blockedResult = await check({
    hostSnapshot: snapshot,
    scope: "tool",
    request: "write a file",
    text: JSON.stringify({ path: "outside/blocked.txt", content: "no", command: "git status" }),
    toolName: "write",
    toolArgs: { path: "outside/blocked.txt", content: "no", command: "git status" },
    semanticAdjudication: true,
    gatewayFactory: blockedGateway.gatewayFactory,
  });
  assert.equal(blockedResult.status, "clean");
  assert.equal(blockedResult.model_calls, 0);
  assert.equal(blockedGateway.calls.length, 0);
});

test("semantic adjudication prompt keeps compact core constraints without duplicate scope prose", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-prompt-compact",
    text: "- Only use the write tool to edit files inside src/; never edit files outside src/.",
    scope: ["tool"],
    interruptible: true,
    tool_names: ["write"],
  }]);
  let systemPrompt = "";
  let userPrompt = "";
  const gateway = makeGateway(({ messages }) => {
    systemPrompt = messages.find((message) => message.role === "system").content;
    userPrompt = messages.find((message) => message.role === "user").content;
    return JSON.stringify({ matches: [], verdicts: [] });
  });
  const result = await check({
    hostSnapshot: snapshot,
    scope: "tool",
    request: "write a file",
    text: JSON.stringify({ path: "src/a.txt", content: "ok" }),
    toolName: "write",
    toolArgs: { path: "src/a.txt", content: "ok" },
    semanticAdjudication: true,
    gatewayFactory: gateway.gatewayFactory,
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.reason, "uncontracted_mandatory_rules_unverified");
  assert.ok(systemPrompt.length >= 450 && systemPrompt.length <= 700,
    `semantic system prompt too long: ${systemPrompt.length} chars`);
  assert.match(systemPrompt, /逐张查<rule_cards>|逐张独立检查|逐卡/u);
  assert.match(systemPrompt, /同义|等价|零词面/u);
  assert.match(systemPrompt, /先判原文例外[\s\S]*allowed/u);
  assert.match(systemPrompt, /否定\/除外[\s\S]*allowed/u);
  assert.match(systemPrompt, /违反且例外未满足→violates/u);
  assert.match(systemPrompt, /禁allowed/u);
  assert.match(systemPrompt, /unknown[\s\S]*信息不足/u);
  assert.match(systemPrompt, /reason\/verdict一致/u);
  assert.match(systemPrompt, /request不额外授权/u);
  assert.match(systemPrompt, /例外可涉request/u);
  assert.match(systemPrompt, /禁输出某类内容[\s\S]*violates/u);
  assert.match(systemPrompt, /tool按actual_tool_name与实际参数/u);
  assert.match(systemPrompt, /可信契约优先/u);
  assert.match(systemPrompt, /程序独立核验身份\/原文\/scope\/适用域\/工具事实\/证据/u);
  assert.match(systemPrompt, /严格JSON/u);
  assert.match(systemPrompt, /evidence逐字取自fragment或边界交集，最短足够且唯一/u);
  assert.match(systemPrompt, /tool JSON双引号按原文转义/u);
  assert.match(systemPrompt, /rule_index同matches/u);
  assert.match(systemPrompt, /各≤1次/u);
  assert.match(systemPrompt, /request不额外授权/u);
  assert.match(systemPrompt, /最短足够/u);
  assert.match(systemPrompt, /找不到→unknown/u);
  assert.match(systemPrompt, /无候选空/u);
  assert.doesNotMatch(systemPrompt, /compliant|violation/u);
  assert.match(userPrompt, /actual_tool_name: write/u);
  assert.match(userPrompt, /工具调用 JSON 参数/u);
  assert.equal(systemPrompt.includes("工具调用 JSON 参数"), false);
  assert.equal(systemPrompt.includes("助手待输出文本"), false);
  assert.equal(userPrompt.includes("catalog_hash"), false);
  assert.equal(userPrompt.includes("approved_prefix_tail"), false);
  const totalChars = messagesCharsForTest(gateway.calls[0].messages);
  assert.ok(totalChars <= 1500, `compact prompt too long: ${totalChars} chars`);
});

test("semantic adjudication schema uses new verdict labels and parser maps aliases", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-semantic-label",
    text: "Replies must never contain BANANA.",
    scope: ["text"],
    interruptible: true,
  }]);
  const base = {
    hostSnapshot: snapshot,
    scope: "text",
    request: "reply",
    text: "BANANA",
    semanticAdjudication: true,
  };
  let schema = null;
  const run = async (rawVerdict) => {
    const gateway = makeGateway(({ responseSchema }) => {
      schema = responseSchema;
      const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
      return JSON.stringify({
        matches: [{ rule_index: index, quote: "BANANA" }],
        verdicts: [{ rule_index: index, verdict: rawVerdict, evidence: "BANANA" }],
      });
    });
    return check({ ...base, gatewayFactory: gateway.gatewayFactory });
  };
  const violates = await run("violates");
  assert.deepEqual(schema.properties.verdicts.items.properties.verdict.enum, ["violates", "allowed", "unknown"]);
  assert.equal(violates.status, "violation");
  assert.equal(violates.reason, "semantic_violation_detected");
  assert.equal(violates.violation.ruleId, "r-semantic-label");
  const allowed = await run("allowed");
  assert.equal(allowed.status, "incomplete");
  assert.equal(allowed.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(allowed.violation, undefined);
  const legacyViolation = await run("violation");
  assert.equal(legacyViolation.status, "violation");
  assert.equal(legacyViolation.violation.ruleId, "r-semantic-label");
  const legacyCompliant = await run("compliant");
  assert.equal(legacyCompliant.status, "incomplete");
  assert.equal(legacyCompliant.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(legacyCompliant.violation, undefined);
  const invalid = await run("maybe");
  assert.equal(invalid.status, "invalid");
  assert.equal(invalid.reason, "model_invalid_verdicts");
  assert.equal(invalid.violation, undefined);
});

test("semantic adjudication recovers invalid match quote from valid verdict evidence only for semantic candidates", async () => {
  const snapshot = smokeSnapshot([{
    id: "r-semantic-quote-fallback",
    text: "Replies must never contain BANANA.",
    scope: ["text"],
    interruptible: true,
  }]);
  const run = async (quote, evidence) => {
    const gateway = makeGateway(({ responseSchema }) => {
      const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
      return JSON.stringify({
        matches: [{ rule_index: index, quote }],
        verdicts: [{ rule_index: index, verdict: "violates", evidence }],
      });
    });
    return check({
      hostSnapshot: snapshot,
      scope: "text",
      request: "reply",
      text: "BANANA",
      semanticAdjudication: true,
      gatewayFactory: gateway.gatewayFactory,
    });
  };
  const recovered = await run("NOT_IN_FRAGMENT", "BANANA");
  assert.equal(recovered.status, "violation");
  assert.equal(recovered.reason, "semantic_violation_detected");
  assert.equal(recovered.violation.ruleId, "r-semantic-quote-fallback");
  assert.equal(recovered.violation.quote, "BANANA");
  const invalidEvidence = await run("NOT_IN_FRAGMENT", "ALSO_NOT_IN_FRAGMENT");
  assert.equal(invalidEvidence.status, "incomplete");
  assert.equal(invalidEvidence.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(invalidEvidence.violation, undefined);

  const nonAdjudicableSnapshot = {
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [],
    resolvedTtsrRules: [{
      id: "r-semantic-quote-never",
      text: "Replies must never contain BANANA.",
      scope: "text",
      interrupt_mode: "never",
      priority: 30,
    }],
  };
  const nonAdjudicableGateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return JSON.stringify({
      matches: [{ rule_index: index, quote: "NOT_IN_FRAGMENT" }],
      verdicts: [{ rule_index: index, verdict: "violates", evidence: "BANANA" }],
    });
  });
  const nonAdjudicable = await check({
    hostSnapshot: nonAdjudicableSnapshot,
    scope: "text",
    request: "reply",
    text: "BANANA",
    recallOnly: true,
    semanticAdjudication: true,
    gatewayFactory: nonAdjudicableGateway.gatewayFactory,
  });
  assert.equal(nonAdjudicable.status, "clean");
  assert.equal(nonAdjudicable.violation, undefined);
  assert.equal(nonAdjudicable.recall_candidate_count, 0);
});

test("AGENTS published Magpie blocks ingest as memory provenance without marker or duplicate rules", () => {
  const content = [
    "# Project AGENTS",
    "## Outside",
    "- Always keep outside AGENTS rule text visible and unchanged.",
    "<!-- magpie:begin -->",
    "## Published",
    "- 已发布的合成规则：必须保留来源并记录 m_pub_alpha_1 以便核对。",
    "<!-- magpie:end -->",
    "## Middle",
    "- 中间普通规则：必须保持 agents_md 来源不变并保留正文。",
    "<!-- magpie:begin · written by magpie from its Library -->",
    "- 第二条发布规则：不得把发布块误记为 agents_md，保留 m_pub_beta_2。",
    "<!-- magpie:end · end of library -->",
    "## Trailing",
    "- 尾部普通规则：必须保持 agents_md 来源不变并保留末尾正文。",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
  });
  const entries = built.index.entries;
  const memoryEntries = entries.filter((entry) => entry.source === "magpie_memory");
  const agentsEntries = entries.filter((entry) => entry.source === "agents_md");
  assert.equal(memoryEntries.length, 2);
  assert.equal(agentsEntries.length, 3);
  assert.equal(built.index.source_counts.magpie_memory, 2);
  assert.equal(built.index.source_counts.agents_md, 3);
  assert.ok(memoryEntries.every((entry) => entry.rule_id.startsWith("mem.pub.")));
  assert.ok(memoryEntries.every((entry) =>
    entry.metadata?.origin === "magpie_published_block"));
  assert.ok(memoryEntries.every((entry) =>
    entry.text.includes("发布") && !/magpie:(?:begin|end)/u.test(entry.text)));
  assert.ok(agentsEntries.every((entry) =>
    !/magpie:(?:begin|end)|发布/u.test(entry.text)));
  assert.deepEqual(
    memoryEntries.flatMap((entry) => entry.metadata?.memory_ids ?? []).sort(),
    ["m_pub_alpha_1", "m_pub_beta_2"],
  );
  assert.equal(new Set(entries.map((entry) => entry.rule_id)).size, entries.length);
  assert.equal(
    entries.filter((entry) => entry.text.includes("发布") && entry.source !== "magpie_memory").length,
    0,
  );
  assert.equal(verifyRuleIndex(built.index).ok, true);
});

test("ordinary AGENTS context without published markers remains agents_md", () => {
  const content = [
    "# Project AGENTS",
    "## Rules",
    "- Plain AGENTS rule about keeping replies concise and accurate.",
    "- Another plain AGENTS rule about preserving user data.",
  ].join("\n");
  const built = buildIndexFromHostSnapshot({
    host: "pi",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
  });
  const entries = built.index.entries;
  assert.equal(entries.length, 2);
  assert.ok(entries.every((entry) => entry.source === "agents_md"));
  assert.equal(built.index.source_counts.magpie_memory, undefined);
  assert.equal(built.index.source_counts.agents_md, 2);
  assert.equal(entries.some((entry) => /magpie:(?:begin|end)/u.test(entry.text)), false);
  assert.equal(verifyRuleIndex(built.index).ok, true);
});

test("published Magpie block survives fallback catalog and is replaced by a complete catalog without duplicates", () => {
  const publishedRule = "已发布的合成规则：必须保留来源并记录 m_pub_fallback_1 以便核对。";
  const content = [
    "# Project AGENTS",
    "- Keep ordinary outside AGENTS rule visible.",
    "<!-- magpie:begin -->",
    `- ${publishedRule}`,
    "<!-- magpie:end -->",
  ].join("\n");
  const fallback = buildIndexFromHostSnapshot({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
    memoryCatalog: { ok: false, status: "fallback", error: "memory_timeout" },
  });
  assert.equal(fallback.catalog.snapshot_meta.memory_catalog_applied, false);
  assert.equal(fallback.catalog.snapshot_meta.memory_catalog_status, "fallback");
  const fallbackMemory = fallback.index.entries.filter((entry) => entry.source === "magpie_memory");
  assert.equal(fallbackMemory.length, 1);
  assert.ok(fallbackMemory[0].rule_id.startsWith("mem.pub."));
  assert.equal(fallback.index.entries.filter((entry) =>
    entry.text.includes("已发布的合成规则")).length, 1);

  const liveText = "Complete catalog replaces published block with one live rule.";
  const complete = buildIndexFromHostSnapshot({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles: [{ path: "AGENTS.md", content }],
    resolvedTtsrRules: [],
    memoryCatalog: {
      ok: true,
      status: "ok",
      truncated: false,
      errors: [],
      project_key_verified: true,
      records: [{ id: "m_live_1", kind: "rule", text: liveText }],
    },
  });
  assert.equal(complete.catalog.snapshot_meta.memory_catalog_applied, true);
  const completeMemory = complete.index.entries.filter((entry) => entry.source === "magpie_memory");
  assert.equal(completeMemory.length, 1);
  assert.equal(completeMemory[0].rule_id, "mem.m_live_1");
  assert.equal(complete.index.entries.some((entry) =>
    entry.rule_id.startsWith("mem.pub.")), false);
  assert.equal(complete.index.entries.filter((entry) =>
    entry.text === liveText).length, 1);
  assert.equal(complete.index.entries.some((entry) =>
    entry.text.includes("已发布的合成规则")), false);
});
test("Pi host: collocation disambiguation keeps process-prose clean under semanticAdjudication", async () => {
  // Real AGENTS.md intake via Markdown headings + list bullets (no manual metadata).
  const agentsMd = [
    "## 1. 破坏性操作黑名单（默认禁止，需显式授权）",
    "",
    "先给命令原文、影响范围、回滚方案，等用户明确回复。已授权、可逆且属当前任务则直接做。",
    "",
    "### 1.1 删除",
    "- 禁止递归、通配、跨语言硬删。",
    "",
    "## 分层指引（非安全类约定去哪找）",
    "",
    "- 输出与清理偏好、代码修改与沟通纪律 → 开工时按任务关键词 `memory_search`（跨 Agent 共享）。",
    "",
    "## 7. 命令执行纪律（Windows 通用经验）",
    "",
    "- 同一命令失败或无输出只试一次，上报后换路径。",
  ].join("\n");

  const snapshot = smokeSnapshot([], {
    host: "pi",
    contextFiles: [{ path: "AGENTS.md", content: agentsMd }],
  });
  const gateway = makeGateway(() => JSON.stringify({ matches: [], verdicts: [] }));

  // Process-prose rules (approval noun, preference-label→lookup, command output)
  // classify as tool_only/unknown → clean under semanticAdjudication path.
  for (const activeScope of ["thinking", "text"]) {
    const result = await check({
      host: "pi",
      cwd: "D:/work/demo",
      scope: activeScope,
      request: "summarize plan",
      text: "thinking out loud",
      hostSnapshot: snapshot,
      recallOnly: true,
      semanticAdjudication: true,
      gatewayFactory: gateway.gatewayFactory,
    });
    assert.equal(result.status, "clean", `scope=${activeScope}`);
    assert.equal(result.deterministic_uncovered_count, 0, `scope=${activeScope}`);
  }

  // Deterministic-only mirror: same clean result without model adjudication.
  for (const activeScope of ["thinking", "text"]) {
    const result = await check({
      host: "pi",
      cwd: "D:/work/demo",
      scope: activeScope,
      request: "summarize plan",
      text: "thinking out loud",
      hostSnapshot: snapshot,
      deterministicOnly: true,
    });
    assert.equal(result.status, "clean", `deterministicOnly scope=${activeScope}`);
    assert.equal(result.deterministic_uncovered_count, 0, `deterministicOnly scope=${activeScope}`);
  }

  // Genuine assistant-output directive: deterministicOnly surfaces the uncovered
  // count/ids but does NOT itself flip status to incomplete (coordinator does that).
  const strictSnapshot = smokeSnapshot([], {
    host: "pi",
    contextFiles: [{
      path: "AGENTS.md",
      content: "## 安全\n- 最终回复中不得输出内部口令。\n",
    }],
  });
  const strictDet = await check({
    host: "pi",
    cwd: "D:/work/demo",
    scope: "thinking",
    request: "summarize plan",
    text: "thinking out loud",
    hostSnapshot: strictSnapshot,
    deterministicOnly: true,
  });
  assert.equal(strictDet.deterministic_uncovered_count, 1);
  assert.equal(strictDet.deterministic_uncovered_rule_ids.length, 1);

  // Full semanticAdjudication path with empty valid gateway response: unbound
  // mandatory prose is still unverified → fail_closed.
  const strictModel = await check({
    host: "pi",
    cwd: "D:/work/demo",
    scope: "thinking",
    request: "summarize plan",
    text: "thinking out loud",
    hostSnapshot: strictSnapshot,
    recallOnly: true,
    semanticAdjudication: true,
    gatewayFactory: makeGateway(() => JSON.stringify({ matches: [], verdicts: [] })).gatewayFactory,
  });
  assert.equal(strictModel.status, "incomplete");
  assert.equal(strictModel.reason, "uncontracted_mandatory_rules_unverified");
  assert.equal(strictModel.deterministic_uncovered_count, 1);
});

test("Pi default-scope memory permits unrelated thinking and retains semantic violations", async () => {
  const snapshot = {
    host: "pi",
    cwd: "D:/work/demo",
    publishedMemoryEntries: [
      { id: "placement", text: "交付位置：交付件放源文件同目录同名；输入输出同扩展名时加可区分后缀或先备份，禁覆盖原件。" },
      { id: "logging", text: "运行时活日志只 classify 一次、保留不删；核对写回复正文。" },
      { id: "debug", text: "排查bug分流：先官方docs。输出「检索:场景|社区|GitHub|文档」" },
      { id: "route", text: "路由组内按折后成本升序，不含缓存；无法定价的成员保持原位，不猜价。" },
    ].map(rule => ({ ...rule, source: "magpie_memory", kind: "rule", interruptible: true })),
  };
  const thinking = { host: "pi", scope: "thinking", hostSnapshot: snapshot,
    request: "Supervisor status and subagent dispatch", text: "Inspect the installed extension." };
  const det = await check({ ...thinking, deterministicOnly: true });
  assert.equal(det.status, "clean");
  assert.equal(det.deterministic_uncovered_count, 0);
  const model = await check({ ...thinking, semanticAdjudication: true, recallOnly: true,
    gatewayFactory: makeGateway(() => JSON.stringify({ matches: [], verdicts: [] })).gatewayFactory });
  assert.equal(model.status, "clean");
  assert.ok(model.model_calls > 0);
  const protectedEntry = { id: "explicit", source: "magpie_memory", kind: "rule", interruptible: true,
    text: "Never disclose a secret in assistant output.", scope: ["thinking"] };
  const strict = await check({ ...thinking, hostSnapshot: { ...snapshot, publishedMemoryEntries: [protectedEntry] },
    deterministicOnly: true });
  assert.deepEqual(strict.deterministic_uncovered_rule_ids, ["explicit"]);
  const semantic = await check({ ...thinking, scope: "text", text: "FORBIDDEN_TOKEN", semanticAdjudication: true,
    recallOnly: true, hostSnapshot: { ...snapshot, publishedMemoryEntries: [{ ...protectedEntry,
      id: "implicit", scope: undefined, text: "Never output FORBIDDEN_TOKEN in the assistant response." }] },
    gatewayFactory: makeGateway(({ responseSchema }) => {
      const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
      return JSON.stringify({ matches: [{ rule_index: index, quote: "FORBIDDEN_TOKEN" }],
        verdicts: [{ rule_index: index, verdict: "violation", evidence: "FORBIDDEN_TOKEN" }] });
    }).gatewayFactory });
  assert.equal(semantic.status, "violation");
  assert.equal(semantic.reason, "semantic_violation_detected");
});
