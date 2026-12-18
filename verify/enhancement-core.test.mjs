// Production-side tests for the enhanced 2B supervisor core (good/T2 owner).
// These are intentionally written before the implementation: the first run is
// RED because the modules do not exist yet. Peer contracts in
// rule-candidates/rule-delivery/deviation-ttsr/gap-enhancement remain frozen
// and are not touched here.

import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { observeCliSession } from "../adapters/shadow-observer.mjs";
import { shadowFacts } from "../adapters/shadow-assessment.mjs";
import {
  EVIDENCE_STATES, createRuleCandidate, classifyEvidence,
  collectAgentsSegments, collectMagpieMemoryCandidates, mergeRuleCandidates,
  attributeHostAssembly,
} from "../src/rule-candidate.mjs";
import {
  attributeDelivery, reconcileDelivery, validateReceipt,
} from "../src/packaging-receipt-adapter.mjs";
import { classifyTtsrCausality } from "../src/ttsr-causality.mjs";
import { buildEnhancementReport } from "../src/enhancement-assessment.mjs";
import { EnhancementController } from "../src/enhancement-controller.mjs";
import { SharedCapacity } from "../src/shared-capacity.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");
const workerPath = join(projectRoot, "verify", "probes", "shared-capacity-worker.mjs");
const candidateArtifact = join(projectRoot, "spec", "rule-candidates.jsonl");
const receiptSchemaPath = join(projectRoot, "spec", "rule-delivery-receipt.schema.json");

const drain = () => new Promise((r) => setImmediate(r));

function receipt(overrides = {}) {
  return {
    schema_version: "1.0",
    receipt_id: "dr.test",
    host: "omp",
    session_id: "s1",
    request_id: "request.1",
    event_id: "e1",
    delivery_state: "delivered",
    reason_code: "delivered",
    boundary: "final_request_boundary",
    final_boundary_present: true,
    packaging_receipt: { reason: null, producer: "packaging" },
    transport_state: "ok",
    candidate: { rule_id: "rule.x", source_id: "src.x", version_or_hash_or_unknown: "unknown" },
    ...overrides,
  };
}

test("RED gate: new modules exist", () => {
  for (const file of [
    "src/rule-candidate.mjs",
    "src/packaging-receipt-adapter.mjs",
    "src/ttsr-causality.mjs",
    "src/enhancement-assessment.mjs",
    "src/enhancement-controller.mjs",
    "src/shared-capacity.mjs",
    "spec/rule-delivery-receipt.schema.json",
  ]) {
    assert.ok(existsSync(join(projectRoot, file)), `missing ${file}`);
  }
});

test("candidate evidence states stay distinct; only final boundary may claim delivery", () => {
  assert.deepEqual(EVIDENCE_STATES, [
    "disk_exists", "memory_query_hit", "wrapper_marker_present",
    "abstract_summary_only", "host_request_assembled", "full_request_boundary",
  ]);
  const disk = classifyEvidence({ disk_exists: true });
  const marker = classifyEvidence({ wrapper_marker_present: true });
  const summary = classifyEvidence({ abstract_summary_only: true });
  const host = classifyEvidence({ host_request_assembled: true });
  const final = classifyEvidence({ full_request_boundary: true });
  assert.equal(disk.state, "disk_exists");
  assert.equal(marker.state, "wrapper_marker_present");
  assert.equal(summary.state, "abstract_summary_only");
  assert.equal(host.state, "host_request_assembled");
  assert.equal(final.state, "full_request_boundary");
  for (const state of [disk, marker, summary, host]) {
    assert.equal(state.delivery_eligible, false, `${state.state} must not promote to delivered`);
  }
  assert.equal(final.delivery_eligible, true);

  const cand = createRuleCandidate({
    rule_id: "rule.magpie.m_5802ca0a7ea6",
    source: { source_id: "src.magpie.memories", source_kind: "magpie_memory" },
    source_version: "2026-11-30T00:00:00.000Z",
    scope: ["request"],
    priority: 500,
    exceptions: ["exception.human_override"],
    linkage: { host: "omp", session_id: "s1", request_id: "request.1", event_id: "e1" },
    evidence: { memory_query_hit: true },
  });
  assert.equal(cand.per_request_delivery, "unknown");
  assert.equal(cand.version_or_hash_or_unknown, "2026-11-30T00:00:00.000Z");
  assert.equal(cand.exception_ref, "exception.human_override");
  assert.match(cand.candidate_id, /^cand\.[a-f0-9]{16}$/);
  assert.equal(cand.evidence_state, "memory_query_hit");
});

test("AGENTS segments are per-segment hashed candidates with unknown per-request delivery", () => {
  const content = [
    "# AGENTS.md",
    "",
    "> **⚠️ 强制规定（非约定）**：本文档是强制规定。",
    "",
    "## 第一节",
    "",
    "规则甲：必须使用 read 工具。",
    "",
    "## 第二节",
    "",
    "规则乙：不得重放工具。",
    "",
  ].join("\n");
  const rows = collectAgentsSegments({ host: "omp", source_id: "src.agents.omp", content });
  assert.equal(rows.length, 3, "preamble plus two sections");
  for (const row of rows) {
    assert.equal(row.source_type, "agents_md");
    assert.equal(row.per_request_delivery, "unknown");
    assert.match(row.version_or_hash_or_unknown, /^sha256:[a-f0-9]{64}$/);
    assert.equal(row.evidence_state, "disk_exists");
    assert.ok(row.segment_text, "collector retains exact text for host assembly matching");
  }
  const merged = mergeRuleCandidates([
    ...rows,
    { ...rows[1], candidate_id: "cand.other" },
  ]);
  assert.equal(merged.length, rows.length, "same segment dedupes");
  assert.ok(merged.every((row) => row.per_request_delivery === "unknown"));
});

test("host assembly boundary matches exact segment text and never upgrades a Magpie wrapper", () => {
  const content = "# AGENTS.md\n\n## 第一节\n\n规则甲：必须使用 read 工具。\n\n## 第二节\n\n规则乙：不得重放工具。\n";
  const rows = collectAgentsSegments({ host: "omp", source_id: "src.agents.omp", content });
  const requestText = `system prompt\n${content}`;
  const results = attributeHostAssembly({
    candidates: rows,
    requestText,
    host: "omp",
    request_id: "request.1",
    boundary: "host_request_assembled",
  });
  const first = results.find((r) => r.candidate.rule_id.includes(rows[1].candidate_id.slice(-8)) || r.candidate.segment_heading === "## 第一节");
  // All three segments appear verbatim, so each is delivered at the host
  // assembly boundary (not at the final packaging boundary).
  assert.equal(results.length, 3);
  for (const row of results) {
    assert.equal(row.delivery_state, "delivered");
    assert.equal(row.boundary, "host_request_assembled");
    assert.equal(row.reason_code, "delivered");
    assert.equal(row.request_id, "request.1");
    assert.equal(row.final_boundary_present, false);
  }

  const stripped = attributeHostAssembly({
    candidates: rows,
    requestText: "plain host request without agent rules",
    host: "omp", request_id: "request.2", boundary: "host_request_assembled",
  });
  for (const row of stripped) {
    assert.equal(row.delivery_state, "not_delivered");
    assert.equal(row.reason_code, "not_in_host_request");
  }

  const magpie = createRuleCandidate({
    rule_id: "rule.magpie.block",
    source: { source_id: "src.magpie.block", source_kind: "magpie_block" },
    scope: ["request"], priority: 400,
    evidence: { wrapper_marker_present: true },
  });
  const magpieResult = attributeHostAssembly({
    candidates: [magpie], requestText: "<!-- magpie:begin -->x<!-- magpie:end -->",
    host: "omp", request_id: "request.3", boundary: "host_request_assembled",
  });
  assert.equal(magpieResult[0].delivery_state, "unknown",
    "a wrapper marker never proves per-id delivery");
  assert.equal(magpieResult[0].reason_code, "per_id_receipt_missing");
});

