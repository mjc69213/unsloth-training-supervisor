// Pi provider stream wrapper (project-local, not yet wired into Pi CLI).
//
// The coordinator callable contract is intentionally narrow:
//   coordinator.checkCheckpoint({
//     host: "pi", contract_version, attempt, isRetry, phase, isFinal,
//     event, text, thinking, toolCalls, context, signal,
//   }) -> { action: "allow" } | { action: "retry", reminder?: string, ruleIds?: string[] }
//
//   coordinator.preflightToolCall?.({
//     host: "pi", contract_version, attempt, isRetry,
//     toolCall, context, signal,
//   }) -> { action: "allow" } | { action: "retry", reminder?: string, ruleIds?: string[] }
//
// The wrapper buffers a normalized upstream attempt until it is accepted, then
// releases deep-cloned canonical events (never the provider's mutable partial).
// On a coordinator retry it discards the whole un-released attempt and reopens
// upstream once with exactly one extra user reminder message in the request
// context. The reminder is request-local and never appears in released events.

import { createHash, randomUUID } from "node:crypto";

export const PI_STREAM_COORDINATOR_CONTRACT_VERSION = "1.0";

const BOUNDARY_CHECKPOINT_PHASES = new Set([
  "text_end", "thinking_end", "toolcall_end", "done", "error",
]);

function stableFingerprint(value) {
  try {
    return createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
  } catch {
    return createHash("sha256").update(String(value ?? "")).digest("hex");
  }
}

export const PI_STREAM_FILTER_DEFAULT_MAX_RETRIES = 1;
export const PI_TRUSTED_REMINDER_MAX_CHARS = 500;
export const PI_TRUSTED_REMINDER_DEFAULT =
  "The previous attempt was discarded by the output filter. Retry once and comply with the rules.";
export const PI_USER_REQUEST_MAX_CHARS = 1_000;

const DEGRADED_DECISION_STATUSES = new Set([
  "failed", "invalid", "incomplete", "unavailable", "timeout", "deadline", "error", "breaker",
]);
const DEGRADED_SKIPPED_REASONS = new Set(["circuit_open", "shared_capacity_busy"]);

function degradedDecisionInfo(decision) {
  if (!decision || typeof decision !== "object") return null;
  if (decision.action === "stop" && decision.pilot_fallback_allowed !== true) {
    return null;
  }
  const status = typeof decision.status === "string"
    ? decision.status.trim().toLowerCase()
    : "";
  const rawReason = typeof decision.reason === "string"
    ? decision.reason.trim()
    : "";
  const reason = rawReason ? rawReason.slice(0, 120) : null;
  if (DEGRADED_DECISION_STATUSES.has(status)) return { status, reason };
  if (status === "skipped" && DEGRADED_SKIPPED_REASONS.has(rawReason.toLowerCase())) {
    return { status: "skipped", reason };
  }
  if (decision.incomplete === true) return { status: status || "incomplete", reason };
  return null;
}

const SUPERVISOR_INJECTED_REQUEST = /\[supervisor-(?:rule-recall|reminder):/u;
const INJECTED_SYSTEM_REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/giu;

function requestTextOfContent(content) {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && typeof block === "object" && block.type === "text" &&
        typeof block.text === "string")
      .map((block) => block.text)
      .join("")
      .trim();
  }
  return "";
}

function isInjectedRequestText(text) {
  return SUPERVISOR_INJECTED_REQUEST.test(text) ||
    text === PI_TRUSTED_REMINDER_DEFAULT ||
    text.startsWith("命中规则 ");
}

// Hosts prepend host metadata wrapped in <system-reminder> tags to the user
// message; keep only the user's own body. A user literally typing that tag is
// an accepted tradeoff for keeping request extraction free of host metadata.
function stripInjectedSystemReminders(text) {
  return text.replace(INJECTED_SYSTEM_REMINDER_BLOCK, "").trim();
}

const REQUEST_OMISSION_MARKER = "\n…（中间省略）…\n";

function boundUserRequest(value) {
  const source = String(value ?? "").trim();
  if (source.length <= PI_USER_REQUEST_MAX_CHARS) return source;
  if (source.includes("…（中间省略）…")) {
    return source.slice(0, PI_USER_REQUEST_MAX_CHARS);
  }
  const contentBudget = Math.max(0, PI_USER_REQUEST_MAX_CHARS - REQUEST_OMISSION_MARKER.length);
  const tail = Math.min(200, contentBudget);
  const head = Math.max(0, contentBudget - tail);
  return `${source.slice(0, head)}${REQUEST_OMISSION_MARKER}${source.slice(-tail)}`;
}

