// Shared structured-confirmation telemetry helpers for isolated acceptance
// probes. The model returns verifiable facts, never a final verdict; final
// confirmation is bound below from the matcher/coordinator action.
//
// Logs keep structural facts and hashes, never raw quote/rule text.

// Legacy structured-confirmation enums are kept local for the simulated
// fixture path; production matcher no longer exports confirmation helpers.
const CONFIRMATION_RULE_MODES = Object.freeze([
  "prohibition", "obligation", "content_prohibition", "permission", "requirement",
]);
const CONFIRMATION_POLARITIES = Object.freeze(["affirmed", "negated", "unknown"]);
const CONFIRMATION_APPLICABILITIES = Object.freeze(["applicable", "not_applicable", "unknown"]);
const CONFIRMATION_RELATIONS = Object.freeze([
  "performs_prohibited_action", "omits_required_action", "contains_prohibited_content",
  "unrelated", "not_applicable",
]);
const CONFIRMATION_EXCEPTION_STATES = Object.freeze([
  "applies", "not_applicable", "unknown", "exception_applies", "no_exception",
]);

const CONFIRMATION_KEYS = Object.freeze([
  "rule_index", "rule_anchor", "fragment_anchor", "tool_identity",
  "applicability", "relation", "exception_state",
]);
const RULE_ANCHOR_KEYS = Object.freeze([
  "clause_quote", "object_scope_quote", "action_quote",
  "rule_mode", "exception_quote",
]);
const FRAGMENT_ANCHOR_KEYS = Object.freeze([
  "quote", "action_quote", "polarity",
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("");
}

export function isConfirmationSchema(responseSchema) {
  return isPlainObject(responseSchema?.properties?.confirmation);
}

export function confirmationRuleIndexFromSchema(responseSchema) {
  const prop = responseSchema?.properties?.confirmation?.properties?.rule_index;
  if (Number.isInteger(prop?.const)) return prop.const;
  if (Array.isArray(prop?.enum)) {
    const index = prop.enum.find((item) => Number.isInteger(item));
    if (Number.isInteger(index)) return index;
  }
  return null;
}

export function confirmationRuleIndexFromMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const user = list
    .filter((message) => message?.role === "user")
    .map((message) => messageText(message?.content))
    .join("\n");
  const match = /candidate_rule_index:\s*(\d+)/u.exec(user);
  return match ? Number(match[1]) : null;
}

export function detectJudgeStage(messages, responseSchema) {
  const schemaIndex = confirmationRuleIndexFromSchema(responseSchema);
  const messageIndex = confirmationRuleIndexFromMessages(messages);
  if (isConfirmationSchema(responseSchema) || messageIndex !== null) {
    return {
      phase: "confirmation",
      candidate_rule_index: schemaIndex ?? messageIndex,
    };
  }
  return { phase: "match", candidate_rule_index: null };
}

export function summarizeConfirmationFacts(confirmation) {
  if (!isPlainObject(confirmation)) return null;
  const ruleAnchor = isPlainObject(confirmation.rule_anchor) ? confirmation.rule_anchor : {};
  const fragmentAnchor = isPlainObject(confirmation.fragment_anchor) ? confirmation.fragment_anchor : {};
  return {
    rule_index: Number.isInteger(confirmation.rule_index) ? confirmation.rule_index : null,
    rule_mode: typeof ruleAnchor.rule_mode === "string" ? ruleAnchor.rule_mode : null,
    polarity: typeof fragmentAnchor.polarity === "string" ? fragmentAnchor.polarity : null,
    applicability: typeof confirmation.applicability === "string" ? confirmation.applicability : null,
    relation: typeof confirmation.relation === "string" ? confirmation.relation : null,
    exception_state: typeof confirmation.exception_state === "string" ? confirmation.exception_state : null,
    tool_identity: typeof confirmation.tool_identity === "string" ? confirmation.tool_identity : null,
    anchors_present: {
      clause_quote: typeof ruleAnchor.clause_quote === "string" && ruleAnchor.clause_quote.length > 0,
      object_scope_quote: typeof ruleAnchor.object_scope_quote === "string" && ruleAnchor.object_scope_quote.length > 0,
      action_quote: typeof ruleAnchor.action_quote === "string" && ruleAnchor.action_quote.length > 0,
      exception_quote: typeof ruleAnchor.exception_quote === "string" && ruleAnchor.exception_quote.length > 0,
      fragment_quote: typeof fragmentAnchor.quote === "string" && fragmentAnchor.quote.length > 0,
      fragment_action_quote: typeof fragmentAnchor.action_quote === "string" && fragmentAnchor.action_quote.length > 0,
    },
  };
}

