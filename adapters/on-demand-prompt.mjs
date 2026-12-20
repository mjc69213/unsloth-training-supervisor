// Explicit, caller-injected wiring for on-demand rule-body migration.
//
// This adapter deliberately does not discover files, guess scope from cwd, or
// enable migration by default. Callers must pass the current host sources,
// explicit per-rule migrationConfig, and explicit semanticProofs. With no
// migrationConfig, the upstream context is returned unchanged (fail-open).
//
// Events written through the injected log are allowlisted to an id/path/
// version/reason shape. Rule body text, raw file content and user messages
// are never copied into on_demand_* events.

import { readFileSync } from "node:fs";
import {
  buildOnDemandRuleIndex,
  planOnDemandRules,
  transformOmpSystemPrompt,
  transformPiSystemPromptOptions,
} from "../src/on-demand-rules.mjs";
import {
  consumeTrustedHostProof,
  createTrustedHostProofBinding,
  isTrustedHostProofBinding,
} from "../src/trusted-host-proof.mjs";
import {
  BOM_WRITE_RULE_VERSION,
  resolveBomSpanPreservation,
} from "../src/production-pilot-rule.mjs";

export const ON_DEMAND_CONTRACT_VERSION = "supervisor.on-demand-contract/1.0";
export const ON_DEMAND_CONTRACT_ENV_PATH = "SUPERVISOR_ON_DEMAND_CONTRACT_PATH";
export const ON_DEMAND_CONTRACT_ENV_INLINE = "SUPERVISOR_ON_DEMAND_CONTRACT";

const SAFE_EVENT_FIELDS = Object.freeze([
  "schema_version", "event", "at", "request_id", "phase", "migration_phase", "host",
  "rule_id", "dedup_id", "source_kind", "source_path", "layer", "scope", "scope_raw",
  "effective_scope", "priority", "version", "in_context_file", "deterministic", "sticky",
  "decision", "reason", "entry_count", "migrated_count", "preserved_count",
  "migrated_dedup_ids", "removed_dedup_ids", "matched_files", "transformed_files",
  "changed", "already_sent", "request_changed", "removed", "restored",
  "deterministic_fallback", "escalation",
]);

const FAILURE_REASONS = new Set([
  "healthy_proof_missing", "healthy_proof_mismatch", "semantic_unhealthy",
  "scope_unknown", "content_version_mismatch", "migration_disabled",
  "source_content_mismatch",
]);

function normalizeText(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim();
}

function hasMigrationConfig(config) {
  if (Array.isArray(config)) return config.some((item) => item && typeof item === "object");
  if (config && Array.isArray(config.rules)) return config.rules.some((item) => item && typeof item === "object");
  return false;
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizePathLoose(value) {
  return String(value ?? "").trim().replace(/\\/gu, "/").replace(/\/+/gu, "/");
}

function nowMs(now) {
  if (typeof now === "function") return Number(now());
  const value = Number(now);
  return Number.isFinite(value) ? value : Date.now();
}

function invalidContract(reason) {
  return { ok: false, reason, contract: null };
}

function normalizeContractDegraded(value) {
  if (!Array.isArray(value)) return null;
  const entries = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const dedupId = item.dedupId ?? item.dedup_id;
    const version = item.version;
    if (typeof dedupId !== "string" || !dedupId || typeof version !== "string" || !version) continue;
    entries.push({ dedupId, version });
  }
  return entries.length > 0 ? entries : null;
}

function degradedForPlan(degraded) {
  if (!Array.isArray(degraded) || !degraded.some((item) => isRecord(item))) return degraded;
  const map = {};
  for (const item of degraded) {
    if (!isRecord(item)) continue;
    const dedupId = item.dedupId ?? item.dedup_id;
    if (typeof dedupId === "string" && dedupId && typeof item.version === "string" && item.version) {
      map[dedupId] = true;
    }
  }
  return Object.keys(map).length > 0 ? map : null;
}

/**
 * Validate explicit semantic health proofs before they can authorize migration.
 * Self-reported evidenceKind "production" is never accepted. Only live
 * in-process trustedHostProofs consumed against the caller-derived binding
 * are accepted for host migration; explicit isolated acceptance runners may
 * still supply "simulation" evidence when enabled.
 */
