import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OnDemandRuleController,
  buildOnDemandRuleIndex,
  buildVerifiedReminder,
  planOnDemandRules,
  stripMagpiePublishedBlocks,
  transformOmpSystemPrompt,
  transformPiSystemPromptOptions,
} from "../src/on-demand-rules.mjs";

const USER_PATH = "C:/fixtures/user/AGENTS.md";
const PROJECT_PATH = "C:/fixtures/project/AGENTS.md";
const OTHER_PATH = "C:/fixtures/other/AGENTS.md";
const STICKY_PATH = "C:/fixtures/user/RULES.md";
const TTSR_PATH = "C:/fixtures/user/rules/ttsr-tool.md";
const OTHER_RULE_TEXT = "必须使用结构化工具进行文件检索，保留合成标记 SYN_SHARED_BODY_42 以便核对。";
const USER_RULE_TEXT = "必须在执行不可逆操作前先向用户确认，并保留合成标记 SYN_RULE_ALPHA_7f3a 的授权记录。";
const USER_RULE_CONTINUATION = "第二行说明：续行只属于该条规则，不应残留。";
const PUBLISHED_RULE_TEXT = "已发布的合成规则：必须先读取来源并记录测试编号 m_syn_rule_1，禁止跳过核对。";
const PUBLISHED_KEEP_TEXT = "已发布但未配置的合成规则：不得删除这段一般规则，因为没有迁移配置。";
const PROJECT_RULE_TEXT = "必须保留项目级优先级，并在修改前读取项目约束，合成标记 SYN_PROJECT_BETA_9c1e。";
const UNCONFIGURED_RULE_TEXT = "禁止做某个不在迁移清单里的动作，合成标记 SYN_KEEP_GAMMA_2d0b。";
const STICKY_RULE_TEXT = "必须始终保留 sticky 规则，合成标记 SYN_STICKY_DELTA_1a2b。";
const TTSR_RULE_TEXT = "禁止使用 shell 做文件发现，必须使用结构化工具，合成标记 SYN_TTSR_EPSILON_3c4d。";
const MEMORY_TEXT = "官方合成记忆：必须记录合成标记 SYN_MEMORY_ZETA_5e6f。";

const USER_AGENTS = [
  "# User AGENTS",
  "## General",
  "背景说明：这一段是一般上下文，不属于规则条款，必须原样保留。",
  "## Safety",
  `- ${USER_RULE_TEXT}`,
  `  ${USER_RULE_CONTINUATION}`,
  `- ${UNCONFIGURED_RULE_TEXT}`,
  "<!-- magpie:begin -->",
  "## Published Memory",
  `- ${PUBLISHED_RULE_TEXT}`,
  `- ${PUBLISHED_KEEP_TEXT}`,
  "<!-- magpie:end -->",
  "## Trailing",
  "- 尾部一般上下文保持不变。",
].join("\n");

const USER_AGENTS_WITH_SHARED = [
  "# User AGENTS",
  `- ${USER_RULE_TEXT}`,
  `- ${OTHER_RULE_TEXT}`,
].join("\n");

const PROJECT_AGENTS = [
  "# Project AGENTS",
  `- ${PROJECT_RULE_TEXT}`,
  "- 项目级一般上下文保持不变。",
].join("\n");

const OTHER_AGENTS = [
  "# Other AGENTS",
  `- ${USER_RULE_TEXT}`,
  `- ${OTHER_RULE_TEXT}`,
  "其他文件中的相同文本不得被全局替换。",
].join("\n");

