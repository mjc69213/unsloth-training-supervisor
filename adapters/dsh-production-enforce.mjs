// DeepSeek Harness production adapter: reuses the shared production hook,
// semantic coordinator, three-source runtime, host gate, and safe receipts.
import { createHash } from "node:crypto";
import {
  createProductionEnforceHook,
  isProjectAllowed,
  verifyHostRule,
} from "./production-enforce-core.mjs";
import { createHostRuntimeGate } from "./host-runtime-state.mjs";
import {
  validateDshHostCapabilities,
} from "./host-runtime-contract.mjs";
import {
  createDshStreamFilter,
  DSH_STREAM_CONTRACT_VERSION,
  dshDecisionBlocker,
  dshToolArgsFingerprint,
  isDshAgentTeamsMemberTool,
  isDshReadOnlyTool,
  normalizeDshToolArgs,
  requestTextOf,
} from "./dsh-stream-filter.mjs";
import { stableInteractionTurnId } from "./pi-stream-filter.mjs";

export const DSH_ENFORCE_PROJECTS_ENV = "SUPERVISOR_DSH_ENFORCE_PROJECTS";
export const DSH_ENFORCE_LOG_ENV = "SUPERVISOR_DSH_ENFORCE_LOG_PATH";
export const DSH_ENFORCE_STATE_ENV = "SUPERVISOR_DSH_ENFORCE_STATE_PATH";
export const DSH_HOST_VERSION_ENV = "SUPERVISOR_DSH_HOST_VERSION";
export const DSH_HOST_CONTRACT_VERSION = DSH_STREAM_CONTRACT_VERSION;

function safeHash(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex");
}

const SEMANTIC_DENIAL_TTL_MS = 10 * 60 * 1000;
const SEMANTIC_DENIAL_LIMIT = 256;

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function sessionIdOfRequest(request) {
  return nonEmptyString(request?.sessionId, request?.sessionID);
}

function sessionIdOfExec(exec) {
  return nonEmptyString(
    exec?.agent?.session?.id,
    exec?.agent?.id,
    exec?.sessionId,
    exec?.sessionID,
  );
}

function semanticRuleIds(decision) {
  if (!Array.isArray(decision?.ruleIds)) return [];
  return decision.ruleIds
    .filter((id) => typeof id === "string" && id.trim())
    .map((id) => id.trim())
    .slice(0, 8);
}

// P1: a denial receipt must tell the model HOW to comply, not just which rule
// fired. A bare rule id leaves the model guessing, so it retries blindly and
// loops. `reminder` is the coordinator's trusted deterministic rule text (never
// model-authored), so it is safe to surface to the model. It goes into the
// receipt only, never into the logs.
function boundedReminder(reminder) {
  if (typeof reminder !== "string") return null;
  const flat = reminder.replace(/\s+/gu, " ").trim();
  return flat ? flat.slice(0, 400) : null;
}

function semanticDenialReason(ruleIds, reminder = null, label = "semantic_violation_detected") {
  const cited = ruleIds.slice(0, 4).join(", ");
  const base = `Blocked by supervisor rule enforcement: ${label} (rule: ${cited}). This tool call was not executed; revise it to comply with the cited rule before retrying.`;
  const guidance = boundedReminder(reminder);
  return guidance ? `${base} Required correction: ${guidance}` : base;
}

function semanticCorrectionSourceOf(decision) {
  const source = typeof decision?.correction_source === "string"
    ? decision.correction_source.trim() : "";
  if (source) return source;
  const reason = typeof decision?.reason === "string" ? decision.reason.trim() : "";
  if (reason.startsWith("deterministic_ttsr")) return "deterministic_ttsr_violation";
  if (reason.startsWith("deterministic_") ||
      decision?.deterministic_fallback === true ||
      decision?.deterministic_precheck === true) {
    return "deterministic_contract_violation";
  }
  return "semantic_tool_violation";
}

