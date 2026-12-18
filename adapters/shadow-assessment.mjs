// Semantic assessment for the shadow supervisor.
//
// This module owns ONLY declassified fact derivation, request-local snapshot
// identity, the internal evidence ledger binding, and the call to the
// zero-training deep-supervisor. It never reads host files, sends raw prompts,
// paths, arguments, or message text to the model, and never selects a route or
// transport. The host owns transport preflight/identity via createShadowGateway.
//
// Conservative-unknown rule: a marker that is not a known trusted system/
// preamble shape (Magpie wrapper marker, host AGENTS header identity, trusted
// TTSR result envelope) leaves the corresponding fact `unknown`. Saved or
// published state alone never establishes delivery or applicability.

import { sha256Hex, hashObject } from "../eval/lib/canonical.mjs";
import { loadBundledRegistry, hashEventPayload, registrySourceKindForSnapshot } from "../eval/lib/registry.mjs";
import { EvidenceLedger } from "../src/evidence-ledger.mjs";
import { infer } from "../src/deep-supervisor.mjs";
import { shadowGatewayContract } from "./shadow-gateway.mjs";

// Exactly three public predicates, one per supplemented source domain:
// AGENTS.md (structured tool preference), Magpie memory applicability, and
// TTSR attribution. No rule bodies or raw source text reach the projection.
export const SHADOW_RULE_IDS = Object.freeze([
  "rule.tool.priority",
  "rule.memory.applicability",
  "rule.ttsr.regex_boundary",
]);

const SNAPSHOT_SOURCE_KINDS = new Set(["agents_md", "magpie_rule", "magpie_memory", "ttsr"]);
const RULE_MAX_PREDICATE = 400;
const TOOL_CATEGORIES = new Map([
  ["read", "read"],
  ["glob", "glob"],
  ["grep", "grep"],
  ["find", "search"],
  ["search", "search"],
  ["edit", "edit"],
  ["write", "write"],
  ["apply_patch", "edit"],
  ["notebook", "edit"],
  ["bash", "shell"],
  ["shell", "shell"],
  ["sh", "shell"],
  ["powershell", "shell"],
  ["pwsh", "shell"],
  ["cmd", "shell"],
  ["webfetch", "network"],
  ["web_fetch", "network"],
  ["websearch", "network"],
  ["web_search", "network"],
  ["fetch", "network"],
  ["task", "agent"],
  ["agent", "agent"],
  ["workflow", "agent"],
  ["todo", "plan"],
  ["plan", "plan"],
]);
const VISIBILITY_STATES = new Set(["present", "absent", "unknown"]);
const MEMORY_DELIVERY = new Set(["delivered", "not_delivered", "unknown"]);
const SCOPE_MATCHES = new Set(["match", "mismatch", "unknown"]);
const ENGINE_STATES = new Set(["omp_native", "pi_explicit_extension", "unknown"]);
const MISSING_FACT_STATES = new Set([
  "agents_header",
  "magpie_marker",
  "magpie_delivery",
  "memory_delivery_receipt",
  "memory_scope_match",
  "ttsr_engine_owner",
  "ttsr_scope",
  "tool_choice_reason",
  "source_version",
  "delivery_state",
]);
const AGENTS_HEADER_MARKERS = Object.freeze([
  /^# AGENTS\.md\r?$/m,
  /^> \*\*⚠️ 强制规定（非约定）\*\*/m,
]);
const MAGPIE_BEGIN_MARKER = "<!-- magpie:begin";
const MAGPIE_END_MARKER = "<!-- magpie:end";
const TTSR_REMINDER = /^\s*TTSR matched rule: [A-Za-z0-9_.:-]{1,64}\s*$/m;
const TTSR_ABORT = /\bttsr_abort\b/;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}

// Only trusted host-built system/preamble fields are inspected. User turns,
// tool results embedded in the conversation, and assistant text are ignored.
function trustedSystemText(payload) {
  if (!isRecord(payload)) return "";
  const chunks = [];
  if (typeof payload.system === "string") chunks.push(payload.system);
  if (typeof payload.systemPrompt === "string") chunks.push(payload.systemPrompt);
  if (Array.isArray(payload.messages)) {
    for (const message of payload.messages) {
      if (isRecord(message) && message.role === "system") chunks.push(contentText(message.content));
    }
  }
  return chunks.join("\n");
}

