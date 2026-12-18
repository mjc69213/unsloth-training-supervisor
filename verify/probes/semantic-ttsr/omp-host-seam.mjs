// Explicit test-only seam for the isolated OMP semantic-TTSR runner.
//
// Loaded only into the child OMP process via SUPERVISOR_OMP_COORDINATOR_MODULE.
// It wraps the real production createSemanticStreamCoordinator and fixes the
// snapshot to the job's synthetic host rules (so rule IDs are preserved and
// user memory is not read). No production file or global config is changed.

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createSemanticStreamCoordinator as createRealCoordinator } from "../../../adapters/semantic-stream-coordinator.mjs";
import {
  createShadowGateway,
  shadowGatewayContract,
} from "../../../adapters/shadow-gateway.mjs";
import { buildIndexFromHostSnapshot } from "../../../src/semantic-rule-matcher.mjs";
import {
  createSimulatedJudge,
  extractRuleCardIndices,
} from "./provider-fixture.mjs";
import {
  applyConfirmationDecision,
  detectJudgeStage,
  parseConfirmationModelFacts,
  summarizeConfirmationFacts,
} from "./confirmation-telemetry.mjs";
import { createSyntheticRuleContractRegistry } from "./synthetic-rule-contracts.mjs";

function appendRecord(path, record) {
  if (!path) return;
  try {
    appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Observation failure must not affect host streaming.
  }
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("");
}

function messagesText(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => messageText(message?.content)).join("\n");
}

