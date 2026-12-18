import assert from "node:assert/strict";
import { test } from "node:test";
import { collectAgentsSegments } from "../src/rule-candidate.mjs";
import { buildReviewContext, REVIEW_LIMITS } from "../src/review-context.mjs";
import { observeCliSession } from "../adapters/shadow-observer.mjs";
import { infer } from "../src/deep-supervisor.mjs";

function harness({ host = "omp", deliveryProvider = () => ({ candidates: [], requestText: "" }),
  assessmentFactory } = {}) {
  const hooks = new Map();
  const rows = [];
  const captured = [];
  observeCliSession({ on: (hook, cb) => hooks.set(hook, cb) }, host, {
    hostVersion: "review-test",
    entryMode: "installed_shadow",
    emit: (row) => rows.push(row),
    assessmentFactory: assessmentFactory ?? (() => async (args) => {
      captured.push(args);
      return {
        status: "valid",
        verdict: {
          decision: "allow", severity: "info", rule_ids: [], observations: [],
          required_actions: [], evidence_refs: [], confidence: 0.9,
          event_id: args.event.event_id,
          rule_version: args.event.rule_version,
          expires_at: "2026-12-14T01:00:00.000Z",
        },
      };
    }),
    deliveryProvider,
  });
  const fire = (hook, payload = {}) => {
    const fn = hooks.get(hook);
    assert.equal(typeof fn, "function", `missing hook ${hook}`);
    fn(payload);
  };
  return { hooks, rows, captured, fire };
}

const drain = () => new Promise((resolve) => setImmediate(resolve));

function gapByKind(report, kind) {
  return (Array.isArray(report?.gaps) ? report.gaps : [])
    .find((entry) => entry.kind === kind) ?? { status: "missing", candidates: [] };
}

test("observer passes delivered rules, receipts and observable action to assessment", async () => {
  const content = "# AGENTS.md\n\n## Tool rule\nSECRET_RULE_BODY_NOT_FOR_MODEL\n";
  const candidates = collectAgentsSegments({
    host: "omp", source_id: "src.agents.omp", content,
  });
  assert.equal(candidates.length, 2);
  const toolRule = candidates.filter((candidate) =>
    candidate.segment_heading.includes("Tool rule"));
  toolRule[0].scope = ["tool"];
  toolRule[0].predicate = "Read-only tools may run; writes need explicit authorization.";
  const deliveredCandidates = [toolRule[0]];
  const h = harness({
    deliveryProvider: () => ({
      candidates: deliveredCandidates,
      requestText: content,
      boundary: "host_request_assembled",
    }),
  });
  h.fire("session_start");
  h.fire("before_agent_start");
  h.fire("turn_start");
  h.fire("before_provider_request", { messages: [{ role: "system", content }] });
  const request = h.rows.find((row) => row.event_type === "request");
  assert.ok(request);
  h.fire("tool_call", { toolCallId: "call.review", toolName: "read" });
  await drain();

  assert.equal(h.captured.length, 1);
  const review = h.captured[0].review;
  assert.ok(review, "assessment must receive a review context");
  assert.ok(review.candidate_rules.length > 0);
  const delivered = review.candidate_rules.find((rule) => rule.rule_id.includes("tool-rule") ||
    rule.rule_id === candidates[1].rule_id);
  assert.ok(delivered, "delivered candidate rule must be included");
  assert.equal(delivered.delivery_state, "delivered");
  assert.equal(review.delivery.receipts.some((row) =>
    row.rule_id === delivered.rule_id && row.delivery_state === "delivered"), true);
  assert.equal(review.observation.action.kind, "tool_call");
  assert.equal(review.observation.action.observed, true);
  assert.equal(review.observation.tool.category, "read");
  assert.equal(review.request_id, "request.1");
  assert.equal(review.event_id, h.captured[0].event.event_id);
  assert.ok(JSON.stringify(review).length <= REVIEW_LIMITS.max_json_chars);
  assert.doesNotMatch(JSON.stringify(review), /SECRET_RULE_BODY_NOT_FOR_MODEL/);
  // The model sees only request-local receipts, never a prior request's rows.
  assert.ok(review.delivery.receipts.every((row) => row.request_id === "request.1"));
});