function semanticCorrectionDecision(decision) {
  return decision?.action === "retry" &&
    semanticRuleIds(decision).length > 0;
}

export function isDshEnforceProjectAllowed(cwd, env = process.env) {
  return isProjectAllowed(cwd, env, DSH_ENFORCE_PROJECTS_ENV);
}

function defaultDshVerifyRule({ resolvedTtsrRules, cwd, now, host }) {
  return verifyHostRule({
    host,
    resolvedTtsrRules,
    cwd,
    snapshotNow: now,
  });
}

function dshHasNativeWrite(tools, scope = null) {
  if (!tools || typeof tools !== "object") return false;
  const scopes = scope === null || scope === undefined ? [undefined] : [scope, undefined];
  for (const candidateScope of scopes) {
    if (typeof tools.get === "function") {
      try {
        if (tools.get("write", candidateScope)) return true;
      } catch { /* try the next lookup */ }
    }
    if (typeof tools.getAll === "function") {
      try {
        const all = tools.getAll(candidateScope);
        if (Array.isArray(all) && all.some((tool) => tool?.name === "write")) return true;
      } catch { /* try the next lookup */ }
    }
  }
  if (typeof tools.registered === "function") {
    try {
      if (tools.registered("write")) return true;
    } catch { /* optional legacy helper */ }
  }
  if (typeof tools.names === "function") {
    try {
      const names = tools.names();
      const known = names && typeof names === "object" ? names.known : names;
      if (known instanceof Set && known.has("write")) return true;
      if (Array.isArray(known) && known.includes("write")) return true;
    } catch { /* optional helper */ }
  }
  return false;
}

function dshAgentForInput(ctx, input) {
  const context = input?.context ?? input?.request ?? input ?? {};
  const sessionId = context?.sessionId ?? context?.sessionID ??
    input?.sessionId ?? input?.sessionID ?? null;
  if (!sessionId) return null;
  try {
    const agents = ctx?.agents ?? (typeof ctx?.get === "function" ? ctx.get("agents") : null);
    return agents?.get?.(sessionId) ?? null;
  } catch {
    return null;
  }
}

function defaultDshVerifyNativeWrite(ctx) {
  return (input = {}) => {
    try {
      const tools = ctx?.tools ?? (typeof ctx?.get === "function" ? ctx.get("tools") : null);
      if (!tools || typeof tools !== "object") {
        return { ok: false, reason: "dsh_tool_registry_unavailable" };
      }
      const agent = dshAgentForInput(ctx, input?.input ?? input);
      if (!dshHasNativeWrite(tools, agent)) return { ok: false, reason: "dsh_native_write_missing" };
      return {
        ok: true,
        host: "dsh",
        toolName: "write",
        source: "dsh_tools",
      };
    } catch {
      return { ok: false, reason: "dsh_native_write_verify_failed" };
    }
  };
}