export function extractCurrentUserRequest(context, { isRetry = false } = {}) {
  if (!context || typeof context !== "object") return "";
  for (const candidate of [context.request, context.userRequest]) {
    const text = stripInjectedSystemReminders(requestTextOfContent(candidate));
    if (text && !isInjectedRequestText(text)) return boundUserRequest(text);
  }
  const messages = Array.isArray(context.messages) ? context.messages : [];
  // On retry the shared filter appends a request-local trusted reminder as the
  // last user message; exclude it (and injected supervisor messages) entirely.
  const effective = isRetry && messages.length > 0 ? messages.slice(0, -1) : messages;
  for (let index = effective.length - 1; index >= 0; index -= 1) {
    const message = effective[index];
    if (!message || message.role !== "user") continue;
    const text = stripInjectedSystemReminders(requestTextOfContent(message.content));
    if (!text || isInjectedRequestText(text)) continue;
    return boundUserRequest(text);
  }
  return "";
}

function lifecycleMessage(message) {
  if (!message || typeof message !== "object") return message;
  const copy = { ...message };
  delete copy.timestamp;
  delete copy.createdAt;
  delete copy.updatedAt;
  return copy;
}

export function stableInteractionTurnId(context, host, { deterministicOnly = false } = {}) {
  const nativeIdentity = ["promptId", "interactionId"]
    .map((key) => context?.[key])
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim());
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "user") continue;
    const text = requestTextOfContent(message.content);
    if (!text || isInjectedRequestText(text)) continue;
    const prefix = messages.slice(0, index + 1).map(lifecycleMessage);
    const digest = stableFingerprint({ host, nativeIdentity, prefix });
    return `interaction-${digest.slice(0, 32)}`;
  }
  for (const candidate of [context?.request, context?.userRequest]) {
    const text = requestTextOfContent(candidate);
    if (!text || isInjectedRequestText(text)) continue;
    const digest = stableFingerprint({ host, nativeIdentity, request: text });
    return `interaction-${digest.slice(0, 32)}`;
  }
  if (nativeIdentity.length > 0) {
    const digest = stableFingerprint({ host, nativeIdentity });
    return `interaction-${digest.slice(0, 32)}`;
  }
  return deterministicOnly ? null : randomUUID();
}

function resultContinuesInteraction(result) {
  if (!result?.accepted || !Array.isArray(result.events) || result.events.length === 0) {
    return false;
  }
  const terminal = result.events[result.events.length - 1];
  if (terminal?.type === "error") return false;
  if (terminal?.type === "done") {
    const content = Array.isArray(terminal.message?.content) ? terminal.message.content : [];
    if (content.some((block) => block?.type === "toolCall" || block?.type === "tool_call")) {
      return true;
    }
  }
  return result.events.some((event) => event?.type === "toolcall_end");
}

function deepClone(value) {
  if (value === undefined) return undefined;
  return structuredClone(value);
}

function textOf(blocks) {
  return blocks
    .filter((block) => block?.type === "text")
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("");
}

function thinkingOf(blocks) {
  return blocks
    .filter((block) => block?.type === "thinking")
    .map((block) => (typeof block.thinking === "string" ? block.thinking : ""))
    .join("");
}

function toolCallsOf(blocks) {
  return blocks
    .filter((block) => block?.type === "toolCall")
    .map((block) => deepClone(block));
}

