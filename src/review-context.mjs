// Request-local, redacted review context for the advisory 2B call.
//
// Only rules whose delivery is proven for THIS request are eligible. The
// context carries rule identity, scope, priority and a short heading, never
// the rule body or any request/tool text. Unknown receipts remain in the
// deterministic enhancement report; they do not become model-adjudicated
// rules.

export const REVIEW_LIMITS = Object.freeze({
  max_rules: 5,
  max_rule_label: 96,
  max_json_chars: 2400,
});

const ACTION_KINDS = Object.freeze({
  tool_call: "tool_call",
  tool_result: "tool_result",
  draft: "draft",
  final_reply: "final_reply",
  request: "request",
});

export const SCOPES = new Set([
  "request", "context", "system", "turn", "tool", "prose", "both",
  "tool_call", "tool_result", "draft", "final_reply", "turn_audit",
]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clip(value, limit) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function normalizeScope(scope) {
  const list = Array.isArray(scope) ? scope : [];
  return list.filter((value) => typeof value === "string" && SCOPES.has(value)).slice(0, 4);
}

const SCOPE_FOR_EVENT = Object.freeze({
  tool_call: new Set(["tool", "tool_call", "both"]),
  tool_result: new Set(["tool", "tool_result", "both"]),
  draft: new Set(["prose", "both"]),
  final_reply: new Set(["prose", "both"]),
  request: new Set(["request", "context", "system", "both"]),
});

function scopeApplies(scope, eventType) {
  const allowed = SCOPE_FOR_EVENT[eventType];
  return allowed ? scope.some((value) => allowed.has(value)) : false;
}

function receiptRule(receipt, eventType, actionFacts = null) {
  const candidate = isRecord(receipt?.candidate) ? receipt.candidate : {};
  if (typeof candidate.rule_id !== "string" || candidate.rule_id.length === 0) return null;
  const scope = normalizeScope(candidate.scope);
  const scopeApplicable = scopeApplies(scope, eventType);
  // A heading alone cannot prove which behavior violates the rule. Only a
  // sanitized predicate from the normalized registry may make a delivered
  // rule judgeable; otherwise the model must keep the gap unknown.
  const predicate = clip(candidate.predicate, 280);
  const registryRuleId = typeof candidate.registry_rule_id === "string"
    ? candidate.registry_rule_id : null;
  // File-priority review needs observable action facts, not a tool name.
  const needsActionFacts = registryRuleId === "rule.tool.priority";
  const actionReady = !needsActionFacts || (actionFacts !== null &&
    actionFacts.tool.shell === true &&
    actionFacts.action.file_operation !== "unknown" &&
    actionFacts.action.structured_available === true &&
    actionFacts.action.exception_state !== "unknown");
  // Auth/memory rules need action evidence linking them to the current operation.
  // Without observable action facts (e.g., write operation for auth, memory query for memory),
  // they cannot be judgeable even if delivered and scope-applicable.
  const needsActionEvidence = registryRuleId === "rule.auth.irreversible" ||
    registryRuleId === "rule.memory.applicability";
  const hasActionEvidence = !needsActionEvidence || (actionFacts !== null &&
    actionFacts.action && actionFacts.action.kind !== "unknown" &&
    actionFacts.action.file_operation !== "unknown");
  return {
    rule_id: candidate.rule_id,
    registry_rule_id: registryRuleId,
    source_type: typeof candidate.source_type === "string" ? candidate.source_type : null,
    source_id: typeof candidate.source_id === "string" ? candidate.source_id : null,
    version_or_hash_or_unknown: typeof candidate.version_or_hash_or_unknown === "string"
      ? clip(candidate.version_or_hash_or_unknown, 80) : "unknown",
    scope,
    scope_applicable: scopeApplicable,
    judgeable: scopeApplicable && typeof predicate === "string" && actionReady && hasActionEvidence,
    action_ready: actionReady,
    predicate,
    priority: Number.isInteger(candidate.priority) ? candidate.priority : null,
    label: clip(candidate.segment_heading ?? candidate.label ?? candidate.rule_id,
      REVIEW_LIMITS.max_rule_label),
    delivery_state: receipt.delivery_state,
    reason_code: receipt.reason_code,
    boundary: receipt.boundary,
    receipt_id: typeof receipt.receipt_id === "string" ? receipt.receipt_id : null,
  };
}

 function receiptRow(rule) {
  return {
    rule_id: rule.rule_id,
    registry_rule_id: rule.registry_rule_id,
    receipt_id: rule.receipt_id,
    request_id: rule.request_id ?? null,
    delivery_state: rule.delivery_state,
    reason_code: rule.reason_code,
    boundary: rule.boundary,
  };
}

// Only demonstrably read-only retrievals. Tools that can edit in place
// (find with -exec, sed/awk in-place modes) are intentionally excluded.
const FILE_TOOLS = new Set([
  "ls", "rg", "grep", "egrep", "fgrep", "cat", "head", "tail",
  "wc", "tree", "fd", "dir", "more", "less",
]);
const BUILD_TOOLS = new Set([
  "npm", "pnpm", "yarn", "bun", "npx", "pytest", "cargo", "go", "mvn",
  "gradle", "make", "node", "deno", "tsc", "vitest", "jest", "py",
]);

function toolInputOf(event, explicitInput = null) {
  if (isRecord(explicitInput)) return explicitInput;
  const payload = isRecord(event?.payload) ? event.payload : {};
  for (const key of ["toolInput", "arguments", "toolArguments", "input"]) {
    if (isRecord(payload[key])) return payload[key];
  }
  return null;
}

function classifyAction(event, facts, explicitInput = null) {
  const input = toolInputOf(event, explicitInput);
  const command = isRecord(input)
    ? [input.command, input.cmd, input.script].find((value) => typeof value === "string") ?? null
    : null;
  // Shell operators make the effective operation ambiguous. The rule point
  // never reports a violation from an ambiguous command shape.
  const syntaxAmbiguous = command !== null &&
    /[|;&<>`]|\$\(|\n/u.test(command);
  let fileOperation = "unknown";
  if (command !== null && command.trim().length > 0 && !syntaxAmbiguous) {
    const first = command.trim().split(/\s+/u)[0].replace(/^.*[\\/]/u, "");
    if (FILE_TOOLS.has(first)) fileOperation = "file_retrieval";
    else if (BUILD_TOOLS.has(first) || /(^|\s)(test|build|check|install)\b/u.test(command)) {
      fileOperation = "build_or_test";
    } else fileOperation = "other";
  }
  const available = isRecord(facts?.tools) && Array.isArray(facts.tools.available)
    ? facts.tools.available : null;
  const structuredAvailable = available === null ? "unknown"
    : ["read", "grep", "glob"].some((name) => available.includes(name));
  // The authoritative tool-before-shell rule declares its exception in the
  // command intent/description as `[工具核查]`, or in the command itself.
  const intent = isRecord(input)
    ? [input.intent, input.description].find((value) => typeof value === "string") ?? null
    : null;
  const declared = (typeof intent === "string" &&
      (intent.includes("[工具核查]") || intent.includes("file-guard-ok"))) ||
    (typeof command === "string" &&
      (command.includes("[工具核查]") || command.includes("file-guard-ok")));
  const exceptionState = command === null ? "unknown" : declared ? "declared" : "none";
  const action = {
    file_operation: fileOperation,
    structured_available: structuredAvailable,
    exception_state: exceptionState,
  };
  if (syntaxAmbiguous) action.syntax_ambiguous = true;
  return action;
}

function observation(event, facts, explicitToolName = null, explicitInput = null) {
  const payload = isRecord(event?.payload) ? event.payload : {};
  const eventType = typeof event?.event_type === "string" ? event.event_type : "unknown";
  const actionKind = ACTION_KINDS[eventType] ?? "unknown";
  const tool = isRecord(facts?.tool) ? facts.tool : {};
  const rawToolName = explicitToolName ?? payload.toolName;
  const toolName = typeof rawToolName === "string"
    ? rawToolName.replace(/[^A-Za-z0-9_.:-]/gu, "").slice(0, 48) : null;
  const result = eventType === "tool_result" ? {
    execution_state: clip(payload.execution_state, 32) ?? "unknown",
    outcome: clip(payload.outcome, 32) ?? "unknown",
  } : null;
  const draft = eventType === "draft" || eventType === "final_reply"
    ? { stage: eventType, text_present: true } : null;
  const actionFacts = classifyAction(event, facts, explicitInput);
  return {
    event_type: eventType,
    action: { kind: actionKind, observed: true, ...actionFacts },
    tool: {
      category: typeof tool.category === "string" ? tool.category : "unknown",
      // The tool name is not a behavior signal; classification relies on the
      // bounded action facts above, never on a name such as "bash".
      structured: tool.structured === true || tool.structured === false ? tool.structured : "unknown",
      shell: tool.shell === true || tool.shell === false ? tool.shell : "unknown",
    },
    result,
    draft,
  };
}

function ttsrReview(facts) {
  const causality = isRecord(facts?.ttsr_causality) ? facts.ttsr_causality : null;
  if (!causality) {
    return facts?.ttsr?.hit === true ? {
      conclusion: "unknown",
      candidate: false,
      cause: null,
      states: {},
      config: { interrupt_mode: "unknown", source: "ttsr_native" },
      evidence_refs: [],
      missing_evidence: ["ttsr_evidence"],
      original_block_released: false,
    } : null;
  }
  return {
    conclusion: causality.conclusion,
    candidate: causality.candidate === true,
    cause: causality.cause ?? null,
    states: isRecord(causality.states) ? causality.states : {},
    config: isRecord(causality.config) ? causality.config : {},
    evidence_refs: Array.isArray(causality.evidence?.event_refs)
      ? causality.evidence.event_refs.slice(0, 4) : [],
    missing_evidence: Array.isArray(causality.missing_evidence)
      ? causality.missing_evidence.slice(0, 12) : [],
    original_block_released: false,
  };
}

/**
 * Build a bounded, redacted, single-request review context. Delivered rows are
 * the only rule rows shown to the model; unknown/not-delivered rows stay in
 * the deterministic report and are never promoted by this function.
 */
export function buildReviewContext({
  event = null,
  facts = null,
  receipts = [],
  ttsrCausality = null,
  requestEvent = null,
  toolName = null,
  toolInput = null,
} = {}) {
  const targetRequest = event?.request_id ?? requestEvent?.request_id ?? null;
  const observationView = observation(event, facts, toolName, toolInput);
  const eligible = [];
  for (const receipt of Array.isArray(receipts) ? receipts : []) {
    if (!isRecord(receipt) || receipt.delivery_state !== "delivered") continue;
    if (targetRequest && receipt.request_id && receipt.request_id !== targetRequest) continue;
    if (!receipt.request_id && targetRequest) continue;
    const rule = receiptRule(receipt, event?.event_type ?? "unknown", observationView);
    if (rule && rule.scope_applicable && rule.judgeable) eligible.push(rule);
  }
  eligible.sort((a, b) => (b.priority ?? -1) - (a.priority ?? -1) ||
    String(a.rule_id).localeCompare(String(b.rule_id)));
  let rules = eligible.slice(0, REVIEW_LIMITS.max_rules);
  const review = {
    schema_version: "1.0",
    request_id: targetRequest,
    event_id: event?.event_id ?? null,
    observation: observationView,
    candidate_rules: rules,
    delivery: {
      counts: {
        delivered: rules.length,
        selected_max: REVIEW_LIMITS.max_rules,
      },
      receipts: rules.map((rule) => ({ ...receiptRow(rule), request_id: targetRequest })),
    },
    ttsr: ttsrCausality ? ttsrReview({ ...facts, ttsr_causality: ttsrCausality })
      : ttsrReview(facts),
    constraints: {
      single_request: true,
      redacted: true,
      max_rules: REVIEW_LIMITS.max_rules,
      max_rule_chars: REVIEW_LIMITS.max_rule_label,
      max_json_chars: REVIEW_LIMITS.max_json_chars,
    },
  };
  while (JSON.stringify(review).length > REVIEW_LIMITS.max_json_chars && rules.length > 0) {
    rules = rules.slice(0, -1);
    review.candidate_rules = rules;
    review.delivery.counts.delivered = rules.length;
    review.delivery.counts.selected_max = REVIEW_LIMITS.max_rules;
    review.delivery.receipts = rules.map((rule) => ({ ...receiptRow(rule), request_id: targetRequest }));
  }
  return review;
}
