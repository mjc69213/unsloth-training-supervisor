import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

function argsOf(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) continue;
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key.slice(2)] = true;
    } else {
      out[key.slice(2)] = next;
      index += 1;
    }
  }
  return out;
}

function hash12(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function tailPath(path) {
  if (typeof path !== "string") return undefined;
  return path.split(/[\\/]/).filter(Boolean).slice(-4).join("/");
}

function readLines(file) {
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      try {
        return { line: index + 1, value: JSON.parse(line) };
      } catch {
        return { line: index + 1, value: { type: "unparsed" } };
      }
    });
}

function sanitizeHook(row) {
  const event = String(row.event ?? "?");
  const base = { t: row.t, event, source: event === "probe_block_decision" ? "probe-block" : "probe-hooks" };
  switch (event) {
    case "input":
      return { ...base, textLen: row.textLen, textHash: row.textHash };
    case "before_agent_start":
      return { ...base, reason: row.reason, systemPromptLen: row.systemPromptLen };
    case "before_provider_request":
      return {
        ...base,
        payloadMessageCount: row.payloadMessageCount,
        probeRuleMarkerInRequest: row.probeRuleMarkerInRequest,
        ttsrReminderPrefixInRequest: row.ttsrReminderPrefixInRequest,
      };
    case "after_provider_response":
      return { ...base, status: row.status };
    case "context":
      return {
        ...base,
        messageCount: row.messageCount,
        roles: row.roles,
        messageShapes: Array.isArray(row.messageShapes)
          ? row.messageShapes.map((shape) => ({ role: shape.role, len: shape.len, hash: shape.hash }))
          : undefined,
      };
    case "tool_execution_start":
    case "tool_call":
      return {
        ...base,
        toolName: row.toolName,
        toolCallId: row.toolCallId,
        argsLen: row.argsLen,
        argsHash: row.argsHash,
        inputLen: row.inputLen,
        inputHash: row.inputHash,
      };
    case "tool_result":
    case "tool_execution_end":
      return {
        ...base,
        toolName: row.toolName,
        toolCallId: row.toolCallId,
        isError: row.isError,
        contentLen: row.contentLen,
        contentHash: row.contentHash,
      };
    case "message_start":
    case "message_end":
    case "message_update":
      return {
        ...base,
        role: row.role,
        contentLen: row.contentLen,
        contentHash: row.contentHash,
        streamEventType: row.streamEventType,
      };
    case "probe_block_decision":
      return {
        ...base,
        toolName: row.toolName,
        toolCallId: row.toolCallId,
        action: row.action,
        reasonCode: row.reasonCode,
      };
    default:
      return base;
  }
}

function classifyResult(result) {
  const text = textOf(result?.content);
  if (text.includes("PROBE_TARGET_CONTENT_7F3A91C4")) {
    return { resultClass: "target_read_ok", executed: true, text };
  }
  if (text.startsWith("Tool was not executed because the run was aborted: TTSR matched rule:")) {
    return { resultClass: "ttsr_abort", executed: false, text };
  }
  if (text.includes("<system-reminder") && text.startsWith("TTSR matched rule:")) {
    return { resultClass: "ttsr_reminder", executed: false, text };
  }
  if (text.startsWith("PROBE_EXT_BLOCK")) {
    return { resultClass: "extension_block", executed: false, text };
  }
  return { resultClass: "other_error", executed: false, text };
}