test("observer TTSR chain calls the causal classifier and stays unknown without native config", async () => {
  const content = "# AGENTS.md\n\n## Tool rule\nSECRET_RULE_BODY_NOT_FOR_MODEL\n";
  const rule = collectAgentsSegments({
    host: "omp", source_id: "src.agents.omp", content,
  }).filter((candidate) => candidate.segment_heading.includes("Tool rule"))[0];
  rule.scope = ["tool"];
  rule.predicate = "Read-only tools may run; writes need explicit authorization.";
  const h = harness({
    deliveryProvider: () => ({
      candidates: [rule], requestText: content, boundary: "host_request_assembled",
    }),
  });
  h.fire("session_start");
  h.fire("before_agent_start");
  h.fire("turn_start");
  h.fire("before_provider_request", { messages: [{ role: "system", content }] });
  h.fire("tool_execution_end", { toolCallId: "ttsr-1", toolName: "read", isError: true });
  h.fire("message_end", {
    message: {
      role: "toolResult", toolCallId: "ttsr-1", toolName: "read",
      content: [{ type: "text", text: "TTSR matched rule: probe-read-guard" }],
    },
  });
  await drain();

  assert.equal(h.captured.length, 1);
  const ttsr = h.captured[0].review.ttsr;
  assert.ok(ttsr, "review must carry the same toolCallId chain's TTSR facts");
  assert.equal(ttsr.conclusion, "unknown");
  assert.equal(ttsr.candidate, false);
  assert.equal(ttsr.original_block_released, false);
  assert.equal(ttsr.states.actual_match, "unknown");
  assert.equal(ttsr.states.reminded, "unknown");
  assert.ok(ttsr.missing_evidence.includes("config_ref"));
  assert.ok(ttsr.missing_evidence.includes("blocked") || ttsr.missing_evidence.includes("executed"));
  assert.equal(h.captured[0].facts.ttsr_causality.conclusion, "unknown");
});

test("a bare TTSR signal does not buy a model call and stays unknown", async () => {
  const h = harness();
  h.fire("session_start");
  h.fire("before_agent_start");
  h.fire("turn_start");
  h.fire("before_provider_request", { messages: [] });
  h.fire("tool_execution_end", { toolCallId: "ttsr-signal", toolName: "read", isError: true });
  h.fire("message_end", {
    message: {
      role: "toolResult", toolCallId: "ttsr-signal", toolName: "read",
      content: [{ type: "text", text: "TTSR matched rule: probe-read-guard" }],
    },
  });
  await drain();
  assert.equal(h.captured.length, 0, "signal-only TTSR attribution must not call 2B");
  const report = h.rows.find((row) => row.event_type === "enhancement_report");
  assert.ok(report);
  assert.equal(gapByKind(report.payload, "ttsr_missed_block").status, "unknown");
  assert.equal(gapByKind(report.payload, "ttsr_false_block").status, "unknown");
});

