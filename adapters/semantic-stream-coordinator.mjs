// Shared runtime coordinator for dual-end streaming semantic TTSR.
//
// This module is deliberately glue only:
// - structured rule snapshots come from the host's actually loaded
//   `contextFiles` / `resolvedTtsrRules` (plus the official Magpie memory CLI
//   catalog adapter), never a recreated loader;
// - semantic checks come from `src/semantic-rule-matcher.mjs`;
// - this coordinator owns per-interaction isolation, one interaction budget,
//   at most one correction per user interaction, fail-open incomplete/failed
//   results, stale/cancelled result discard, a small circuit breaker and the
//   existing shared-capacity lease gate.
//
// Coordinator contract consumed by the shared `createStreamFilter` adapter:
//   createSemanticStreamCoordinator(options) -> {
//     prepareSnapshot(snapshotInput?) -> Promise<{host,cwd,index,catalog}>
//     checkCheckpoint(checkpoint) -> Promise<Decision>
//     preflightToolCall(toolCheckpoint) -> Promise<Decision>
//     close(reason?) -> void
//     snapshotState() -> diagnostics
//   }
// Decision = {action:"allow", ...} | {action:"retry", reminder, ruleIds}
//          | {action:"stop", reason, ruleIds}
//
// The adapter passes bounded checkpoints with unreleased `text`,
// `approvedText` tail, `scope`, tool name and completed tool arguments.
// Reminders only come from the matcher's verified deterministic reminder; the
// coordinator never forwards the assistant quote, other rules or raw log text.

import { createHash } from "node:crypto";
import {
  buildIndexFromHostSnapshot,
  createSemanticRuleMatcher,
  DEFAULT_CHECK_BUDGET_MS,
} from "../src/semantic-rule-matcher.mjs";
import { createMagpieMemoryCatalogProvider } from "./magpie-memory-catalog.mjs";

export const SEMANTIC_STREAM_COORDINATOR_VERSION = "1.0";
export const DEFAULT_INTERACTION_BUDGET_MS = DEFAULT_CHECK_BUDGET_MS;
export const DEFAULT_MAX_CORRECTIONS = 1;
export const DEFAULT_MAX_CHECKS_PER_INTERACTION = 8;
export const DEFAULT_MAX_CACHE_PER_INTERACTION = 64;
export const DEFAULT_BREAKER_THRESHOLD = 3;
export const DEFAULT_BREAKER_COOLDOWN_MS = 60_000;
export const DEFAULT_MAX_INTERACTIONS = 256;