test("inline marker mentions do not open or close a published Magpie block", () => {
  const inlineNote = "说明：文中提及 `<!-- magpie:begin · ... -->` 至 `<!-- magpie:end -->` 的写法只是示例。";
  const outsideRule = "- 必须在修改后运行 node --check，合成标记 SYN_INLINE_MARKER_9a1b。";
  const publishedRule = "- 必须记录已发布记忆，合成标记 m_syn_inline_1。";
  const tailRule = "- 尾部规则：不得删除这段真正的尾部规则，合成标记 SYN_INLINE_TAIL_2c3d。";
  const content = [
    "# Inline marker",
    inlineNote,
    "## Rules",
    outsideRule,
    "<!-- magpie:begin · written by magpie from its Library -->",
    "## Memory",
    publishedRule,
    "<!-- magpie:end -->",
    tailRule,
  ].join("\n");

  const stripped = stripMagpiePublishedBlocks(content);
  assert.equal(stripped.split("\n").length, content.split("\n").length, "line count stays stable");
  assert.equal(stripped.includes(inlineNote), true, "inline explanation survives");
  assert.equal(stripped.includes(outsideRule), true, "rule after inline explanation is not swallowed");
  assert.equal(stripped.includes(publishedRule), false, "real published block is blanked");
  assert.equal(stripped.includes(tailRule), true, "rule after real end marker survives");

  const index = buildOnDemandRuleIndex({
    host: "omp",
    sources: [{ kind: "agents_md", path: USER_PATH, layer: "user", content }],
  });
  const outside = index.entries.find((entry) => entry.text.includes("SYN_INLINE_MARKER_9a1b"));
  const published = index.entries.find((entry) => entry.text.includes("m_syn_inline_1"));
  assert.equal(outside?.origin, "agents_file");
  assert.equal(published?.origin, "magpie_published_block");
});

const STICKY_CONTENT = [
  "# Sticky RULES",
  `- ${STICKY_RULE_TEXT}`,
].join("\n");

function makeSources() {
  return [
    { kind: "agents_md", path: USER_PATH, content: USER_AGENTS, layer: "user", priority: 800, scope: ["request", "context"] },
    { kind: "agents_md", path: PROJECT_PATH, content: PROJECT_AGENTS, layer: "project", priority: 800, scope: ["request", "context"] },
    { kind: "agents_md", path: OTHER_PATH, content: OTHER_AGENTS, layer: "project", priority: 800, scope: ["request", "context"] },
    { kind: "sticky_rules", path: STICKY_PATH, content: STICKY_CONTENT, layer: "user", priority: 800, scope: ["request", "context"] },
    { kind: "ttsr", path: TTSR_PATH, content: TTSR_RULE_TEXT, layer: "user", priority: 700, scope: ["tool_call"] },
  ];
}

function makeMemoryRecords() {
  return [
    { id: "m_syn_rule_1", kind: "rule", text: MEMORY_TEXT, scope: ["global"], priority: 600 },
  ];
}

function entryByText(entries, text, sourcePath = null) {
  const found = entries.find((entry) =>
    entry.text === text && (sourcePath === null || entry.source_path === sourcePath));
  assert.ok(found, `missing entry for ${text}`);
  return found;
}

function proofFor(entry, extra = {}) {
  return {
    sourcePath: entry.source_path,
    dedupId: entry.dedup_id,
    version: entry.version,
    scope: entry.scope,
    status: "healthy",
    chain: "semantic_tsr",
    executionId: "exec-synth-1",
    ...extra,
  };
}

function fixturePlan(entries) {
  const userRule = entryByText(entries, USER_RULE_TEXT, USER_PATH);
  const publishedRule = entryByText(entries, PUBLISHED_RULE_TEXT);
  const projectRule = entryByText(entries, PROJECT_RULE_TEXT);
  const ttsrRule = entryByText(entries, TTSR_RULE_TEXT);
  const stickyRule = entryByText(entries, STICKY_RULE_TEXT);
  const unconfiguredRule = entryByText(entries, UNCONFIGURED_RULE_TEXT);
  const publishedKeep = entryByText(entries, PUBLISHED_KEEP_TEXT);
  const otherShared = entryByText(entries, USER_RULE_TEXT, OTHER_PATH);
  const migrationConfig = [
    { sourcePath: USER_PATH, dedupId: userRule.dedup_id, scope: userRule.scope },
    { sourcePath: USER_PATH, dedupId: publishedRule.dedup_id, scope: publishedRule.scope },
    { sourcePath: PROJECT_PATH, dedupId: projectRule.dedup_id, scope: projectRule.scope },
    { sourcePath: TTSR_PATH, dedupId: ttsrRule.dedup_id, scope: ttsrRule.scope },
    { sourcePath: STICKY_PATH, dedupId: stickyRule.dedup_id, scope: stickyRule.scope },
    { sourcePath: USER_PATH, dedupId: unconfiguredRule.dedup_id, version: "sha256:wrong-version", scope: unconfiguredRule.scope },
  ];
  const semanticProofs = [
    proofFor(userRule),
    proofFor(publishedRule),
    proofFor(projectRule),
    proofFor(ttsrRule),
    proofFor(stickyRule),
    proofFor(unconfiguredRule),
  ];
  return {
    userRule, publishedRule, projectRule, ttsrRule, stickyRule,
    unconfiguredRule, publishedKeep, otherShared,
    migrationConfig, semanticProofs,
  };
}