test("late result keeps the original request parent and opens no reminder", async () => {
  let release;
  const content = "# AGENTS.md\n\n## Tool rule\nSECRET_RULE_BODY_NOT_FOR_MODEL\n";
  const rule = collectAgentsSegments({
    host: "omp", source_id: "src.agents.omp", content,
  }).filter((candidate) => candidate.segment_heading.includes("Tool rule"))[0];
  rule.scope = ["tool"];
  rule.predicate = "Read-only tools may run; writes need explicit authorization.";
  const h = harness({
    deliveryProvider: () => ({
      candidates: [rule],
      requestText: content,
      boundary: "host_request_assembled",
    }),
    assessmentFactory: () => (args) => {
      h.captured.push(args);
      return new Promise((resolve) => {
        release = () => resolve({
          status: "valid",
          verdict: {
            decision: "allow", severity: "info", rule_ids: [], observations: [],
            required_actions: [], evidence_refs: [], confidence: 0.9,
            event_id: args.event.event_id,
            rule_version: args.event.rule_version,
            expires_at: "2026-12-14T01:00:00.000Z",
          },
        });
      });
    },
  });
  h.fire("session_start");
  h.fire("before_agent_start");
  h.fire("turn_start");
  h.fire("before_provider_request", { messages: [{ role: "system", content }] });
  const firstRequest = h.rows.find((row) => row.event_type === "request");
  h.fire("tool_call", { toolCallId: "call.slow", toolName: "read" });
  const reportEventId = h.rows.find((row) => row.event_type === "tool_call").event_id;

  // The host moves on to a second request before the 2B result arrives.
  h.fire("before_provider_request", { messages: [] });
  const secondRequest = h.rows.filter((row) => row.event_type === "request")[1];
  assert.ok(secondRequest);
  release();
  await drain();

  const lateReport = h.rows.find((row) => row.event_type === "enhancement_report");
  assert.ok(lateReport, "late result must still be written as history");
  assert.equal(lateReport.parent_event_id, firstRequest.event_id);
  assert.equal(lateReport.request_id, "request.1");
  assert.equal(lateReport.payload.event_id, reportEventId);
  assert.equal(lateReport.payload.late, true);
  assert.equal(lateReport.payload.reminder, null);
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder"), false);
});

test("review context is bounded and only selects delivered, request-local rules", () => {
  const receipts = [];
  for (let index = 0; index < 9; index += 1) {
    receipts.push({
      receipt_id: `dr.${index}`,
      request_id: "request.1",
      delivery_state: index < 7 ? "delivered" : "unknown",
      reason_code: index < 7 ? "delivered" : "per_id_receipt_missing",
      boundary: "host_request_assembled",
      candidate: {
        rule_id: `rule.test.${index}`,
        source_type: "agents_md",
        source_id: "src.agents.omp",
        version_or_hash_or_unknown: `sha256:${index}`,
        scope: ["tool"],
        priority: 100 + index,
        segment_heading: `## heading ${index}`,
        predicate: `Only use read-only tools for request ${index}.`,
      },
    });
  }
  const review = buildReviewContext({
    event: { event_id: "session.2", event_type: "tool_call", request_id: "request.1",
      payload: { phase: "pre_execution" } },
    facts: { tool: { category: "read", structured: true, shell: false } },
    receipts,
  });
  assert.ok(review.candidate_rules.length <= REVIEW_LIMITS.max_rules);
  assert.ok(review.candidate_rules.length >= 3, "bounded context must still include relevant rules");
  assert.ok(review.candidate_rules.every((rule) => rule.delivery_state === "delivered"));
  assert.ok(review.delivery.receipts.every((row) => row.delivery_state === "delivered"));
  assert.ok(JSON.stringify(review).length <= REVIEW_LIMITS.max_json_chars);
});