const BOUNDARY_PHASES = new Set([
  "text_end", "thinking_end", "toolcall_end", "done", "error", "final",
]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeErrorCode(error) {
  if (typeof error?.code === "string" && error.code) return error.code.slice(0, 80);
  if (typeof error?.name === "string" && error.name) return error.name.slice(0, 80);
  return "failed";
}

function safeLog(log, type, payload, meta) {
  try {
    log(type, payload, meta);
  } catch {
    // Logging must never affect stream release.
  }
}

function normalizeScope(value, { preflight = false, phase = "" } = {}) {
  if (typeof value === "string" && value.trim()) return value.trim().toLowerCase();
  if (preflight) return "tool";
  const phaseText = String(phase || "").toLowerCase();
  if (phaseText.includes("thinking")) return "thinking";
  if (phaseText.includes("tool")) return "tool";
  return "text";
}

function reviewTurnKeyOf(checkpoint) {
  const reviewTurnId = checkpoint?.reviewTurnId;
  if (typeof reviewTurnId !== "string" || !reviewTurnId.trim()) return "";
  return `turn:${reviewTurnId.trim()}`;
}

function interactionKeyOf(checkpoint, fallbackSessionId) {
  const context = isObject(checkpoint?.context) ? checkpoint.context : {};
  const promptId = context.promptId ?? checkpoint?.promptId ??
    context.prompt?.id ?? checkpoint?.prompt?.id ?? "";
  const interactionId = context.interactionId ?? checkpoint?.interactionId ?? "";
  if (promptId || interactionId) {
    return `p:${String(promptId ?? "")}|i:${String(interactionId ?? "")}`;
  }
  const requestId = context.requestId ?? checkpoint?.requestId ?? "";
  if (requestId) return `r:${String(requestId)}`;
  const turnId = context.turnId ?? checkpoint?.turnId ?? "";
  if (turnId) return `t:${String(turnId)}`;
  const sessionId = context.sessionId ?? checkpoint?.sessionId ?? fallbackSessionId ?? "default";
  return `s:${String(sessionId)}`;
}

function requestCandidateText(value) {
  if (typeof value === "string") return value.trim() ? value : "";
  if (isObject(value)) {
    const nested = value.text ?? value.content ?? value.prompt ?? "";
    return typeof nested === "string" && nested.trim() ? nested : "";
  }
  return "";
}

function hasExplicitCheckpointRequest(checkpoint) {
  if (!isObject(checkpoint) || !Object.prototype.hasOwnProperty.call(checkpoint, "request")) {
    return false;
  }
  return typeof checkpoint.request === "string" || isObject(checkpoint.request);
}

function requestTextOf(checkpoint) {
  if (hasExplicitCheckpointRequest(checkpoint)) {
    return requestCandidateText(checkpoint.request) || "";
  }
  const context = isObject(checkpoint?.context) ? checkpoint.context : {};
  return requestCandidateText(context.request) ||
    requestCandidateText(context.userRequest) ||
    requestCandidateText(checkpoint?.request) ||
    "";
}

function serializeToolArgs(value) {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function shortHash(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 16);
}

function fragmentSha256(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex");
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

export function snapshotInputFromContext(context = {}) {
  const ctx = isObject(context) ? context : {};
  const explicitFiles = Array.isArray(ctx.contextFiles) ? ctx.contextFiles : null;
  const explicitTtsr = Array.isArray(ctx.resolvedTtsrRules) ? ctx.resolvedTtsrRules : [];
  if (explicitFiles) {
    return {
      cwd: typeof ctx.cwd === "string" ? ctx.cwd : undefined,
      contextFiles: explicitFiles,
      resolvedTtsrRules: explicitTtsr,
      snapshotMeta: {
        origin: "host_structured_context",
        context_files_source: "context.contextFiles",
        context_files_count: explicitFiles.length,
        resolved_ttsr_rules_count: explicitTtsr.length,
      },
    };
  }
  const promptFiles = extractContextFilesFromSystemPrompt(ctx.systemPrompt);
  return {
    cwd: typeof ctx.cwd === "string" ? ctx.cwd : undefined,
    contextFiles: promptFiles,
    resolvedTtsrRules: explicitTtsr,
    snapshotMeta: {
      origin: "context_systemPrompt_repo_rules",
      context_files_source: "context.systemPrompt:<repo-rules>",
      context_files_count: promptFiles.length,
      resolved_ttsr_rules_count: explicitTtsr.length,
    },
  };
}

function decisionAllow(extra = {}) {
  return { action: "allow", ...extra };
}

function outcomeTelemetry(outcome) {
  if (!isObject(outcome)) return {};
  return {
    catalog_hash: outcome.catalog_hash ?? null,
    eligible_count: outcome.eligible_count ?? 0,
    interruptible_count: outcome.interruptible_count ?? 0,
    pages_total: outcome.pages_total ?? 0,
    pages_checked: outcome.pages_checked ?? 0,
    remaining_rules: outcome.remaining_rules ?? 0,
    planned_rule_count: outcome.planned_rule_count ?? 0,
    attempted_rule_count: outcome.attempted_rule_count ?? 0,
    planned_pages: outcome.planned_pages ?? 0,
    attempted_pages: outcome.attempted_pages ?? 0,
    contracted_count: outcome.contracted_count ?? 0,
    recall_only_count: outcome.recall_only_count ?? 0,
    contract_rejected_count: outcome.contract_rejected_count ?? 0,
    contract_unknown_count: outcome.contract_unknown_count ?? 0,
    recall_candidate_count: outcome.recall_candidate_count ?? 0,
    recall_only_candidate_count: outcome.recall_only_candidate_count ?? 0,
    recall_only_candidate_hashes: Array.isArray(outcome.recall_only_candidate_hashes)
      ? outcome.recall_only_candidate_hashes : [],
    rule_contract_hash: outcome.rule_contract_hash ?? null,
    vacuum_kind: outcome.vacuum_kind ?? null,
    plan_complete: outcome.plan_complete === true,
    attempted_complete: outcome.attempted_complete === true,
    incomplete: outcome.incomplete === true || outcome.status === "incomplete",
    model_calls: outcome.model_calls ?? 0,
    latency_ms: outcome.latency_ms ?? 0,
    error_code: outcome.error_code ?? null,
    deterministic_coverage: outcome.deterministic_coverage ?? null,
    deterministic_covered_count: outcome.deterministic_covered_count ?? 0,
    deterministic_uncovered_count: outcome.deterministic_uncovered_count ?? 0,
    deterministic_uncovered_rule_ids: Array.isArray(outcome.deterministic_uncovered_rule_ids)
      ? outcome.deterministic_uncovered_rule_ids : [],
    deterministic_check_failed: outcome.deterministic_check_failed === true,
    deterministic_only: outcome.deterministic_only === true,
    deterministic_fallback: outcome.deterministic_fallback === true,
    deterministic_source: outcome.deterministic_source ?? null,
    unstructured_prose_policy: outcome.unstructured_prose_policy ?? null,
    unstructured_unverified: outcome.unstructured_unverified === true,
    pilot_fallback_allowed: outcome.pilot_fallback_allowed === true,
  };
}

function confirmedCandidateIdOf(outcome) {
  const violation = isObject(outcome?.violation) ? outcome.violation : null;
  const top = typeof outcome?.confirmed_candidate_id === "string"
    ? outcome.confirmed_candidate_id : "";
  const nested = typeof violation?.candidateId === "string"
    ? violation.candidateId : "";
  if (top && nested && top !== nested) return null;
  const candidateId = top || nested;
  if (!candidateId) return null;
  return /^.+?#\d+$/u.test(candidateId) ? candidateId : null;
}

function semanticToolCorrectionSource(outcome, scope, baseLog = {}) {
  if ((scope ?? outcome?.scope) !== "tool") return null;
  if (outcome?.reason === "deterministic_contract_violation" ||
      outcome?.deterministic_source === "contract") {
    return "deterministic_contract_violation";
  }
  if (outcome?.semantic_adjudicated !== true) return null;
  if (outcome?.reason !== "semantic_violation_detected") return null;
  if (baseLog?.deterministic_precheck === true ||
      baseLog?.deterministic_fallback === true) {
    return null;
  }
  return "semantic_tool_violation";
}

function dshPerCallSemanticToolViolation({
  hostName, meta, scope, phase, preflight, correctionSource, toolCallId,
}) {
  if (hostName !== "dsh" && meta?.host !== "dsh") return false;
  if (scope !== "tool" || !correctionSource) return false;
  if (!preflight && String(phase ?? "").toLowerCase() !== "toolcall_end") return false;
  return typeof toolCallId === "string" && toolCallId.trim() !== "";
}

export function createSemanticStreamCoordinator(options = {}) {
  const {
    host = "unknown",
    sessionId = "session.unknown",
    cwd = process.cwd(),
    matcher = null,
    matcherDefaults = {},
    ruleContracts = undefined,
    buildIndex = buildIndexFromHostSnapshot,
    memoryCatalogProvider = undefined,
    migrateSnapshot = null,
    migration = null,
    budgetMs = undefined,
    maxCorrections = DEFAULT_MAX_CORRECTIONS,
    breakerThreshold = DEFAULT_BREAKER_THRESHOLD,
    breakerCooldownMs = DEFAULT_BREAKER_COOLDOWN_MS,
    capacity = null,
    capacityKey = undefined,
    now = Date.now,
    log = () => {},
    maxInteractions = DEFAULT_MAX_INTERACTIONS,
    maxChecksPerInteraction = DEFAULT_MAX_CHECKS_PER_INTERACTION,
    maxCachePerInteraction = DEFAULT_MAX_CACHE_PER_INTERACTION,
    gatewayFactory = undefined,
    unstructuredProsePolicy = "fail_closed",
    pilotFallback = false,
  } = options;

  const clock = typeof now === "function" ? now : Date.now;
  const resolvedBudgetMs = Number.isFinite(budgetMs) && budgetMs > 0
    ? Math.floor(budgetMs) : DEFAULT_INTERACTION_BUDGET_MS;
  const correctionLimit = Number.isFinite(maxCorrections) && maxCorrections >= 0
    ? Math.floor(maxCorrections) : DEFAULT_MAX_CORRECTIONS;
  const maxInteractionStates = Number.isFinite(maxInteractions) && maxInteractions >= 1
    ? Math.floor(maxInteractions) : DEFAULT_MAX_INTERACTIONS;
  const checksPerInteractionLimit = Number.isFinite(maxChecksPerInteraction) &&
    maxChecksPerInteraction >= 1
    ? Math.floor(maxChecksPerInteraction) : DEFAULT_MAX_CHECKS_PER_INTERACTION;
  const cachePerInteractionLimit = Number.isFinite(maxCachePerInteraction) &&
    maxCachePerInteraction >= 1
    ? Math.floor(maxCachePerInteraction) : DEFAULT_MAX_CACHE_PER_INTERACTION;
  const migrator = typeof migrateSnapshot === "function"
    ? migrateSnapshot : (typeof migration === "function" ? migration : null);
  const catalogProvider = memoryCatalogProvider === undefined
    ? createMagpieMemoryCatalogProvider({ host, cwd })
    : memoryCatalogProvider;
  const normalizedProsePolicy = String(unstructuredProsePolicy ?? "").trim().toLowerCase() === "degrade"
    ? "degrade" : "fail_closed";
  const allowPilotFallback = pilotFallback === true;

  let matcherCheck;
  let matcherDeterministicCheck = null;
  if (typeof matcher === "function") {
    matcherCheck = (checkOptions) => matcher(checkOptions);
    if (typeof matcher.checkDeterministic === "function") {
      matcherDeterministicCheck = (checkOptions) => matcher.checkDeterministic(checkOptions);
    }
  } else if (matcher && typeof matcher.check === "function") {
    matcherCheck = (checkOptions) => matcher.check(checkOptions);
    if (typeof matcher.checkDeterministic === "function") {
      matcherDeterministicCheck = (checkOptions) => matcher.checkDeterministic(checkOptions);
    }
  } else {
    const defaults = { host, cwd, ...matcherDefaults };
    if (ruleContracts !== undefined) defaults.ruleContracts = ruleContracts;
    if (gatewayFactory !== undefined && defaults.gatewayFactory === undefined) {
      defaults.gatewayFactory = gatewayFactory;
    }
    const builtMatcher = createSemanticRuleMatcher(defaults);
    matcherCheck = (checkOptions) => builtMatcher.check(checkOptions);
    matcherDeterministicCheck = (checkOptions) => builtMatcher.checkDeterministic(checkOptions);
  }

  const breaker = {
    state: "closed",
    failures: 0,
    openedAt: null,
    threshold: Math.max(1, Math.floor(Number.isFinite(breakerThreshold) ? breakerThreshold : DEFAULT_BREAKER_THRESHOLD)),
    cooldownMs: Math.max(0, Math.floor(Number.isFinite(breakerCooldownMs) ? breakerCooldownMs : DEFAULT_BREAKER_COOLDOWN_MS)),
  };

  function breakerAllows() {
    if (breaker.state !== "open") return true;
    const elapsed = clock() - (breaker.openedAt ?? 0);
    if (elapsed < breaker.cooldownMs) return false;
    breaker.state = "half-open";
    return true;
  }

  function breakerSuccess() {
    breaker.state = "closed";
    breaker.failures = 0;
    breaker.openedAt = null;
  }

  function breakerFailure() {
    breaker.failures += 1;
    if (breaker.state === "half-open" || breaker.failures >= breaker.threshold) {
      breaker.state = "open";
      breaker.openedAt = clock();
    }
  }

  const interactions = new Map();
  const activeTurns = new Set();
  const snapshots = new Map();
  let inlineSnapshotCache = new WeakMap();
  const systemPromptSnapshots = new Map();
  let latestSnapshot = null;
  let closed = false;
  // DSH trusted TTSR parity state. It is deliberately isolated from the
  // generic OMP/Pi path so adding native repeat semantics cannot change them.
  const dshRuleDeliveries = new Map();
  const dshReviewTurnNumbers = new Map();
  let dshTurnCounter = 0;

  function dshTurnNumberFor(key) {
    const normalized = typeof key === "string" && key ? key : `interaction:${dshTurnCounter + 1}`;
    let number = dshReviewTurnNumbers.get(normalized);
    if (!number) {
      number = ++dshTurnCounter;
      dshReviewTurnNumbers.set(normalized, number);
      while (dshReviewTurnNumbers.size > 512) {
        dshReviewTurnNumbers.delete(dshReviewTurnNumbers.keys().next().value);
      }
    }
    return number;
  }

  function stateFor(key) {
    let state = interactions.get(key);
    if (!state) {
      const startedAt = clock();
      state = {
        key,
        startedAt,
        deadlineAt: startedAt + resolvedBudgetMs,
        corrections: 0,
        stopped: false,
        seq: 0,
        checks: 0,
        cache: new Map(),
        request: "",
        lastOutcome: null,
        finished: false,
      };
      interactions.set(key, state);
      while (interactions.size > maxInteractionStates) {
        const oldestKey = interactions.keys().next().value;
        if (oldestKey === key) break;
        const oldest = interactions.get(oldestKey);
        if (oldest) {
          oldest.finished = true;
          oldest.seq += 1;
        }
        activeTurns.delete(oldestKey);
        interactions.delete(oldestKey);
      }
    }
    return state;
  }

  function remember(state, cacheKey, entry) {
    state.cache.set(cacheKey, entry);
    while (state.cache.size > cachePerInteractionLimit) {
      state.cache.delete(state.cache.keys().next().value);
    }
  }

  function cancelledDecision(reason, interactionKey) {
    return decisionAllow({ status: "cancelled", reason, interactionKey });
  }

  function handleViolationOutcome(outcome, {
    state, cacheKey, text, baseLog, meta, cacheable = true,
    toolCallId = "", scope = undefined, phase = undefined, preflight = false,
  }) {
    const violation = isObject(outcome.violation) ? outcome.violation : null;
    const ruleIds = violation && typeof violation.ruleId === "string" && violation.ruleId
      ? [violation.ruleId] : [];
    if (!violation || !violation.ruleId) {
      breakerFailure();
      baseLog.breaker_state = breaker.state;
      safeLog(log, "semantic_stream", {
        ...baseLog, action: "allow", status: "invalid",
        reason: "violation_missing_rule_id",
      }, meta);
      return decisionAllow({
        status: "invalid",
        reason: "violation_missing_rule_id",
        breaker_state: breaker.state,
        interactionKey: state.key,
      });
    }
    breakerSuccess();
    baseLog.breaker_state = breaker.state;
    baseLog.rule_ids = ruleIds;
    if ((host === "dsh" || meta?.host === "dsh") && violation.ttsrRule === true) {
      const rawMode = String(violation.repeatMode ?? "once").trim().toLowerCase();
      const repeatMode = ["once", "after-gap", "always"].includes(rawMode) ? rawMode : "once";
      const rawGap = Number(violation.repeatGap);
      const repeatGap = Number.isFinite(rawGap) && rawGap >= 1 ? Math.floor(rawGap) : 10;
      // DSH tool-scope deterministic TTSR violations are correctable: hand the
      // pending tool call to tools/pre-execute as a denial receipt carrying the
      // trusted reminder, so the host returns an isError tool result and the
      // model can revise. Only text/thinking deterministic violations keep the
      // terminal stop path. Tool-scope denials deliberately do not go through
      // the once/after-gap repeat-suppression map: a violating tool call must be
      // denied every time, never allowed on a second attempt.
      const deterministicScope = scope ?? baseLog?.scope ?? outcome.scope;
      // Turn-final deterministic TTSR violations (finalOnly) are adjudicated
      // once, at the stream-end checkpoint, so a correction round can produce
      // the same bare intent sentence and end the turn again. Those turn-final
      // violations must never be repeat-suppressed: bypass dshRuleDeliveries.
      // The plugin correction cap bounds the retry loop.
      const turnFinalDeterministic = deterministicScope === "text" &&
        (phase === "done" || baseLog?.is_final === true);
      if (deterministicScope === "tool") {
        const confirmedToolCandidateId = confirmedCandidateIdOf(outcome);
        safeLog(log, "semantic_stream", {
          ...baseLog,
          ...(confirmedToolCandidateId ? { confirmed_candidate_id: confirmedToolCandidateId } : {}),
          action: "retry",
          status: "violation",
          reason: `deterministic_ttsr_condition_violation(${ruleIds.join(",")})`,
          correction_source: "deterministic_ttsr_violation",
          repeat_mode: repeatMode,
          repeat_gap: repeatGap,
          rule_ids: ruleIds,
        }, meta);
        return {
          action: "retry",
          reason: `deterministic_ttsr_condition_violation(${ruleIds.join(",")})`,
          reminder: typeof outcome.reminder === "string" ? outcome.reminder : "",
          ruleIds,
          correction_source: "deterministic_ttsr_violation",
          deterministic_fallback: true,
          deterministic_precheck: baseLog?.deterministic_precheck === true,
          ...(confirmedToolCandidateId ? { confirmed_candidate_id: confirmedToolCandidateId } : {}),
          fragment_sha256: fragmentSha256(text),
        };
      }
      const reviewRaw = typeof meta?.review_turn_id === "string" && meta.review_turn_id
        ? meta.review_turn_id : null;
      const reviewKey = reviewRaw
        ? (reviewRaw.startsWith("turn:") ? reviewRaw : `turn:${reviewRaw}`)
        : (meta?.interaction_key ?? state.key);
      const turnNumber = dshTurnNumberFor(reviewKey);
      const deliveryKey = `${meta?.rule_session_id ?? meta?.session_id ?? sessionId}:${violation.ruleId}`;
      const prior = dshRuleDeliveries.get(deliveryKey);
      let eligible = true;
      // A turn-final violation must stop this turn even when the same rule
      // already delivered a correction in this session.
      if (turnFinalDeterministic) eligible = true;
      else if (prior) {
        if (repeatMode === "once") eligible = false;
        else if (repeatMode === "always") eligible = turnNumber - prior.turn >= 1;
        else eligible = turnNumber - prior.turn >= repeatGap;
      }
      if (!eligible) {
        safeLog(log, "semantic_stream", {
          ...baseLog,
          action: "allow",
          status: "clean",
          reason: "dsh_repeat_suppressed",
          repeat_mode: repeatMode,
          repeat_gap: repeatGap,
          rule_ids: ruleIds,
        }, meta);
        return decisionAllow({
          status: "clean",
          reason: "dsh_repeat_suppressed",
          interactionKey: state.key,
          repeat_mode: repeatMode,
          rule_ids: ruleIds,
        });
      }
      dshRuleDeliveries.set(deliveryKey, { turn: turnNumber, mode: repeatMode });
      while (dshRuleDeliveries.size > 512) {
        dshRuleDeliveries.delete(dshRuleDeliveries.keys().next().value);
      }
      const confirmedCandidateId = confirmedCandidateIdOf(outcome);
      const stopReason = `deterministic_ttsr_condition_violation(${ruleIds.join(",")})`;
      safeLog(log, "semantic_stream", {
        ...baseLog,
        ...(confirmedCandidateId ? { confirmed_candidate_id: confirmedCandidateId } : {}),
        action: "stop",
        status: "violation",
        reason: stopReason,
        repeat_mode: repeatMode,
        repeat_gap: repeatGap,
        rule_ids: ruleIds,
      }, meta);
      return {
        action: "stop",
        reason: stopReason,
        reminder: typeof outcome.reminder === "string" ? outcome.reminder : "",
        ruleIds,
        ...(confirmedCandidateId ? { confirmed_candidate_id: confirmedCandidateId } : {}),
        fragment_sha256: fragmentSha256(text),
      };
    }
    const reminder = typeof outcome.reminder === "string" ? outcome.reminder : "";
    const confirmedCandidateId = confirmedCandidateIdOf(outcome);
    const confirmedFields = confirmedCandidateId
      ? { confirmed_candidate_id: confirmedCandidateId } : {};
    const violationScope = scope ?? baseLog.scope ?? outcome.scope;
    const correctionSource = semanticToolCorrectionSource(
      outcome, violationScope, baseLog,
    );
    const correctionFields = correctionSource
      ? { correction_source: correctionSource } : {};
    const perCallToolViolation = dshPerCallSemanticToolViolation({
      hostName: host,
      meta,
      scope: violationScope,
      phase: phase ?? baseLog.phase,
      preflight,
      correctionSource,
      toolCallId,
    });
    if (cacheable) {
      remember(state, cacheKey, {
        kind: "violation",
        reminder,
        ruleIds: [...ruleIds],
        ...(confirmedCandidateId ? { confirmedCandidateId } : {}),
        ...(correctionSource ? { correctionSource } : {}),
      });
    }
    if (state.stopped || (!perCallToolViolation && state.corrections >= correctionLimit)) {
      state.stopped = true;
      state.lastOutcome = "stop";
      safeLog(log, "semantic_stream", {
        ...baseLog,
        ...confirmedFields,
        action: "stop",
        status: "violation",
        reason: "correction_limit_exceeded",
        correction_count: state.corrections,
      }, meta);
      return {
        action: "stop",
        reason: "correction_limit_exceeded",
        ruleIds,
        fragment_sha256: fragmentSha256(text),
        ...confirmedFields,
      };
    }
    if (!perCallToolViolation) state.corrections += 1;
    state.lastOutcome = "retry";
    safeLog(log, "semantic_stream", {
      ...baseLog,
      ...confirmedFields,
      action: "retry",
      status: "violation",
      reason: outcome.reason ?? "violation_detected",
      correction_count: state.corrections,
    }, meta);
    return {
      action: "retry",
      reminder,
      ruleIds,
      fragment_sha256: fragmentSha256(text),
      ...confirmedFields,
      ...correctionFields,
    };
  }

  async function applyDeterministicFallback({
    state, checkOptionsBase, interactionKey, callSeq, signal, diagnostics, meta,
    text, cacheKey, failureOutcome, failureLog = {},
  }) {
    const outerCancelledReason = () => signal?.aborted
      ? "aborted"
      : (state.finished ? "interaction_finished"
        : (callSeq !== state.seq ? "context_changed" : null));

    const cancelledReason = outerCancelledReason();
    if (cancelledReason) {
      safeLog(log, "semantic_stream", {
        ...diagnostics, ...failureLog, ...outcomeTelemetry(failureOutcome),
        action: "allow", status: "cancelled", reason: cancelledReason,
      }, meta);
      return cancelledDecision(cancelledReason, interactionKey);
    }

    if (!matcherDeterministicCheck) {
      const status = failureOutcome?.status ?? "incomplete";
      const reason = failureOutcome?.reason ?? status;
      const incomplete = failureOutcome?.incomplete === true || status === "incomplete";
      state.lastOutcome = status;
      safeLog(log, "semantic_stream", {
        ...diagnostics, ...outcomeTelemetry(failureOutcome), ...failureLog,
        action: "allow", status, reason, incomplete,
        deterministic_fallback: false,
        deterministic_evaluator_available: false,
        unstructured_prose_policy: normalizedProsePolicy,
        breaker_state: breaker.state,
      }, meta);
      return decisionAllow({
        status,
        reason,
        incomplete,
        error_code: failureOutcome?.error_code ?? null,
        deterministic_fallback: false,
        deterministic_evaluator_available: false,
        unstructured_prose_policy: normalizedProsePolicy,
        breaker_state: breaker.state,
        interactionKey,
      });
    }

    let deterministicOutcome;
    try {
      deterministicOutcome = await matcherDeterministicCheck({
        ...checkOptionsBase,
        deterministicOnly: true,
        deadlineAt: Infinity,
        budgetMs: Infinity,
        signal: signal ?? undefined,
        isStale: () => Boolean(signal?.aborted) ||
          callSeq !== state.seq || state.finished,
        gateway: undefined,
        gatewayFactory: undefined,
      });
    } catch (error) {
      deterministicOutcome = {
        status: "failed",
        reason: "deterministic_failed",
        error_code: safeErrorCode(error),
        deterministic_only: true,
      };
    }

    const lateCancelledReason = outerCancelledReason();
    if (lateCancelledReason) {
      safeLog(log, "semantic_stream", {
        ...diagnostics, ...failureLog, ...outcomeTelemetry(deterministicOutcome),
        action: "allow", status: "cancelled", reason: lateCancelledReason,
      }, meta);
      return cancelledDecision(lateCancelledReason, interactionKey);
    }

    const deterministicTelemetry = outcomeTelemetry(deterministicOutcome);
    const deterministicFieldEntries = Object.fromEntries(
      Object.entries(deterministicTelemetry).filter(([key]) =>
        key.startsWith("deterministic_") || key === "unstructured_unverified" ||
        key === "pilot_fallback_allowed"));
    const baseLog = {
      ...diagnostics,
      ...deterministicTelemetry,
      ...failureLog,
      ...deterministicFieldEntries,
      original_status: failureOutcome?.status ?? null,
      original_reason: failureOutcome?.reason ?? null,
      deterministic_fallback: true,
      unstructured_prose_policy: normalizedProsePolicy,
      ...(allowPilotFallback ? { pilot_fallback_allowed: true } : {}),
    };

    if (isObject(deterministicOutcome) && deterministicOutcome.status === "violation") {
      const base = {
        ...baseLog,
        scope: deterministicOutcome.scope ?? diagnostics.scope,
        phase: diagnostics.phase,
        is_final: diagnostics.is_final,
        breaker_state: breaker.state,
      };
      return handleViolationOutcome(deterministicOutcome, {
        state, cacheKey, text, baseLog: base, meta, cacheable: false,
      });
    }

    const uncoveredCount = Number.isFinite(deterministicOutcome?.deterministic_uncovered_count)
      ? Math.max(0, Math.floor(deterministicOutcome.deterministic_uncovered_count))
      : null;
    const uncoveredIds = Array.isArray(deterministicOutcome?.deterministic_uncovered_rule_ids)
      ? deterministicOutcome.deterministic_uncovered_rule_ids
        .filter((id) => typeof id === "string" && id).slice(0, 16)
      : [];
    const deterministicClean = deterministicOutcome?.status === "clean" && uncoveredCount === 0;

    if (deterministicClean) {
      breakerSuccess();
      state.lastOutcome = "clean";
      safeLog(log, "semantic_stream", {
        ...baseLog,
        action: "allow",
        status: "clean",
        reason: "deterministic_fallback_clean",
        unstructured_unverified: false,
        breaker_state: breaker.state,
      }, meta);
      return decisionAllow({
        status: "clean",
        reason: "deterministic_fallback_clean",
        incomplete: false,
        deterministic_fallback: true,
        deterministic_only: true,
        deterministic_covered_count: Number.isFinite(deterministicOutcome?.deterministic_covered_count)
          ? Math.max(0, Math.floor(deterministicOutcome.deterministic_covered_count)) : 0,
        unstructured_prose_policy: normalizedProsePolicy,
        unstructured_unverified: false,
        breaker_state: breaker.state,
        interactionKey,
      });
    }

    if (normalizedProsePolicy === "degrade") {
      const status = failureOutcome?.status ?? deterministicOutcome?.status ?? "incomplete";
      const reason = failureOutcome?.reason ?? deterministicOutcome?.reason ?? status;
      const incomplete = failureOutcome?.incomplete === true || status === "incomplete";
      state.lastOutcome = status;
      safeLog(log, "semantic_stream", {
        ...baseLog,
        action: "allow",
        status,
        reason,
        incomplete,
        error_code: failureOutcome?.error_code ?? null,
        unstructured_unverified: true,
        breaker_state: breaker.state,
      }, meta);
      return decisionAllow({
        status,
        reason,
        incomplete,
        error_code: failureOutcome?.error_code ?? null,
        deterministic_fallback: true,
        deterministic_only: true,
        unstructured_prose_policy: "degrade",
        unstructured_unverified: true,
        ...(allowPilotFallback ? { pilot_fallback_allowed: true } : {}),
        breaker_state: breaker.state,
        interactionKey,
      });
    }

    state.stopped = true;
    state.lastOutcome = "stop";
    safeLog(log, "semantic_stream", {
      ...baseLog,
      action: "stop",
      status: "incomplete",
      reason: "unstructured_rules_unverified",
      incomplete: true,
      error_code: failureOutcome?.error_code ?? "unstructured_rules_unverified",
      rule_ids: uncoveredIds,
      unstructured_unverified: true,
      breaker_state: breaker.state,
    }, meta);
    return {
      action: "stop",
      reason: "unstructured_rules_unverified",
      ruleIds: uncoveredIds,
      status: "incomplete",
      incomplete: true,
      error_code: failureOutcome?.error_code ?? "unstructured_rules_unverified",
      deterministic_fallback: true,
      deterministic_only: true,
      unstructured_prose_policy: "fail_closed",
      unstructured_unverified: true,
      fragment_sha256: fragmentSha256(text),
      ...(allowPilotFallback ? { pilot_fallback_allowed: true } : {}),
    };
  }

  function buildSnapshot(raw, snapshotHost, snapshotCwd) {
    const built = buildIndex({ ...raw, host: snapshotHost, cwd: snapshotCwd });
    if (!built || !built.index) {
      throw new Error("semantic stream coordinator snapshot did not produce an index");
    }
    return {
      host: snapshotHost,
      cwd: snapshotCwd,
      index: built.index,
      catalog: built.catalog ?? null,
      preparedAt: clock(),
    };
  }

  async function prepareSnapshot(input = {}) {
    const snapshotHost = input.host ?? host;
    const snapshotCwd = input.cwd ?? cwd;
    if (input.index) {
      const snapshot = {
        host: snapshotHost,
        cwd: snapshotCwd,
        index: input.index,
        catalog: input.catalog ?? null,
        preparedAt: clock(),
      };
      snapshots.set(String(snapshotHost), snapshot);
      latestSnapshot = snapshot;
      return snapshot;
    }
    const contextInput = isObject(input.context) ? input.context : {};
    const raw = {
      host: snapshotHost,
      cwd: snapshotCwd,
      contextFiles: input.contextFiles ?? contextInput.contextFiles ?? [],
      resolvedTtsrRules: input.resolvedTtsrRules ?? contextInput.resolvedTtsrRules ?? [],
      publishedMemoryEntries: input.publishedMemoryEntries ?? contextInput.publishedMemoryEntries ?? [],
      extraEntries: input.extraEntries ?? contextInput.extraEntries ?? [],
      snapshotMeta: input.snapshotMeta ?? contextInput.snapshotMeta ?? {},
      preservePublishedEntry: input.preservePublishedEntry ??
        contextInput.preservePublishedEntry ?? null,
    };
    const explicitMemoryCatalog = Object.hasOwn(input, "memoryCatalog") ||
      Object.hasOwn(contextInput, "memoryCatalog");
    let memoryCatalog = input.memoryCatalog ?? contextInput.memoryCatalog ?? null;
    if (!explicitMemoryCatalog && memoryCatalog === null && typeof catalogProvider === "function" &&
        input.includeMemoryCatalog !== false) {
      try {
        memoryCatalog = await catalogProvider(snapshotHost, {
          cwd: snapshotCwd,
          signal: input.signal,
          deadlineAt: input.deadlineAt,
          interactionId: input.interactionId,
          promptId: input.promptId,
          turnId: input.turnId,
          requestId: input.requestId,
        });
      } catch {
        memoryCatalog = null;
      }
    }
    const candidate = { ...raw, memoryCatalog };
    const migrated = migrator
      ? await migrator(candidate, {
        host: snapshotHost,
        cwd: snapshotCwd,
        signal: input.signal,
        deadlineAt: input.deadlineAt,
      })
      : candidate;
    const buildInput = isObject(migrated) ? migrated : candidate;
    let snapshot;
    if (buildInput.index) {
      snapshot = {
        host: snapshotHost,
        cwd: snapshotCwd,
        index: buildInput.index,
        catalog: buildInput.catalog ?? null,
        preparedAt: clock(),
      };
    } else {
      snapshot = buildSnapshot(buildInput, snapshotHost, snapshotCwd);
    }
    snapshots.set(String(snapshotHost), snapshot);
    latestSnapshot = snapshot;
    return snapshot;
  }

  function inlineSnapshot(raw, snapshotHost, snapshotCwd, cacheOwner) {
    if (raw.index) {
      return {
        host: snapshotHost,
        cwd: snapshotCwd,
        index: raw.index,
        catalog: raw.catalog ?? null,
      };
    }
    if (cacheOwner && typeof cacheOwner === "object") {
      const cached = inlineSnapshotCache.get(cacheOwner);
      if (cached && cached.raw === raw) return cached.snapshot;
    }
    const snapshot = buildSnapshot(raw, snapshotHost, snapshotCwd);
    if (cacheOwner && typeof cacheOwner === "object") {
      inlineSnapshotCache.set(cacheOwner, { raw, snapshot });
    }
    return snapshot;
  }

  function resolveSnapshot(checkpoint, context, hostName) {
    const inline = checkpoint.snapshot ?? checkpoint.hostSnapshot ??
      context.hostSnapshot ?? context.snapshot ?? context.injectedSnapshot ?? null;
    if (isObject(inline)) {
      return inlineSnapshot(inline, hostName, inline.cwd ?? context.cwd ?? cwd, inline);
    }
    const hasExplicitStructured = Array.isArray(context.contextFiles) ||
      Array.isArray(context.resolvedTtsrRules) ||
      isObject(context.memoryCatalog);
    if (hasExplicitStructured) {
      const raw = {
        host: hostName,
        cwd: context.cwd ?? cwd,
        contextFiles: context.contextFiles ?? [],
        resolvedTtsrRules: context.resolvedTtsrRules ?? [],
        publishedMemoryEntries: context.publishedMemoryEntries ?? [],
        extraEntries: context.extraEntries ?? [],
        snapshotMeta: context.snapshotMeta ?? {},
        memoryCatalog: context.memoryCatalog ?? null,
      };
      return inlineSnapshot(raw, hostName, raw.cwd, context);
    }
    if (context.systemPrompt !== undefined) {
      const promptInput = snapshotInputFromContext(context);
      const hasRules = promptInput.contextFiles.length > 0 ||
        promptInput.resolvedTtsrRules.length > 0 || isObject(context.memoryCatalog);
      if (hasRules) {
        const cacheKey = shortHash(JSON.stringify([
          String(context.systemPrompt),
          context.resolvedTtsrRules ?? [],
        ]));
        const cached = systemPromptSnapshots.get(cacheKey);
        if (cached) return cached;
        const raw = {
          host: hostName,
          cwd: promptInput.cwd ?? cwd,
          contextFiles: promptInput.contextFiles,
          resolvedTtsrRules: promptInput.resolvedTtsrRules,
          publishedMemoryEntries: context.publishedMemoryEntries ?? [],
          extraEntries: context.extraEntries ?? [],
          snapshotMeta: promptInput.snapshotMeta,
          memoryCatalog: context.memoryCatalog ?? null,
        };
        const snapshot = buildSnapshot(raw, hostName, raw.cwd);
        systemPromptSnapshots.set(cacheKey, snapshot);
        if (systemPromptSnapshots.size > 32) {
          systemPromptSnapshots.delete(systemPromptSnapshots.keys().next().value);
        }
        return snapshot;
      }
    }
    return snapshots.get(String(hostName)) ?? latestSnapshot ?? null;
  }

  async function evaluate(checkpoint, { preflight = false } = {}) {
    if (!isObject(checkpoint)) {
      return decisionAllow({ status: "invalid", reason: "invalid_checkpoint" });
    }
    if (closed) {
      return decisionAllow({ status: "cancelled", reason: "coordinator_closed" });
    }
    const context = isObject(checkpoint.context) ? checkpoint.context : {};
    const hostName = checkpoint.host ?? context.host ?? host;
    const signal = checkpoint.signal ?? context.signal ?? null;
    const reviewTurnId = typeof checkpoint.reviewTurnId === "string" && checkpoint.reviewTurnId.trim()
      ? checkpoint.reviewTurnId.trim() : null;
    const interactionKey = reviewTurnKeyOf(checkpoint) || interactionKeyOf(checkpoint, sessionId);
    if (reviewTurnId && !activeTurns.has(interactionKey)) {
      return decisionAllow({
        status: "cancelled",
        reason: "interaction_finished",
        interactionKey,
      });
    }
    const rawPhase = checkpoint.phase ?? checkpoint.event?.type;
    if (!preflight && checkpoint.isFinal !== true && typeof rawPhase === "string" &&
        rawPhase && !BOUNDARY_PHASES.has(rawPhase.toLowerCase())) {
      return decisionAllow({ status: "skipped", reason: "non_boundary_phase" });
    }
    const phase = rawPhase ?? (preflight ? "toolcall_end" : "checkpoint");
    const scope = normalizeScope(checkpoint.scope ?? context.scope, { preflight, phase });
    const promptId = context.promptId ?? checkpoint.promptId ?? null;
    const interactionId = context.interactionId ?? checkpoint.interactionId ?? null;
    const turnId = context.turnId ?? checkpoint.turnId ?? null;
    const requestId = context.requestId ?? checkpoint.requestId ?? null;
    const attempt = Number.isInteger(checkpoint.attempt) && checkpoint.attempt > 0
      ? checkpoint.attempt
      : (checkpoint.isRetry === true ? 2 : 1);
    const requestHash = typeof checkpoint.requestHash === "string" && checkpoint.requestHash
      ? checkpoint.requestHash : null;
    const isRetryAttempt = checkpoint.isRetry === true ||
      (Number.isFinite(checkpoint.attempt) && checkpoint.attempt > 1);
    const meta = {
      host: hostName,
      session_id: sessionId,
      interaction_key: interactionKey,
      review_turn_id: reviewTurnId,
      ...(hostName === "dsh"
        ? { rule_session_id: context.sessionId ?? context.sessionID ?? sessionId }
        : {}),
      attempt,
      is_retry: isRetryAttempt,
      stage: preflight ? "preflight" : "check",
      request_hash: requestHash,
      prompt_id: promptId,
      interaction_id: interactionId,
      turn_id: turnId,
      request_id: requestId,
    };

    const state = stateFor(interactionKey);
    if (state.finished) {
      return decisionAllow({
        status: "cancelled",
        reason: "interaction_finished",
        interactionKey,
      });
    }
    if (checkpoint.deadlineAt !== undefined && Number.isFinite(checkpoint.deadlineAt) &&
        checkpoint.deadlineAt < state.deadlineAt) {
      state.deadlineAt = Math.floor(checkpoint.deadlineAt);
    }
    if (context.deadlineAt !== undefined && Number.isFinite(context.deadlineAt) &&
        context.deadlineAt < state.deadlineAt) {
      state.deadlineAt = Math.floor(context.deadlineAt);
    }
    const explicitCheckpointRequest = hasExplicitCheckpointRequest(checkpoint);
    const requestText = requestTextOf(checkpoint);
    if (explicitCheckpointRequest || requestText) state.request = requestText;
    const effectiveRequestText = explicitCheckpointRequest
      ? requestText
      : (requestText || state.request || "");
    const effectiveRequestHash = requestHash || fragmentSha256(effectiveRequestText);
    if (isRetryAttempt && state.corrections === 0) state.corrections = correctionLimit;
    const callSeq = ++state.seq;

    const checkpointToolCalls = Array.isArray(checkpoint.toolCalls) ? checkpoint.toolCalls : [];
    const toolCall = isObject(checkpoint.toolCall)
      ? checkpoint.toolCall
      : (checkpointToolCalls.length > 0 && isObject(checkpointToolCalls[checkpointToolCalls.length - 1])
        ? checkpointToolCalls[checkpointToolCalls.length - 1]
        : (isObject(context.toolCall) ? context.toolCall : null));
    const toolName = checkpoint.toolName ?? toolCall?.name ??
      context.toolName ?? context.tool?.name ?? null;
    const toolCallId = checkpoint.toolCallId ?? toolCall?.id ?? toolCall?.toolCallId ??
      context.toolCallId ?? "";
    if (toolCallId) meta.tool_call_id_hash = fragmentSha256(toolCallId);
    const toolArgs = checkpoint.toolArgs ?? checkpoint.completedArgs ??
      toolCall?.arguments ?? context.toolArgs ?? context.tool?.arguments ?? null;
    const toolMeta = checkpoint.toolMeta ?? context.toolMeta ?? toolCall?.meta ?? null;
    const toolArgsText = serializeToolArgs(toolArgs);
    // Each scope owns its fragment: thinking checks must not inspect visible
    // text, and visible text checks must not inspect hidden reasoning.
    let text = scope === "thinking"
      ? (typeof checkpoint.thinking === "string" ? checkpoint.thinking : "")
      : (typeof checkpoint.text === "string" ? checkpoint.text : "");
    const phaseLower = String(phase).toLowerCase();
    if (scope === "tool" && toolArgs !== null && toolArgs !== undefined &&
        (preflight || phaseLower === "toolcall_end" || !text)) {
      text = toolArgsText || text;
    } else if (preflight && !text) {
      text = toolArgsText;
    }
    const approvedText = typeof checkpoint.approvedText === "string"
      ? checkpoint.approvedText
      : (typeof checkpoint.approvedPrefix === "string"
        ? checkpoint.approvedPrefix
        : (typeof checkpoint.releasedPrefix === "string"
          ? checkpoint.releasedPrefix
          : (typeof context.approvedText === "string" ? context.approvedText : "")));

    const diagnostics = {
      scope,
      phase,
      is_final: checkpoint.isFinal === true || phase === "done" || preflight,
      text_chars: text.length,
      approved_chars: approvedText.length,
      correction_count: state.corrections,
    };
    // Turn-final text adjudication: only the stream-end checkpoint with no
    // tool-call blocks in the turn evaluates finalOnly rules (and only they).
    const finalOnlyCheck = host === "dsh" && scope === "text" && diagnostics.is_final === true &&
      checkpoint.hasToolCall !== true;

    if (!text) {
      const decision = decisionAllow({ status: "clean", reason: "empty_fragment", interactionKey });
      safeLog(log, "semantic_stream", {
        ...diagnostics, action: "allow", status: "clean", reason: "empty_fragment",
      }, meta);
      return decision;
    }
    if (signal?.aborted || callSeq !== state.seq || state.finished) {
      const reason = signal?.aborted
        ? "aborted"
        : (state.finished ? "interaction_finished" : "context_changed");
      safeLog(log, "semantic_stream", {
        ...diagnostics, action: "allow", status: "cancelled", reason,
      }, meta);
      return decisionAllow({ status: "cancelled", reason, interactionKey });
    }

    let snapshot;
    try {
      snapshot = resolveSnapshot(checkpoint, context, hostName);
    } catch (error) {
      breakerFailure();
      safeLog(log, "semantic_stream", {
        ...diagnostics, action: "allow", status: "unavailable",
        reason: "rule_snapshot_unavailable", error_code: safeErrorCode(error),
        breaker_state: breaker.state,
      }, meta);
      return decisionAllow({
        status: "unavailable",
        reason: "rule_snapshot_unavailable",
        error_code: safeErrorCode(error),
        interactionKey,
      });
    }
    if (!snapshot) {
      safeLog(log, "semantic_stream", {
        ...diagnostics, action: "allow", status: "unavailable",
        reason: "rule_snapshot_unavailable", breaker_state: breaker.state,
      }, meta);
      return decisionAllow({
        status: "unavailable",
        reason: "rule_snapshot_unavailable",
        interactionKey,
      });
    }

    const catalogHash = snapshot.index?.catalog_hash ?? "";
    const cacheKey = [
      hostName,
      interactionKey,
      `attempt:${attempt}`,
      effectiveRequestHash,
      scope,
      catalogHash,
      toolName ?? "",
      toolCallId ?? "",
      fragmentSha256(text),
      fragmentSha256(approvedText),
      fragmentSha256(toolArgsText),
      finalOnlyCheck ? "final" : "partial",
    ].join("|");
    const cached = state.cache.get(cacheKey);
    if (cached) {
      let cachedDecision;
      if (cached.kind === "violation") {
        const cacheEvidence = {
          cache_reused: true,
          cache_reason: "duplicate_checkpoint",
          fragment_sha256: fragmentSha256(text),
          ...(cached.confirmedCandidateId
            ? { confirmed_candidate_id: cached.confirmedCandidateId } : {}),
        };
        const perCallToolViolation = dshPerCallSemanticToolViolation({
          hostName,
          meta,
          scope,
          phase,
          preflight,
          correctionSource: cached.correctionSource,
          toolCallId,
        });
        if (state.stopped || (!perCallToolViolation && state.corrections >= correctionLimit)) {
          state.stopped = true;
          state.lastOutcome = "stop";
          cachedDecision = {
            action: "stop",
            reason: "correction_limit_exceeded",
            ruleIds: [...cached.ruleIds],
            ...cacheEvidence,
          };
        } else {
          if (!perCallToolViolation) state.corrections += 1;
          state.lastOutcome = "retry";
          cachedDecision = {
            action: "retry",
            reminder: cached.reminder,
            ruleIds: [...cached.ruleIds],
            ...cacheEvidence,
            ...(cached.correctionSource
              ? { correction_source: cached.correctionSource } : {}),
          };
        }
      } else {
        cachedDecision = {
          ...cached.decision,
          ...(Array.isArray(cached.decision.ruleIds)
            ? { ruleIds: [...cached.decision.ruleIds] } : {}),
        };
      }
      safeLog(log, "semantic_stream", {
        ...diagnostics,
        action: cachedDecision.action,
        status: "cache_hit",
        reason: "duplicate_checkpoint",
        rule_ids: cachedDecision.ruleIds ?? [],
        ...(cached.confirmedCandidateId
          ? { confirmed_candidate_id: cached.confirmedCandidateId } : {}),
        breaker_state: breaker.state,
      }, meta);
      return cachedDecision;
    }

    const checkOptionsBase = {
      host: hostName,
      cwd: snapshot.cwd ?? context.cwd ?? cwd,
      request: state.request || requestText,
      text,
      approvedText,
      scope,
      toolName: toolName ?? undefined,
      toolArgs: toolArgs ?? undefined,
      toolMeta: toolMeta ?? undefined,
      index: snapshot.index,
      catalog: snapshot.catalog ?? undefined,
      interactionId: interactionId ?? undefined,
      promptId: promptId ?? undefined,
      turnId: turnId ?? undefined,
      requestId: requestId ?? undefined,
      finalOnlyCheck,
      ...(checkpoint.trustedContractCleanGate === true
        ? {
            trustedContractCleanGate: true,
            trustedContractRuleIds: Array.isArray(checkpoint.trustedContractRuleIds)
              ? checkpoint.trustedContractRuleIds : [],
          }
        : {}),
    };
    const fallbackContext = {
      state, checkOptionsBase, interactionKey, callSeq, signal, diagnostics, meta,
      text, cacheKey,
    };

    // A trusted contract may fully evaluate an exact DSH tool call before any
    // model adjudication is needed. Only violations short-circuit here; clean
    // or unknown deterministic results still proceed through the normal matcher.
    if (hostName === "dsh" && preflight && matcherDeterministicCheck) {
      let deterministicPreflight = null;
      try {
        deterministicPreflight = await matcherDeterministicCheck({
          ...checkOptionsBase,
          deterministicOnly: true,
          deadlineAt: Infinity,
          budgetMs: Infinity,
          signal: signal ?? undefined,
          isStale: () => Boolean(signal?.aborted) ||
            callSeq !== state.seq || state.finished,
          gateway: undefined,
          gatewayFactory: undefined,
        });
      } catch {
        deterministicPreflight = null;
      }
      if (signal?.aborted || callSeq !== state.seq || state.finished) {
        const reason = signal?.aborted
          ? "aborted"
          : (state.finished ? "interaction_finished" : "context_changed");
        safeLog(log, "semantic_stream", {
          ...diagnostics, action: "allow", status: "cancelled", reason,
        }, meta);
        return decisionAllow({ status: "cancelled", reason, interactionKey });
      }
      if (deterministicPreflight?.status === "violation") {
        const telemetry = outcomeTelemetry(deterministicPreflight);
        return handleViolationOutcome(deterministicPreflight, {
          state, cacheKey, text, meta, cacheable: false,
          toolCallId,
          scope: deterministicPreflight.scope ?? scope,
          phase,
          preflight: true,
          baseLog: {
            ...diagnostics,
            ...telemetry,
            original_status: null,
            original_reason: null,
            deterministic_fallback: true,
            deterministic_precheck: true,
            unstructured_prose_policy: normalizedProsePolicy,
            scope: deterministicPreflight.scope ?? scope,
            phase,
            is_final: diagnostics.is_final,
            breaker_state: breaker.state,
          },
        });
      }
    }

    if (clock() >= state.deadlineAt) {
      return applyDeterministicFallback({
        ...fallbackContext,
        failureOutcome: {
          status: "incomplete",
          reason: "interaction_budget_exhausted",
          incomplete: true,
          error_code: "interaction_budget_exhausted",
        },
      });
    }

    if (state.checks >= checksPerInteractionLimit) {
      return applyDeterministicFallback({
        ...fallbackContext,
        failureOutcome: {
          status: "incomplete",
          reason: "interaction_check_limit_exceeded",
          incomplete: true,
          error_code: "interaction_check_limit_exceeded",
        },
      });
    }

    if (!breakerAllows()) {
      return applyDeterministicFallback({
        ...fallbackContext,
        failureOutcome: {
          status: "skipped",
          reason: "circuit_open",
          breaker_state: breaker.state,
        },
      });
    }

    let lease = null;
    if (capacity) {
      try {
        const ttl = Math.max(1000, state.deadlineAt - clock());
        const acquired = capacity.tryAcquire?.({
          owner: `${hostName}:${sessionId}:semantic-stream`,
          ttl_ms: ttl,
          ...(capacityKey !== undefined ? { key: capacityKey } : {}),
        });
        if (!acquired?.acquired) {
          return applyDeterministicFallback({
            ...fallbackContext,
            failureOutcome: {
              status: "incomplete",
              reason: "shared_capacity_busy",
              incomplete: true,
              capacity_busy: true,
              error_code: "shared_capacity_busy",
            },
          });
        }
        lease = acquired.lease ?? null;
      } catch (error) {
        return applyDeterministicFallback({
          ...fallbackContext,
          failureOutcome: {
            status: "failed",
            reason: "capacity_error",
            error_code: safeErrorCode(error),
          },
        });
      }
    }

    state.checks += 1;
    const controller = new AbortController();
    let timedOut = false;
    let timer = null;
    const onOuterAbort = () => {
      try { controller.abort(signal?.reason); } catch { /* best effort */ }
    };
    if (signal?.aborted) controller.abort(signal.reason);
    else signal?.addEventListener?.("abort", onOuterAbort, { once: true });

    const remainingMs = Math.max(1, state.deadlineAt - clock());
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { controller.abort("timeout"); } catch { /* best effort */ }
        const error = new Error("semantic_interaction_budget_exhausted");
        error.code = "timeout";
        reject(error);
      }, remainingMs);
      timer.unref?.();
    });

    const checkOptions = {
      ...checkOptionsBase,
      signal: controller.signal,
      deadlineAt: state.deadlineAt,
      isStale: () => callSeq !== state.seq || state.finished || Boolean(signal?.aborted) ||
        clock() >= state.deadlineAt,
      // The turn-final check only re-evaluates finalOnly rules, which carry a
      // deterministic condition contract. Running it deterministically keeps
      // the extra pass cheap (no second model adjudication per turn) and keeps
      // a supplementary guard from failing a turn closed on budget pressure.
      ...(finalOnlyCheck ? { deterministicOnly: true } : {}),
    };

    let outcome;
    try {
      outcome = await Promise.race([
        Promise.resolve().then(() => matcherCheck(checkOptions)),
        timeoutPromise,
      ]);
    } catch (error) {
      if (signal?.aborted || callSeq !== state.seq || state.finished) {
        const reason = signal?.aborted
          ? "aborted"
          : (state.finished ? "interaction_finished" : "context_changed");
        safeLog(log, "semantic_stream", {
          ...diagnostics, action: "allow", status: "cancelled", reason,
        }, meta);
        return decisionAllow({ status: "cancelled", reason, interactionKey });
      }
      if (timedOut || clock() >= state.deadlineAt) {
        return applyDeterministicFallback({
          ...fallbackContext,
          failureOutcome: {
            status: "incomplete",
            reason: "interaction_budget_exhausted",
            incomplete: true,
            timed_out: true,
            error_code: "timeout",
          },
        });
      }
      breakerFailure();
      return applyDeterministicFallback({
        ...fallbackContext,
        failureOutcome: {
          status: "failed",
          reason: "matcher_failed",
          error_code: safeErrorCode(error),
          breaker_state: breaker.state,
        },
      });
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onOuterAbort);
      if (lease) {
        try { capacity?.release?.(lease); } catch { /* lease cleanup best effort */ }
      }
    }

    if (signal?.aborted || callSeq !== state.seq || state.finished) {
      const reason = signal?.aborted
        ? "aborted"
        : (state.finished ? "interaction_finished" : "context_changed");
      safeLog(log, "semantic_stream", {
        ...diagnostics, action: "allow", status: "cancelled", reason,
      }, meta);
      return decisionAllow({ status: "cancelled", reason, interactionKey });
    }
    if (isObject(outcome) && outcome.status === "cancelled") {
      safeLog(log, "semantic_stream", {
        ...diagnostics, ...outcomeTelemetry(outcome),
        action: "allow", status: "cancelled",
        reason: outcome.reason ?? "aborted",
      }, meta);
      return decisionAllow({
        status: "cancelled",
        reason: outcome.reason ?? "aborted",
        interactionKey,
      });
    }
    if (timedOut || clock() >= state.deadlineAt) {
      return applyDeterministicFallback({
        ...fallbackContext,
        failureOutcome: {
          status: "incomplete",
          reason: "interaction_budget_exhausted",
          incomplete: true,
          timed_out: true,
          error_code: "timeout",
        },
      });
    }
    if (!isObject(outcome) || typeof outcome.status !== "string") {
      breakerFailure();
      return applyDeterministicFallback({
        ...fallbackContext,
        failureOutcome: {
          status: "invalid",
          reason: "matcher_invalid_result",
          breaker_state: breaker.state,
        },
      });
    }

    const baseLog = {
      ...diagnostics,
      ...outcomeTelemetry(outcome),
      scope: outcome.scope ?? diagnostics.scope,
      phase: diagnostics.phase,
      is_final: diagnostics.is_final,
      catalog_hash: outcome.catalog_hash ?? null,
      eligible_count: outcome.eligible_count ?? 0,
      interruptible_count: outcome.interruptible_count ?? 0,
      pages_total: outcome.pages_total ?? 0,
      pages_checked: outcome.pages_checked ?? 0,
      remaining_rules: outcome.remaining_rules ?? 0,
      planned_rule_count: outcome.planned_rule_count ?? 0,
      attempted_rule_count: outcome.attempted_rule_count ?? 0,
      planned_pages: outcome.planned_pages ?? 0,
      attempted_pages: outcome.attempted_pages ?? 0,
      contracted_count: outcome.contracted_count ?? 0,
      recall_only_count: outcome.recall_only_count ?? 0,
      contract_rejected_count: outcome.contract_rejected_count ?? 0,
      contract_unknown_count: outcome.contract_unknown_count ?? 0,
      recall_candidate_count: outcome.recall_candidate_count ?? 0,
      recall_only_candidate_count: outcome.recall_only_candidate_count ?? 0,
      recall_only_candidate_hashes: outcome.recall_only_candidate_hashes ?? [],
      rule_contract_hash: outcome.rule_contract_hash ?? null,
      vacuum_kind: outcome.vacuum_kind ?? null,
      plan_complete: outcome.plan_complete === true,
      attempted_complete: outcome.attempted_complete === true,
      incomplete: outcome.incomplete === true || outcome.status === "incomplete",
      model_calls: outcome.model_calls ?? 0,
      latency_ms: outcome.latency_ms ?? 0,
      error_code: outcome.error_code ?? null,
      breaker_state: breaker.state,
    };

    if (outcome.status === "violation") {
      const violation = isObject(outcome.violation) ? outcome.violation : null;
      const ruleIds = violation && typeof violation.ruleId === "string" && violation.ruleId
        ? [violation.ruleId] : [];
      if (!violation || !violation.ruleId) {
        breakerFailure();
        baseLog.breaker_state = breaker.state;
        safeLog(log, "semantic_stream", {
          ...baseLog, action: "allow", status: "invalid",
          reason: "violation_missing_rule_id",
        }, meta);
        return decisionAllow({
          status: "invalid",
          reason: "violation_missing_rule_id",
          breaker_state: breaker.state,
          interactionKey,
        });
      }
      breakerSuccess();
      baseLog.breaker_state = breaker.state;
      baseLog.rule_ids = ruleIds;
      if (hostName === "dsh" && violation.ttsrRule === true) {
        return handleViolationOutcome(outcome, {
          state, cacheKey, text, baseLog, meta, cacheable: false,
          toolCallId,
          scope: outcome.scope ?? diagnostics.scope,
          phase,
          preflight,
        });
      }
      return handleViolationOutcome(outcome, {
        state, cacheKey, text, baseLog, meta, cacheable: true,
        toolCallId,
        scope: outcome.scope ?? diagnostics.scope,
        phase,
        preflight,
      });
    }

    const uncoveredOnClean = Number.isFinite(outcome.deterministic_uncovered_count) &&
      outcome.deterministic_uncovered_count > 0;
    if (outcome.status === "clean" && !uncoveredOnClean) {
      breakerSuccess();
      state.lastOutcome = "clean";
      baseLog.breaker_state = breaker.state;
      const cleanDecision = decisionAllow();
      remember(state, cacheKey, { kind: "decision", decision: cleanDecision });
      safeLog(log, "semantic_stream", {
        ...baseLog, action: "allow", status: "clean",
        reason: outcome.reason ?? "no_match_full_coverage",
      }, meta);
      return cleanDecision;
    }

    const nonRouteLocalReasons = new Set([
      "rule_snapshot_unavailable", "invalid_scope", "budget_exhausted",
    ]);
    if (!(outcome.status === "unavailable" && nonRouteLocalReasons.has(outcome.reason))) {
      breakerFailure();
    }
    return applyDeterministicFallback({
      ...fallbackContext,
      failureOutcome: {
        status: outcome.status,
        reason: outcome.reason ?? outcome.status,
        incomplete: outcome.incomplete === true || outcome.status === "incomplete",
        error_code: outcome.error_code ?? null,
        breaker_state: breaker.state,
      },
      failureLog: baseLog,
    });
  }

  function checkCheckpoint(checkpoint = {}) {
    return evaluate(checkpoint, { preflight: false });
  }

  function preflightToolCall(checkpoint = {}) {
    return evaluate(checkpoint, { preflight: true });
  }

  function beginInteraction(reviewTurnId) {
    if (closed) return false;
    const raw = typeof reviewTurnId === "string" ? reviewTurnId.trim() : "";
    if (!raw) return false;
    const key = raw.startsWith("turn:") ? raw : `turn:${raw}`;
    if (activeTurns.has(key)) return true;
    stateFor(key);
    activeTurns.add(key);
    return true;
  }

  function finishInteraction(reviewTurnId, reason = "finished") {
    const raw = typeof reviewTurnId === "string" ? reviewTurnId.trim() : "";
    if (!raw) return false;
    const key = raw.startsWith("turn:") ? raw : `turn:${raw}`;
    const state = interactions.get(key);
    if (state) {
      state.finished = true;
      state.seq += 1;
      state.lastOutcome = reason;
      interactions.delete(key);
    }
    activeTurns.delete(key);
    safeLog(log, "semantic_stream", {
      action: "allow",
      status: "finished",
      reason,
      interaction_key: key,
    }, {
      host,
      session_id: sessionId,
      interaction_key: key,
      review_turn_id: raw.startsWith("turn:") ? raw.slice(5) : raw,
      stage: "finish",
    });
    return Boolean(state);
  }

  function close(reason = "closed") {
    closed = true;
    for (const state of interactions.values()) {
      state.finished = true;
      state.seq += 1;
      state.lastOutcome = reason;
    }
    interactions.clear();
    activeTurns.clear();
    snapshots.clear();
    systemPromptSnapshots.clear();
    dshRuleDeliveries.clear();
    dshReviewTurnNumbers.clear();
    dshTurnCounter = 0;
    inlineSnapshotCache = new WeakMap();
    latestSnapshot = null;
  }

  function snapshotState() {
    return {
      contract_version: SEMANTIC_STREAM_COORDINATOR_VERSION,
      closed,
      interactions: interactions.size,
      active_turns: activeTurns.size,
      breaker: { ...breaker },
      snapshots: [...snapshots.keys()],
      budget_ms: resolvedBudgetMs,
      max_corrections: correctionLimit,
    };
  }

  return {
    contract_version: SEMANTIC_STREAM_COORDINATOR_VERSION,
    prepareSnapshot,
    checkCheckpoint,
    preflightToolCall,
    beginInteraction,
    finishInteraction,
    close,
    snapshotState,
  };
}

export default createSemanticStreamCoordinator;
