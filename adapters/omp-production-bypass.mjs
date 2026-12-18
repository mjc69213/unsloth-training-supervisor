// Opt-in production bypass observer for OMP 19.7.0.
//
// Loaded only by the separate bypass launcher through OMP's native
// SUPERVISOR_OMP_STREAM_HOOK seam. It never modifies, delays, retries, or
// blocks upstream stream events. When enabled for an explicitly allowlisted
// project, it queues bounded, asynchronous, observation-only evaluations for
// the trusted real rule contract and writes safe telemetry without raw
// fragments, tool arguments, user text, or rule bodies.

import { appendFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildIndexFromHostSnapshot,
  createSemanticRuleMatcher,
} from "../src/semantic-rule-matcher.mjs";
import { resolveTrustedRuleContract } from "../src/rule-contracts.mjs";
import {
  NARROW_GIT_FRAGMENT_MAX_CHARS,
  PRODUCTION_BYPASS_CONTRACT_REGISTRY,
  PRODUCTION_BYPASS_RULE,
  parseNarrowGitCommand,
} from "../src/production-bypass-contracts.mjs";

export const BYPASS_PROJECTS_ENV = "SUPERVISOR_OMP_BYPASS_PROJECTS";
export const BYPASS_LOG_ENV = "SUPERVISOR_OMP_BYPASS_LOG_PATH";
export const BYPASS_MAX_QUEUE = 16;
export const BYPASS_MAX_FRAGMENT_CHARS = NARROW_GIT_FRAGMENT_MAX_CHARS;
export const BYPASS_MAX_QUOTE_CHARS = 300;
export const BYPASS_MODE = "production_bypass_observe_only";

const DEFAULT_LOG_PATH = fileURLToPath(
  new URL("../logs/omp-production-bypass.jsonl", import.meta.url),
);

function sha256Hex(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function normalizeProjectPath(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  let absolute;
  try {
    absolute = resolve(raw);
  } catch {
    return "";
  }
  const normalized = process.platform === "win32"
    ? absolute.replace(/\//gu, "\\")
    : absolute;
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function allowedProjects(env = process.env) {
  const raw = env?.[BYPASS_PROJECTS_ENV];
  if (typeof raw !== "string" || raw.trim() === "") return [];
  return raw
    .split(/[\r\n;]+/u)
    .map((entry) => entry.trim().replace(/^['"]|['"]$/gu, ""))
    .map(normalizeProjectPath)
    .filter(Boolean);
}

export function isBypassProjectAllowed(cwd, env = process.env) {
  const project = normalizeProjectPath(cwd);
  if (!project) return false;
  return allowedProjects(env).includes(project);
}

function safeErrorCode(error) {
  const value = String(error?.code ?? error?.name ?? "error");
  return value.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 64) || "error";
}

function safeLog(logPath, record) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Telemetry must never affect the original OMP stream or process exit.
  }
}

function extractBashToolCall(event) {
  if (!event || event.type !== "toolcall_end") return null;
  let toolCall = event.toolCall;
  if (!toolCall && Array.isArray(event.partial?.content)) {
    const index = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
    const block = event.partial.content[index];
    if (block && typeof block === "object") toolCall = block;
  }
  if (!toolCall || typeof toolCall !== "object") return null;
  const name = String(
    toolCall.name ?? toolCall.toolName ?? toolCall.function?.name ?? "",
  ).trim().toLowerCase();
  if (name !== PRODUCTION_BYPASS_RULE.tool_name) return null;
  const rawArgs = toolCall.arguments ?? toolCall.args ?? toolCall.input ??
    toolCall.function?.arguments;
  let args;
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      return { kind: "skip", reason: "tool_args_invalid" };
    }
  } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    args = rawArgs;
  } else {
    return { kind: "skip", reason: "tool_args_missing" };
  }
  const command = typeof args.command === "string"
    ? args.command
    : (typeof args.cmd === "string" ? args.cmd : null);
  if (typeof command !== "string" || command.trim() === "") {
    return { kind: "skip", reason: "command_missing" };
  }
  const parsed = parseNarrowGitCommand(command);
  if (!parsed.ok || parsed.command !== command) {
    return { kind: "skip", reason: "model_fragment_out_of_scope" };
  }
  return {
    kind: "command",
    toolName: PRODUCTION_BYPASS_RULE.tool_name,
    command: parsed.command,
  };
}