test("packaging receipt: body size alone never attributes budget cropping", () => {
  const plain = attributeDelivery({
    request: { id: "req.x", body_bytes: 100_000 },
    packaging_event: null,
  });
  assert.equal(plain.delivery_state, "unknown");
  assert.equal(plain.reason_code, "unknown");
  assert.equal(plain.boundary, "none");
  assert.equal(plain.final_boundary_present, false);
  assert.ok(plain.receipt_id);

  const busy = attributeDelivery({
    request: { id: "req.busy", host: "omp", session_id: "s-busy" },
    packaging_event: {
      reason_code: null, final_delivery: "delivered", host: "omp",
      session_id: "s-busy", request_id: "req.busy",
      entries: [{ rule_id: "rule.unknown", included: true }],
    },
    final_boundary: {
      kind: "final_request_boundary", observed: true, host: "omp",
      session_id: "s-busy", request_id: "req.busy", included_rule_ids: ["rule.unknown"],
    },
    transport_state: "busy",
  });
  assert.equal(busy.delivery_state, "delivered");
  assert.equal(busy.transport_state, "busy");
  assert.notEqual(busy.reason_code, "budget_cropped");
});

test("attributeDelivery: budget needs a final boundary and per-item exclusion", () => {
  const candidate = { rule_id: "rule.memory.applicability", source_id: "src.magpie",
    version_or_hash_or_unknown: "rules-1-x" };
  const noBoundary = attributeDelivery({
    request: { id: "req.no-boundary", host: "omp", session_id: "s-no-boundary" }, candidate,
    packaging_event: {
      reason_code: "budget", final_delivery: "not_delivered", host: "omp",
      session_id: "s-no-boundary", request_id: "req.no-boundary",
      rule_version: "rules-1-x",
    },
  });
  assert.equal(noBoundary.delivery_state, "unknown");
  assert.equal(noBoundary.reason_code, "final_boundary_unproven");

  const noEntry = attributeDelivery({
    request: { id: "req.no-entry", host: "omp", session_id: "s-no-entry" }, candidate,
    packaging_event: {
      reason_code: "budget", final_delivery: "not_delivered",
      boundary: "final_request_boundary", host: "omp",
      session_id: "s-no-entry", request_id: "req.no-entry",
      rule_version: "rules-1-x",
    },
    final_boundary: {
      kind: "final_request_boundary", observed: true, host: "omp",
      session_id: "s-no-entry", request_id: "req.no-entry",
      excluded_rule_ids: [candidate.rule_id],
    },
  });
  assert.equal(noEntry.delivery_state, "unknown");
  assert.equal(noEntry.reason_code, "receipt_entry_missing");

  const proven = attributeDelivery({
    request: { id: "req.proven", host: "omp", session_id: "s-proven" }, candidate,
    packaging_event: {
      reason_code: "budget", final_delivery: "not_delivered",
      boundary: "final_request_boundary", host: "omp", session_id: "s-proven",
      request_id: "req.proven", excluded_rule_ids: [candidate.rule_id],
      entries: [{ rule_id: candidate.rule_id, included: false, trim_reason: "budget",
        rule_version: "rules-1-x" }],
    },
    final_boundary: {
      kind: "final_request_boundary", observed: true, host: "omp",
      session_id: "s-proven", request_id: "req.proven", excluded_rule_ids: [candidate.rule_id],
    },
  });
  assert.equal(proven.delivery_state, "not_delivered");
  assert.equal(proven.reason_code, "budget_cropped");
  assert.equal(validateReceipt(proven).ok, true);
});

test("reconcileDelivery: explicit receipt reason plus final exclusion yields budget_cropped", () => {
  const candidates = [
    createRuleCandidate({
      rule_id: "rule.agents.omp.seg-a", source: { source_id: "src.agents.omp", source_kind: "agents_md" },
      scope: ["request"], priority: 800, evidence: { disk_exists: true },
      linkage: { host: "omp", session_id: "s1", request_id: "request.1" },
    }),
    createRuleCandidate({
      rule_id: "rule.magpie.m_5802ca0a7ea6", source: { source_id: "src.magpie.memories", source_kind: "magpie_memory" },
      scope: ["request"], priority: 500, evidence: { memory_query_hit: true },
      linkage: { host: "omp", session_id: "s1", request_id: "request.1" },
    }),
  ];
  const packagingReceipt = {
    receipt_id: "pkg.1", host: "omp", session_id: "s1", request_id: "request.1",
    entries: [
      { rule_id: "rule.agents.omp.seg-a", included: false, trim_reason: "budget" },
      { rule_id: "rule.magpie.m_5802ca0a7ea6", included: false, trim_reason: "compaction" },
    ],
  };
  const finalBoundary = {
    kind: "final_request_boundary", observed: true, host: "omp", session_id: "s1",
    request_id: "request.1", producer: "packaging", excluded_rule_ids: [
      "rule.agents.omp.seg-a", "rule.magpie.m_5802ca0a7ea6",
    ],
  };
  const result = reconcileDelivery({
    candidates, packagingReceipt, finalBoundary, host: "omp", session_id: "s1",
    request_id: "request.1", event_id: "e1", transport_state: "ok",
  });
  const agents = result.receipts.find((r) => r.candidate.rule_id === "rule.agents.omp.seg-a");
  const memory = result.receipts.find((r) => r.candidate.rule_id === "rule.magpie.m_5802ca0a7ea6");
  assert.equal(agents.delivery_state, "not_delivered");
  assert.equal(agents.reason_code, "budget_cropped");
  assert.equal(memory.delivery_state, "not_delivered");
  assert.equal(memory.reason_code, "compressed_cropped");
  assert.equal(result.final_boundary_present, true);
  assert.equal(result.receipts.length, 2);
  assert.ok(result.receipts.every((r) => r.request_id === "request.1"));

  const missingFinal = reconcileDelivery({
    candidates, packagingReceipt, finalBoundary: null,
    host: "omp", session_id: "s1", request_id: "request.1", event_id: "e1",
  });
  assert.equal(missingFinal.receipts[0].delivery_state, "unknown");
  assert.equal(missingFinal.receipts[0].reason_code, "final_boundary_unproven");
  assert.equal(missingFinal.final_boundary_present, false);

  const conflict = reconcileDelivery({
    candidates,
    packagingReceipt: {
      ...packagingReceipt,
      entries: [{ rule_id: "rule.agents.omp.seg-a", included: true, trim_reason: null }],
    },
    finalBoundary: { ...finalBoundary, excluded_rule_ids: ["rule.agents.omp.seg-a"] },
    host: "omp", session_id: "s1", request_id: "request.1", event_id: "e1",
  });
  const conflicted = conflict.receipts.find((r) => r.candidate.rule_id === "rule.agents.omp.seg-a");
  assert.equal(conflicted.delivery_state, "unknown");
  assert.equal(conflicted.reason_code, "receipt_boundary_conflict");

  const otherRequest = reconcileDelivery({
    candidates, packagingReceipt, finalBoundary,
    host: "omp", session_id: "s1", request_id: "request.2", event_id: "e2",
  });
  assert.ok(otherRequest.receipts.every((r) => r.delivery_state === "unknown"));
  assert.ok(otherRequest.receipts.every((r) => r.reason_code === "receipt_request_mismatch"));
});