export function validateSemanticProofs(proofs = [], {
  host = null,
  requestId = null,
  sources = [],
  now = Date.now,
  allowSimulationEvidence = false,
  trustedHostProofs = [],
  trustedHostBinding = null,
} = {}) {
  const nowValue = nowMs(now);
  const sourcePaths = new Set(
    (Array.isArray(sources) ? sources : [])
      .map((source) => normalizePathLoose(source?.path ?? source?.sourcePath ?? source?.source_path))
      .filter(Boolean),
  );
  const accepted = [];
  const rejected = [];
  for (const proof of Array.isArray(proofs) ? proofs : []) {
    let reason = null;
    const dedup = isRecord(proof) ? (proof.dedupId ?? proof.dedup_id ?? proof.ruleKey) : null;
    const sourcePath = isRecord(proof) ? (proof.sourcePath ?? proof.source_path) : null;
    const scope = isRecord(proof) ? (proof.scope ?? proof.scope_raw) : null;
    const request = isRecord(proof) ? (proof.requestId ?? proof.request_id) : null;
    const issuedAt = isRecord(proof) ? Date.parse(String(proof.issuedAt ?? proof.issued_at ?? "")) : NaN;
    const expiresAt = isRecord(proof) ? Date.parse(String(proof.expiresAt ?? proof.expires_at ?? "")) : NaN;
    if (!isRecord(proof)) reason = "invalid_proof";
    else if (proof.host !== host) reason = "host_mismatch";
    else if (proof.status !== "healthy") reason = "not_healthy";
    else if (proof.chain !== "semantic_tsr") reason = "chain_mismatch";
    else if (typeof dedup !== "string" || !dedup) reason = "dedup_missing";
    else if (typeof sourcePath !== "string" || !sourcePath) reason = "source_missing";
    else if (!sourcePaths.has(normalizePathLoose(sourcePath))) reason = "source_mismatch";
    else if (typeof proof.version !== "string" || !proof.version) reason = "version_missing";
    else if (!(Array.isArray(scope) ? scope.length > 0 : (typeof scope === "string" && scope.trim()))) reason = "scope_missing";
    else if (typeof proof.executionId !== "string" || !proof.executionId.trim()) reason = "execution_missing";
    else if (!Number.isFinite(issuedAt)) reason = "issued_at_invalid";
    else if (issuedAt > nowValue + 5 * 60 * 1000) reason = "issued_at_future";
    else if (!Number.isFinite(expiresAt)) reason = "expires_at_invalid";
    else if (expiresAt <= nowValue) reason = "proof_expired";
    else if (typeof request !== "string" || !request || !requestId || request !== requestId) reason = "request_mismatch";
    else if (proof.evidenceKind === "production") reason = "production_proof_untrusted";
    else if (proof.evidenceKind !== "simulation") reason = "evidence_kind_missing";
    else if (allowSimulationEvidence !== true) reason = "simulation_not_allowed";
    if (reason) rejected.push({ reason });
    else accepted.push(proof);
  }
  const binding = isRecord(trustedHostBinding) ? trustedHostBinding : null;
  for (const trusted of Array.isArray(trustedHostProofs) ? trustedHostProofs : []) {
    if (!isRecord(trusted)) {
      rejected.push({ reason: "trusted_proof_invalid" });
      continue;
    }
    if (binding?.host !== undefined && binding.host !== host) {
      rejected.push({ reason: "trusted_binding_host_mismatch" });
      continue;
    }
    if (!binding || !isTrustedHostProofBinding(binding) ||
        typeof binding.requestFingerprint !== "string" ||
        !binding.requestFingerprint || typeof binding.contextFingerprint !== "string" ||
        !binding.contextFingerprint) {
      rejected.push({ reason: "trusted_binding_missing" });
      continue;
    }
    const verified = consumeTrustedHostProof(trusted, {
      host,
      requestId,
      requestFingerprint: binding.requestFingerprint,
      contextFingerprint: binding.contextFingerprint,
      now: nowValue,
    });
    if (!verified.ok) {
      rejected.push({ reason: verified.reason });
      continue;
    }
    const claims = verified.proof;
    if (!sourcePaths.has(normalizePathLoose(claims.sourcePath))) {
      rejected.push({ reason: "source_mismatch" });
      continue;
    }
    accepted.push({
      host: claims.host,
      status: "healthy",
      chain: "semantic_tsr",
      sourcePath: claims.sourcePath,
      dedupId: claims.dedupId,
      version: claims.version,
      scope: [...claims.scope],
      executionId: claims.executionId,
      issuedAt: claims.issuedAt,
      expiresAt: claims.expiresAt,
      requestId: claims.requestId,
      evidenceKind: "trusted_host",
    });
  }
  return { proofs: accepted, rejected };
}

/**
 * Claim a fixed contract request id at most once per hook/session. Host
 * supplied request ids bypass this exactly as before; only the fixed JSON
 * contract id is one-use for proof authorization.
 */
export function claimFixedContractProofRequest(usedRequestIds, requestId, { fixedContract = false } = {}) {
  if (!fixedContract) return true;
  if (!(usedRequestIds instanceof Set) || typeof requestId !== "string" || !requestId) return false;
  if (usedRequestIds.has(requestId)) return false;
  usedRequestIds.add(requestId);
  return true;
}

/**
 * Normalize an explicit, versioned host contract. Missing arrays are empty
 * (which keeps migration fail-open); an explicit version and host match are
 * mandatory whenever a contract is supplied.
 */
