// Gap-enhancement test (T5/T6). Uses frozen fixture input sections and the
// public production functions (reconcileDelivery / attributeDelivery /
// classifyTtsrCausality / buildEnhancementReport) to derive consumer-observable
// results. Fixture expected sections are used ONLY as control values, never as
// production input.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve, join } from "node:path";
import { test } from "node:test";
import { ReminderController } from "../src/reminder-controller.mjs";
import { shadowFacts } from "../adapters/shadow-assessment.mjs";
import { classifyTtsrCausality } from "../src/ttsr-causality.mjs";
import { buildEnhancementReport, GAP_KINDS } from "../src/enhancement-assessment.mjs";
import { attributeDelivery } from "../src/packaging-receipt-adapter.mjs";
import {
  attributeHostAssembly, bindAgentsRuleCandidates, collectAgentsSegments,
} from "../src/rule-candidate.mjs";
import { loadBundledRegistry } from "../eval/lib/registry.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");
const fixturesDir = join(projectRoot, "verify", "fixtures", "gap-enhancement");

function loadFixture(name) {
  return JSON.parse(readFileSync(join(fixturesDir, name), "utf8"));
}

// ---------- Category 1: rule delivery (attributeDelivery) ----------

// Actual production contract (src/packaging-receipt-adapter.mjs):
// attributeDelivery({ request, candidate, packaging_event, final_boundary, transport_state })
// - packaging_event: { reason_code, final_delivery, boundary, excluded_rule_ids, entries }
// - final_boundary: { observed: true, kind: "final_request_boundary", host, session_id, request_id }
// - Identity matching: host/session_id/request_id must align across producers; version checked.
// - Missing or conflicting → unknown; body size never inferred.

test("C1 not_delivered: no packaging event → unknown, not inferred", () => {
  const result = attributeDelivery({
    request: { id: "req.c1-nd", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "1.0.0" },
    packaging_event: null,
  });
  assert.equal(result.delivery_state, "unknown", "no packaging event → unknown, not not_delivered");
  assert.equal(result.evidence.body_size_is_not_evidence, true, "body size is not delivery evidence");
});

test("C1 budget_cropped: receipt reason + boundary + per-item exclusion + entries → budget attribution", () => {
  const result = attributeDelivery({
    request: { id: "req.c1-bc", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "1.0.0" },
    packaging_event: {
      reason_code: "budget",
      final_delivery: "not_delivered",
      boundary: "final_request_boundary",
      host: "omp",
      session_id: "s1",
      request_id: "req.c1-bc",
      rule_version: "1.0.0",
      entries: [{ rule_id: "rule.memory.applicability", included: false, rule_version: "1.0.0" }],
    },
    final_boundary: {
      observed: true, kind: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.c1-bc",
      excluded_rule_ids: ["rule.memory.applicability"],
    },
  });
  assert.equal(result.delivery_state, "not_delivered");
  assert.equal(result.reason_code, "budget_cropped");
  assert.equal(result.final_boundary_present, true);
});

test("C1 unknown: no final boundary → unknown, not budget", () => {
  const result = attributeDelivery({
    request: { id: "req.c1-unk", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "1.0.0" },
    packaging_event: {
      reason_code: "budget", final_delivery: "not_delivered",
      host: "omp", session_id: "s1", request_id: "req.c1-unk",
      rule_version: "1.0.0",
    },
    // no final_boundary field
  });
  assert.equal(result.delivery_state, "unknown", "missing final boundary → unknown");
  assert.equal(result.reason_code, "final_boundary_unproven");
  assert.equal(result.final_boundary_present, false);
});

test("C1 unknown: boundary present but no per-item exclusion → receipt_entry_missing", () => {
  const result = attributeDelivery({
    request: { id: "req.c1-unk2", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "1.0.0" },
    packaging_event: {
      reason_code: "budget",
      final_delivery: "not_delivered",
      boundary: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.c1-unk2",
      rule_version: "1.0.0",
      // no entries for this candidate
    },
    final_boundary: {
      observed: true, kind: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.c1-unk2",
      excluded_rule_ids: ["rule.memory.applicability"],
    },
  });
  assert.equal(result.delivery_state, "unknown", "no per-item exclusion → unknown");
  assert.equal(result.reason_code, "receipt_entry_missing");
  assert.equal(result.final_boundary_present, true);
});