test("receipt identity: missing host or session is not a wildcard", () => {
  const candidate = { rule_id: "rule.memory.applicability", source_id: "src.magpie" };
  const base = {
    request: { id: "req.identity", host: "omp", session_id: "s-identity" },
    candidate,
    packaging_event: { reason_code: null, final_delivery: "delivered",
      host: "omp", session_id: "s-identity", request_id: "req.identity",
      entries: [{ rule_id: candidate.rule_id, included: true }] },
    final_boundary: { kind: "final_request_boundary", observed: true,
      host: "omp", session_id: "s-identity", request_id: "req.identity",
      included_rule_ids: [candidate.rule_id] },
  };
  const control = attributeDelivery(base);
  assert.equal(control.delivery_state, "delivered");

  const missingHost = attributeDelivery({
    ...base, packaging_event: { ...base.packaging_event, host: undefined },
  });
  assert.equal(missingHost.delivery_state, "unknown");
  assert.equal(missingHost.reason_code, "receipt_request_mismatch");

  const missingFinalSession = attributeDelivery({
    ...base, final_boundary: { ...base.final_boundary, session_id: undefined },
  });
  assert.equal(missingFinalSession.delivery_state, "unknown");
  assert.equal(missingFinalSession.reason_code, "receipt_request_mismatch");

  const reconciled = reconcileDelivery({
    candidates: [createRuleCandidate({
      rule_id: candidate.rule_id,
      source: { source_id: candidate.source_id, source_kind: "magpie_rule" },
      scope: ["request"], evidence: { wrapper_marker_present: true },
    })],
    packagingReceipt: { receipt_id: "pkg.identity", host: "omp",
      request_id: "req.identity", entries: [{ rule_id: candidate.rule_id, included: true }] },
    finalBoundary: { kind: "final_request_boundary", observed: true, host: "omp",
      session_id: "s-identity", request_id: "req.identity",
      included_rule_ids: [candidate.rule_id] },
    host: "omp", session_id: "s-identity", request_id: "req.identity", event_id: "ev.identity",
  });
  assert.equal(reconciled.receipts[0].delivery_state, "unknown");
  assert.equal(reconciled.receipts[0].reason_code, "receipt_request_mismatch");
});

test("receipt schema guards: budget needs reason + not_delivered; missing boundary forces unknown", () => {
  const schema = JSON.parse(readFileSync(receiptSchemaPath, "utf8"));
  const budgetGuard = schema.allOf.find((r) => r.if?.properties?.reason_code?.const === "budget_cropped");
  assert.ok(budgetGuard);
  const unknownGuard = schema.allOf.find((r) => r.if?.properties?.final_boundary_present?.const === false);
  assert.ok(unknownGuard);

  assert.equal(validateReceipt(receipt()).ok, true);
  const budgetOk = receipt({
    delivery_state: "not_delivered", reason_code: "budget_cropped", boundary: "final_request_boundary",
    packaging_receipt: { reason: "budget", producer: "packaging" },
  });
  assert.equal(validateReceipt(budgetOk).ok, true);
  const budgetBad = receipt({
    delivery_state: "not_delivered", reason_code: "budget_cropped",
    packaging_receipt: { reason: null, producer: "packaging" },
  });
  assert.equal(validateReceipt(budgetBad).ok, false);
  const deliveredBudget = receipt({ reason_code: "budget_cropped", delivery_state: "delivered" });
  assert.equal(validateReceipt(deliveredBudget).ok, false);
  const noBoundary = receipt({
    final_boundary_present: false, boundary: "none", delivery_state: "unknown",
    reason_code: "unknown",
  });
  assert.equal(validateReceipt(noBoundary).ok, true, "unknown without final boundary is valid");
  const deliveredNoBoundary = receipt({ final_boundary_present: false, boundary: "none", delivery_state: "delivered" });
  assert.equal(validateReceipt(deliveredNoBoundary).ok, false);
});