export function normalizeOnDemandContract(value, { host = null } = {}) {
  if (!isRecord(value)) return invalidContract("contract_invalid");
  const version = value.contract_version ?? value.schema_version;
  if (version !== ON_DEMAND_CONTRACT_VERSION) return invalidContract("contract_version_mismatch");
  if (typeof value.host === "string" && value.host && host && value.host !== host) {
    return invalidContract("contract_host_mismatch");
  }
  const sources = Array.isArray(value.sources) ? value.sources.filter(isRecord) : [];
  const rawConfig = value.migration_config ?? value.migrationConfig;
  let migrationConfig = [];
  if (Array.isArray(rawConfig)) migrationConfig = rawConfig.filter(isRecord);
  else if (isRecord(rawConfig) && Array.isArray(rawConfig.rules)) {
    migrationConfig = { rules: rawConfig.rules.filter(isRecord) };
  }
  const rawProofs = value.semantic_proofs ?? value.semanticProofs;
  const semanticProofs = Array.isArray(rawProofs) ? rawProofs.filter(isRecord) : [];
  const requestId = value.request_id ?? value.requestId ?? null;
  const degraded = normalizeContractDegraded(value.degraded ?? value.onDemandDegraded);
  return {
    ok: true,
    contract: {
      contract_version: ON_DEMAND_CONTRACT_VERSION,
      host: typeof value.host === "string" && value.host ? value.host : host,
      request_id: requestId,
      sources,
      migrationConfig,
      semanticProofs,
      degraded,
    },
  };
}

export function readOnDemandContractFromEnv(env = process.env, { host = null } = {}) {
  const source = env && typeof env === "object" ? env : {};
  const pathValue = source[ON_DEMAND_CONTRACT_ENV_PATH];
  const inlineValue = source[ON_DEMAND_CONTRACT_ENV_INLINE];
  let parsed;
  if (typeof pathValue === "string" && pathValue.trim()) {
    try {
      parsed = JSON.parse(readFileSync(pathValue, "utf8"));
    } catch {
      return invalidContract("contract_read_failed");
    }
  } else if (typeof inlineValue === "string" && inlineValue.trim()) {
    try {
      parsed = JSON.parse(inlineValue);
    } catch {
      return invalidContract("contract_parse_failed");
    }
  } else {
    return { ok: false, reason: "not_configured", contract: null };
  }
  return normalizeOnDemandContract(parsed, { host });
}

export function resolveOnDemandContract({
  contract,
  env = process.env,
  host = null,
} = {}) {
  if (contract !== undefined && contract !== null) {
    return normalizeOnDemandContract(contract, { host });
  }
  return readOnDemandContractFromEnv(env, { host });
}

function safeValue(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean")
      .slice(0, 64).map((item) => typeof item === "string" ? item.slice(0, 240) : item);
  }
  if (typeof value === "string") return value.slice(0, 240);
  if (typeof value === "number" || typeof value === "boolean") return value;
  return undefined;
}

/** Allowlist an on_demand_* event to a body-free audit shape. */
export function sanitizeOnDemandEvent(event) {
  const out = {};
  if (!event || typeof event !== "object") return out;
  for (const key of SAFE_EVENT_FIELDS) {
    const value = safeValue(event[key]);
    if (value !== undefined) out[key] = value;
  }
  // This adapter never escalates to another model.
  out.escalation = false;
  return out;
}

function emitSafeEvents(log, events) {
  if (typeof log !== "function") return;
  for (const event of events) {
    const safe = sanitizeOnDemandEvent(event);
    try {
      log(safe.event, safe);
    } catch {
      // Logging must not affect prompt assembly.
    }
  }
}

function skipEvent({ host, requestId, changed = false, reason }) {
  return {
    schema_version: "1.0",
    event: "on_demand_skip",
    host,
    request_id: requestId,
    phase: "skip",
    reason,
    changed,
    escalation: false,
  };
}

function failureReason(plan, transformEvents) {
  const mismatch = transformEvents.find((event) =>
    event.event === "on_demand_transform_file" && event.reason === "source_content_mismatch");
  if (mismatch) return "source_content_mismatch";
  const decision = (Array.isArray(plan?.decisions) ? plan.decisions : [])
    .find((item) => FAILURE_REASONS.has(item.reason));
  return decision?.reason ?? "no_migrated_rules";
}

