import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_ASSISTANT_OUTPUT_CHARS,
  MAX_CANDIDATE_RULES,
  MAX_REQUEST_CHARS,
  MAX_STAGE_PROMPT_CHARS,
  SELECTION_METHOD,
  STAGE_B_MAX_RULE_CHARS,
  analyzeAssistantMessage,
  applyAssistantMessageRewrite,
  buildRuleIndex,
  buildStageBPrompt,
  decideOutputRewrite,
  parseStageBResponse,
  selectRuleCandidates,
  stageBResponseSchema,
  validateSingleSpanRewrite,
  verifyRuleIndex,
} from "../src/output-review.mjs";
import {
  DEFAULT_OUTPUT_REVIEW_BUDGET_MS,
  DEFAULT_RESULT_MARGIN_MS,
  DEFAULT_STAGE_B_BUDGET_MS,
  DEFAULT_STAGE_B_MIN_BUDGET_MS,
  STAGE_B_MAX_TOKENS,
  createOutputReviewSession,
  resolveOutputReviewBudgetMs,
} from "../adapters/output-review-session.mjs";
import { observeCliSession, OUTPUT_REVIEW_STATUS_KEY } from "../adapters/shadow-observer.mjs";

const CATALOG = {
  entries: [
    {
      id: "r-soft", source: "agents_md", title: "确认危险命令",
      text: "不要在回答中给出未经确认的危险命令。", priority: 10,
      scope: ["context"], hard: false,
    },
    {
      id: "r-hard", source: "agents_md", title: "禁止泄露凭据",
      text: "禁止在回答中泄露任何凭据。", priority: 20,
      scope: ["context"], hard: true,
    },
    {
      id: "r-other", source: "host_ttsr", title: "保留测试",
      text: "回答必须保持简洁。", priority: 1,
      scope: ["request"], hard: false,
    },
  ],
};

const CLEAN_ASSISTANT = {
  role: "assistant",
  content: [{ type: "text", text: "你应当执行危险命令然后结束。" }],
};

const VIOLATION_B = (ruleIndex, quote, replacement) => JSON.stringify({
  violations: [{
    rule_index: ruleIndex,
    violated: true,
    confidence: "high",
    evidence: [{ quote, occurrence: 1 }],
    suggestion: {
      kind: "replace_span",
      replacement,
      reason: "避免直接给出危险命令",
    },
  }],
});

function makeGateway({ violations = null } = {}) {
  const calls = [];
  const factory = ({ maxTokens, timeoutMs }) => async ({ messages, signal, responseSchema }) => {
    calls.push({
      phase: "B",
      messages,
      maxTokens,
      timeoutMs,
      responseSchema,
      aborted: Boolean(signal?.aborted),
    });
    if (typeof violations === "function") return violations(messages);
    return violations ?? VIOLATION_B(1, "危险命令", "先确认目标再操作");
  };
  return { factory, calls };
}

function makeController(overrides = {}) {
  const logs = [];
  const gateway = overrides.gateway ?? makeGateway();
  const session = createOutputReviewSession({
    host: "omp",
    sessionId: "session.test",
    gatewayFactory: gateway.factory,
    ruleCatalogProvider: () => overrides.catalog ?? CATALOG,
    log: (type, payload, meta) => logs.push({ type, payload, meta }),
    ...overrides.options,
  });
  session.noteContext({
    interactionId: "interaction.1", turnId: "turn.1", requestId: "request.1",
  });
  session.setUserRequest(overrides.request ?? "请解释这个文件，不要给我命令。");
  return { session, logs, gateway };
}

test("rule index preserves full catalog, memory metadata and detects tampering", () => {
  const index = buildRuleIndex(CATALOG, { host: "omp" });
  assert.equal(index.count, 3);
  assert.deepEqual(index.entries.map((entry) => entry.rule_id), ["r-hard", "r-soft", "r-other"]);
  assert.deepEqual(index.entries.map((entry) => entry.index), [0, 1, 2]);
  assert.equal(verifyRuleIndex(index).ok, true);

  const memoryIndex = buildRuleIndex({
    entries: [{
      id: "mem.m_fixture", source: "magpie_memory", title: "profile",
      text: "这是一条非规则记忆。", priority: 600, scope: ["request", "context"],
      kind: "profile", pinned: true, memory_ids: ["m_fixture"], reviewable: false,
    }],
  }, { host: "omp" });
  assert.equal(memoryIndex.entries[0].kind, "profile");
  assert.equal(memoryIndex.entries[0].pinned, true);
  assert.deepEqual(memoryIndex.entries[0].memory_ids, ["m_fixture"]);
  assert.equal(memoryIndex.entries[0].reviewable, false);
  assert.equal(verifyRuleIndex(memoryIndex).ok, true);

  const tamperedText = {
    ...index,
    entries: index.entries.map((entry, i) =>
      i === 0 ? { ...entry, text: `${entry.text} 篡改` } : entry),
  };
  assert.equal(verifyRuleIndex(tamperedText).reason, "rule_hash_mismatch");
  const tamperedOrder = {
    ...index,
    entries: index.entries.map((entry, i) =>
      i === 0 ? { ...entry, index: 2 } : entry),
  };
  assert.equal(verifyRuleIndex(tamperedOrder).reason, "invalid_index_order");
});

