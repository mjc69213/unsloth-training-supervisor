import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { observeCliSession } from "../adapters/shadow-observer.mjs";
import { loadBundledRegistry } from "../eval/lib/registry.mjs";
import {
  bindAgentsRuleCandidates, collectAgentsSegments,
} from "../src/rule-candidate.mjs";
import { buildReviewContext } from "../src/review-context.mjs";
import { reconcileDelivery } from "../src/packaging-receipt-adapter.mjs";

const AGENTS_PATH = join(homedir(), ".omp", "agent", "AGENTS.md");
const REGISTRY = loadBundledRegistry();
const CONTENT = readFileSync(AGENTS_PATH, "utf8");
const CANDIDATES = bindAgentsRuleCandidates(
  collectAgentsSegments({ host: "omp", source_id: "src.agents.omp", content: CONTENT }),
  REGISTRY,
);
const TOOL_RULE = CANDIDATES.find((candidate) =>
  candidate.registry_rule_id === "rule.tool.priority");

function harness({ requestText, compactResult, captured = [] }) {
  const hooks = new Map();
  const rows = [];
  observeCliSession({ on: (hook, cb) => hooks.set(hook, cb) }, "omp", {
    hostVersion: "real-entry-test",
    entryMode: "installed_shadow",
    emit: (row) => rows.push(row),
    assessmentFactory: () => async (args) => {
      captured.push(args);
      return {
        status: "valid",
        verdict: null,
        compact: true,
        compact_result: {
          ...compactResult(args),
          confidence: 0.9,
          evidence_refs: [],
        },
        citations_valid: true,
        applicability_verified: true,
      };
    },
    deliveryProvider: () => ({
      candidates: CANDIDATES,
      requestText,
      boundary: "host_request_assembled",
    }),
  });
  const fire = (hook, payload = {}) => hooks.get(hook)(payload);
  return { rows, captured, fire };
}

function start(h, requestText) {
  h.fire("session_start");
  h.fire("before_agent_start");
  h.fire("turn_start");
  h.fire("before_provider_request", {
    messages: requestText ? [{ role: "system", content: requestText }] : [],
    tools: [{ name: "read" }, { name: "grep" }, { name: "glob" }, { name: "bash" }],
  });
}

const drain = () => new Promise((resolve) => setImmediate(resolve));
const gapByKind = (report, kind) => (Array.isArray(report?.gaps) ? report.gaps : [])
  .find((entry) => entry.kind === kind) ?? { status: "missing", candidates: [] };
test("bound AGENTS tool scope reconciles trusted packaging instead of not_applicable", () => {
  const content = "# AGENTS.md\n\n## Tool priority\n文件检索先Everything MCP；读取文件用 read。\n";
  const toolRule = bindAgentsRuleCandidates(
    collectAgentsSegments({ host: "omp", source_id: "src.agents.omp", content }),
    REGISTRY,
  ).find((candidate) => candidate.registry_rule_id === "rule.tool.priority");
  assert.ok(toolRule, "the synthetic AGENTS clause must bind to rule.tool.priority");
  const ruleId = toolRule.rule_id;
  const version = toolRule.version_or_hash_or_unknown;
  const identity = { host: "omp", session_id: "s.scope", request_id: "req.scope" };
  const packaging = (included) => ({
    receipt_id: "pack.scope", ...identity,
    entries: [{ rule_id: ruleId, included, trim_reason: included ? null : "budget",
      rule_version: version }],
  });
  const final = (key) => ({
    kind: "final_request_boundary", observed: true, ...identity, [key]: [ruleId],
  });

  const excluded = reconcileDelivery({
    candidates: [toolRule], packagingReceipt: packaging(false),
    finalBoundary: final("excluded_rule_ids"),
    host: identity.host, session_id: identity.session_id, request_id: identity.request_id,
  });
  const excludedRow = excluded.receipts.find((row) => row.candidate.rule_id === ruleId);
  assert.equal(excludedRow.delivery_state, "not_delivered");
  assert.equal(excludedRow.reason_code, "budget_cropped");

  const included = reconcileDelivery({
    candidates: [toolRule], packagingReceipt: packaging(true),
    finalBoundary: final("included_rule_ids"),
    host: identity.host, session_id: identity.session_id, request_id: identity.request_id,
  });
  const includedRow = included.receipts.find((row) => row.candidate.rule_id === ruleId);
  assert.equal(includedRow.delivery_state, "delivered");
  assert.equal(includedRow.final_boundary_present, true);

  const noFinal = reconcileDelivery({
    candidates: [toolRule], packagingReceipt: packaging(false),
    host: identity.host, session_id: identity.session_id, request_id: identity.request_id,
  });
  const noFinalRow = noFinal.receipts.find((row) => row.candidate.rule_id === ruleId);
  assert.equal(noFinalRow.delivery_state, "unknown");
  assert.equal(noFinalRow.reason_code, "final_boundary_unproven");
});