function summaryEvent({ host, requestId, configPresent, changed, plan, transformEvents }) {
  if (!configPresent) {
    return skipEvent({ host, requestId, changed: false, reason: "not_configured" });
  }
  const forced = transformEvents.find((event) =>
    event.event === "on_demand_transform" && event.reason === "force_system_prompt_present");
  if (forced) {
    return {
      schema_version: "1.0",
      event: "on_demand_summary",
      host,
      request_id: requestId,
      phase: "skip",
      reason: "force_system_prompt_present",
      changed: false,
      removed: false,
      restored: false,
      deterministic_fallback: false,
      escalation: false,
    };
  }
  const migratedCount = Array.isArray(plan?.migrated) ? plan.migrated.length : 0;
  if (changed && migratedCount > 0) {
    return {
      schema_version: "1.0",
      event: "on_demand_summary",
      host,
      request_id: requestId,
      phase: "normal",
      migration_phase: "normal",
      changed: true,
      removed: true,
      restored: false,
      deterministic_fallback: false,
      escalation: false,
      migrated_count: migratedCount,
      preserved_count: Array.isArray(plan?.preserved) ? plan.preserved.length : 0,
    };
  }
  return {
    schema_version: "1.0",
    event: "on_demand_summary",
    host,
    request_id: requestId,
    phase: "fallback",
    migration_phase: "fallback",
    changed: false,
    removed: false,
    restored: true,
    deterministic_fallback: true,
    escalation: false,
    reason: failureReason(plan, transformEvents),
    migrated_count: 0,
    preserved_count: Array.isArray(plan?.decisions) ? plan.decisions.length : 0,
  };
}

function finishResult({ host, requestId, context, systemPrompt, systemPromptOptions, configPresent, changed, plan, transformEvents, log }) {
  const summary = summaryEvent({ host, requestId, configPresent, changed, plan, transformEvents });
  const events = [...(plan?.events ?? []), ...transformEvents, summary].map(sanitizeOnDemandEvent);
  emitSafeEvents(log, events);
  const result = {
    context: context ?? null,
    changed,
    plan,
    events,
    summary,
    escalation: false,
  };
  if (systemPrompt !== undefined) result.systemPrompt = systemPrompt;
  if (systemPromptOptions !== undefined) result.systemPromptOptions = systemPromptOptions;
  return result;
}

function resolveTrustedBomSpanReplacements({
  host,
  sources,
  migrationConfig,
  trustedHostProofs,
  plan,
  trustedSpanPreservation,
} = {}) {
  if (!Array.isArray(trustedHostProofs) || trustedHostProofs.length === 0) {
    return { ok: true, replacements: null };
  }
  const migrated = new Set(Array.isArray(plan?.migrated) ? plan.migrated : []);
  const bomIds = (Array.isArray(migrationConfig) ? migrationConfig : [])
    .filter((entry) => entry && entry.version === BOM_WRITE_RULE_VERSION)
    .map((entry) => entry.dedupId)
    .filter((id) => migrated.has(id));
  if (bomIds.length === 0) return { ok: true, replacements: null };
  if (trustedSpanPreservation === null || trustedSpanPreservation === undefined) {
    return { ok: false, reason: "trusted_span_preservation_invalid" };
  }
  const resolved = resolveBomSpanPreservation({ host, sources, requested: trustedSpanPreservation });
  if (!resolved.ok || !bomIds.includes(resolved.dedupId)) {
    return { ok: false, reason: "trusted_span_preservation_invalid" };
  }
  return { ok: true, replacements: new Map([[resolved.dedupId, resolved.replacement]]) };
}

/**
 * Prepare OMP provider context before `prepareRequestSnapshot`.
 * Only `context.systemPrompt` `<repo-rules><file>` payloads are transformed.
 * User messages and every other context field are left untouched.
 */
