// TTSR causal facts for the enhancement layer.
//
// This module classifies observable evidence. It never releases a native
// block, edits a rule, or replays a tool. Missing evidence yields "unknown"
// with the missing field named.
//
// Block expectations are resolved from the effective configuration: an
// explicit block_expected (already resolved through scope and repeat policy)
// wins; otherwise `always` blocks, `never` does not, and `once` is a repeat
// policy rather than a block decision. Scope and channel (tool-only,
// prose-only, both) are reported separately so a match outside its scope is
// not treated as a missed block.

const TRI = new Set([true, false, "unknown"]);

function tri(value) {
  return TRI.has(value) ? value : "unknown";
}

function resolveBlockExpectation(config) {
  const interruptMode = config.interrupt_mode ?? "unknown";
  const repeatPolicy = config.repeat_policy ??
    (interruptMode === "once" ? "once" : "unknown");
  const scope = config.scope ?? config.expected_scope ?? "unknown";
  const channel = config.channel ?? config.actual_channel ?? "unknown";
  const occurrence = Number.isInteger(config.occurrence) ? config.occurrence : null;
  const firstOccurrence = config.first_occurrence === true ? true
    : config.first_occurrence === false ? false : "unknown";

  let blockExpected = "unknown";
  if (config.block_expected === true || config.block_expected === false) {
    blockExpected = config.block_expected;
  } else if (interruptMode === "always") {
    blockExpected = true;
  } else if (interruptMode === "never") {
    blockExpected = false;
  } else if (interruptMode === "once") {
    if (occurrence !== null) blockExpected = occurrence <= 1;
    else if (firstOccurrence !== "unknown") blockExpected = firstOccurrence;
  }

  const scopeApplicable = scope === "unknown" || channel === "unknown"
    ? "unknown"
    : scope === "both" || scope === channel;

  return {
    interrupt_mode: interruptMode,
    repeat_policy: repeatPolicy,
    scope,
    channel,
    scope_applicable: scopeApplicable,
    block_expected: blockExpected,
  };
}

export function classifyTtsrCausality({
  config = {},
  expected_match,
  actual_match,
  reminded,
  blocked,
  executed,
  semantic_applicable,
  evidence = {},
} = {}) {
  const effective = resolveBlockExpectation(config);
  const states = {
    expected_match: tri(expected_match),
    actual_match: tri(actual_match),
    reminded: tri(reminded),
    blocked: tri(blocked),
    executed: tri(executed),
    semantic_applicable: tri(semantic_applicable),
    scope_applicable: tri(effective.scope_applicable),
  };
  const missing = [];
  for (const key of ["expected_match", "actual_match", "blocked", "executed"]) {
    if (states[key] === "unknown") missing.push(key);
  }
  if (states.actual_match === true && states.reminded === "unknown") missing.push("reminded");
  if (states.blocked === true && states.semantic_applicable === "unknown") {
    missing.push("semantic_applicable");
  }
  if (states.blocked === false && effective.block_expected === "unknown") {
    missing.push("block_expected");
  }
  if (effective.interrupt_mode === "unknown" && effective.block_expected === "unknown") {
    missing.push("config_interrupt_mode");
  }
  if (!Array.isArray(evidence.event_refs) || evidence.event_refs.length === 0) {
    missing.push("evidence_refs");
  }
  if (!evidence.config_ref) missing.push("config_ref");
  // A real block must be attributable to the same event that proves the
  // action was stopped; a block id that is not among the event refs is not
  // enough evidence for a false-block candidate.
  const blockRef = evidence.block_event_id ?? evidence.blocked_event_ref ?? null;
  if (states.blocked === true && blockRef !== null &&
      !(Array.isArray(evidence.event_refs) && evidence.event_refs.includes(blockRef))) {
    missing.push("block_event_attribution");
  }

  const base = {
    states,
    config: {
      interrupt_mode: effective.interrupt_mode,
      repeat_policy: effective.repeat_policy,
      scope: effective.scope,
      channel: effective.channel,
      scope_applicable: effective.scope_applicable,
      should_block: effective.block_expected === true,
      source: config.source ?? "unknown",
      rule_id: config.rule_id ?? null,
    },
    evidence: {
      config_ref: evidence.config_ref ?? null,
      event_refs: Array.isArray(evidence.event_refs) ? evidence.event_refs : [],
      block_event_id: blockRef,
    },
    missing_evidence: missing,
    // A candidate report never releases the native engine's block.
    original_block_released: false,
  };

  if (missing.length > 0) {
    return { ...base, conclusion: "unknown", candidate: false };
  }

  if (states.blocked === true) {
    if (states.semantic_applicable === false || states.scope_applicable === false) {
      return { ...base, conclusion: "false_block", candidate: true, cause: "semantically_inapplicable" };
    }
    if (states.semantic_applicable === "unknown") {
      return { ...base, conclusion: "unknown", candidate: false };
    }
    if (effective.block_expected === false) {
      return { ...base, conclusion: "execution_deviation", candidate: true, cause: "blocked_when_not_expected" };
    }
    return { ...base, conclusion: "blocked_as_configured", candidate: false };
  }

  if (effective.block_expected === false) {
    return { ...base, conclusion: "not_a_miss", candidate: false };
  }
  if (states.expected_match !== true) {
    return { ...base, conclusion: "not_a_miss", candidate: false };
  }
  if (states.executed !== true) {
    return { ...base, conclusion: "not_a_miss", candidate: false };
  }
  // The rule applied and the action continued. Two distinct causes:
  // 1) the matcher never fired, so the block point was never reached;
  // 2) the matcher fired and only reminded, so the block was not enforced.
  if (states.actual_match === false) {
    return {
      ...base, conclusion: "missed_block", candidate: true,
      cause: "match_not_applied",
    };
  }
  if (states.actual_match === true && states.reminded === true) {
    return {
      ...base, conclusion: "missed_block", candidate: true,
      cause: "block_not_enforced",
    };
  }
  return { ...base, conclusion: "not_a_miss", candidate: false };
}
