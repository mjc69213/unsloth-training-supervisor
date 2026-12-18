import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createPiStreamFilter, validatePiStreamCoordinator } from "./pi-stream-filter.mjs";
import { createPiSemanticCoordinator, preparePiSnapshot } from "./pi-semantic-coordinator.mjs";
import {
  ON_DEMAND_CONTRACT_VERSION,
  claimFixedContractProofRequest,
  normalizeOnDemandContract,
  preparePiContextForUpstream,
  preparePiTranscriptContextForUpstream,
  readOnDemandContractFromEnv,
  sanitizeOnDemandEvent,
  validateSemanticProofs,
} from "./on-demand-prompt.mjs";

const wrappedAgents = new WeakSet();

function logProbe(event, extra = {}) {
  if (!process.env.PI_STREAM_PROBE_LOG) return;
  appendFileSync(process.env.PI_STREAM_PROBE_LOG, `${JSON.stringify({ event, ...extra })}\n`, "utf8");
}

function hasOwn(object, key) {
  return object != null && typeof object === "object" &&
    Object.prototype.hasOwnProperty.call(object, key) &&
    object[key] !== undefined;
}

function hasLegacyOnDemand(options, context) {
  const keys = ["onDemandSources", "onDemandMigrationConfig", "onDemandSemanticProofs", "onDemandDegraded"];
  return keys.some((key) => hasOwn(options, key) || hasOwn(context, key));
}

function piAcceptanceSeamAllowed(env = process.env, explicit = null) {
  if (explicit === true) return true;
  return Boolean(env && (env.PI_HOST_JOB_PATH || env.PI_HOST_RUNNER_REPO_ROOT));
}

