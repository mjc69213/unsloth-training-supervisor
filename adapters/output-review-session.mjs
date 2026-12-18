// Session-scoped output-review controller for the local supervisor MVP.
//
// Owns local candidate screening and one bounded stage-B gateway call,
// per-message/per-turn limits, the shared-capacity lease, a small
// consecutive-failure circuit breaker, late result discard, fail-open
// behavior, and privacy-safe structured logs. The caller injects the gateway,
// capacity, catalog and log sink; tests use fakes.

import { createHash } from "node:crypto";
import { createShadowGateway, ShadowGatewayError } from "./shadow-gateway.mjs";
import {
  stageBResponseSchema,
  buildRuleIndex, verifyRuleIndex, selectRuleCandidates,
  buildStageBPrompt, parseStageBResponse, analyzeAssistantMessage,
  decideOutputRewrite, applyAssistantMessageRewrite, sha256Text,
  OUTPUT_REVIEW_SCHEMA_VERSION, SELECTION_METHOD, MAX_CANDIDATE_RULES,
  STAGE_B_MAX_RULE_CHARS,
} from "../src/output-review.mjs";

export const DEFAULT_OUTPUT_REVIEW_BUDGET_MS = 16_000;
export const DEFAULT_STAGE_B_BUDGET_MS = 14_000;
export const DEFAULT_STAGE_B_MIN_BUDGET_MS = 1_500;
export const DEFAULT_RESULT_MARGIN_MS = 500;
export const STAGE_B_MAX_TOKENS = 384;
export const DEFAULT_BREAKER_THRESHOLD = 3;
export const DEFAULT_BREAKER_COOLDOWN_MS = 60_000;

function hasOwn(object, key) {
  return object !== null && typeof object === "object" && Object.hasOwn(object, key);
}

