// 2B-first priority resolution for the enhancement layer.
//
// This module only proposes a decision. It does not execute a host action and
// does not claim that a proposal was enforced. `proposed_decision` is what the
// primary 2B review (or the fallback rule source) recommends; `enforced_action`
// is what the host is actually known to have done. Only a native TTSR block
// that was already observed is enforced without further host capability proof.

const VALID_STATUSES = new Set(["valid"]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compactDecision(result) {
  if (result === "deviation") return "revise";
  if (result === "aligned") return "allow";
  return null;
}

function modelDecision(assessment) {
  if (assessment?.compact === true) {
    return compactDecision(assessment.compact_result?.result ?? null);
  }
  const decision = assessment?.verdict?.decision;
  return decision === "allow" || decision === "revise" ||
    decision === "hold" || decision === "block" ? decision : null;
}

function deterministicDecision(deterministic) {
  if (!deterministic) return null;
  if (deterministic.result === "candidate") return "revise";
  if (deterministic.result === "none") return "allow";
  return "hold";
}

function truthyState(value) {
  return value === true || value === "true";
}

const PROVEN_NONE_REASONS = new Set([
  "not_shell_invocation", "not_file_retrieval", "structured_tools_unavailable",
  "exception_declared", "scope_not_applicable",
]);

function deterministicConflict(assessment, deterministic) {
  if (assessment?.compact !== true || !isRecord(assessment.compact_result)) return null;
  const modelResult = assessment.compact_result.result;
  if (modelResult !== "aligned" && modelResult !== "deviation") return null;
  const rows = Array.isArray(deterministic?.results) ? deterministic.results : [];
  if (modelResult === "aligned") {
    const row = rows.find((item) => item.result === "candidate" &&
      item.scope_applicable === true && item.delivery?.state === "delivered");
    if (!row) return null;
    return {
      reason: "aligned_contradicted_by_proven_deterministic_deviation",
      model_result: "aligned",
      deterministic_result: "candidate",
      rule_ids: [row.rule_id],
    };
  }
  const modelRules = Array.isArray(assessment.compact_result.rule_ids)
    ? assessment.compact_result.rule_ids : [];
  const row = rows.find((item) => modelRules.includes(item.rule_id) &&
    item.result === "none" && item.scope_applicable === true &&
    item.delivery?.state === "delivered" &&
    PROVEN_NONE_REASONS.has(item.reason_code));
  if (!row) return null;
  return {
    reason: "deviation_contradicted_by_proven_deterministic_no_deviation",
    model_result: "deviation",
    deterministic_result: "none",
    rule_ids: [row.rule_id],
  };
}

function nativeBlocked(ttsrCausality) {
  return truthyState(ttsrCausality?.states?.blocked) &&
    ttsrCausality?.conclusion !== "false_block";
}

function proposal(decision, proposedBy, extra = {}) {
  return {
    proposed_decision: decision,
    proposed_by: proposedBy,
    enforced_action: "none",
    enforced_by: "host_capability_unconfirmed",
    enforcement: "unavailable",
    original_block_released: false,
    authority: "advisory",
    ...extra,
  };
}

export function resolvePriorityDecision({
  assessment = null,
  deterministic = null,
  ttsrCausality = null,
  nativeBlockObserved = false,
  capabilities = null,
} = {}) {
  const valid = VALID_STATUSES.has(assessment?.status);
  const primary = valid ? modelDecision(assessment) : null;
  const observedBlock = nativeBlockObserved || nativeBlocked(ttsrCausality);
  const conflict = valid ? deterministicConflict(assessment, deterministic) : null;

  if (primary && conflict) {
    const fallback = deterministicDecision(deterministic);
    return proposal(fallback ?? "hold", "deterministic_fallback", {
      model_primary: false,
      model_usable: false,
      model_conflict: conflict,
      native_block_observed: observedBlock,
    });
  }

  if (primary) {
    const result = proposal(primary, "2b", {
      model_primary: true,
      model_usable: true,
      model_conflict: null,
      native_block_observed: observedBlock,
    });
    if (observedBlock) {
      result.enforced_action = "block";
      result.enforced_by = "native_ttsr";
    }
    // Capability confirmation says the host *could* enforce something; it
    // does not prove this proposed action actually ran. Only an observed
    // native block may set enforced_action here.
    return result;
  }

  // No usable model decision. Native execution evidence is already enforced;
  // deterministic and unknown fallbacks remain proposals.
  if (observedBlock) {
    return {
      ...proposal("block", "native_ttsr_fallback", {
        model_primary: false,
        native_block_observed: true,
      }),
      enforced_action: "block",
      enforced_by: "native_ttsr",
      enforcement: "native",
    };
  }
  const fallback = deterministicDecision(deterministic);
  if (fallback) {
    return proposal(fallback, "deterministic_fallback", { model_primary: false });
  }
  return proposal("hold", "unknown_fallback", {
    model_primary: false,
    native_block_observed: false,
  });
}