test("index reads explicit three sources with stable identity, layer, priority and non-migratable TTSR", () => {
  const index = buildOnDemandRuleIndex({
    host: "omp",
    sources: makeSources(),
    memoryRecords: makeMemoryRecords(),
  });
  assert.equal(index.schema_version, "1.0");
  assert.equal(index.host, "omp");
  const userRule = entryByText(index.entries, USER_RULE_TEXT, USER_PATH);
  assert.equal(userRule.source_kind, "agents_md");
  assert.equal(userRule.source_path, USER_PATH);
  assert.equal(userRule.layer, "user");
  assert.equal(userRule.priority, 800);
  assert.equal(userRule.in_context_file, true);
  assert.equal(userRule.deterministic, false);
  assert.equal(userRule.dedup_id, `odr_${userRule.dedup_id.slice(4)}`);
  assert.match(userRule.version, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(userRule.line, 5);
  assert.equal(userRule.end_line, 6);

  const published = entryByText(index.entries, PUBLISHED_RULE_TEXT);
  assert.equal(published.source_kind, "magpie_memory");
  assert.equal(published.origin, "magpie_published_block");
  assert.equal(published.priority, 600);
  assert.deepEqual(published.memory_ids, ["m_syn_rule_1"]);

  const memory = index.entries.find((entry) => entry.id === "mem.m_syn_rule_1");
  assert.ok(memory, "official memory record must be indexed");
  assert.equal(memory.origin, "magpie_official_memory");
  assert.equal(memory.in_context_file, false);

  const ttsr = entryByText(index.entries, TTSR_RULE_TEXT);
  assert.equal(ttsr.source_kind, "ttsr");
  assert.equal(ttsr.deterministic, true);
  assert.equal(ttsr.migratable, false);
  assert.equal(ttsr.priority, 700);

  const sticky = entryByText(index.entries, STICKY_RULE_TEXT);
  assert.equal(sticky.sticky, true);
  assert.equal(sticky.migratable, false);

  const otherShared = entryByText(index.entries, USER_RULE_TEXT, OTHER_PATH);
  assert.notEqual(userRule.dedup_id, otherShared.dedup_id);
  assert.notEqual(userRule.source_path, otherShared.source_path);
  assert.equal(userRule.text, otherShared.text);
});

test("pre-send plan migrates only configured, scoped, healthy AGENTS/Magpie clauses", () => {
  const index = buildOnDemandRuleIndex({ host: "omp", sources: makeSources(), memoryRecords: makeMemoryRecords() });
  const fx = fixturePlan(index.entries);
  const plan = planOnDemandRules({
    host: "omp",
    sources: makeSources(),
    memoryRecords: makeMemoryRecords(),
    migrationConfig: fx.migrationConfig,
    semanticProofs: fx.semanticProofs,
    requestId: "req-plan-1",
    now: () => 123456,
  });
  const decision = (entry) => plan.decisions.find((item) => item.dedup_id === entry.dedup_id);
  assert.equal(decision(fx.userRule).decision, "migrated");
  assert.equal(decision(fx.publishedRule).decision, "migrated");
  assert.equal(decision(fx.projectRule).decision, "migrated");
  assert.equal(decision(fx.ttsrRule).decision, "preserved");
  assert.equal(decision(fx.ttsrRule).reason, "deterministic_ttsr");
  assert.equal(decision(fx.stickyRule).decision, "preserved");
  assert.equal(decision(fx.stickyRule).reason, "sticky_rule");
  assert.equal(decision(fx.unconfiguredRule).decision, "preserved");
  assert.equal(decision(fx.publishedKeep).decision, "preserved");
  assert.equal(decision(fx.otherShared).decision, "preserved");
  const memoryDecision = plan.decisions.find((item) => item.rule_id === "mem.m_syn_rule_1");
  assert.equal(memoryDecision.decision, "preserved");
  assert.equal(memoryDecision.reason, "not_in_context_file");
  assert.deepEqual([...plan.migrated].sort(), [fx.userRule.dedup_id, fx.publishedRule.dedup_id, fx.projectRule.dedup_id].sort());
  assert.equal(plan.events.some((event) => event.event === "on_demand_rule_decision"), true);
  const serialized = JSON.stringify(plan.events);
  assert.equal(serialized.includes("SYN_RULE_ALPHA_7f3a"), false, "logs must not include rule bodies");
});

test("OMP generic transform removes only exact clauses inside matching <repo-rules><file> blocks", () => {
  const index = buildOnDemandRuleIndex({ host: "omp", sources: makeSources(), memoryRecords: makeMemoryRecords() });
  const fx = fixturePlan(index.entries);
  const plan = planOnDemandRules({
    host: "omp",
    sources: makeSources(),
    migrationConfig: fx.migrationConfig,
    semanticProofs: fx.semanticProofs,
    requestId: "req-omp-1",
  });
  const systemPrompt = [
    "static prompt",
    TTSR_RULE_TEXT,
    "<project-context>",
    "<repo-rules>",
    "MUST follow these context files for all tasks:",
    `<file path="${USER_PATH}">`,
    USER_AGENTS,
    "</file>",
    `<file path="${OTHER_PATH}">`,
    OTHER_AGENTS,
    "</file>",
    `<file path="${PROJECT_PATH}">`,
    PROJECT_AGENTS,
    "</file>",
    "</repo-rules>",
    `<dir-context>${USER_RULE_TEXT}</dir-context>`,
    "</project-context>",
    `user message: ${USER_RULE_TEXT}`,
  ].join("\n");

  const result = transformOmpSystemPrompt({ systemPrompt, plan, sources: makeSources(), requestId: "req-omp-1" });
  assert.equal(result.changed, true);
  const out = result.systemPrompt;
  assert.equal(out.includes(USER_RULE_TEXT), true, "outside blocks/user message keep the text");
  assert.equal(out.includes(USER_RULE_CONTINUATION), false, "continuation of migrated clause removed");
  assert.equal(out.includes(PUBLISHED_RULE_TEXT), false, "published clause migrated from Magpie block");
  assert.equal(out.includes(PUBLISHED_KEEP_TEXT), true, "unconfigured published clause stays");
  assert.equal(out.includes(PROJECT_RULE_TEXT), false);
  assert.equal(out.includes(UNCONFIGURED_RULE_TEXT), true);
  assert.equal(out.includes(OTHER_RULE_TEXT), true, "identical text in another file stays");
  assert.equal(out.includes("背景说明：这一段是一般上下文"), true);
  assert.equal(out.includes("## Safety"), true);
  assert.equal(out.includes("<!-- magpie:begin -->"), true);
  assert.equal(out.includes("<!-- magpie:end -->"), true);
  assert.equal(out.includes(TTSR_RULE_TEXT), true, "deterministic TTSR text never removed");
  const userBlock = out.slice(out.indexOf(`<file path="${USER_PATH}">`), out.indexOf("</file>", out.indexOf(`<file path="${USER_PATH}">`)));
  const otherBlock = out.slice(out.indexOf(`<file path="${OTHER_PATH}">`), out.indexOf("</file>", out.indexOf(`<file path="${OTHER_PATH}">`)));
  assert.equal(userBlock.includes(USER_RULE_TEXT), false);
  assert.equal(otherBlock.includes(USER_RULE_TEXT), true);
  assert.equal(out.slice(out.indexOf("<dir-context>")).includes(USER_RULE_TEXT), true);
});

test("OMP transform fails open when explicit source content does not match the file block", () => {
  const index = buildOnDemandRuleIndex({ host: "omp", sources: makeSources(), memoryRecords: makeMemoryRecords() });
  const fx = fixturePlan(index.entries);
  const plan = planOnDemandRules({
    host: "omp",
    sources: makeSources(),
    migrationConfig: fx.migrationConfig,
    semanticProofs: fx.semanticProofs,
    requestId: "req-omp-mismatch",
  });
  const drifted = `${USER_AGENTS}\n<!-- drift -->`;
  const systemPrompt = `<repo-rules>\n<file path="${USER_PATH}">\n${drifted}\n</file>\n</repo-rules>`;
  const result = transformOmpSystemPrompt({ systemPrompt, plan, sources: makeSources(), requestId: "req-omp-mismatch" });
  assert.equal(result.changed, false);
  assert.equal(result.systemPrompt, systemPrompt);
  assert.equal(result.events.some((event) => event.reason === "source_content_mismatch"), true);
});

test("Pi structured contextFiles transform preserves order, metadata and unrelated identical text", () => {
  const index = buildOnDemandRuleIndex({ host: "pi", sources: makeSources(), memoryRecords: makeMemoryRecords() });
  const fx = fixturePlan(index.entries);
  const plan = planOnDemandRules({
    host: "pi",
    sources: makeSources(),
    migrationConfig: fx.migrationConfig,
    semanticProofs: fx.semanticProofs,
    requestId: "req-pi-1",
  });
  const options = {
    selectedTools: ["read"],
    contextFiles: [
      { path: USER_PATH, content: USER_AGENTS, scope: "user", keep: "user-meta" },
      { path: OTHER_PATH, content: OTHER_AGENTS, scope: "project", keep: "other-meta" },
      { path: PROJECT_PATH, content: PROJECT_AGENTS, scope: "project", keep: "project-meta" },
    ],
  };
  const result = transformPiSystemPromptOptions({ systemPromptOptions: options, plan, sources: makeSources(), requestId: "req-pi-1" });
  assert.equal(result.changed, true);
  assert.notEqual(result.systemPromptOptions, options, "must not mutate caller options");
  assert.deepEqual(result.systemPromptOptions.selectedTools, ["read"]);
  assert.deepEqual(result.systemPromptOptions.contextFiles.map((file) => file.path), [USER_PATH, OTHER_PATH, PROJECT_PATH]);
  assert.equal(result.systemPromptOptions.contextFiles[0].keep, "user-meta");
  assert.equal(result.systemPromptOptions.contextFiles[0].content.includes(USER_RULE_TEXT), false);
  assert.equal(result.systemPromptOptions.contextFiles[0].content.includes(PUBLISHED_RULE_TEXT), false);
  assert.equal(result.systemPromptOptions.contextFiles[0].content.includes(PUBLISHED_KEEP_TEXT), true);
  assert.equal(result.systemPromptOptions.contextFiles[1].content.includes(USER_RULE_TEXT), true);
  assert.equal(result.systemPromptOptions.contextFiles[1].keep, "other-meta");
  assert.equal(result.systemPromptOptions.contextFiles[2].content.includes(PROJECT_RULE_TEXT), false);
  assert.equal(options.contextFiles[0].content, USER_AGENTS, "input context file stays unchanged");
});

test("Pi forced system prompt is fail-open because contextFiles are not used to build it", () => {
  const index = buildOnDemandRuleIndex({ host: "pi", sources: makeSources(), memoryRecords: makeMemoryRecords() });
  const fx = fixturePlan(index.entries);
  const plan = planOnDemandRules({
    host: "pi",
    sources: makeSources(),
    migrationConfig: fx.migrationConfig,
    semanticProofs: fx.semanticProofs,
    requestId: "req-pi-forced",
  });
  const options = {
    forceSystemPrompt: "forced prompt",
    contextFiles: [{ path: USER_PATH, content: USER_AGENTS, scope: "user" }],
  };
  const result = transformPiSystemPromptOptions({ systemPromptOptions: options, plan, sources: [], requestId: "req-pi-forced" });
  assert.equal(result.changed, false);
  assert.equal(result.systemPromptOptions, options);
  assert.equal(result.events.some((event) => event.reason === "force_system_prompt_present"), true);
});

test("scope unknown is preserved unless an explicit per-item scope is configured", () => {
  const source = {
    kind: "agents_md", path: "C:/fixtures/scope/AGENTS.md", layer: "project", priority: 800,
    content: ["# Scope", `- ${PROJECT_RULE_TEXT}`].join("\n"),
  };
  const base = buildOnDemandRuleIndex({ host: "omp", sources: [source] });
  const rule = entryByText(base.entries, PROJECT_RULE_TEXT);
  const config = [{ sourcePath: source.path, dedupId: rule.dedup_id, enabled: true }];
  const noScope = planOnDemandRules({
    host: "omp", sources: [source], migrationConfig: config,
    semanticProofs: [proofFor(rule, { scope: ["request", "context"] })],
  });
  const d1 = noScope.decisions.find((item) => item.dedup_id === rule.dedup_id);
  assert.equal(d1.decision, "preserved");
  assert.equal(d1.reason, "scope_unknown");

  const explicitScope = planOnDemandRules({
    host: "omp", sources: [source],
    migrationConfig: [{ ...config[0], scope: ["request", "context"] }],
    semanticProofs: [proofFor(rule, { scope: ["request", "context"] })],
  });
  const d2 = explicitScope.decisions.find((item) => item.dedup_id === rule.dedup_id);
  assert.equal(d2.decision, "migrated");
});

test("proofs with a matching dedup id still require the exact source path, version and scope", () => {
  const sources = makeSources();
  const index = buildOnDemandRuleIndex({ host: "omp", sources, memoryRecords: makeMemoryRecords() });
  const fx = fixturePlan(index.entries);
  const migrationConfig = [
    { sourcePath: USER_PATH, dedupId: fx.userRule.dedup_id, scope: fx.userRule.scope },
    { sourcePath: OTHER_PATH, dedupId: fx.otherShared.dedup_id, scope: fx.otherShared.scope },
  ];
  const wrongPath = [
    { ...proofFor(fx.otherShared), sourcePath: USER_PATH },
    { ...proofFor(fx.userRule), sourcePath: OTHER_PATH },
  ];
  const plan = planOnDemandRules({
    host: "omp", sources, migrationConfig, semanticProofs: wrongPath, requestId: "req-path-binding",
  });
  for (const id of [fx.userRule.dedup_id, fx.otherShared.dedup_id]) {
    const decision = plan.decisions.find((item) => item.dedup_id === id);
    assert.equal(decision.decision, "preserved");
    assert.equal(decision.reason, "healthy_proof_mismatch");
  }

  const missingPath = proofFor(fx.userRule);
  delete missingPath.sourcePath;
  const missingScope = proofFor(fx.userRule);
  delete missingScope.scope;
  const strict = planOnDemandRules({
    host: "omp", sources,
    migrationConfig: [{ sourcePath: USER_PATH, dedupId: fx.userRule.dedup_id, scope: fx.userRule.scope }],
    semanticProofs: [missingPath, missingScope],
  });
  assert.equal(strict.decisions.find((item) => item.dedup_id === fx.userRule.dedup_id).decision, "preserved");

  const controller = new OnDemandRuleController({
    host: "omp",
    migrationConfig: [{ sourcePath: USER_PATH, dedupId: fx.userRule.dedup_id, scope: fx.userRule.scope }],
    now: () => 1000,
  });
  controller.plan({ sources, memoryRecords: makeMemoryRecords(), requestId: "req-path-controller" });
  const rejected = controller.noteSemanticHealthy({
    ...proofFor(fx.userRule),
    sourcePath: OTHER_PATH,
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, "source_path_mismatch");
});

test("a proof missing dedup cannot authorize same-path same-text entries", () => {
  const sharedText = "必须在发布前核对同路径同文的不同来源身份，并保留合成标记 SYN_SHARED_PATH_IDENTITY_7a9c。";
  const source = {
    kind: "agents_md",
    path: "C:/fixtures/shared-path/AGENTS.md",
    layer: "project",
    priority: 800,
    scope: ["request", "context"],
    content: [
      "# Shared path",
      `- ${sharedText}`,
      "<!-- magpie:begin -->",
      "## Published Memory",
      `- ${sharedText}`,
      "<!-- magpie:end -->",
    ].join("\n"),
  };
  const index = buildOnDemandRuleIndex({ host: "omp", sources: [source] });
  const targets = index.entries.filter((entry) => entry.text === sharedText);
  assert.equal(targets.length, 2);
  assert.notEqual(targets[0].dedup_id, targets[1].dedup_id);
  const migrationConfig = targets.map((entry) => ({
    sourcePath: source.path,
    dedupId: entry.dedup_id,
    scope: entry.scope,
  }));
  const proof = {
    sourcePath: source.path,
    version: targets[0].version,
    scope: targets[0].scope,
    status: "healthy",
    chain: "semantic_tsr",
    executionId: "exec-missing-dedup",
  };
  const plan = planOnDemandRules({
    host: "omp",
    sources: [source],
    migrationConfig,
    semanticProofs: [proof],
    requestId: "req-missing-dedup",
  });
  for (const target of targets) {
    const decision = plan.decisions.find((item) => item.dedup_id === target.dedup_id);
    assert.equal(decision.decision, "preserved");
    assert.equal(decision.reason, "healthy_proof_mismatch");
  }
});

test("pre-send unhealthy proof keeps original; mid-request degradation preserves already-sent request and blocks later migration until same-version healthy proof", () => {
  const index = buildOnDemandRuleIndex({ host: "omp", sources: makeSources(), memoryRecords: makeMemoryRecords() });
  const fx = fixturePlan(index.entries);
  const systemPrompt = [
    "<repo-rules>",
    `<file path="${USER_PATH}">`,
    USER_AGENTS,
    "</file>",
    `<file path="${PROJECT_PATH}">`,
    PROJECT_AGENTS,
    "</file>",
    "</repo-rules>",
  ].join("\n");

  const unhealthy = planOnDemandRules({
    host: "omp",
    sources: makeSources(),
    migrationConfig: fx.migrationConfig,
    semanticProofs: [],
    requestId: "req-unhealthy",
  });
  const unhealthyDecision = unhealthy.decisions.find((item) => item.dedup_id === fx.userRule.dedup_id);
  assert.equal(unhealthyDecision.decision, "preserved");
  assert.equal(unhealthyDecision.reason, "healthy_proof_missing");

  const controller = new OnDemandRuleController({
    host: "omp",
    migrationConfig: fx.migrationConfig,
    semanticProofs: fx.semanticProofs,
    now: () => 1000,
  });
  const first = controller.transformOmpSystemPrompt({ systemPrompt, sources: makeSources(), requestId: "req-1" });
  assert.equal(first.changed, true);
  const sentPrompt = first.systemPrompt;
  const userBlock = (text) => text.slice(text.indexOf(`<file path="${USER_PATH}">`), text.indexOf("</file>", text.indexOf(`<file path="${USER_PATH}">`)));
  assert.equal(userBlock(sentPrompt).includes(USER_RULE_TEXT), false);

  const failure = controller.noteMidRequestFailure({
    requestId: "req-1",
    dedupId: fx.userRule.dedup_id,
    reason: "semantic_timeout",
  });
  assert.equal(failure.request_changed, false);
  assert.equal(failure.already_sent, true);
  assert.equal(sentPrompt, first.systemPrompt, "already-sent request is immutable");
  assert.equal(userBlock(sentPrompt).includes(USER_RULE_TEXT), false);

  const second = controller.transformOmpSystemPrompt({ systemPrompt, sources: makeSources(), requestId: "req-2" });
  assert.equal(userBlock(second.systemPrompt).includes(USER_RULE_TEXT), true, "later request keeps original until health is reconfirmed");
  const degradedDecision = second.plan.decisions.find((item) => item.dedup_id === fx.userRule.dedup_id);
  assert.equal(degradedDecision.decision, "preserved");
  assert.equal(degradedDecision.reason, "semantic_unhealthy");

  const wrongVersion = controller.noteSemanticHealthy({
    requestId: "req-2", sourcePath: fx.userRule.source_path, dedupId: fx.userRule.dedup_id, version: "sha256:wrong",
    scope: fx.userRule.scope, status: "healthy", chain: "semantic_tsr",
  });
  assert.equal(wrongVersion.accepted, false);
  const stillDegraded = controller.transformOmpSystemPrompt({ systemPrompt, sources: makeSources(), requestId: "req-3" });
  assert.equal(userBlock(stillDegraded.systemPrompt).includes(USER_RULE_TEXT), true);

  const healthy = controller.noteSemanticHealthy({
    requestId: "req-3", sourcePath: fx.userRule.source_path, dedupId: fx.userRule.dedup_id, version: fx.userRule.version,
    scope: fx.userRule.scope, status: "healthy", chain: "semantic_tsr", executionId: "exec-retry-ok",
  });
  assert.equal(healthy.accepted, true);
  const fourth = controller.transformOmpSystemPrompt({ systemPrompt, sources: makeSources(), requestId: "req-4" });
  assert.equal(userBlock(fourth.systemPrompt).includes(USER_RULE_TEXT), false);
});

test("English explicit constraint is indexed and migrated while adjacent explanatory text stays", () => {
  const sourcePath = "C:/fixtures/acceptance/EN_AGENTS.md";
  const englishRule = "You must keep deployment credentials out of shared logs, and never paste secrets into tickets.";
  const explanation = "The mustard jar sits near the nevertheless-quiet window; this note merely explains office snacks.";
  const content = [
    "# Synthetic English AGENTS",
    "Intro context stays.",
    `- ${englishRule}`,
    explanation,
    "Trailing context stays.",
  ].join("\n");
  const source = {
    kind: "agents_md",
    path: sourcePath,
    content,
    layer: "project",
    priority: 800,
    scope: ["request", "context"],
  };
  const index = buildOnDemandRuleIndex({ host: "omp", sources: [source] });
  assert.deepEqual(index.entries.map((entry) => entry.text), [englishRule]);
  const entry = entryByText(index.entries, englishRule, sourcePath);
  const migrationConfig = [{
    sourcePath,
    dedupId: entry.dedup_id,
    version: entry.version,
    scope: entry.scope,
    enabled: true,
  }];
  const plan = planOnDemandRules({
    host: "omp",
    sources: [source],
    migrationConfig,
    semanticProofs: [proofFor(entry)],
    requestId: "req-en-rule",
  });
  assert.deepEqual(plan.migrated, [entry.dedup_id]);
  assert.equal(plan.events.some((event) => JSON.stringify(event).includes(englishRule)), false);
  const systemPrompt = [
    "static prompt",
    "<repo-rules>",
    `<file path="${sourcePath}">`,
    content,
    "</file>",
    "</repo-rules>",
  ].join("\n");
  const result = transformOmpSystemPrompt({
    systemPrompt,
    plan,
    sources: [source],
    requestId: "req-en-rule",
  });
  assert.equal(result.changed, true);
  assert.equal(result.systemPrompt.includes(englishRule), false);
  assert.equal(result.systemPrompt.includes("Intro context stays."), true);
  assert.equal(result.systemPrompt.includes(explanation), true);
  assert.equal(result.systemPrompt.includes("Trailing context stays."), true);
  assert.equal(result.systemPrompt.includes("# Synthetic English AGENTS"), true);
});

test("verified reminder injects only verified hit original text", () => {
  const index = buildOnDemandRuleIndex({ host: "omp", sources: makeSources(), memoryRecords: makeMemoryRecords() });
  const fx = fixturePlan(index.entries);
  const ok = buildVerifiedReminder({
    hits: [
      { dedupId: fx.userRule.dedup_id, version: fx.userRule.version, verified: true },
      { dedupId: fx.projectRule.dedup_id, version: "sha256:wrong", verified: true },
      { dedupId: fx.publishedRule.dedup_id, version: fx.publishedRule.version, verified: false },
    ],
    entries: index.entries,
  });
  assert.ok(ok);
  assert.equal(ok.text, fx.userRule.text);
  assert.deepEqual(ok.dedup_ids, [fx.userRule.dedup_id]);
  assert.equal(ok.text.includes("SYN_RULE_ALPHA_7f3a"), true);
  const none = buildVerifiedReminder({
    hits: [{ dedupId: fx.userRule.dedup_id, version: fx.userRule.version, verified: "yes" }],
    entries: index.entries,
  });
  assert.equal(none, null);
});
