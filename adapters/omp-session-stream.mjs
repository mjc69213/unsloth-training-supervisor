// OMP session-level semantic stream hook loaded by the version-pinned local
// OMP runtime. It resolves the shared filter core and coordinator, binds a
// structured snapshot built from THIS request's context.systemPrompt
// <repo-rules> files, then wraps only the outer main-loop streamFn.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createOmpStreamFilter, extractContextFilesFromSystemPrompt } from "./omp-stream-filter.mjs";
import { createPiStreamFilter } from "./pi-stream-filter.mjs";
import {
  claimFixedContractProofRequest,
  normalizeOnDemandContract,
  prepareOmpContextForUpstream,
  readOnDemandContractFromEnv,
  validateSemanticProofs,
} from "./on-demand-prompt.mjs";

const CONTRACT_VERSION = "1.0";
const SAFE_LOG_KEYS = [
  "host", "status", "reason", "error_code", "action", "phase", "scope", "is_final",
  "text_chars", "approved_chars", "correction_count", "rule_ids", "rule_count",
  "catalog_hash", "context_files_count", "resolved_ttsr_rules_status", "snapshot_origin",
  "interaction_key", "session_id", "prompt_id", "interaction_id", "turn_id", "request_id",
  "breaker_state", "attempt", "source", "duration_ms",
  "model_calls", "latency_ms", "pages_total", "pages_checked", "eligible_count",
  "interruptible_count", "incomplete", "vacuum_kind",
  "changed", "removed", "restored", "deterministic_fallback", "escalation",
  "migration_phase", "migrated_count", "preserved_count",
];

function fileUrlFor(specifier) {
  if (typeof specifier !== "string" || specifier.trim() === "") return null;
  if (specifier.startsWith("file:")) return specifier;
  return pathToFileURL(resolve(specifier)).href;
}

function errorCode(error) {
  const value = stringSafe(error?.code) || stringSafe(error?.name) || "error";
  return value.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 64) || "error";
}

function stringSafe(value) {
  return typeof value === "string" && value ? value : "";
}

function createJsonlLogger(env = {}) {
  const outputPath = env.SUPERVISOR_OMP_STREAM_LOG_PATH ||
    fileURLToPath(new URL("../logs/omp-semantic-stream.jsonl", import.meta.url));
  return (event, payload = {}, meta = {}) => {
    try {
      const merged = { ...(payload && typeof payload === "object" ? payload : {}),
        ...(meta && typeof meta === "object" ? meta : {}) };
      const record = { ts: new Date().toISOString(), event, host: "omp" };
      for (const key of SAFE_LOG_KEYS) {
        const value = merged[key];
        if (value === undefined || value === null) continue;
        record[key] = typeof value === "string" ? value.slice(0, 120) : value;
      }
      mkdirSync(dirname(outputPath), { recursive: true });
      appendFileSync(outputPath, `${JSON.stringify(record)}\n`, "utf8");
    } catch {
      // Logging must never affect filtering or agent startup.
    }
  };
}

function hasOnDemandMigrationConfig(config) {
  if (Array.isArray(config)) return config.some((item) => item && typeof item === "object");
  if (config && typeof config === "object" && Array.isArray(config.rules)) {
    return config.rules.some((item) => item && typeof item === "object");
  }
  return false;
}

function hasOwn(object, key) {
  return object != null && typeof object === "object" &&
    Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined;
}

function proofSignature(proof) {
  if (!proof || typeof proof !== "object") return "";
  return JSON.stringify({
    executionId: proof.executionId ?? null,
    issuedAt: proof.issuedAt ?? proof.issued_at ?? null,
    expiresAt: proof.expiresAt ?? proof.expires_at ?? null,
    evidenceKind: proof.evidenceKind ?? null,
    version: proof.version ?? null,
  });
}

function proofDedupId(proof) {
  return proof?.dedupId ?? proof?.dedup_id ?? proof?.ruleKey ?? null;
}

