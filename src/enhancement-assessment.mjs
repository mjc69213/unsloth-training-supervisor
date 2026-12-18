// Deterministic enhancement report for the async 2B shadow path.
//
// The report is advisory only. It has no decision/allow/hold/block/safe field
// and never grants control authority. Timeout, busy and missing evidence are
// distinct statuses; a busy transport still yields a complete, auditable
// report because reconciliation is deterministic and does not depend on 2B.

import { createHash } from "node:crypto";

export const GAP_KINDS = Object.freeze([
  "rule_not_delivered",
  "behavior_deviation",
  "ttsr_missed_block",
  "ttsr_false_block",
]);

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

function mapStatus(assessment, transportState) {
  if (transportState && ["timeout", "busy", "missing_evidence", "failed"].includes(transportState)) {
    return { status: transportState, reason: transportState };
  }
  const status = assessment?.status ?? null;
  if (status === "valid") return { status: "ok", reason: null };
  if (status === "timeout") return { status: "timeout", reason: assessment.reason ?? "timeout" };
  if (status === "busy") return { status: "busy", reason: assessment.reason ?? "busy" };
  if (status === "failed") return { status: "failed", reason: assessment.reason ?? "failed" };
  if (status === "missing_evidence") {
    return { status: "missing_evidence", reason: assessment.reason ?? "missing_evidence" };
  }
  if (status === "unavailable" || status === "unobservable" || status == null) {
    return { status: "unknown", reason: assessment?.reason ?? "assessment_unavailable" };
  }
  return { status: "failed", reason: assessment?.reason ?? `assessment_${status}` };
}

function gap(status, reason_code, candidates = [], evidence_refs = []) {
  return { status, reason_code, candidates, evidence_refs };
}

function deliveryGap(receipts) {
  if (!Array.isArray(receipts) || receipts.length === 0) {
    return gap("unknown", "delivery_receipt_missing");
  }
  const rows = receipts.filter((row) => row && row.delivery_state !== "not_applicable");
  if (rows.length === 0) return gap("none", "not_applicable");
  // Explicit policy exclusion is an intentional governance decision, not a
  // delivery miss, so it must never schedule a resend reminder.
  const policyExcluded = rows.filter((row) =>
    row.delivery_state === "not_delivered" &&
    row.boundary === "final_request_boundary" &&
    row.reason_code === "excluded_by_policy");
  // Assembly-level absence (host_request_assembled/not_delivered) is not final
  // evidence of exclusion. Only a final_request_boundary that explicitly
  // excludes the rule under a packaging trim reason is a candidate for resend.
  const finalExcluded = rows.filter((row) =>
    row.delivery_state === "not_delivered" &&
    row.boundary === "final_request_boundary" &&
    row.reason_code !== "excluded_by_policy");
  if (finalExcluded.length > 0) {
    return gap("candidate", "delivery_gap_observed", finalExcluded.map((row) => ({
      rule_id: row.candidate?.rule_id ?? null,
      receipt_id: row.receipt_id ?? null,
      delivery_state: row.delivery_state,
      reason_code: row.reason_code ?? "unknown",
      source_id: row.candidate?.source_id ?? null,
      version_or_hash_or_unknown: row.candidate?.version_or_hash_or_unknown ?? "unknown",
      boundary: row.boundary,
    })), finalExcluded.map((row) => row.receipt_id).filter(Boolean));
  }
  // Assembly-level not_delivered is unknown, not a candidate.
  const assemblyAbsent = rows.filter((row) =>
    row.delivery_state === "not_delivered" &&
    row.boundary === "host_request_assembled" &&
    row.reason_code !== "excluded_by_policy");
  if (assemblyAbsent.length > 0 || rows.some((row) => row.delivery_state === "unknown")) {
    return gap("unknown", "delivery_state_unknown");
  }
  if (policyExcluded.length > 0) {
    return gap("none", "excluded_by_policy");
  }
  return gap("none", "delivered");
}

function deliveredRuleIds(receipts) {
  const ids = new Set();
  for (const row of Array.isArray(receipts) ? receipts : []) {
    if (row?.delivery_state !== "delivered") continue;
    if (typeof row.candidate?.rule_id === "string") ids.add(row.candidate.rule_id);
    if (typeof row.candidate?.registry_rule_id === "string") {
      ids.add(row.candidate.registry_rule_id);
    }
  }
  return ids;
}

function behaviorGap({ assessment, receipts, status, deterministic = null }) {
  // A deterministic rule decision is independent evidence. It must survive a
  // 2B timeout/busy so the original rule path still reports its fallback.
  if (deterministic?.result === "candidate") {
    return gap("candidate", "deterministic_structured_tool_bypassed", deterministic.results
      .filter((row) => row.result === "candidate")
      .map((row) => ({
        rule_id: row.rule_id,
        result: "deviation",
        confidence: 1,
        provenance: "deterministic",
        evidence_refs: row.evidence_refs,
      })), deterministic.results.flatMap((row) => row.evidence_refs));
  }
  if (deterministic?.result && deterministic.result !== "candidate") {
    const row = deterministic.results[0];
    return gap(row.result, row.reason_code, [], []);
  }
  if (status !== "ok") {
    return gap("unknown", `assessment_${status}`);
  }
  if (!assessment || typeof assessment !== "object") {
    return gap("unknown", "assessment_unavailable");
  }
  // Legacy Verdict output is audit history only. A hold, or a non-allow with
  // rule ids, is not proof that a delivered rule was skipped.
  if (assessment?.compact !== true) {
    return gap("none", "legacy_verdict_not_evidence");
  }
  const result = assessment.compact_result;
  if (!result || typeof result !== "object") {
    return assessment?.reason === "no_review_candidate"
      ? gap("none", "no_review_candidate")
      : gap("unknown", "compact_result_missing");
  }
  if (result.result === "aligned") return gap("none", "no_deviation");
  if (result.result !== "deviation") {
    return gap("unknown", "compact_result_unknown");
  }
  const ruleIds = Array.isArray(result.rule_ids) ? result.rule_ids : [];
  if (ruleIds.length === 0) {
    return gap("unknown", "compact_result_no_rules");
  }
  const delivered = deliveredRuleIds(receipts);
  if (delivered.size === 0) {
    return gap("unknown", "delivery_state_unproven");
  }
  const overlapping = ruleIds.filter((id) => delivered.has(id));
  if (overlapping.length === 0) {
    return gap("none", "rules_not_delivered");
  }
  if (assessment?.citations_valid !== true || assessment?.applicability_verified !== true) {
    return gap("unknown", "compact_provenance_unverified");
  }
  return gap("candidate", "delivered_rule_skipped", overlapping.map((ruleId) => ({
    rule_id: ruleId,
    result: "deviation",
    confidence: result.confidence ?? null,
    evidence_refs: Array.isArray(result.evidence_refs) ? result.evidence_refs : [],
  })), Array.isArray(result.evidence_refs) ? result.evidence_refs : []);
}