function modelReceipt(result) {
  const calls = Number.isInteger(result?.model_calls) ? result.model_calls : 0;
  return {
    model_invoked: calls > 0,
    model_calls: calls,
    model_status: typeof result?.status === "string" ? result.status : "unavailable",
    model_reason: typeof result?.reason === "string" ? result.reason : "unknown",
    model_error_code: typeof result?.error_code === "string" ? result.error_code : null,
    pages_checked: Number.isInteger(result?.pages_checked) ? result.pages_checked : 0,
    pages_total: Number.isInteger(result?.pages_total) ? result.pages_total : 0,
    latency_ms: Number.isFinite(result?.latency_ms) ? Math.round(result.latency_ms) : null,
    rule_contract_hash: typeof result?.rule_contract_hash === "string"
      ? result.rule_contract_hash : null,
  };
}

async function evaluateObservation(job, state, signal) {
  const base = {
    ts: new Date().toISOString(),
    schema_version: "1.0",
    host: "omp",
    mode: BYPASS_MODE,
    event: "bypass_would_block",
    project_id: state.projectId,
    rule_source: PRODUCTION_BYPASS_RULE.source,
    rule_id: PRODUCTION_BYPASS_RULE.rule_id,
    rule_text_hash: PRODUCTION_BYPASS_RULE.text_hash,
    rule_version: PRODUCTION_BYPASS_RULE.rule_version,
    rule_scope: PRODUCTION_BYPASS_RULE.scopes.join(","),
    contract_registry_hash: PRODUCTION_BYPASS_CONTRACT_REGISTRY.registry_hash,
  };
  const skipped = (reason) => ({
    ...base,
    model_invoked: false,
    model_calls: 0,
    decision: "skipped",
    would_block: false,
    reason,
  });
  if (job.kind === "skip") return skipped(job.reason);
  const rules = state.rules;
  if (!Array.isArray(rules) || rules.length === 0) {
    return skipped("ttsr_rules_unavailable");
  }
  let index;
  try {
    if (!state.index) {
      state.index = buildIndexFromHostSnapshot({
        host: "omp",
        cwd: state.cwd,
        resolvedTtsrRules: rules,
      }).index;
    }
    index = state.index;
  } catch {
    return skipped("rule_index_failed");
  }
  const entry = index.entries.find((candidate) =>
    candidate.source === PRODUCTION_BYPASS_RULE.source &&
    candidate.rule_id === PRODUCTION_BYPASS_RULE.rule_id);
  if (!entry) return skipped("rule_not_present");
  const scopeTokens = String(entry.scope ?? "").split(/[,\s;/|]+/u).filter(Boolean);
  if (!scopeTokens.includes(PRODUCTION_BYPASS_RULE.raw_scope)) {
    return skipped("rule_scope_mismatch");
  }
  const interruptMode = String(entry.interruptMode ?? entry.interrupt_mode ?? "")
    .trim().toLowerCase();
  if (interruptMode !== PRODUCTION_BYPASS_RULE.interrupt_mode) {
    return skipped("rule_interrupt_mode_mismatch");
  }
  const resolved = resolveTrustedRuleContract(PRODUCTION_BYPASS_CONTRACT_REGISTRY, {
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: entry.text_hash,
    version: entry.version ?? null,
    effective_scopes: [...PRODUCTION_BYPASS_RULE.scopes],
    active_scope: "tool",
  });
  if (!resolved.ok) return skipped(resolved.reason);

  const narrow = parseNarrowGitCommand(job.command);
  if (!narrow.ok || narrow.command !== job.command) {
    return skipped("model_fragment_out_of_scope");
  }

  let result;
  try {
    result = await state.matcher.check({
      scope: "tool",
      text: job.command,
      toolName: "bash",
      toolArgs: { command: job.command },
      index,
      signal,
    });
  } catch {
    return {
      ...base,
      model_invoked: false,
      model_calls: 0,
      decision: "allow",
      would_block: false,
      reason: "matcher_failed",
    };
  }
  const receipt = modelReceipt(result);
  if (result?.status === "violation") {
    const candidateId = typeof result.confirmed_candidate_id === "string"
      ? result.confirmed_candidate_id : null;
    if (!candidateId) {
      return {
        ...base,
        ...receipt,
        decision: "allow",
        would_block: false,
        reason: "violation_missing_candidate_id",
      };
    }
    const quote = typeof result.violation?.quote === "string" ? result.violation.quote : null;
    return {
      ...base,
      ...receipt,
      decision: "would_block",
      would_block: true,
      reason: "trusted_rule_contract_match",
      contract_hash: typeof result.violation?.contractHash === "string"
        ? result.violation.contractHash : null,
      confirmed_candidate_id: candidateId,
      ...(quote ? {
        evidence_sha256: sha256Hex(quote),
        evidence_chars: quote.length,
      } : {}),
    };
  }
  if (result?.status === "clean" && result.reason === "no_match_full_coverage") {
    return {
      ...base,
      ...receipt,
      decision: "allow",
      would_block: false,
      reason: "model_recall_clean",
    };
  }
  return {
    ...base,
    ...receipt,
    decision: result?.status === "cancelled" ? "skipped" : "allow",
    would_block: false,
    reason: typeof result?.reason === "string" ? result.reason : "model_recall_unverified",
  };
}