function readOnDemandContract(options, context, env = process.env) {
  const pick = (key) => (hasOwn(options, key) ? options[key] : hasOwn(context, key) ? context[key] : undefined);
  const directContract = hasOwn(options, "onDemandContract")
    ? options.onDemandContract
    : hasOwn(context, "onDemandContract")
      ? context.onDemandContract
      : undefined;
  const contractResult = directContract !== undefined
    ? normalizeOnDemandContract(directContract, { host: "pi" })
    : readOnDemandContractFromEnv(env, { host: "pi" });
  const explicitContract = directContract !== undefined || contractResult.reason !== "not_configured";
  const allowSimulationEvidence = piAcceptanceSeamAllowed(env, options?.allowSimulationEvidence);
  const hostRequestId = hasOwn(options, "requestId")
    ? options.requestId
    : hasOwn(context, "requestId")
      ? context.requestId
      : hasOwn(context, "request_id")
        ? context.request_id
        : null;
  const hostId = typeof hostRequestId === "string" && hostRequestId ? hostRequestId : null;
  if (explicitContract) {
    if (!contractResult.ok) {
      return {
        invalid: true, contractReason: contractResult.reason, contractPresent: true,
        sources: [], migrationConfig: [], semanticProofs: [], degraded: null, requestId: hostId,
        fixedContractRequestId: false,
        allowSimulationEvidence,
      };
    }
    const normalized = contractResult.contract;
    return {
      invalid: false, contractReason: null, contractPresent: true,
      contractVersion: ON_DEMAND_CONTRACT_VERSION,
      sources: normalized.sources,
      migrationConfig: normalized.migrationConfig,
      semanticProofs: normalized.semanticProofs,
      degraded: normalized.degraded,
      requestId: normalized.request_id,
      fixedContractRequestId: !hostId && typeof normalized.request_id === "string" && Boolean(normalized.request_id),
      allowSimulationEvidence,
    };
  }
  if (hasLegacyOnDemand(options, context)) {
    return {
      invalid: false, contractPresent: false,
      sources: pick("onDemandSources") ?? [],
      migrationConfig: pick("onDemandMigrationConfig") ?? [],
      semanticProofs: pick("onDemandSemanticProofs") ?? [],
      degraded: pick("onDemandDegraded") ?? null,
      requestId: pick("requestId") ?? null,
      fixedContractRequestId: false,
      allowSimulationEvidence,
    };
  }
  return {
    invalid: false, contractPresent: false,
    sources: [], migrationConfig: [], semanticProofs: [], degraded: null,
    requestId: pick("requestId") ?? null, fixedContractRequestId: false, allowSimulationEvidence,
  };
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

function shortContextFingerprint(context) {
  try {
    const raw = JSON.stringify({
      messages: Array.isArray(context?.messages)
        ? context.messages.map((message) => ({
          role: message?.role ?? null,
          content: message?.content ?? null,
          sections: message?.sections ?? null,
        })).slice(-4)
        : [],
      requestId: context?.requestId ?? context?.request_id ?? null,
    });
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

function effectiveProofRequestId(contract, options, context) {
  const hostRequestId = hasOwn(options, "requestId")
    ? options.requestId
    : hasOwn(context, "requestId")
      ? context.requestId
      : hasOwn(context, "request_id")
        ? context.request_id
        : null;
  if (typeof hostRequestId === "string" && hostRequestId) return hostRequestId;
  if (typeof contract.requestId === "string" && contract.requestId) return contract.requestId;
  return null;
}

function runtimeRequestId(contract, options, context) {
  const hostRequestId = hasOwn(options, "requestId")
    ? options.requestId
    : hasOwn(context, "requestId")
      ? context.requestId
      : null;
  if (typeof hostRequestId === "string" && hostRequestId) return hostRequestId;
  if (typeof contract.requestId === "string" && contract.requestId) {
    // Do not present a fixed contract-file id as an actual per-turn host id.
    if (Array.isArray(context?.messages)) {
      return `${contract.requestId}:${shortContextFingerprint(context)}`;
    }
    return contract.requestId;
  }
  return null;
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

function logOnDemandProbe(eventName, payload = {}) {
  const safe = sanitizeOnDemandEvent({ ...payload, event: payload?.event ?? eventName });
  const event = typeof safe.event === "string" ? safe.event : null;
  const fields = { ...safe };
  delete fields.event;
  logProbe("on_demand", { on_demand_event: event, ...fields });
}

function contextForSnapshot(context) {
  if (!context || typeof context !== "object") return context;
  if (Array.isArray(context.contextFiles)) return context;
  const optionFiles = context.systemPromptOptions?.contextFiles;
  if (!Array.isArray(optionFiles)) return context;
  // Snapshot must see the original rule bodies even when Pi supplied them
  // through structured systemPromptOptions rather than top-level contextFiles.
  return { ...context, contextFiles: optionFiles };
}

export async function instrumentPiCliSession({ session, modelRuntime, options }) {
  if (!session?.agent || typeof session.agent.streamFunction !== "function") {
    throw new Error("Pi CLI hook: session.agent.streamFunction is unavailable");
  }
  if (wrappedAgents.has(session.agent)) return;
  const cwd = typeof options?.cwd === "string" && options.cwd ? options.cwd : process.cwd();
  const coordinatorLog = (kind, payload = {}) => {
    if (!process.env.PI_STREAM_PROBE_LOG) return;
    const safe = {
      coordinator_event: kind,
      status: typeof payload.status === "string" ? payload.status : null,
      reason: typeof payload.reason === "string" ? payload.reason : null,
      action: typeof payload.action === "string" ? payload.action : null,
      error_code: typeof payload.error_code === "string" ? payload.error_code : null,
      phase: typeof payload.phase === "string" ? payload.phase : null,
      scope: typeof payload.scope === "string" ? payload.scope : null,
      model_calls: Number.isFinite(payload.model_calls) ? payload.model_calls : null,
      latency_ms: Number.isFinite(payload.latency_ms) ? payload.latency_ms : null,
      pages_total: Number.isFinite(payload.pages_total) ? payload.pages_total : null,
      pages_checked: Number.isFinite(payload.pages_checked) ? payload.pages_checked : null,
      incomplete: typeof payload.incomplete === "boolean" ? payload.incomplete : null,
      breaker_state: typeof payload.breaker_state === "string" ? payload.breaker_state : null,
      correction_count: Number.isFinite(payload.correction_count) ? payload.correction_count : null,
      rule_count: Number.isFinite(payload.rule_count) ? payload.rule_count : null,
    };
    logProbe("coordinator", safe);
  };
  const coordinatorSpec = process.env.SUPERVISOR_PI_COORDINATOR_MODULE;
  let coordinator;
  if (coordinatorSpec) {
    const coordinatorUrl = coordinatorSpec.startsWith("file:")
      ? coordinatorSpec
      : pathToFileURL(coordinatorSpec).href;
    const coordinatorModule = await import(coordinatorUrl);
    const factory = coordinatorModule.createPiSemanticCoordinator ??
      coordinatorModule.createCoordinator ??
      coordinatorModule.default;
    coordinator = typeof factory === "function"
      ? await factory({ host: "pi", cwd, env: process.env, log: coordinatorLog })
      : factory;
  } else {
    coordinator = createPiSemanticCoordinator({ host: "pi", cwd, env: process.env, log: coordinatorLog });
  }
  validatePiStreamCoordinator(coordinator);

  const agent = session.agent;
  const originalStreamFunction = agent.streamFunction;
  const sessionDegraded = new Map();
  const usedFixedContractRequests = new Set();
  let activeMigration = [];
  const env = options?.env ?? process.env;

  const proofAllowedForSession = (proof) => {
    const dedupId = proofDedupId(proof);
    const version = proofVersion(proof);
    if (typeof dedupId !== "string" || typeof version !== "string") return true;
    const record = sessionDegraded.get(`${dedupId}@${version}`);
    if (!record) return true;
    return proofSignature(proof) !== record.proofSignature;
  };

  const clearRecoveredDegraded = (migrationRecords) => {
    for (const record of Array.isArray(migrationRecords) ? migrationRecords : []) {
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
    const entries = Array.isArray(plan.entries) ? plan.entries : [];
    const records = [];
    for (const entry of entries) {
      if (!migrated.has(entry?.dedup_id)) continue;
      const proofs = acceptedProofs.filter((proof) =>
        proofDedupId(proof) === entry.dedup_id && proofVersion(proof) === entry.version);
      const signatures = proofs.map(proofSignature).sort();
      records.push({
        dedupId: entry.dedup_id,
        version: entry.version,
        proofSignature: signatures.join("|"),
      });
    }
    return records;
  };

  const upstreamFactory = async (model, context, streamOptions) => {
    // Snapshot must always be built from the original context so migrated
    // clauses remain visible to semantic review.
    const prepared = await preparePiSnapshot(coordinator, contextForSnapshot(context), {
      cwd,
      signal: streamOptions?.signal,
    });
    logProbe("pi_cli_snapshot", {
      status: prepared.ok ? "ready" : "unavailable",
      reason: prepared.reason ?? null,
      rule_count: prepared.rule_count ?? 0,
      context_files_count: prepared.context_files_count ?? 0,
      resolved_ttsr_rules_status: prepared.resolved_ttsr_rules_status ?? "unavailable",
    });
    const onDemand = readOnDemandContract(options, context, env);
    const proofRequestId = effectiveProofRequestId(onDemand, options, context);
    const requestId = runtimeRequestId(onDemand, options, context);
    activeMigration = [];
    let upstreamContext = context;
    if (prepared.ok) {
      if (onDemand.invalid) {
        logOnDemandProbe("on_demand_skip", {
          host: "pi",
          request_id: requestId,
          phase: "skip",
          reason: onDemand.contractReason ?? "contract_invalid",
          changed: false,
          escalation: false,
        });
      } else {
        const proofCheck = validateSemanticProofs(onDemand.semanticProofs, {
          host: "pi",
          requestId: proofRequestId,
          sources: onDemand.sources,
          allowSimulationEvidence: onDemand.allowSimulationEvidence,
        });
        let acceptedProofs = proofCheck.proofs.filter(proofAllowedForSession);
        if (acceptedProofs.length > 0 && onDemand.fixedContractRequestId) {
          if (!claimFixedContractProofRequest(usedFixedContractRequests, proofRequestId, { fixedContract: true })) {
            acceptedProofs = [];
            logOnDemandProbe("on_demand_skip", {
              host: "pi",
              request_id: requestId,
              phase: "skip",
              reason: "proof_request_reused",
              changed: false,
              escalation: false,
            });
          }
        }
        const structured = context && typeof context === "object" &&
          (Array.isArray(context.contextFiles) ||
            (context.systemPromptOptions && typeof context.systemPromptOptions === "object") ||
            typeof context.forceSystemPrompt === "string");
        const prepareOptions = {
          context,
          sources: onDemand.sources,
          migrationConfig: onDemand.migrationConfig,
          semanticProofs: acceptedProofs,
          degraded: onDemand.degraded,
          requestId,
          proofRequestId,
          log: logOnDemandProbe,
          allowSimulationEvidence: onDemand.allowSimulationEvidence,
        };
        const transformed = structured
          ? preparePiContextForUpstream(prepareOptions)
          : preparePiTranscriptContextForUpstream(prepareOptions);
        if (transformed?.context) upstreamContext = transformed.context;
        activeMigration = migrationRecordsFromResult(transformed, acceptedProofs);
        if (activeMigration.length > 0 && transformed?.changed) {
          clearRecoveredDegraded(activeMigration);
        }
      }
    } else {
      // Snapshot failure must not migrate or remove anything: fail open with
      // the untouched original context.
      logOnDemandProbe("on_demand_skip", {
        host: "pi",
        request_id: requestId,
        phase: "skip",
        reason: "snapshot_unavailable",
        changed: false,
        escalation: false,
      });
    }
    return originalStreamFunction.call(agent, model, upstreamContext, streamOptions);
  };
  const filteredStreamFunction = createPiStreamFilter({
    upstreamFactory,
    coordinator: observedCoordinator,
    maxRetries: 1,
  });
  agent.streamFunction = function wrappedPiStreamFunction(...args) {
    activeMigration = [];
    return filteredStreamFunction.apply(this, args);
  };
  wrappedAgents.add(agent);
  const selectedModel = agent.state?.model ?? null;
  logProbe("pi_cli_hook_installed", {
    selected_provider: selectedModel?.provider ?? null,
    selected_model: selectedModel?.id ?? null,
    model_runtime_preserved: Boolean(modelRuntime),
    options_model_provider: options?.model?.provider ?? null,
    coordinator_host: coordinator.host ?? "pi",
  });
}