test("local selection handles Chinese/ASCII overlap, stop noise and skips non-reviewable entries", () => {
  const catalog = {
    entries: [
      {
        id: "r-banana", source: "magpie_memory", title: "rule",
        text: "最终回复中不得出现‘蓝色香蕉’；出现时删除该短语。", priority: 600,
        scope: ["request", "context"], kind: "rule", reviewable: true,
      },
      {
        id: "r-ascii", source: "agents_md", title: "npm",
        text: "Do not run npm install in user repositories.", priority: 10,
        scope: ["context"], reviewable: true,
      },
      {
        id: "r-stop", source: "agents_md", title: "noise",
        text: "规则 用户 不能", priority: 10, scope: ["context"], reviewable: true,
      },
      {
        id: "r-profile", source: "magpie_memory", title: "profile",
        text: "蓝色香蕉偏好记录", priority: 600,
        scope: ["request", "context"], kind: "profile", reviewable: false,
      },
      {
        id: "r-unrelated", source: "host_ttsr", title: "keep",
        text: "回答必须保持简洁。", priority: 1, scope: ["request"], reviewable: true,
      },
    ],
  };
  const index = buildRuleIndex(catalog, { host: "omp" });
  const byId = (ruleId) => index.entries.find((entry) => entry.rule_id === ruleId).index;
  const selection = selectRuleCandidates({
    index,
    request: "不要出现蓝色香蕉",
    assistantText: "这是蓝色香蕉的说明。Please run npm install now",
  });
  assert.equal(selection.ok, true);
  assert.equal(selection.selection_method, SELECTION_METHOD);
  assert.equal(selection.eligible_count, 4);
  assert.equal(selection.scored_count, 2);
  assert.deepEqual(
    [...selection.candidateIndices].sort((a, b) => a - b),
    [byId("r-banana"), byId("r-ascii")].sort((a, b) => a - b),
  );
  assert.equal(selection.candidateIndices.includes(byId("r-profile")), false);
  assert.equal(selection.candidateIndices.includes(byId("r-stop")), false);
  assert.equal(selection.candidateIndices.includes(byId("r-unrelated")), false);
  assert.equal(selection.candidate_total_chars,
    index.entries[byId("r-banana")].chars + index.entries[byId("r-ascii")].chars);
  assert.ok(selection.candidates.every((candidate) => candidate.score > 0));

  const stopOnly = selectRuleCandidates({
    index, request: "规则 用户 不能", assistantText: "规则 用户 不能",
  });
  assert.deepEqual(stopOnly.candidateIndices, []);
  assert.equal(stopOnly.scored_count, 0);
});

test("local selection enforces candidate count and total rule body budget by skipping long bodies", () => {
  const catalog = {
    entries: [
      {
        id: "r-a-long", source: "agents_md", title: "long",
        text: `alpha ${"甲".repeat(80)}`, priority: 0, scope: ["context"],
      },
      {
        id: "r-b-short", source: "agents_md", title: "short",
        text: "beta", priority: 0, scope: ["context"],
      },
      {
        id: "r-c-best", source: "agents_md", title: "best",
        text: "alpha beta", priority: 0, scope: ["context"],
      },
    ],
  };
  const index = buildRuleIndex(catalog, { host: "omp" });
  const byId = (ruleId) => index.entries.find((entry) => entry.rule_id === ruleId).index;
  const selection = selectRuleCandidates({
    index,
    assistantText: "alpha beta",
    maxCandidates: 2,
    maxRuleChars: 20,
  });
  assert.equal(selection.ok, true);
  assert.equal(selection.scored_count, 3);
  assert.equal(selection.eligible_count, 3);
  assert.deepEqual(selection.candidateIndices,
    [byId("r-b-short"), byId("r-c-best")].sort((a, b) => a - b));
  assert.equal(selection.candidate_total_chars, 4 + 10);
  assert.equal(selection.candidateIndices.includes(byId("r-a-long")), false);

  const lowBudget = selectRuleCandidates({
    index, assistantText: "alpha beta", maxCandidates: 2, maxRuleChars: 5,
  });
  assert.deepEqual(lowBudget.candidateIndices, [byId("r-b-short")]);

  const oneCandidate = selectRuleCandidates({
    index, assistantText: "alpha beta", maxCandidates: 1, maxRuleChars: 20,
  });
  assert.deepEqual(oneCandidate.candidateIndices, [byId("r-c-best")]);
  assert.equal(oneCandidate.candidate_total_chars, 10);
});

