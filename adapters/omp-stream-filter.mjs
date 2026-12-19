// Thin OMP host adapter for the shared semantic stream filter core.
// This module owns only OMP-specific normalization and host labeling; it does
// not implement semantic rules, bounded windows, retries, or logging policy.

import { extractCurrentUserRequest } from "./pi-stream-filter.mjs";

export const OMP_STREAM_COORDINATOR_CONTRACT_VERSION = "1.0";
export const OMP_TRUSTED_REMINDER_DEFAULT =
  "The previous attempt was discarded by the output filter. Retry once and comply with the rules.";

function deepClone(value) {
  if (value === undefined) return undefined;
  return structuredClone(value);
}

/**
 * Normalize an OMP provider stream event into the canonical event shape the
 * shared filter understands. OMP 19.7 already emits AssistantMessageEvent
 * values; these guards cover optional/missing fields without weakening the
 * original event payload.
 */
export function normalizeOmpStreamEvent(raw) {
  if (!raw || typeof raw !== "object") return raw;
  const event = deepClone(raw);
  if (event.type === "text_delta" && typeof event.delta !== "string") {
    event.delta = typeof event.text === "string" ? event.text : "";
  }
  if (event.type === "thinking_delta" && typeof event.delta !== "string") {
    event.delta = typeof event.thinking === "string" ? event.thinking : "";
  }
  if (event.type === "toolcall_end" && !event.toolCall && Array.isArray(event.partial?.content)) {
    const index = Number.isInteger(event.contentIndex) ? event.contentIndex : 0;
    const block = event.partial.content[index];
    if (block && typeof block === "object") event.toolCall = deepClone(block);
  }
  if (event.type === "done" && !event.message && event.partial) {
    event.message = deepClone(event.partial);
  }
  if (event.type === "error" && !event.error && event.partial) {
    event.error = deepClone(event.partial);
  }
  return event;
}

export function normalizeOmpUpstreamFactory(upstreamFactory) {
  if (typeof upstreamFactory !== "function") {
    throw new Error("OMP stream filter requires an upstreamFactory function");
  }
  return async function ompUpstreamFactory(model, context, options) {
    const stream = await upstreamFactory(model, context, options);
    if (!stream || typeof stream[Symbol.asyncIterator] !== "function") return stream;
    return (async function* normalizedOmpStream() {
      for await (const event of stream) {
        yield normalizeOmpStreamEvent(event);
      }
    })();
  };
}

export function extractContextFilesFromSystemPrompt(systemPrompt) {
  const raw = Array.isArray(systemPrompt)
    ? systemPrompt.filter((part) => typeof part === "string").join("\n")
    : (typeof systemPrompt === "string" ? systemPrompt : "");
  const blocks = [];
  const rulesPattern = /<repo-rules>([\s\S]*?)<\/repo-rules>/gu;
  let rulesMatch;
  while ((rulesMatch = rulesPattern.exec(raw)) !== null) {
    const body = rulesMatch[1] ?? "";
    const filePattern = /<file path="([^"]+)">([\s\S]*?)<\/file>/gu;
    let fileMatch;
    while ((fileMatch = filePattern.exec(body)) !== null) {
      blocks.push({
        path: fileMatch[1],
        content: fileMatch[2].replace(/^\r?\n/u, "").replace(/\r?\n$/u, ""),
      });
    }
  }
  return blocks;
}

