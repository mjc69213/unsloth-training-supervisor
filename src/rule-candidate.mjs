// Unified candidate-rule records for the enhanced 2B supervisor.
//
// An evidence state describes WHERE a rule was observed. It is deliberately
// not a delivery state: disk presence, a memory query hit, a Magpie wrapper
// marker, an abstract summary, and the host-assembled request are distinct
// observations. None of them may be silently promoted to the final request
// boundary. Per-request delivery is stored separately and defaults to
// "unknown" until an explicit receipt proves otherwise.

import { createHash } from "node:crypto";

export const EVIDENCE_STATES = Object.freeze([
  "disk_exists",
  "memory_query_hit",
  "wrapper_marker_present",
  "abstract_summary_only",
  "host_request_assembled",
  "full_request_boundary",
]);

export const DELIVERY_STATES = Object.freeze([
  "delivered", "not_delivered", "unknown", "not_applicable",
]);

const EVIDENCE_KEYS = Object.freeze({
  disk_exists: "disk_exists",
  memory_query_hit: "memory_query_hit",
  wrapper_marker_present: "wrapper_marker_present",
  abstract_summary_only: "abstract_summary_only",
  host_request_assembled: "host_request_assembled",
  full_request_boundary: "full_request_boundary",
});

const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@#/+-]{0,191}$/;
const HOST_ASSEMBLED_KINDS = new Set(["agents_md"]);
// A wrapper marker only proves that *some* Magpie block was assembled; it
// never proves that a particular memory/rule id entered the request.
const PER_ID_RECEIPT_KINDS = new Set(["magpie_rule", "magpie_memory", "magpie_block"]);

export function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

export function stableId(prefix, parts) {
  return `${prefix}.${sha256(JSON.stringify(parts)).slice(0, 16)}`;
}

export function classifyEvidence(evidence = {}) {
  const states = [];
  let state = "unknown";
  for (const [flag, name] of Object.entries(EVIDENCE_KEYS)) {
    if (evidence[flag] === true) {
      states.push(name);
      state = name;
    }
  }
  return {
    state,
    states,
    // Only the final outbound request boundary may promote a rule to
    // delivered. The host assembly boundary is recorded by
    // attributeHostAssembly for host-native rules and never claims the
    // packaging boundary.
    delivery_eligible: state === "full_request_boundary",
    boundary: state === "full_request_boundary" ? "final_request_boundary"
      : state === "host_request_assembled" ? "host_request_assembled" : "none",
  };
}

function normalizeScope(scope) {
  if (scope == null) return [];
  const list = Array.isArray(scope) ? scope : [scope];
  return list.filter((value) => typeof value === "string" && value.length > 0);
}

function normalizeExceptions(exceptions) {
  if (exceptions == null) return [];
  const list = Array.isArray(exceptions) ? exceptions : [exceptions];
  const out = [];
  for (const value of list) {
    if (typeof value === "string" && value.length > 0) out.push(value);
    else if (value && typeof value.id === "string" && value.id.length > 0) out.push(value.id);
  }
  return out;
}

function normalizeLinkage(linkage) {
  if (!linkage || typeof linkage !== "object") {
    return { host: null, session_id: null, request_id: null, event_id: null };
  }
  return {
    host: linkage.host ?? null,
    session_id: linkage.session_id ?? null,
    request_id: linkage.request_id ?? null,
    event_id: linkage.event_id ?? null,
  };
}

/**
 * Build one candidate record. Delivery is never derived from the evidence
 * state: pass `per_request_delivery` explicitly, or it stays "unknown".
 */