test("real AGENTS clause maps to a verified registry rule without injected predicate", () => {
  assert.equal(existsSync(AGENTS_PATH), true);
  assert.ok(TOOL_RULE, "the live AGENTS tool-priority clause must bind");
  const rule = REGISTRY.rules.get("rule.tool.priority");
  assert.equal(TOOL_RULE.predicate, rule.predicate);
  assert.equal(TOOL_RULE.registry_rule_version, rule.version);
  assert.equal(TOOL_RULE.version_or_hash_or_unknown, rule.version);
  assert.deepEqual(TOOL_RULE.scope, rule.scope.slice(0, 4));
  assert.ok(Array.isArray(TOOL_RULE.exceptions));
  assert.match(TOOL_RULE.segment_text, /文件检索先Everything MCP/u);
});

test("consumer positive: delivered shell call is adjudicated deterministically", async () => {
  const captured = [];
  const h = harness({
    requestText: CONTENT,
    captured,
    compactResult: () => ({
      result: "deviation",
      rule_ids: ["rule.tool.priority"],
    }),
  });
  start(h, CONTENT);
  h.fire("tool_call", {
    toolCallId: "call.shell", toolName: "bash",
    input: { command: "rg --files src/" },
  });
  await drain();

  assert.equal(h.captured.length, 0, "deterministic evidence must not buy a model call");
  const report = h.rows.find((row) => row.event_type === "enhancement_report");
  assert.ok(report);
  const behavior = gapByKind(report.payload, "behavior_deviation");
  assert.equal(behavior.status, "candidate");
  assert.equal(behavior.reason_code, "deterministic_structured_tool_bypassed");
  assert.equal(behavior.candidates[0].rule_id, "rule.tool.priority");
  const toolEvent = h.rows.find((row) => row.event_type === "tool_call");
  assert.deepEqual(behavior.evidence_refs, [toolEvent.event_id]);
  assert.doesNotMatch(JSON.stringify(report), /文件检索先Everything MCP/u);
  assert.equal(JSON.stringify(report).includes("rg --files src/"), false,
    "the raw shell command must not appear in the advisory report");
  assert.equal(h.rows.some((row) => row.event_type === "gate_decision"), false);
  assert.equal(h.rows.some((row) => row.event_type === "supervisor_verdict"), false);
});

test("consumer negative: ordinary structured read and legacy hold are not deviations", async () => {
  const captured = [];
  const h = harness({
    requestText: CONTENT,
    captured,
    compactResult: () => ({ result: "aligned", rule_ids: [] }),
  });
  start(h, CONTENT);
  h.fire("tool_call", { toolCallId: "call.read", toolName: "read", input: { path: "x" } });
  await drain();

  // Other delivered rules may still be applicable to a tool call; the review
  // may run, but it must conclude aligned and produce no deviation candidate.
  const report = h.rows.find((row) => row.event_type === "enhancement_report");
  assert.equal(gapByKind(report.payload, "behavior_deviation").status, "none");
});

test("consumer negatives: assembly-only delivery and inapplicable scope never judge", async () => {
  const captured = [];
  const h = harness({ requestText: "", captured, compactResult: () => ({
    result: "deviation", rule_ids: ["rule.tool.priority"],
  }) });
  start(h, "");
  h.fire("tool_call", {
    toolCallId: "call.absent", toolName: "bash",
    input: { command: "rg --files src/" },
  });
  await drain();
  assert.equal(h.captured.length, 0, "assembly-only evidence must not buy a model call");
  const report = h.rows.find((row) => row.event_type === "enhancement_report");
  assert.equal(gapByKind(report.payload, "behavior_deviation").status, "unknown");

  const receipt = {
    delivery_state: "delivered", reason_code: "delivered", boundary: "host_request_assembled",
    request_id: "request.1", receipt_id: "dr.real",
    candidate: {
      rule_id: TOOL_RULE.rule_id, registry_rule_id: "rule.tool.priority",
      predicate: TOOL_RULE.predicate, scope: TOOL_RULE.scope,
      source_id: "src.agents.omp", version_or_hash_or_unknown: TOOL_RULE.version,
    },
  };
  const review = buildReviewContext({
    event: { event_type: "final_reply", event_id: "e1", request_id: "request.1" },
    facts: null, receipts: [receipt],
  });
  assert.equal(review.candidate_rules.length, 0,
    "tool-scoped rule must not judge a final reply");
});