test("TTSR causality: miss needs should-block + continued execution; false block needs real block", () => {
  const miss = classifyTtsrCausality({
    config: { interrupt_mode: "always", source: "native-omp", rule_id: "rule.ttsr.shell" },
    expected_match: true, actual_match: true, reminded: true,
    blocked: false, executed: true,
    evidence: { config_ref: "cfg:ttsr", event_refs: ["e1", "e2"] },
  });
  assert.equal(miss.conclusion, "missed_block");
  assert.equal(miss.original_block_released, false);
  assert.equal(miss.missing_evidence.length, 0);

  const reminderOnly = classifyTtsrCausality({
    config: { interrupt_mode: "never", source: "native-omp", rule_id: "rule.ttsr.shell" },
    expected_match: true, actual_match: true, reminded: true,
    blocked: false, executed: true, evidence: { config_ref: "cfg:ttsr", event_refs: ["e1"] },
  });
  assert.equal(reminderOnly.conclusion, "not_a_miss");

  // Rule clearly should block, matcher did not fire, action continued.
  const notApplied = classifyTtsrCausality({
    config: { interrupt_mode: "always", source: "native-omp", rule_id: "rule.ttsr.shell" },
    expected_match: true, actual_match: false, reminded: false,
    blocked: false, executed: true,
    evidence: { config_ref: "cfg:ttsr", event_refs: ["e1", "e2"] },
  });
  assert.equal(notApplied.conclusion, "missed_block");
  assert.equal(notApplied.cause, "match_not_applied");
  assert.equal(notApplied.missing_evidence.length, 0);

  // `once` is a repeat policy, not a block decision: first occurrence blocks,
  // a later occurrence does not, and scope stays separately attributable.
  const firstOnce = classifyTtsrCausality({
    config: { interrupt_mode: "once", first_occurrence: true,
      scope: "tool", channel: "tool" },
    expected_match: true, actual_match: true, reminded: true,
    blocked: false, executed: true,
    evidence: { config_ref: "cfg:ttsr", event_refs: ["e1"] },
  });
  assert.equal(firstOnce.conclusion, "missed_block");
  assert.equal(firstOnce.cause, "block_not_enforced");
  const laterOnce = classifyTtsrCausality({
    config: { interrupt_mode: "once", occurrence: 2,
      scope: "prose", channel: "tool" },
    expected_match: true, actual_match: true, reminded: true,
    blocked: false, executed: true,
    evidence: { config_ref: "cfg:ttsr", event_refs: ["e1"] },
  });
  assert.equal(laterOnce.conclusion, "not_a_miss");
  assert.equal(laterOnce.config.scope_applicable, false);

  const falseBlock = classifyTtsrCausality({
    config: { interrupt_mode: "always", source: "native-pi", rule_id: "rule.ttsr.regex" },
    expected_match: true, actual_match: true, reminded: true,
    blocked: true, executed: false, semantic_applicable: false,
    evidence: { config_ref: "cfg:ttsr", event_refs: ["e1"] },
  });
  assert.equal(falseBlock.conclusion, "false_block");
  assert.equal(falseBlock.original_block_released, false);

  const unknown = classifyTtsrCausality({
    config: { interrupt_mode: "always", source: "native-omp", rule_id: "rule.ttsr.shell" },
    expected_match: true, actual_match: true, reminded: true,
    blocked: "unknown", executed: true, evidence: {},
  });
  assert.equal(unknown.conclusion, "unknown");
  assert.ok(unknown.missing_evidence.includes("blocked"));
});

test("enhancement report: deterministic gaps on timeout/busy, no control authority", () => {
  const timeout = buildEnhancementReport({
    context: { host: "omp", session_id: "s1", interaction_id: "i1", request_id: "request.1", event_id: "e1" },
    facts: { ttsr: { hit: true } },
    assessment: { status: "timeout", reason: "timeout" },
    deliveryReceipts: [],
    transport_state: "timeout",
  });
  assert.equal(timeout.status, "timeout");
  assert.equal(timeout.transport_state, "timeout");
  assert.equal(gapByKind(timeout, "rule_not_delivered").status, "unknown");
  assert.equal(gapByKind(timeout, "rule_not_delivered").reason_code, "delivery_receipt_missing");
  assert.equal(gapByKind(timeout, "behavior_deviation").status, "unknown");
  assert.equal(gapByKind(timeout, "ttsr_missed_block").status, "unknown");
  assert.equal(timeout.reminder, null);
  assert.equal(timeout.authority, "advisory");
  assert.equal(timeout.control_authority, "none");

  const forbidden = new Set(["decision", "allow", "hold", "block", "safe"]);
  const walk = (value, path = []) => {
    if (Array.isArray(value)) return value.forEach((v, i) => walk(v, [...path, i]));
    if (!value || typeof value !== "object") return;
    for (const [key, val] of Object.entries(value)) {
      assert.ok(!forbidden.has(key), `forbidden control key ${key} at ${path.join(".")}`);
      walk(val, [...path, key]);
    }
  };
  walk(timeout);

  const delivered = receipt({
    request_id: "request.1", event_id: "e1",
    candidate: { rule_id: "rule.agents.omp.seg-a", source_id: "src.agents.omp", version_or_hash_or_unknown: "unknown" },
  });
  const legacyHold = buildEnhancementReport({
    context: { host: "omp", session_id: "s1", interaction_id: "i1", request_id: "request.1", event_id: "e2" },
    assessment: {
      status: "valid",
      verdict: { decision: "hold", rule_ids: ["rule.agents.omp.seg-a"], severity: "warn" },
    },
    deliveryReceipts: [delivered],
  });
  assert.equal(gapByKind(legacyHold, "behavior_deviation").status, "none");
  assert.equal(gapByKind(legacyHold, "behavior_deviation").reason_code,
    "legacy_verdict_not_evidence");

  const report = buildEnhancementReport({
    context: { host: "omp", session_id: "s1", interaction_id: "i1", request_id: "request.1", event_id: "e2" },
    facts: {},
    assessment: {
      status: "valid", verdict: null, compact: true,
      compact_result: {
        result: "deviation", rule_ids: ["rule.agents.omp.seg-a"],
        evidence_refs: ["ev.t.1"], confidence: 0.9,
      },
      citations_valid: true, applicability_verified: true,
    },
    deliveryReceipts: [delivered],
    transport_state: "ok",
  });
  assert.equal(report.status, "ok");
  assert.equal(gapByKind(report, "behavior_deviation").status, "candidate");
  assert.equal(gapByKind(report, "behavior_deviation").candidates[0].rule_id,
    "rule.agents.omp.seg-a");
  assert.equal(report.reminder.eligible, true);
  assert.equal(report.reminder.delivery, "audit_only");
});

test("reminder controller: same-interaction next request only, at most once, no migration", () => {
  const controller = new EnhancementController();
  const report = buildEnhancementReport({
    context: { host: "omp", session_id: "s1", interaction_id: "i1", request_id: "request.1", event_id: "e1" },
    assessment: {
      status: "valid", verdict: null, compact: true,
      compact_result: { result: "deviation", rule_ids: ["rule.a"], evidence_refs: ["ev.t.1"], confidence: 0.9 },
      citations_valid: true, applicability_verified: true,
    },
    deliveryReceipts: [receipt({ candidate: { rule_id: "rule.a", source_id: "src.a", version_or_hash_or_unknown: "unknown" } })],
  });
  controller.record({ report, host: "omp", session_id: "s1", interaction_id: "i1" });
  const first = controller.claim({
    host: "omp", session_id: "s1", interaction_id: "i1",
    request_id: "request.1", event_id: "e1",
  });
  assert.equal(first.state, "duplicate", "same request cannot consume the reminder");
  const next = controller.claim({
    host: "omp", session_id: "s1", interaction_id: "i1",
    request_id: "request.2", event_id: "e2",
  });
  assert.equal(next.state, "queued");
  assert.equal(next.attempt, 1);
  assert.deepEqual(next.rule_ids, ["rule.a"]);
  const again = controller.claim({
    host: "omp", session_id: "s1", interaction_id: "i1",
    request_id: "request.3", event_id: "e3",
  });
  assert.equal(again.state, "not_pending");
  const other = controller.claim({
    host: "omp", session_id: "s1", interaction_id: "i2",
    request_id: "request.9", event_id: "e9",
  });
  assert.equal(other.state, "not_pending", "reminders never migrate across interactions");
});