function ttsrGap(causality, conclusion) {
  if (!causality || typeof causality !== "object") {
    return gap("unknown", "ttsr_evidence_missing");
  }
  if (causality.conclusion === "unknown") {
    return gap("unknown", "ttsr_evidence_missing", [], causality.missing_evidence ?? []);
  }
  if (conclusion === "missed_block") {
    return gap("candidate", "expected_block_only_reminded", [{
      config: causality.config,
      states: causality.states,
      original_block_released: false,
    }], causality.evidence?.event_refs ?? []);
  }
  if (conclusion === "false_block") {
    return gap("candidate", "blocked_semantically_inapplicable", [{
      config: causality.config,
      states: causality.states,
      original_block_released: false,
    }], causality.evidence?.event_refs ?? []);
  }
  return gap("none", "ttsr_no_candidate");
}

export function buildEnhancementReport({
  context = {},
  facts = null,
  assessment = null,
  deterministic = null,
  deliveryReceipts = [],
  ttsrCausality = null,
  transport_state = null,
  now = new Date(),
  status = null,
  reason = null,
} = {}) {
  const mapped = mapStatus(assessment, transport_state);
  const reportStatus = status ?? mapped.status;
  const reportReason = reason ?? mapped.reason;
  const causality = ttsrCausality ?? facts?.ttsr_causality ?? null;
  const conclusion = causality?.conclusion ?? null;

  const gapEntries = {
    rule_not_delivered: deliveryGap(deliveryReceipts),
    behavior_deviation: behaviorGap({
      assessment, receipts: deliveryReceipts, status: reportStatus, deterministic,
    }),
    ttsr_missed_block: ttsrGap(causality, conclusion === "missed_block" ? "missed_block" : null),
    ttsr_false_block: ttsrGap(causality, conclusion === "false_block" ? "false_block" : null),
  };
  // A plain JSON array is the single wire contract: every entry names its kind,
  // so a JSON round-trip preserves the same lookup semantics.
  const gaps = Object.entries(gapEntries).map(([kind, entry]) => ({
    ...entry, kind,
  }));

  const candidateRuleIds = [
    ...gapEntries.rule_not_delivered.candidates.map((row) => row.rule_id),
    ...gapEntries.behavior_deviation.candidates.map((row) => row.rule_id),
  ].filter(Boolean);
  const hasCandidate = Object.values(gapEntries).some((entry) => entry.status === "candidate");
  const deliveryResend = gapEntries.rule_not_delivered.status === "candidate";
  // Proven delivery absence is independent evidence: it must still schedule
  // its one-shot resend when the 2B transport is unavailable.
  const reminder = context.late !== true &&
    (reportStatus === "ok" || deliveryResend) &&
    hasCandidate && candidateRuleIds.length > 0
    ? {
      eligible: true,
      max_attempts: 1,
      scope: "same_interaction_next_request",
      interaction_id: context.interaction_id ?? null,
      source_request_id: context.request_id ?? null,
      target_event_id: context.event_id ?? null,
      rule_ids: [...new Set(candidateRuleIds)],
      delivery: "audit_only",
      expires_at: context.expires_at ??
        new Date(now.getTime() + 15 * 60_000).toISOString(),
    }
    : null;

  return {
    schema_version: "1.0",
    enhancement_id: `enh.${digest({
      host: context.host, session_id: context.session_id,
      request_id: context.request_id, event_id: context.event_id,
      status: reportStatus, gaps,
    })}`,
    host: context.host ?? "unknown",
    session_id: context.session_id ?? null,
    interaction_id: context.interaction_id ?? null,
    turn_id: context.turn_id ?? null,
    request_id: context.request_id ?? null,
    event_id: context.event_id ?? null,
    status: reportStatus,
    late: context.late === true,
    reason_code: reportReason,
    transport_state: transport_state ?? (reportStatus === "ok" ? "ok" : reportStatus),
    authority: "advisory",
    control_authority: "none",
    effect: "recorded",
    gaps,
    reminder,
    facts_summary: facts && typeof facts === "object" ? {
      missing_facts: Array.isArray(facts.missing_facts) ? facts.missing_facts : [],
      source_visibility: facts.source_visibility ?? null,
      ttsr: facts.ttsr ?? null,
    } : null,
    evidence_refs: assessment?.evidenceRef?.evidence_id
      ? [assessment.evidenceRef.evidence_id] : [],
    generated_at: now.toISOString(),
  };
}
