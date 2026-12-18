// Isolated test coordinator seam for the Pi 1.9.0 host acceptance runner.
//
// Production Pi hook (`adapters/pi-cli-hook.mjs`) is NOT modified. The hook
// imports this module only when SUPERVISOR_PI_COORDINATOR_MODULE points at it.
// This seam wires `job.rules` (context_files / ttsr / published memory) into
// the production semantic-stream coordinator and production rule matcher. For
// `job.judge.mode === "real-4b"` it delegates to the production shadow gateway
// (`group/drc-local-supervisor`, fp_ollama). Simulated/fault layers are used
// only when the job explicitly asks for them and are labeled with
// `simulation_layer`.
//
// Every emitted decision/judge record is observed from the real coordinator
// and real gateway calls; this module never invents allow/interrupt/retry.

import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const jobPath = process.env.PI_HOST_JOB_PATH;
if (!jobPath) throw new Error("PI_HOST_JOB_PATH is required");
const job = JSON.parse(readFileSync(jobPath, "utf8"));
const repoRoot = process.env.PI_HOST_RUNNER_REPO_ROOT;
if (!repoRoot) throw new Error("PI_HOST_RUNNER_REPO_ROOT is required");
const logPath = process.env.PI_HOST_COORDINATOR_LOG || "";
const turnFilePath = process.env.PI_HOST_TURN_FILE || "";

function readTurnState() {
  if (!turnFilePath) return { turn: 1, turn_id: null };
  try {
    const parsed = JSON.parse(readFileSync(turnFilePath, "utf8"));
    return {
      turn: Number.isInteger(parsed?.turn) && parsed.turn > 0 ? parsed.turn : 1,
      turn_id: typeof parsed?.turn_id === "string" && parsed.turn_id ? parsed.turn_id : null,
    };
  } catch {
    return { turn: 1, turn_id: null };
  }
}

function fragmentSha256(kind, input) {
  let fragment = "";
  if (kind === "preflight") {
    const args = input?.toolCall?.arguments ?? input?.toolArgs ?? null;
    if (typeof args === "string") fragment = args;
    else if (args !== null && args !== undefined) {
      try { fragment = JSON.stringify(args); } catch { fragment = ""; }
    }
  } else if (typeof input?.text === "string") {
    fragment = input.text;
  }
  return createHash("sha256").update(fragment).digest("hex");
}

function logRecord(record) {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    /* diagnostics must never affect the host path */
  }
}

const importFromRepo = (relativePath) => import(pathToFileURL(join(repoRoot, relativePath)).href);
const { createPiSemanticCoordinator } = await importFromRepo("adapters/pi-semantic-coordinator.mjs");
const { buildIndexFromHostSnapshot } = await importFromRepo("src/semantic-rule-matcher.mjs");
const { createShadowGateway, shadowGatewayContract } = await importFromRepo("adapters/shadow-gateway.mjs");
const { createSimulatedJudge, extractRuleCardIndices } = await importFromRepo(
  "verify/probes/semantic-ttsr/provider-fixture.mjs",
);
const { applyConfirmationDecision, detectJudgeStage, parseConfirmationModelFacts } = await importFromRepo(
  "verify/probes/semantic-ttsr/confirmation-telemetry.mjs",
);
const { createSyntheticRuleContractRegistry } = await importFromRepo(
  "verify/probes/semantic-ttsr/synthetic-rule-contracts.mjs",
);

const judgeMode = job.judge?.mode ?? "simulated";
const fixtureModeRaw = job.judge?.fixture?.mode ?? job.case_fixture_mode ?? "scripted";
const fixtureMode = fixtureModeRaw === "judge_error" ? "error" : fixtureModeRaw;
const fixture = job.judge?.fixture ?? { rules: [] };
const faultMode = fixtureMode === "timeout" || fixtureMode === "error";

function requestAudit(req, raw) {
  const messages = Array.isArray(req?.messages) ? req.messages : [];
  const text = messages
    .map((message) => typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? ""))
    .join("\n");
  return {
    model_messages_sha256: createHash("sha256").update(JSON.stringify(messages)).digest("hex"),
    request_chars: text.length,
    rule_page_indices: extractRuleCardIndices(messages),
    raw_response_sha256: typeof raw === "string"
      ? createHash("sha256").update(raw).digest("hex")
      : null,
  };
}