function basePartial(eventLike, blocks) {
  const partial = eventLike?.partial && typeof eventLike.partial === "object"
    ? deepClone(eventLike.partial)
    : null;
  if (partial) {
    partial.content = deepClone(blocks);
    return partial;
  }
  return {
    role: "assistant",
    content: deepClone(blocks),
    api: "pi",
    provider: "pi",
    model: "unknown",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function canonicalMessage(eventLike, blocks) {
  const message = eventLike?.message && typeof eventLike.message === "object"
    ? deepClone(eventLike.message)
    : basePartial(eventLike, blocks);
  message.content = deepClone(blocks);
  return message;
}

function createAssistantMessageEventStream() {
  const queue = [];
  const waiters = [];
  let ended = false;
  let resultValue;
  let resolveResult;
  const resultPromise = new Promise((resolve) => { resolveResult = resolve; });

  const stream = {
    push(event) {
      if (ended) return;
      if (waiters.length > 0) {
        const waiter = waiters.shift();
        waiter.resolve({ value: event, done: false });
      } else {
        queue.push(event);
      }
    },
    end(result) {
      if (ended) return;
      ended = true;
      resultValue = result;
      resolveResult(result);
      while (waiters.length > 0) {
        waiters.shift().resolve({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve, reject) => {
            waiters.push({ resolve, reject });
          });
        },
        return() {
          ended = true;
          if (resolveResult && resultValue === undefined) resolveResult(undefined);
          while (waiters.length > 0) {
            waiters.shift().resolve({ value: undefined, done: true });
          }
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
    result() {
      return resultPromise;
    },
  };
  return stream;
}

function createErrorEvent(model, reason, errorMessage, extra = null) {
  const error = {
    role: "assistant",
    content: [],
    api: model?.api ?? "pi",
    provider: model?.provider ?? "pi",
    model: model?.id ?? model?.model ?? "unknown",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: reason,
    errorMessage,
    timestamp: Date.now(),
  };
  if (extra && typeof extra === "object") {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) error[key] = value;
    }
  }
  return { type: "error", reason, error };
}

function supervisorErrorEvent(model, result, reason) {
  const message = reason === "unstructured_rules_unverified"
    ? "本机 Supervisor 未能核验适用规则，已停止本轮。"
    : reason === "correction_limit_exceeded"
      ? "本机 Supervisor 的规则纠正次数已用完。"
      : "本机 Supervisor 已按规则停止本轮。";
  return createErrorEvent(model, "error", message, {
    errorSource: "supervisor",
    ruleIds: Array.isArray(result?.ruleIds) ? result.ruleIds : [],
    ...cacheEvidenceFields(result),
  });
}

function cacheEvidenceFields(decision) {
  const fields = {};
  if (decision?.cache_reused === true) fields.cache_reused = true;
  if (typeof decision?.cache_reason === "string" && decision.cache_reason) {
    fields.cache_reason = decision.cache_reason;
  }
  if (typeof decision?.fragment_sha256 === "string" && decision.fragment_sha256) {
    fields.fragment_sha256 = decision.fragment_sha256;
  }
  return fields;
}

function normalizeDecision(decision, phase) {
  if (!decision || typeof decision !== "object") {
    throw new Error(`Pi stream coordinator returned no decision for ${phase}`);
  }
  if (decision.action === "allow") return { action: "allow" };
  if (decision.action === "retry") {
    return {
      action: "retry",
      reminder: typeof decision.reminder === "string" ? decision.reminder.trim() : "",
      ruleIds: Array.isArray(decision.ruleIds) ? decision.ruleIds : [],
      ...cacheEvidenceFields(decision),
    };
  }
  if (decision.action === "stop") {
    return {
      action: "stop",
      reason: typeof decision.reason === "string" ? decision.reason : "stop",
      ruleIds: Array.isArray(decision.ruleIds) ? decision.ruleIds : [],
      ...cacheEvidenceFields(decision),
    };
  }
  throw new Error(`Pi stream coordinator returned unknown action for ${phase}`);
}

function checkpointScopeForPhase(phase) {
  if (phase === "thinking_end") return "thinking";
  if (phase === "toolcall_end") return "tool";
  return "text";
}

function normalizeReminder(reminder, fallback) {
  const candidate = typeof reminder === "string" && reminder.trim()
    ? reminder.trim()
    : fallback;
  return candidate.slice(0, PI_TRUSTED_REMINDER_MAX_CHARS);
}

function appendTrustedReminder(context, reminder) {
  const messages = Array.isArray(context?.messages)
    ? context.messages.map((message) => deepClone(message))
    : [];
  messages.push({
    role: "user",
    content: reminder,
    timestamp: Date.now(),
  });
  return { ...context, messages };
}

export function validatePiStreamCoordinator(coordinator) {
  if (!coordinator || typeof coordinator !== "object") {
    throw new Error("Pi stream filter requires a coordinator object");
  }
  if (typeof coordinator.checkCheckpoint !== "function") {
    throw new Error("Pi stream coordinator must implement checkCheckpoint");
  }
  if (coordinator.preflightToolCall !== undefined &&
      typeof coordinator.preflightToolCall !== "function") {
    throw new Error("Pi stream coordinator preflightToolCall must be a function when provided");
  }
  return coordinator;
}

/**
 * Create a Pi `streamSimple`-compatible wrapper around an upstream provider
 * stream factory. The upstream factory is called as
 * `upstreamFactory(model, context, options)` and may return an async iterable
 * of normalized Pi AssistantMessageEvent values (or a Promise of one).
 */
export function createPiStreamFilter({
  upstreamFactory,
  coordinator,
  maxRetries = PI_STREAM_FILTER_DEFAULT_MAX_RETRIES,
  trustedReminder = PI_TRUSTED_REMINDER_DEFAULT,
  fallback = null,
  host = "pi",
  gate = null,
} = {}) {
  if (typeof upstreamFactory !== "function") {
    throw new Error("Pi stream filter requires upstreamFactory");
  }
  validatePiStreamCoordinator(coordinator);
  const firstRequestGate = gate && typeof gate === "object" ? gate : null;
  const retryBudget = Number.isInteger(maxRetries) && maxRetries >= 0
    ? maxRetries : PI_STREAM_FILTER_DEFAULT_MAX_RETRIES;
  const fallbackContext = fallback && typeof fallback === "object"
    ? fallback.context ?? null
    : null;
  const fallbackEnabled = fallbackContext !== null;
  const fallbackFactory = fallback && typeof fallback.upstreamFactory === "function"
    ? fallback.upstreamFactory
    : null;
  const onFallback = fallback && typeof fallback.onFallback === "function"
    ? fallback.onFallback
    : null;
  const fallbackIsActive = fallback && typeof fallback.isActive === "function"
    ? fallback.isActive
    : null;
  const fallbackActive = () => {
    if (typeof fallbackIsActive !== "function") return true;
    try {
      return fallbackIsActive() === true;
    } catch {
      return false;
    }
  };

  return function streamSimple(model, context, options = {}) {
    const output = createAssistantMessageEventStream();
    const callerSignal = options?.signal ?? null;
    const originalContext = context;
    const reviewTurnId = stableInteractionTurnId(context, host);
    let finishedInteraction = false;
    let interactionContinues = false;
    const finish = (reason = "finished") => {
      if (finishedInteraction) return;
      finishedInteraction = true;
      try {
        if (typeof coordinator.finishInteraction === "function") {
          coordinator.finishInteraction(reviewTurnId, reason);
        }
      } catch {
        // Turn cleanup must never replace the provider result.
      }
      if (firstRequestGate && typeof firstRequestGate.finishInteraction === "function") {
        try { firstRequestGate.finishInteraction(reviewTurnId); } catch { /* ignore */ }
      }
    };
    try {
      if (typeof coordinator.beginInteraction === "function") {
        coordinator.beginInteraction(reviewTurnId);
      }
    } catch {
      // Registration failure fails open for the stream; the coordinator will
      // reject its checkpoints as cancelled when the turn is not active.
    }

    async function runAttempt(attempt, reminder) {
      const correctionContext = fallbackEnabled ? fallbackContext : originalContext;
      const attemptContext = attempt > 1
        ? appendTrustedReminder(correctionContext, reminder)
        : originalContext;
      const attemptController = new AbortController();
      const onParentAbort = () => attemptController.abort(callerSignal?.reason);
      if (callerSignal?.aborted) attemptController.abort(callerSignal.reason);
      else callerSignal?.addEventListener("abort", onParentAbort, { once: true });
      const attemptOptions = { ...options, signal: attemptController.signal };
      const requestText = extractCurrentUserRequest(attemptContext, { isRetry: attempt > 1 });
      const requestHash = createHash("sha256").update(String(requestText ?? "")).digest("hex");
      let iterator = null;
      const blocks = [];
      const events = [];
      let sawDone = false;
      const judgeCache = new Map();
      const preflightCache = new Map();
      let checkedContentFingerprint = null;
      const boundaryContentFingerprint = () => stableFingerprint({
        text: textOf(blocks),
        thinking: thinkingOf(blocks),
        toolCalls: toolCallsOf(blocks),
      });
      const hasUncheckedContent = () => {
        if (checkedContentFingerprint === null) {
          return Boolean(textOf(blocks) || thinkingOf(blocks) || toolCallsOf(blocks).length > 0);
        }
        return boundaryContentFingerprint() !== checkedContentFingerprint;
      };
      const runToolPreflight = async (toolCall, phase) => {
        const preflightKey = `${reviewTurnId}|${attempt}|${requestHash}|tool|${stableFingerprint(toolCall ?? null)}`;
        let toolDecision = preflightCache.get(preflightKey);
        if (!toolDecision) {
          const coordinated = await coordinateDecision(phase, () =>
            coordinator.preflightToolCall({
              host,
              contract_version: PI_STREAM_COORDINATOR_CONTRACT_VERSION,
              reviewTurnId,
              attempt,
              isRetry: attempt > 1,
              requestHash,
              phase,
              toolCall: deepClone(toolCall),
              request: requestText,
              context: attemptContext,
              signal: attemptController.signal,
            }));
          if (coordinated.aborted) return { aborted: true };
          if (coordinated.fallback) return { fallback: coordinated.fallback };
          toolDecision = coordinated.decision;
          preflightCache.set(preflightKey, toolDecision);
        }
        checkedContentFingerprint = boundaryContentFingerprint();
        if (toolDecision.action === "retry") {
          return {
            retry: true,
            reminder: normalizeReminder(toolDecision.reminder, trustedReminder),
            ruleIds: Array.isArray(toolDecision.ruleIds) ? toolDecision.ruleIds : [],
            ...cacheEvidenceFields(toolDecision),
          };
        }
        if (toolDecision.action === "stop") {
          return {
            stop: true,
            reason: toolDecision.reason ?? "stop",
            ruleIds: Array.isArray(toolDecision.ruleIds) ? toolDecision.ruleIds : [],
            ...cacheEvidenceFields(toolDecision),
          };
        }
        return { allowed: true };
      };

      const cleanup = async (abortUpstream) => {
        if (callerSignal) callerSignal.removeEventListener("abort", onParentAbort);
        if (!abortUpstream) return;
        if (!attemptController.signal.aborted) {
          try { attemptController.abort("attempt_discarded"); } catch { /* ignore */ }
        }
        if (iterator && typeof iterator.return === "function") {
          try { await iterator.return(); } catch { /* ignore */ }
        }
      };

      const recordGateDecision = (decision) => {
        if (!firstRequestGate || typeof firstRequestGate.observeEvent !== "function") return;
        try {
          firstRequestGate.observeEvent("semantic_stream", {
            action: decision?.action,
            status: decision?.status,
            reason: decision?.reason,
            deterministic_fallback: decision?.deterministic_fallback === true,
          }, { review_turn_id: reviewTurnId });
        } catch {
          // Gate telemetry must never affect the stream.
        }
      };
      const coordinateDecision = async (phase, invoke) => {
        const fallbackAvailable = attempt === 1 && fallbackEnabled;
        try {
          const raw = await invoke();
          if (callerSignal?.aborted || attemptController.signal.aborted) {
            await cleanup(true);
            return { aborted: true };
          }
          recordGateDecision(raw);
          if (fallbackAvailable && fallbackActive()) {
            const degraded = degradedDecisionInfo(raw);
            if (degraded) {
              recordGateDecision({
                action: "fallback",
                status: "fallback",
                reason: degraded.reason ?? "degraded_fallback",
                deterministic_fallback: true,
              });
              await cleanup(true);
              return { fallback: degraded };
            }
          }
          return { decision: normalizeDecision(raw, phase) };
        } catch (error) {
          if (callerSignal?.aborted || attemptController.signal.aborted || error?.name === "AbortError") {
            await cleanup(true);
            return { aborted: true };
          }
          if (!fallbackAvailable || !fallbackActive()) throw error;
          recordGateDecision({
            action: "fallback",
            status: "fallback",
            reason: "coordinator_error",
            deterministic_fallback: true,
          });
          await cleanup(true);
          return { fallback: { status: "failed", reason: "coordinator_error" } };
        }
      };

      if (callerSignal?.aborted) {
        await cleanup(false);
        return { aborted: true };
      }

      let upstream;
      try {
        upstream = await upstreamFactory(model, attemptContext, attemptOptions);
        if (!upstream || typeof upstream[Symbol.asyncIterator] !== "function") {
          throw new Error("Pi stream upstreamFactory did not return an async iterable");
        }
        iterator = upstream[Symbol.asyncIterator]();
      } catch (error) {
        await cleanup(false);
        if (callerSignal?.aborted || error?.name === "AbortError") return { aborted: true };
        const errorEvent = createErrorEvent(model, "error", "upstream stream failed to start");
        output.push(errorEvent);
        output.end(errorEvent.error);
        return { failed: true };
      }

      try {
        while (true) {
          if (callerSignal?.aborted || attemptController.signal.aborted) {
            await cleanup(true);
            return { aborted: true };
          }
          const next = await iterator.next();
          if (next.done) break;
          if (callerSignal?.aborted || attemptController.signal.aborted) {
            await cleanup(true);
            return { aborted: true };
          }
          const raw = next.value;
          if (!raw || typeof raw.type !== "string") continue;
          const snapshot = deepClone(raw);
          const type = snapshot.type;
          let canonical;

          if (type === "start") {
            blocks.length = 0;
            canonical = { ...snapshot, partial: basePartial(snapshot, blocks) };
          } else if (type === "text_start" || type === "thinking_start" || type === "toolcall_start") {
            const index = Number.isInteger(snapshot.contentIndex) ? snapshot.contentIndex : blocks.length;
            const sourceBlock = deepClone(snapshot.partial?.content?.[index] ?? null);
            if (type === "text_start") {
              const block = sourceBlock ?? { type: "text", text: "" };
              block.type = "text";
              block.text = "";
              blocks[index] = block;
            } else if (type === "thinking_start") {
              const block = sourceBlock ?? { type: "thinking", thinking: "" };
              block.type = "thinking";
              block.thinking = "";
              blocks[index] = block;
            } else {
              const block = sourceBlock ?? { type: "toolCall", id: "", name: "", arguments: {} };
              block.type = "toolCall";
              blocks[index] = block;
            }
            canonical = { ...snapshot, contentIndex: index, partial: basePartial(snapshot, blocks) };
          } else if (type === "text_delta" || type === "thinking_delta") {
            const index = Number.isInteger(snapshot.contentIndex) ? snapshot.contentIndex : 0;
            const delta = typeof snapshot.delta === "string" ? snapshot.delta : "";
            if (type === "text_delta") {
              const block = blocks[index] ?? {
                ...(deepClone(snapshot.partial?.content?.[index] ?? null) ?? { type: "text", text: "" }),
                type: "text",
                text: "",
              };
              block.text = `${block.text ?? ""}${delta}`;
              blocks[index] = block;
            } else {
              const block = blocks[index] ?? {
                ...(deepClone(snapshot.partial?.content?.[index] ?? null) ?? { type: "thinking", thinking: "" }),
                type: "thinking",
                thinking: "",
              };
              block.thinking = `${block.thinking ?? ""}${delta}`;
              blocks[index] = block;
            }
            canonical = {
              ...snapshot,
              contentIndex: index,
              delta,
              partial: basePartial(snapshot, blocks),
            };
          } else if (type === "text_end" || type === "thinking_end") {
            const index = Number.isInteger(snapshot.contentIndex) ? snapshot.contentIndex : 0;
            if (type === "text_end") {
              const block = blocks[index] ?? { type: "text", text: "" };
              block.type = "text";
              if (typeof snapshot.content === "string" && !block.text) block.text = snapshot.content;
              blocks[index] = block;
              canonical = { ...snapshot, contentIndex: index, content: block.text,
                partial: basePartial(snapshot, blocks) };
            } else {
              const block = blocks[index] ?? { type: "thinking", thinking: "" };
              block.type = "thinking";
              if (typeof snapshot.content === "string" && !block.thinking) block.thinking = snapshot.content;
              blocks[index] = block;
              canonical = { ...snapshot, contentIndex: index, content: block.thinking,
                partial: basePartial(snapshot, blocks) };
            }
          } else if (type === "toolcall_delta") {
            const index = Number.isInteger(snapshot.contentIndex) ? snapshot.contentIndex : 0;
            const delta = typeof snapshot.delta === "string" ? snapshot.delta : "";
            const sourceBlock = deepClone(snapshot.partial?.content?.[index] ?? null);
            const block = sourceBlock ?? deepClone(blocks[index] ?? {
              type: "toolCall", id: "", name: "", arguments: {},
            });
            block.type = "toolCall";
            blocks[index] = block;
            canonical = {
              ...snapshot,
              contentIndex: index,
              delta,
              partial: basePartial(snapshot, blocks),
            };
          } else if (type === "toolcall_end") {
            const index = Number.isInteger(snapshot.contentIndex) ? snapshot.contentIndex : 0;
            const toolCall = deepClone(snapshot.toolCall ?? snapshot.partial?.content?.[index] ?? null);
            if (toolCall) {
              toolCall.type = "toolCall";
              blocks[index] = toolCall;
            }
            canonical = {
              ...snapshot,
              contentIndex: index,
              toolCall: toolCall ? deepClone(toolCall) : snapshot.toolCall,
              partial: basePartial(snapshot, blocks),
            };
          } else if (type === "done") {
            const incoming = snapshot.message && typeof snapshot.message === "object"
              ? deepClone(snapshot.message)
              : null;
            if (blocks.length === 0 && Array.isArray(incoming?.content) && incoming.content.length > 0) {
              for (const block of incoming.content) blocks.push(deepClone(block));
            }
            const finalMessage = incoming ?? basePartial(snapshot, blocks);
            finalMessage.content = deepClone(blocks);
            canonical = { ...snapshot, message: finalMessage };
            sawDone = true;
          } else if (type === "error") {
            const errorMessage = deepClone(snapshot.error ?? snapshot.message ?? basePartial(snapshot, blocks));
            errorMessage.content = deepClone(blocks);
            canonical = { ...snapshot, error: errorMessage };
          } else {
            canonical = snapshot;
          }

          // Start/delta events only accumulate the canonical attempt buffer.
          // Coordinator checks happen at finalized boundaries so a long token
          // stream does not turn into hundreds of serial 4B calls.
          const canPreflightTool = typeof coordinator.preflightToolCall === "function";
          const toolCallsToPreflight = canPreflightTool && type === "toolcall_end" && canonical.toolCall
            ? [canonical.toolCall]
            : canPreflightTool && type === "done"
              ? toolCallsOf(blocks)
              : [];
          let toolcallEndPreflighted = false;

          for (const toolCall of toolCallsToPreflight) {
            const preflightResult = await runToolPreflight(toolCall, type);
            if (preflightResult.aborted) return { aborted: true };
            if (preflightResult.fallback) {
              return { accepted: false, fallback: preflightResult.fallback };
            }
            if (preflightResult.retry) {
              await cleanup(true);
              return {
                accepted: false,
                retry: true,
                reminder: preflightResult.reminder,
                ruleIds: preflightResult.ruleIds,
                ...cacheEvidenceFields(preflightResult),
              };
            }
            if (preflightResult.stop) {
              await cleanup(true);
              return {
                accepted: false,
                stop: true,
                reason: preflightResult.reason ?? "stop",
                ruleIds: preflightResult.ruleIds,
                ...cacheEvidenceFields(preflightResult),
              };
            }
            if (type === "toolcall_end") toolcallEndPreflighted = true;
          }

          if (!toolcallEndPreflighted && BOUNDARY_CHECKPOINT_PHASES.has(type)) {
            const checkpointScope = checkpointScopeForPhase(type);
            const checkpointText = textOf(blocks);
            const checkpointThinking = thinkingOf(blocks);
            const checkpointToolCalls = toolCallsOf(blocks);
            const checkpointFragment = checkpointScope === "thinking"
              ? checkpointThinking
              : checkpointText;
            const checkKey = `${reviewTurnId}|${attempt}|${requestHash}|check|${checkpointScope}|${stableFingerprint({
              text: checkpointText,
              thinking: checkpointThinking,
              toolCalls: checkpointToolCalls,
            })}`;
            let checkpoint = judgeCache.get(checkKey);
            if (!checkpoint) {
              const coordinated = await coordinateDecision(type, () =>
                coordinator.checkCheckpoint({
                  host,
                  contract_version: PI_STREAM_COORDINATOR_CONTRACT_VERSION,
                  reviewTurnId,
                  attempt,
                  isRetry: attempt > 1,
                  requestHash,
                  phase: type,
                  scope: checkpointScope,
                  isFinal: type === "done",
                  event: deepClone(canonical),
                  text: checkpointFragment,
                  thinking: checkpointThinking,
                  toolCalls: checkpointToolCalls,
                  request: requestText,
                  context: attemptContext,
                  signal: attemptController.signal,
                }));
              if (coordinated.aborted) return { aborted: true };
              if (coordinated.fallback) {
                return { accepted: false, fallback: coordinated.fallback };
              }
              checkpoint = coordinated.decision;
              judgeCache.set(checkKey, checkpoint);
            }
            checkedContentFingerprint = boundaryContentFingerprint();
            if (checkpoint.action === "retry") {
              await cleanup(true);
              return {
                accepted: false,
                retry: true,
                reminder: normalizeReminder(checkpoint.reminder, trustedReminder),
                ruleIds: Array.isArray(checkpoint.ruleIds) ? checkpoint.ruleIds : [],
                ...cacheEvidenceFields(checkpoint),
              };
            }
            if (checkpoint.action === "stop") {
              await cleanup(true);
              return {
                accepted: false,
                stop: true,
                reason: checkpoint.reason ?? "stop",
                ruleIds: Array.isArray(checkpoint.ruleIds) ? checkpoint.ruleIds : [],
                ...cacheEvidenceFields(checkpoint),
              };
            }
          }

          events.push(canonical);
        }
      } catch (error) {
        await cleanup(false);
        if (callerSignal?.aborted || error?.name === "AbortError") return { aborted: true };
        const errorEvent = createErrorEvent(model, "error", "upstream stream failed");
        output.push(errorEvent);
        output.end(errorEvent.error);
        return { failed: true };
      }

      await cleanup(false);
      if (callerSignal?.aborted || attemptController.signal.aborted) {
        return { aborted: true };
      }
      if (events.length === 0) {
        const errorEvent = createErrorEvent(model, "error", "upstream stream produced no events");
        output.push(errorEvent);
        output.end(errorEvent.error);
        return { failed: true };
      }
      if (hasUncheckedContent()) {
        const errorEvent = createErrorEvent(model, "error", "upstream stream ended without boundary checkpoint");
        output.push(errorEvent);
        output.end(errorEvent.error);
        return { failed: true };
      }
      return { accepted: true, events, sawDone };
    }

    async function runFallback(fallbackInfo = null) {
      if (callerSignal?.aborted) return { aborted: true };
      const fallbackController = new AbortController();
      const onFallbackParentAbort = () => fallbackController.abort(callerSignal?.reason);
      if (callerSignal?.aborted) fallbackController.abort(callerSignal.reason);
      else callerSignal?.addEventListener("abort", onFallbackParentAbort, { once: true });
      const fallbackOptions = { ...options, signal: fallbackController.signal };
      const factory = fallbackFactory ?? upstreamFactory;
      let iterator = null;
      const cleanup = async (abortUpstream) => {
        if (callerSignal) callerSignal.removeEventListener("abort", onFallbackParentAbort);
        if (!abortUpstream) return;
        if (!fallbackController.signal.aborted) {
          try { fallbackController.abort("fallback_discarded"); } catch { /* ignore */ }
        }
        if (iterator && typeof iterator.return === "function") {
          try { await iterator.return(); } catch { /* ignore */ }
        }
      };
      let upstream;
      try {
        upstream = await factory(model, fallbackContext, fallbackOptions);
        if (!upstream || typeof upstream[Symbol.asyncIterator] !== "function") {
          throw new Error("Pi stream fallback upstreamFactory did not return an async iterable");
        }
        iterator = upstream[Symbol.asyncIterator]();
      } catch (error) {
        await cleanup(false);
        if (callerSignal?.aborted || error?.name === "AbortError") return { aborted: true };
        const errorEvent = createErrorEvent(model, "error", "upstream stream failed to start");
        output.push(errorEvent);
        output.end(errorEvent.error);
        return { failed: true };
      }
      if (callerSignal?.aborted || fallbackController.signal.aborted) {
        await cleanup(true);
        return { aborted: true };
      }
      if (onFallback) {
        try {
          onFallback({
            status: fallbackInfo?.status ?? "failed",
            reason: fallbackInfo?.reason ?? null,
          });
        } catch {
          // Observability callbacks must never break the fallback stream.
        }
      }
      let emitted = 0;
      let lastEvent = null;
      try {
        while (true) {
          if (callerSignal?.aborted) {
            await cleanup(true);
            return { aborted: true };
          }
          const next = await iterator.next();
          if (callerSignal?.aborted) {
            await cleanup(true);
            return { aborted: true };
          }
          if (next.done) break;
          const raw = next.value;
          if (!raw || typeof raw.type !== "string") continue;
          const event = deepClone(raw);
          output.push(event);
          lastEvent = event;
          emitted += 1;
        }
      } catch (error) {
        await cleanup(false);
        if (callerSignal?.aborted || error?.name === "AbortError") return { aborted: true };
        const errorEvent = createErrorEvent(model, "error", "upstream stream failed");
        output.push(errorEvent);
        output.end(errorEvent.error);
        return { failed: true };
      }
      await cleanup(false);
      if (callerSignal?.aborted || fallbackController.signal.aborted) {
        return { aborted: true };
      }
      if (emitted === 0) {
        const errorEvent = createErrorEvent(model, "error", "upstream stream produced no events");
        output.push(errorEvent);
        output.end(errorEvent.error);
        return { failed: true };
      }
      const finalMessage = lastEvent?.type === "done"
        ? lastEvent.message
        : lastEvent?.type === "error" ? lastEvent.error : undefined;
      return {
        accepted: true,
        finalMessage,
        terminalType: lastEvent?.type === "error" ? "error" : "done",
      };
    }

    (async () => {
      let attempt = 1;
      let reminder = trustedReminder;
      let finishReason = "finished";
      const ensureGateRelease = () => {
        if (!firstRequestGate || typeof firstRequestGate.beforeRelease !== "function") return true;
        let verdict;
        try { verdict = firstRequestGate.beforeRelease({ reviewTurnId }); } catch {
          verdict = { allow: false, reason: "gate_error" };
        }
        if (verdict && verdict.allow === false) {
          finishReason = "gate_blocked";
          const errorEvent = createErrorEvent(model, "error", "first request gate blocked", {
            gate_reason: verdict.reason ?? "first_request_gate_blocked",
          });
          output.push(errorEvent);
          output.end(errorEvent.error);
          return false;
        }
        return true;
      };
      try {
        const gateReady = firstRequestGate && typeof firstRequestGate.beforeAttempt === "function"
          ? firstRequestGate.beforeAttempt({ reviewTurnId })
          : null;
        if (gateReady && gateReady.allow === false) {
          finishReason = "gate_blocked";
          const errorEvent = createErrorEvent(model, "error", "first request gate blocked", {
            gate_reason: gateReady.reason ?? "first_request_gate_blocked",
          });
          output.push(errorEvent);
          output.end(errorEvent.error);
          return;
        }
        while (attempt <= retryBudget + 1) {
          if (callerSignal?.aborted) {
            finishReason = "aborted";
            const errorEvent = createErrorEvent(model, "aborted", "request aborted");
            output.push(errorEvent);
            output.end(errorEvent.error);
            return;
          }
          const result = await runAttempt(attempt, reminder);
          if (result.aborted) {
            finishReason = "aborted";
            const errorEvent = createErrorEvent(model, "aborted", "request aborted");
            output.push(errorEvent);
            output.end(errorEvent.error);
            return;
          }
          if (result.fallback) {
            if (callerSignal?.aborted) {
              finishReason = "aborted";
              const errorEvent = createErrorEvent(model, "aborted", "request aborted");
              output.push(errorEvent);
              output.end(errorEvent.error);
              return;
            }
            if (callerSignal?.aborted) {
              finishReason = "aborted";
              const errorEvent = createErrorEvent(model, "aborted", "request aborted");
              output.push(errorEvent);
              output.end(errorEvent.error);
              return;
            }
            if (firstRequestGate && typeof firstRequestGate.observeEvent === "function") {
              try {
                firstRequestGate.observeEvent("semantic_stream", {
                  action: "fallback",
                  status: "fallback",
                  reason: result.fallback?.reason ?? "fallback",
                  deterministic_fallback: true,
                }, { review_turn_id: reviewTurnId });
              } catch { /* ignore */ }
            }
            if (!ensureGateRelease()) return;
            const fallbackResult = await runFallback(result.fallback);
            if (fallbackResult.aborted) {
              finishReason = "aborted";
              const errorEvent = createErrorEvent(model, "aborted", "request aborted");
              output.push(errorEvent);
              output.end(errorEvent.error);
              return;
            }
            if (fallbackResult.failed) {
              finishReason = "failed";
              return;
            }
            finishReason = fallbackResult.terminalType === "error" ? "error" : "done";
            output.end(fallbackResult.finalMessage);
            return;
          }
          if (result.failed) {
            finishReason = "failed";
            return;
          }
          if (!result.accepted && result.stop) {
            if (!ensureGateRelease()) return;
            finishReason = "stop";
            const errorEvent = supervisorErrorEvent(model, result, result.reason ?? "stop");
            output.push(errorEvent);
            output.end(errorEvent.error);
            return;
          }
          if (!result.accepted && result.retry) {
            if (attempt > retryBudget) {
              if (!ensureGateRelease()) return;
              finishReason = "retry_limit";
              const errorEvent = supervisorErrorEvent(model, result, "correction_limit_exceeded");
              output.push(errorEvent);
              output.end(errorEvent.error);
              return;
            }
            reminder = result.reminder || trustedReminder;
            attempt += 1;
            continue;
          }
          if (!ensureGateRelease()) return;
          for (const event of result.events) output.push(event);
          const terminal = result.events[result.events.length - 1];
          const finalMessage = terminal?.type === "done"
            ? terminal.message
            : terminal?.type === "error" ? terminal.error : undefined;
          finishReason = "done";
          interactionContinues = resultContinuesInteraction(result);
          output.end(finalMessage);
          return;
        }
      } catch (error) {
        finishReason = "error";
        const errorEvent = createErrorEvent(model, "error", "stream wrapper failed");
        output.push(errorEvent);
        output.end(errorEvent.error);
      } finally {
        if (!interactionContinues) finish(finishReason);
      }
    })();

    return output;
  };
}
