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
  normalizeDshToolArgs,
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
  let lastCoordinator = null;
  let closed = false;

  const reviewIdFor = (context) => {
    if (!context || typeof context !== "object") return null;
    return stableInteractionTurnId({ ...context, cwd }, "dsh", { deterministicOnly: true });
  };

  const streamHook = createProductionEnforceHook({
    host: "dsh",
    projectEnv,
    logEnv,
    defaultLogPath,
    contractVersion,
    sessionId: "dsh-production-enforce",
    verifyRule,
    makeStreamFilter,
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
      const entry = { coordinator, snapshot, mode };
      const reviewTurnId = reviewIdFor(context);
      if (reviewTurnId) coordinators.set(reviewTurnId, entry);
      lastCoordinator = entry;
      while (coordinators.size > 256) {
        coordinators.delete(coordinators.keys().next().value);
      }
    },
  });

  function coordinatorEntry(request, reviewTurnId = undefined) {
    const resolvedId = reviewTurnId ?? reviewIdFor(request);
    if (resolvedId && coordinators.has(resolvedId)) return coordinators.get(resolvedId);
    return lastCoordinator;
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
    const reviewTurnId = reviewIdFor(request);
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
    const source = explicitToolCall ?? exec ?? {};
    const name = String(source.name ?? source.toolName ?? "").trim();
    const rawArgs = source.arguments ?? source.args ?? source.input ?? {};
    const args = normalizeDshToolArgs(name, rawArgs);
    const toolCall = {
      type: "toolCall",
      id: typeof source.id === "string"
        ? source.id
        : (typeof source.callId === "string" ? source.callId : ""),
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
        request: "",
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
    lastCoordinator = null;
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
    close,
    gate,
    validation,
    meta,
    get hook() { return streamHook; },
  };
}

export default createDshProductionEnforceHook;
