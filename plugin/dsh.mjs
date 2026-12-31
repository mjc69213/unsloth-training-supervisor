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
export const inject = ["agents", "llm", "tools", "systemPrompt"];
const MAX_STREAM_CORRECTIONS = 3;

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

function cacheKey(cwd) {
  return String(cwd).replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
}

export function createDshPlugin(ctx, options = {}) {
  const env = options.env ?? process.env;
  const hooks = new Map();
  const disposers = [];
  const streamCorrections = new Map();
  let disposed = false;

  // Record missing workspace as an audit degradation without terminating work.
  function logSilentBlock(sessionId, reason, surface) {
    const logPath = env?.[DSH_ENFORCE_LOG_ENV];
    if (typeof logPath !== "string" || !logPath.trim()) return;
    try {
      const record = {
        ts: new Date().toISOString(),
        host: "dsh",
        event: "semantic_stream",
        action: "allow",
        status: "degraded",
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
          if (!sid) return false;
          const prev = streamCorrections.get(sid);
          if (prev?.count >= MAX_STREAM_CORRECTIONS) return false;
          streamCorrections.set(sid, {
            reason: record.reason ?? "blocked",
            ruleIds: Array.isArray(record.ruleIds) ? record.ruleIds : [],
            reminder: record.reminder ?? null,
            scope: record.scope ?? null,
            reviewTurnId: record.reviewTurnId ?? null,
            count: prev?.count ?? 0,
            pendingInject: false,
            ts: Date.now(),
          });
          return true;
        },
        onStreamSuccess: ({ sessionId, reviewTurnId }) => {
          const entry = sessionId ? streamCorrections.get(sessionId) : null;
          if (entry && entry.reviewTurnId === (reviewTurnId ?? null)) {
            streamCorrections.delete(sessionId);
          }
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

  // Auxiliary calls without a workspace can use one unambiguous configured project.
  function singleConfiguredWorkspace() {
    const raw = env?.[DSH_ENFORCE_PROJECTS_ENV];
    if (typeof raw !== "string") return null;
    const entries = raw.split(/[\r\n;]/u)
      .map((piece) => piece.trim().replace(/^"|"$/gu, "").replace(/^'|'$/gu, ""))
      .filter(Boolean);
    if (entries.length !== 1 || !isAbsolute(entries[0])) return null;
    return resolve(entries[0]);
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
        }
        return next();
      }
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
    return typeof next === "function" ? next(...rest) : { kind: "allow" };
  });

  register("tools/post-execute", async (_exec, _result, next) => {
    if (disposed) return next();
    // Tool results are host-owned and are not inspected or logged here.
    return next();
  });

  // Correction context is refreshed before every request attempt, including retries.
  const promptService = serviceOf(ctx, "systemPrompt");
  if (typeof promptService?.context === "function") {
    const off = promptService.context({
      name: "supervisor-correction",
      order: 9000,
      required: true,
      interpolate: false,
      text: ({ session } = {}) => {
        const entry = session?.id ? streamCorrections.get(session.id) : null;
        if (!entry?.pendingInject) return "";
        const cited = (entry.ruleIds ?? []).slice(0, 4).join(", ");
        const guidance = typeof entry.reminder === "string" && entry.reminder.trim()
          ? entry.reminder.replace(/\s+/gu, " ").trim().slice(0, 400)
          : `Revise the response to comply with the cited supervisor rules${cited ? ` (${cited})` : ""}.`;
        const turnEndHint = entry.scope === "text" || entry.reason === "missing_turn_end_marker"
          ? " Either emit the real tool call now, or append one of: [[turn-end:done]], [[turn-end:wait-user]], [[turn-end:wait-agent]], [[turn-end:blocked]]."
          : "";
        return `[supervisor-reminder: correction] The previous response needs revision (${entry.reason}). ${guidance}${turnEndHint}`;
      },
    });
    if (typeof off === "function") disposers.push(off);
  }

  // Only supervisor review failures are retried here; upstream failures are delegated.
  const handleRequestRetry = async (payload, next) => {
    if (disposed) return next();
    const failureCode = payload?.reason?.failure?.code ?? payload?.failure?.code;
    if (failureCode !== "SUPERVISOR_4B_BLOCKED") return next();
    const sessionId = sessionIdOf(payload) ?? payload?.agent?.id ?? null;
    // Without a session identity there is nothing to anchor a correction, so
    // delegate. Otherwise keep the turn alive even if the correction entry was
    // lost (for example across a host reload): synthesize a bounded entry and
    // let the existing counter/pendingInject path drive the retry.
    if (!sessionId) return next();
    let entry = streamCorrections.get(sessionId);
    if (!entry) {
      entry = {
        reason: "blocked",
        ruleIds: [],
        reminder: null,
        reviewTurnId: null,
        count: 0,
        pendingInject: false,
        ts: Date.now(),
      };
      streamCorrections.set(sessionId, entry);
    }
    if (entry.count >= MAX_STREAM_CORRECTIONS) {
      return next();
    }
    entry.count += 1;
    entry.pendingInject = true;
    return { kind: "retry" };
  };
  register("agent/request-finish", handleRequestRetry);
  register("agent/request-error", handleRequestRetry);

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
    streamCorrections.clear();
  }

  if (typeof ctx?.effect === "function") {
    ctx.effect(() => dispose, "supervisor-dsh: stream and tool hooks");
  }
  return { dispose, hooks, streamCorrections };
}

export function apply(ctx) {
  return createDshPlugin(ctx);
}

export default { name, inject, apply };
