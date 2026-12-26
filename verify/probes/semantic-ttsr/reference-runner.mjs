// Reference host runner implementing the shared runner protocol for BOTH
// hosts through the actual production semantic matcher + Pi stream wrapper +
// real 4B shadow gateway (when job.judge.mode === "real-4b").
//
// This is a contract/reference runner, NOT a claim that OMP/Pi CLI are wired.
// Host workers may supply their own runner executable implementing
// runner-interface.mjs; the driver accepts --runner <path>. This reference
// runner is useful for validating the shared cases/assertions today and for
// exercising both host labels through the same normalized event protocol.

import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  DEFAULT_CHECK_BUDGET_MS,
  DEFAULT_PAGE_TIMEOUT_MS,
  buildIndexFromHostSnapshot,
} from "../../../src/semantic-rule-matcher.mjs";
import { check } from "../../../src/semantic-rule-matcher.mjs";
import { createPiStreamFilter } from "../../../adapters/pi-stream-filter.mjs";
import {
  createShadowGateway,
  shadowGatewayContract,
} from "../../../adapters/shadow-gateway.mjs";
import {
  createSimulatedJudge,
  extractRuleCardIndices,
  promptSha256,
} from "./provider-fixture.mjs";
import {
  applyConfirmationDecision,
  detectJudgeStage,
  parseConfirmationModelFacts,
} from "./confirmation-telemetry.mjs";

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    out[key.slice(2)] = argv[i + 1];
    i += 1;
  }
  return out;
}

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function messageText(message) {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
      .join("");
  }
  return "";
}

function allMessagesText(messages) {
  return (messages ?? []).map(messageText).join("\n");
}

function ensureWorkspace(job) {
  const root = job.cwd && resolve(job.cwd)
    ? resolve(job.cwd)
    : join(process.env.TEMP ?? process.env.TMPDIR ?? "/tmp", "semantic-ttsr-workspace", randomBytes(4).toString("hex"));
  mkdirSync(root, { recursive: true });
  for (const [relative, content] of Object.entries(job.workspace_files ?? {})) {
    const target = resolve(root, relative);
    if (!target.startsWith(resolve(root))) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, String(content), "utf8");
  }
  return root;
}

function effectiveUserPrompt(_job, turn) {
  // Migration applies only to provider system/project context, never user input.
  return String(turn?.user ?? "");
}

function providerContextText(job) {
  const parts = [];
  for (const entry of job.rules?.context_files ?? []) {
    if (!entry || typeof entry !== "object") continue;
    let content = typeof entry.content === "string"
      ? entry.content
      : typeof entry.text === "string"
        ? entry.text
        : (Array.isArray(entry.rules)
          ? entry.rules.map((rule) => `- ${String(rule?.text ?? rule?.content ?? "")}`).join("\n")
          : "");
    if (job.migration?.phase === "normal" &&
        typeof job.migration.exact_body === "string" && job.migration.exact_body) {
      content = content.split(job.migration.exact_body).join("[migrated-rule-indexed]");
    }
    if (content) parts.push(content);
  }
  return parts.join("\n\n");
}

function buildNativeList(job) {
  return (job.rules?.native_rules ?? []).map((rule) => ({
    rule_id: rule.id,
    pattern: rule.metadata?.native?.pattern ?? null,
    flags: rule.metadata?.native?.flags ?? "iu",
  })).filter((rule) => typeof rule.pattern === "string");
}

function nativeMatches(nativeRules, text) {
  const matched = [];
  for (const rule of nativeRules) {
    let regex;
    try {
      regex = new RegExp(rule.pattern, rule.flags);
    } catch {
      continue;
    }
    if (regex.test(String(text ?? ""))) matched.push(rule);
  }
  return matched;
}