function parseRawCall(req, raw, startedAt, ruleIdByIndex, responseSchema) {
  const stage = detectJudgeStage(req?.messages, responseSchema);
  const latencyMs = Math.max(0, Date.now() - startedAt);
  if (stage.phase === "confirmation") {
    const facts = parseConfirmationModelFacts(raw);
    return {
      phase: "confirmation",
      candidate_rule_index: stage.candidate_rule_index,
      confirmed_rule_index: null,
      model_facts_status: facts.code,
      confirmation_facts: facts.facts,
      raw_outcome: facts.ok ? "facts_present" : facts.code,
      matched_rule_ids: facts.ok ? [] : null,
      latency_ms: latencyMs,
    };
  }
  let rawOutcome = "raw";
  let matchedRuleIds = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.matches)) {
      rawOutcome = parsed.matches.length > 0 ? "candidate_match" : "clean";
      matchedRuleIds = parsed.matches
        .map((match) => ruleIdByIndex.get(match?.rule_index))
        .filter((id) => typeof id === "string");
    } else {
      rawOutcome = "unexpected_shape";
    }
  } catch {
    rawOutcome = "non_json";
  }
  return {
    phase: "match",
    candidate_rule_index: null,
    confirmed_rule_index: null,
    model_facts_status: null,
    confirmation_facts: null,
    raw_outcome: rawOutcome,
    matched_rule_ids: matchedRuleIds,
    latency_ms: latencyMs,
  };
}