export function createDshProductionEnforceHook({
  ctx = null,
  cwd = process.cwd(),
  env = process.env,
  projectEnv = DSH_ENFORCE_PROJECTS_ENV,
  logEnv = DSH_ENFORCE_LOG_ENV,
  statePath = undefined,
  logPath = undefined,
  defaultLogPath = undefined,
  now = Date.now,
  log = null,
  hostVersion = null,
  verifyRule = defaultDshVerifyRule,
  verifyNativeWrite = null,
  makeStreamFilter = createDshStreamFilter,
  ttsrRulesLoader = null,
  memoryCatalogProvider = undefined,
  gatewayFactory = undefined,
  budgetMs = undefined,
  contractVersion = DSH_HOST_CONTRACT_VERSION,
  onStreamViolation = null,
  onStreamSuccess = null,
} = {}) {
  const enabled = isProjectAllowed(cwd, env, projectEnv);
  const validation = enabled
    ? validateDshHostCapabilities({ ctx, env, version: hostVersion })
    : {
      ok: true,
      host: "dsh",
      packageName: "dsh",
      packageRoot: "dsh-host-context",
      version: "unavailable",
      layout: null,
      reason: null,
    };
  const gate = enabled
    ? createHostRuntimeGate({
      host: "dsh",
      env,
      packageRoot: "dsh-host-context",
      validation,
      statePath,
      now,
      log,
      logPath,
      defaultLogPath,
      cwd,
    })
    : null;

  const resolvedVerifyNativeWrite = typeof verifyNativeWrite === "function"
    ? verifyNativeWrite
    : defaultDshVerifyNativeWrite(ctx);
  const coordinators = new Map();
  const pendingSemanticDenials = new Map();
  const semanticCorrectionCalls = new Map();
  const lastStreamTurnBySession = new Map();
  let closed = false;

  const reviewIdFor = (context) => {
    if (!context || typeof context !== "object") return null;
    return stableInteractionTurnId({ ...context, cwd }, "dsh", { deterministicOnly: true });
  };

  function pruneSemanticState() {
    const cutoff = now() - SEMANTIC_DENIAL_TTL_MS;
    for (const [key, pending] of pendingSemanticDenials) {
      if (pending.createdAt < cutoff) pendingSemanticDenials.delete(key);
    }
    while (pendingSemanticDenials.size > SEMANTIC_DENIAL_LIMIT) {
      pendingSemanticDenials.delete(pendingSemanticDenials.keys().next().value);
    }
    for (const [key, createdAt] of semanticCorrectionCalls) {
      if (createdAt < cutoff) semanticCorrectionCalls.delete(key);
    }
    while (semanticCorrectionCalls.size > SEMANTIC_DENIAL_LIMIT) {
      semanticCorrectionCalls.delete(semanticCorrectionCalls.keys().next().value);
    }
    while (lastStreamTurnBySession.size > SEMANTIC_DENIAL_LIMIT) {
      const oldest = lastStreamTurnBySession.keys().next().value;
      lastStreamTurnBySession.delete(oldest);
      for (const key of pendingSemanticDenials.keys()) {
        if (key.startsWith(`${oldest}|`)) pendingSemanticDenials.delete(key);
      }
      for (const key of semanticCorrectionCalls.keys()) {
        if (key.startsWith(`${oldest}|`)) semanticCorrectionCalls.delete(key);
      }
    }
  }

  function clearSessionTurn(sessionId) {
    if (!sessionId) return;
    for (const [key, pending] of pendingSemanticDenials) {
      if (pending.sessionId === sessionId) pendingSemanticDenials.delete(key);
    }
    for (const key of semanticCorrectionCalls.keys()) {
      if (key.startsWith(`${sessionId}|`)) semanticCorrectionCalls.delete(key);
    }
  }

  function clearSession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId.trim()) return;
    const normalized = sessionId.trim();
    lastStreamTurnBySession.delete(normalized);
    clearSessionTurn(normalized);
  }

  function noteStreamTurn(sessionId, reviewTurnId) {
    if (!sessionId || !reviewTurnId) return;
    pruneSemanticState();
    const previous = lastStreamTurnBySession.get(sessionId);
    if (previous && previous !== reviewTurnId) clearSessionTurn(sessionId);
    lastStreamTurnBySession.delete(sessionId);
    lastStreamTurnBySession.set(sessionId, reviewTurnId);
  }

  function registerSemanticToolViolation(record) {
    if (closed || !record || typeof record !== "object") return false;
    pruneSemanticState();
    const sessionId = nonEmptyString(record.sessionId);
    const reviewTurnId = nonEmptyString(record.reviewTurnId);
    const callId = nonEmptyString(record.callId);
    const toolName = nonEmptyString(record.toolName);
    const argsHash = nonEmptyString(record.argsHash);
    const ruleIds = Array.isArray(record.ruleIds)
      ? record.ruleIds
        .filter((id) => typeof id === "string" && id.trim())
        .map((id) => id.trim())
        .slice(0, 8)
      : [];
    if (!sessionId || !reviewTurnId || !callId || !toolName || !argsHash || ruleIds.length === 0) {
      return false;
    }
    const correctionSource = nonEmptyString(record.correctionSource) ?? "semantic_tool_violation";
    const denialReason = nonEmptyString(record.denialReason) ??
      (correctionSource === "deterministic_ttsr_violation"
        ? "deterministic_ttsr_condition_violation"
        : (correctionSource.startsWith("deterministic_")
          ? "deterministic_contract_violation" : "semantic_violation_detected"));
    const pendingKey = `${sessionId}|${reviewTurnId}|${callId}`;
    if (semanticCorrectionCalls.has(pendingKey)) return false;
    semanticCorrectionCalls.set(pendingKey, now());
    pendingSemanticDenials.set(pendingKey, {
      sessionId,
      reviewTurnId,
      callId,
      toolName,
      argsHash,
      ruleIds,
      correctionSource,
      denialReason,
      confirmedCandidateId: typeof record.confirmedCandidateId === "string" &&
        record.confirmedCandidateId.trim()
        ? record.confirmedCandidateId.trim() : null,
      reminder: boundedReminder(record.reminder),
      createdAt: now(),
    });
    return true;
  }

  const streamHook = createProductionEnforceHook({
    host: "dsh",
    projectEnv,
    logEnv,
    defaultLogPath,
    contractVersion,
    sessionId: "dsh-production-enforce",
    verifyRule,
    makeStreamFilter,
    streamFilterOptions: {
      onSemanticToolViolation: registerSemanticToolViolation,
      onStreamViolation,
      onStreamSuccess,
    },
    cwd,
    env,
    now,
    log,
    logPath,
    gatewayFactory,
    budgetMs,
    ttsrRulesLoader,
    memoryCatalogProvider,
    gate,
    onCoordinator: ({ coordinator, snapshot, mode, context }) => {
      if (closed) return;
      const entry = {
        coordinator,
        snapshot,
        mode,
        sessionId: nonEmptyString(context?.sessionId, context?.sessionID),
      };
      const reviewTurnId = reviewIdFor(context);
      if (reviewTurnId) coordinators.set(reviewTurnId, entry);
      while (coordinators.size > 256) {
        coordinators.delete(coordinators.keys().next().value);
      }
    },
  });

  function coordinatorEntry(request, reviewTurnId = undefined) {
    const resolvedId = reviewTurnId ?? reviewIdFor(request);
    if (!resolvedId) return undefined;
    const entry = coordinators.get(resolvedId);
    if (!entry) return undefined;
    const requestSessionId = sessionIdOfRequest(request);
    if (requestSessionId && entry.sessionId && entry.sessionId !== requestSessionId) {
      return undefined;
    }
    return entry;
  }

  function wrapDshStream({
    request,
    next,
    signal = undefined,
    resolvedTtsrRules = undefined,
    resolvedTtsrRulesStatus = undefined,
  } = {}) {
    if (typeof next !== "function") {
      throw new Error("DSH stream hook requires next");
    }
    if (!enabled || closed) return next();
    const context = request && typeof request === "object"
      ? { ...request, cwd }
      : { cwd };
    noteStreamTurn(sessionIdOfRequest(request), reviewIdFor(context));
    return streamHook.wrap({
      model: request?.model ?? null,
      context,
      options: {
        signal: signal ?? request?.signal,
        cwd,
      },
      upstreamFactory: () => next(),
      resolvedTtsrRules,
      resolvedTtsrRulesStatus,
      verifyNativeWrite: resolvedVerifyNativeWrite,
    });
  }

  async function preflightTool({
    request = null,
    exec = null,
    toolCall: explicitToolCall = null,
    signal = null,
  } = {}) {
    if (!enabled || closed) return { decision: { kind: "allow" }, action: "allow" };
    const source = explicitToolCall ?? exec ?? {};
    const name = String(source.name ?? source.toolName ?? "").trim();
    if (isDshAgentTeamsMemberTool(name)) {
      return {
        action: "allow",
        reason: "agent_teams_member_management",
        decision: { kind: "allow" },
      };
    }
    const reviewTurnId = reviewIdFor(request);
    if (!request || !reviewTurnId) {
      return {
        action: "stop",
        reason: "coordinator_unavailable",
        decision: {
          kind: "deny",
          reason: "Blocked by supervisor rule enforcement: coordinator_unavailable",
        },
      };
    }
    const rawArgs = source.arguments ?? source.args ?? source.input ?? {};
    const args = normalizeDshToolArgs(name, rawArgs);
    const callId = typeof source.id === "string" && source.id.trim()
      ? source.id.trim()
      : (typeof source.callId === "string" ? source.callId.trim() : "");
    const argsHash = dshToolArgsFingerprint(name, rawArgs);
    const requestSessionId = sessionIdOfRequest(request);
    const execSessionId = sessionIdOfExec(exec);
    const sessionId = requestSessionId ?? execSessionId;
    const logDenial = (reason, payload = {}) => {
      if (typeof streamHook.logEvent !== "function") return;
      try {
        streamHook.logEvent("semantic_stream", {
          action: "stop",
          status: "blocked",
          reason,
          phase: "toolcall_end",
          scope: "tool",
          stage: "preflight",
          ...payload,
        }, {
          review_turn_id: reviewTurnId,
          interaction_key: `turn:${reviewTurnId}`,
          ...(callId ? { tool_call_id_hash: safeHash(callId) } : {}),
          ...(sessionId ? { session_id: safeHash(sessionId) } : {}),
          tool_name: name,
        });
      } catch {
        // Logging must not affect pre-execute enforcement.
      }
    };
    const pendingKey = sessionId && callId
      ? `${sessionId}|${reviewTurnId}|${callId}` : null;
    const pending = pendingKey ? pendingSemanticDenials.get(pendingKey) : undefined;
    if (pending) {
      if (requestSessionId && execSessionId && requestSessionId !== execSessionId) {
        logDenial("semantic_violation_identity_mismatch", {
          correction_source: "semantic_tool_violation",
          rule_ids: [...pending.ruleIds],
        });
        return {
          action: "stop",
          reason: "semantic_violation_identity_mismatch",
          decision: {
            kind: "deny",
            reason: "Blocked by supervisor rule enforcement: semantic_violation_identity_mismatch",
          },
        };
      }
      if (pending.toolName !== name || pending.argsHash !== argsHash) {
        pendingSemanticDenials.delete(pendingKey);
        logDenial("semantic_violation_identity_mismatch", {
          correction_source: "semantic_tool_violation",
          rule_ids: [...pending.ruleIds],
        });
        return {
          action: "stop",
          reason: "semantic_violation_identity_mismatch",
          decision: {
            kind: "deny",
            reason: "Blocked by supervisor rule enforcement: semantic_violation_identity_mismatch",
          },
        };
      }
      pendingSemanticDenials.delete(pendingKey);
      const ruleIds = [...pending.ruleIds];
      const correctionSource = pending.correctionSource ?? "semantic_tool_violation";
      const denialReason = pending.denialReason ?? "semantic_violation_detected";
      logDenial(denialReason, {
        correction_source: correctionSource,
        deferred_from_stream: true,
        rule_ids: ruleIds,
        ...(pending.confirmedCandidateId
          ? { confirmed_candidate_id: pending.confirmedCandidateId } : {}),
        model_calls: 0,
        latency_ms: 0,
      });
      return {
        action: "stop",
        reason: denialReason,
        coordinatorDecision: {
          action: "stop",
          reason: denialReason,
          ruleIds,
          correction_source: correctionSource,
          ...(pending.confirmedCandidateId
            ? { confirmed_candidate_id: pending.confirmedCandidateId } : {}),
        },
        decision: {
          kind: "deny",
          reason: semanticDenialReason(ruleIds, pending.reminder, denialReason),
        },
      };
    }
    const entry = coordinatorEntry(request, reviewTurnId);
    if (!entry || typeof entry.coordinator?.preflightToolCall !== "function") {
      return {
        action: "stop",
        reason: "coordinator_unavailable",
        decision: {
          kind: "deny",
          reason: "Blocked by supervisor rule enforcement: coordinator_unavailable",
        },
      };
    }
    // P0: read-only inspection tools skip semantic adjudication only. This sits
    // AFTER both coordinator fail-closed gates on purpose: a missing coordinator
    // must still deny every tool, read-only included. The exemption removes
    // false positives, it never weakens the structural fail-closed invariant.
    if (isDshReadOnlyTool(name)) {
      return {
        action: "allow",
        reason: "read_only_tool",
        decision: { kind: "allow" },
      };
    }
    const toolCall = {
      type: "toolCall",
      id: callId,
      name,
      arguments: args,
    };
    const context = request && typeof request === "object"
      ? { ...request, cwd }
      : { cwd };
    let decision;
    try {
      decision = await entry.coordinator.preflightToolCall({
        host: "dsh",
        contract_version: contractVersion,
        reviewTurnId,
        attempt: 1,
        isRetry: false,
        requestHash: safeHash(JSON.stringify(request?.messages ?? [])),
        phase: "toolcall_end",
        scope: "tool",
        isFinal: false,
        request: requestTextOf(request),
        context,
        signal,
        toolName: name,
        toolArgs: args,
        toolCall,
      });
    } catch (error) {
      const reason = typeof error?.code === "string" && error.code
        ? error.code : "coordinator_error";
      return {
        action: "stop",
        reason,
        decision: {
          kind: "deny",
          reason: `Blocked by supervisor rule enforcement: ${reason}`,
        },
      };
    }
    if (semanticCorrectionDecision(decision)) {
      const ruleIds = semanticRuleIds(decision);
      const correctionSource = semanticCorrectionSourceOf(decision);
      const denialReason = typeof decision.reason === "string" && decision.reason.trim()
        ? decision.reason.trim() : "semantic_violation_detected";
      const confirmedCandidateId = typeof decision.confirmed_candidate_id === "string" &&
        decision.confirmed_candidate_id.trim()
        ? decision.confirmed_candidate_id.trim() : null;
      logDenial(denialReason, {
        correction_source: correctionSource,
        rule_ids: ruleIds,
        ...(confirmedCandidateId
          ? { confirmed_candidate_id: confirmedCandidateId } : {}),
      });
      return {
        action: "stop",
        reason: denialReason,
        coordinatorDecision: decision,
        decision: {
          kind: "deny",
          reason: semanticDenialReason(ruleIds, decision.reminder, denialReason),
        },
      };
    }
    const blocker = dshDecisionBlocker(decision);
    if (!blocker) {
      return { action: "allow", decision: { kind: "allow" }, coordinatorDecision: decision };
    }
    return {
      action: "stop",
      reason: blocker,
      coordinatorDecision: decision,
      decision: {
        kind: "deny",
        reason: `Blocked by supervisor rule enforcement: ${blocker}`,
      },
    };
  }

  function close() {
    if (closed) return { closed: true };
    closed = true;
    coordinators.clear();
    pendingSemanticDenials.clear();
    semanticCorrectionCalls.clear();
    lastStreamTurnBySession.clear();
    return streamHook.close();
  }

  const meta = {
    ...streamHook.meta,
    host: "dsh",
    host_contract_version: contractVersion,
    dsh_enabled: enabled,
    dsh_capability_ok: validation.ok === true,
  };
  return {
    wrapDshStream,
    preflightTool,
    clearSession,
    close,
    gate,
    validation,
    meta,
    get hook() { return streamHook; },
  };
}

export default createDshProductionEnforceHook;
