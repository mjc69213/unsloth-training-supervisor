// Official DeepSeek Harness Host ESM plugin entry for supervisor enforcement.
import {
  createDshProductionEnforceHook,
  DSH_ENFORCE_PROJECTS_ENV,
  DSH_ENFORCE_LOG_ENV,
} from "../adapters/dsh-production-enforce.mjs";
import { loadDshHostTtsrRules } from "../src/ttsr-rules-source.mjs";
import { isAbsolute, resolve } from "node:path";
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

export const name = "supervisor-dsh";
export const inject = ["agents", "llm", "tools"];
// P2: at most one injected correction retry per session. Beyond this the
// failure stays terminal (fail-closed), so a model that keeps violating cannot
// loop forever.
const MAX_STREAM_CORRECTIONS = 1;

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
  const streamCorrections = new Map();
  let disposed = false;

  // P3: the workspace-unavailable fail-closed branches used to block silently
  // with no receipt, making them impossible to diagnose. Emit a minimal record
  // to the enforce log so a silent turn death is attributable.
  function logSilentBlock(sessionId, reason, surface) {
    const logPath = env?.[DSH_ENFORCE_LOG_ENV];
    if (typeof logPath !== "string" || !logPath.trim()) return;
    try {
      const record = {
        ts: new Date().toISOString(),
        host: "dsh",
        event: "semantic_stream",
        action: "stop",
        status: "blocked",
        reason,
        scope: surface,
        stage: "workspace_resolution",
        ...(sessionId
          ? { session_id: createHash("sha256").update(String(sessionId)).digest("hex") }
          : {}),
      };
      appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
    } catch { /* observability must never affect enforcement */ }
  }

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
        onStreamViolation: (record) => {
          const sid = record?.sessionId;
          if (!sid) return;
          const prev = streamCorrections.get(sid);
          streamCorrections.set(sid, {
            reason: record.reason ?? "blocked",
            ruleIds: Array.isArray(record.ruleIds) ? record.ruleIds : [],
            reminder: record.reminder ?? null,
            count: prev?.count ?? 0,
            pendingInject: false,
            ts: Date.now(),
          });
        },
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
          logSilentBlock(sessionId, "workspace_unavailable", "text");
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
        logSilentBlock(sessionId, "workspace_unavailable", "tool");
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

  // P2: own recovery for a supervisor stream block instead of letting the
  // custom failure code terminate the turn. Only SUPERVISOR_4B_BLOCKED is
  // recoverable; upstream/transport failures keep their native handling.
  register("agent/request-error", async (payload, next) => {
    if (disposed) return next();
    if (payload?.failure?.code !== "SUPERVISOR_4B_BLOCKED") return next();
    const sessionId = sessionIdOf(payload) ?? payload?.agent?.id ?? null;
    const entry = sessionId ? streamCorrections.get(sessionId) : null;
    if (!entry || entry.count >= MAX_STREAM_CORRECTIONS) {
      if (sessionId) streamCorrections.delete(sessionId);
      return next();
    }
    entry.count += 1;
    entry.pendingInject = true;
    return { kind: "retry" };
  });

  // P2: inject the trusted correction reminder into the retried step so the
  // model actually changes behaviour rather than replaying the same violation.
  register("agent/pre-step", async (payload, next) => {
    if (disposed) return next();
    const sessionId = payload?.agent?.id ?? null;
    const entry = sessionId ? streamCorrections.get(sessionId) : null;
    if (!entry || !entry.pendingInject) return next();
    entry.pendingInject = false;
    const cited = (entry.ruleIds ?? []).slice(0, 4).join(", ");
    const guidance = typeof entry.reminder === "string" && entry.reminder.trim()
      ? entry.reminder.replace(/\s+/gu, " ").trim().slice(0, 400)
      : `Revise the response to comply with the cited supervisor rules${cited ? ` (${cited})` : ""}.`;
    const text = `Supervisor correction: the previous response was blocked (${entry.reason}). ${guidance}`;
    const messages = Array.isArray(payload?.messages) ? payload.messages : [];
    const template = messages.find((m) => m && m.role === "user");
    const correction = template
      ? { ...template, content: [{ type: "text", text }] }
      : { role: "user", content: [{ type: "text", text }] };
    return { kind: "enter", messages: [...messages, correction] };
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
      streamCorrections.delete(sessionId);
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
    streamCorrections.clear();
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
