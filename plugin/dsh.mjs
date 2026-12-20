// Official DeepSeek Harness Host ESM plugin entry for supervisor enforcement.
import {
  createDshProductionEnforceHook,
  DSH_ENFORCE_PROJECTS_ENV,
} from "../adapters/dsh-production-enforce.mjs";
import { loadDshHostTtsrRules } from "../src/ttsr-rules-source.mjs";
import { isAbsolute, resolve } from "node:path";

export const name = "supervisor-dsh";
export const inject = ["agents", "llm", "tools"];

function serviceOf(ctx, key) {
  try {
    if (ctx && ctx[key] !== undefined) return ctx[key];
    if (typeof ctx?.get === "function") return ctx.get(key);
  } catch {
    return null;
  }
  return null;
}

function firstCwd(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function resolveAgentCwd(ctx, sessionId) {
  if (!sessionId) return null;
  const agents = serviceOf(ctx, "agents");
  let agent = null;
  try {
    agent = agents?.get?.(sessionId) ?? null;
  } catch {
    agent = null;
  }
  return firstCwd(
    agent?.session?.header?.cwd,
    agent?.header?.cwd,
    agent?.session?.cwd,
    agent?.cwd,
  );
}

function resolveExecCwd(exec) {
  return firstCwd(
    exec?.agent?.session?.header?.cwd,
    exec?.agent?.header?.cwd,
    exec?.agent?.session?.cwd,
    exec?.agent?.cwd,
  );
}

function sessionIdOf(value) {
  return firstCwd(
    value?.sessionId,
    value?.sessionID,
    value?.agent?.session?.id,
    value?.agent?.id,
    value?.agent?.sessionId,
    value?.session?.id,
  );
}

function blockedStream(code, message) {
  return (async function* blocked() {
    yield {
      type: "finish",
      reason: {
        kind: "error",
        failure: { code, message, retryable: false },
      },
    };
  })();
}

function cacheKey(cwd) {
  return String(cwd).replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
}

export function createDshPlugin(ctx, options = {}) {
  const env = options.env ?? process.env;
  const hooks = new Map();
  const disposers = [];
  const lastRequestBySession = new Map();
  let disposed = false;

  function getHook(cwd) {
    const key = cacheKey(cwd);
    let hook = hooks.get(key);
    if (!hook) {
      hook = createDshProductionEnforceHook({
        ...options,
        ttsrRulesLoader: options.ttsrRulesLoader ?? loadDshHostTtsrRules,
        ctx,
        cwd,
        env,
      });
      hooks.set(key, hook);
    }
    return hook;
  }

  function configuredButNoWorkspace() {
    return typeof env?.[DSH_ENFORCE_PROJECTS_ENV] === "string" &&
      env[DSH_ENFORCE_PROJECTS_ENV].trim().length > 0;
  }

  // Auxiliary model calls such as the plugin-market AI search (sessionId
  // "dshmarket") have no session workspace of their own. If exactly one
  // absolute project is enforced, its rules are the only unambiguous ones to
  // apply. Wildcards, lists and invalid paths stay unresolved (fail-closed).
  function singleConfiguredWorkspace() {
    const raw = env?.[DSH_ENFORCE_PROJECTS_ENV];
    if (typeof raw !== "string") return null;
    const entries = raw.split(/[\r\n;]/u)
      .map((piece) => piece.trim().replace(/^"|"$/gu, "").replace(/^'|'$/gu, ""))
      .filter(Boolean);
    if (entries.length !== 1 || !isAbsolute(entries[0])) return null;
    return resolve(entries[0]);
  }

  function rememberRequest(sessionId, request) {
    if (!sessionId || !request) return;
    lastRequestBySession.set(sessionId, request);
    while (lastRequestBySession.size > 256) {
      lastRequestBySession.delete(lastRequestBySession.keys().next().value);
    }
  }

  function register(event, handler) {
    if (typeof ctx?.on !== "function") return;
    const off = ctx.on(event, handler);
    if (typeof off === "function") disposers.push(off);
  }

  register("llm/stream", (request, next) => {
    if (disposed) return next();
    const sessionId = sessionIdOf(request);
    let cwd = firstCwd(request?.cwd, resolveAgentCwd(ctx, sessionId));
    if (!cwd) {
      const schedulesTools = Array.isArray(request?.tools) && request.tools.length > 0;
      if (!schedulesTools) cwd = singleConfiguredWorkspace();
      if (!cwd) {
        if (configuredButNoWorkspace()) {
          return blockedStream(
            "SUPERVISOR_WORKSPACE_UNAVAILABLE",
            "Blocked by supervisor rule enforcement: workspace_unavailable",
          );
        }
        return next();
      }
    }
    // Auxiliary streams (for example dialog titles) run on the same session but
    // do not schedule model tools. Keep the main request snapshot for pre-execute.
    if (Array.isArray(request?.tools) && request.tools.length > 0) {
      rememberRequest(sessionId, request);
    }
    const hook = getHook(cwd);
    return hook.wrapDshStream({
      request,
      next,
      signal: request?.signal,
      resolvedTtsrRules: options.resolvedTtsrRules,
      resolvedTtsrRulesStatus: options.resolvedTtsrRulesStatus,
    });
  });

  register("tools/pre-execute", async (exec, next, ...rest) => {
    if (disposed) return next();
    const sessionId = sessionIdOf(exec);
    const cwd = firstCwd(resolveExecCwd(exec), resolveAgentCwd(ctx, sessionId), options.cwd);
    if (!cwd) {
      if (configuredButNoWorkspace()) {
        return {
          kind: "deny",
          reason: "Blocked by supervisor rule enforcement: workspace_unavailable",
        };
      }
      return next();
    }
    const hook = getHook(cwd);
    const request = sessionId ? lastRequestBySession.get(sessionId) ?? null : null;
    const result = await hook.preflightTool({
      request,
      exec,
      signal: exec?.signal,
    });
    if (result.decision?.kind !== "allow") return result.decision;
    return typeof next === "function" ? next(...rest) : { kind: "allow" };
  });

  register("tools/post-execute", async (_exec, _result, next) => {
    if (disposed) return next();
    // Tool results are host-owned. Pass through without inspecting or logging
    // raw content; any enforcement decision happened in pre-execute.
    return next();
  });

  function cleanupSession(payload, ...rest) {
    if (disposed) return;
    const candidates = [payload, ...rest];
    for (const candidate of candidates) {
      const sessionId = firstCwd(
        candidate?.sessionId,
        candidate?.sessionID,
        candidate?.agent?.id,
        candidate?.agent?.session?.id,
        candidate?.session?.id,
        candidate?.agentId,
      );
      if (!sessionId) continue;
      lastRequestBySession.delete(sessionId);
      for (const hook of hooks.values()) {
        try { hook.clearSession?.(sessionId); } catch { /* ignore */ }
      }
    }
  }

  register("agent/turn-stopping", cleanupSession);
  register("agent/error", cleanupSession);
  register("agent/disposed", cleanupSession);

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const off of disposers.splice(0)) {
      try { off(); } catch { /* ignore */ }
    }
    for (const hook of hooks.values()) {
      try { hook.close(); } catch { /* ignore */ }
    }
    hooks.clear();
    lastRequestBySession.clear();
  }

  if (typeof ctx?.effect === "function") {
    ctx.effect(() => dispose, "supervisor-dsh: stream and tool hooks");
  }
  return { dispose, hooks };
}

export function apply(ctx) {
  return createDshPlugin(ctx);
}

export default { name, inject, apply };