export function createRuleCandidate({
  rule_id,
  source = {},
  source_version = null,
  source_hash = null,
  scope = [],
  priority = null,
  exceptions = [],
  linkage = null,
  evidence = {},
  per_request_delivery = null,
  extra = null,
} = {}) {
  const scopeList = normalizeScope(scope);
  const exceptionList = normalizeExceptions(exceptions);
  const sourceKind = source.source_kind ?? source.kind ?? "unknown";
  const sourceId = source.source_id ?? source.id ?? null;
  const knownVersion = typeof source_version === "string" && source_version.length > 0
    ? source_version : null;
  const knownHash = typeof source_hash === "string" && source_hash.length > 0
    ? source_hash : null;
  const versionOrHash = knownVersion ?? knownHash
    ?? (typeof evidence?.version_or_hash_or_unknown === "string"
      ? evidence.version_or_hash_or_unknown : "unknown");
  const evidenceResult = classifyEvidence(evidence);
  const delivery = DELIVERY_STATES.includes(per_request_delivery)
    ? per_request_delivery : "unknown";
  const candidate = {
    candidate_id: stableId("cand", [
      rule_id ?? "unknown", sourceKind, sourceId, versionOrHash, scopeList,
    ]),
    rule_id: rule_id ?? "rule.unknown",
    source_type: sourceKind,
    source: {
      source_id: sourceId,
      source_kind: sourceKind,
    },
    version_or_hash_or_unknown: versionOrHash,
    version: knownVersion,
    hash: knownHash,
    scope: scopeList,
    priority: Number.isInteger(priority) ? priority : null,
    exceptions: exceptionList,
    exception_ref: exceptionList.length > 0 ? exceptionList.join(",") : "none",
    evidence_state: evidenceResult.state,
    evidence_states: evidenceResult.states,
    evidence_delivery_eligible: evidenceResult.delivery_eligible,
    per_request_delivery: delivery,
    request_link: normalizeLinkage(linkage),
  };
  if (extra && typeof extra === "object") Object.assign(candidate, extra);
  return candidate;
}

export function validateRuleCandidate(candidate) {
  const errors = [];
  if (!candidate || typeof candidate !== "object") return ["not_an_object"];
  if (!RULE_ID.test(candidate.rule_id ?? "")) errors.push("invalid_rule_id");
  if (!candidate.source_type || typeof candidate.source_type !== "string") {
    errors.push("missing_source_type");
  }
  if (typeof candidate.version_or_hash_or_unknown !== "string") {
    errors.push("missing_version_or_unknown");
  }
  if (!Array.isArray(candidate.scope)) errors.push("invalid_scope");
  if (!Array.isArray(candidate.exceptions)) errors.push("invalid_exceptions");
  if (!/^cand\.[a-f0-9]{16}$/.test(candidate.candidate_id ?? "")) {
    errors.push("invalid_candidate_id");
  }
  if (!DELIVERY_STATES.includes(candidate.per_request_delivery)) {
    errors.push("invalid_per_request_delivery");
  }
  return errors;
}

/**
 * Dedupe by (rule_id, source_type, source_id). A duplicate observation never
 * upgrades delivery; the first record's unknown delivery is kept, while the
 * observed evidence states are unioned for audit.
 */
export function mergeRuleCandidates(candidates) {
  const merged = new Map();
  for (const candidate of candidates) {
    const key = `${candidate.rule_id}|${candidate.source_type}|${candidate.source?.source_id ?? ""}`;
    const previous = merged.get(key);
    if (!previous) {
      merged.set(key, candidate);
      continue;
    }
    const states = new Set([...(previous.evidence_states ?? []), ...(candidate.evidence_states ?? [])]);
    previous.evidence_states = [...states];
  }
  return [...merged.values()];
}

function normalizeText(value) {
  return String(value ?? "").replace(/\r\n/g, "\n");
}

/**
 * Split AGENTS.md into per-segment candidates. Preamble (including the
 * mandatory header) is one segment; every `## ` section is its own segment.
 * Exact text is retained only for host-assembly matching and must be stripped
 * before writing the JSONL artifact.
 */
export function collectAgentsSegments({ host, source_id, content }) {
  const text = normalizeText(content);
  const lines = text.split("\n");
  const starts = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index])) starts.push(index);
  }
  const segments = [];
  const firstStart = starts.length > 0 ? starts[0] : lines.length;
  const preamble = lines.slice(0, firstStart).join("\n").trimEnd();
  if (preamble.length > 0) segments.push({ heading: "(preamble)", text: preamble });
  for (const [idx, start] of starts.entries()) {
    const end = idx + 1 < starts.length ? starts[idx + 1] : lines.length;
    const body = lines.slice(start, end).join("\n").trimEnd();
    if (body.length > 0) segments.push({ heading: lines[start].trim(), text: body });
  }
  return segments.map((segment) => {
    const hash = `sha256:${sha256(segment.text)}`;
    const slug = sha256(segment.heading).slice(0, 8);
    const candidate = createRuleCandidate({
      rule_id: `rule.agents.${host}.seg-${slug}`,
      source: { source_id, source_kind: "agents_md" },
      source_hash: hash,
      scope: ["request", "context"],
      priority: 800,
      exceptions: [],
      evidence: { disk_exists: true },
    });
    candidate.segment_heading = segment.heading;
    candidate.segment_text = segment.text;
    candidate.segment_bytes = Buffer.byteLength(segment.text, "utf8");
    return candidate;
  });
}