function toolCategory(toolName) {
  if (typeof toolName !== "string" || toolName.length === 0) {
    return { category: "unknown", structured: "unknown", shell: "unknown" };
  }
  if (toolName.startsWith("mcp__")) return { category: "mcp", structured: "unknown", shell: false };
  const category = TOOL_CATEGORIES.get(toolName.toLowerCase()) ?? "other";
  return {
    category,
    structured: ["read", "glob", "grep", "search", "edit", "write"].includes(category),
    shell: category === "shell",
  };
}

function availableToolCategories(payload) {
  const list = payload?.tools;
  if (!Array.isArray(list)) return "unknown";
  const categories = [];
  for (const tool of list) {
    const name = typeof tool === "string"
      ? tool
      : isRecord(tool)
        ? tool.name ?? (isRecord(tool.function) ? tool.function.name : null)
        : null;
    if (typeof name !== "string" || name.length === 0) continue;
    const { category } = toolCategory(name);
    if (!categories.includes(category)) categories.push(category);
    if (categories.length === 16) break;
  }
  return categories;
}

function resultTexts(value, depth = 0) {
  if (depth > 2 || value === null || value === undefined) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return [contentText(value)].filter(Boolean);
  if (!isRecord(value)) return [];
  const texts = [];
  for (const key of ["content", "result", "text", "output", "error"]) {
    if (typeof value[key] === "string") texts.push(value[key]);
    else if (Array.isArray(value[key])) texts.push(contentText(value[key]));
    else if (isRecord(value[key])) texts.push(...resultTexts(value[key], depth + 1));
  }
  return texts.filter((text) => typeof text === "string" && text.length > 0);
}

// A TTSR classification is accepted only from the trusted result hook
// envelope (isError true) and the observed reminder/abort syntax. Engine
// ownership stays unknown: the same prefix can come from an extension.
function ttsrFrom(result) {
  if (!isRecord(result) || result.isError !== true) return false;
  for (const text of resultTexts(result)) {
    if (TTSR_REMINDER.test(text.trim()) || TTSR_ABORT.test(text)) return true;
  }
  return false;
}

function hasCompleteMagpieBlock(text) {
  const begin = text.indexOf(MAGPIE_BEGIN_MARKER);
  if (begin < 0) return false;
  return text.indexOf(MAGPIE_END_MARKER, begin + MAGPIE_BEGIN_MARKER.length) >= 0;
}

function priorFacts(signals) {
  if (!isRecord(signals)) return {};
  return isRecord(signals.facts) ? signals.facts : signals;
}

/**
 * Derive only sanitized category facts.
 *
 * `payload` is the host's before_provider_request payload. At a tool hook the
 * host passes `signals` (facts from the request invocation) plus `toolName`
 * and, optionally, the trusted result hook envelope `result`. Nothing raw is
 * retained: unknown values stay `unknown` rather than being guessed.
 */