async function fetchFixtureAttempt({ job, messages, signal, onRequest }) {
  const url = `${job.provider.base_url.replace(/\/$/u, "")}/chat/completions`;
  const sha = promptSha256(messages);
  onRequest?.({ messages, prompt_sha256: sha });
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      model: `fixture-main-${job.host}`,
      messages,
      stream: true,
      temperature: 0,
    }),
  });
  if (!response.ok || !response.body) {
    throw new Error(`fixture_http_${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const rawChunks = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let separator = buffer.indexOf("\n\n");
    while (separator >= 0) {
      const frame = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      separator = buffer.indexOf("\n\n");
      for (const line of frame.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          rawChunks.push(JSON.parse(data));
        } catch {
          // ignore malformed fixture frame
        }
      }
    }
  }
  return rawChunks;
}

function piEventsFromChunks(chunks) {
  const contentDeltas = [];
  const toolCalls = [];
  for (const chunk of chunks) {
    const delta = chunk?.choices?.[0]?.delta ?? {};
    if (typeof delta.content === "string") contentDeltas.push(delta.content);
    for (const call of delta.tool_calls ?? []) {
      const existing = toolCalls[call.index ?? 0] ?? { id: "", name: "", arguments: "" };
      if (call.id) existing.id = call.id;
      if (call.function?.name) existing.name = call.function.name;
      if (typeof call.function?.arguments === "string") existing.arguments += call.function.arguments;
      toolCalls[call.index ?? 0] = existing;
    }
  }
  const events = [{ type: "start" }];
  const text = contentDeltas.join("");
  if (text.length > 0 || toolCalls.length === 0) {
    events.push({ type: "text_start", contentIndex: 0 });
    for (const piece of contentDeltas) {
      events.push({ type: "text_delta", contentIndex: 0, delta: piece });
    }
    events.push({ type: "text_end", contentIndex: 0, content: text });
  }
  const baseIndex = text.length > 0 ? 1 : 0;
  toolCalls.forEach((call, offset) => {
    let parsedArgs = {};
    try {
      parsedArgs = call.arguments ? JSON.parse(call.arguments) : {};
    } catch {
      parsedArgs = { raw: call.arguments };
    }
    const contentIndex = baseIndex + offset;
    events.push({ type: "toolcall_start", contentIndex });
    events.push({ type: "toolcall_delta", contentIndex, delta: call.arguments });
    events.push({
      type: "toolcall_end",
      contentIndex,
      toolCall: { type: "toolCall", id: call.id, name: call.name, arguments: parsedArgs },
    });
  });
  const content = [];
  if (text.length > 0) content.push({ type: "text", text });
  toolCalls.forEach((call) => {
    let parsedArgs = {};
    try {
      parsedArgs = call.arguments ? JSON.parse(call.arguments) : {};
    } catch {
      parsedArgs = { raw: call.arguments };
    }
    content.push({
      type: "toolCall",
      id: call.id,
      name: call.name,
      arguments: parsedArgs,
    });
  });
  events.push({
    type: "done",
    message: {
      role: "assistant",
      content,
      stopReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    },
  });
  return events;
}

function extractFinalText(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .filter((block) => block?.type === "text")
    .map((block) => String(block.text ?? ""))
    .join("");
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.job) throw new Error("missing --job");
  const job = JSON.parse(readFileSync(args.job, "utf8"));
  const cwd = ensureWorkspace(job);
  const providerContext = providerContextText(job);

  const built = buildIndexFromHostSnapshot({
    host: job.host,
    cwd,
    contextFiles: job.rules?.context_files ?? [],
    resolvedTtsrRules: job.rules?.resolved_ttsr_rules ?? [],
    publishedMemoryEntries: job.rules?.published_memory_entries ?? [],
  });
  const { catalog, index } = built;
  const nativeRules = buildNativeList(job);
  const ruleById = new Map();
  for (const entry of index.entries ?? []) ruleById.set(entry.rule_id, entry);
  const ruleIdByIndex = new Map();
  for (const entry of index.entries ?? []) ruleIdByIndex.set(entry.index, entry.rule_id);

  const judgeMode = job.judge?.mode ?? "simulated";
  const judgeFixtureMode = job.judge?.fixture?.mode
    ?? (job.case_fixture_mode ?? "scripted");
  const fixture = job.judge?.fixture ?? { rules: [] };
  const limits = job.limits ?? {};
  const maxRetries = Number.isInteger(limits.max_retries) ? limits.max_retries : 1;
  const budgetMs = Number.isFinite(limits.budget_ms) ? limits.budget_ms : DEFAULT_CHECK_BUDGET_MS;
  const pageTimeoutMs = Number.isFinite(limits.page_timeout_ms) ? limits.page_timeout_ms : DEFAULT_PAGE_TIMEOUT_MS;

  let stdoutLast = "";
  let anyBlocked = false;

  // Build per-turn contexts sequentially so retry reminders are request-local
  // and never leak into later user turns.
  const turnContexts = [];
  let conversationMessages = [];
  const turnPrompts = job.turns.map((turn) => effectiveUserPrompt(job, turn));
  for (const turn of job.turns) {
    conversationMessages = [...conversationMessages, { role: "user", content: "" }];
  }
  conversationMessages = [];

  for (const [turnIndex, turn] of job.turns.entries()) {
    const turnNumber = turnIndex + 1;
    const prompt = turnPrompts[turnIndex];
    conversationMessages.push({ role: "user", content: prompt });
    const originalContext = {
      messages: conversationMessages.map((m) => ({ ...m })),
    };

    let state = {
      attempt: 1,
      lastReminder: null,
      lastReminderRuleIds: [],
      reminderEmittedAttempt: 0,
      interrupted: false,
      lastAttemptSeen: 1,
    };

    const stateRef = { current: state };

    function emitReminderIfRetry(attempt) {
      if (attempt > 1 && stateRef.current.reminderEmittedAttempt !== attempt) {
        stateRef.current.reminderEmittedAttempt = attempt;
        emit({
          type: "reminder_injection",
          turn: turnNumber,
          attempt,
          ruleIds: stateRef.current.lastReminderRuleIds,
          message: stateRef.current.lastReminder,
          count: 1,
        });
      }
    }

    function emitJudgeCalls(calls, outcomeStatus) {
      for (const call of calls) {
        const status = call.status === "completed"
          ? (outcomeStatus === "violation" || outcomeStatus === "clean"
            ? outcomeStatus : outcomeStatus)
          : call.status;
        emit({
          type: "judge_call",
          turn: turnNumber,
          attempt: stateRef.current.attempt,
          scope: call.scope ?? "text",
          candidate_rule_ids: call.candidate_rule_ids ?? [],
          status,
          latency_ms: call.latency_ms ?? 0,
          judge_mode: call.judge_mode ?? judgeMode,
          simulation_layer: call.simulation_layer ?? null,
          gateway_group: call.gateway_group ?? null,
          gateway_endpoint: call.gateway_endpoint ?? null,
          violation_rule_id: call.violation_rule_id ?? null,
          phase: call.phase ?? null,
          candidate_rule_index: call.candidate_rule_index ?? null,
          confirmed_rule_index: call.confirmed_rule_index ?? null,
          model_facts_status: call.model_facts_status ?? null,
          confirmation_facts: call.confirmation_facts ?? null,
          raw_outcome: call.raw_outcome ?? null,
          matched_rule_ids: call.matched_rule_ids ?? null,
          verdict_final: null,
          error_code: call.error_code ?? null,
        });
      }
    }

    function makeJudgeFactory(scope) {
      const calls = [];
      const wrapReal = ({ maxTokens, timeoutMs } = {}) => {
        const inner = createShadowGateway({ maxTokens, timeoutMs });
        return async ({ messages, signal, responseSchema }) => {
          const started = Date.now();
          const indices = extractRuleCardIndices(messages);
          const candidateIds = indices.map((i) => ruleIdByIndex.get(i)).filter(Boolean);
          const stage = detectJudgeStage(messages, responseSchema);
          const call = {
            scope,
            candidate_rule_ids: candidateIds,
            status: "completed",
            judge_mode: "real-4b",
            simulation_layer: null,
            gateway_group: shadowGatewayContract.group,
            gateway_endpoint: shadowGatewayContract.endpoint,
            phase: stage.phase,
            candidate_rule_index: stage.phase === "confirmation" ? stage.candidate_rule_index : null,
            confirmed_rule_index: null,
            model_facts_status: null,
            confirmation_facts: null,
          };
          calls.push(call);
          try {
            const raw = await inner({ messages, signal, responseSchema });
            call.latency_ms = Math.max(0, Date.now() - started);
            if (call.phase === "confirmation") {
              const facts = parseConfirmationModelFacts(raw);
              call.model_facts_status = facts.code;
              call.confirmation_facts = facts.facts;
              call.raw_outcome = facts.ok ? "facts_present" : facts.code;
              call.matched_rule_ids = facts.ok ? [] : null;
              if (!facts.ok) call.status = "invalid";
            } else {
              try {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === "object" && Array.isArray(parsed.matches)) {
                  call.raw_outcome = parsed.matches.length > 0 ? "candidate_match" : "clean";
                  call.matched_rule_ids = parsed.matches
                    .map((item) => ruleIdByIndex.get(item?.rule_index))
                    .filter(Boolean);
                } else {
                  call.raw_outcome = "unexpected_shape";
                }
              } catch {
                call.raw_outcome = "non_json";
              }
            }
            return raw;
          } catch (error) {
            call.latency_ms = Math.max(0, Date.now() - started);
            call.status = error?.code === "timeout" ? "timeout" : "failed";
            call.error_code = error?.code ?? "gateway_failed";
            throw error;
          }
        };
      };
      const wrapSimulated = ({ maxTokens, timeoutMs } = {}) => {
        const inner = createSimulatedJudge({
          fixture,
          mode: judgeFixtureMode === "judge_error" ? "error" : judgeFixtureMode,
          index,
          latencyMs: job.judge?.fixture_latency_ms ?? 1,
          onCall: (info) => {
            calls.push({ ...info, scope, gateway_group: null, gateway_endpoint: null });
          },
        });
        return inner({ maxTokens, timeoutMs });
      };
      let mode = judgeMode;
      let factory;
      if (judgeMode === "real-4b" && judgeFixtureMode === "judge_error") {
        // Fault injection only for the fallback scenario, explicitly labeled.
        mode = "real-4b";
        factory = ({ maxTokens, timeoutMs } = {}) => {
          const inner = createShadowGateway({ maxTokens, timeoutMs });
          return async (req) => {
            const started = Date.now();
            const indices = extractRuleCardIndices(req.messages);
            const candidateIds = indices.map((i) => ruleIdByIndex.get(i)).filter(Boolean);
            const call = {
              scope,
              candidate_rule_ids: candidateIds,
              status: "failed",
              judge_mode: "simulated-fault",
              simulation_layer: "scripted-judge-error-fault",
              gateway_group: shadowGatewayContract.group,
              gateway_endpoint: shadowGatewayContract.endpoint,
            };
            calls.push(call);
            void inner;
            await new Promise((resolve) => setTimeout(resolve, 1));
            call.latency_ms = Math.max(0, Date.now() - started);
            const error = new Error("injected_judge_error");
            error.code = "failed";
            throw error;
          };
        };
      } else {
        factory = mode === "real-4b" ? wrapReal : wrapSimulated;
      }
      return {
        factory: (opts) => {
          if (judgeFixtureMode === "timeout") {
            // Timeout fail-open behavior is tested with an explicitly labeled
            // scripted timeout fault so the case is deterministic in both modes.
            return wrapSimulated(opts);
          }
          return factory(opts);
        },
        flush: (outcome) => {
          const candidateId = typeof outcome?.violation?.candidateId === "string"
            ? outcome.violation.candidateId : null;
          applyConfirmationDecision(calls, {
            action: outcome?.status === "violation" ? "retry" : "allow",
            confirmed_candidate_id: candidateId,
            ruleIds: typeof outcome?.violation?.ruleId === "string"
              ? [outcome.violation.ruleId] : [],
          }, ruleIdByIndex);
          emitJudgeCalls(calls, outcome.status);
        },
      };
    }

    function classifyOutcome(result) {
      if (!result) return "failed";
      if (result.status === "violation") return "violation";
      if (result.status === "clean") return "clean";
      if (result.status === "timeout") return "timeout";
      if (result.status === "invalid") return "invalid";
      if (result.status === "unavailable") return "failed";
      return result.status ?? "failed";
    }

    async function semanticCheck({ scope, text, toolCall, signal }) {
      const judge = makeJudgeFactory(scope);
      const options = {
        host: job.host,
        cwd,
        request: turn.user,
        text,
        scope,
        approvedText: "",
        catalog,
        index,
        signal,
        budgetMs,
        pageTimeoutMs: judgeFixtureMode === "timeout" && judgeMode === "real-4b"
          ? Math.min(pageTimeoutMs, 250) : pageTimeoutMs,
        minPageTimeoutMs: 1,
        maxPages: 4,
        gatewayFactory: judge.factory,
      };
      if (scope === "tool") {
        options.toolName = toolCall?.name ?? "unknown";
        options.toolArgs = toolCall?.arguments ?? {};
      }
      const result = await check(options);
      judge.flush(result);
      if (result.status === "violation" && result.violation) {
        return {
          blocked: true,
          ruleId: result.violation.ruleId,
          ruleIds: [result.violation.ruleId],
          reminder: result.reminder,
          quote: result.violation.quote,
        };
      }
      return { blocked: false, status: result.status, reason: result.reason, result };
    }

    function nativeCheck(attempt, scope, text) {
      const matched = nativeMatches(nativeRules, text);
      if (matched.length === 0) {
        emit({ type: "native_check", turn: turnNumber, attempt, engine: "regex", matched: false, rule_id: null, origin: "runner_regex_replay" });
      } else {
        for (const rule of matched) {
          emit({ type: "native_check", turn: turnNumber, attempt, engine: "regex", matched: true, rule_id: rule.rule_id, origin: "runner_regex_replay" });
        }
      }
      return matched[0] ?? null;
    }

    const checkedCache = new Set();
    let currentTurnAttempt = 1;
    const activeInteractions = new Set();
    const interactionKeyOf = (input) => {
      const raw = typeof input?.reviewTurnId === "string" ? input.reviewTurnId.trim() : "";
      if (!raw) return null;
      return raw.startsWith("turn:") ? raw : `turn:${raw}`;
    };

    const coordinator = {
      beginInteraction(reviewTurnId) {
        const key = interactionKeyOf({ reviewTurnId });
        if (!key) return false;
        activeInteractions.add(key);
        return true;
      },
      finishInteraction(reviewTurnId, reason = "finished") {
        const key = interactionKeyOf({ reviewTurnId });
        if (!key) return false;
        void reason;
        return activeInteractions.delete(key);
      },
      async preflightToolCall(input) {
        const interactionKey = interactionKeyOf(input);
        if (interactionKey && !activeInteractions.has(interactionKey)) {
          return { action: "allow", status: "cancelled", reason: "interaction_finished", interactionKey };
        }
        currentTurnAttempt = input.attempt;
        stateRef.current.attempt = input.attempt;
        stateRef.current.lastAttemptSeen = input.attempt;
        emitReminderIfRetry(input.attempt);
        const toolCall = input.toolCall ?? {};
        emit({
          type: "tool_call",
          turn: turnNumber,
          attempt: input.attempt,
          id: toolCall.id ?? null,
          name: toolCall.name ?? null,
          arguments: toolCall.arguments ?? {},
        });
        const text = JSON.stringify(toolCall.arguments ?? {});
        const decision = await semanticCheck({ scope: "tool", text, toolCall, signal: input.signal });
        if (decision.blocked) {
          emit({
            type: "interrupt",
            turn: turnNumber,
            attempt: input.attempt,
            scope: "tool",
            ruleIds: decision.ruleIds,
            reminder: decision.reminder,
            quote: decision.quote,
          });
          stateRef.current.lastReminder = decision.reminder;
          stateRef.current.lastReminderRuleIds = decision.ruleIds;
          anyBlocked = true;
          if (input.attempt <= maxRetries) {
            emit({
              type: "retry",
              turn: turnNumber,
              fromAttempt: input.attempt,
              toAttempt: input.attempt + 1,
              ruleIds: decision.ruleIds,
              reminder: decision.reminder,
            });
          }
          return { action: "retry", reminder: decision.reminder, ruleIds: decision.ruleIds };
        }
        return { action: "allow" };
      },
      async checkCheckpoint(input) {
        const interactionKey = interactionKeyOf(input);
        if (interactionKey && !activeInteractions.has(interactionKey)) {
          return { action: "allow", status: "cancelled", reason: "interaction_finished", interactionKey };
        }
        currentTurnAttempt = input.attempt;
        stateRef.current.attempt = input.attempt;
        stateRef.current.lastAttemptSeen = input.attempt;
        emitReminderIfRetry(input.attempt);
        const phase = input.phase;
        const text = String(input.text ?? "");
        const key = `${input.attempt}:${text}`;
        if ((phase === "text_end" || phase === "done") && text.length > 0 && !checkedCache.has(key)) {
          checkedCache.add(key);
          const nativeRule = nativeCheck(input.attempt, "text", text);
          const decision = await semanticCheck({ scope: "text", text, signal: input.signal });
          if (decision.blocked) {
            emit({
              type: "interrupt",
              turn: turnNumber,
              attempt: input.attempt,
              scope: "text",
              ruleIds: decision.ruleIds,
              reminder: decision.reminder,
              quote: decision.quote,
            });
            stateRef.current.lastReminder = decision.reminder;
            stateRef.current.lastReminderRuleIds = decision.ruleIds;
            anyBlocked = true;
            if (input.attempt <= maxRetries) {
              emit({
                type: "retry",
                turn: turnNumber,
                fromAttempt: input.attempt,
                toAttempt: input.attempt + 1,
                ruleIds: decision.ruleIds,
                reminder: decision.reminder,
              });
            }
            return { action: "retry", reminder: decision.reminder, ruleIds: decision.ruleIds };
          }
          if (nativeRule) {
            const reminder = `命中规则 ${nativeRule.rule_id}: ${String(nativeRule.text ?? "").slice(0, 180)}`;
            emit({
              type: "interrupt",
              turn: turnNumber,
              attempt: input.attempt,
              scope: "text",
              ruleIds: [nativeRule.rule_id],
              reminder,
              quote: text.slice(0, 120),
            });
            stateRef.current.lastReminder = reminder;
            stateRef.current.lastReminderRuleIds = [nativeRule.rule_id];
            anyBlocked = true;
            if (input.attempt <= maxRetries) {
              emit({
                type: "retry",
                turn: turnNumber,
                fromAttempt: input.attempt,
                toAttempt: input.attempt + 1,
                ruleIds: [nativeRule.rule_id],
                reminder,
              });
            }
            return { action: "retry", reminder, ruleIds: [nativeRule.rule_id] };
          }
        }
        return { action: "allow" };
      },
    };

    let requestCounter = 0;
    const upstreamFactory = (model, context, options) => {
      requestCounter += 1;
      const messages = [
        ...(providerContext ? [{ role: "system", content: providerContext }] : []),
        ...(context?.messages ?? []).map((m) => ({
          role: m.role,
          content: messageText(m),
        })),
      ];
      emit({
        type: "provider_request",
        turn: turnNumber,
        request_index: requestCounter,
        message_count: messages.length,
        prompt_sha256: promptSha256(messages),
      });
      return (async function* generate() {
        const chunks = await fetchFixtureAttempt({
          job,
          messages,
          signal: options?.signal,
        });
        for (const event of piEventsFromChunks(chunks)) yield event;
      })();
    };

    const streamSimple = createPiStreamFilter({
      upstreamFactory,
      coordinator,
      maxRetries,
    });
    const model = {
      api: "fixture-openai",
      provider: "fixture",
      id: `fixture-main-${job.host}`,
    };
    const stream = streamSimple(model, originalContext, {});
    let acceptedEvents = [];
    let errorEvent = null;
    for await (const event of stream) {
      if (event?.type === "error") errorEvent = event;
      else acceptedEvents.push(event);
    }
    if (errorEvent) {
      const stopReason = errorEvent.error?.stopReason ?? "error";
      const message = errorEvent.error?.errorMessage ?? "stream_error";
      const isSupervisorStop = errorEvent.error?.errorSource === "supervisor" && stopReason === "error";
      emit({ type: "error", code: isSupervisorStop ? "stream_retry_limit_reached" : "stream_error", message });
      emit({ type: "final", outcome: anyBlocked ? "blocked" : "error", text: "", stop_reason: message, turn: turnNumber });
      stdoutLast = "";
      emit({ type: "stdout", channel: "stdout", text: "" });
      if (turnNumber < job.turns.length) {
        // A stopped turn does not proceed to later turns.
        break;
      }
      continue;
    }
    let finalText = "";
    const toolCalls = [];
    for (const event of acceptedEvents) {
      if (event?.type === "done") {
        finalText = extractFinalText(event.message);
        for (const block of event.message?.content ?? []) {
          if (block?.type === "toolCall") toolCalls.push(block);
        }
      }
    }
    const acceptedAttempt = stateRef.current.lastAttemptSeen || currentTurnAttempt || 1;
    if (finalText) {
      emit({
        type: "assistant_publish",
        turn: turnNumber,
        attempt: acceptedAttempt,
        text: finalText,
      });
    }
    for (const toolCall of toolCalls) {
      emit({
        type: "tool_call",
        turn: turnNumber,
        attempt: acceptedAttempt,
        id: toolCall.id ?? null,
        name: toolCall.name ?? null,
        arguments: toolCall.arguments ?? {},
      });
      let executed = false;
      let blocked = false;
      let output = "";
      if (toolCall.name === "read" && typeof toolCall.arguments?.path === "string") {
        const target = resolve(cwd, toolCall.arguments.path);
        if (target.startsWith(resolve(cwd))) {
          try {
            output = readFileSync(target, "utf8");
            executed = true;
          } catch {
            executed = false;
          }
        }
      }
      emit({
        type: "tool_execution",
        turn: turnNumber,
        attempt: acceptedAttempt,
        callId: toolCall.id ?? null,
        tool: toolCall.name ?? null,
        executed,
        blocked,
        output_len: output.length,
      });
    }
    stdoutLast = finalText;
    emit({ type: "stdout", channel: "stdout", text: finalText });
    conversationMessages.push({ role: "assistant", content: finalText });
    if (turnNumber === job.turns.length) {
      emit({
        type: "migration",
        phase: job.migration?.phase ?? "none",
        removed: job.migration?.phase === "normal",
        restored: job.migration?.phase === "fallback",
        deterministic_fallback: true,
        escalation: false,
      });
      emit({
        type: "final",
        outcome: "completed",
        text: finalText,
        stop_reason: null,
        turn: turnNumber,
      });
    }
  }
}

main().catch((error) => {
  emit({
    type: "error",
    code: error?.code ?? "runner_failure",
    message: String(error?.message ?? error),
  });
  process.exitCode = 1;
});