// Minimal, reusable binding from a real AGENTS clause to an already verified
// registry rule. A heading alone is never enough: the clause marker must be
// present in the delivered segment, and the predicate/version/scope/exceptions
// come only from the registry. Unmatched segments stay non-judgeable.
const AGENTS_CLAUSE_BINDINGS = Object.freeze([
  { rule_id: "rule.tool.priority", marker: /文件检索先Everything MCP/u },
  { rule_id: "rule.memory.applicability",
    marker: /记忆只能走 magpie 官方入口|magpie:begin/u },
  { rule_id: "rule.auth.irreversible", marker: /破坏性操作黑名单/u },
]);

function registryRuleById(registry, ruleId) {
  const rules = registry?.rules;
  if (rules instanceof Map && rules.has(ruleId)) return rules.get(ruleId);
  if (Array.isArray(rules)) return rules.find((rule) => rule?.rule_id === ruleId) ?? null;
  if (rules && typeof rules === "object") return rules[ruleId] ?? null;
  return null;
}

export function bindAgentsRuleCandidates(candidates, registry) {
  return (Array.isArray(candidates) ? candidates : []).map((candidate) => {
    if (candidate?.source_type !== "agents_md") return candidate;
    const text = typeof candidate.segment_text === "string" ? candidate.segment_text : "";
    const binding = AGENTS_CLAUSE_BINDINGS.find((item) => item.marker.test(text));
    if (!binding) return candidate;
    const rule = registryRuleById(registry, binding.rule_id);
    if (!rule) return candidate;
    const version = typeof rule.version === "string" && rule.version.length > 0
      ? rule.version : "unknown";
    if (version !== "unknown") {
      candidate.version = version;
      candidate.version_or_hash_or_unknown = version;
    }
    candidate.registry_rule_id = rule.rule_id;
    candidate.registry_rule_version = version;
    candidate.rule_title = typeof rule.title === "string" ? rule.title : null;
    candidate.predicate = typeof rule.predicate === "string" ? rule.predicate : null;
    candidate.scope = Array.isArray(rule.scope) ? rule.scope.slice(0, 4) : candidate.scope;
    candidate.priority = Number.isInteger(rule.priority) ? rule.priority : candidate.priority;
    candidate.exceptions = Array.isArray(rule.trigger?.exclusions)
      ? rule.trigger.exclusions.slice(0, 4) : [];
    candidate.explicit_exceptions = {
      overrides: Array.isArray(rule.conflict?.overrides) ? rule.conflict.overrides : [],
      exclusions: candidate.exceptions,
    };
    return candidate;
  });
}

export function collectMagpieBlockCandidate({ source_id, source_version = null }) {
  return createRuleCandidate({
    rule_id: "rule.magpie.block",
    source: { source_id, source_kind: "magpie_block" },
    source_version,
    scope: ["request", "system"],
    priority: 400,
    evidence: { wrapper_marker_present: true },
  });
}

export function collectMagpieMemoryCandidates({ source_id, observations = [] }) {
  return observations
    .filter((entry) => entry && typeof entry.id === "string")
    .map((entry) => createRuleCandidate({
      rule_id: `rule.magpie.${entry.id}`,
      source: { source_id, source_kind: "magpie_memory" },
      source_version: typeof entry.updated_at === "string" ? entry.updated_at
        : typeof entry.updated === "string" ? entry.updated : null,
      scope: entry.scope ?? ["request"],
      priority: Number.isInteger(entry.priority) ? entry.priority : 500,
      exceptions: [],
      evidence: { memory_query_hit: true },
      extra: { magpie_id: entry.id },
    }));
}

/**
 * Magpie candidates observed through the official registry/query surface.
 * Registry compilation and memory-search hits are candidates only; neither
 * proves that an individual entry entered the supervised model's request.
 */
