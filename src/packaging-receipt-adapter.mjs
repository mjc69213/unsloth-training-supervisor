// Per-request delivery reconciliation and a pure-JS validator for
// spec/rule-delivery-receipt.schema.json (no new dependencies).
//
// The core rule: delivery is not inferred. A rule becomes delivered only when
// an explicit producer says it entered the request at that boundary. Budget or
// compaction attribution additionally requires a packaging receipt that names
// the trim reason AND a final boundary proving the rule did not enter. Without
// either, the receipt is unknown with the missing evidence named.

import { createHash } from "node:crypto";
import { SCOPES as RULE_SCOPES } from "./review-context.mjs";

export const DELIVERY_STATES = Object.freeze([
  "delivered", "not_delivered", "unknown", "not_applicable",
]);

export const REASON_CODES = Object.freeze([
  "delivered", "not_delivered", "not_applicable", "unknown", "mixed",
  "budget_cropped", "compressed_cropped",
  "not_in_host_request", "context_file_listed_text_unproven",
  "per_id_receipt_missing", "delivery_channel_unknown",
  "packaging_receipt_missing", "final_boundary_unproven",
  "receipt_entry_missing", "receipt_boundary_conflict",
  "receipt_request_mismatch", "receipt_version_mismatch",
  "candidate_request_mismatch",
  "excluded_unattributed", "excluded_by_policy", "delivery_state_unknown",
]);