export function resolveOutputReviewBudgetMs(explicit) {
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  const fromEnv = Number(process.env.SUPERVISOR_OUTPUT_REVIEW_BUDGET_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0
    ? Math.floor(fromEnv)
    : DEFAULT_OUTPUT_REVIEW_BUDGET_MS;
}

const MEMORY_CATALOG_DEFAULT = Object.freeze({
  status: "not_provided",
  count: 0,
  kinds: {},
  truncated: false,
  applied: false,
  scope: null,
  project_source: null,
  project_key_verified: false,
  reason: null,
  error: null,
});

function normalizeMemoryCatalogMeta(catalog, index) {
  const raw = catalog?.memory_catalog;
  if (!raw || typeof raw !== "object") {
    const memoryEntries = (Array.isArray(index?.entries) ? index.entries : [])
      .filter((entry) => entry.source === "magpie_memory" && typeof entry.kind === "string");
    if (memoryEntries.length > 0) {
      const kinds = {};
      for (const entry of memoryEntries) {
        kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;
      }
      return {
        ...MEMORY_CATALOG_DEFAULT,
        status: "ok",
        count: memoryEntries.length,
        kinds,
        applied: true,
      };
    }
    return { ...MEMORY_CATALOG_DEFAULT, kinds: {} };
  }
  const kinds = raw.kinds && typeof raw.kinds === "object" && !Array.isArray(raw.kinds)
    ? { ...raw.kinds } : {};
  const errors = Array.isArray(raw.errors)
    ? raw.errors.map((item) => item?.error ?? (typeof item === "string" ? item : null))
      .filter(Boolean).slice(0, 8)
    : (typeof raw.error === "string" && raw.error ? [raw.error] : []);
  const numericCount = Number(raw.count);
  return {
    status: typeof raw.status === "string" ? raw.status : "fallback",
    count: Number.isFinite(numericCount) ? numericCount : 0,
    kinds,
    truncated: raw.truncated === true,
    applied: raw.applied === true,
    scope: typeof raw.scope === "string" ? raw.scope : null,
    project_source: typeof raw.project_source === "string" ? raw.project_source : null,
    project_key_verified: raw.project_key_verified === true,
    reason: typeof raw.reason === "string" ? raw.reason
      : (typeof raw.error === "string" ? raw.error : (errors[0] ?? null)),
    error: typeof raw.error === "string" ? raw.error
      : (errors[0] ?? (typeof raw.reason === "string" ? raw.reason : null)),
  };
}

function memoryCatalogLogFields(meta) {
  return {
    memory_catalog_status: meta.status,
    memory_catalog_count: meta.count,
    memory_catalog_kinds: { ...meta.kinds },
    memory_catalog_truncated: meta.truncated,
    memory_catalog_applied: meta.applied,
    memory_catalog_scope: meta.scope,
    memory_catalog_project_source: meta.project_source,
    memory_catalog_project_key_verified: meta.project_key_verified,
    memory_catalog_reason: meta.reason,
    memory_catalog_error: meta.error,
  };
}

function parseFlag(value) {
  return ["1", "true", "on", "yes"].includes(String(value ?? "").trim().toLowerCase());
}

function safeErrorCode(error) {
  if (error instanceof ShadowGatewayError) {
    return String(error.code || "gateway_error").slice(0, 64);
  }
  if (error && typeof error.code === "string" && error.code) {
    return error.code.slice(0, 64);
  }
  if (error?.name === "AbortError") return "aborted";
  return "review_failed";
}

const SECRET_PATTERN = /(MAGPIE_GATEWAY_KEY|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|bearer|authorization|cookie)\s*[:=]\s*[^\s,;]+|Bearer\s+[A-Za-z0-9._~+\/-]+|\bsk-[A-Za-z0-9_-]{8,}\b|\bgh[pousr]_[A-Za-z0-9]{8,}\b/giu;

function redactForDebug(value, maxChars) {
  let text = String(value ?? "").replace(SECRET_PATTERN, "[redacted]");
  text = text.replace(/\s+/gu, " ").trim();
  if (text.length > maxChars) {
    return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  return text;
}

function isSupervisorInjected(text) {
  return /\[supervisor-(?:rule-recall|reminder):/u.test(String(text ?? ""));
}

function countMessageTextChars(message) {
  if (typeof message?.content === "string") return message.content.length;
  if (!Array.isArray(message?.content)) return 0;
  let total = 0;
  for (const block of message.content) {
    if (block?.type === "text" && typeof block.text === "string") total += block.text.length;
  }
  return total;
}

async function callStage({
  gatewayFactory, maxTokens, timeoutMs, messages, responseSchema, parentSignal,
}) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  let timer = null;
  let timedOut = false;
  try {
    if (parentSignal?.aborted) {
      return { ok: false, status: "timeout", error_code: "aborted" };
    }
    let requestFn;
    try {
      requestFn = gatewayFactory({ maxTokens, timeoutMs });
    } catch (error) {
      return { ok: false, status: "failed", error_code: safeErrorCode(error) };
    }
    if (typeof requestFn !== "function") {
      return { ok: false, status: "failed", error_code: "gateway_init_failed" };
    }
    let rejectTimeout;
    const timeoutPromise = new Promise((_, reject) => { rejectTimeout = reject; });
    timer = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch { /* best effort */ }
      const error = new Error("stage_timeout");
      error.code = "timeout";
      rejectTimeout(error);
    }, Math.max(1, Math.floor(timeoutMs)));
    const work = Promise.resolve().then(() =>
      requestFn({ messages, signal: controller.signal, responseSchema }));
    const raw = await Promise.race([work, timeoutPromise]);
    return { ok: true, raw };
  } catch (error) {
    if (timedOut) return { ok: false, status: "timeout", error_code: "timeout" };
    const code = safeErrorCode(error);
    if (code === "timeout" || code === "aborted" || error?.name === "AbortError") {
      return {
        ok: false,
        status: code === "timeout" ? "timeout" : "failed",
        error_code: code,
      };
    }
    return { ok: false, status: "failed", error_code: code };
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && onParentAbort) parentSignal.removeEventListener("abort", onParentAbort);
  }
}