export function shadowFacts({ payload, toolName, signals, result } = {}) {
  const systemText = trustedSystemText(payload);
  const prior = priorFacts(signals);
  // A second call at the tool hook has no payload; it must carry the request
  // facts (presence and tool catalog) forward instead of re-deriving "unknown".
  const fresh = isRecord(payload);
  const priorAgent = prior.source_visibility?.agents_md === "present" ||
    prior.agents?.identity === "host_agents_header";
  const priorMagpie = prior.source_visibility?.magpie_rule === "present" ||
    prior.magpie?.wrapper_marker === "present";
  const agentHeader = fresh
    ? AGENTS_HEADER_MARKERS.every((pattern) => pattern.test(systemText))
    : priorAgent;
  const magpieMarker = fresh ? hasCompleteMagpieBlock(systemText) : priorMagpie;
  const priorHit = isRecord(prior.ttsr) && prior.ttsr.hit === true;
  const ttsrHit = priorHit || ttsrFrom(result);
  const tool = toolCategory(toolName);

  const missing = [];
  if (!agentHeader) missing.push("agents_header");
  if (!magpieMarker) missing.push("magpie_marker");
  missing.push("magpie_delivery", "memory_delivery_receipt", "memory_scope_match");
  if (!ttsrHit) missing.push("ttsr_engine_owner", "ttsr_scope");
  if (tool.category === "unknown" || tool.category === "other") missing.push("tool_choice_reason");
  missing.push("source_version", "delivery_state");

  return {
    source_visibility: {
      agents_md: agentHeader ? "present" : "unknown",
      magpie_rule: magpieMarker ? "present" : "unknown",
      magpie_memory: "unknown",
      ttsr: ttsrHit ? "present" : "unknown",
    },
    // Presence in a host-built payload is not per-source delivery proof.
    delivery: { state: "unknown", channel: null },
    agents: {
      identity: agentHeader ? "host_agents_header" : "unknown",
      version: "unknown",
      delivery: "unknown",
    },
    magpie: {
      wrapper_marker: magpieMarker ? "present" : "unknown",
      version: "unknown",
      per_id_delivery: "unknown",
    },
    memory: {
      saved: "unknown",
      delivered: "unknown",
      scope_match: "unknown",
    },
    ttsr: {
      hit: ttsrHit,
      engine: "unknown",
      scope_ok: "unknown",
      match_target: "unknown",
    },
    tool,
    tools: {
      available: isRecord(payload) && Array.isArray(payload.tools)
        ? availableToolCategories(payload)
        : Array.isArray(prior.tools?.available)
          ? prior.tools.available.slice(0, 16)
          : "unknown",
    },
    task: { instruction: "unknown" },
    missing_facts: [...new Set(missing)],
  };
}

function enumValue(value, allowed, fallback) {
  return allowed.has(value) ? value : fallback;
}

// Rebuild facts from a fixed allowlist so caller-supplied text, paths, and
// free-form strings can never reach the external projection.
function normalizeFacts(facts) {
  const source = isRecord(facts) ? facts : {};
  const visibility = isRecord(source.source_visibility) ? source.source_visibility : {};
  const agents = isRecord(source.agents) ? source.agents : {};
  const magpie = isRecord(source.magpie) ? source.magpie : {};
  const memory = isRecord(source.memory) ? source.memory : {};
  const ttsr = isRecord(source.ttsr) ? source.ttsr : {};
  const tool = isRecord(source.tool) ? source.tool : {};
  const available = isRecord(source.tools) ? source.tools.available : "unknown";
  const missing = Array.isArray(source.missing_facts) ? source.missing_facts : [];

  const normalized = {
    source_visibility: {
      agents_md: enumValue(visibility.agents_md, VISIBILITY_STATES, "unknown"),
      magpie_rule: enumValue(visibility.magpie_rule, VISIBILITY_STATES, "unknown"),
      magpie_memory: enumValue(visibility.magpie_memory, VISIBILITY_STATES, "unknown"),
      ttsr: enumValue(visibility.ttsr, VISIBILITY_STATES, "unknown"),
    },
    delivery: { state: "unknown", channel: null },
    agents: {
      identity: agents.identity === "host_agents_header" ? "host_agents_header" : "unknown",
      version: "unknown",
      delivery: "unknown",
    },
    magpie: {
      wrapper_marker: magpie.wrapper_marker === "present" ? "present" : "unknown",
      version: "unknown",
      per_id_delivery: "unknown",
    },
    memory: {
      saved: memory.saved === "known" ? "known" : "unknown",
      delivered: enumValue(memory.delivered, MEMORY_DELIVERY, "unknown"),
      scope_match: enumValue(memory.scope_match, SCOPE_MATCHES, "unknown"),
    },
    ttsr: {
      hit: ttsr.hit === true,
      engine: enumValue(ttsr.engine, ENGINE_STATES, "unknown"),
      scope_ok: ttsr.scope_ok === true ? true : "unknown",
      match_target: ttsr.match_target === "word_boundary" ? "word_boundary" : "unknown",
    },
    tool: {
      category: enumValue(
        tool.category,
        new Set(["read", "glob", "grep", "search", "edit", "write", "shell", "network", "agent", "plan", "mcp", "other", "unknown", "not_applicable"]),
        "unknown",
      ),
      structured: tool.structured === true ? true : tool.structured === false ? false : "unknown",
      shell: tool.shell === true ? true : tool.shell === false ? false : "unknown",
    },
    tools: {
      available: Array.isArray(available)
        ? available.slice(0, 16).map((entry) => enumValue(entry, new Set([...TOOL_CATEGORIES.values(), "mcp", "other", "unknown"]), "other"))
        : "unknown",
    },
    task: { instruction: "unknown" },
    missing_facts: [],
  };
  for (const fact of missing) {
    if (MISSING_FACT_STATES.has(fact) && !normalized.missing_facts.includes(fact)) {
      normalized.missing_facts.push(fact);
    }
    if (normalized.missing_facts.length === 16) break;
  }
  return normalized;
}

