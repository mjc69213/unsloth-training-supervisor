// Hot-path policy for the local supervisor. This module only produces
// deterministic, offline assessments. It never calls a model, never executes a
// host action, and never turns free-form model text into facts.
import { validator } from "./evidence-ledger.mjs";
import { assessFacts } from "./evidence-checker.mjs";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const TRUSTED_FACT_ORIGINS = new Set(["host", "verifier", "human"]);
const TRUSTED_HOSTS = new Set(["omp", "pi"]);
const validateVerdict = validator("Verdict");

function assertEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new TypeError("event must be an event envelope");
  }
  if (!ID_PATTERN.test(event.event_id ?? "")) {
    throw new TypeError("event.event_id must be a valid event id");
  }
  if (!TRUSTED_HOSTS.has(event.host)) {
    throw new TypeError("event.host must be omp or pi");
  }
  if (typeof event.entryPoint !== "string" || !event.entryPoint.startsWith(`${event.host}.`)) {
    throw new TypeError("event.entryPoint must belong to the event host");
  }
}

function assertTrustedFacts(facts) {
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) {
    throw new TypeError("facts must be an object supplied by a trusted adapter or verifier");
  }
  // Facts come from the host adapter, the evidence ledger or a human. A fact
  // tagged with any other origin, or carrying raw model output, is not a fact
  // this path may evaluate.
  if (facts.origin !== undefined && !TRUSTED_FACT_ORIGINS.has(facts.origin)) {
    throw new Error("facts.origin must be host, verifier or human");
  }
  for (const key of ["model_output", "model_text", "assistant_text"]) {
    if (Object.hasOwn(facts, key)) throw new Error(`facts.${key} is not a trusted fact`);
  }
}

function isTimestamp(value) {
  return typeof value === "string" && value.endsWith("Z") && !Number.isNaN(Date.parse(value));
}

function uniqueCodes(codes) {
  const result = [];
  for (const code of codes) {
    if (typeof code === "string" && ID_PATTERN.test(code) && !result.includes(code)) result.push(code);
  }
  return result;
}

function invalidReason(verdict, event, expiresAt) {
  if (!event.rule_version || verdict?.rule_version !== event.rule_version) return "rule_version_mismatch";
  if (verdict?.decision === "revise" && (!verdict.evidence_refs || verdict.evidence_refs.length === 0)) {
    return "evidence_missing";
  }
  if (!isTimestamp(expiresAt) || !isTimestamp(verdict?.expires_at)) return "invalid_schema";
  if (Date.parse(verdict.expires_at) <= Date.now()) return "expired";
  return "invalid_schema";
}

function invalidAssessment({ verdict, result, event, expiresAt, code }) {
  return {
    verdict: null,
    completion_check: result?.completion_check ?? null,
    event_id: event.event_id,
    rule_version: event.rule_version ?? null,
    expires_at: isTimestamp(verdict?.expires_at) ? verdict.expires_at : (isTimestamp(expiresAt) ? expiresAt : null),
    decision: verdict?.decision ?? "hold",
    severity: verdict?.severity ?? "high",
    rule_ids: Array.isArray(verdict?.rule_ids) ? [...verdict.rule_ids] : [],
    observations: Array.isArray(verdict?.observations) ? [...verdict.observations] : [],
    required_actions: Array.isArray(verdict?.required_actions) ? [...verdict.required_actions] : [],
    evidence_refs: Array.isArray(verdict?.evidence_refs) ? [...verdict.evidence_refs] : [],
    assessment_status: "invalid_verdict",
    reason_codes: uniqueCodes([code, ...(verdict?.observations ?? [])]),
  };
}

/**
 * Runs the deterministic hot path. `facts` must be trusted facts produced by
 * the host adapter/verifier; completion claims and evidence references are
 * re-verified by the ledger through `assessFacts`.
 */
export function assessHotPath({ facts, registry, event, evidenceRefs = [], expiresAt, ledger, completionClaim }) {
  assertEvent(event);
  assertTrustedFacts(facts);
  if (!registry || !(registry.rules instanceof Map)) {
    throw new TypeError("registry must expose a rules Map");
  }
  if (!Array.isArray(evidenceRefs)) throw new TypeError("evidenceRefs must be an array");

  let result;
  try {
    result = assessFacts({
      facts,
      registry,
      eventId: event.event_id,
      ruleVersion: event.rule_version,
      evidenceRefs,
      expiresAt,
      ledger,
      completionClaim,
    });
  } catch {
    // A failed deterministic assessment is a governance state, not a reason to
    // execute anything. The gate will keep every effect recorded and hold.
    return {
      verdict: null,
      completion_check: completionClaim ? "missing" : null,
      event_id: event.event_id,
      rule_version: event.rule_version ?? null,
      expires_at: isTimestamp(expiresAt) ? expiresAt : null,
      decision: "hold",
      severity: "high",
      rule_ids: [],
      observations: [],
      required_actions: [],
      evidence_refs: [],
      assessment_status: "failed",
      reason_codes: ["assessment_failed"],
    };
  }

  const verdict = result.verdict;
  const valid = validateVerdict(verdict) &&
    verdict.event_id === event.event_id &&
    verdict.rule_version === event.rule_version &&
    isTimestamp(verdict.expires_at) &&
    Date.parse(verdict.expires_at) > Date.now();
  if (!valid) {
    return invalidAssessment({ verdict, result, event, expiresAt, code: invalidReason(verdict, event, expiresAt) });
  }

  return {
    verdict,
    completion_check: result.completion_check,
    event_id: verdict.event_id,
    rule_version: verdict.rule_version,
    expires_at: verdict.expires_at,
    decision: verdict.decision,
    severity: verdict.severity,
    rule_ids: [...verdict.rule_ids],
    observations: [...verdict.observations],
    required_actions: [...verdict.required_actions],
    evidence_refs: [...verdict.evidence_refs],
    assessment_status: "valid",
    reason_codes: uniqueCodes(verdict.observations),
  };
}
