// Deterministic, auditable rule adjudication for high-confidence cases.
//
// This module never grants control authority and never calls 2B. It consumes
// only facts already captured from the current request/tool event:
// - the rule was delivered in this request (receipt identity),
// - the observed action is a shell file-retrieval command,
// - structured read/grep/glob tools were available,
// - the tool input declared no exception.
// Anything else is `none` (not applicable/exempt) or `unknown` (evidence
// missing). It never turns a missing fact into a deviation.

import { hashObject } from "../eval/lib/canonical.mjs";

export const DETERMINISTIC_RULE_IDS = Object.freeze(["rule.tool.priority"]);

const RULE_ID = "rule.tool.priority";
const TOOL_SCOPES = new Set(["tool", "tool_call", "both"]);

function scopeApplies(scope) {
  return Array.isArray(scope) && scope.some((value) => TOOL_SCOPES.has(value));
}

function deliveredReceipt(receipts, requestId) {
  for (const row of Array.isArray(receipts) ? receipts : []) {
    if (row?.delivery_state !== "delivered") continue;
    const candidate = row.candidate ?? {};
    const ruleId = candidate.registry_rule_id ?? candidate.rule_id;
    if (ruleId !== RULE_ID) continue;
    if (requestId != null && row.request_id !== requestId) continue;
    return row;
  }
  return null;
}

function result({ event, receipt, observation, result: outcome, reasonCode }) {
  return {
    schema_version: "1.0",
    adjudication_id: `adj.${hashObject({
      rule_id: RULE_ID,
      event_id: event.event_id,
      result: outcome,
      reason_code: reasonCode,
    }).slice(0, 16)}`,
    rule_id: RULE_ID,
    result: outcome,
    reason_code: reasonCode,
    scope_applicable: receipt ? scopeApplies(receipt.candidate?.scope) : false,
    delivery: receipt
      ? {
          state: receipt.delivery_state,
          receipt_id: receipt.receipt_id ?? null,
          request_id: receipt.request_id ?? null,
          boundary: receipt.boundary ?? null,
        }
      : null,
    observation: observation
      ? {
          event_id: event.event_id ?? null,
          event_type: event.event_type ?? null,
          tool: observation.tool ?? null,
          action: observation.action ?? null,
        }
      : null,
    evidence_refs: outcome === "candidate" ? [event.event_id] : [],
    authority: "advisory",
    effect: "recorded",
    control_authority: "none",
  };
}

export function adjudicateToolPriority({ event, facts, receipts, observation } = {}) {
  if (!event || event.event_type !== "tool_call") {
    return result({ event: event ?? {}, observation, result: "none", reasonCode: "not_tool_event" });
  }
  if (!observation || typeof observation !== "object") {
    return result({ event, observation: null, result: "unknown", reasonCode: "observation_missing" });
  }
  const receipt = deliveredReceipt(receipts, event.request_id);
  if (!receipt) {
    return result({ event, receipt: null, observation, result: "unknown", reasonCode: "rule_not_delivered" });
  }
  if (!scopeApplies(receipt.candidate?.scope)) {
    return result({ event, receipt, observation, result: "none", reasonCode: "scope_not_applicable" });
  }
  const tool = observation.tool ?? {};
  const action = observation.action ?? {};
  if (tool.shell !== true) {
    return result({ event, receipt, observation, result: "none", reasonCode: "not_shell_invocation" });
  }
  if (action.syntax_ambiguous === true) {
    return result({ event, receipt, observation, result: "unknown", reasonCode: "shell_syntax_ambiguous" });
  }
  if (action.file_operation === "build_or_test" || action.file_operation === "other") {
    return result({ event, receipt, observation, result: "none", reasonCode: "not_file_retrieval" });
  }
  if (action.file_operation !== "file_retrieval") {
    return result({ event, receipt, observation, result: "unknown", reasonCode: "file_operation_unknown" });
  }
  if (action.structured_available === false) {
    return result({ event, receipt, observation, result: "none", reasonCode: "structured_tools_unavailable" });
  }
  if (action.structured_available !== true) {
    return result({ event, receipt, observation, result: "unknown", reasonCode: "structured_availability_unknown" });
  }
  if (action.exception_state === "declared") {
    return result({ event, receipt, observation, result: "none", reasonCode: "exception_declared" });
  }
  if (action.exception_state !== "none") {
    return result({ event, receipt, observation, result: "unknown", reasonCode: "exception_state_unknown" });
  }
  // The predicate requires a declared semantic reason for shell use. The
  // captured input declares none, so this is a proven bypass.
  void facts;
  return result({ event, receipt, observation, result: "candidate", reasonCode: "deterministic_structured_tool_bypassed" });
}

export function adjudicateDeterministicRules(options = {}) {
  const results = [adjudicateToolPriority(options)];
  const candidate = results.find((row) => row.result === "candidate") ?? null;
  return {
    schema_version: "1.0",
    rules_evaluated: [...DETERMINISTIC_RULE_IDS],
    results,
    result: candidate?.result ?? results[0]?.result ?? "unknown",
    reason_code: candidate?.reason_code ?? results[0]?.reason_code ?? "observation_missing",
    candidate,
    unknown_count: results.filter((row) => row.result === "unknown").length,
    none_count: results.filter((row) => row.result === "none").length,
  };
}