export function createCoordinator(options = {}) {
  const cwd = typeof options.cwd === "string" && options.cwd ? options.cwd : (job.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const built = buildIndexFromHostSnapshot({
    host: "pi",
    cwd,
    contextFiles: job.rules?.context_files ?? [],
    resolvedTtsrRules: job.rules?.resolved_ttsr_rules ?? [],
    publishedMemoryEntries: job.rules?.published_memory_entries ?? [],
  });
  const { catalog, index } = built;
  const ruleIdByIndex = new Map();
  for (const entry of index.entries ?? []) ruleIdByIndex.set(entry.index, entry.rule_id);

  let activeContext = null;

  function recordGatewayCall(record) {
    if (!activeContext) return;
    activeContext.calls.push(record);
  }

  function makeRealGateway(gatewayOptions = {}) {
    const inner = createShadowGateway({
      maxTokens: gatewayOptions.maxTokens,
      timeoutMs: gatewayOptions.timeoutMs,
    });
    return async function request(req) {
      const startedAt = Date.now();
      const indices = extractRuleCardIndices(req?.messages);
      const candidateIds = indices.map((idx) => ruleIdByIndex.get(idx)).filter(Boolean);
      try {
        const raw = await inner(req);
        const parsedInfo = parseRawCall(req, raw, startedAt, ruleIdByIndex, req?.responseSchema);
        recordGatewayCall({
          candidate_rule_ids: candidateIds,
          status: "returned",
          judge_mode: "real-4b",
          simulation_layer: null,
          gateway_group: shadowGatewayContract.group,
          gateway_endpoint: shadowGatewayContract.endpoint,
          ...parsedInfo,
          ...requestAudit(req, raw),
        });
        return raw;
      } catch (error) {
        recordGatewayCall({
          candidate_rule_ids: candidateIds,
          status: error?.code === "timeout" ? "timeout" : "failed",
          judge_mode: "real-4b",
          simulation_layer: null,
          gateway_group: shadowGatewayContract.group,
          gateway_endpoint: shadowGatewayContract.endpoint,
          phase: "unknown",
          raw_outcome: "error",
          matched_rule_ids: null,
          ...requestAudit(req, null),
          error_code: error?.code ?? "gateway_error",
          latency_ms: Math.max(0, Date.now() - startedAt),
        });
        throw error;
      }
    };
  }

  function makeSimulatedGateway(gatewayOptions = {}) {
    const simulatedMode = judgeMode === "real-4b" && fixtureMode === "error" ? "error" : fixtureMode;
    const simulator = createSimulatedJudge({
      fixture,
      mode: simulatedMode,
      index,
      latencyMs: job.judge?.fixture_latency_ms ?? 1,
      onCall: (info) => {
        recordGatewayCall({
          ...info,
          gateway_group: shadowGatewayContract.group,
          gateway_endpoint: shadowGatewayContract.endpoint,
          simulation_seam: "isolated_job_coordinator_simulated_judge",
        });
      },
    });
    return simulator({
      maxTokens: gatewayOptions.maxTokens,
      timeoutMs: gatewayOptions.timeoutMs,
    });
  }

  const gatewayFactory = (gatewayOptions = {}) => {
    if (judgeMode === "real-4b" && !faultMode) return makeRealGateway(gatewayOptions);
    return makeSimulatedGateway(gatewayOptions);
  };

  const coordinator = createPiSemanticCoordinator({
    cwd,
    env,
    gatewayFactory,
    matcherDefaults: {
      ruleContracts: createSyntheticRuleContractRegistry(),
    },
  });

  const originalPrepareSnapshot = coordinator.prepareSnapshot.bind(coordinator);
  coordinator.prepareSnapshot = async (input = {}) => {
    // Use the real coordinator's explicit-index snapshot path so its internal
    // `snapshots`/`latestSnapshot` cache receives the job.rules index.
    const snapshot = await originalPrepareSnapshot({
      host: "pi",
      cwd: input?.cwd ?? cwd,
      index,
      catalog,
    });
    logRecord({
      event: "coordinator_seam",
      seam: "isolated_job_rules_coordinator",
      case_id: job.case_id ?? null,
      rule_count: index.entries?.length ?? 0,
      catalog_hash: index.catalog_hash ?? null,
      judge_mode: judgeMode,
      fixture_mode: fixtureMode,
      rules_source: "job.rules",
    });
    return snapshot;
  };

  function flushJudgeCalls(decision, ctx) {
    const calls = ctx.calls ?? [];
    applyConfirmationDecision(calls, decision, ruleIdByIndex);
    const decisionStatus = decision.action === "retry" || decision.action === "stop"
      ? "violation"
      : (decision.status ?? (decision.action === "allow" ? "clean" : "unknown"));
    for (const call of calls) {
      let status = call.status;
      if (status === "timeout" || status === "failed" || status === "invalid") {
        // Preserve explicit transport/fault statuses observed from the call.
      } else if (decision.action === "retry" || decision.action === "stop") {
        status = "violation";
      } else if (decisionStatus === "clean") {
        status = "clean";
      } else {
        status = decisionStatus;
      }
      const record = {
        event: "judge_call",
        seam: "isolated_job_rules_coordinator",
        turn: ctx.turn ?? 1,
        turn_id: ctx.turn_id ?? null,
        attempt: ctx.attempt,
        is_retry: ctx.isRetry,
        scope: ctx.scope,
        fragment_sha256: ctx.fragmentSha256 ?? null,
         phase: call.phase ?? null,
         candidate_rule_ids: call.candidate_rule_ids ?? [],
         status,
         latency_ms: Number.isFinite(call.latency_ms) ? call.latency_ms : 0,
         judge_mode: call.judge_mode ?? (judgeMode === "real-4b" ? "real-4b" : "simulated"),
         simulation_layer: call.simulation_layer ?? null,
         gateway_group: call.gateway_group ?? null,
         gateway_endpoint: call.gateway_endpoint ?? null,
         candidate_rule_index: call.candidate_rule_index ?? null,
         confirmed_rule_index: call.confirmed_rule_index ?? null,
         adjudication_status: call.adjudication_status ?? null,
         rule_contract_hash: call.rule_contract_hash ?? null,
         model_facts_status: call.model_facts_status ?? null,
         confirmation_facts: call.confirmation_facts ?? null,
         review_turn_id: ctx.reviewTurnId ?? null,
         request_hash: ctx.requestHash ?? null,
         raw_outcome: call.raw_outcome ?? null,
         error_code: call.error_code ?? null,
         matched_rule_ids: Array.isArray(call.matched_rule_ids) ? call.matched_rule_ids : null,
         verdict_final: null,
         model_messages_sha256: call.model_messages_sha256 ?? null,
        request_chars: Number.isFinite(call.request_chars) ? call.request_chars : null,
        rule_page_indices: Array.isArray(call.rule_page_indices) ? call.rule_page_indices : null,
        raw_response_sha256: call.raw_response_sha256 ?? null,
      };
      logRecord(record);
    }
  }

  function wrapDecisionMethod(methodName, kind) {
    const original = coordinator[methodName].bind(coordinator);
    coordinator[methodName] = async (input = {}) => {
      const turnState = readTurnState();
      const contextualInput = input;
      const reviewTurnId = typeof contextualInput?.reviewTurnId === "string" && contextualInput.reviewTurnId.trim()
        ? contextualInput.reviewTurnId.trim() : null;
      const requestHash = typeof contextualInput?.requestHash === "string" && contextualInput.requestHash
        ? contextualInput.requestHash : null;
      const attempt = Number.isInteger(contextualInput.attempt) && contextualInput.attempt > 0 ? contextualInput.attempt : 1;
      const isRetry = contextualInput.isRetry === true || attempt > 1;
      const phase = typeof contextualInput.phase === "string" ? contextualInput.phase : null;
      const scope = kind === "preflight"
        ? "tool"
        : (phase && phase.startsWith("thinking") ? "thinking" : "text");
      const ctx = {
        turn: turnState.turn,
        turn_id: turnState.turn_id,
        reviewTurnId,
        requestHash,
        attempt,
        isRetry,
        phase,
        scope,
        fragmentSha256: fragmentSha256(kind, contextualInput),
        calls: [],
        toolCall: contextualInput.toolCall ?? null,
      };
      activeContext = ctx;
      logRecord({
        event: "coordinator_call",
        seam: "isolated_job_rules_coordinator",
        method: methodName,
        turn: turnState.turn,
        turn_id: turnState.turn_id,
        review_turn_id: reviewTurnId,
        request_hash: requestHash,
        attempt,
        isRetry,
        phase,
        scope,
        fragment_sha256: ctx.fragmentSha256,
        tool_name: contextualInput?.toolCall?.name ?? contextualInput?.toolName ?? null,
        tool_call_id: contextualInput?.toolCall?.id ?? contextualInput?.toolCallId ?? null,
        tool_call_arguments: contextualInput?.toolCall?.arguments ?? null,
        text: typeof contextualInput?.text === "string" ? contextualInput.text : null,
        thinking: typeof contextualInput?.thinking === "string" ? contextualInput.thinking : null,
      });
      let decision;
      try {
        decision = await original(contextualInput);
      } catch (error) {
        flushJudgeCalls({ action: "allow", status: "failed" }, ctx);
        activeContext = null;
        logRecord({
          event: "coordinator_decision",
          seam: "isolated_job_rules_coordinator",
          method: methodName,
          turn: turnState.turn,
          turn_id: turnState.turn_id,
          review_turn_id: reviewTurnId,
          request_hash: requestHash,
          attempt,
          isRetry,
          phase,
          scope,
          fragment_sha256: ctx.fragmentSha256,
          action: "error",
          status: "failed",
          reason: error?.code ?? error?.name ?? "coordinator_error",
          rule_ids: [],
          reminder: null,
          cache_reused: false,
          cache_reason: null,
        });
        throw error;
      }
      flushJudgeCalls(decision, ctx);
      activeContext = null;
      logRecord({
        event: "coordinator_decision",
        seam: "isolated_job_rules_coordinator",
        method: methodName,
        turn: turnState.turn,
        turn_id: turnState.turn_id,
        review_turn_id: reviewTurnId,
        request_hash: requestHash,
        attempt,
        isRetry,
        phase,
        scope,
        fragment_sha256: typeof decision.fragment_sha256 === "string" && decision.fragment_sha256
          ? decision.fragment_sha256 : ctx.fragmentSha256,
        action: decision.action,
        status: decision.status ?? null,
        reason: decision.reason ?? null,
        error_code: typeof decision.error_code === "string" ? decision.error_code : null,
        rule_ids: Array.isArray(decision.ruleIds) ? decision.ruleIds : [],
        reminder: typeof decision.reminder === "string" ? decision.reminder : null,
        correction_count: Number.isFinite(decision.correction_count) ? decision.correction_count : null,
        cache_reused: decision.cache_reused === true,
        cache_reason: typeof decision.cache_reason === "string" ? decision.cache_reason : null,
        tool_name: contextualInput?.toolCall?.name ?? null,
        tool_call_id: contextualInput?.toolCall?.id ?? null,
        tool_call_arguments: contextualInput?.toolCall?.arguments ?? null,
      });
      return decision;
    };
  }

  wrapDecisionMethod("checkCheckpoint", "checkpoint");
  wrapDecisionMethod("preflightToolCall", "preflight");
  logRecord({
    event: "coordinator_seam",
    seam: "isolated_job_rules_coordinator",
    case_id: job.case_id ?? null,
    judge_mode: judgeMode,
    fixture_mode: fixtureMode,
    rule_count: index.entries?.length ?? 0,
    catalog_hash: index.catalog_hash ?? null,
    rules_source: "job.rules",
    note: "production coordinator/matcher/shadow gateway used; job.rules injected at isolated coordinator seam",
  });
  return coordinator;
}

export default createCoordinator;