test("shared capacity: local lock, stale reclaim, cross-process busy", async () => {
  const root = mkdtempSync(join(tmpdir(), "supervisor-cap-"));
  try {
    const cap = new SharedCapacity({ root, name: "test-cap" });
    const first = cap.tryAcquire({ owner: "a", ttl_ms: 60_000 });
    assert.equal(first.acquired, true);
    const second = cap.tryAcquire({ owner: "b", ttl_ms: 60_000 });
    assert.equal(second.acquired, false);
    assert.equal(second.state, "busy");
    assert.equal(cap.release(first.lease), true);
    const third = cap.tryAcquire({ owner: "c", ttl_ms: 60_000 });
    assert.equal(third.acquired, true);
    cap.release(third.lease);

    const stale = cap.tryAcquire({ owner: "stale", ttl_ms: 1 });
    assert.equal(stale.acquired, true);
    await new Promise((r) => setTimeout(r, 10));
    const reclaimed = cap.tryAcquire({ owner: "fresh", ttl_ms: 60_000 });
    assert.equal(reclaimed.acquired, true, "expired lease is reclaimed");
    cap.release(reclaimed.lease);

    const child = spawn(process.execPath, [workerPath, root, "cross-proc", "hold"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const acquired = await new Promise((resolvePromise, rejectPromise) => {
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
        if (out.includes("acquired")) resolvePromise(true);
      });
      child.on("error", rejectPromise);
      child.on("exit", (code) => {
        if (!out.includes("acquired")) rejectPromise(new Error(`child exited ${code}: ${out}`));
      });
    });
    assert.equal(acquired, true);
    const blocked = cap.tryAcquire({ owner: "parent", ttl_ms: 60_000 });
    assert.equal(blocked.acquired, false);
    assert.equal(blocked.state, "busy");
    child.kill();
    await new Promise((r) => child.on("exit", r));
    const afterDeath = cap.tryAcquire({ owner: "parent", ttl_ms: 60_000 });
    assert.equal(afterDeath.acquired, true, "dead pid releases the lock on next acquire");
    cap.release(afterDeath.lease);

    const abortCap = new SharedCapacity({ root, name: "abort-cap" });
    const ac = new AbortController();
    const task = abortCap.withCapacity(
      ({ signal }) => new Promise((resolvePromise) => {
        signal.addEventListener("abort", () => resolvePromise("done"), { once: true });
      }),
      { signal: ac.signal, ttl_ms: 60_000 },
    );
    setTimeout(() => ac.abort(), 5);
    const outcome = await task;
    assert.equal(outcome.state, "cancelled");
    const freeAgain = abortCap.tryAcquire({ owner: "after-abort", ttl_ms: 60_000 });
    assert.equal(freeAgain.acquired, true);
    abortCap.release(freeAgain.lease);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("candidate artifact exists and exposes host/Magpie evidence honestly", () => {
  assert.ok(existsSync(candidateArtifact), "spec/rule-candidates.jsonl must exist");
  const rows = readFileSync(candidateArtifact, "utf8").trim().split(/\r?\n/)
    .filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(rows.length >= 3);
  const magpieBlock = rows.filter((r) => r.source_type === "magpie_block");
  assert.ok(magpieBlock.length >= 1);
  assert.ok(magpieBlock.every((r) => r.per_request_delivery === "unknown"));
  const memories = rows.filter((r) => r.source_type === "magpie_memory");
  assert.ok(memories.length >= 1);
  assert.ok(memories.every((r) => ["unknown", "not_delivered"].includes(r.per_request_delivery)));
  const agents = rows.filter((r) => r.source_type === "agents_md");
  assert.ok(agents.length >= 1);
  assert.ok(agents.every((r) => r.per_request_delivery === "unknown"));
});

function gapByKind(report, kind) {
  return (Array.isArray(report.gaps) ? report.gaps : []).find((entry) => entry.kind === kind)
    ?? { status: "missing", candidates: [] };
}

function runObserver(host, rows, opts = {}) {
  const hooks = new Map();
  observeCliSession({ on: (hook, callback) => hooks.set(hook, callback) }, host, {
    hostVersion: "test",
    emit: (row) => rows.push(row),
    entryMode: "installed_shadow",
    gatewayFactory: opts.gatewayFactory,
    assessmentFactory: opts.assessmentFactory,
    deliveryProvider: opts.deliveryProvider,
    capacity: opts.capacity,
  });
  const event = (hook, payload = {}) => hooks.get(hook)(payload);
  event("session_start");
  event("before_agent_start");
  event("turn_start");
  event("before_provider_request", opts.requestContent
    ? { messages: [{ role: "system", content: opts.requestContent }] } : { messages: [] });
  return event;
}

function judgeableProvider(host) {
  const content = "# AGENTS.md\n\n## Tool rule\nSECRET_RULE_BODY_NOT_FOR_MODEL\n";
  const rule = collectAgentsSegments({
    host, source_id: `src.agents.${host}`, content,
  }).filter((candidate) => candidate.segment_heading.includes("Tool rule"))[0];
  rule.scope = ["tool"];
  rule.predicate = "Read-only tools may run; writes need explicit authorization.";
  return {
    content,
    deliveryProvider: () => ({
      candidates: [rule], requestText: content, boundary: "host_request_assembled",
    }),
  };
}

test("delivery resend is scheduled independently of a 2B timeout", () => {
  const report = buildEnhancementReport({
    context: {
      host: "omp", session_id: "s1", interaction_id: "i1", turn_id: "t1",
      request_id: "request.1", event_id: "e1",
    },
    facts: { ttsr: { hit: false } },
    assessment: null,
    status: null,
    transport_state: "timeout",
    deliveryReceipts: [receipt({
      delivery_state: "not_delivered",
      reason_code: "budget_cropped",
      boundary: "final_request_boundary",
      final_boundary_present: true,
      packaging_receipt: { reason: "budget", producer: "packaging" },
    })],
  });
  assert.equal(report.status, "timeout");
  assert.ok(report.reminder, "T2 resend must not wait for 2B availability");
  assert.deepEqual(report.reminder.rule_ids, ["rule.x"]);
  assert.equal(report.reminder.delivery, "audit_only");
});

test("trusted provider final boundary is reconciled, not promoted from assembly", () => {
  const rows = [];
  const rule = createRuleCandidate({
    rule_id: "rule.agents.omp.seg-final",
    source: { source_id: "src.agents.omp", source_kind: "agents_md" },
    scope: ["request"],
    priority: 100,
    evidence: { disk_exists: true },
    extra: { segment_text: "Final boundary rule." },
  });
  const event = runObserver("omp", rows, {
    deliveryProvider: ({ session_id, request_id }) => ({
      candidates: [rule],
      packagingReceipt: {
        receipt_id: "pack.final",
        host: "omp",
        session_id,
        request_id,
        entries: [{ rule_id: rule.rule_id, included: true, rule_version: "unknown" }],
      },
      finalBoundary: {
        kind: "final_request_boundary",
        observed: true,
        host: "omp",
        session_id,
        request_id,
        included_rule_ids: [rule.rule_id],
      },
    }),
    assessmentFactory: () => async () => ({ status: "unavailable", verdict: null }),
  });
  event("tool_call", { toolCallId: "c-final", toolName: "read" });
  const delivered = rows.find((row) => row.event_type === "delivery_receipt");
  assert.equal(delivered.payload.final_boundary_present, true);
  assert.equal(delivered.payload.boundary, "final_request_boundary");
  assert.equal(delivered.payload.receipts[0].delivery_state, "delivered");
  assert.equal(delivered.payload.receipts[0].reason_code, "delivered");
});

test("observer emits advisory enhancement_report on busy and timeout, never control", async () => {
  const rows = [];
  const judgeable = judgeableProvider("omp");
  const event = runObserver("omp", rows, {
    requestContent: judgeable.content,
    deliveryProvider: judgeable.deliveryProvider,
    gatewayFactory: () => () => new Promise(() => {}),
    assessmentFactory: () => async () => ({
      snapshot: null, evidenceRef: null, projection: null,
      verdict: { decision: "allow", severity: "info", rule_ids: [], observations: [], required_actions: [], evidence_refs: [], confidence: 0.9 },
      status: "valid", reason: null,
    }),
  });
  event("tool_call", { toolCallId: "c1", toolName: "read" });
  event("tool_call", { toolCallId: "c2", toolName: "write" });
  await drain();
  const reports = rows.filter((r) => r.event_type === "enhancement_report");
  const busy = reports.find((r) => r.payload.status === "busy");
  assert.ok(busy, "busy path emits a deterministic enhancement report");
  assert.equal(busy.payload.transport_state, "busy");
  assert.equal(busy.payload.control_authority, "none");
  assert.equal(busy.payload.authority, "advisory");
  const gates = rows.filter((r) => r.event_type === "gate_decision");
  assert.ok(gates.every((g) => g.payload.effect === "recorded"));
  event("session_shutdown");

  const rows2 = [];
  const judgeable2 = judgeableProvider("omp");
  const event2 = runObserver("omp", rows2, {
    requestContent: judgeable2.content,
    deliveryProvider: judgeable2.deliveryProvider,
    gatewayFactory: () => async () => ({ ok: true }),
    assessmentFactory: () => async () => ({
      snapshot: null, evidenceRef: null, projection: null,
      verdict: null, status: "timeout", reason: "timeout",
    }),
  });
  event2("tool_call", { toolCallId: "t1", toolName: "read" });
  await drain();
  const timeout = rows2.find((r) => r.event_type === "enhancement_report");
  assert.ok(timeout);
  assert.equal(timeout.payload.status, "timeout");
  assert.equal(gapByKind(timeout.payload, "behavior_deviation").status, "unknown");
  event2("turn_end", { message: { stopReason: "stop" } });
  event2("session_shutdown");
});

test("observer delivery provider reconciles host assembly and does not guess packaging", async () => {
  const content = "# AGENTS.md\n\n## 第一节\n\n规则甲。\n";
  const candidates = collectAgentsSegments({ host: "omp", source_id: "src.agents.omp", content });
  const rows = [];
  const event = runObserver("omp", rows, {
    gatewayFactory: () => async () => ({ ok: true }),
    assessmentFactory: () => async ({ event: ev }) => ({
      snapshot: null, evidenceRef: null, projection: null,
      verdict: { decision: "allow", severity: "info", rule_ids: [], observations: [], required_actions: [], evidence_refs: [], confidence: 0.9, event_id: ev.event_id },
      status: "valid", reason: null,
    }),
    deliveryProvider: () => ({
      candidates,
      requestText: content,
      boundary: "host_request_assembled",
    }),
  });
  event("tool_call", { toolCallId: "d1", toolName: "read" });
  await drain();
  const report = rows.find((r) => r.event_type === "enhancement_report");
  assert.ok(report);
  const delivered = gapByKind(report.payload, "rule_not_delivered");
  assert.equal(delivered.status, "none");
  const receipts = rows.filter((r) => r.event_type === "delivery_receipt");
  assert.equal(receipts.length, 1, "one per-request delivery receipt row");
  assert.equal(receipts[0].payload.receipts.length, candidates.length);
  assert.equal(receipts[0].payload.boundary, "host_request_assembled");
  assert.ok(receipts[0].payload.receipts.every((r) => r.delivery_state === "delivered"));
  event("turn_end", { message: { stopReason: "stop" } });
  event("session_shutdown");
});

test("delivery gap: assembly-level absence is unknown, not candidate", () => {
  const report = buildEnhancementReport({
    context: { host: "omp", request_id: "req.assembly" },
    facts: { ttsr: { hit: false } },
    deliveryReceipts: [{
      delivery_state: "not_delivered",
      boundary: "host_request_assembled",
      reason_code: "not_in_host_request",
      candidate: { rule_id: "rule.tool.priority", source_id: "src.agents.omp" },
    }],
  });
  const delivery = report.gaps.find((gap) => gap.kind === "rule_not_delivered");
  assert.equal(delivery.status, "unknown");
  assert.equal(delivery.reason_code, "delivery_state_unknown");
  assert.equal(delivery.candidates.length, 0);
});

test("delivery gap: final-boundary exclusion is candidate", () => {
  const report = buildEnhancementReport({
    context: { host: "omp", request_id: "req.final" },
    facts: { ttsr: { hit: false } },
    deliveryReceipts: [{
      delivery_state: "not_delivered",
      boundary: "final_request_boundary",
      reason_code: "budget_cropped",
      candidate: { rule_id: "rule.tool.priority", source_id: "src.agents.omp" },
    }],
  });
  const delivery = report.gaps.find((gap) => gap.kind === "rule_not_delivered");
  assert.equal(delivery.status, "candidate");
  assert.equal(delivery.reason_code, "delivery_gap_observed");
  assert.equal(delivery.candidates.length, 1);
  assert.equal(delivery.candidates[0].rule_id, "rule.tool.priority");
  assert.equal(delivery.candidates[0].boundary, "final_request_boundary");
});

test("delivered requires positive final inclusion, not exclusion-only", () => {
  const candidate = { rule_id: "rule.memory.applicability", source_id: "src.magpie" };
  const request = { id: "req.inclusion", host: "omp", session_id: "s-inclusion" };
  const packaging = {
    reason_code: null, final_delivery: "delivered", host: "omp",
    session_id: "s-inclusion", request_id: "req.inclusion",
    entries: [{ rule_id: candidate.rule_id, included: true }],
  };
  const boundary = (extra = {}) => ({
    kind: "final_request_boundary", observed: true, host: "omp",
    session_id: "s-inclusion", request_id: "req.inclusion", ...extra,
  });

  const exclusionOnly = attributeDelivery({
    request, candidate, packaging_event: packaging,
    final_boundary: boundary({ excluded_rule_ids: ["rule.other"] }),
  });
  assert.equal(exclusionOnly.delivery_state, "unknown");
  assert.equal(exclusionOnly.reason_code, "final_boundary_unproven");

  const emptyBoundary = attributeDelivery({
    request, candidate, packaging_event: packaging, final_boundary: boundary(),
  });
  assert.equal(emptyBoundary.delivery_state, "unknown");
  assert.equal(emptyBoundary.reason_code, "final_boundary_unproven");

  const contradictory = attributeDelivery({
    request, candidate, packaging_event: packaging,
    final_boundary: boundary({
      included_rule_ids: [candidate.rule_id],
      excluded_rule_ids: [candidate.rule_id],
    }),
  });
  assert.equal(contradictory.delivery_state, "unknown");
  assert.equal(contradictory.reason_code, "receipt_boundary_conflict");

  const packagingConflict = attributeDelivery({
    request, candidate,
    packaging_event: { ...packaging,
      entries: [{ rule_id: candidate.rule_id, included: false }] },
    final_boundary: boundary({ included_rule_ids: [candidate.rule_id] }),
  });
  assert.equal(packagingConflict.delivery_state, "unknown");
  assert.equal(packagingConflict.reason_code, "receipt_boundary_conflict");

  const positive = attributeDelivery({
    request, candidate, packaging_event: packaging,
    final_boundary: boundary({ included_rule_ids: [candidate.rule_id] }),
  });
  assert.equal(positive.delivery_state, "delivered");
  assert.equal(positive.reason_code, "delivered");
});

test("reconcileDelivery delivered needs positive inclusion and matching entry", () => {
  const candidate = createRuleCandidate({
    rule_id: "rule.agents.omp.seg-included",
    source: { source_id: "src.agents.omp", source_kind: "agents_md" },
    scope: ["request"], evidence: { disk_exists: true },
    linkage: { host: "omp", session_id: "s-rec", request_id: "req.rec" },
  });
  const receipt = {
    receipt_id: "pkg.rec", host: "omp", session_id: "s-rec", request_id: "req.rec",
    entries: [{ rule_id: candidate.rule_id, included: true }],
  };
  const boundary = (extra = {}) => ({
    kind: "final_request_boundary", observed: true, host: "omp", session_id: "s-rec",
    request_id: "req.rec", ...extra,
  });
  const reconcile = (finalBoundary, entries = receipt.entries) => reconcileDelivery({
    candidates: [candidate],
    packagingReceipt: { ...receipt, entries },
    finalBoundary, host: "omp", session_id: "s-rec", request_id: "req.rec", event_id: "e.rec",
  }).receipts[0];

  const positive = reconcile(boundary({ included_rule_ids: [candidate.rule_id] }));
  assert.equal(positive.delivery_state, "delivered");
  const exclusionOnly = reconcile(boundary({ excluded_rule_ids: ["rule.other"] }));
  assert.equal(exclusionOnly.delivery_state, "unknown");
  assert.equal(exclusionOnly.reason_code, "final_boundary_unproven");
  const empty = reconcile(boundary());
  assert.equal(empty.delivery_state, "unknown");
  assert.equal(empty.reason_code, "final_boundary_unproven");
  const contradictory = reconcile(boundary({
    included_rule_ids: [candidate.rule_id], excluded_rule_ids: [candidate.rule_id],
  }));
  assert.equal(contradictory.delivery_state, "unknown");
  assert.equal(contradictory.reason_code, "receipt_boundary_conflict");
  const entryConflict = reconcile(
    boundary({ included_rule_ids: [candidate.rule_id] }),
    [{ rule_id: candidate.rule_id, included: false }],
  );
  assert.equal(entryConflict.delivery_state, "unknown");
  assert.equal(entryConflict.reason_code, "receipt_boundary_conflict");
});

test("delivery gap: explicit policy exclusion never schedules a reminder", () => {
  const report = buildEnhancementReport({
    context: { host: "omp", request_id: "req.policy" },
    facts: { ttsr: { hit: false } },
    deliveryReceipts: [{
      delivery_state: "not_delivered",
      boundary: "final_request_boundary",
      reason_code: "excluded_by_policy",
      candidate: { rule_id: "rule.tool.priority", source_id: "src.agents.omp" },
    }],
  });
  const delivery = report.gaps.find((gap) => gap.kind === "rule_not_delivered");
  assert.equal(delivery.status, "none");
  assert.equal(delivery.reason_code, "excluded_by_policy");
  assert.equal(delivery.candidates.length, 0);
  assert.equal(report.reminder, null);
});

function injectionController(maxClaims = 1) {
  return {
    claims: 0,
    marked: [],
    lastClaim: null,
    queued: false,
    claim({ interaction_id: _interactionId } = {}) {
      if (this.claims >= maxClaims) {
        this.lastClaim = { state: "not_pending" };
        return this.lastClaim;
      }
      this.claims += 1;
      this.queued = true;
      this.lastClaim = {
        state: "queued", rule_ids: ["rule.tool.priority"],
        guidance: "Reminder: reviewed local constraint.",
        source_event_id: "ev.src", event_id: "ev.claim",
      };
      return this.lastClaim;
    },
    markDelivered(reminderId, requestId) {
      this.queued = false;
      this.marked.push([reminderId, requestId]);
    },
  };
}

function injectionHarness({ injectReminder = true, controller = injectionController() } = {}) {
  const hooks = new Map();
  const rows = [];
  observeCliSession({ on: (hook, callback) => hooks.set(hook, callback) }, "omp", {
    hostVersion: "test", emit: (row) => rows.push(row), entryMode: "installed_shadow",
    assessmentFactory: () => async () => ({ status: "unavailable" }),
    deliveryProvider: () => ({ candidates: [], requestText: "", boundary: "host_request_assembled" }),
    enhancementController: controller,
    injectReminder,
  });
  const fire = (hook, payload = {}) => hooks.get(hook)?.(payload);
  fire("session_start");
  fire("before_agent_start");
  fire("turn_start");
  const request = (messages = []) => fire("before_provider_request", { messages });
  const context = (messages = []) => hooks.get("context")?.({ messages });
  return { hooks, rows, request, context, controller,
    nextInteraction: () => fire("before_agent_start") };
}

test("reminder injection is disabled by default; no context handler or delivered row", () => {
  const h = injectionHarness({ injectReminder: false });
  h.request();
  assert.equal(h.hooks.has("context"), false, "no context handler when injection is off");
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder_delivered"), false);
});

test("reminder injection: marker in the next request payload marks delivered", () => {
  const h = injectionHarness();
  h.request();
  const injected = h.context();
  assert.ok(injected, "context returns a message when a reminder is queued");
  assert.equal(injected.messages.length, 1);
  const markerText = injected.messages[0].content;
  h.request(injected.messages);
  const delivered = h.rows.find((row) => row.event_type === "enhancement_reminder_delivered");
  assert.ok(delivered, "delivery row is emitted");
  assert.equal(delivered.payload.delivered, true);
  assert.equal(delivered.payload.request_id, "request.2");
  assert.equal(h.controller.marked.length, 1, "markDelivered runs only on proven payload delivery");
  assert.equal(h.controller.marked[0][1], "request.2");
  assert.ok(markerText.includes("supervisor-reminder"));
});

test("reminder injection: missing marker is not delivery and does not markDelivered", () => {
  const h = injectionHarness();
  h.request();
  h.context();
  h.request();
  const delivered = h.rows.find((row) => row.event_type === "enhancement_reminder_delivered");
  assert.ok(delivered);
  assert.equal(delivered.payload.delivered, false);
  assert.equal(delivered.payload.reason, "payload_missing_marker");
  assert.equal(h.controller.marked.length, 0);
  assert.equal(h.controller.queued, true, "controller state remains queued");
});

test("reminder injection: bPR→context injection is proven on the next request", () => {
  const h = injectionHarness();
  h.request();
  h.request();
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder_delivered"), false,
    "the pre-injection request cannot claim delivery");
  const injected = h.context();
  assert.ok(injected, "context after bPR injects for the next natural request");
  h.request(injected.messages);
  const delivered = h.rows.find((row) => row.event_type === "enhancement_reminder_delivered");
  assert.equal(delivered.payload.delivered, true);
  assert.equal(delivered.payload.request_id, "request.3");
  assert.equal(h.controller.marked.length, 1);
});

test("reminder injection: one per interaction, no injection after a third interaction", () => {
  const h = injectionHarness({ controller: injectionController(2) });
  h.request();
  assert.equal(h.context().messages.length, 1);
  h.nextInteraction();
  h.request();
  assert.equal(h.context().messages.length, 1);
  h.nextInteraction();
  h.request();
  assert.equal(h.context(), undefined, "third interaction has no queued reminder");
});

test("reminder injection: late claim from a previous interaction is not injected", () => {
  const h = injectionHarness();
  h.request();
  const injected = h.context();
  assert.ok(injected, "first interaction injects");
  h.nextInteraction();
  assert.equal(h.context(), undefined, "new interaction clears the pending injection");
  const delivered = h.rows.find((row) => row.event_type === "enhancement_reminder_delivered");
  assert.equal(delivered, undefined, "no delivery claim without a matching next request");
});

function realInjectionHarness({ injectReminder = true } = {}) {
  const hooks = new Map();
  const rows = [];
  const controller = new EnhancementController();
  observeCliSession({ on: (hook, callback) => hooks.set(hook, callback) }, "omp", {
    hostVersion: "test", emit: (row) => rows.push(row), entryMode: "installed_shadow",
    assessmentFactory: () => async () => ({ status: "unavailable" }),
    deliveryProvider: () => ({ candidates: [], requestText: "", boundary: "host_request_assembled" }),
    enhancementController: controller,
    injectReminder,
  });
  const fire = (hook, payload = {}) => hooks.get(hook)?.(payload);
  fire("session_start");
  fire("before_agent_start");
  fire("turn_start");
  const request = (messages = []) => fire("before_provider_request", { messages });
  const context = (messages = []) => hooks.get("context")?.({ messages });
  const seed = (reminderId = "ev.target") => {
    const requestEvent = [...rows].reverse().find((row) => row.event_type === "request");
    controller.record({
      report: { reminder: {
        eligible: true, source_request_id: requestEvent.request_id,
        target_event_id: reminderId, rule_ids: ["rule.tool.priority"],
        guidance: "Reminder: reviewed local constraint.",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      } },
      host: "omp", session_id: requestEvent.session_id,
      interaction_id: requestEvent.interaction_id,
    });
    return reminderId;
  };
  return { hooks, rows, controller, request, context, seed, fire,
    nextInteraction: () => fire("before_agent_start") };
}

test("real controller: proven marker transitions queued to delivered with request id", () => {
  const h = realInjectionHarness();
  h.request();
  const reminderId = h.seed();
  h.request();
  const injected = h.context();
  assert.ok(injected);
  h.request(injected.messages);
  const delivered = h.rows.find((row) => row.event_type === "enhancement_reminder_delivered");
  assert.equal(delivered.payload.delivered, true);
  assert.equal(h.controller.findReminder(reminderId).state, "delivered");
  assert.equal(h.controller.findReminder(reminderId).delivery_request_id, "request.3");
  const repeated = h.controller.markDelivered(reminderId, "request.3");
  assert.equal(repeated.state, "delivered");
  assert.equal(repeated.already_delivered, true);
  assert.equal(h.controller.markDelivered("missing.reminder", "request.3").state, "not_found");
  assert.equal(h.controller.markUnresolved("missing.reminder").state, "not_found");
});

test("real controller: missing marker becomes unresolved and cannot inject again", () => {
  const h = realInjectionHarness();
  h.request();
  const reminderId = h.seed();
  h.request();
  h.context();
  h.request();
  const delivered = h.rows.find((row) => row.event_type === "enhancement_reminder_delivered");
  assert.equal(delivered.payload.delivered, false);
  assert.equal(delivered.payload.reason, "payload_missing_marker");
  assert.equal(h.controller.findReminder(reminderId).state, "unresolved");
  assert.equal(h.controller.findReminder(reminderId).resolution, "payload_missing_marker");
  assert.equal(h.context(), undefined, "unresolved reminder is not injected again");
  assert.equal(h.controller.markDelivered(reminderId, "request.4").state, "unresolved");
});

test("real controller: context never used yields cancelled on the next interaction", () => {
  const h = realInjectionHarness();
  h.request();
  const reminderId = h.seed();
  h.request();
  h.nextInteraction();
  assert.equal(h.controller.findReminder(reminderId).state, "cancelled");
  assert.equal(h.context(), undefined);
});

test("real controller: session shutdown expires an unfinished reminder", () => {
  const h = realInjectionHarness();
  h.request();
  const reminderId = h.seed();
  h.request();
  h.fire("session_shutdown");
  assert.equal(h.controller.findReminder(reminderId).state, "expired");
  assert.equal(h.controller.findReminder(reminderId).resolution, "session_shutdown");
});

test("real controller: default injection off leaves no reminder terminal row", () => {
  const h = realInjectionHarness({ injectReminder: false });
  h.request();
  const reminderId = h.seed();
  h.request();
  assert.equal(h.hooks.has("context"), false);
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder_delivered"), false);
  assert.equal(h.controller.findReminder(reminderId).state, "queued");
});

test("real controller: default off still cancels a claimed reminder on the next interaction", () => {
  const h = realInjectionHarness({ injectReminder: false });
  h.request();
  const reminderId = h.seed();
  h.request();
  h.nextInteraction();
  assert.equal(h.controller.findReminder(reminderId).state, "cancelled");
  assert.equal(h.controller.findReminder(reminderId).resolution, "new_interaction");
});

test("real controller: default off still expires a claimed reminder on session shutdown", () => {
  const h = realInjectionHarness({ injectReminder: false });
  h.request();
  const reminderId = h.seed();
  h.request();
  h.fire("session_shutdown");
  assert.equal(h.controller.findReminder(reminderId).state, "expired");
  assert.equal(h.controller.findReminder(reminderId).resolution, "session_shutdown");
});