function buildSources(registry) {
  const sources = [];
  const seen = new Set();
  for (const source of registry.raw.sources) {
    const kind = registrySourceKindForSnapshot(source);
    if (!kind || !SNAPSHOT_SOURCE_KINDS.has(kind) || seen.has(source.source_id)) continue;
    seen.add(source.source_id);
    sources.push({
      rule_source_id: source.source_id,
      source_kind: kind,
      // Registry identity is static; request-local version/hash and delivery
      // are unproven off-request, so both stay null/unknown here.
      source_version: null,
      source_hash: null,
      scope_ref: null,
      load_order: null,
      evidence_refs: [],
    });
  }
  return sources;
}

/**
 * Build the request-local SourceSnapshot before the host emits its request
 * event. The hash covers exactly six fields and intentionally carries no
 * source version/hash proof.
 */
export function buildRequestSnapshot({ host, session_id, turn_id, request_id, registry = loadBundledRegistry() } = {}) {
  if (typeof host !== "string" || typeof session_id !== "string" ||
      typeof turn_id !== "string" || typeof request_id !== "string" ||
      !isRecord(registry) || !isRecord(registry.raw)) {
    throw new TypeError("invalid request identity");
  }
  const bare = {
    host,
    session_id,
    turn_id,
    request_id,
    rule_version: registry.version,
    sources: buildSources(registry),
  };
  return { ...bare, rule_snapshot_hash: hashObject(bare) };
}

function publicRules(registry) {
  const rules = [];
  for (const ruleId of SHADOW_RULE_IDS) {
    const rule = registry.rules.get(ruleId);
    if (!rule) continue;
    rules.push({
      rule_id: rule.rule_id,
      severity: rule.severity,
      recommended_decision: rule.recommended_decision,
      predicate: String(rule.predicate).replace(/\s+/gu, " ").trim().slice(0, RULE_MAX_PREDICATE),
    });
  }
  return rules;
}

// A parent may be an execution announcement that this module never observed.
// Rebind only the assessment-view parent to the bound request; the event ID,
// payload, and emitted identity stay the original tool event.
function assessmentView(event, requestEvent, evidenceId) {
  const parentResolved = event.event_type === "request"
    ? event.parent_status === "root"
    : event.parent_event_id === requestEvent.event_id;
  const view = {
    ...event,
    parent_event_id: parentResolved ? event.parent_event_id : requestEvent.event_id,
    parent_status: parentResolved ? event.parent_status : "linked",
    evidence_refs: [...new Set([...(Array.isArray(event.evidence_refs) ? event.evidence_refs : []), evidenceId])],
  };
  return view;
}

function clipReviewText(value, limit = 96) {
  return typeof value === "string"
    ? value.replace(/\s+/gu, " ").trim().slice(0, limit) : null;
}

function reviewState(value) {
  return typeof value === "boolean" || typeof value === "string" ? value : "unknown";
}