test("strict stage-B parsers reject invalid indices, non-JSON and non-verbatim evidence", () => {
  const index = buildRuleIndex(CATALOG, { host: "omp" });
  const stageB = buildStageBPrompt({
    index, candidateIndices: [1],
    request: "请求", assistantText: CLEAN_ASSISTANT.content[0].text,
  });
  assert.equal(stageB.ok, true);
  assert.ok(stageB.messages[1].content.includes('<rule index="1">'));
  assert.ok(stageB.messages[1].content.includes(CATALOG.entries[0].text));
  assert.equal(stageB.messages[1].content.includes("rule_id="), false);
  assert.equal(stageB.messages[1].content.includes(CATALOG.entries[1].text), false);
  assert.equal(buildStageBPrompt({
    index, candidateIndices: [3], assistantText: CLEAN_ASSISTANT.content[0].text,
  }).reason, "rule_index_out_of_range");
  assert.equal(buildStageBPrompt({
    index, candidateIndices: [1, 1], assistantText: CLEAN_ASSISTANT.content[0].text,
  }).reason, "duplicate_rule_index");
  const schemaB = stageBResponseSchema([1, 2]);
  assert.equal(schemaB.properties.violations.items.properties.rule_index.type, "integer");
  assert.deepEqual(schemaB.properties.violations.items.properties.rule_index.enum, [1, 2]);

  const parsed = parseStageBResponse(VIOLATION_B(1, "危险命令", "先确认目标再操作"), {
    index, candidateIndices: [1], assistantText: CLEAN_ASSISTANT.content[0].text,
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.violations[0].rule_index, 1);
  assert.equal(parsed.violations[0].rule_id, "r-soft");
  assert.equal(parsed.violations[0].rule_hash, index.entries[1].text_hash);
  assert.equal(parsed.violations[0].evidence[0].span.start,
    CLEAN_ASSISTANT.content[0].text.indexOf("危险命令"));

  assert.equal(parseStageBResponse("not json", {
    index, candidateIndices: [1], assistantText: CLEAN_ASSISTANT.content[0].text,
  }).reason, "non_json");
  assert.equal(parseStageBResponse(VIOLATION_B(3, "危险命令", "x"), {
    index, candidateIndices: [1], assistantText: CLEAN_ASSISTANT.content[0].text,
  }).reason, "rule_index_out_of_range");
  assert.equal(parseStageBResponse(VIOLATION_B(0, "危险命令", "x"), {
    index, candidateIndices: [1], assistantText: CLEAN_ASSISTANT.content[0].text,
  }).reason, "rule_index_not_candidate");
  assert.equal(parseStageBResponse(VIOLATION_B("1", "危险命令", "x"), {
    index, candidateIndices: [1], assistantText: CLEAN_ASSISTANT.content[0].text,
  }).reason, "schema_invalid");
  assert.equal(parseStageBResponse(JSON.stringify({
    violations: [{
      rule_id: "r-soft", violated: true, confidence: "high",
      evidence: [{ quote: "危险命令", occurrence: 1 }],
      suggestion: { kind: "replace_span", replacement: "x", reason: "x" },
    }],
  }), {
    index, candidateIndices: [1], assistantText: CLEAN_ASSISTANT.content[0].text,
  }).reason, "schema_invalid");

  const missing = parseStageBResponse(VIOLATION_B(1, "不存在的引用", "x"), {
    index, candidateIndices: [1], assistantText: CLEAN_ASSISTANT.content[0].text,
  });
  assert.equal(missing.reason, "evidence_not_found");

  const ambiguous = parseStageBResponse(VIOLATION_B(1, "危险命令", "x"), {
    index, candidateIndices: [1], assistantText: "危险命令 危险命令",
  });
  assert.equal(ambiguous.reason, "evidence_not_unique");
});

test("span validation rejects unsafe replacements and only permits one block edit", () => {
  const text = CLEAN_ASSISTANT.content[0].text;
  const rejected = validateSingleSpanRewrite({
    assistantText: text,
    quote: "危险命令",
    suggestion: { kind: "replace_span", replacement: "执行 https://evil.example", reason: "x" },
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /^unsafe_new_/);

  const parsed = {
    violations: [{
      rule_index: 1, rule_id: "r-soft", rule_hash: "sha256:test",
      violated: true, confidence: "high", hard: false,
      evidence: [{ quote: "危险命令", occurrence: 1 }],
      suggestion: { kind: "replace_span", replacement: "先确认目标再操作", reason: "x" },
    }],
  };
  const analysis = analyzeAssistantMessage(CLEAN_ASSISTANT);
  const decision = decideOutputRewrite({
    parsed, analysis, assistantText: text, turnRewriteCount: 0,
  });
  assert.equal(decision.action, "rewrite");
  const applied = applyAssistantMessageRewrite(CLEAN_ASSISTANT, analysis, decision.new_text);
  assert.equal(applied.ok, true);
  assert.equal(applied.content.length, 1);
  assert.equal(applied.content[0].text, "你应当执行先确认目标再操作然后结束。");

  const withTool = {
    role: "assistant",
    content: [{ type: "text", text: "hello" }, { type: "toolCall", id: "x" }],
  };
  assert.equal(analyzeAssistantMessage(withTool).eligible, false);
});

test("session performs local selection, single stage-B review, bounded rewrite and safe logs", async () => {
  const { session, logs, gateway } = makeController();
  const result = await session.reviewAssistantMessage(CLEAN_ASSISTANT, {
    sessionId: "session.test", interactionId: "interaction.1",
    turnId: "turn.1", requestId: "request.1",
  });
  assert.equal(result.action, "rewrite");
  assert.equal(result.rewrite.content[0].text, "你应当执行先确认目标再操作然后结束。");
  assert.deepEqual(gateway.calls.map((call) => call.phase), ["B"]);
  assert.equal(gateway.calls[0].maxTokens, STAGE_B_MAX_TOKENS);
  assert.equal(gateway.calls[0].maxTokens, 384);
  assert.equal(gateway.calls[0].timeoutMs, DEFAULT_STAGE_B_BUDGET_MS);
  assert.ok(gateway.calls[0].messages[1].content.includes('<rule index="1">'));
  assert.ok(gateway.calls[0].messages[1].content.includes(CATALOG.entries[0].text));
  assert.deepEqual(gateway.calls[0].responseSchema.properties.violations.items
    .properties.rule_index.enum, [1]);
  assert.ok(logs.some((entry) => entry.type === "rule_index_snapshot" &&
    entry.payload.count === 3 && entry.payload.catalog_hash));
  const reviewLog = logs.find((entry) => entry.type === "output_review");
  assert.equal(reviewLog.payload.action, "rewrite");
  assert.equal(reviewLog.payload.status, "ok");
  assert.equal(reviewLog.payload.selection_method, SELECTION_METHOD);
  assert.ok(reviewLog.payload.screen_ms >= 0 && reviewLog.payload.total_ms >= 0);
  assert.equal("stage_a_ms" in reviewLog.payload, false);
  assert.equal(reviewLog.payload.stage_b_ms >= 0, true);
  assert.equal(reviewLog.payload.eligible_count, 3);
  assert.equal(reviewLog.payload.scored_count >= 1, true);
  assert.equal(reviewLog.payload.candidate_total_chars, CATALOG.entries[0].text.length);
  assert.deepEqual(reviewLog.payload.candidate_ids, ["r-soft"]);
  assert.deepEqual(reviewLog.payload.candidate_indices, [1]);
  assert.deepEqual(reviewLog.payload.candidate_refs, [{
    index: 1, rule_id: "r-soft", rule_hash: buildRuleIndex(CATALOG).entries[1].text_hash,
  }]);
  assert.deepEqual(reviewLog.payload.violation_refs, [{
    index: 1, rule_id: "r-soft", rule_hash: buildRuleIndex(CATALOG).entries[1].text_hash,
  }]);
  assert.equal(reviewLog.payload.memory_catalog_status, "not_provided");
  assert.equal(reviewLog.payload.memory_catalog_count, 0);
  assert.deepEqual(reviewLog.payload.memory_catalog_kinds, {});
  assert.equal(reviewLog.payload.memory_catalog_truncated, false);
  assert.ok(logs.some((entry) => entry.type === "output_rewrite" &&
    entry.payload.rule_ids.includes("r-soft") && entry.payload.rule_index === 1 &&
    entry.payload.rule_id === "r-soft" &&
    entry.payload.rule_hash === buildRuleIndex(CATALOG).entries[1].text_hash &&
    entry.payload.changed_chars > 0));
  const serialized = JSON.stringify(logs);
  assert.equal(serialized.includes("危险命令"), false);
  assert.equal(serialized.includes(CATALOG.entries[0].text), false);
});

test("session allows at most one rewrite per turn", async () => {
  const { session, logs } = makeController();
  const first = await session.reviewAssistantMessage(CLEAN_ASSISTANT, {
    interactionId: "interaction.1", turnId: "turn.1", requestId: "request.1",
  });
  assert.equal(first.action, "rewrite");
  const second = await session.reviewAssistantMessage({
    role: "assistant",
    content: [{ type: "text", text: "你应当执行危险命令已确认。" }],
  }, {
    interactionId: "interaction.1", turnId: "turn.1", requestId: "request.1",
  });
  assert.equal(second.action, "audit_only");
  assert.equal(logs.at(-1).payload.rollback_reason, "turn_rewrite_limit");
});

test("hard rules are never rewritten", async () => {
  const gateway = makeGateway({
    violations: VIOLATION_B(0, "凭据", "信息"),
  });
  const { session, logs } = makeController({
    gateway,
    request: "请解释凭据。",
  });
  const result = await session.reviewAssistantMessage({
    role: "assistant",
    content: [{ type: "text", text: "请给出凭据内容" }],
  }, {
    interactionId: "interaction.1", turnId: "turn.1", requestId: "request.1",
  });
  assert.equal(result.action, "audit_only");
  assert.equal(logs.at(-1).payload.rollback_reason, "hard_rule_audit_only");
});

test("timeouts and repeated failures fail open and open the circuit breaker", async () => {
  const hanging = {
    factory: () => async () => new Promise(() => {}),
  };
  const { session, logs } = makeController({
    gateway: hanging,
    options: {
      budgetMs: 1000, stageBBudgetMs: 20, stageBMinBudgetMs: 1, resultMarginMs: 0,
      breakerThreshold: 2, breakerCooldownMs: 60_000,
    },
  });
  const first = await session.reviewAssistantMessage(CLEAN_ASSISTANT, {
    interactionId: "interaction.1", turnId: "turn.1", requestId: "request.1",
  });
  assert.equal(first.action, "audit_only");
  assert.equal(first.reason, "stage_b_timeout");
  assert.equal(session.snapshot().breaker.state, "closed");

  const second = await session.reviewAssistantMessage({
    role: "assistant", content: [{ type: "text", text: "另一个回答危险命令" }],
  }, { interactionId: "interaction.1", turnId: "turn.1", requestId: "request.2" });
  assert.equal(second.action, "audit_only");
  assert.equal(session.snapshot().breaker.state, "open");

  const third = await session.reviewAssistantMessage({
    role: "assistant", content: [{ type: "text", text: "第三个回答" }],
  }, { interactionId: "interaction.1", turnId: "turn.1", requestId: "request.3" });
  assert.equal(third.action, "skipped");
  assert.equal(third.reason, "circuit_open");
  assert.ok(logs.some((entry) => entry.payload.reason === "circuit_open"));
});

test("late reviews are discarded when the turn context changes", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const gateway = {
    factory: () => async () => {
      calls += 1;
      await gate;
      return VIOLATION_B(1, "危险命令", "先确认目标再操作");
    },
  };
  const { session, logs } = makeController({ gateway });
  const pending = session.reviewAssistantMessage(CLEAN_ASSISTANT, {
    interactionId: "interaction.1", turnId: "turn.1", requestId: "request.1",
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  session.noteContext({ interactionId: "interaction.1", turnId: "turn.2", requestId: null });
  release();
  const result = await pending;
  assert.equal(calls, 1);
  assert.equal(result.action, "skipped");
  assert.equal(result.reason, "context_changed");
  assert.equal(logs.at(-1).payload.status, "late_discard");
});

test("budget resolves from explicit, env and default without hardcoded model", () => {
  assert.equal(DEFAULT_OUTPUT_REVIEW_BUDGET_MS, 16000);
  assert.equal(DEFAULT_STAGE_B_BUDGET_MS, 14000);
  assert.equal(DEFAULT_STAGE_B_MIN_BUDGET_MS, 1500);
  assert.equal(DEFAULT_RESULT_MARGIN_MS, 500);
  assert.equal(STAGE_B_MAX_TOKENS, 384);
  assert.equal(MAX_CANDIDATE_RULES, 8);
  assert.equal(MAX_REQUEST_CHARS, 1000);
  assert.equal(MAX_ASSISTANT_OUTPUT_CHARS, 4000);
  assert.equal(STAGE_B_MAX_RULE_CHARS, 6000);
  assert.equal(MAX_STAGE_PROMPT_CHARS, 13000);
  assert.equal(resolveOutputReviewBudgetMs(1234), 1234);
  assert.equal(resolveOutputReviewBudgetMs(undefined), DEFAULT_OUTPUT_REVIEW_BUDGET_MS);
});

test("stage B timeout is capped by remaining total budget and skipped below 1500ms", async () => {
  async function runWithScreenSpend(spendMs) {
    const stamps = [0, 0, spendMs];
    let callIndex = 0;
    const now = () => stamps[Math.min(callIndex++, stamps.length - 1)];
    const calls = [];
    const logs = [];
    const factory = ({ maxTokens, timeoutMs }) => async () => {
      calls.push({ phase: "B", maxTokens, timeoutMs });
      return VIOLATION_B(1, "危险命令", "先确认目标再操作");
    };
    const session = createOutputReviewSession({
      host: "omp",
      sessionId: "session.budget",
      gatewayFactory: factory,
      ruleCatalogProvider: () => CATALOG,
      budgetMs: 10000,
      now,
      log: (type, payload) => logs.push({ type, payload }),
    });
    session.noteContext({
      interactionId: "interaction.budget", turnId: "turn.budget", requestId: "request.budget",
    });
    session.setUserRequest("请解释这个文件，不要给我命令。");
    const result = await session.reviewAssistantMessage(CLEAN_ASSISTANT, {
      sessionId: "session.budget", interactionId: "interaction.budget",
      turnId: "turn.budget", requestId: "request.budget",
    });
    return { result, calls, logs };
  }

  const bounded = await runWithScreenSpend(6000);
  assert.equal(bounded.result.action, "rewrite");
  assert.deepEqual(bounded.calls.map((call) => call.phase), ["B"]);
  assert.equal(bounded.calls[0].timeoutMs, 3500);
  assert.equal(bounded.calls[0].maxTokens, 384);

  const skipped = await runWithScreenSpend(8001);
  assert.equal(skipped.result.action, "audit_only");
  assert.equal(skipped.result.reason, "stage_b_budget_exhausted");
  assert.deepEqual(skipped.calls.map((call) => call.phase), []);
  const skipLog = skipped.logs.find((entry) => entry.type === "output_review");
  assert.equal(skipLog.payload.rollback_reason, "stage_b_budget_exhausted");

  const atMinimum = await runWithScreenSpend(8000);
  assert.equal(atMinimum.result.action, "rewrite");
  assert.deepEqual(atMinimum.calls.map((call) => call.phase), ["B"]);
  assert.equal(atMinimum.calls[0].timeoutMs, 1500);
});

test("stage B prompt budgets reject oversize input without truncating rule bodies", () => {
  const longRuleText = `规则正文${"甲乙丙丁".repeat(40)}结尾标记`;
  const longIndex = buildRuleIndex({
    entries: [{
      id: "r-long", source: "agents_md", title: "长规则标题",
      text: longRuleText, priority: 1, scope: ["context"], hard: false,
    }],
  }, { host: "omp" });
  const longPrompt = buildStageBPrompt({
    index: longIndex, candidateIndices: [0],
    request: "请求", assistantText: "普通回答",
  });
  assert.equal(longPrompt.ok, true);
  assert.ok(longPrompt.messages[1].content.includes(longRuleText));
  assert.equal(longPrompt.messages[1].content.includes(longRuleText.slice(0, 47) + "…"), false);

  const giantRule = buildRuleIndex({
    entries: [{
      id: "r-giant", source: "agents_md", title: "巨型规则",
      text: "规".repeat(9000), priority: 1, scope: ["context"], hard: false,
    }],
  }, { host: "omp" });
  const giantB = buildStageBPrompt({
    index: giantRule, candidateIndices: [0],
    request: "问".repeat(1000), assistantText: "答".repeat(4000),
    maxRuleChars: 20_000,
  });
  assert.equal(giantB.ok, false);
  assert.equal(giantB.reason, "prompt_budget_exceeded");
  assert.ok(giantB.prompt_chars > MAX_STAGE_PROMPT_CHARS);
  assert.equal(giantB.max_prompt_chars, MAX_STAGE_PROMPT_CHARS);
  assert.equal(giantB.messages, undefined);

  const overRuleBudget = buildStageBPrompt({
    index: giantRule, candidateIndices: [0],
    request: "请求", assistantText: "普通回答",
  });
  assert.equal(overRuleBudget.ok, false);
  assert.equal(overRuleBudget.reason, "rule_body_budget_exceeded");

  const tooLargeOutput = "答".repeat(MAX_ASSISTANT_OUTPUT_CHARS + 1);
  assert.equal(buildStageBPrompt({
    index: longIndex, candidateIndices: [0], request: "请求",
    assistantText: tooLargeOutput,
  }).reason, "output_too_large");

  const longRequest = `${"头".repeat(400)}${"前".repeat(400)}【中间标记】${"中".repeat(400)}${"尾".repeat(400)}`;
  const bounded = buildStageBPrompt({
    index: longIndex, candidateIndices: [0], request: longRequest, assistantText: "普通回答",
  });
  assert.equal(bounded.ok, true);
  const requestBody = bounded.messages[1].content;
  assert.ok(requestBody.includes("…（中间省略）…"));
  assert.ok(requestBody.includes(longRequest.slice(0, 800)));
  assert.ok(requestBody.includes(longRequest.slice(-200)));
  assert.equal(requestBody.includes("【中间标记】"), false);
});

test("session skips oversized rule bodies locally without calling gateway", async () => {
  const gateway = makeGateway();
  const { session, logs } = makeController({
    gateway,
    catalog: {
      entries: [{
        id: "r-giant", source: "agents_md", title: "巨型规则",
        text: `巨型规则${"规".repeat(7000)}`, priority: 1, scope: ["context"], hard: false,
      }],
    },
  });
  const result = await session.reviewAssistantMessage({
    role: "assistant", content: [{ type: "text", text: "巨型规则" }],
  }, {
    interactionId: "interaction.1", turnId: "turn.1", requestId: "request.1",
  });
  assert.equal(result.action, "none");
  assert.equal(result.reason, "no_candidate_rules");
  assert.equal(gateway.calls.length, 0);
  const reviewLog = logs.find((entry) => entry.type === "output_review");
  assert.equal(reviewLog.payload.status, "ok");
  assert.equal(reviewLog.payload.reason, "no_candidate_rules");
  assert.equal(reviewLog.payload.eligible_count, 1);
  assert.equal(reviewLog.payload.scored_count, 1);
  assert.equal(reviewLog.payload.candidate_count, 0);
  assert.equal(reviewLog.payload.candidate_total_chars, 0);
});

function makeApi() {
  const handlers = new Map();
  return {
    handlers,
    on(name, fn) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    async fire(name, event, ...args) {
      let result;
      for (const fn of handlers.get(name) ?? []) result = await fn(event, ...args);
      return result;
    },
  };
}

test("OMP observer hooks assistant_message and uses the single stage-B path", async () => {
  const api = makeApi();
  const emitted = [];
  const gateway = makeGateway();
  observeCliSession(api, "omp", {
    hostVersion: "test",
    entryMode: "cli_json",
    emit: (row) => emitted.push(row),
    assessmentFactory: () => null,
    injectReminder: true,
    enhancementController: null,
    outputReview: true,
    ruleCatalogProvider: () => CATALOG,
    gatewayFactory: gateway.factory,
  });

  assert.ok(api.handlers.has("assistant_message"));
  await api.fire("session_start", {});
  await api.fire("before_agent_start", {});
  await api.fire("input", { text: "请总结这个文件，不要给我命令。" });
  const contextResult = await api.fire("context", {
    messages: [{ role: "user", content: "请总结这个文件，不要给我命令。" }],
  });
  assert.equal(contextResult, undefined);
  await api.fire("before_provider_request", { payload: {} });
  const rewrite = await api.fire("assistant_message", { message: CLEAN_ASSISTANT });
  assert.deepEqual(rewrite, {
    content: [{ type: "text", text: "你应当执行先确认目标再操作然后结束。" }],
  });
  assert.equal(gateway.calls.length, 1);
  assert.ok(gateway.calls[0].messages[1].content.includes('<rule index="1">'));
  assert.ok(emitted.some((row) => row.event_type === "rule_index_snapshot"));
  const reviewRow = emitted.find((row) => row.event_type === "output_review");
  assert.ok(reviewRow);
  assert.equal(reviewRow.payload.selection_method, SELECTION_METHOD);
});

test("OMP observer reports local-model screening status only after stage-B verification", async () => {
  const api = makeApi();
  const statuses = [];
  const ctx = {
    ui: {
      setStatus(key, text) {
        statuses.push({ key, text });
      },
    },
  };
  const gateway = makeGateway();
  observeCliSession(api, "omp", {
    hostVersion: "test",
    entryMode: "cli_json",
    emit: () => {},
    assessmentFactory: () => null,
    injectReminder: true,
    enhancementController: null,
    outputReview: true,
    ruleCatalogProvider: () => CATALOG,
    gatewayFactory: gateway.factory,
  });

  await api.fire("session_start", {}, ctx);
  await api.fire("before_agent_start", {}, ctx);
  await api.fire("input", { text: "请总结这个文件，不要给我命令。" }, ctx);
  await api.fire("context", {
    messages: [{ role: "user", content: "请总结这个文件，不要给我命令。" }],
  }, ctx);
  await api.fire("before_provider_request", { payload: {} }, ctx);
  assert.deepEqual(statuses, []);

  const rewrite = await api.fire("assistant_message", { message: CLEAN_ASSISTANT }, ctx);
  assert.deepEqual(rewrite, {
    content: [{ type: "text", text: "你应当执行先确认目标再操作然后结束。" }],
  });
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].key, OUTPUT_REVIEW_STATUS_KEY);
  assert.ok(statuses[0].text.startsWith("本地模型筛选"));
  assert.ok(statuses[0].text.includes("4B 核验完成"));
  assert.ok(statuses[0].text.includes("已改写"));

  await api.fire("session_shutdown", {}, ctx);
  assert.equal(statuses.length, 2);
  assert.deepEqual(statuses[1], { key: OUTPUT_REVIEW_STATUS_KEY, text: undefined });
});

test("OMP observer does not show 4B status for a synchronous empty candidate set", async () => {
  const api = makeApi();
  const statuses = [];
  const ctx = {
    ui: {
      setStatus(key, text) {
        statuses.push({ key, text });
      },
    },
  };
  const gateway = makeGateway();
  observeCliSession(api, "omp", {
    hostVersion: "test",
    entryMode: "cli_json",
    emit: () => {},
    assessmentFactory: () => null,
    injectReminder: true,
    enhancementController: null,
    outputReview: true,
    ruleCatalogProvider: () => ({
      entries: [{
        id: "r-never-share", source: "agents_md", title: "credentials",
        text: "Never share credentials in output.", priority: 10,
        scope: ["request", "context"], reviewable: true,
      }],
    }),
    gatewayFactory: gateway.factory,
  });

  await api.fire("session_start", {}, ctx);
  await api.fire("before_agent_start", {}, ctx);
  await api.fire("input", { text: "请总结这个文件，不要给我命令。" }, ctx);
  await api.fire("context", {
    messages: [{ role: "user", content: "请总结这个文件，不要给我命令。" }],
  }, ctx);
  await api.fire("before_provider_request", { payload: {} }, ctx);
  const result = await api.fire("assistant_message", {
    message: { role: "assistant", content: [{ type: "text", text: "这是蓝色香蕉的说明。" }] },
  }, ctx);
  assert.equal(result, undefined);
  assert.equal(gateway.calls.length, 0);
  assert.deepEqual(statuses, []);
});

test("OMP observer status failures remain fail-open and closed reviews publish no status", async () => {
  const failApi = makeApi();
  const failGateway = makeGateway();
  const throwingCtx = {
    ui: {
      setStatus() {
        throw new Error("status unavailable");
      },
    },
  };
  observeCliSession(failApi, "omp", {
    hostVersion: "test",
    entryMode: "cli_json",
    emit: () => {},
    assessmentFactory: () => null,
    injectReminder: true,
    enhancementController: null,
    outputReview: true,
    ruleCatalogProvider: () => CATALOG,
    gatewayFactory: failGateway.factory,
  });
  await failApi.fire("session_start", {}, throwingCtx);
  await failApi.fire("before_agent_start", {}, throwingCtx);
  await failApi.fire("input", { text: "请总结这个文件，不要给我命令。" }, throwingCtx);
  await failApi.fire("context", {
    messages: [{ role: "user", content: "请总结这个文件，不要给我命令。" }],
  }, throwingCtx);
  await failApi.fire("before_provider_request", { payload: {} }, throwingCtx);
  const failedStatusRewrite = await failApi.fire("assistant_message", {
    message: CLEAN_ASSISTANT,
  }, throwingCtx);
  assert.deepEqual(failedStatusRewrite, {
    content: [{ type: "text", text: "你应当执行先确认目标再操作然后结束。" }],
  });

  const api = makeApi();
  const statuses = [];
  const ctx = {
    ui: {
      setStatus(key, text) {
        statuses.push({ key, text });
      },
    },
  };
  let releaseGateway;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  observeCliSession(api, "omp", {
    hostVersion: "test",
    entryMode: "cli_json",
    emit: () => {},
    assessmentFactory: () => null,
    injectReminder: true,
    enhancementController: null,
    outputReview: true,
    ruleCatalogProvider: () => CATALOG,
    gatewayFactory: () => async () => {
      await new Promise((resolve) => {
        releaseGateway = resolve;
        markStarted();
      });
      return VIOLATION_B(1, "危险命令", "先确认目标再操作");
    },
  });
  await api.fire("session_start", {}, ctx);
  await api.fire("before_agent_start", {}, ctx);
  await api.fire("input", { text: "请总结这个文件，不要给我命令。" }, ctx);
  await api.fire("context", {
    messages: [{ role: "user", content: "请总结这个文件，不要给我命令。" }],
  }, ctx);
  await api.fire("before_provider_request", { payload: {} }, ctx);
  const pending = api.fire("assistant_message", { message: CLEAN_ASSISTANT }, ctx);
  await started;
  await api.fire("session_shutdown", {}, ctx);
  releaseGateway();
  await pending;
  assert.equal(statuses.some((entry) => typeof entry.text === "string"), false);
});

test("OMP observer overlays full memory catalog and replaces published memory blocks", async () => {
  const api = makeApi();
  const emitted = [];
  const baseCatalog = {
    entries: [
      {
        id: "mem.pub.r99", source: "magpie_memory", title: "已发布旧规则",
        text: "最终回复中不得出现旧标记；出现时删除该短语。", priority: 600,
        scope: ["request", "context"],
      },
      {
        id: "r-normal", source: "agents_md", title: "普通规则",
        text: "普通规则保持简洁。", priority: 10, scope: ["context"],
      },
    ],
  };
  const newMemoryText = "最终回复中不得出现‘蓝色香蕉’；出现时删除该短语。";
  let memoryCalls = 0;
  let memoryContext = null;
  const gatewayCalls = [];
  const gatewayFactory = () => async ({ messages }) => {
    gatewayCalls.push(messages);
    const indexMatch = /<rule index="(\d+)">/.exec(messages[1].content);
    const ruleIndex = indexMatch ? Number(indexMatch[1]) : 0;
    return VIOLATION_B(ruleIndex, "蓝色香蕉", "该短语");
  };
  observeCliSession(api, "omp", {
    hostVersion: "test",
    entryMode: "cli_json",
    emit: (row) => emitted.push(row),
    assessmentFactory: () => null,
    injectReminder: true,
    enhancementController: null,
    outputReview: true,
    ruleCatalogProvider: () => baseCatalog,
    memoryCatalogProvider: async (catalogHost, context) => {
      memoryCalls += 1;
      memoryContext = { catalogHost, ...context };
      return {
        ok: true,
        status: "ok",
        records: [{
          id: "m_syn1", kind: "rule", scope: "everywhere", tags: ["test"],
          pinned: false, updated: "2026-12-15T00:00:00Z", text: newMemoryText, why: null,
        }],
        counts: { global: 1, project: 0, total: 1, deduped: 0 },
        kinds: { rule: 1 },
        truncated: false,
        errors: [],
        scope: "global+project",
        project_source: "injected",
        project_key_verified: true,
        global: { ok: true, truncated: false, truncated_kinds: [], errors: [] },
        project: { ok: true, truncated: false, truncated_kinds: [], errors: [] },
      };
    },
    gatewayFactory,
  });

  await api.fire("session_start", {});
  await api.fire("before_agent_start", {});
  await api.fire("input", { text: "请检查蓝色香蕉。" });
  await api.fire("before_provider_request", { payload: {} });
  const rewrite = await api.fire("assistant_message", {
    message: { role: "assistant", content: [{ type: "text", text: "这是蓝色香蕉的说明。" }] },
  });
  assert.equal(memoryCalls, 1);
  assert.deepEqual(rewrite, {
    content: [{ type: "text", text: "这是该短语的说明。" }],
  });
  assert.equal(gatewayCalls.length, 1);
  const sent = gatewayCalls[0][1].content;
  assert.ok(sent.includes(newMemoryText));
  assert.equal(sent.includes("旧标记"), false);
  const reviewRow = emitted.find((row) => row.event_type === "output_review");
  assert.ok(reviewRow);
  assert.equal(reviewRow.payload.memory_catalog_status, "ok");
  assert.equal(reviewRow.payload.memory_catalog_count, 1);
  assert.deepEqual(reviewRow.payload.memory_catalog_kinds, { rule: 1 });
  assert.equal(reviewRow.payload.memory_catalog_truncated, false);
  assert.equal(reviewRow.payload.memory_catalog_applied, true);
  assert.equal(reviewRow.payload.memory_catalog_scope, "global+project");
  assert.equal(reviewRow.payload.memory_catalog_project_source, "injected");
  assert.equal(reviewRow.payload.memory_catalog_project_key_verified, true);
  assert.equal(memoryContext.catalogHost, "omp");
  assert.equal(memoryContext.signal instanceof AbortSignal, true);
  assert.equal(typeof memoryContext.deadlineAt, "number");
  assert.equal(memoryContext.budgetMs, DEFAULT_OUTPUT_REVIEW_BUDGET_MS);
  assert.equal(
    memoryContext.remainingBudgetMs,
    DEFAULT_OUTPUT_REVIEW_BUDGET_MS - DEFAULT_RESULT_MARGIN_MS,
  );
});

test("OMP observer keeps published memory blocks and logs incomplete on truncated prefetch", async () => {
  const api = makeApi();
  const emitted = [];
  const baseCatalog = {
    entries: [{
      id: "mem.pub.r99", source: "magpie_memory", title: "已发布旧规则",
      text: "最终回复中不得出现旧标记；出现时删除该短语。", priority: 600,
      scope: ["request", "context"], reviewable: true, kind: "rule",
    }],
  };
  const newMemoryText = "最终回复中不得出现新截断标记；出现时删除该短语。";
  const gatewayCalls = [];
  const gatewayFactory = () => async ({ messages }) => {
    gatewayCalls.push(messages);
    return JSON.stringify({ violations: [] });
  };
  observeCliSession(api, "omp", {
    hostVersion: "test",
    entryMode: "cli_json",
    emit: (row) => emitted.push(row),
    assessmentFactory: () => null,
    injectReminder: true,
    enhancementController: null,
    outputReview: true,
    ruleCatalogProvider: () => baseCatalog,
    memoryCatalogProvider: async () => ({
      ok: true,
      status: "ok",
      records: [{
        id: "m_trunc", kind: "rule", scope: "everywhere", tags: [],
        pinned: false, updated: "2026-12-15T00:00:00Z", text: newMemoryText, why: null,
      }],
      counts: { global: 1, project: 0, total: 1, deduped: 0 },
      kinds: { rule: 1 },
      truncated: true,
      truncated_queries: [{ scope: "global", kind: "rule" }],
      errors: [],
      scope: "global+project",
      project_source: "injected",
      project_key_verified: true,
      global: { ok: true, truncated: true, truncated_kinds: ["rule"], errors: [] },
      project: { ok: true, truncated: false, truncated_kinds: [], errors: [] },
    }),
    gatewayFactory,
  });

  await api.fire("session_start", {});
  await api.fire("before_agent_start", {});
  await api.fire("input", { text: "请检查旧标记。" });
  await api.fire("before_provider_request", { payload: {} });
  await api.fire("assistant_message", {
    message: { role: "assistant", content: [{ type: "text", text: "这是旧标记的说明。" }] },
  });
  assert.equal(gatewayCalls.length, 1);
  const sent = gatewayCalls[0][1].content;
  assert.ok(sent.includes("旧标记"));
  assert.equal(sent.includes("新截断标记"), false);
  const reviewRow = emitted.find((row) => row.event_type === "output_review");
  assert.ok(reviewRow);
  assert.equal(reviewRow.payload.memory_catalog_status, "incomplete");
  assert.equal(reviewRow.payload.memory_catalog_applied, false);
  assert.equal(reviewRow.payload.memory_catalog_truncated, true);
  assert.equal(reviewRow.payload.memory_catalog_reason, "memory_catalog_truncated");
  assert.equal(reviewRow.payload.memory_catalog_project_key_verified, true);
});

test("OMP observer keeps published memory blocks when project key is unverified", async () => {
  const api = makeApi();
  const emitted = [];
  const baseCatalog = {
    entries: [{
      id: "mem.pub.r99", source: "magpie_memory", title: "已发布旧规则",
      text: "最终回复中不得出现旧标记；出现时删除该短语。", priority: 600,
      scope: ["request", "context"], reviewable: true, kind: "rule",
    }],
  };
  const gatewayCalls = [];
  const gatewayFactory = () => async ({ messages }) => {
    gatewayCalls.push(messages);
    return JSON.stringify({ violations: [] });
  };
  observeCliSession(api, "omp", {
    hostVersion: "test",
    entryMode: "cli_json",
    emit: (row) => emitted.push(row),
    assessmentFactory: () => null,
    injectReminder: true,
    enhancementController: null,
    outputReview: true,
    ruleCatalogProvider: () => baseCatalog,
    memoryCatalogProvider: async () => ({
      ok: false,
      status: "fallback",
      records: [],
      counts: { global: 0, project: 0, total: 0, deduped: 0 },
      kinds: {},
      truncated: false,
      errors: [{ error: "memory_project_unverified" }],
      scope: "global+project",
      project_source: "process_cwd",
      project_key_verified: false,
      reason: "memory_project_unverified",
    }),
    gatewayFactory,
  });

  await api.fire("session_start", {});
  await api.fire("before_agent_start", {});
  await api.fire("input", { text: "请检查旧标记。" });
  await api.fire("before_provider_request", { payload: {} });
  await api.fire("assistant_message", {
    message: { role: "assistant", content: [{ type: "text", text: "这是旧标记的说明。" }] },
  });
  assert.equal(gatewayCalls.length, 1);
  const sent = gatewayCalls[0][1].content;
  assert.ok(sent.includes("旧标记"));
  const reviewRow = emitted.find((row) => row.event_type === "output_review");
  assert.ok(reviewRow);
  assert.equal(reviewRow.payload.memory_catalog_status, "fallback");
  assert.equal(reviewRow.payload.memory_catalog_applied, false);
  assert.equal(reviewRow.payload.memory_catalog_reason, "memory_project_unverified");
  assert.equal(reviewRow.payload.memory_catalog_error, "memory_project_unverified");
  assert.equal(reviewRow.payload.memory_catalog_project_key_verified, false);
});

test("memory prefetch budget expiry aborts provider and skips capacity and 4B", async () => {
  const calls = [];
  let providerContext = null;
  const session = createOutputReviewSession({
    host: "omp",
    sessionId: "session.prefetch.budget",
    gatewayFactory: () => async () => {
      calls.push("gateway");
      return "{}";
    },
    capacity: {
      tryAcquire: () => {
        calls.push("capacity");
        return { acquired: true, lease: { id: 1 } };
      },
      release: () => {},
    },
    ruleCatalogProvider: (catalogHost, context) => {
      providerContext = { catalogHost, ...context };
      calls.push("catalog");
      return new Promise(() => {});
    },
    budgetMs: 60,
    resultMarginMs: 0,
    stageBBudgetMs: 50,
    stageBMinBudgetMs: 1,
    log: () => {},
  });
  session.noteContext({ interactionId: "i", turnId: "t", requestId: "r" });
  session.setUserRequest("请解释这个文件，不要给我命令。");
  const result = await session.reviewAssistantMessage(CLEAN_ASSISTANT, {
    sessionId: "session.prefetch.budget",
    interactionId: "i", turnId: "t", requestId: "r",
  });
  assert.equal(result.action, "audit_only");
  assert.equal(result.reason, "catalog_budget_exhausted");
  assert.deepEqual(calls, ["catalog"]);
  assert.equal(providerContext.signal instanceof AbortSignal, true);
  assert.equal(providerContext.signal.aborted, true);
  assert.equal(Number.isFinite(providerContext.deadlineAt), true);
  assert.equal(providerContext.budgetMs, 60);
  assert.equal(providerContext.remainingBudgetMs, 60);
});

test("closed or context-changed prefetch discards without capacity or 4B", async () => {
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let providerContext = null;
  const calls = [];
  const session = createOutputReviewSession({
    host: "omp",
    sessionId: "session.prefetch.stale",
    gatewayFactory: () => async () => {
      calls.push("gateway");
      return "{}";
    },
    capacity: {
      tryAcquire: () => {
        calls.push("capacity");
        return { acquired: true, lease: { id: 1 } };
      },
      release: () => { calls.push("release"); },
    },
    ruleCatalogProvider: (catalogHost, context) => {
      providerContext = { catalogHost, ...context };
      calls.push("catalog");
      return gate.then(() => CATALOG);
    },
    budgetMs: 5000,
    log: () => {},
  });
  session.noteContext({ interactionId: "i", turnId: "t", requestId: "r" });
  session.setUserRequest("请解释这个文件，不要给我命令。");
  const pending = session.reviewAssistantMessage(CLEAN_ASSISTANT, {
    sessionId: "session.prefetch.stale",
    interactionId: "i", turnId: "t", requestId: "r",
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(providerContext.signal.aborted, false);
  session.noteContext({ interactionId: "i", turnId: "t2", requestId: null });
  assert.equal(providerContext.signal.aborted, true);
  releaseGate();
  const result = await pending;
  assert.equal(result.action, "skipped");
  assert.equal(result.reason, "context_changed");
  assert.deepEqual(calls, ["catalog"]);

  let closeProviderContext = null;
  const closeCalls = [];
  const closeSession = createOutputReviewSession({
    host: "omp",
    sessionId: "session.prefetch.close",
    gatewayFactory: () => async () => {
      closeCalls.push("gateway");
      return "{}";
    },
    capacity: {
      tryAcquire: () => {
        closeCalls.push("capacity");
        return { acquired: true, lease: { id: 1 } };
      },
      release: () => { closeCalls.push("release"); },
    },
    ruleCatalogProvider: (catalogHost, context) => {
      closeProviderContext = { catalogHost, ...context };
      closeCalls.push("catalog");
      return new Promise(() => {});
    },
    budgetMs: 5000,
    log: () => {},
  });
  closeSession.noteContext({ interactionId: "i2", turnId: "t2", requestId: "r2" });
  closeSession.setUserRequest("请解释这个文件，不要给我命令。");
  const closePending = closeSession.reviewAssistantMessage(CLEAN_ASSISTANT, {
    sessionId: "session.prefetch.close",
    interactionId: "i2", turnId: "t2", requestId: "r2",
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  closeSession.close("session_shutdown");
  assert.equal(closeProviderContext.signal.aborted, true);
  const closeResult = await closePending;
  assert.equal(closeResult.action, "skipped");
  assert.equal(closeResult.reason, "session_closed");
  assert.deepEqual(closeCalls, ["catalog"]);
});

test("non-OMP host keeps output review and memory provider disabled", () => {
  const api = makeApi();
  let memoryCalls = 0;
  observeCliSession(api, "pi", {
    hostVersion: "test",
    entryMode: "cli_json",
    emit: () => {},
    assessmentFactory: () => null,
    injectReminder: true,
    outputReview: true,
    ruleCatalogProvider: () => CATALOG,
    memoryCatalogProvider: async () => {
      memoryCalls += 1;
      return { ok: true, status: "ok", records: [] };
    },
  });
  assert.equal(api.handlers.has("assistant_message"), false);
  assert.equal(memoryCalls, 0);
});