const BOUNDARIES = new Set([
  "none", "host_request_assembled", "final_request_boundary",
  "packaging_receipt", "receipt",
]);
const TRANSPORT_STATES = new Set([
  "ok", "timeout", "busy", "missing_evidence", "failed", "unknown",
]);
// Reconciliation is request-level: any known rule scope that the review layer
// may match to a request event is adjudicable here. Event-specific
// applicability (tool_call vs final_reply) stays in review-context.

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function receiptId(parts) {
  return `dr.${sha256(JSON.stringify(parts)).slice(0, 16)}`;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function summaryState(states) {
  if (states.length === 0) return "unknown";
  const unique = new Set(states);
  if (unique.size === 1) return [...unique][0];
  return "mixed";
}

function summaryReason(reasons) {
  if (reasons.length === 0) return "unknown";
  const unique = new Set(reasons);
  if (unique.size === 1) return [...unique][0];
  return "mixed";
}

function candidateIdentity(candidate) {
  const identity = {
    candidate_id: candidate.candidate_id ?? null,
    rule_id: candidate.rule_id,
    source_type: candidate.source_type ?? null,
    source_id: candidate.source?.source_id ?? null,
    version_or_hash_or_unknown: candidate.version_or_hash_or_unknown ?? "unknown",
    scope: Array.isArray(candidate.scope) ? candidate.scope.slice(0, 4) : [],
    priority: Number.isInteger(candidate.priority) ? candidate.priority : null,
  };
  if (typeof candidate.registry_rule_id === "string") {
    identity.registry_rule_id = candidate.registry_rule_id;
  }
  // The short heading is rule metadata, not request content. It lets the
  // advisory model recognize a delivered rule without shipping its body.
  if (typeof candidate.segment_heading === "string") {
    identity.segment_heading = candidate.segment_heading
      .replace(/\s+/gu, " ").trim().slice(0, 96);
  }
  if (typeof candidate.predicate === "string") {
    identity.predicate = candidate.predicate.replace(/\s+/gu, " ").trim().slice(0, 280);
  }
  return identity;
}

function normalizePackagingReceipt(receipt) {
  if (!isObject(receipt)) return null;
  return {
    ...receipt,
    reason: receipt.reason ?? receipt.reason_code ?? null,
    producer: receipt.producer ?? "packaging",
  };
}

function finalBoundaryPresent(boundary) {
  return isObject(boundary) &&
    boundary.observed === true &&
    (boundary.kind === "final_request_boundary" || boundary.boundary === "final_request_boundary") &&
    boundary.final_boundary_present !== false;
}

 function boundarySets(boundary) {
  const excluded = new Set(Array.isArray(boundary.excluded_rule_ids) ? boundary.excluded_rule_ids : []);
  const included = Array.isArray(boundary.included_rule_ids) ? new Set(boundary.included_rule_ids) : null;
  return { excluded, included };
 }

 // Shared inclusion/exclusion decision for both public callers. This deliberately
 // does not infer delivery from a missing exclusion: only a positive inclusion
 // record proves entry, while absence from a complete inclusion list proves exit.
 function inclusionEvidence(excluded, included, ruleId) {
  const contradictory = included !== null && included.has(ruleId) && excluded.has(ruleId);
  const positive = included !== null && included.has(ruleId) && !excluded.has(ruleId);
  const negative = !positive && (excluded.has(ruleId) ||
    (included !== null && !included.has(ruleId)));
  return { contradictory, positive, negative };
 }

function scopeApplicable(candidate) {
  const scope = Array.isArray(candidate.scope) ? candidate.scope : [];
  if (scope.length === 0) return true;
  // A known rule scope is request-local evidence, not an event binding. The
  // review layer decides whether tool_call/tool_result/prose applies to the
  // observed event; reconciliation must not discard the rule first.
  return scope.some((value) => RULE_SCOPES.has(value));
}

function makeReceipt({
  candidate, host, session_id, request_id, event_id, delivery_state, reason_code,
  boundary, final_boundary_present, packaging_receipt, transport_state, evidence,
}) {
  return {
    schema_version: "1.0",
    receipt_id: receiptId([
      candidate.candidate_id ?? candidate.rule_id, request_id, event_id, reason_code,
    ]),
    host,
    session_id,
    request_id,
    event_id,
    delivery_state,
    reason_code,
    boundary,
    final_boundary_present,
    packaging_receipt,
    transport_state,
    candidate: candidateIdentity(candidate),
    evidence: evidence ?? null,
  };
}

/**
 * Reconcile every candidate for one request. Never reads a previous request's
 * rows: the caller passes exactly one request's receipt plus its boundary.
 */
export function reconcileDelivery({
  candidates = [],
  packagingReceipt = null,
  finalBoundary = null,
  host,
  session_id = null,
  request_id = null,
  event_id = null,
  transport_state = "unknown",
} = {}) {
  const normalizedReceipt = normalizePackagingReceipt(packagingReceipt);
  const finalPresent = finalBoundaryPresent(finalBoundary);
  const transport = TRANSPORT_STATES.has(transport_state) ? transport_state : "unknown";

  // Identity is never wildcarded: an absent host/session/request cannot bind a
  // receipt to this request.
  const receiptTokenMatches = !isObject(packagingReceipt) ||
    (packagingReceipt.request_id === request_id &&
     packagingReceipt.session_id === session_id &&
     packagingReceipt.host === host);
  const finalTokenMatches = !finalPresent ||
    (finalBoundary.request_id === request_id &&
     finalBoundary.session_id === session_id &&
     finalBoundary.host === host);

  const receipts = candidates.map((candidate) => {
    const common = {
      candidate, host, session_id, request_id, event_id,
      final_boundary_present: finalPresent,
      packaging_receipt: normalizedReceipt,
      transport_state: transport,
    };
    if (!scopeApplicable(candidate)) {
      return makeReceipt({ ...common, delivery_state: "not_applicable",
        reason_code: "not_applicable", boundary: finalPresent ? "final_request_boundary" : "none" });
    }
    if (!isObject(packagingReceipt)) {
      return makeReceipt({ ...common, delivery_state: "unknown",
        reason_code: "packaging_receipt_missing", boundary: "none" });
    }
    // Receipt identity is checked before candidate identity: a receipt for a
    // different request cannot prove anything about this request, even when
    // the candidate was minted for the current request.
    if (!receiptTokenMatches || !finalTokenMatches) {
      return makeReceipt({ ...common, delivery_state: "unknown",
        reason_code: "receipt_request_mismatch", boundary: "none" });
    }
    if (candidate.request_link?.request_id &&
        candidate.request_link.request_id !== request_id) {
      return makeReceipt({ ...common, delivery_state: "unknown",
        reason_code: "candidate_request_mismatch", boundary: "none",
        evidence: { candidate_request_id: candidate.request_link.request_id } });
    }
    // A receipt without a final boundary can describe intent, never delivery.
    if (!finalPresent) {
      return makeReceipt({ ...common, delivery_state: "unknown",
        reason_code: "final_boundary_unproven", boundary: "none" });
    }

    const { excluded, included } = boundarySets(finalBoundary);
    const entries = Array.isArray(packagingReceipt.entries) ? packagingReceipt.entries : [];
    const entry = entries.find((item) => isObject(item) && item.rule_id === candidate.rule_id);
    const expectedVersion = candidate.version_or_hash_or_unknown;
    const receiptVersion = entry?.rule_version ?? packagingReceipt.rule_version ?? null;
    const expectedKnown = typeof expectedVersion === "string" && expectedVersion !== "unknown";
    if (expectedKnown && (typeof receiptVersion !== "string" ||
        receiptVersion === "unknown" || receiptVersion !== expectedVersion)) {
      return makeReceipt({ ...common, delivery_state: "unknown",
        reason_code: "receipt_version_mismatch", boundary: finalPresent
          ? "final_request_boundary" : "none",
        evidence: { receipt_version: receiptVersion, candidate_version: expectedVersion } });
    }
    // A delivered rule needs positive inclusion evidence, not merely the
    // absence of an exclusion. An excluded-only or empty boundary list cannot
    // prove the rule entered the final request.
    const evidence = inclusionEvidence(excluded, included, candidate.rule_id);
    const provenIncluded = evidence.positive;
    const provenExcluded = evidence.negative;
    if (evidence.contradictory) {
      return makeReceipt({ ...common, delivery_state: "unknown",
        reason_code: "receipt_boundary_conflict", boundary: "final_request_boundary" });
    }

    if (provenExcluded) {
      if (!entry) {
        return makeReceipt({ ...common, delivery_state: "unknown",
          reason_code: "receipt_entry_missing", boundary: "final_request_boundary" });
      }
      if (entry.included === true && excluded.has(candidate.rule_id)) {
        return makeReceipt({ ...common, delivery_state: "unknown",
          reason_code: "receipt_boundary_conflict", boundary: "final_request_boundary" });
      }
      const trim = String(entry.trim_reason ?? entry.reason_code ?? "").toLowerCase();
      if (trim === "budget" || trim === "budget_cropped") {
        return makeReceipt({ ...common, delivery_state: "not_delivered",
          reason_code: "budget_cropped", boundary: "final_request_boundary",
          evidence: { trim_reason: trim } });
      }
      if (trim === "compaction" || trim === "compressed" || trim === "compressed_cropped") {
        return makeReceipt({ ...common, delivery_state: "not_delivered",
          reason_code: "compressed_cropped", boundary: "final_request_boundary",
          evidence: { trim_reason: trim } });
      }
      if (trim === "policy") {
        return makeReceipt({ ...common, delivery_state: "not_delivered",
          reason_code: "excluded_by_policy", boundary: "final_request_boundary",
          evidence: { trim_reason: trim } });
      }
      return makeReceipt({ ...common, delivery_state: "not_delivered",
        reason_code: "excluded_unattributed", boundary: "final_request_boundary",
        evidence: { trim_reason: trim || null } });
    }

    if (!provenIncluded) {
      return makeReceipt({ ...common, delivery_state: "unknown",
        reason_code: "final_boundary_unproven", boundary: "final_request_boundary" });
    }
    const pkgExcluded = Array.isArray(packagingReceipt.excluded_rule_ids) &&
      packagingReceipt.excluded_rule_ids.includes(candidate.rule_id);
    if (!entry) {
      return makeReceipt({ ...common, delivery_state: "unknown",
        reason_code: "receipt_entry_missing", boundary: "final_request_boundary" });
    }
    if (entry.included !== true || entry.excluded === true || pkgExcluded) {
      return makeReceipt({ ...common, delivery_state: "unknown",
        reason_code: "receipt_boundary_conflict", boundary: "final_request_boundary" });
    }
    return makeReceipt({ ...common, delivery_state: "delivered",
      reason_code: "delivered", boundary: "final_request_boundary",
      final_boundary_present: true });
  });

  return {
    schema_version: "1.0",
    receipt_id: receiptId([host, session_id, request_id, event_id, receipts.length]),
    host,
    session_id,
    request_id,
    event_id,
    transport_state: transport,
    delivery_state: summaryState(receipts.map((row) => row.delivery_state)),
    reason_code: summaryReason(receipts.map((row) => row.reason_code)),
    boundary: finalPresent ? "final_request_boundary" : "none",
    final_boundary_present: finalPresent,
    packaging_receipt: normalizedReceipt,
    receipts,
  };
}

/**
 * Simple one-event adapter used at packaging boundaries and by production
 * callers. It records what the event explicitly states; absent events stay
 * unknown. `transport_state` is kept separate so a busy 2B never erases the
 * deterministic delivery receipt.
 */
export function attributeDelivery(event = {}) {
  const request = isObject(event.request) ? event.request : {};
  const packaging = isObject(event.packaging_event) ? event.packaging_event : null;
  const transport = TRANSPORT_STATES.has(event.transport_state)
    ? event.transport_state : "unknown";
  const host = typeof request.host === "string" ? request.host : "unknown";
  const sessionId = request.session_id ?? null;
  const requestId = request.id ?? null;
  const candidate = isObject(event.candidate) ? event.candidate : {
    rule_id: "rule.unknown", source_id: null, version_or_hash_or_unknown: "unknown",
  };

  if (!packaging) {
    return makeReceipt({
      candidate, host, session_id: sessionId, request_id: requestId,
      event_id: event.event_id ?? null, delivery_state: "unknown",
      reason_code: "unknown", boundary: "none", final_boundary_present: false,
      packaging_receipt: null, transport_state: transport,
      evidence: { body_bytes: request.body_bytes ?? null, body_size_is_not_evidence: true },
    });
  }
  const explicitReason = packaging.reason_code ?? packaging.reason ?? null;
  const finalDelivery = packaging.final_delivery ?? packaging.delivery ?? null;
  const normalized = normalizePackagingReceipt(packaging);
  // The packaging event can describe its own trim, but it cannot also be the
  // independent proof of the final outbound request. That proof must arrive
  // separately, observed by the sender.
  const finalEvidence = isObject(event.final_boundary) ? event.final_boundary : null;
  const finalKind = finalEvidence?.kind ?? finalEvidence?.boundary ?? null;
  const finalPresent = isObject(finalEvidence) && finalEvidence.observed === true &&
    finalKind === "final_request_boundary" &&
    finalEvidence.final_boundary_present !== false;
  const versionOf = (value) => {
    if (!isObject(value)) return null;
    return value.rule_version ?? value.version ?? null;
  };
  const candidateVersion = candidate.version_or_hash_or_unknown ?? candidate.version ?? null;
  const packagingVersion = versionOf(packaging);
  const entryVersion = versionOf(
    Array.isArray(packaging.entries)
      ? packaging.entries.find((entry) => isObject(entry) && entry.rule_id === candidate.rule_id)
      : null,
  );
  // Missing identity fields are not wildcards: both the packaging receipt and
  // the independent final-boundary proof must name the same host/session/
  // request, and a known rule version must be bound on both sides.
  const knownVersion = typeof candidateVersion === "string" && candidateVersion !== "unknown";
  const providedVersions = [packagingVersion, entryVersion]
    .filter((value) => typeof value === "string" && value !== "unknown");
  const versionMatches = !knownVersion || (providedVersions.length > 0 &&
    providedVersions.every((value) => value === candidateVersion));
  const identityMatches = versionMatches &&
    packaging.host === host && packaging.session_id === sessionId &&
    packaging.request_id === requestId &&
    (!finalPresent || (finalEvidence.host === host &&
      finalEvidence.session_id === sessionId &&
      finalEvidence.request_id === requestId));
  if (!identityMatches) {
    return makeReceipt({
      candidate, host, session_id: sessionId, request_id: requestId,
      event_id: event.event_id ?? null, delivery_state: "unknown",
      reason_code: "receipt_request_mismatch", boundary: "none",
      final_boundary_present: finalPresent, packaging_receipt: normalized,
      transport_state: transport,
      evidence: { version_matches: versionMatches },
    });
  }
  if (explicitReason && finalDelivery === "not_delivered") {
    const reason = String(explicitReason).toLowerCase();
    const reasonCode = reason === "budget" || reason === "budget_cropped"
      ? "budget_cropped"
      : reason === "compaction" || reason === "compressed" || reason === "compressed_cropped"
        ? "compressed_cropped" : "not_delivered";
    const entries = Array.isArray(packaging.entries) ? packaging.entries : [];
    const candidateEntry = entries.find((entry) =>
      isObject(entry) && entry.rule_id === candidate.rule_id) ?? null;
    const perItemExcluded = candidateEntry !== null &&
      (candidateEntry.included === false || candidateEntry.excluded === true);
    const finalExcludedIds = Array.isArray(finalEvidence?.excluded_rule_ids)
      ? finalEvidence.excluded_rule_ids : [];
    const finalIncludedIds = Array.isArray(finalEvidence?.included_rule_ids)
      ? finalEvidence.included_rule_ids : null;
    const finalIncludes = finalIncludedIds !== null && finalIncludedIds.includes(candidate.rule_id);
    // The independent sender proof must show this specific rule absent from
    // the complete outbound request, not merely omit the list.
    const finalProvesAbsence = finalExcludedIds.includes(candidate.rule_id) ||
      (finalIncludedIds !== null && !finalIncludedIds.includes(candidate.rule_id));
    if (finalIncludes) {
      return makeReceipt({
        candidate, host, session_id: sessionId, request_id: requestId,
        event_id: event.event_id ?? null, delivery_state: "unknown",
        reason_code: "receipt_boundary_conflict", boundary: "final_request_boundary",
        final_boundary_present: true, packaging_receipt: normalized,
        transport_state: transport,
        evidence: { packaging_event: true, final_boundary_includes_rule: true },
      });
    }
    if (!finalPresent || !finalProvesAbsence) {
      return makeReceipt({
        candidate, host, session_id: sessionId, request_id: requestId,
        event_id: event.event_id ?? null, delivery_state: "unknown",
        reason_code: "final_boundary_unproven", boundary: "none",
        final_boundary_present: finalPresent, packaging_receipt: normalized,
        transport_state: transport,
        evidence: { packaging_event: true, independent_final_boundary: false },
      });
    }
    if (!candidateEntry || !perItemExcluded) {
      return makeReceipt({
        candidate, host, session_id: sessionId, request_id: requestId,
        event_id: event.event_id ?? null, delivery_state: "unknown",
        reason_code: "receipt_entry_missing",
        boundary: "final_request_boundary",
        final_boundary_present: true, packaging_receipt: normalized,
        transport_state: transport,
        evidence: { packaging_event: true, per_item_exclusion_missing: true },
      });
    }
    return makeReceipt({
      candidate, host, session_id: sessionId, request_id: requestId,
      event_id: event.event_id ?? null, delivery_state: "not_delivered",
      reason_code: reasonCode,
      boundary: "final_request_boundary",
      final_boundary_present: finalPresent,
      packaging_receipt: normalized, transport_state: transport,
      evidence: { packaging_event: true, independent_final_boundary: true },
    });
  }
  if (finalDelivery === "delivered") {
    const entries = Array.isArray(packaging.entries) ? packaging.entries : [];
    const candidateEntry = entries.find((entry) =>
      isObject(entry) && entry.rule_id === candidate.rule_id) ?? null;
    const finalIncludedIds = Array.isArray(finalEvidence?.included_rule_ids)
      ? finalEvidence.included_rule_ids : null;
    const finalExcludedIds = Array.isArray(finalEvidence?.excluded_rule_ids)
      ? finalEvidence.excluded_rule_ids : [];
    // Delivered needs a positive inclusion record on the independent final
    // boundary. An exclusion list that merely omits the rule, or a boundary
    // with neither list, cannot prove that the rule entered the request.
    const finalBoundarySets = finalPresent
      ? boundarySets(finalEvidence)
      : { excluded: new Set(), included: null };
    const evidence = inclusionEvidence(
      finalBoundarySets.excluded, finalBoundarySets.included, candidate.rule_id,
    );
    const contradictory = finalPresent && evidence.contradictory;
    if (contradictory) {
      return makeReceipt({
        candidate, host, session_id: sessionId, request_id: requestId,
        event_id: event.event_id ?? null, delivery_state: "unknown",
        reason_code: "receipt_boundary_conflict", boundary: "final_request_boundary",
        final_boundary_present: finalPresent, packaging_receipt: normalized,
        transport_state: transport,
        evidence: { packaging_event: true, conflicting_boundary_lists: true },
      });
    }
    const provenIncluded = finalPresent && evidence.positive;
    if (!provenIncluded || !candidateEntry) {
      return makeReceipt({
        candidate, host, session_id: sessionId, request_id: requestId,
        event_id: event.event_id ?? null, delivery_state: "unknown",
        reason_code: provenIncluded ? "receipt_entry_missing" : "final_boundary_unproven",
        boundary: finalPresent ? "final_request_boundary" : "none",
        final_boundary_present: finalPresent, packaging_receipt: normalized,
        transport_state: transport,
        evidence: { packaging_event: true, independent_final_boundary: provenIncluded },
      });
    }
    const pkgExcluded = Array.isArray(packaging.excluded_rule_ids) &&
      packaging.excluded_rule_ids.includes(candidate.rule_id);
    if (candidateEntry.included !== true || candidateEntry.excluded === true || pkgExcluded) {
      return makeReceipt({
        candidate, host, session_id: sessionId, request_id: requestId,
        event_id: event.event_id ?? null, delivery_state: "unknown",
        reason_code: "receipt_boundary_conflict", boundary: "final_request_boundary",
        final_boundary_present: finalPresent, packaging_receipt: normalized,
        transport_state: transport,
        evidence: { packaging_event: true, conflicting_packaging_inclusion: true },
      });
    }
    return makeReceipt({
      candidate, host, session_id: sessionId, request_id: requestId,
      event_id: event.event_id ?? null, delivery_state: "delivered",
      reason_code: "delivered", boundary: "final_request_boundary",
      final_boundary_present: true, packaging_receipt: normalized,
      transport_state: transport, evidence: { packaging_event: true },
    });
  }
  return makeReceipt({
    candidate, host, session_id: sessionId, request_id: requestId,
    event_id: event.event_id ?? null, delivery_state: "unknown",
    reason_code: "unknown", boundary: "none", final_boundary_present: false,
    packaging_receipt: normalized, transport_state: transport,
    evidence: { packaging_event: true },
  });
}

/**
 * Pure-JS validation of the receipt contract. Mirrors the allOf guards in
 * spec/rule-delivery-receipt.schema.json so callers do not need Ajv.
 */
export function validateReceipt(receipt) {
  const errors = [];
  if (!isObject(receipt)) return { ok: false, errors: ["not_an_object"] };
  const required = [
    "schema_version", "receipt_id", "host", "session_id", "request_id",
    "event_id", "delivery_state", "reason_code", "boundary",
    "final_boundary_present", "packaging_receipt", "candidate",
  ];
  for (const key of required) {
    if (!Object.hasOwn(receipt, key)) errors.push(`missing_${key}`);
  }
  if (receipt.schema_version !== "1.0") errors.push("invalid_schema_version");
  if (!["delivered", "not_delivered", "unknown", "not_applicable", "mixed"].includes(receipt.delivery_state)) {
    errors.push("invalid_delivery_state");
  }
  if (!REASON_CODES.includes(receipt.reason_code)) errors.push("invalid_reason_code");
  if (!BOUNDARIES.has(receipt.boundary)) errors.push("invalid_boundary");
  if (typeof receipt.final_boundary_present !== "boolean") errors.push("invalid_final_boundary_present");
  if (receipt.packaging_receipt !== null && !isObject(receipt.packaging_receipt)) {
    errors.push("invalid_packaging_receipt");
  }
  if (!isObject(receipt.candidate)) {
    errors.push("invalid_candidate");
  } else {
    if (typeof receipt.candidate.rule_id !== "string" || receipt.candidate.rule_id.length === 0) {
      errors.push("invalid_candidate_rule_id");
    }
    if (typeof receipt.candidate.version_or_hash_or_unknown !== "string") {
      errors.push("invalid_candidate_version");
    }
  }
  if (receipt.reason_code === "budget_cropped" || receipt.reason_code === "compressed_cropped") {
    if (receipt.delivery_state !== "not_delivered") errors.push("trim_reason_requires_not_delivered");
    const reason = isObject(receipt.packaging_receipt) ? receipt.packaging_receipt.reason : null;
    if (typeof reason !== "string" || reason.length === 0) {
      errors.push("trim_reason_requires_packaging_reason");
    }
  }
  if (receipt.final_boundary_present === false && receipt.delivery_state !== "unknown") {
    errors.push("missing_final_boundary_forces_unknown");
  }
  if (receipt.delivery_state === "delivered" &&
      receipt.final_boundary_present !== true &&
      receipt.boundary !== "host_request_assembled") {
    errors.push("delivered_requires_boundary");
  }
  return { ok: errors.length === 0, errors };
}

export function summarizeReceipts(receipts) {
  const rows = Array.isArray(receipts) ? receipts : [];
  return {
    total: rows.length,
    delivery_state: summaryState(rows.map((row) => row.delivery_state)),
    reason_code: summaryReason(rows.map((row) => row.reason_code)),
    delivered: rows.filter((row) => row.delivery_state === "delivered").map((row) => row.candidate.rule_id),
    not_delivered: rows.filter((row) => row.delivery_state === "not_delivered").map((row) => row.candidate.rule_id),
    unknown: rows.filter((row) => row.delivery_state === "unknown").map((row) => row.candidate.rule_id),
    not_applicable: rows.filter((row) => row.delivery_state === "not_applicable").map((row) => row.candidate.rule_id),
  };
}