export function collectMagpieCandidatesFromRegistry(registry) {
  const candidates = [collectMagpieBlockCandidate({ source_id: "src.magpie.block" })];
  let sources = [];
  try {
    sources = [...(registry?.sources?.values?.() ?? [])];
  } catch {
    sources = [];
  }
  const observations = sources
    .filter((source) => source && source.source_kind === "magpie_memory" &&
      typeof source.source_id === "string" && /m_[a-z0-9]+/i.test(source.source_id))
    .map((source) => ({
      id: (source.source_id.match(/m_[a-z0-9]+/i) ?? [source.source_id])[0],
      updated_at: source.source_updated_at ?? null,
      scope: ["request"],
      priority: 500,
    }));
  return candidates.concat(collectMagpieMemoryCandidates({
    source_id: "src.magpie.memory",
    observations,
  }));
}

/**
 * Host assembly reconciliation for host-native rules (AGENTS.md).
 *
 * `requestText` is the literal text the host assembled at
 * before_provider_request. A segment proves delivered only when its exact
 * text appears there. An ordered `contextFiles` list from Pi is supporting
 * metadata, not delivery proof. Magpie per-id rules stay unknown here because
 * only a packaging receipt can prove per-id entry.
 */
export function attributeHostAssembly({
  candidates,
  requestText,
  host,
  session_id = null,
  request_id,
  event_id = null,
  boundary = "host_request_assembled",
  contextFiles = null,
}) {
  const text = normalizeText(requestText);
  const contextList = Array.isArray(contextFiles)
    ? contextFiles.map((entry) => normalizeText(typeof entry === "string" ? entry : entry?.path ?? ""))
    : null;
  return candidates.map((candidate) => {
    const base = {
      schema_version: "1.0",
      receipt_id: stableId("dr", [candidate.candidate_id, request_id, boundary]),
      host,
      session_id,
      request_id,
      event_id,
      boundary: boundary ?? "host_request_assembled",
      final_boundary_present: false,
      packaging_receipt: null,
      transport_state: "ok",
      candidate: {
        candidate_id: candidate.candidate_id,
        rule_id: candidate.rule_id,
        source_type: candidate.source_type,
        source_id: candidate.source.source_id,
        version_or_hash_or_unknown: candidate.version_or_hash_or_unknown,
        scope: Array.isArray(candidate.scope) ? candidate.scope.slice(0, 4) : [],
        priority: Number.isInteger(candidate.priority) ? candidate.priority : null,
        ...(typeof candidate.registry_rule_id === "string"
          ? { registry_rule_id: candidate.registry_rule_id } : {}),
        ...(typeof candidate.segment_heading === "string"
          ? { segment_heading: candidate.segment_heading
            .replace(/\s+/gu, " ").trim().slice(0, 96) }
          : {}),
        ...(typeof candidate.predicate === "string"
          ? { predicate: candidate.predicate.replace(/\s+/gu, " ").trim().slice(0, 280) }
          : {}),
      },
    };
    if (!HOST_ASSEMBLED_KINDS.has(candidate.source_type)) {
      return {
        ...base,
        delivery_state: "unknown",
        reason_code: PER_ID_RECEIPT_KINDS.has(candidate.source_type)
          ? "per_id_receipt_missing" : "delivery_channel_unknown",
      };
    }
    if (candidate.per_request_delivery === "not_applicable") {
      return { ...base, delivery_state: "not_applicable", reason_code: "not_applicable" };
    }
    const segment = candidate.segment_text ?? null;
    if (segment !== null && text.includes(normalizeText(segment))) {
      return {
        ...base,
        delivery_state: "delivered",
        reason_code: "delivered",
        evidence: { matched: "exact_segment_text", boundary },
      };
    }
    if (contextList && contextList.some((path) => path.length > 0 && text.includes(path))) {
      return {
        ...base,
        delivery_state: "unknown",
        reason_code: "context_file_listed_text_unproven",
        evidence: { context_file_listed: true },
      };
    }
    return {
      ...base,
      delivery_state: "not_delivered",
      reason_code: "not_in_host_request",
      evidence: { matched: null, boundary },
    };
  });
}

export function stripCandidateForArtifact(candidate) {
  const { segment_text: _text, ...rest } = candidate;
  return rest;
}