export function prepareOmpContextForUpstream({
  context,
  sources = [],
  migrationConfig = [],
  semanticProofs = [],
  trustedHostProofs = [],
  trustedHostBinding: _callerBindingIgnored = null,
  trustedSpanPreservation = null,
  degraded = null,
  requestId = null,
  proofRequestId = requestId,
  requestText = null,
  log = null,
  now = Date.now,
  allowSimulationEvidence = false,
} = {}) {
  const configPresent = hasMigrationConfig(migrationConfig);
  if (!context || typeof context !== "object") {
    const summary = skipEvent({ host: "omp", requestId, reason: "invalid_context" });
    const events = [sanitizeOnDemandEvent(summary)];
    emitSafeEvents(log, events);
    return { context: context ?? null, changed: false, plan: null, events, summary, escalation: false };
  }
  if (!configPresent) {
    const summary = skipEvent({ host: "omp", requestId, reason: "not_configured" });
    const events = [sanitizeOnDemandEvent(summary)];
    emitSafeEvents(log, events);
    return {
      context,
      systemPrompt: context.systemPrompt,
      changed: false,
      plan: null,
      events,
      summary,
      escalation: false,
    };
  }
  if (Array.isArray(trustedHostProofs) && trustedHostProofs.length > 0 &&
      hasDuplicateOmpFileBlocks(context.systemPrompt)) {
    const summary = skipEvent({ host: "omp", requestId, reason: "duplicate_context_file_block" });
    const events = [sanitizeOnDemandEvent(summary)];
    emitSafeEvents(log, events);
    return {
      context,
      systemPrompt: context.systemPrompt,
      changed: false,
      plan: null,
      events,
      summary,
      escalation: false,
    };
  }
  const rawSystemPrompt = context.systemPrompt;
  const isString = typeof rawSystemPrompt === "string";
  const isArray = Array.isArray(rawSystemPrompt);
  if (!isString && !isArray) {
    const summary = skipEvent({ host: "omp", requestId, reason: "system_prompt_unavailable" });
    const events = [sanitizeOnDemandEvent(summary)];
    emitSafeEvents(log, events);
    return {
      context,
      systemPrompt: rawSystemPrompt,
      changed: false,
      plan: null,
      events,
      summary,
      escalation: false,
    };
  }

  const derivedBinding = Array.isArray(trustedHostProofs) && trustedHostProofs.length > 0 &&
      typeof proofRequestId === "string" && proofRequestId
    ? createTrustedHostProofBinding({
      host: "omp",
      requestId: proofRequestId,
      requestText,
      context,
    })
    : null;
  const proofCheck = validateSemanticProofs(semanticProofs, {
    host: "omp", requestId: proofRequestId, sources, now, allowSimulationEvidence,
    trustedHostProofs, trustedHostBinding: derivedBinding,
  });
  const plan = planOnDemandRules({
    host: "omp",
    sources,
    migrationConfig,
    semanticProofs: proofCheck.proofs,
    degraded: degradedForPlan(degraded),
    requestId,
    phase: "pre_send",
    now,
  });
  const spanCheck = resolveTrustedBomSpanReplacements({
    host: "omp",
    sources,
    migrationConfig,
    trustedHostProofs,
    plan,
    trustedSpanPreservation,
  });
  if (!spanCheck.ok) {
    const summary = skipEvent({ host: "omp", requestId, reason: spanCheck.reason });
    const events = [sanitizeOnDemandEvent(summary)];
    emitSafeEvents(log, events);
    return {
      context,
      systemPrompt: context.systemPrompt,
      changed: false,
      plan: null,
      events,
      summary,
      escalation: false,
    };
  }
  const transformEvents = [];
  let changed = false;
  let nextSystemPrompt;
  if (isString) {
    const transformed = transformOmpSystemPrompt({
      systemPrompt: rawSystemPrompt,
      plan,
      sources,
      requestId,
      spanReplacements: spanCheck.replacements,
    });
    transformEvents.push(...transformed.events);
    changed = transformed.changed;
    nextSystemPrompt = transformed.systemPrompt;
  } else {
    nextSystemPrompt = rawSystemPrompt.map((part) => {
      if (typeof part !== "string") return part;
      const transformed = transformOmpSystemPrompt({
        systemPrompt: part,
        plan,
        sources,
        requestId,
        spanReplacements: spanCheck.replacements,
      });
      transformEvents.push(...transformed.events);
      if (transformed.changed) changed = true;
      return transformed.systemPrompt;
    });
    if (!changed) nextSystemPrompt = rawSystemPrompt;
  }
  const nextContext = changed ? { ...context, systemPrompt: nextSystemPrompt } : context;
  return finishResult({
    host: "omp",
    requestId,
    context: nextContext,
    systemPrompt: nextSystemPrompt,
    configPresent,
    changed,
    plan,
    transformEvents,
    log,
  });
}