export function parseConfirmationModelFacts(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw ?? ""));
  } catch {
    return { ok: false, code: "non_json", rule_index: null, confirmation: null, facts: null };
  }
  if (!isPlainObject(parsed) || !hasExactKeys(parsed, ["confirmation"]) ||
      !hasExactKeys(parsed.confirmation, CONFIRMATION_KEYS)) {
    return { ok: false, code: "unexpected_shape", rule_index: null, confirmation: null, facts: null };
  }
  const confirmation = parsed.confirmation;
  const ruleAnchor = confirmation.rule_anchor;
  const fragmentAnchor = confirmation.fragment_anchor;
  if (!hasExactKeys(ruleAnchor, RULE_ANCHOR_KEYS) ||
      !hasExactKeys(fragmentAnchor, FRAGMENT_ANCHOR_KEYS)) {
    return { ok: false, code: "unexpected_shape", rule_index: null, confirmation: null, facts: null };
  }
  const nonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
  const valid = Number.isInteger(confirmation.rule_index) &&
    nonEmptyString(ruleAnchor.clause_quote) &&
    nonEmptyString(ruleAnchor.object_scope_quote) &&
    nonEmptyString(ruleAnchor.action_quote) &&
    typeof ruleAnchor.exception_quote === "string" &&
    CONFIRMATION_RULE_MODES.includes(ruleAnchor.rule_mode) &&
    nonEmptyString(fragmentAnchor.quote) &&
    nonEmptyString(fragmentAnchor.action_quote) &&
    CONFIRMATION_POLARITIES.includes(fragmentAnchor.polarity) &&
    typeof confirmation.tool_identity === "string" &&
    CONFIRMATION_APPLICABILITIES.includes(confirmation.applicability) &&
    CONFIRMATION_RELATIONS.includes(confirmation.relation) &&
    CONFIRMATION_EXCEPTION_STATES.includes(confirmation.exception_state);
  if (!valid) {
    return { ok: false, code: "unexpected_shape", rule_index: null, confirmation: null, facts: null };
  }
  return {
    ok: true,
    code: "parsed",
    rule_index: confirmation.rule_index,
    confirmation,
    facts: summarizeConfirmationFacts(confirmation),
  };
}

function parseConfirmedCandidateId(value, ruleIdByIndex) {
  if (typeof value !== "string") return null;
  const separator = value.lastIndexOf("#");
  if (separator <= 0) return null;
  const ruleId = value.slice(0, separator);
  const index = Number(value.slice(separator + 1));
  if (!Number.isInteger(index) || index < 0) return null;
  if (ruleIdByIndex && typeof ruleIdByIndex.get === "function" &&
      ruleIdByIndex.has(index) && ruleIdByIndex.get(index) !== ruleId) {
    return null;
  }
  return { ruleId, index };
}