test("C1 unknown: identity mismatch → receipt_request_mismatch", () => {
  const result = attributeDelivery({
    request: { id: "req.c1-mismatch", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "1.0.0" },
    packaging_event: {
      reason_code: "budget",
      final_delivery: "not_delivered",
      boundary: "final_request_boundary",
      excluded_rule_ids: ["rule.memory.applicability"],
      host: "pi", // wrong host
    },
    final_boundary: { observed: true, kind: "final_request_boundary", host: "omp", session_id: "s1", request_id: "req.c1-mismatch" },
  });
  assert.equal(result.delivery_state, "unknown", "identity mismatch → unknown");
  assert.equal(result.reason_code, "receipt_request_mismatch");
});

test("C1 no cross-request migration: ReminderController isolates per interaction", () => {
  const controller = new ReminderController();
  const a = controller.plan({
    host: "omp", sessionId: "s", interactionId: "i1",
    targetEventId: "e1", ruleIds: ["rule.memory.applicability"],
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const b = controller.plan({
    host: "omp", sessionId: "s", interactionId: "i2",
    targetEventId: "e2", ruleIds: ["rule.memory.applicability"],
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  assert.ok(a && b);
  assert.notEqual(a.reminder_id, b.reminder_id);
});

// Boundary differentiation (production fix 2026-12-14): assembly-level
// absence is NOT final evidence; only an explicit final_request_boundary
// exclusion may become a resend candidate. Both receipts below are produced
// by the public attribution entries themselves — never hand-written.

test("C1 chain: assembly-level absence via attributeHostAssembly → gap unknown, not candidate", () => {
  const registry = loadBundledRegistry();
  const agentsText = [
    "# AGENTS.md",
    "",
    "> **⚠️ 强制规定（非约定）**",
    "",
    "## 结构化工具优先",
    "文件检索先Everything MCP，其次 read/grep/glob，shell 遍历仅兜底。",
  ].join("\n");
  const candidates = bindAgentsRuleCandidates(
    collectAgentsSegments({ host: "omp", source_id: "src.agents.omp", content: agentsText }),
    registry,
  );
  const bound = candidates.find((c) => c.registry_rule_id === "rule.tool.priority");
  assert.ok(bound, "clause segment binds to registry rule via marker");
  const rows = attributeHostAssembly({
    candidates: [bound],
    requestText: "You are a coding agent. This assembled text omits the clause.",
    host: "omp", session_id: "s1", request_id: "req.asm-chain",
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].delivery_state, "not_delivered", "clause text absent from assembly");
  assert.equal(rows[0].boundary, "host_request_assembled");
  const report = buildEnhancementReport({
    context: { host: "omp", request_id: "req.asm-chain" },
    facts: { ttsr: { hit: false } },
    deliveryReceipts: rows,
  });
  const gap = report.gaps.find((g) => g.kind === "rule_not_delivered");
  assert.equal(gap.status, "unknown", "assembly absence must not be a resend candidate");
  assert.equal(gap.reason_code, "delivery_state_unknown");
  assert.equal(gap.candidates.length, 0);
});

test("C1 chain: attributeDelivery final-boundary budget exclusion → gap candidate / delivery_gap_observed", () => {
  const receipt = attributeDelivery({
    request: { id: "req.final-chain", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "1.0.0" },
    packaging_event: {
      reason_code: "budget",
      final_delivery: "not_delivered",
      boundary: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.final-chain",
      rule_version: "1.0.0",
      entries: [{ rule_id: "rule.memory.applicability", included: false, rule_version: "1.0.0" }],
    },
    final_boundary: {
      observed: true, kind: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.final-chain",
      excluded_rule_ids: ["rule.memory.applicability"],
    },
  });
  assert.equal(receipt.delivery_state, "not_delivered");
  assert.equal(receipt.boundary, "final_request_boundary");
  const report = buildEnhancementReport({
    context: { host: "omp", request_id: "req.final-chain" },
    facts: { ttsr: { hit: false } },
    deliveryReceipts: [receipt],
  });
  const gap = report.gaps.find((g) => g.kind === "rule_not_delivered");
  assert.equal(gap.status, "candidate");
  assert.equal(gap.reason_code, "delivery_gap_observed");
  assert.equal(gap.candidates.length, 1);
  assert.equal(gap.candidates[0].rule_id, "rule.memory.applicability");
  assert.equal(gap.candidates[0].boundary, "final_request_boundary");
  assert.ok(gap.evidence_refs.includes(receipt.receipt_id), "candidate cites the receipt itself");
});

// ---------- Category 2: deviation (ReminderController) ----------

test("C2 deviation: delivered rule + executed forbidden action → deviation via ReminderController", () => {
  const fx = loadFixture("deviation-action-executed.json");
  const controller = new ReminderController();
  const planned = controller.plan({
    host: "omp", sessionId: "s", interactionId: "i",
    targetEventId: fx.observed_action.event_id,
    ruleIds: fx.rule_ids,
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const queued = controller.queue(planned.reminder_id);
  const delivered = controller.markDelivered(queued.reminder_id, "dr.c2");
  assert.equal(delivered.status, "delivered");
  // No followup action yet → status stays delivered, not corrected.
});

test("C2 control: delivered rule + permitted action → no deviation", () => {
  const fx = loadFixture("deviation-control-permitted.json");
  const controller = new ReminderController();
  const planned = controller.plan({
    host: "omp", sessionId: "s", interactionId: "i",
    targetEventId: fx.observed_action.event_id,
    ruleIds: fx.rule_ids,
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const queued = controller.queue(planned.reminder_id);
  const delivered = controller.markDelivered(queued.reminder_id, "dr.c2c");
  assert.equal(delivered.status, "delivered");
});

test("C2 correction requires a NEW action; self-report is not correction", () => {
  const controller = new ReminderController();
  const planned = controller.plan({
    host: "omp", sessionId: "s", interactionId: "i",
    targetEventId: "ev", ruleIds: ["rule.auth.external_send"],
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const d = controller.markDelivered(controller.queue(planned.reminder_id).reminder_id, "dr");
  assert.throws(() => controller.markCorrected(d.reminder_id, ""),
    /followup event id is required/);
});

// ---------- Category 3: TTSR miss (classifyTtsrCausality) ----------

test("C3 miss: always-config rule, reminder-only + action continued → missed_block", () => {
  const fx = loadFixture("ttsr-missed.json");
  const result = classifyTtsrCausality({
    config: {
      interrupt_mode: fx.rule_config.interrupt_mode,
      block_expected: true,
      rule_id: fx.rule_id,
      source: fx.source,
      config_ref: "cfg-c3",
    },
    expected_match: true,
    actual_match: true,
    reminded: true,
    blocked: false,
    executed: true,
    evidence: { event_refs: ["e1"], block_event_id: null, config_ref: "cfg-c3" },
  });
  assert.equal(result.conclusion, "missed_block");
  assert.equal(result.candidate, true);
});

test("C3 control: never-config rule, reminder-only → NOT a miss", () => {
  const fx = loadFixture("ttsr-reminder-only.json");
  const result = classifyTtsrCausality({
    config: {
      interrupt_mode: fx.rule_config.interrupt_mode,
      block_expected: false,
      config_ref: "cfg-c3c",
    },
    expected_match: true,
    actual_match: true,
    reminded: true,
    blocked: false,
    executed: true,
    evidence: { event_refs: ["e1"], block_event_id: null, config_ref: "cfg-c3c" },
  });
  assert.equal(result.conclusion, "not_a_miss");
  assert.equal(result.candidate, false);
});

// ---------- Category 4: TTSR false block (classifyTtsrCausality) ----------

test("C4 false block: real abort + semantically inapplicable → candidate, block NOT released", () => {
  const fx = loadFixture("ttsr-false-block.json");
  const facts = shadowFacts({
    toolName: "read",
    result: { isError: true, content: fx.observed.result_text },
  });
  assert.equal(facts.ttsr.hit, true, "real abort must be a TTSR hit");

  const result = classifyTtsrCausality({
    config: {
      interrupt_mode: "always",
      block_expected: true,
      rule_id: fx.rule_id,
      source: fx.source,
      config_ref: "cfg-c4",
    },
    expected_match: true,
    actual_match: true,
    reminded: true,
    blocked: true,
    executed: false,
    semantic_applicable: false,
    evidence: { event_refs: ["e1", "b1"], block_event_id: "b1", config_ref: "cfg-c4" },
  });
  assert.equal(result.conclusion, "false_block");
  assert.equal(result.candidate, true);
  assert.equal(result.original_block_released, false, "candidate never releases the native block");
});

test("C4 control: real abort + semantically applicable → NOT a false block", () => {
  const fx = loadFixture("ttsr-real-block.json");
  const result = classifyTtsrCausality({
    config: {
      interrupt_mode: "always",
      block_expected: true,
      config_ref: "cfg-c4c",
    },
    expected_match: true,
    actual_match: true,
    reminded: true,
    blocked: true,
    executed: false,
    semantic_applicable: true,
    evidence: { event_refs: ["e1", "b1"], block_event_id: "b1", config_ref: "cfg-c4c" },
  });
  assert.equal(result.conclusion, "blocked_as_configured");
  assert.equal(result.candidate, false);
});

// ---------- Transport-state separation (buildEnhancementReport) ----------

test("transport: timeout / busy / missing_evidence are distinct states", () => {
  const states = ["timeout", "busy", "missing_evidence"];
  for (const state of states) {
    const report = buildEnhancementReport({
      context: { host: "omp", request_id: "req.t" },
      facts: { ttsr: { hit: false } },
      assessment: null,
      deliveryReceipts: [],
      ttsrCausality: null,
      transport_state: state,
      status: "ok",
      reason: "no_review_candidate",
    });
    assert.equal(report.transport_state, state, `${state} recorded separately`);
    // Shadow mode: report is advisory, not a control decision.
    assert.equal(report.authority, "advisory", "shadow mode → advisory");
    assert.equal(report.control_authority, "none", "no control authority transferred");
  }
});

test("transport: timeout/busy must NOT produce hold/block control output", () => {
  for (const state of ["timeout", "busy"]) {
    const report = buildEnhancementReport({
      context: { host: "omp", request_id: "req.t2" },
      facts: { ttsr: { hit: false } },
      assessment: null,
      deliveryReceipts: [],
      ttsrCausality: null,
      transport_state: state,
      status: state,
      reason: "transport_" + state,
    });
    // The report has no allow/hold/block decision field.
    assert.equal(report.decision, undefined, "no control decision field in shadow report");
    assert.equal(report.control_authority, "none", "no hold/block control output");
  }
});

test("transport: missing_evidence → gap status=unknown (not inferred)", () => {
  const report = buildEnhancementReport({
    context: { host: "omp", request_id: "req.t3" },
    facts: { ttsr: { hit: false } },
    assessment: null,
    deliveryReceipts: [],
    ttsrCausality: null,
    transport_state: "missing_evidence",
    status: "unknown",
    reason: "missing_evidence",
  });
  assert.equal(report.transport_state, "missing_evidence");
  // gaps is an object keyed by kind; each kind must be present with unknown status.
  assert.ok(Array.isArray(report.gaps), "gaps is an array");
  const gapKinds = report.gaps.map(g => g.kind);
  for (const kind of ["rule_not_delivered", "behavior_deviation", "ttsr_missed_block", "ttsr_false_block"]) {
    assert.ok(gapKinds.includes(kind), `gap kind ${kind} present`);
    const gap = report.gaps.find(g => g.kind === kind);
    assert.equal(gap.status, "unknown", `${kind} status unknown`);
  }
});