const OMP_RULES_BLOCK_PATTERN = /<repo-rules\b[^>]*>[\s\S]*?<\/repo-rules>/gu;
const OMP_FILE_BLOCK_PATTERN = /<file\s+path=(["'])(.*?)\1\s*>[\s\S]*?<\/file>/gu;

function hasDuplicateOmpFileBlocks(systemPrompt) {
  const parts = typeof systemPrompt === "string"
    ? [systemPrompt]
    : Array.isArray(systemPrompt) ? systemPrompt.filter((part) => typeof part === "string") : [];
  const seen = new Set();
  for (const part of parts) {
    OMP_RULES_BLOCK_PATTERN.lastIndex = 0;
    let blockMatch;
    while ((blockMatch = OMP_RULES_BLOCK_PATTERN.exec(part)) !== null) {
      OMP_FILE_BLOCK_PATTERN.lastIndex = 0;
      let fileMatch;
      while ((fileMatch = OMP_FILE_BLOCK_PATTERN.exec(blockMatch[0])) !== null) {
        const key = normalizePathLoose(fileMatch[2]);
        if (!key) continue;
        if (seen.has(key)) return true;
        seen.add(key);
      }
    }
  }
  return false;
}

function hasDuplicatePiContextFiles(targetOptions) {
  const files = Array.isArray(targetOptions?.contextFiles) ? targetOptions.contextFiles : [];
  const seen = new Set();
  for (const file of files) {
    if (!file || typeof file !== "object") continue;
    const key = normalizePathLoose(file.path);
    if (!key) continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function resolvePiContextTarget({ systemPromptOptions = null, context = null } = {}) {
  if (systemPromptOptions && typeof systemPromptOptions === "object") {
    return { targetOptions: systemPromptOptions, mode: "systemPromptOptions" };
  }
  if (context && typeof context === "object" &&
      context.systemPromptOptions && typeof context.systemPromptOptions === "object") {
    return { targetOptions: context.systemPromptOptions, mode: "context.systemPromptOptions" };
  }
  if (context && typeof context === "object" && Array.isArray(context.contextFiles)) {
    return {
      targetOptions: {
        contextFiles: context.contextFiles,
        ...(typeof context.forceSystemPrompt === "string"
          ? { forceSystemPrompt: context.forceSystemPrompt } : {}),
      },
      mode: "context.contextFiles",
    };
  }
  return { targetOptions: null, mode: null };
}

/**
 * Build the exact Pi structured provider binding from the same original
 * context and derived target used by preparePiContextForUpstream.
 */
export function createPiStructuredTrustedHostBinding({
  host = "pi",
  requestId,
  requestText = null,
  context = null,
  systemPromptOptions = null,
} = {}) {
  const { targetOptions } = resolvePiContextTarget({ systemPromptOptions, context });
  if (!targetOptions) throw new TypeError("Pi trusted host binding requires context target");
  return createTrustedHostProofBinding({
    host,
    requestId,
    requestText,
    context,
    target: targetOptions,
  });
}

/**
 * Prepare Pi context before provider/snapshot consumption.
 * Accepts either the `before_agent_start` `systemPromptOptions` object, a
 * wrapper `{ systemPromptOptions }`, or a provider `{ contextFiles }` context.
 * `forceSystemPrompt` makes Pi ignore structured options, so it is returned
 * unchanged.
 */
export function preparePiContextForUpstream({
  systemPromptOptions = null,
  context = null,
  sources = [],
  migrationConfig = [],
  semanticProofs = [],
  trustedHostProofs = [],
  trustedHostBinding: _callerBindingIgnored = null,
  trustedSpanPreservation = null,
  degraded = null,
  requestId = null,
  proofRequestId = requestId,
  requestText = null,
  log = null,
  now = Date.now,
  allowSimulationEvidence = false,
} = {}) {
  const configPresent = hasMigrationConfig(migrationConfig);
  const { targetOptions: resolvedTargetOptions, mode } =
    resolvePiContextTarget({ systemPromptOptions, context });
  let targetOptions = resolvedTargetOptions;

  if (!targetOptions) {
    const summary = skipEvent({ host: "pi", requestId, reason: "context_files_missing" });
    const events = [sanitizeOnDemandEvent(summary)];
    emitSafeEvents(log, events);
    return {
      context: context ?? null,
      systemPromptOptions: systemPromptOptions ?? null,
      changed: false,
      plan: null,
      events,
      summary,
      escalation: false,
    };
  }
  if (Array.isArray(trustedHostProofs) && trustedHostProofs.length > 0 &&
      hasDuplicatePiContextFiles(targetOptions)) {
    const summary = skipEvent({ host: "pi", requestId, reason: "duplicate_context_file_block" });
    const events = [sanitizeOnDemandEvent(summary)];
    emitSafeEvents(log, events);
    return {
      context: context ?? null,
      systemPromptOptions: targetOptions,
      changed: false,
      plan: null,
      events,
      summary,
      escalation: false,
    };
  }
  if (!configPresent) {
    const summary = skipEvent({ host: "pi", requestId, reason: "not_configured" });
    const events = [sanitizeOnDemandEvent(summary)];
    emitSafeEvents(log, events);
    return {
      context: context ?? null,
      systemPromptOptions: targetOptions,
      changed: false,
      plan: null,
      events,
      summary,
      escalation: false,
    };
  }

  const derivedBinding = Array.isArray(trustedHostProofs) && trustedHostProofs.length > 0 &&
      typeof proofRequestId === "string" && proofRequestId
    ? createTrustedHostProofBinding({
      host: "pi",
      requestId: proofRequestId,
      requestText,
      context: context ?? null,
      target: targetOptions,
    })
    : null;
  const proofCheck = validateSemanticProofs(semanticProofs, {
    host: "pi", requestId: proofRequestId, sources, now, allowSimulationEvidence,
    trustedHostProofs, trustedHostBinding: derivedBinding,
  });
  const plan = planOnDemandRules({
    host: "pi",
    sources,
    migrationConfig,
    semanticProofs: proofCheck.proofs,
    degraded: degradedForPlan(degraded),
    requestId,
    phase: "pre_send",
    now,
  });
  const spanCheck = resolveTrustedBomSpanReplacements({
    host: "pi",
    sources,
    migrationConfig,
    trustedHostProofs,
    plan,
    trustedSpanPreservation,
  });
  if (!spanCheck.ok) {
    const summary = skipEvent({ host: "pi", requestId, reason: spanCheck.reason });
    const events = [sanitizeOnDemandEvent(summary)];
    emitSafeEvents(log, events);
    return {
      context: context ?? null,
      systemPromptOptions: targetOptions,
      changed: false,
      plan: null,
      events,
      summary,
      escalation: false,
    };
  }
  const transformed = transformPiSystemPromptOptions({
    systemPromptOptions: targetOptions,
    plan,
    sources,
    requestId,
    spanReplacements: spanCheck.replacements,
  });
  const changed = transformed.changed;
  const nextOptions = transformed.systemPromptOptions;
  let nextContext = context ?? null;
  if (changed) {
    if (mode === "context.systemPromptOptions") {
      nextContext = { ...context, systemPromptOptions: nextOptions };
    } else if (mode === "context.contextFiles") {
      nextContext = { ...context, contextFiles: nextOptions.contextFiles };
    }
  }
  return finishResult({
    host: "pi",
    requestId,
    context: nextContext,
    systemPromptOptions: nextOptions,
    configPresent,
    changed,
    plan,
    transformEvents: transformed.events,
    log,
  });
}

/**
 * Build an explicit, minimal migrationConfig from a fixed acceptance job's
 * `migration` field. The exact body selects one current source clause; its
 * dedup identity and version are derived from those current sources. This
 * function never inspects job.cwd and returns [] when the body is absent or
 * ambiguous across sources (fail-open).
 */
export function buildMigrationConfigFromAcceptanceJob({
  job,
  sources = [],
  host = null,
} = {}) {
  const migration = job && typeof job === "object"
    ? (job.migration && typeof job.migration === "object"
      ? job.migration
      : (typeof job.exact_body === "string" ? job : null))
    : null;
  if (!migration || typeof migration.exact_body !== "string" || !migration.exact_body.trim()) return [];
  const target = normalizeText(migration.exact_body);
  const index = buildOnDemandRuleIndex({
    host: host ?? job.host ?? "unknown",
    sources,
  });
  const matches = [];
  for (const entry of index.entries) {
    if (!entry.in_context_file || entry.deterministic || entry.sticky) continue;
    const raw = normalizeText(entry.raw_text);
    const withoutBullet = normalizeText(String(entry.raw_text ?? "").replace(/^\s*-\s+/u, ""));
    if (![normalizeText(entry.text), raw, withoutBullet].includes(target)) continue;
    if (!matches.some((item) => item.dedup_id === entry.dedup_id)) matches.push(entry);
  }
  if (matches.length !== 1) return [];
  const entry = matches[0];
  const config = {
    sourcePath: entry.source_path,
    dedupId: entry.dedup_id,
    version: entry.version,
    enabled: migration.phase !== "disabled",
  };
  if (Array.isArray(entry.scope) && entry.scope.length > 0 && !entry.scope.includes("unknown")) {
    config.scope = [...entry.scope];
  }
  return [config];
}

function piContentText(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

export function renderPiSystemMessageText(message) {
  if (!message || typeof message !== "object") return "";
  const parts = [piContentText(message.content)];
  for (const value of Object.values(message.sections ?? {})) {
    if (typeof value === "string") parts.push(value);
  }
  return parts.filter((part) => part.length > 0).join("\n\n");
}

/**
 * Replay Pi 1.9.0 normalized transcript system messages exactly like
 * getCurrentSystemMessage: later system content appends, section patches
 * overwrite by name, null deletes a section.
 */
export function replayPiSystemMessage(messages = []) {
  const contentParts = [];
  const sections = new Map();
  const tools = new Map();
  let timestamp;
  let sawSystem = false;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== "system") continue;
    sawSystem = true;
    timestamp ??= message.timestamp;
    const text = piContentText(message.content);
    if (text.length > 0) contentParts.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else if (typeof value === "string") sections.set(name, value);
    }
    for (const removed of message.toolsRemoved ?? []) {
      if (removed && typeof removed.name === "string") tools.delete(removed.name);
    }
    for (const added of message.toolsAdded ?? []) {
      if (added && typeof added.name === "string") tools.set(added.name, added);
    }
  }
  if (!sawSystem) return null;
  const nextMessage = {
    role: "system",
    content: contentParts.join("\n\n"),
    ...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
    ...(tools.size > 0 ? { toolsAdded: [...tools.values()] } : {}),
    timestamp: timestamp ?? 0,
  };
  return {
    message: nextMessage,
    content: nextMessage.content,
    sections: nextMessage.sections ?? {},
    toolsAdded: nextMessage.toolsAdded ?? [],
    timestamp: nextMessage.timestamp,
    text: renderPiSystemMessageText(nextMessage),
  };
}

export function replayPiSystemPromptText(context = {}) {
  return replayPiSystemMessage(context?.messages)?.text ?? "";
}

/**
 * Build the exact Pi transcript trusted host binding: original transcript
 * context plus the precise derived systemPromptOptions target. This prevents a
 * structured target from bypassing the transcript shape check.
 */
export function createPiTranscriptTrustedHostBinding({
  host = "pi",
  requestId,
  requestText = null,
  context = null,
} = {}) {
  if (!context || typeof context !== "object") {
    throw new TypeError("Pi transcript trusted host binding requires context");
  }
  const replayed = replayPiSystemMessage(context.messages);
  if (!replayed) throw new TypeError("Pi transcript trusted host binding requires system messages");
  const sectionNames = Object.keys(replayed.sections ?? {});
  const target = sectionNames.length === 0
    ? { forceSystemPrompt: replayed.content ?? "", contextFiles: [] }
    : { contextFiles: extractPiProjectInstructionFiles(replayed.text) };
  return createTrustedHostProofBinding({
    host,
    requestId,
    requestText,
    context,
    target,
  });
}

export function extractPiProjectInstructionFiles(systemPrompt) {
  const raw = typeof systemPrompt === "string" ? systemPrompt : "";
  const files = [];
  const pattern = /<project_instructions(?:\s+path="([^"]*)")?>([\s\S]*?)<\/project_instructions>/gu;
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    files.push({
      path: match[1] || "AGENTS.md",
      content: String(match[2] ?? "").replace(/^\r?\n/u, "").replace(/\r?\n$/u, ""),
    });
  }
  return files;
}