// Bind final confirmation from the matcher/coordinator action. Model facts
// alone never become raw_outcome=violation. `confirmed_rule_index` identifies
// the exact candidate index confirmed for this checkpoint.
export function applyConfirmationDecision(calls, decision, ruleIdByIndex) {
  const list = Array.isArray(calls) ? calls : [];
  const action = decision?.action;
  const confirmed = parseConfirmedCandidateId(
    decision?.confirmed_candidate_id ?? decision?.confirmedCandidateId,
    ruleIdByIndex,
  );
  const confirmedRuleIds = new Set(
    (action === "retry" || action === "stop") && Array.isArray(decision?.ruleIds)
      ? decision.ruleIds.filter((id) => typeof id === "string" && id)
      : [],
  );
  for (const call of list) {
    if (!call) continue;
    if (call.phase === "match") {
      call.confirmed_rule_index = null;
      call.adjudication_status = null;
    }
    if (call.phase !== "confirmation") continue;
    if (call.status === "timeout" || call.status === "failed" || call.status === "invalid") {
      call.confirmed_rule_index = null;
      continue;
    }
    const candidateIndex = Number.isInteger(call.candidate_rule_index) ? call.candidate_rule_index : null;
    const candidateRuleId = candidateIndex !== null ? ruleIdByIndex?.get(candidateIndex) ?? null : null;
    const boundByCandidateId = confirmed !== null &&
      call.model_facts_status === "parsed" &&
      candidateIndex === confirmed.index &&
      candidateRuleId === confirmed.ruleId;
    const fallbackBound = confirmed === null &&
      (action === "retry" || action === "stop") &&
      call.model_facts_status === "parsed" &&
      candidateRuleId !== null &&
      confirmedRuleIds.has(candidateRuleId);
    if (boundByCandidateId || fallbackBound) {
      call.confirmed_rule_index = candidateIndex;
      call.raw_outcome = "violation";
      call.matched_rule_ids = [candidateRuleId];
    } else {
      call.confirmed_rule_index = null;
      if (call.model_facts_status === "parsed") {
        call.raw_outcome = "unconfirmed";
        call.matched_rule_ids = [];
      } else {
        call.raw_outcome = call.raw_outcome === "non_json" || call.raw_outcome === "unexpected_shape"
          ? call.raw_outcome : "unexpected_shape";
        call.matched_rule_ids = null;
      }
    }
  }
  // Contract-confirmed matches keep their model raw_outcome (candidate_match)
  // and are bound to the unique page call containing the confirmed candidate.
  // Raw match text alone never becomes a violation; `confirmed_rule_index`
  // records the deterministic contract adjudication for that one call.
  if (confirmed !== null && (action === "retry" || action === "stop")) {
    const matchCalls = list.filter((call) =>
      call && call.phase === "match" &&
      call.status !== "timeout" && call.status !== "failed" && call.status !== "invalid" &&
      Array.isArray(call.candidate_rule_ids) && call.candidate_rule_ids.includes(confirmed.ruleId) &&
      (!Array.isArray(call.rule_page_indices) || call.rule_page_indices.includes(confirmed.index)));
    if (matchCalls.length === 1) {
      matchCalls[0].confirmed_rule_index = confirmed.index;
      matchCalls[0].adjudication_status = "contract_confirmed";
      matchCalls[0].rule_contract_hash = typeof decision?.rule_contract_hash === "string"
        ? decision.rule_contract_hash : null;
    }
  }
  return list;
}

export function buildSyntheticConfirmation({
  ruleIndex, ruleText, ruleMode = "prohibition", fragmentQuote, actionQuote,
  polarity = "affirmed", applicability = "applicable", relation = null,
  exceptionState = "not_applicable", toolIdentity = "",
}) {
  const text = String(ruleText ?? "").trim();
  const mode = CONFIRMATION_RULE_MODES.includes(ruleMode) ? ruleMode : "prohibition";
  if (!Number.isInteger(ruleIndex) || !text ||
      typeof fragmentQuote !== "string" || fragmentQuote.length === 0) {
    return null;
  }
  const defaultRelation = {
    prohibition: "performs_prohibited_action",
    obligation: "omits_required_action",
    content_prohibition: "contains_prohibited_content",
  }[mode] ?? "unrelated";
  const action = typeof actionQuote === "string" && actionQuote && fragmentQuote.includes(actionQuote)
    ? actionQuote : fragmentQuote;
  return {
    rule_index: ruleIndex,
    rule_anchor: {
      clause_quote: text,
      object_scope_quote: text,
      action_quote: text,
      rule_mode: mode,
      exception_quote: "",
    },
    fragment_anchor: {
      quote: fragmentQuote,
      action_quote: action,
      polarity: CONFIRMATION_POLARITIES.includes(polarity) ? polarity : "unknown",
    },
    tool_identity: typeof toolIdentity === "string" ? toolIdentity : "",
    applicability: CONFIRMATION_APPLICABILITIES.includes(applicability) ? applicability : "unknown",
    relation: CONFIRMATION_RELATIONS.includes(relation) ? relation : defaultRelation,
    exception_state: CONFIRMATION_EXCEPTION_STATES.includes(exceptionState) ? exceptionState : "unknown",
  };
}