function awaitWithAbort(promise, signal) {
  const promiseValue = Promise.resolve(promise);
  if (!signal) return promiseValue.then((value) => ({ aborted: false, value }));
  if (signal.aborted) {
    promiseValue.catch(() => {});
    return Promise.resolve({ aborted: true });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promiseValue.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ aborted: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

export function createOutputReviewSession({
  host = "unknown",
  sessionId = "session.unknown",
  gatewayFactory = createShadowGateway,
  capacity = null,
  ruleCatalogProvider = () => ({ entries: [] }),
  budgetMs = undefined,
  debug = undefined,
  now = Date.now,
  log = () => {},
  stageBBudgetMs = DEFAULT_STAGE_B_BUDGET_MS,
  stageBMinBudgetMs = DEFAULT_STAGE_B_MIN_BUDGET_MS,
  resultMarginMs = DEFAULT_RESULT_MARGIN_MS,
  breakerThreshold = DEFAULT_BREAKER_THRESHOLD,
  breakerCooldownMs = DEFAULT_BREAKER_COOLDOWN_MS,
} = {}) {
  const resolvedBudgetMs = resolveOutputReviewBudgetMs(budgetMs);
  const debugEnabled = debug === undefined
    ? parseFlag(process.env.SUPERVISOR_OUTPUT_REVIEW_DEBUG)
    : debug === true;
  const clock = typeof now === "function" ? now : Date.now;
  const state = { interactionId: null, turnId: null, requestId: null };
  const defaultMemoryCatalogMeta = { ...MEMORY_CATALOG_DEFAULT, kinds: {} };
  let userRequest = "";
  let closed = false;
  let inflight = null;
  const reviewedHashes = new Set();
  const rewriteCounts = new Map();
  let lastLoggedCatalogHash = null;
  const breaker = {
    state: "closed",
    failures: 0,
    openedAt: null,
    threshold: Math.max(1, Math.floor(breakerThreshold)),
    cooldownMs: Math.max(0, Math.floor(breakerCooldownMs)),
  };

  function safeLog(type, payload, meta) {
    try {
      log(type, payload, meta);
    } catch {
      // Logging must never affect the host reply or review path.
    }
  }

  function cancelInflight(reason) {
    if (!inflight || inflight.closed) return;
    inflight.closed = true;
    inflight.cancelReason = reason;
    try { inflight.controller.abort(); } catch { /* abort best effort */ }
  }

  function noteContext(context = {}) {
    let changed = false;
    let resetTurnState = false;
    if (hasOwn(context, "interactionId") && context.interactionId !== state.interactionId) {
      state.interactionId = context.interactionId ?? null;
      changed = true;
      resetTurnState = true;
    }
    if (hasOwn(context, "turnId") && context.turnId !== state.turnId) {
      state.turnId = context.turnId ?? null;
      changed = true;
      resetTurnState = true;
    }
    if (hasOwn(context, "requestId") && context.requestId !== state.requestId) {
      state.requestId = context.requestId ?? null;
      changed = true;
    }
    if (resetTurnState) {
      reviewedHashes.clear();
      rewriteCounts.clear();
    }
    if (changed) cancelInflight(resetTurnState ? "context_changed" : "request_changed");
  }

  function setUserRequest(text) {
    const value = typeof text === "string" ? text.trim() : "";
    if (!value || isSupervisorInjected(value)) return;
    userRequest = value;
  }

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

  function metaFor(interactionId = state.interactionId, turnId = state.turnId, requestId = state.requestId) {
    return { interaction_id: interactionId, turn_id: turnId, request_id: requestId };
  }

  function emitPrecheckSkip(reason, context) {
    const payload = {
      status: "skipped",
      reason,
      screen_ms: 0,
      selection_method: SELECTION_METHOD,
      eligible_count: 0,
      scored_count: 0,
      candidate_total_chars: 0,
      stage_b_ms: 0,
      total_ms: 0,
      catalog_hash: null,
      catalog_count: 0,
      catalog_total_chars: 0,
      request_chars: userRequest.length,
      output_chars: 0,
      budget_ms: resolvedBudgetMs,
      candidate_ids: [],
      candidate_indices: [],
      candidate_refs: [],
      candidate_count: 0,
      ...memoryCatalogLogFields(defaultMemoryCatalogMeta),
      violation_rule_ids: [],
      violation_refs: [],
      violation_count: 0,
      action: "skipped",
      rollback_reason: reason,
      capacity_busy: false,
      breaker_state: breaker.state,
      stream_original_shown: true,
      error_code: null,
      rewrite_applied: false,
      rewrite_count_turn: 0,
    };
    safeLog("output_review", payload, metaFor(context?.interactionId, context?.turnId, context?.requestId));
    return { action: "skipped", reason, rewrite: null };
  }

  async function reviewAssistantMessage(message, context = {}) {
    if (closed) return emitPrecheckSkip("session_closed", context);
    if (context?.sessionId && context.sessionId !== sessionId) {
      return emitPrecheckSkip("session_mismatch", context);
    }
    noteContext({
      ...(hasOwn(context, "interactionId") ? { interactionId: context.interactionId } : {}),
      ...(hasOwn(context, "turnId") ? { turnId: context.turnId } : {}),
      ...(hasOwn(context, "requestId") ? { requestId: context.requestId } : {}),
    });
    const localInteractionId = state.interactionId;
    const localTurnId = state.turnId;
    const localRequestId = state.requestId;
    const meta = metaFor(localInteractionId, localTurnId, localRequestId);
    const startedAt = clock();
    const requestForReview = userRequest;
    const turnKey = localTurnId ?? "__turn__";

    let index = null;
    let candidateIds = [];
    let candidateIndices = [];
    let candidateRefs = [];
    let violations = [];
    let selection = null;
    let screeningMs = 0;
    let memoryCatalogMeta = defaultMemoryCatalogMeta;
    let stageBMs = 0;
    let outputChars = countMessageTextChars(message);
    let action = "skipped";
    let reason = "unknown";
    let rollbackReason = null;
    let errorCode = null;
    let capacityBusy = false;
    let rewriteResult = null;
    let rewritePayload = null;
    let lease = null;
    let leaseReleased = false;
    let myInflight = null;
    const debugInfo = debugEnabled ? {} : null;

    function cancelReasonValue() {
      if (closed) return "session_closed";
      return myInflight?.cancelReason ?? "context_changed";
    }

    function isStale() {
      if (closed || !myInflight || myInflight.closed) return true;
      return localInteractionId !== state.interactionId ||
        localTurnId !== state.turnId ||
        localRequestId !== state.requestId;
    }

    function finish({ status, reason: finishReason, action: finishAction = "skipped", rollback = null, code = null }) {
      reason = finishReason;
      action = finishAction;
      rollbackReason = rollback;
      errorCode = code;
      const totalMs = Math.max(0, Math.round(clock() - startedAt));
      const payload = {
        status,
        reason,
        screen_ms: screeningMs,
        selection_method: selection?.selection_method ?? SELECTION_METHOD,
        eligible_count: selection?.eligible_count ?? 0,
        scored_count: selection?.scored_count ?? 0,
        candidate_total_chars: selection?.candidate_total_chars ?? 0,
        stage_b_ms: stageBMs,
        total_ms: totalMs,
        catalog_hash: index?.catalog_hash ?? null,
        catalog_count: index?.count ?? 0,
        catalog_total_chars: index?.total_chars ?? 0,
        request_chars: requestForReview.length,
        output_chars: outputChars,
        budget_ms: resolvedBudgetMs,
        candidate_ids: [...candidateIds],
        candidate_indices: [...candidateIndices],
        candidate_refs: candidateRefs.map((candidate) => ({ ...candidate })),
        candidate_count: candidateIds.length,
        ...memoryCatalogLogFields(memoryCatalogMeta),
        violation_rule_ids: [...new Set(violations.map((violation) => violation.rule_id))],
        violation_refs: violations.map((violation) => ({
          index: violation.rule_index,
          rule_id: violation.rule_id,
          rule_hash: violation.rule_hash,
        })),
        violation_count: violations.length,
        action,
        rollback_reason: rollbackReason,
        capacity_busy: capacityBusy,
        breaker_state: breaker.state,
        stream_original_shown: true,
        error_code: errorCode,
        rewrite_applied: action === "rewrite",
        rewrite_count_turn: rewriteCounts.get(turnKey) ?? 0,
      };
      if (debugInfo) payload.debug = debugInfo;
      safeLog("output_review", payload, meta);
      if (rewritePayload) safeLog("output_rewrite", rewritePayload, meta);
      return { action, reason, rewrite: rewriteResult };
    }

    try {
      if (!breakerAllows()) {
        return finish({ status: "skipped", reason: "circuit_open", action: "skipped", rollback: "circuit_open" });
      }
      const analysis = analyzeAssistantMessage(message);
      if (!analysis.eligible) {
        return finish({ status: "skipped", reason: analysis.reason, action: "skipped", rollback: analysis.reason });
      }
      outputChars = analysis.text.length;
      const fingerprint = sha256Text(JSON.stringify(message.content));
      const dedupKey = `${localInteractionId ?? ""}|${localTurnId ?? ""}|${fingerprint}`;
      if (reviewedHashes.has(dedupKey)) {
        return finish({ status: "skipped", reason: "duplicate_message", action: "skipped", rollback: "duplicate_message" });
      }
      reviewedHashes.add(dedupKey);
      if (reviewedHashes.size > 256) {
        const oldest = reviewedHashes.values().next().value;
        reviewedHashes.delete(oldest);
      }
      if (debugInfo) {
        debugInfo.request_excerpt = redactForDebug(requestForReview, 120);
        debugInfo.output_excerpt = redactForDebug(analysis.text, 160);
      }

      myInflight = {
        controller: new AbortController(),
        closed: false,
        cancelReason: null,
        sessionId,
        interactionId: localInteractionId,
        turnId: localTurnId,
        requestId: localRequestId,
      };
      inflight = myInflight;

      const deadlineAt = startedAt + Math.max(0, resolvedBudgetMs - resultMarginMs);
      const prefetchBudgetMs = Math.max(0, resolvedBudgetMs - resultMarginMs);
      let catalogTimer = null;
      let catalogBudgetExpired = false;
      let catalogAborted = false;
      let catalog;
      try {
        if (prefetchBudgetMs <= 0) {
          return finish({
            status: "skipped", reason: "catalog_budget_exhausted", action: "audit_only",
            rollback: "catalog_budget_exhausted",
          });
        }
        catalogTimer = setTimeout(() => {
          catalogBudgetExpired = true;
          myInflight.cancelReason = "catalog_budget_exhausted";
          try { myInflight.controller.abort(); } catch { /* abort best effort */ }
        }, Math.max(1, Math.floor(prefetchBudgetMs)));
        const catalogPromise = Promise.resolve().then(() =>
          ruleCatalogProvider(host, {
            sessionId,
            interactionId: localInteractionId,
            turnId: localTurnId,
            requestId: localRequestId,
            signal: myInflight.controller.signal,
            deadlineAt,
            budgetMs: resolvedBudgetMs,
            remainingBudgetMs: prefetchBudgetMs,
          }));
        const outcome = await awaitWithAbort(catalogPromise, myInflight.controller.signal);
        catalogAborted = outcome.aborted;
        catalog = outcome.value;
      } catch (error) {
        if (isStale() || catalogBudgetExpired || catalogAborted) {
          const why = closed ? "session_closed"
            : (catalogBudgetExpired ? "catalog_budget_exhausted" : cancelReasonValue());
          return finish({
            status: closed ? "skipped" : (catalogBudgetExpired ? "skipped" : "late_discard"),
            reason: why,
            action: catalogBudgetExpired ? "audit_only" : "skipped",
            rollback: why,
          });
        }
        return finish({
          status: "failed", reason: "catalog_unavailable", action: "failed",
          rollback: "catalog_unavailable", code: safeErrorCode(error),
        });
      } finally {
        if (catalogTimer) {
          clearTimeout(catalogTimer);
          catalogTimer = null;
        }
      }

      if (isStale()) {
        const why = cancelReasonValue();
        return finish({
          status: closed ? "skipped" : "late_discard",
          reason: why, action: "skipped", rollback: why,
        });
      }
      if (catalogAborted || catalogBudgetExpired || clock() >= deadlineAt) {
        return finish({
          status: "skipped", reason: "catalog_budget_exhausted", action: "audit_only",
          rollback: "catalog_budget_exhausted",
        });
      }
      index = buildRuleIndex(catalog, { host });
      memoryCatalogMeta = normalizeMemoryCatalogMeta(catalog, index);
      if (index.count === 0) {
        return finish({ status: "skipped", reason: "empty_rule_index", action: "skipped", rollback: "empty_rule_index" });
      }
      if (lastLoggedCatalogHash !== index.catalog_hash) {
        safeLog("rule_index_snapshot", {
          schema_version: index.schema_version ?? OUTPUT_REVIEW_SCHEMA_VERSION,
          catalog_hash: index.catalog_hash,
          count: index.count,
          total_chars: index.total_chars,
          source_counts: index.source_counts,
        }, meta);
        lastLoggedCatalogHash = index.catalog_hash;
      }
      const verified = verifyRuleIndex(index);
      if (!verified.ok) {
        return finish({
          status: "invalid", reason: verified.reason, action: "audit_only",
          rollback: verified.reason, code: verified.reason,
        });
      }

      const screenStarted = clock();
      selection = selectRuleCandidates({
        index,
        request: requestForReview,
        assistantText: analysis.text,
        maxCandidates: MAX_CANDIDATE_RULES,
        maxRuleChars: STAGE_B_MAX_RULE_CHARS,
      });
      screeningMs = Math.max(0, Math.round(clock() - screenStarted));
      if (!selection.ok) {
        return finish({
          status: "invalid", reason: selection.reason, action: "audit_only",
          rollback: selection.reason, code: selection.reason,
        });
      }
      if (debugInfo) {
        debugInfo.screen_ms = screeningMs;
        debugInfo.eligible_count = selection.eligible_count;
        debugInfo.scored_count = selection.scored_count;
        debugInfo.candidate_total_chars = selection.candidate_total_chars;
      }
      candidateIndices = selection.candidateIndices;
      candidateRefs = selection.candidates.map((candidate) => ({
        index: candidate.index,
        rule_id: candidate.rule_id,
        rule_hash: candidate.rule_hash,
      }));
      candidateIds = candidateRefs.map((candidate) => candidate.rule_id);
      if (candidateIndices.length === 0) {
        return finish({ status: "ok", reason: "no_candidate_rules", action: "none" });
      }
      if (isStale()) {
        const why = cancelReasonValue();
        return finish({
          status: closed ? "skipped" : "late_discard",
          reason: why, action: "skipped", rollback: why,
        });
      }

      const remaining = resolvedBudgetMs - (clock() - startedAt);
      const stageBTimeout = Math.min(stageBBudgetMs, remaining - resultMarginMs);
      if (stageBTimeout < stageBMinBudgetMs) {
        return finish({
          status: "skipped", reason: "stage_b_budget_exhausted", action: "audit_only",
          rollback: "stage_b_budget_exhausted",
        });
      }
      const stageB = buildStageBPrompt({
        index, candidateIndices, request: requestForReview, assistantText: analysis.text,
      });
      if (!stageB.ok) {
        const why = `stage_b_${stageB.reason}`;
        const status = ["candidate_limit_exceeded", "rule_body_budget_exceeded", "prompt_budget_exceeded"].includes(stageB.reason)
          ? "skipped" : "invalid";
        return finish({
          status, reason: why, action: "audit_only", rollback: why, code: stageB.reason,
        });
      }
      if (debugInfo) debugInfo.stage_b_prompt_chars = stageB.prompt_chars;
      const stageBSchema = stageBResponseSchema(candidateIndices);
      if (!stageBSchema) {
        return finish({
          status: "invalid", reason: "stage_b_schema_invalid", action: "audit_only",
          rollback: "stage_b_schema_invalid", code: "schema_invalid",
        });
      }

      if (isStale()) {
        const why = cancelReasonValue();
        return finish({
          status: closed ? "skipped" : "late_discard",
          reason: why, action: "skipped", rollback: why,
        });
      }
      if (capacity) {
        let acquired;
        try {
          acquired = capacity.tryAcquire?.({
            owner: `${host}:${sessionId}:output-review`,
            ttl_ms: resolvedBudgetMs + 2_000,
          });
        } catch (error) {
          return finish({
            status: "failed", reason: "capacity_error", action: "failed",
            rollback: "capacity_error", code: safeErrorCode(error),
          });
        }
        if (!acquired?.acquired) {
          capacityBusy = true;
          return finish({
            status: "skipped", reason: "shared_capacity_busy", action: "skipped",
            rollback: "shared_capacity_busy",
          });
        }
        lease = acquired.lease;
      }

      const bStarted = clock();
      const bCall = await callStage({
        gatewayFactory,
        maxTokens: STAGE_B_MAX_TOKENS,
        timeoutMs: stageBTimeout,
        messages: stageB.messages,
        responseSchema: stageBSchema,
        parentSignal: myInflight.controller.signal,
      });
      stageBMs = Math.max(0, Math.round(clock() - bStarted));
      if (isStale()) {
        const why = cancelReasonValue();
        return finish({ status: "late_discard", reason: why, action: "skipped", rollback: why });
      }
      if (!bCall.ok) {
        breakerFailure();
        const why = bCall.status === "timeout"
          ? "stage_b_timeout" : `stage_b_${bCall.error_code || "failed"}`;
        return finish({
          status: bCall.status, reason: why, action: "audit_only",
          rollback: why, code: bCall.error_code ?? null,
        });
      }
      if (typeof bCall.raw !== "string" || !bCall.raw.trim()) {
        breakerFailure();
        return finish({
          status: "invalid", reason: "stage_b_empty_response", action: "audit_only",
          rollback: "stage_b_empty_response", code: "empty_response",
        });
      }
      if (debugInfo) debugInfo.stage_b_response_excerpt = redactForDebug(bCall.raw, 200);
      const parsedB = parseStageBResponse(bCall.raw, {
        index, candidateIndices, assistantText: analysis.text,
      });
      if (!parsedB.ok) {
        breakerFailure();
        const why = `stage_b_${parsedB.reason}`;
        return finish({
          status: "invalid", reason: why, action: "audit_only",
          rollback: why, code: parsedB.reason,
        });
      }
      violations = parsedB.violations;

      const turnRewriteCount = rewriteCounts.get(turnKey) ?? 0;
      const decision = decideOutputRewrite({
        parsed: parsedB,
        analysis,
        assistantText: analysis.text,
        turnRewriteCount,
      });
      if (decision.action === "rewrite") {
        if (isStale()) {
          const why = cancelReasonValue();
          return finish({ status: "late_discard", reason: why, action: "skipped", rollback: why });
        }
        const applied = applyAssistantMessageRewrite(message, analysis, decision.new_text);
        if (!applied.ok) {
          breakerSuccess();
          const why = `apply_${applied.reason}`;
          return finish({
            status: "ok", reason: "violation_detected", action: "audit_only",
            rollback: why,
          });
        }
        rewriteCounts.set(turnKey, turnRewriteCount + 1);
        rewriteResult = { content: applied.content };
        rewritePayload = {
          action: "rewrite",
          rule_ids: decision.rule_ids,
          rule_index: decision.rule_index,
          rule_id: decision.rule_id,
          rule_hash: decision.rule_hash,
          before_sha256: decision.before_sha256,
          after_sha256: decision.after_sha256,
          changed_chars: decision.changed_chars,
          length_delta: decision.length_delta,
          reason: decision.reason,
          confidence: decision.confidence,
          span_quote_sha256: decision.quote_sha256,
          turn_rewrite_count: turnRewriteCount + 1,
        };
        breakerSuccess();
        return finish({ status: "ok", reason: "violation_detected", action: "rewrite" });
      }
      breakerSuccess();
      if (decision.action === "none") {
        return finish({ status: "ok", reason: "no_violation", action: "none" });
      }
      return finish({
        status: "ok", reason: "violation_detected", action: "audit_only",
        rollback: decision.reason,
      });
    } catch (error) {
      if (myInflight && isStale()) {
        const why = cancelReasonValue();
        return finish({ status: "late_discard", reason: why, action: "skipped", rollback: why });
      }
      return finish({
        status: "failed", reason: "review_failed", action: "failed",
        rollback: "review_failed", code: safeErrorCode(error),
      });
    } finally {
      if (inflight === myInflight) inflight = null;
      if (lease && !leaseReleased) {
        leaseReleased = true;
        try { capacity?.release?.(lease); } catch { /* lease cleanup best effort */ }
      }
    }
  }

  function close(closeReason = "session_shutdown") {
    closed = true;
    cancelInflight(closeReason);
    reviewedHashes.clear();
    rewriteCounts.clear();
  }

  return {
    reviewAssistantMessage,
    noteContext,
    setUserRequest,
    close,
    snapshot() {
      return {
        closed,
        state: { ...state },
        breaker: { ...breaker },
        inflight: Boolean(inflight),
      };
    },
  };
}