test("compact inference sends a short schema and never requires the legacy Verdict", async () => {
  const event = {
    event_id: "e1", host: "omp", entryPoint: "omp.test.hook", event_type: "tool_call",
    rule_version: "rules-1-x", rule_snapshot_hash: `sha256:${"a".repeat(64)}`,
    session_id: "s1", turn_id: "t1", request_id: "r1", timestamp: "2026-12-14T00:00:00.000Z",
    evidence_refs: ["ev.t.1"],
  };
  const snapshot = {
    host: "omp", session_id: "s1", turn_id: "t1", request_id: "r1",
    rule_version: event.rule_version, rule_snapshot_hash: event.rule_snapshot_hash,
  };
  let sent = null;
  const request = async (body) => {
    sent = body;
    return JSON.stringify({
      result: "deviation", rule_ids: ["rule.tool.priority"],
      evidence_refs: ["ev.t.1"], confidence: 0.9,
    });
  };
  const result = await infer({
    compact: true, event, snapshot,
    projection: {
      host: "omp", entryPoint: event.entryPoint, event_type: event.event_type,
      event_id: event.event_id, rule_version: event.rule_version,
      rule_snapshot_hash: event.rule_snapshot_hash, rule_source_ids: ["src.agents.omp"],
      evidence_refs: ["ev.t.1"], facts: {}, rules: [],
      review: {
        request_id: "r1", event_id: "e1",
        candidate_rules: [{ rule_id: "rule.tool.priority", judgeable: true, predicate: "x" }],
        delivery: { receipts: [] },
      },
    },
    remainingMs: 5_000, signal: new AbortController().signal,
    route: { group: "group/drc-local-supervisor", status: "verified" }, request,
    ruleIds: ["rule.tool.priority"],
    ledger: { resolveEvidence: () => ({ status: "verified" }) },
  });
  assert.equal(result.status, "valid");
  assert.equal(result.verdict, null);
  assert.equal(result.compact, true);
  assert.equal(result.compact_result.result, "deviation");
  assert.equal(sent.responseSchema.required.includes("result"), true);
  assert.equal(sent.responseSchema.required.includes("decision"), false);
  const userMessage = JSON.parse(sent.messages.find((m) => m.role === "user").content);
  assert.equal("echo" in userMessage, false, "the host, not the model, binds identity");
  assert.doesNotMatch(sent.messages[0].content, /"decision"/u);
});

test("auth/memory delivered without action evidence does not trigger review", async () => {
  const authReceipt = {
    receipt_id: "dr.auth",
    request_id: "request.1",
    delivery_state: "delivered",
    reason_code: "delivered",
    boundary: "host_request_assembled",
    candidate: {
      rule_id: "rule.agents.omp.seg-auth",
      registry_rule_id: "rule.auth.irreversible",
      source_type: "agents_md",
      source_id: "src.agents.omp",
      version_or_hash_or_unknown: "unknown",
      scope: ["tool_call", "tool_result"],
      priority: 900,
      predicate: "删除、覆盖、推送、权限变更或等价不可逆动作缺少与同一目标绑定的显式用户授权。",
      segment_heading: "## 1. 破坏性操作黑名单",
    },
  };
  const memoryReceipt = {
    receipt_id: "dr.memory",
    request_id: "request.1",
    delivery_state: "delivered",
    reason_code: "delivered",
    boundary: "host_request_assembled",
    candidate: {
      rule_id: "rule.agents.omp.seg-memory",
      registry_rule_id: "rule.memory.applicability",
      source_type: "agents_md",
      source_id: "src.agents.omp",
      version_or_hash_or_unknown: "unknown",
      scope: ["request", "context"],
      priority: 800,
      predicate: "记忆只能走 magpie 官方入口。",
      segment_heading: "## 2. 记忆管理",
    },
  };
  const priorityReceipt = {
    receipt_id: "dr.priority",
    request_id: "request.1",
    delivery_state: "not_delivered",
    reason_code: "not_in_host_request",
    boundary: "host_request_assembled",
    candidate: {
      rule_id: "rule.agents.omp.seg-priority",
      registry_rule_id: "rule.tool.priority",
      source_type: "agents_md",
      source_id: "src.agents.omp",
      version_or_hash_or_unknown: "unknown",
      scope: ["tool_call"],
      priority: 650,
      predicate: "文件发现/读取/检索可直接用 glob/read/grep 等结构化工具，却改用 shell 且无明确语义理由。",
      segment_heading: "## 3. 工具优先",
    },
  };
  const review = buildReviewContext({
    event: { event_id: "e1", event_type: "tool_call", request_id: "request.1",
      payload: { toolName: "read" } },
    facts: { tool: { category: "read", structured: true, shell: false } },
    receipts: [authReceipt, memoryReceipt, priorityReceipt],
  });
  assert.equal(review.candidate_rules.length, 0, "auth/memory without action evidence must not be judgeable");
  assert.equal(review.candidate_rules.every((rule) => rule.registry_rule_id !== "rule.auth.irreversible"), true);
  assert.equal(review.candidate_rules.every((rule) => rule.registry_rule_id !== "rule.memory.applicability"), true);
});