function stableFingerprint(value) {
  const text = String(value ?? "");
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

const OMP_BOUNDARY_PHASES = new Set(["text_end", "thinking_end", "toolcall_end", "done"]);

function requestTextForInput(input = {}, isRetry = false) {
  if (typeof input.request === "string") {
    return extractCurrentUserRequest({ request: input.request }, { isRetry });
  }
  const context = input.context && typeof input.context === "object" ? input.context : {};
  return extractCurrentUserRequest(context, { isRetry });
}

export function normalizeOmpCoordinator(coordinator, { snapshot = null } = {}) {
  if (!coordinator || typeof coordinator.checkCheckpoint !== "function") {
    throw new Error("OMP stream filter requires coordinator.checkCheckpoint");
  }
  let lastKey = null;
  const allowedToolKeys = new Set();
  const scopeKeyOf = (input = {}) => {
    const attempt = Number.isInteger(input.attempt) ? input.attempt : 0;
    const turn = typeof input.reviewTurnId === "string" ? input.reviewTurnId : "";
    const requestHash = typeof input.requestHash === "string" ? input.requestHash : "";
    return `${turn}|${attempt}|${requestHash}`;
  };
  const toolKeyOf = (input = {}) =>
    `${scopeKeyOf(input)}|${stableFingerprint(JSON.stringify(input.toolCall ?? null))}`;
  const checkpointKey = (input = {}) => {
    const material = {
      text: input.text ?? "",
      thinking: input.thinking ?? "",
      toolCalls: input.toolCalls ?? null,
    };
    return `${scopeKeyOf(input)}|${stableFingerprint(JSON.stringify(material))}`;
  };
  const normalized = {
    async checkCheckpoint(input = {}) {
      const phase = String(input.phase ?? "");
      if (!OMP_BOUNDARY_PHASES.has(phase)) {
        return { action: "allow", status: "skipped", reason: "non_boundary_event" };
      }
      const key = checkpointKey(input);
      if (phase === "toolcall_end" && allowedToolKeys.has(toolKeyOf(input))) {
        return { action: "allow", status: "skipped", reason: "preflight_duplicate" };
      }
      if (key === lastKey) {
        return { action: "allow", status: "skipped", reason: "duplicate_boundary" };
      }
      const isRetry = input.isRetry === true ||
        (Number.isInteger(input.attempt) && input.attempt > 1);
      const request = requestTextForInput(input, isRetry);
      const decision = await coordinator.checkCheckpoint({
        ...input,
        host: "omp",
        request,
        ...(snapshot ? { snapshot } : {}),
      });
      if (decision?.action === "allow") lastKey = key;
      return decision;
    },
  };
  if (typeof coordinator.beginInteraction === "function") {
    normalized.beginInteraction = (reviewTurnId) => coordinator.beginInteraction(reviewTurnId);
  }
  if (typeof coordinator.finishInteraction === "function") {
    normalized.finishInteraction = (reviewTurnId, reason) =>
      coordinator.finishInteraction(reviewTurnId, reason);
  }
  if (typeof coordinator.preflightToolCall === "function") {
    normalized.preflightToolCall = async (input = {}) => {
      const key = toolKeyOf(input);
      if (allowedToolKeys.has(key)) {
        return { action: "allow", status: "skipped", reason: "preflight_duplicate" };
      }
      const isRetry = input.isRetry === true ||
        (Number.isInteger(input.attempt) && input.attempt > 1);
      const request = requestTextForInput(input, isRetry);
      const decision = await coordinator.preflightToolCall({
        ...input,
        host: "omp",
        request,
        ...(snapshot ? { snapshot } : {}),
      });
      if (decision?.action === "allow") allowedToolKeys.add(key);
      return decision;
    };
  }
  return normalized;
}

/**
 * Build the OMP host filter by injecting the shared `createStreamFilter`.
 * The shared core remains the sole owner of bounded release/retry behavior.
 */
export function createOmpStreamFilter({
  createStreamFilter,
  upstreamFactory,
  coordinator,
  snapshot = null,
  maxRetries = 1,
  trustedReminder = OMP_TRUSTED_REMINDER_DEFAULT,
  fallback = null,
  gate = null,
} = {}) {
  if (typeof createStreamFilter !== "function") {
    throw new Error("OMP stream filter requires an injected createStreamFilter");
  }
  const filter = createStreamFilter({
    host: "omp",
    contract_version: OMP_STREAM_COORDINATOR_CONTRACT_VERSION,
    upstreamFactory: normalizeOmpUpstreamFactory(upstreamFactory),
    coordinator: normalizeOmpCoordinator(coordinator, { snapshot }),
    maxRetries,
    trustedReminder,
    fallback,
    ...(gate ? { gate } : {}),
  });
  if (typeof filter !== "function") {
    throw new Error("shared createStreamFilter did not return a stream function");
  }
  return filter;
}