function parseJsonObject(raw) {
  try {
    const value = JSON.parse(String(raw ?? ""));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function stageInfo(messages, ruleIdByIndex, responseSchema) {
  const stage = detectJudgeStage(messages, responseSchema);
  if (stage.phase === "confirmation") {
    const ruleId = Number.isInteger(stage.candidate_rule_index)
      ? ruleIdByIndex.get(stage.candidate_rule_index) : null;
    return {
      phase: "confirmation",
      candidate_rule_index: stage.candidate_rule_index,
      candidate_rule_ids: typeof ruleId === "string" ? [ruleId] : [],
    };
  }
  const indices = extractRuleCardIndices(messages);
  return {
    phase: "match",
    candidate_rule_index: null,
    candidate_rule_ids: indices.map((index) => ruleIdByIndex.get(index)).filter((id) => typeof id === "string"),
  };
}

function statusFromRaw(phase, raw) {
  if (phase === "confirmation") {
    return parseConfirmationModelFacts(raw).ok ? "completed" : "invalid";
  }
  const parsed = parseJsonObject(raw);
  if (!parsed) return "invalid";
  if (!Array.isArray(parsed.matches)) return "invalid";
  return parsed.matches.length > 0 ? "violation" : "clean";
}

function mappedCallStatus(decision, call) {
  if (call.status === "timeout" || call.status === "failed" || call.status === "invalid") {
    return call.status;
  }
  const action = decision?.action;
  if (action === "retry" || action === "stop") return "violation";
  const status = decision?.status;
  if (status === "timeout" || decision?.reason === "model_timeout" || decision?.reason === "interaction_budget_exhausted") {
    return "timeout";
  }
  if (status === "invalid") return "invalid";
  if (status === "failed" || status === "unavailable" || status === "incomplete") return "failed";
  return "clean";
}

function requestAudit(messages, raw) {
  const list = Array.isArray(messages) ? messages : [];
  const text = list
    .map((message) => typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? ""))
    .join("\n");
  return {
    model_messages_sha256: createHash("sha256").update(JSON.stringify(list)).digest("hex"),
    request_chars: text.length,
    rule_page_indices: extractRuleCardIndices(list),
    raw_response_sha256: typeof raw === "string"
      ? createHash("sha256").update(raw).digest("hex")
      : null,
  };
}

function modelCallTelemetry(phase, raw, ruleIdByIndex, candidateRuleIndex = null) {
  if (phase === "confirmation") {
    const facts = parseConfirmationModelFacts(raw);
    return {
      candidate_rule_index: candidateRuleIndex,
      confirmed_rule_index: null,
      model_facts_status: facts.code,
      confirmation_facts: facts.facts,
      raw_outcome: facts.ok ? "facts_present" : facts.code,
      matched_rule_ids: facts.ok ? [] : null,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(raw ?? ""));
  } catch {
    return { raw_outcome: "non_json", matched_rule_ids: null, candidate_rule_index: null, confirmed_rule_index: null, model_facts_status: null, confirmation_facts: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { raw_outcome: "unexpected_shape", matched_rule_ids: null, candidate_rule_index: null, confirmed_rule_index: null, model_facts_status: null, confirmation_facts: null };
  }
  if (!Array.isArray(parsed.matches)) {
    return { raw_outcome: "unexpected_shape", matched_rule_ids: null };
  }
  const matchedRuleIds = parsed.matches
    .map((match) => ruleIdByIndex.get(match?.rule_index))
    .filter((id) => typeof id === "string");
  return {
    raw_outcome: parsed.matches.length > 0 ? "candidate_match" : "clean",
    matched_rule_ids: matchedRuleIds,
    candidate_rule_index: null,
    confirmed_rule_index: null,
    model_facts_status: null,
    confirmation_facts: null,
  };
}

function scopeFor(input, preflight) {
  if (preflight) return "tool";
  const phase = String(input?.phase ?? "");
  if (phase.includes("thinking")) return "thinking";
  if (phase.includes("tool")) return "tool";
  return "text";
}

function findReminderMessage(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const text = messageText(list[i]?.content);
    if (text.includes("命中规则")) return text;
  }
  return null;
}

export function createSemanticStreamCoordinator(options = {}) {
  const jobPath = process.env.SUPERVISOR_OMP_TEST_JOB_PATH;
  const observationPath = process.env.SUPERVISOR_OMP_TEST_OBSERVATIONS || "";
  if (!jobPath) throw new Error("OMP runner seam requires SUPERVISOR_OMP_TEST_JOB_PATH");
  const job = JSON.parse(readFileSync(jobPath, "utf8"));
  const cwd = options.cwd || job.cwd || process.cwd();
  const agentDir = options.agentDir || process.env.PI_CODING_AGENT_DIR || cwd;
  const env = options.env || process.env;
  const turns = Array.isArray(job.turns) ? job.turns : [];
  const turnTexts = turns.map((turn) => String(turn?.user ?? ""));
  const rules = job.rules ?? {};
  const contextFiles = rules.context_files ?? [];
  const resolvedTtsrRules = rules.resolved_ttsr_rules ?? [];
  const publishedMemoryEntries = rules.published_memory_entries ?? [];
  const snapshotMeta = {
    origin: "omp_test_seam_job_rules",
    context_files_source: "job.rules.context_files",
    context_files_count: contextFiles.length,
    resolved_ttsr_rules_status: "provided_by_job",
    resolved_ttsr_rules_count: resolvedTtsrRules.length,
    source_completeness: "complete",
    known_limitation: "production OMP cannot expose resolved native TTSR rule set; this isolated seam injects job rules explicitly",
  };
  const built = buildIndexFromHostSnapshot({
    host: "omp",
    cwd,
    contextFiles,
    resolvedTtsrRules,
    publishedMemoryEntries,
    memoryCatalog: null,
    snapshotMeta,
  });
  const ruleIdByIndex = new Map(
    (built?.index?.entries ?? []).map((entry) => [entry.index, entry.rule_id]),
  );
  const fixtureMode = job.judge?.fixture?.mode ?? job.case_fixture_mode ?? "scripted";
  const judgeReal = job.judge?.mode === "real-4b";
  const useSimulatedJudge = !judgeReal || fixtureMode === "timeout" || fixtureMode === "judge_error";
  const simulatedMode = fixtureMode === "timeout"
    ? "timeout"
    : fixtureMode === "judge_error"
      ? "error"
      : fixtureMode;
  const judgeModeLabel = judgeReal ? "real-4b" : "simulated";
  const maxRetries = Number.isFinite(Number(job.limits?.max_retries))
    ? Math.max(0, Math.floor(Number(job.limits.max_retries)))
    : 1;

  let current = { turn: 1, attempt: 1, scope: "text" };
  let pendingCalls = [];
  let lastTurnByRequest = 1;
  const lastReminderRuleIds = new Map();
  const remindedAttempts = new Set();
  let lastSnapshot = null;

  // Observe the isolated main-provider fixture requests at the actual host
  // fetch boundary. This records only requests addressed to job.provider.base_url
  // and never changes routing, request payloads, or responses.
  let providerRequestSeq = 0;
  const providerBaseUrl = String(job.provider?.base_url ?? "").replace(/\/$/u, "");
  const providerObserverKey = Symbol.for("supervisor.omp.providerFetchObserver");
  if (providerBaseUrl && typeof globalThis.fetch === "function" && !globalThis[providerObserverKey]) {
    try {
      Object.defineProperty(globalThis, providerObserverKey, { value: true, configurable: false });
    } catch { /* best effort */ }
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async function supervisedFetch(input, init) {
      try {
        const url = typeof input === "string" ? input : input?.url;
        const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();
        const normalizedUrl = typeof url === "string" ? url.replace(/\/$/u, "") : "";
        if (method === "POST" && normalizedUrl.startsWith(providerBaseUrl) && normalizedUrl.includes("/chat/completions")) {
          let rawBody = init?.body;
          if (rawBody === undefined && input && typeof input.clone === "function") {
            try { rawBody = await input.clone().text(); } catch { /* ignore */ }
          }
          let textBody = null;
          if (typeof rawBody === "string") textBody = rawBody;
          else if (rawBody instanceof Uint8Array) textBody = new TextDecoder().decode(rawBody);
          else if (rawBody instanceof ArrayBuffer) textBody = new TextDecoder().decode(new Uint8Array(rawBody));
          if (textBody) {
            const parsed = JSON.parse(textBody);
            const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
            providerRequestSeq += 1;
            appendRecord(observationPath, {
              kind: "provider_request",
              turn: lastTurnByRequest,
              request_index: providerRequestSeq,
              message_count: messages.length,
              prompt_sha256: createHash("sha256").update(JSON.stringify(messages)).digest("hex"),
              model: parsed?.model ?? null,
              stream: parsed?.stream === true,
            });
          }
        }
      } catch { /* observation failure must not affect host request */ }
      return originalFetch.call(this, input, init);
    };
  }

  function turnFor(input) {
    const request = typeof input?.request === "string"
      ? input.request
      : typeof input?.context?.request === "string"
        ? input.context.request
        : "";
    if (request) {
      const exact = turnTexts.findIndex((text) => text === request);
      if (exact >= 0) {
        lastTurnByRequest = exact + 1;
        return exact + 1;
      }
      const contained = turnTexts.findIndex((text) => text && request.includes(text));
      if (contained >= 0) {
        lastTurnByRequest = contained + 1;
        return contained + 1;
      }
    }
    return lastTurnByRequest;
  }

  function gatewayFactory({ maxTokens, timeoutMs } = {}) {
    if (useSimulatedJudge) {
      return createSimulatedJudge({
        fixture: job.judge?.fixture ?? { rules: [] },
        mode: simulatedMode,
        index: built.index,
        onCall: (call) => {
          pendingCalls.push({
            phase: call.phase ?? null,
            candidate_rule_ids: call.candidate_rule_ids ?? [],
            status: call.status ?? "failed",
            latency_ms: call.latency_ms ?? 0,
            judge_mode: judgeModeLabel,
            simulation_layer: call.simulation_layer ?? `scripted-judge-${simulatedMode}-fault`,
            candidate_rule_index: Number.isInteger(call.candidate_rule_index) ? call.candidate_rule_index : null,
            confirmed_rule_index: Number.isInteger(call.confirmed_rule_index) ? call.confirmed_rule_index : null,
            model_facts_status: call.model_facts_status ?? null,
            confirmation_facts: call.confirmation_facts ?? null,
            matched_rule_ids: Array.isArray(call.matched_rule_ids) ? call.matched_rule_ids : null,
            raw_outcome: typeof call.raw_outcome === "string" ? call.raw_outcome : null,
            error_code: call.error_code ?? null,
          });
        },
      })({ maxTokens, timeoutMs });
    }
    const gateway = createShadowGateway();
    return async function request({ messages, signal, responseSchema } = {}) {
      const startedAt = Date.now();
      const info = stageInfo(messages, ruleIdByIndex, responseSchema);
      try {
        const raw = await gateway({
          group: shadowGatewayContract.group,
          messages,
          signal,
          responseSchema,
        });
        const telemetry = modelCallTelemetry(info.phase, raw, ruleIdByIndex, info.candidate_rule_index);
        pendingCalls.push({
          phase: info.phase,
          candidate_rule_ids: info.candidate_rule_ids,
          status: statusFromRaw(info.phase, raw),
          latency_ms: Math.max(0, Date.now() - startedAt),
          judge_mode: "real-4b",
          simulation_layer: null,
          gateway_group: shadowGatewayContract.group,
          gateway_endpoint: shadowGatewayContract.endpoint,
          ...telemetry,
          ...requestAudit(messages, raw),
          error_code: null,
        });
        return raw;
      } catch (error) {
        const timedOut = error?.code === "timeout" || error?.name === "AbortError" ||
          error?.code === "ABORT_ERR" || signal?.aborted === true;
        pendingCalls.push({
          phase: info.phase,
          candidate_rule_ids: info.candidate_rule_ids,
          status: timedOut ? "timeout" : "failed",
          latency_ms: Math.max(0, Date.now() - startedAt),
          judge_mode: "real-4b",
          simulation_layer: null,
          gateway_group: shadowGatewayContract.group,
          gateway_endpoint: shadowGatewayContract.endpoint,
          matched_rule_ids: null,
          raw_outcome: null,
          ...requestAudit(messages, null),
          error_code: timedOut ? "timeout" : "failed",
        });
        throw error;
      }
    };
  }

  const base = createRealCoordinator({
    host: "omp",
    cwd,
    agentDir,
    env,
    memoryCatalogProvider: async () => null,
    matcherDefaults: {
      ruleContracts: createSyntheticRuleContractRegistry(),
      pageTimeoutMs: Number(job.limits?.page_timeout_ms) || 25000,
      minPageTimeoutMs: 1,
      maxPages: 4,
    },
    budgetMs: Number(job.limits?.budget_ms) || 35000,
    maxCorrections: maxRetries,
    gatewayFactory,
    log: options.log,
  });

  async function prepareSnapshot(input = {}) {
    const snapshot = await base.prepareSnapshot({
      ...input,
      host: "omp",
      cwd,
      contextFiles,
      resolvedTtsrRules,
      publishedMemoryEntries,
      extraEntries: [],
      memoryCatalog: null,
      includeMemoryCatalog: false,
      snapshotMeta,
    });
    lastSnapshot = snapshot;
    appendRecord(observationPath, {
      kind: "snapshot",
      turn: lastTurnByRequest,
      status: "ready",
      rule_count: snapshot?.index?.entries?.length ?? 0,
      catalog_hash: snapshot?.index?.catalog_hash ?? null,
      resolved_ttsr_rules_status: "provided_by_job",
      source_completeness: "complete",
      seam: "omp_test_coordinator_module",
    });
    return snapshot;
  }

  async function runCheck(input, preflight, method) {
    const turn = turnFor(input);
    const attempt = Number.isFinite(Number(input?.attempt)) ? Number(input.attempt) : 1;
    const scope = scopeFor(input, preflight);
    const reviewTurnId = typeof input?.reviewTurnId === "string" && input.reviewTurnId.trim()
      ? input.reviewTurnId.trim() : null;
    const requestHash = typeof input?.requestHash === "string" && input.requestHash
      ? input.requestHash : null;
    current = { turn, attempt, scope };
    if (attempt > 1) {
      const reminder = findReminderMessage(input?.context?.messages);
      const key = `${turn}:${attempt}`;
      if (reminder && !remindedAttempts.has(key)) {
        remindedAttempts.add(key);
        appendRecord(observationPath, {
          kind: "reminder",
          turn,
          attempt,
          scope,
          message: reminder,
          ruleIds: lastReminderRuleIds.get(turn) ?? [],
        });
      }
    }
    if (preflight && input?.toolCall && typeof input.toolCall === "object") {
      appendRecord(observationPath, {
        kind: "tool_attempt",
        turn,
        attempt,
        scope: "tool",
        id: input.toolCall.id ?? null,
        name: input.toolCall.name ?? input.toolCall.toolName ?? null,
        arguments: input.toolCall.arguments ?? input.toolCall.args ?? {},
      });
    }
    pendingCalls = [];
    const startedAt = Date.now();
    let decision;
    try {
      // One interaction per turn+attempt: cache hits must not hide an actual
      // second violation, and the Pi filter enforces the retry budget.
      decision = await method.call(base, {
        ...input,
        requestId: `omp-ct:t${turn}:a${attempt}`,
      });
    } finally {
      // pendingCalls stays populated for the decision record path below.
    }
    const calls = pendingCalls;
    pendingCalls = [];
    applyConfirmationDecision(calls, decision, ruleIdByIndex);
    const finalStatus = mappedCallStatus(decision, {});
    for (const call of calls) {
      appendRecord(observationPath, {
        kind: "judge_call",
        turn,
        attempt,
        scope,
        candidate_rule_ids: call.candidate_rule_ids ?? [],
        status: call.status === "timeout" || call.status === "failed" || call.status === "invalid"
          ? call.status
          : finalStatus,
        latency_ms: call.latency_ms ?? 0,
        judge_mode: call.judge_mode ?? judgeModeLabel,
        simulation_layer: call.simulation_layer ?? null,
        gateway_group: call.gateway_group ?? null,
        gateway_endpoint: call.gateway_endpoint ?? null,
        phase: call.phase ?? null,
        candidate_rule_index: call.candidate_rule_index ?? null,
        confirmed_rule_index: call.confirmed_rule_index ?? null,
        adjudication_status: call.adjudication_status ?? null,
        rule_contract_hash: call.rule_contract_hash ?? null,
        model_facts_status: call.model_facts_status ?? null,
        confirmation_facts: call.confirmation_facts ?? null,
        review_turn_id: reviewTurnId,
        request_hash: requestHash,
        matched_rule_ids: call.matched_rule_ids ?? null,
        raw_outcome: call.raw_outcome ?? null,
        model_messages_sha256: call.model_messages_sha256 ?? null,
        request_chars: Number.isFinite(call.request_chars) ? call.request_chars : null,
        rule_page_indices: Array.isArray(call.rule_page_indices) ? call.rule_page_indices : null,
        raw_response_sha256: call.raw_response_sha256 ?? null,
        error_code: call.error_code ?? null,
      });
    }
    const action = decision?.action ?? "allow";
    const status = decision?.status ?? (action === "retry" || action === "stop" ? "violation" : "clean");
    const ruleIds = Array.isArray(decision?.ruleIds) ? decision.ruleIds : [];
    if (action === "retry" || action === "stop") {
      lastReminderRuleIds.set(turn, ruleIds);
    }
    appendRecord(observationPath, {
      kind: "decision",
      turn,
      attempt,
      scope,
      action,
      status,
      reason: decision?.reason ?? null,
      error_code: typeof decision?.error_code === "string" ? decision.error_code : null,
      ruleIds,
      confirmed_candidate_id: typeof decision?.confirmed_candidate_id === "string"
        ? decision.confirmed_candidate_id : null,
      rule_contract_hash: typeof decision?.rule_contract_hash === "string"
        ? decision.rule_contract_hash : null,
      reminder: typeof decision?.reminder === "string" ? decision.reminder : "",
      candidate_rule_ids: calls.flatMap((call) => call.candidate_rule_ids ?? []),
      review_turn_id: reviewTurnId,
      request_hash: requestHash,
      latency_ms: Math.max(0, Date.now() - startedAt),
      max_retries: maxRetries,
      seam: "omp_test_coordinator_module",
    });
    return decision;
  }

  return {
    contract_version: base.contract_version,
    prepareSnapshot,
    checkCheckpoint(input = {}) {
      return runCheck(input, false, base.checkCheckpoint);
    },
    preflightToolCall(input = {}) {
      return runCheck(input, true, base.preflightToolCall);
    },
    beginInteraction(reviewTurnId) {
      return typeof base.beginInteraction === "function" ? base.beginInteraction(reviewTurnId) : false;
    },
    finishInteraction(reviewTurnId, reason) {
      return typeof base.finishInteraction === "function" ? base.finishInteraction(reviewTurnId, reason) : false;
    },
    close() {
      return base.close?.();
    },
    snapshotState() {
      return base.snapshotState?.();
    },
  };
}

export default createSemanticStreamCoordinator;