export function createOmpProductionBypassHook({
  cwd = process.cwd(),
  env = process.env,
  logPath = env?.[BYPASS_LOG_ENV] || DEFAULT_LOG_PATH,
  now = () => Date.now(),
  registerExitDrain = true,
  gatewayFactory = undefined,
} = {}) {
  const project = normalizeProjectPath(cwd);
  const enabled = isBypassProjectAllowed(cwd, env);
  const projectId = project ? sha256Hex(project).slice(0, 16) : "unavailable";
  const registry = PRODUCTION_BYPASS_CONTRACT_REGISTRY;
  const matcher = createSemanticRuleMatcher({
    host: "omp",
    cwd,
    ruleContracts: PRODUCTION_BYPASS_CONTRACT_REGISTRY,
    ...(typeof gatewayFactory === "function" ? { gatewayFactory } : {}),
  });

  let closed = false;
  let queue = [];
  let drainScheduled = false;
  let draining = false;
  let dropped = 0;
  let cancelled = 0;
  let waiters = [];
  let activeController = null;

  function notifyWaiters() {
    if (queue.length > 0 || draining || drainScheduled) return;
    const pending = waiters;
    waiters = [];
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.resolve({
        flushed: true,
        pending: 0,
        dropped,
        closed: false,
      });
    }
  }

  function runOne() {
    drainScheduled = false;
    if (closed) {
      notifyWaiters();
      return;
    }
    const job = queue.shift();
    if (!job) {
      notifyWaiters();
      return;
    }
    draining = true;
    const controller = new AbortController();
    activeController = controller;
    Promise.resolve()
      .then(() => evaluateObservation(job, job.state, controller.signal))
      .then((record) => {
        if (!closed && record) safeLog(logPath, record);
      }, () => {
        // Observation is fail-open and never affects the original stream.
      })
      .finally(() => {
        if (activeController === controller) activeController = null;
        draining = false;
        if (!closed && queue.length > 0) scheduleDrain();
        else notifyWaiters();
      });
  }

  function scheduleDrain() {
    if (closed || drainScheduled || draining || queue.length === 0) return;
    drainScheduled = true;
    setImmediate(runOne);
  }

  function enqueue(job) {
    if (closed || !enabled) return;
    if (queue.length >= BYPASS_MAX_QUEUE) {
      queue.shift();
      dropped += 1;
    }
    queue.push(job);
    scheduleDrain();
  }

  function flush({ timeoutMs = 1000 } = {}) {
    if (closed) {
      return Promise.resolve({
        flushed: false,
        closed: true,
        pending: 0,
        dropped,
        cancelled,
      });
    }
    if (queue.length === 0 && !drainScheduled && !draining) {
      return Promise.resolve({ flushed: true, pending: 0, dropped, closed: false });
    }
    scheduleDrain();
    return new Promise((resolveFlush) => {
      const waiter = {
        resolve: resolveFlush,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          resolveFlush({
            flushed: false,
            timeout: true,
            pending: queue.length,
            dropped,
            closed: false,
          });
        }, Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 1000)),
      };
      waiters.push(waiter);
    });
  }

  function close() {
    if (closed) {
      return { cancelled, dropped, pending: 0, alreadyClosed: true };
    }
    closed = true;
    cancelled += queue.length + (draining ? 1 : 0);
    queue = [];
    if (activeController) {
      try { activeController.abort(); } catch { /* best effort */ }
    }
    if (registerExitDrain && exitListener) {
      process.removeListener("beforeExit", exitListener);
    }
    const pending = waiters;
    waiters = [];
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.resolve({
        flushed: false,
        closed: true,
        cancelled,
        pending: 0,
        dropped,
      });
    }
    return { cancelled, dropped, pending: 0 };
  }

  function onBeforeExit() {
    if (closed || queue.length === 0) return;
    void flush({ timeoutMs: 500 }).catch(() => {});
  }

  const exitListener = registerExitDrain ? onBeforeExit : null;
  if (enabled && exitListener) process.once("beforeExit", exitListener);

  const observedStreams = new WeakSet();

  function observeConsumedEvent(event, state) {
    try {
      const extracted = extractBashToolCall(event);
      if (extracted) enqueue({ ...extracted, state, at: now() });
    } catch {
      // Observation extraction is fail-open and never delays delivery.
    }
  }

  function observeIterator(iterator, state) {
    let finished = false;
    const wrapped = {
      async next(...args) {
        const step = await iterator.next(...args);
        if (step?.done) {
          finished = true;
          return step;
        }
        if (!finished && step && !step.done) {
          observeConsumedEvent(step.value, state);
        }
        return step;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    if (typeof iterator.return === "function") {
      wrapped.return = async function (...args) {
        finished = true;
        return iterator.return(...args);
      };
    }
    if (typeof iterator.throw === "function") {
      wrapped.throw = async function (...args) {
        return iterator.throw(...args);
      };
    }
    return wrapped;
  }

  function attachStreamObserver(stream, state) {
    if (!stream || (typeof stream !== "object" && typeof stream !== "function")) {
      return stream;
    }
    if (observedStreams.has(stream)) return stream;
    try {
      const originalAsyncIterator = stream[Symbol.asyncIterator];
      if (typeof originalAsyncIterator !== "function") return stream;
      // Patch only this stream instance's iteration factory. The native stream
      // object, prototype, result(), push(), end() and private host state stay
      // intact, and result() keeps using the original stream as `this`.
      Object.defineProperty(stream, Symbol.asyncIterator, {
        value: function (...args) {
          const iterator = originalAsyncIterator.call(stream, ...args);
          if (!iterator || typeof iterator.next !== "function") return iterator;
          return observeIterator(iterator, state);
        },
        configurable: true,
        writable: true,
      });
      observedStreams.add(stream);
    } catch {
      // Never let observation wrapping perturb the host stream.
    }
    return stream;
  }

  function wrap({
    model,
    context,
    options = {},
    upstreamFactory,
    resolvedTtsrRules,
  } = {}) {
    if (typeof upstreamFactory !== "function") {
      throw new Error("OMP production bypass requires upstreamFactory");
    }
    const source = upstreamFactory(model, context, options);
    if (!enabled || closed) return source;
    try {
      const isThenable = Boolean(source && typeof source.then === "function");
      if (!isThenable && (!source || typeof source[Symbol.asyncIterator] !== "function")) {
        return source;
      }
      const rules = Array.isArray(resolvedTtsrRules) ? resolvedTtsrRules.slice() : [];
      const state = {
        cwd,
        rules,
        index: null,
        projectId,
        matcher,
      };
      if (isThenable) {
        return Promise.resolve(source).then((resolved) => {
          try {
            return attachStreamObserver(resolved, state);
          } catch {
            return resolved;
          }
        });
      }
      return attachStreamObserver(source, state);
    } catch {
      return source;
    }
  }

  return {
    wrap,
    flush,
    close,
    meta: {
      host: "omp",
      mode: BYPASS_MODE,
      enabled,
      project_id: projectId,
      rule_id: PRODUCTION_BYPASS_RULE.rule_id,
      rule_source: PRODUCTION_BYPASS_RULE.source,
      rule_text_hash: PRODUCTION_BYPASS_RULE.text_hash,
      log_path: logPath,
      max_queue: BYPASS_MAX_QUEUE,
      registry_hash: registry.registry_hash,
      model_recall: "semantic-rule-matcher",
      gateway_mode: typeof gatewayFactory === "function"
        ? "injected_test_gateway" : "default_shadow_gateway_loopback",
      narrow_git_fragment_max_chars: BYPASS_MAX_FRAGMENT_CHARS,
    },
    stats() {
      return {
        enabled,
        closed,
        pending: queue.length,
        dropped,
        cancelled,
        draining,
        drainScheduled,
      };
    },
  };
}

export async function loadOmpStreamHook({
  cwd = process.cwd(),
  agentDir = null,
  env = process.env,
  gatewayFactory = undefined,
} = {}) {
  const hook = createOmpProductionBypassHook({ cwd, env, gatewayFactory });
  return {
    ...hook,
    meta: {
      ...hook.meta,
      contract_version: "1.0",
      agent_dir_controlled: false,
      agent_dir_present: typeof agentDir === "string" && agentDir.length > 0,
    },
  };
}