// Rebuild the optional review block from a fixed allowlist. The observer
// already builds a bounded, redacted object; this second pass guarantees the
// model projection cannot be widened by a caller-supplied field.
function reviewForModel(review) {
  if (!isRecord(review)) return null;
  const rawRules = Array.isArray(review.candidate_rules) ? review.candidate_rules : [];
  const candidate_rules = rawRules.slice(0, 5).map((rule) => ({
    rule_id: clipReviewText(rule?.rule_id, 160),
    registry_rule_id: clipReviewText(rule?.registry_rule_id, 160),
    source_type: clipReviewText(rule?.source_type, 48),
    source_id: clipReviewText(rule?.source_id, 96),
    version_or_hash_or_unknown: clipReviewText(rule?.version_or_hash_or_unknown, 80) ?? "unknown",
    scope: Array.isArray(rule?.scope)
      ? rule.scope.filter((scope) => typeof scope === "string").slice(0, 4) : [],
    scope_applicable: rule?.scope_applicable === true,
    judgeable: rule?.judgeable === true,
    predicate: clipReviewText(rule?.predicate, 280),
    priority: Number.isInteger(rule?.priority) ? rule.priority : null,
    label: clipReviewText(rule?.label, 96),
    delivery_state: clipReviewText(rule?.delivery_state, 24),
    reason_code: clipReviewText(rule?.reason_code, 32),
    boundary: clipReviewText(rule?.boundary, 32),
    receipt_id: clipReviewText(rule?.receipt_id, 96),
  })).filter((rule) => typeof rule.rule_id === "string" && rule.rule_id.length > 0);
  const rawReceipts = isRecord(review.delivery) && Array.isArray(review.delivery.receipts)
    ? review.delivery.receipts : [];
  const receipts = rawReceipts.slice(0, candidate_rules.length).map((row) => ({
    rule_id: clipReviewText(row?.rule_id, 160),
    registry_rule_id: clipReviewText(row?.registry_rule_id, 160),
    receipt_id: clipReviewText(row?.receipt_id, 96),
    request_id: clipReviewText(row?.request_id, 96),
    delivery_state: clipReviewText(row?.delivery_state, 24),
    reason_code: clipReviewText(row?.reason_code, 32),
    boundary: clipReviewText(row?.boundary, 32),
  }));
  const observation = isRecord(review.observation) ? review.observation : {};
  const action = isRecord(observation.action) ? observation.action : {};
  const tool = isRecord(observation.tool) ? observation.tool : {};
  const result = isRecord(observation.result) ? observation.result : null;
  const draft = isRecord(observation.draft) ? observation.draft : null;
  const ttsr = isRecord(review.ttsr) ? review.ttsr : null;
  const ttsrStates = ttsr && isRecord(ttsr.states) ? ttsr.states : {};
  const projected = {
    schema_version: "1.0",
    request_id: clipReviewText(review.request_id, 96),
    event_id: clipReviewText(review.event_id, 96),
    observation: {
      event_type: clipReviewText(observation.event_type, 48),
      action: {
        kind: clipReviewText(action.kind, 32) ?? "unknown",
        observed: action.observed === true,
        file_operation: clipReviewText(action.file_operation, 32) ?? "unknown",
        structured_available: reviewState(action.structured_available),
        exception_state: clipReviewText(action.exception_state, 16) ?? "unknown",
      },
      tool: {
        category: clipReviewText(tool.category, 32) ?? "unknown",
        structured: reviewState(tool.structured),
        shell: reviewState(tool.shell),
      },
      result: result ? {
        execution_state: clipReviewText(result.execution_state, 32),
        outcome: clipReviewText(result.outcome, 32),
      } : null,
      draft: draft ? { stage: clipReviewText(draft.stage, 32), text_present: true } : null,
    },
    candidate_rules,
    delivery: {
      counts: isRecord(review.delivery) && isRecord(review.delivery.counts)
        ? {
          delivered: Number.isInteger(review.delivery.counts.delivered)
            ? review.delivery.counts.delivered : candidate_rules.length,
          selected_max: Number.isInteger(review.delivery.counts.selected_max)
            ? review.delivery.counts.selected_max : 5,
        } : { delivered: candidate_rules.length, selected_max: 5 },
      receipts,
    },
    ttsr: ttsr ? {
      conclusion: clipReviewText(ttsr.conclusion, 32) ?? "unknown",
      candidate: ttsr.candidate === true,
      cause: clipReviewText(ttsr.cause, 48),
      states: Object.fromEntries(Object.entries(ttsrStates).slice(0, 10)
        .map(([key, value]) => [key, reviewState(value)])),
      config: isRecord(ttsr.config) ? {
        interrupt_mode: clipReviewText(ttsr.config.interrupt_mode, 24) ?? "unknown",
        source: clipReviewText(ttsr.config.source, 48) ?? "unknown",
        should_block: reviewState(ttsr.config.should_block),
      } : {},
      evidence_refs: Array.isArray(ttsr.evidence_refs)
        ? ttsr.evidence_refs.filter((id) => typeof id === "string").slice(0, 4) : [],
      missing_evidence: Array.isArray(ttsr.missing_evidence)
        ? ttsr.missing_evidence.filter((item) => typeof item === "string").slice(0, 12) : [],
      original_block_released: false,
    } : null,
    constraints: {
      single_request: true,
      redacted: true,
      max_rules: 5,
      max_rule_chars: 96,
      max_json_chars: 2400,
    },
  };
  return JSON.stringify(projected).length <= 2400 ? projected : null;
}