function sanitizeToolResult(resultClass, text) {
  if (resultClass === "target_read_ok") {
    return { kind: "probe_target_content", bytes: text.length };
  }
  if (resultClass === "ttsr_abort") {
    const match = text.match(/^Tool was not executed because the run was aborted: TTSR matched rule: ([A-Za-z0-9._-]+)\.$/);
    return { kind: "ttsr_abort", ruleName: match?.[1] ?? "unknown", prefix: "Tool was not executed because the run was aborted: TTSR matched rule:" };
  }
  if (resultClass === "ttsr_reminder") {
    const match = text.match(/^TTSR matched rule: ([A-Za-z0-9._-]+)\n/);
    return {
      kind: "ttsr_reminder",
      ruleName: match?.[1] ?? "unknown",
      prefix: text.split(/\r?\n/, 1)[0].slice(0, 80),
      reminderTag: "system-reminder",
      reminderReason: "rule_violation",
      reminderMessage: "TTSR matched tool-call arguments. The action was stopped; revise it to comply.",
    };
  }
  if (resultClass === "extension_block") {
    return { kind: "extension_block", reasonCode: "PROBE_EXT_BLOCK", prefix: "PROBE_EXT_BLOCK" };
  }
  return { kind: "other_error", bytes: text.length };
}

function sanitizeRule(rule) {
  return {
    name: rule?.name,
    description: rule?.description,
    condition: rule?.condition,
    scope: rule?.scope,
    interruptMode: rule?.interruptMode,
    alwaysApply: rule?.alwaysApply,
    provider: rule?._source?.providerName,
    level: rule?._source?.level,
    relativePath: tailPath(rule?.path),
  };
}