function renderPiProjectContextSection(files) {
  const rendered = [
    "Project-specific instructions and guidelines:",
    ...files.map(({ path, content }) =>
      `<project_instructions path="${path}">\n${content}\n</project_instructions>`),
  ].join("\n\n");
  return `<project_context>\n${rendered}\n</project_context>`;
}

function skippedPiTranscript({ context, requestId, reason, log }) {
  const summary = skipEvent({ host: "pi", requestId, reason });
  const events = [sanitizeOnDemandEvent(summary)];
  emitSafeEvents(log, events);
  return {
    context,
    changed: false,
    plan: null,
    events,
    summary,
    escalation: false,
    systemPromptOptions: null,
  };
}

/**
 * Pi provider-bound transform for the real normalized transcript. It replays
 * system section patches, builds sources from the original prompt, and only
 * returns a new provider context; the transcript context is never mutated, so
 * later turns cannot inherit trimmed content.
 */
export function preparePiTranscriptContextForUpstream({
  context,
  sources = [],
  migrationConfig = [],
  semanticProofs = [],
  trustedHostProofs = [],
  trustedHostBinding: _callerBindingIgnored = null,
  trustedSpanPreservation = null,
  degraded = null,
  requestId = null,
  proofRequestId = requestId,
  requestText = null,
  log = null,
  now = Date.now,
  allowSimulationEvidence = false,
} = {}) {
  if (!context || typeof context !== "object") {
    return skippedPiTranscript({ context: context ?? null, requestId, reason: "invalid_context", log });
  }
  if (!hasMigrationConfig(migrationConfig)) {
    return skippedPiTranscript({ context, requestId, reason: "not_configured", log });
  }
  const replayed = replayPiSystemMessage(context.messages);
  if (!replayed) return skippedPiTranscript({ context, requestId, reason: "context_files_missing", log });
  const sectionNames = Object.keys(replayed.sections ?? {});
  if (sectionNames.length === 0) {
    if (typeof replayed.content === "string" && replayed.content.length > 0) {
      const forced = preparePiContextForUpstream({
        context,
        systemPromptOptions: { forceSystemPrompt: replayed.content, contextFiles: [] },
        sources,
        migrationConfig,
        semanticProofs,
        trustedHostProofs,
        trustedSpanPreservation,
        degraded,
        requestId,
        proofRequestId,
        requestText,
        log,
        now,
        allowSimulationEvidence,
      });
      return { ...forced, context };
    }
    return skippedPiTranscript({ context, requestId, reason: "context_files_missing", log });
  }
  const originalFiles = extractPiProjectInstructionFiles(replayed.text);
  if (originalFiles.length === 0) {
    return skippedPiTranscript({ context, requestId, reason: "context_files_missing", log });
  }
  const expectedOriginalSection = renderPiProjectContextSection(originalFiles);
  if (replayed.sections.project_context !== expectedOriginalSection) {
    return skippedPiTranscript({ context, requestId, reason: "project_context_shape_mismatch", log });
  }
  const prepared = preparePiContextForUpstream({
    context,
    systemPromptOptions: { contextFiles: originalFiles },
    sources,
    migrationConfig,
    semanticProofs,
    trustedHostProofs,
    trustedSpanPreservation,
    degraded,
    requestId,
    proofRequestId,
    requestText,
    log,
    now,
    allowSimulationEvidence,
  });
  if (!prepared.changed) return { ...prepared, context };
  const nextFiles = prepared.systemPromptOptions?.contextFiles ?? [];
  const nextSections = {
    ...replayed.sections,
    project_context: renderPiProjectContextSection(nextFiles),
  };
  const head = {
    role: "system",
    content: replayed.content ?? "",
    ...(Object.keys(nextSections).length > 0 ? { sections: nextSections } : {}),
    ...(replayed.toolsAdded?.length > 0 ? { toolsAdded: replayed.toolsAdded } : {}),
    timestamp: replayed.timestamp ?? 0,
  };
  const nextContext = {
    ...context,
    messages: [head, ...(Array.isArray(context.messages) ? context.messages : [])
      .filter((message) => message?.role !== "system")],
  };
  return { ...prepared, context: nextContext };
}