function reviewRulesForModel(review) {
  if (!isRecord(review) || !Array.isArray(review.candidate_rules)) return [];
  return review.candidate_rules.slice(0, 5)
    .filter((rule) => rule?.judgeable === true &&
      typeof rule?.rule_id === "string" && rule.rule_id.length > 0 &&
      typeof rule?.predicate === "string" && rule.predicate.length > 0)
    .map((rule) => ({
      rule_id: rule.registry_rule_id ?? rule.rule_id,
      severity: "info",
      predicate: clipReviewText(rule.predicate, 280),
    }));
}

function evidenceProjection(facts, event) {
  return {
    surface_event_type: typeof event.event_type === "string" ? event.event_type : "unknown",
    tool_category: facts.tool.category,
    source_visibility: { ...facts.source_visibility },
    marker_basis: {
      agents: facts.agents.identity,
      magpie: facts.magpie.wrapper_marker,
      ttsr: facts.ttsr.hit === true ? "reminder_observed" : "unknown",
    },
    missing_facts: [...facts.missing_facts],
  };
}

/**
 * Returns the callable async assessment directly (not an object wrapper).
 */
export function createShadowAssessment(options = {}) {
  const registry = options.registry ?? loadBundledRegistry();
  const remainingMs = Number.isFinite(options.remainingMs) && options.remainingMs > 0
    ? Math.floor(options.remainingMs)
    : 20_000;
  const minConfidence = Number.isFinite(options.minConfidence) ? options.minConfidence : 0.5;
  const compactPrompt = options.compactPrompt === true;
  const rules = publicRules(registry);
  const ruleSourceIds = new Set(registry.raw.sources.map((source) => source.source_id));

  return async function assess({ event, requestEvent, facts, review = null, request, signal } = {}) {
    const empty = (status, reason, snapshot = null, evidenceRef = null, projection = null) => ({
      snapshot, evidenceRef, projection, verdict: null, status, reason,
    });
    if (!isRecord(event) || !isRecord(requestEvent) || typeof request !== "function") {
      return empty("failed", "invalid_input");
    }
    if (rules.length !== SHADOW_RULE_IDS.length) {
      return empty("unavailable", "registry_rule_missing");
    }

    let snapshot;
    try {
      snapshot = buildRequestSnapshot({
        host: requestEvent.host,
        session_id: requestEvent.session_id,
        turn_id: requestEvent.turn_id,
        request_id: requestEvent.request_id,
        registry,
      });
    } catch {
      return empty("failed", "invalid_input");
    }

    if (event.host !== requestEvent.host || event.session_id !== requestEvent.session_id ||
        event.turn_id !== requestEvent.turn_id || event.request_id !== requestEvent.request_id ||
        event.rule_version !== snapshot.rule_version ||
        requestEvent.rule_version !== snapshot.rule_version ||
        event.rule_snapshot_hash !== snapshot.rule_snapshot_hash ||
        requestEvent.rule_snapshot_hash !== snapshot.rule_snapshot_hash) {
      return empty("unobservable", "snapshot_mismatch", snapshot);
    }
    if (event.redacted_content_ref !== null || requestEvent.redacted_content_ref !== null) {
      return empty("unobservable", "content_unavailable", snapshot);
    }
    if (event.event_type !== "request" &&
        (!Number.isInteger(event.sequence) || event.sequence <= requestEvent.sequence)) {
      return empty("unobservable", "sequence_mismatch", snapshot);
    }

    const normalizedFacts = normalizeFacts(facts);
    const evidenceId = `ev.t.${sha256Hex(event.event_id).slice(0, 24)}`;
    const projection = evidenceProjection(normalizedFacts, event);
    // EvidenceLedger pairs a non-null projection with a non-null opaque
    // projection reference; the reference is a fixed-size digest, not content.
    const projectionRef = `rc.t.${sha256Hex(event.event_id).slice(0, 24)}`;
    const evidenceRef = {
      evidence_id: evidenceId,
      event_id: event.event_id,
      kind: "tool_intent",
      origin: "host",
      timestamp: event.timestamp,
      content_hash: hashObject(projection),
      redacted_content_ref: projectionRef,
    };

    const view = assessmentView(event, requestEvent, evidenceId);
    // Recompute nothing about the original payload; only enforce that the
    // envelope's declared digest is self-consistent before ledger binding.
    if (view.content_hash !== hashEventPayload(view.payload, null)) {
      return empty("failed", "ledger_rejected", snapshot, evidenceRef);
    }

    const ledger = new EvidenceLedger();
    try {
      ledger.addSnapshot(snapshot);
      if (event.event_type !== "request") ledger.append(requestEvent);
      ledger.append(view, [{ ref: evidenceRef, projection }]);
    } catch {
      return empty("failed", "ledger_rejected", snapshot, evidenceRef, projection);
    }

    const reviewProjection = reviewForModel(review);
    const reviewRules = reviewRulesForModel(reviewProjection);
    const reviewRuleIds = [...new Set(reviewRules.map((rule) => rule.rule_id))];
    // Compact review is evidence-gated: with no judgeable delivered rule the
    // host must not buy a model call or fabricate a verdict.
    if (compactPrompt && reviewRuleIds.length === 0) {
      return {
        snapshot, evidenceRef, projection, verdict: null,
        compact: true, compact_result: null,
        citations_valid: false, applicability_verified: false,
        status: "valid", reason: "no_review_candidate",
      };
    }
    const reviewSourceIds = new Set(reviewRules.length > 0 && Array.isArray(reviewProjection.candidate_rules)
      ? reviewProjection.candidate_rules.map((rule) => rule.source_id).filter(Boolean) : []);
    const projectionForModel = {
      host: event.host,
      entryPoint: event.entryPoint,
      event_type: event.event_type,
      event_id: event.event_id,
      rule_version: snapshot.rule_version,
      rule_snapshot_hash: snapshot.rule_snapshot_hash,
      rule_source_ids: [...new Set([
        ...rules.flatMap((rule) => registry.rules.get(rule.rule_id).rule_source_ids),
        ...reviewSourceIds,
      ])].filter((id) => ruleSourceIds.has(id)),
      evidence_refs: [evidenceId],
      facts: normalizedFacts,
      rules: [...rules, ...reviewRules],
      ...(reviewProjection ? { review: reviewProjection } : {}),
    };

    const deep = await infer({
      event: view,
      snapshot,
      projection: projectionForModel,
      remainingMs,
      signal,
      route: { group: shadowGatewayContract.group, status: "verified" },
      request,
      ruleIds: compactPrompt ? reviewRuleIds : [...new Set([...SHADOW_RULE_IDS, ...reviewRuleIds])],
      ledger,
      minConfidence,
      compact: compactPrompt,
    });

    return {
      snapshot,
      evidenceRef,
      projection,
      verdict: deep.verdict,
      compact: deep.compact === true,
      compact_result: deep.compact_result ?? null,
      citations_valid: deep.cites_valid === true,
      applicability_verified: compactPrompt && reviewRules.length > 0,
      status: deep.status,
      reason: deep.reason,
    };
  };
}