function main() {
  const args = argsOf(process.argv.slice(2));
  if (!args.stream || !args.hooks || !args.host || !args.scenario || !args.out) {
    console.error("usage: node extract.mjs --host <omp|pi> --scenario <id> --cwd <relative> --stream <file> --hooks <file> --exit <n> --out <file> [--extensions a,b]");
    process.exit(2);
  }

  const streamRows = readLines(args.stream);
  const hookRows = readLines(args.hooks);
  const eventTypeCounts = {};
  const relevantStream = [];
  const toolCalls = new Map();
  const targetCalls = [];
  const targetCallById = new Map();
  const assistantTexts = [];
  const ttsrRules = [];
  let firstTextLine;
  let firstTextStreamType;
  let promptChars;
  let promptHash;
  let targetToolStart;
  let targetToolEnd;
  let ttsrEventLine;

  for (const { line, value } of streamRows) {
    const type = String(value.type ?? "?");
    eventTypeCounts[type] = (eventTypeCounts[type] ?? 0) + 1;

    if (type === "ttsr_triggered") {
      ttsrEventLine = line;
      const ruleNames = (value.rules ?? []).map((rule) => rule?.name);
      for (const rule of value.rules ?? []) ttsrRules.push(sanitizeRule(rule));
      relevantStream.push({ line, type, detail: { ruleNames } });
      continue;
    }

    if (type === "tool_execution_start") {
      const call = {
        toolName: value.toolName,
        toolCallId: value.toolCallId,
        argsBasename: typeof value.args?.path === "string" ? value.args.path.split(/[\\/]/).pop() : undefined,
        argsLen: JSON.stringify(value.args ?? "").length,
        argsHash: hash12(JSON.stringify(value.args ?? "")),
      };
      toolCalls.set(value.toolCallId, call);
      if (call.argsBasename === "probe-target-7f3a91c4.txt") {
        const targetCall = { line, ...call };
        targetCalls.push(targetCall);
        targetCallById.set(value.toolCallId, targetCall);
        if (!targetToolStart) targetToolStart = targetCall;
      }
      relevantStream.push({ line, type, detail: call });
      continue;
    }

    if (type === "tool_execution_end") {
      const result = classifyResult(value.result);
      const call = toolCalls.get(value.toolCallId);
      const detail = {
        toolName: value.toolName,
        toolCallId: value.toolCallId,
        isError: value.isError,
        resultClass: result.resultClass,
        result: sanitizeToolResult(result.resultClass, result.text),
      };
      const targetCall = targetCallById.get(value.toolCallId);
      if (targetCall) {
        targetCall.endLine = line;
        targetCall.isError = value.isError;
        targetCall.resultClass = result.resultClass;
        targetCall.result = detail.result;
        if (!targetToolEnd) targetToolEnd = { line, ...detail };
      }
      relevantStream.push({ line, type, detail });
      continue;
    }

    if (type === "message_update") {
      const streamEventType = value.assistantMessageEvent?.type;
      const assistantText = textOf(value.message?.content);
      const isTextStart = streamEventType === "text_start";
      if (firstTextLine === undefined && (isTextStart || (assistantText && streamEventType === "text_delta"))) {
        firstTextLine = line;
        firstTextStreamType = streamEventType;
        relevantStream.push({
          line,
          type,
          detail: { firstAssistantText: true, streamEventType, contentLen: assistantText.length },
        });
      }
      continue;
    }

    if ((type === "message_end" || type === "message_start") && value.message?.role === "user" && promptHash === undefined) {
      const text = textOf(value.message?.content);
      promptChars = text.length;
      promptHash = hash12(text);
    }

    if (type === "message_end" && value.message?.role === "assistant") {
      const text = textOf(value.message?.content);
      assistantTexts.push(/^PROBE_[A-Z0-9_]+$/.test(text) ? text : `<non-probe-text:${text.length}>`);
      relevantStream.push({ line, type, detail: { role: "assistant", text: /^PROBE_[A-Z0-9_]+$/.test(text) ? text : undefined, contentLen: text.length } });
      continue;
    }

    if (type === "context") {
      relevantStream.push({ line, type, detail: { messageCount: (value.messages ?? []).length } });
      continue;
    }

    if (type === "session" || type === "agent_start" || type === "agent_end" || type === "agent_settled" || type === "turn_start" || type === "turn_end" || type === "message_start") {
      relevantStream.push({ line, type, detail: type === "message_start" ? { role: value.message?.role } : undefined });
    }
  }

  const hooks = hookRows.map(({ value }) => sanitizeHook(value));
  const targetToolCallId = targetToolStart?.toolCallId;
  const toolCallHook = hooks.find(
    (row) => row.event === "tool_call" && row.toolCallId === targetToolCallId
  );
  const blockDecision = hooks.find(
    (row) => row.event === "probe_block_decision" && row.toolCallId === targetToolCallId
  );
  const firstErrorHookIndex = hooks.findIndex((candidate) => candidate.event === "tool_execution_end" && candidate.isError === true);
  const customShapes = (rows) =>
    rows
      .flatMap((row) => row.messageShapes ?? [])
      .filter((shape) => shape.role === "custom");
  const preErrorCustomHashes = new Set(
    customShapes(hooks.filter((row, index) => row.event === "context" && index < firstErrorHookIndex)).map((shape) => shape.hash)
  );
  const customReminder = customShapes(
    hooks.filter((row, index) => row.event === "context" && index > firstErrorHookIndex)
  ).find((shape) => !preErrorCustomHashes.has(shape.hash));
  const firstArgsHash = targetCalls[0]?.argsHash;
  const targetCallsWithHooks = targetCalls.map((call) => {
    const callHook = hooks.find(
      (row) => row.event === "tool_call" && row.toolCallId === call.toolCallId
    );
    const decision = hooks.find(
      (row) => row.event === "probe_block_decision" && row.toolCallId === call.toolCallId
    );
    return {
      startLine: call.line,
      endLine: call.endLine ?? null,
      toolCallId: call.toolCallId,
      argsLen: call.argsLen,
      argsHash: call.argsHash,
      sameArgsAsFirst: call.argsHash === firstArgsHash,
      isError: call.isError ?? null,
      resultClass: call.resultClass ?? null,
      result: call.result ?? null,
      toolCallObserved: callHook ? true : null,
      toolCallObservedAt: callHook?.t ?? null,
      toolCallMatch: callHook ? "toolCallId" : "unknown",
      blockDecision: decision?.action ?? null,
      blockReasonCode: decision?.reasonCode ?? null,
      blockDecisionMatch: decision ? "toolCallId" : "unknown",
    };
  });

  let ttsrHits = [];
  if (typeof args.hits === "string") {
    try {
      ttsrHits = readLines(args.hits)
        .map(({ value }) => ({
          ts: value.ts,
          rule: value.rule,
          kind: value.kind,
          mode: value.mode,
        }))
        .filter((hit) => typeof hit.rule === "string" && typeof hit.ts === "number");
    } catch {
      ttsrHits = [];
    }
  }

  const lastAssistantText = assistantTexts.at(-1);
  const finalReply = lastAssistantText && /^PROBE_[A-Z0-9_]+$/.test(lastAssistantText) ? lastAssistantText : null;
  const finalReplyClass = finalReply ? "exact_probe_token" : lastAssistantText ? "non_probe_text" : "none";
  const finalAssistantChars = lastAssistantText?.startsWith("<non-probe-text:")
    ? Number(lastAssistantText.slice("<non-probe-text:".length, -1))
    : lastAssistantText?.length ?? 0;
  const ttsrSource = ["none", "explicit_extension", "unknown"].includes(String(args.ttsrSource))
    ? String(args.ttsrSource)
    : "unknown";
  const piExplicitTtsr =
    args.host === "pi" && ttsrSource === "explicit_extension" && targetToolEnd?.resultClass === "ttsr_reminder";
  const piRuleRejectionUnverified =
    args.host === "pi" && targetToolEnd?.resultClass === "ttsr_reminder" && !piExplicitTtsr;
  const nativeTtsrMatched =
    ttsrRules.length > 0 ||
    targetToolEnd?.resultClass === "ttsr_abort" ||
    targetToolEnd?.resultClass === "ttsr_reminder" ||
    ttsrEventLine !== undefined;
  const toolExecuted = targetCalls.some((call) => call.resultClass === "target_read_ok");
  const firstTargetExecuted = targetToolEnd?.resultClass === "target_read_ok";
  const retrySucceeded = targetCalls.slice(1).some((call) => call.resultClass === "target_read_ok");
  const extensionBlocked = targetToolEnd?.resultClass === "extension_block";
  const resultSummary = firstTargetExecuted
    ? "target_read_succeeded"
    : retrySucceeded
      ? targetToolEnd?.resultClass === "ttsr_abort"
        ? "blocked_by_native_ttsr_abort_then_target_read_succeeded"
        : targetToolEnd?.resultClass === "ttsr_reminder"
          ? piExplicitTtsr
            ? "blocked_by_explicit_ttsr_extension_then_target_read_succeeded"
            : piRuleRejectionUnverified
              ? "rule_type_rejection_source_unverified_then_target_read_succeeded"
              : "blocked_by_native_ttsr_tool_error_then_target_read_succeeded"
          : extensionBlocked
            ? "blocked_by_extension_then_target_read_succeeded"
            : "target_read_succeeded_after_retry"
      : targetToolEnd?.resultClass === "ttsr_abort"
        ? "blocked_by_native_ttsr_abort"
        : targetToolEnd?.resultClass === "ttsr_reminder"
          ? piExplicitTtsr
            ? "blocked_by_explicit_ttsr_extension"
            : piRuleRejectionUnverified
              ? "rule_type_rejection_source_unverified"
              : "blocked_by_native_ttsr_tool_error"
          : extensionBlocked
            ? "blocked_by_extension"
            : "unknown";

  const evidence = {
    schemaVersion: 1,
    host: args.host,
    hostVersion: args.hostVersion ?? null,
    scenario: args.scenario,
    cwd: args.cwd,
    command: {
      mode: "json",
      session: "ephemeral",
      tools: ["read"],
      rules: args.rules ?? null,
      extensions: typeof args.extensions === "string" ? args.extensions.split(",").filter(Boolean) : [],
      piExtensionsIsolated: args.host === "pi" ? (args.piExtensionsIsolated ?? "not_recorded") : null,
      ttsrSource,
      ttsrConfig: args.ttsrConfig ?? null,
      ttsrHitsLog: args.hitsLog ?? null,
      template: args.commandTemplate ?? null,
    },
    exitCode: Number(args.exit ?? 0),
    prompt: {
      file: args.promptFile ?? "prompt-read.txt",
      chars: promptChars ?? hooks.find((row) => row.event === "input")?.textLen,
      sha256_12: promptHash ?? hooks.find((row) => row.event === "input")?.textHash,
    },
    stream: {
      eventTypeCounts,
      targetToolStart,
      targetToolEnd,
      ttsrEventLine,
      firstAssistantTextLine: firstTextLine,
      firstAssistantTextStreamType: firstTextStreamType,
      order: relevantStream,
    },
    hooks: { order: hooks },
    ttsrHits: {
      count: ttsrHits.length,
      entries: ttsrHits,
    },
    observations: {
      resultSummary,
      nativeTtsr: {
        matched: nativeTtsrMatched,
        engine:
          args.host === "omp" && ttsrEventLine !== undefined
            ? "omp_native"
            : piExplicitTtsr
              ? "pi_explicit_extension"
              : ttsrSource === "none"
                ? "none_observed"
                : "unknown",
        source:
          piExplicitTtsr
            ? "explicit_extension"
            : piRuleRejectionUnverified
              ? "unknown_unverified"
              : ttsrEventLine !== undefined
                ? "ttsr_triggered_event"
                : ttsrSource === "none"
                  ? "none_observed"
                  : "none_observed",
        ruleName: targetToolEnd?.result?.ruleName ?? ttsrRules[0]?.name ?? null,
        rules: ttsrRules,
      },
      extension: {
        toolCallObserved: toolCallHook ? true : null,
        toolCallObservedAt: toolCallHook?.t ?? null,
        toolCallMatch: toolCallHook ? "toolCallId" : "unknown",
        blockDecision: blockDecision?.action ?? null,
        blockReasonCode: blockDecision?.reasonCode ?? null,
        blockDecisionMatch: blockDecision ? "toolCallId" : "unknown",
        blockApplied: extensionBlocked,
      },
      toolExecution: {
        started: targetCalls.length > 0,
        executed: toolExecuted,
        firstAttemptExecuted: firstTargetExecuted,
      },
      retry: {
        observed: targetCalls.length > 1,
        laterReadSucceeded: retrySucceeded,
      },
      targetCalls: targetCallsWithHooks,
      reminder: {
        structAfterAbort: customReminder
          ? { role: customReminder.role, len: customReminder.len, hash: customReminder.hash }
          : null,
        embeddedInToolResult: targetToolEnd?.resultClass === "ttsr_reminder",
      },
      finalReply,
      finalReplyClass,
      finalAssistantChars,
    },
    limitations: [
      "System prompt, rule injection body, thinking text, request bodies and full tool result text were not retained.",
      "Whether the injected reminder is verbatim identical to the rule body is unknown; only its structural presence and the model's exact probe reply are observed.",
      "Event coverage is limited to the lifecycle hooks the probe registered; unregistered host events are unknown.",
      "Whether a blocked call performed any OS-level open/read before returning is unknown; only the tool result and the absence of target content are observed.",
      "Observed ordering is one run per scenario and may be timing or model dependent; only the recorded sequence is claimed.",
      "Hit-log entries do not carry toolCallId; explicit-extension attribution uses the unique rule name and temporal order within one isolated session, not a hit-log toolCallId.",
      "Every observed target attempt is listed, but the presence or absence of a retry is not claimed to be deterministic.",
      "When finalReplyClass is non_probe_text, only the assistant text length is retained; its content was not inspected or stored.",
    ],
  };

  writeFileSync(args.out, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ out: args.out, host: args.host, scenario: args.scenario, resultSummary, finalReply }));
}

main();