function proofVersion(proof) {
  return proof?.version ?? proof?.contentVersion ?? proof?.ruleVersion ?? null;
}

function isDegradingDecision(decision) {
  if (!decision || typeof decision !== "object") return false;
  const status = String(decision.status ?? "").toLowerCase();
  const reason = String(decision.reason ?? "").toLowerCase();
  const normal = new Set([
    "clean", "violation", "cache_hit", "duplicate_checkpoint",
    "aborted", "cancelled", "canceled", "user_cancel", "user_cancelled",
  ]);
  if (normal.has(status)) return false;
  if (normal.has(reason)) return false;
  if (decision.incomplete === true) return true;
  const breaker = String(decision.breaker_state ?? "").toLowerCase();
  if (breaker === "open" || breaker === "half_open") return true;
  const degradedStatuses = new Set([
    "failed", "failure", "invalid", "incomplete", "unavailable",
    "degraded", "error", "timeout", "deadline_exceeded", "breaker_open",
  ]);
  if (degradedStatuses.has(status)) return true;
  return /(?:^|_)(failed|invalid|incomplete|unavailable|timeout|error|gap|degraded)(?:$|_)/u.test(reason);
}

function ompContextFingerprint(context) {
  try {
    const raw = JSON.stringify(context ?? null);
    let hash = 2166136261;
    for (let index = 0; index < raw.length; index += 1) {
      hash ^= raw.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  } catch {
    return "0";
  }
}

function readOmpOnDemandContract(options, context, env = process.env) {
  const pick = (key) => (hasOwn(options, key) ? options[key] : hasOwn(context, key) ? context[key] : undefined);
  const hostRequestId = pick("requestId");
  const hostId = typeof hostRequestId === "string" && hostRequestId ? hostRequestId : null;
  const directContract = hasOwn(options, "onDemandContract")
    ? options.onDemandContract
    : hasOwn(context, "onDemandContract")
      ? context.onDemandContract
      : undefined;
  const contractResult = directContract !== undefined
    ? normalizeOnDemandContract(directContract, { host: "omp" })
    : readOnDemandContractFromEnv(env, { host: "omp" });
  const explicitContract = directContract !== undefined || contractResult.reason !== "not_configured";
  const allowSimulationEvidence = options?.allowSimulationEvidence === true ||
    Boolean(env && env.SUPERVISOR_OMP_TEST_JOB_PATH);
  if (explicitContract) {
    if (!contractResult.ok) {
      return {
        invalid: true, contractReason: contractResult.reason,
        sources: [], migrationConfig: [], semanticProofs: [], degraded: null,
        requestId: hostId, proofRequestId: hostId, runtimeRequestId: hostId,
        fixedContractRequestId: false,
        allowSimulationEvidence,
      };
    }
    const normalized = contractResult.contract;
    const contractId = typeof normalized.request_id === "string" && normalized.request_id
      ? normalized.request_id
      : null;
    const proofRequestId = hostId ?? contractId;
    const runtimeRequestId = hostId ?? (contractId ? `${contractId}:${ompContextFingerprint(context)}` : null);
    return {
      invalid: false, contractReason: null,
      sources: normalized.sources,
      migrationConfig: normalized.migrationConfig,
      semanticProofs: normalized.semanticProofs,
      degraded: normalized.degraded,
      requestId: contractId,
      proofRequestId,
      runtimeRequestId,
      fixedContractRequestId: !hostId && Boolean(contractId),
      allowSimulationEvidence,
    };
  }
  const legacyKeys = ["onDemandSources", "onDemandMigrationConfig", "onDemandSemanticProofs", "onDemandDegraded"];
  const hasLegacy = legacyKeys.some((key) => hasOwn(options, key) || hasOwn(context, key));
  return {
    invalid: false, contractReason: null,
    sources: hasLegacy ? (pick("onDemandSources") ?? []) : [],
    migrationConfig: hasLegacy ? (pick("onDemandMigrationConfig") ?? []) : [],
    semanticProofs: hasLegacy ? (pick("onDemandSemanticProofs") ?? []) : [],
    degraded: hasLegacy ? (pick("onDemandDegraded") ?? null) : null,
    requestId: hostId,
    proofRequestId: hostId,
    runtimeRequestId: hostId,
    fixedContractRequestId: false,
    allowSimulationEvidence,
  };
}

function withPiFallback(sharedFactory) {
  return (options = {}) => {
    try {
      return sharedFactory(options);
    } catch (error) {
      if (options.host === "omp" && /Unsupported stream filter host/iu.test(String(error?.message ?? ""))) {
        const { host: _host, ...piOptions } = options;
        return createPiStreamFilter(piOptions);
      }
      throw error;
    }
  };
}

async function resolveCreateStreamFilter(env) {
  const configured = fileUrlFor(env.SUPERVISOR_OMP_STREAM_CORE_MODULE);
  const candidates = [
    configured,
    new URL("./semantic-stream-filter.mjs", import.meta.url).href,
    new URL("../src/stream-filter-core.mjs", import.meta.url).href,
    new URL("../adapters/stream-filter-core.mjs", import.meta.url).href,
    new URL("../src/stream-filter.mjs", import.meta.url).href,
    new URL("./pi-stream-filter.mjs", import.meta.url).href,
  ].filter(Boolean);
  const seen = new Set();
  for (const url of candidates) {
    if (seen.has(url)) continue;
    seen.add(url);
    try {
      const mod = await import(url);
      if (typeof mod.createStreamFilter === "function") {
        return { createStreamFilter: withPiFallback(mod.createStreamFilter), source: url };
      }
      if (typeof mod.createPiStreamFilter === "function") {
        return {
          createStreamFilter: (options = {}) => {
            const { host: _host, ...piOptions } = options;
            return mod.createPiStreamFilter(piOptions);
          },
          source: url,
        };
      }
    } catch (error) {
      if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    }
  }
  throw new Error("shared createStreamFilter core unavailable");
}

async function resolveCoordinator(env, { cwd, agentDir, log }) {
  const configured = fileUrlFor(env.SUPERVISOR_OMP_COORDINATOR_MODULE);
  const url = configured ?? new URL("./semantic-stream-coordinator.mjs", import.meta.url).href;
  const mod = await import(url);
  const candidate = mod.createSemanticStreamCoordinator ?? mod.createCoordinator ??
    (typeof mod.default === "function" ? mod.default : null);
  if (typeof candidate !== "function") {
    throw new Error("OMP semantic stream coordinator export unavailable");
  }
  const created = await candidate({ host: "omp", cwd, agentDir, env, log });
  if (!created || typeof created.checkCheckpoint !== "function") {
    throw new Error("OMP semantic stream coordinator did not return checkCheckpoint");
  }
  return created;
}

/**
 * Create a per-session hook with injectable dependencies (fixed-stream tests
 * and the real launcher loader both use this).
 */
export function createOmpSessionStreamHook({
  createStreamFilter,
  coordinator,
  cwd = process.cwd(),
  env = process.env,
  onEvent = null,
  log = (event, fields = {}) => {
    if (typeof onEvent === "function") onEvent({ event, ...fields });
  },
} = {}) {
  if (typeof createStreamFilter !== "function") {
    throw new Error("OMP session stream hook requires createStreamFilter");
  }
  if (!coordinator || typeof coordinator.checkCheckpoint !== "function") {
    throw new Error("OMP session stream hook requires coordinator");
  }
  const sessionDegraded = new Map();
  const usedFixedContractRequests = new Set();
  let activeMigration = [];

  const proofAllowedForSession = (proof) => {
    const dedupId = proofDedupId(proof);
    const version = proofVersion(proof);
    if (typeof dedupId !== "string" || typeof version !== "string") return true;
    const record = sessionDegraded.get(`${dedupId}@${version}`);
    if (!record) return true;
    return proofSignature(proof) !== record.proofSignature;
  };

  const clearRecoveredDegraded = (records) => {
    for (const record of Array.isArray(records) ? records : []) {
      const key = `${record.dedupId}@${record.version}`;
      const current = sessionDegraded.get(key);
      if (current && current.proofSignature !== record.proofSignature) sessionDegraded.delete(key);
    }
  };

  const observeDecision = (decision) => {
    if (!Array.isArray(activeMigration) || activeMigration.length === 0) return;
    if (!isDegradingDecision(decision)) {
      clearRecoveredDegraded(activeMigration);
      return;
    }
    const reason = typeof decision?.reason === "string" ? decision.reason : "semantic_degraded";
    for (const record of activeMigration) {
      sessionDegraded.set(`${record.dedupId}@${record.version}`, {
        dedupId: record.dedupId,
        version: record.version,
        proofSignature: record.proofSignature,
        reason,
      });
    }
  };

  const observedCoordinator = Object.create(coordinator);
  observedCoordinator.checkCheckpoint = async (input) => {
    const decision = await coordinator.checkCheckpoint(input);
    observeDecision(decision);
    return decision;
  };
  if (typeof coordinator.preflightToolCall === "function") {
    observedCoordinator.preflightToolCall = async (input) => {
      const decision = await coordinator.preflightToolCall(input);
      observeDecision(decision);
      return decision;
    };
  }

  const migrationRecordsFromResult = (result, acceptedProofs) => {
    const plan = result?.plan;
    if (!plan || !Array.isArray(plan.migrated) || plan.migrated.length === 0) return [];
    const migrated = new Set(plan.migrated);
    const records = [];
    for (const entry of Array.isArray(plan.entries) ? plan.entries : []) {
      if (!migrated.has(entry?.dedup_id)) continue;
      const proofs = acceptedProofs.filter((proof) =>
        proofDedupId(proof) === entry.dedup_id && proofVersion(proof) === entry.version);
      records.push({
        dedupId: entry.dedup_id,
        version: entry.version,
        proofSignature: proofs.map(proofSignature).sort().join("|"),
      });
    }
    return records;
  };

  async function prepareRequestSnapshot(context, options = {}) {
    if (typeof coordinator.prepareSnapshot !== "function") {
      log("rule_snapshot", {
        status: "unavailable", reason: "prepare_snapshot_unavailable",
        context_files_count: 0, resolved_ttsr_rules_status: "unavailable",
      });
      return { ok: false, reason: "prepare_snapshot_unavailable" };
    }
    const hasSystemPromptSource = Boolean(context &&
      (typeof context.systemPrompt === "string" || Array.isArray(context.systemPrompt)));
    const contextFiles = extractContextFilesFromSystemPrompt(context?.systemPrompt);
    const resolvedTtsrRules = Array.isArray(options?.resolvedTtsrRules)
      ? options.resolvedTtsrRules
      : [];
    const resolvedTtsrRulesStatus = typeof options?.resolvedTtsrRulesStatus === "string" &&
      options.resolvedTtsrRulesStatus
      ? options.resolvedTtsrRulesStatus
      : (resolvedTtsrRules.length > 0 ? "provided" : "unavailable");
    const snapshotMeta = {
      origin: "omp_context_system_prompt",
      context_files_source: "context.systemPrompt:<repo-rules>",
      context_files_count: contextFiles.length,
      resolved_ttsr_rules_status: resolvedTtsrRulesStatus,
      memory_catalog_source: "coordinator_default",
      source_completeness: hasSystemPromptSource ? "complete" : "unavailable",
    };
    try {
      const snapshot = await coordinator.prepareSnapshot({
        host: "omp",
        cwd: typeof context?.cwd === "string" ? context.cwd : cwd,
        contextFiles,
        // Injected by the OMP session seam when session.ttsrManager is
        // reachable; otherwise remains empty with unavailable metadata.
        resolvedTtsrRules,
        publishedMemoryEntries: [],
        extraEntries: [],
        snapshotMeta,
        includeMemoryCatalog: true,
        signal: options?.signal,
      });
      const count = Array.isArray(snapshot?.index?.entries) ? snapshot.index.entries.length : 0;
      const hasStructuredIndex = Boolean(snapshot && typeof snapshot === "object" &&
        snapshot.index && typeof snapshot.index === "object");
      // Contract: an empty rule index is true vacuum only when the source was
      // complete. A missing index, unavailable/incomplete source metadata, or
      // incomplete memory catalog must fail open as unavailable instead of
      // claiming full coverage.
      const snapshotMetaOut = snapshot?.catalog?.snapshot_meta ?? snapshot?.snapshot_meta ?? null;
      const sourceCompleteness = String(
        snapshotMetaOut?.source_completeness ?? snapshot?.source_completeness ??
        snapshotMeta.source_completeness ?? "",
      ).toLowerCase();
      const memoryStatus = String(
        snapshotMetaOut?.memory_catalog_status ??
        snapshot?.catalog?.memory_catalog?.status ?? "",
      ).toLowerCase();
      const sourceIncomplete = ["unavailable", "incomplete", "partial", "unknown", "degraded"]
        .includes(sourceCompleteness);
      const memoryIncomplete = ["incomplete", "fallback", "disabled"].includes(memoryStatus);
      const ready = hasStructuredIndex && !sourceIncomplete && !memoryIncomplete;
      let reason;
      if (!hasStructuredIndex) reason = "missing_rule_snapshot";
      else if (sourceIncomplete || memoryIncomplete) reason = "incomplete_rule_snapshot";
      else reason = count > 0 ? "ok" : "empty_rule_snapshot";
      log("rule_snapshot", {
        status: ready ? "ready" : "unavailable",
        reason,
        rule_count: count,
        catalog_hash: snapshot?.index?.catalog_hash ?? null,
        snapshot_origin: snapshotMeta.origin,
        source_completeness: sourceCompleteness || "unknown",
        context_files_count: contextFiles.length,
        resolved_ttsr_rules_status: resolvedTtsrRulesStatus,
      });
      return {
        ok: ready,
        snapshot,
        reason,
        rule_count: count,
        source_completeness: sourceCompleteness || "unknown",
        resolved_ttsr_rules_status: resolvedTtsrRulesStatus,
      };
    } catch (error) {
      log("rule_snapshot", {
        status: "unavailable", reason: "snapshot_prepare_failed",
        error_code: errorCode(error), context_files_count: contextFiles.length,
        resolved_ttsr_rules_status: resolvedTtsrRulesStatus,
      });
      return { ok: false, reason: "snapshot_prepare_failed", error_code: errorCode(error) };
    }
  }

  function transformOnDemandContext(context, options, onDemand) {
    if (!onDemand || onDemand.invalid) return context;
    const migrationConfig = onDemand.migrationConfig;
    if (!hasOnDemandMigrationConfig(migrationConfig)) return context;
    const proofCheck = validateSemanticProofs(onDemand.semanticProofs, {
      host: "omp",
      requestId: onDemand.proofRequestId ?? onDemand.requestId,
      sources: onDemand.sources,
      allowSimulationEvidence: onDemand.allowSimulationEvidence,
    });
    let acceptedProofs = proofCheck.proofs.filter(proofAllowedForSession);
    if (acceptedProofs.length > 0 && onDemand.fixedContractRequestId) {
      if (!claimFixedContractProofRequest(usedFixedContractRequests, onDemand.proofRequestId, { fixedContract: true })) {
        acceptedProofs = [];
        log("on_demand_skip", {
          host: "omp",
          request_id: onDemand.runtimeRequestId ?? onDemand.requestId ?? null,
          phase: "skip",
          reason: "proof_request_reused",
          changed: false,
          escalation: false,
        });
      }
    }
    const transformed = prepareOmpContextForUpstream({
      context,
      sources: Array.isArray(onDemand.sources) ? onDemand.sources : [],
      migrationConfig,
      semanticProofs: acceptedProofs,
      degraded: onDemand.degraded ?? null,
      proofRequestId: onDemand.proofRequestId ?? onDemand.requestId,
      requestId: onDemand.runtimeRequestId ?? onDemand.requestId ?? null,
      log,
      allowSimulationEvidence: onDemand.allowSimulationEvidence,
    });
    activeMigration = migrationRecordsFromResult(transformed, acceptedProofs);
    if (activeMigration.length > 0 && transformed?.changed) clearRecoveredDegraded(activeMigration);
    return transformed?.context ?? context;
  }

  function startFilter({ model, context, options, upstreamFactory, snapshot, onDemand }) {
    try {
      const filter = createOmpStreamFilter({
        createStreamFilter,
        upstreamFactory,
        coordinator: observedCoordinator,
        snapshot,
        maxRetries: 1,
      });
      const filterContext = transformOnDemandContext(context, options, onDemand);
      const stream = filter(model, filterContext, options);
      if (stream && typeof stream.then === "function") {
        return stream.catch((error) => {
          log("omp_stream_filter", {
            status: "fail_open", reason: "filter_start_failed", error_code: errorCode(error),
          });
          // Async setup failure must restore the original provider prompt.
          return upstreamFactory(model, context, options);
        });
      }
      return stream;
    } catch (error) {
      log("omp_stream_filter", {
        status: "fail_open", reason: "filter_call_failed", error_code: errorCode(error),
      });
      return upstreamFactory(model, context, options);
    }
  }

  return {
    wrap({
      model,
      context,
      options = {},
      upstreamFactory,
      resolvedTtsrRules,
      resolvedTtsrRulesStatus,
      onDemandContract,
      allowSimulationEvidence,
    } = {}) {
      if (typeof upstreamFactory !== "function") {
        throw new Error("OMP session stream hook requires upstreamFactory");
      }
      if (typeof coordinator.prepareSnapshot !== "function") {
        log("rule_snapshot", {
          status: "unavailable", reason: "prepare_snapshot_unavailable",
          context_files_count: 0, resolved_ttsr_rules_status: "unavailable",
        });
        return upstreamFactory(model, context, options);
      }
      const omOptions = allowSimulationEvidence === true
        ? { ...options, allowSimulationEvidence: true }
        : options;
      const onDemand = readOmpOnDemandContract(
        onDemandContract !== undefined ? { ...omOptions, onDemandContract } : omOptions,
        context,
        env,
      );
      if (onDemand.invalid) {
        log("on_demand_skip", {
          host: "omp",
          status: "skip",
          reason: onDemand.contractReason ?? "contract_invalid",
          changed: false,
          escalation: false,
        });
      }
      return prepareRequestSnapshot(context, {
        signal: options?.signal,
        resolvedTtsrRules,
        resolvedTtsrRulesStatus,
      }).then((prepared) => {
        if (!prepared.ok) return upstreamFactory(model, context, options);
        activeMigration = [];
        return startFilter({
          model, context, options, upstreamFactory,
          snapshot: prepared.snapshot,
          onDemand,
        });
      });
    },
    close() {
      /* host holds no cross-request mutable state */
    },
  };
}

export async function loadOmpStreamHook({ cwd = process.cwd(), agentDir = null, env = process.env } = {}) {
  const core = await resolveCreateStreamFilter(env);
  const log = createJsonlLogger(env);
  const coordinator = await resolveCoordinator(env, { cwd, agentDir, log });
  const hook = createOmpSessionStreamHook({
    createStreamFilter: core.createStreamFilter,
    coordinator,
    cwd,
    env,
    log,
  });
  log("omp_stream_hook_init", {
    status: "ready",
    source: core.source,
    resolved_ttsr_rules_status: "unavailable",
  });
  return {
    ...hook,
    meta: {
      host: "omp",
      contract_version: CONTRACT_VERSION,
      filter_source: core.source,
      resolved_ttsr_rules_status: "unavailable",
    },
  };
}
