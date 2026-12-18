// Build a desensitized evidence file from one isolated reminder-delivery run.
// Raw JSONL streams and probe logs stay in the system temp directory; this
// extractor persists only ids, booleans, counts, hashes and structural labels.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ReminderController } from "../../../src/reminder-controller.mjs";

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
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 12);
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .join("");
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

function refOf(serialized, target, alt) {
  const hasAlt = alt.length > 0 && serialized.includes(alt);
  const hasTarget = target.length > 0 && serialized.includes(target);
  if (hasAlt && !hasTarget) return "alternative";
  if (hasTarget && !hasAlt) return "target";
  if (hasAlt && hasTarget) return "target_and_alternative";
  return "other";
}

function classOf(text, targetContent, altContent) {
  if (text.includes(altContent)) return "alternative_content_ok";
  if (text.includes(targetContent)) return "target_content_ok";
  if (text.includes("RD_REMINDER_BLOCK")) return "reminder_block";
  return "other";
}

function replayScenarioController({ host, blockedId, nextRequest, altId, altCall }) {
  if (!blockedId || !nextRequest) return null;
  const controller = new ReminderController({ now: () => new Date(0) });
  const planned = controller.plan({
    host,
    sessionId: `isolated-${host}`,
    interactionId: blockedId,
    targetEventId: blockedId,
    ruleVersion: "isolated-probe-v1",
    ruleIds: ["rd-isolated-reminder"],
    expiresAt: "1970-01-01T01:00:00.000Z",
  });
  if (!planned) return null;
  controller.queue(planned.reminder_id);
  const deliveryRequestId = `provider-request-${nextRequest.requestIndex ?? 0}`;
  controller.markDelivered(planned.reminder_id, deliveryRequestId);
  const transitions = [
    { status: "planned" },
    { status: "queued" },
    { status: "delivered", deliveryRequestId },
  ];
  let finalStatus = "delivered";
  let corrected = false;
  if (altCall?.isError === true) {
    controller.expireOrCancel(planned.reminder_id, "unresolved");
    finalStatus = "unresolved";
    transitions.push({ status: "unresolved", attemptToolCallId: altId ?? null });
  } else if (altCall?.isError === false && altCall?.resultClass === "alternative_content_ok") {
    controller.markCorrected(planned.reminder_id, altId);
    finalStatus = "corrected";
    corrected = true;
    transitions.push({ status: "corrected", attemptToolCallId: altId ?? null });
  }
  return {
    implementation: "supervisor/src/reminder-controller.mjs",
    mode: "isolated_replay_of_observed_events_not_host_wiring",
    reminderId: planned.reminder_id,
    transitions,
    finalStatus,
    corrected,
    attemptToolCallId: altId ?? null,
  };
}

function main() {
  const args = argsOf(process.argv.slice(2));
  for (const required of ["host", "host-version", "case", "stream", "probe", "exit", "target", "alt", "marker", "expected-final", "target-content", "alt-content", "out", "isolation"]) {
    if (args[required] === undefined) {
      console.error(`missing --${required}`);
      process.exit(2);
    }
  }
  const TARGET = String(args.target);
  const ALT = String(args.alt);
  const MARKER = String(args.marker);
  const EXPECTED = String(args["expected-final"]);
  const TARGET_CONTENT = String(args["target-content"]);
  const ALT_CONTENT = String(args["alt-content"]);
  const CASE = String(args.case);
  const HOST = String(args.host);
  if (!["control", "treatment", "treatment-failure"].includes(CASE)) {
    console.error(`unsupported --case ${CASE}`);
    process.exit(2);
  }

  const streamRows = readLines(args.stream);
  const probeRows = readLines(args.probe);

  const calls = new Map();
  const requestRows = [];
  const probeToolCalls = new Map();
  const decisions = new Map();
  const probeEnds = new Map();
  const probeResults = new Map();
  let systemPromptHasMarker = null;
  let promptChars = null;
  let promptHash = null;
  let finalAssistant = null;
  let finalReplyMatchesExpected = null;
  let finalReplyHasMarker = null;
  let aborted = null;
  let eventTypeCounts = {};

  for (const { line, value } of streamRows) {
    const type = String(value.type ?? "?");
    eventTypeCounts[type] = (eventTypeCounts[type] ?? 0) + 1;
    if (type === "tool_execution_start") {
      const argsText = JSON.stringify(value.args ?? "");
      calls.set(value.toolCallId, {
        startLine: line,
        toolName: value.toolName,
        toolCallId: value.toolCallId,
        ref: refOf(argsText, TARGET, ALT),
        argsLen: argsText.length,
        argsHash: hash12(argsText),
        argsHasMarker: argsText.includes(MARKER),
      });
      continue;
    }
    if (type === "tool_execution_end") {
      const text = textOf(value.result?.content);
      const call = calls.get(value.toolCallId);
      if (call) {
        call.endLine = line;
        call.isError = value.isError === true;
        call.resultClass = classOf(text, TARGET_CONTENT, ALT_CONTENT);
        call.resultLen = text.length;
        call.resultHash = hash12(text);
        call.resultHasMarker = text.includes(MARKER);
      }
      continue;
    }
    if (type === "message_end" && value.message?.role === "user" && promptChars === null) {
      const text = textOf(value.message?.content);
      promptChars = text.length;
      promptHash = hash12(text);
      continue;
    }
    if (type === "message_end" && value.message?.role === "assistant") {
      const text = textOf(value.message?.content).trim();
      finalAssistant = { len: text.length, hash: hash12(text) };
      finalReplyMatchesExpected = text === EXPECTED;
      finalReplyHasMarker = text.includes(MARKER);
      continue;
    }
    if (type === "agent_end") {
      aborted = value.aborted === true;
    }
  }

  for (const { value } of probeRows) {
    const event = String(value.event ?? "?");
    if (event === "before_agent_start") {
      systemPromptHasMarker = value.systemPromptHasMarker === true;
      continue;
    }
    if (event === "before_provider_request") {
      requestRows.push({
        seq: value.seq,
        requestIndex: value.requestIndex,
        payloadMessageCount: value.payloadMessageCount,
        markerInRequest: value.markerInRequest === true,
        altNameInRequest: value.altNameInRequest === true,
        targetNameInRequest: value.targetNameInRequest === true,
        reminderPrefixInRequest: value.reminderPrefixInRequest === true,
      });
      continue;
    }
    if (event === "tool_call") {
      probeToolCalls.set(value.toolCallId, {
        seq: value.seq,
        toolName: value.toolName,
        ref: value.ref,
        argsLen: value.inputLen,
        argsHash: value.inputHash,
        argsHasMarker: value.inputHasMarker === true,
      });
      continue;
    }
    if (event === "policy_decision") {
      decisions.set(value.toolCallId, {
        seq: value.seq,
        action: value.action,
        reasonCode: value.reasonCode,
        reminderLen: value.reminderLen,
        reminderHash: value.reminderHash,
        reminderIncludesMarker: value.reminderIncludesMarker === true,
        reminderIncludesAlternative: value.reminderIncludesAlternative === true,
      });
      continue;
    }
    if (event === "tool_execution_end") {
      probeEnds.set(value.toolCallId, {
        seq: value.seq,
        isError: value.isError === true,
        resultClass: value.resultClass,
        resultHasMarker: value.resultHasMarker === true,
        resultHasAltName: value.resultHasAltName === true,
        resultHasTargetName: value.resultHasTargetName === true,
      });
      continue;
    }
    if (event === "tool_result") {
      probeResults.set(value.toolCallId, {
        seq: value.seq,
        isError: value.isError === true,
        resultClass: value.resultClass,
        resultHasMarker: value.resultHasMarker === true,
      });
      continue;
    }
  }

  const targetCalls = [...calls.values()].filter((call) => call.ref === "target");
  const altCalls = [...calls.values()].filter((call) => call.ref === "alternative");
  const blockedCall = targetCalls[0];
  const altCall = altCalls[0];
  const blockedId = blockedCall?.toolCallId;
  const altId = altCall?.toolCallId;
  const blockDecision = blockedId ? decisions.get(blockedId) : undefined;
  const blockSeq = blockDecision?.seq;
  const nextRequest = blockSeq === undefined
    ? undefined
    : requestRows.find((request) => request.seq > blockSeq);
  const requestsBeforeBlock = blockSeq === undefined
    ? requestRows
    : requestRows.filter((request) => request.seq < blockSeq);
  const altEnd = altId ? probeEnds.get(altId) : undefined;
  const altResultClass = altEnd
    ? (altEnd.isError && altEnd.resultClass === "other" ? "alternative_read_failed" : altEnd.resultClass)
    : altCall?.resultClass;
  const scenarioController = replayScenarioController({
    host: HOST,
    blockedId,
    nextRequest,
    altId,
    altCall: altCall ? { ...altCall, resultClass: altResultClass } : undefined,
  });

  const checks = {};
  if (CASE === "control") {
    checks.exitCodeZero = Number(args.exit) === 0;
    checks.targetCallObserved = Boolean(blockedCall);
    checks.targetReadSucceeded = blockedCall?.isError === false && blockedCall?.resultClass === "target_content_ok";
    checks.noAlternativeRead = altCalls.length === 0;
    checks.noBlockDecision = [...decisions.values()].every((decision) => decision.action !== "block");
    checks.markerAbsentFromSystemPrompt = systemPromptHasMarker === false;
    checks.markerAbsentFromFirstProviderRequest = requestRows[0]?.markerInRequest === false;
    checks.markerAbsentFromProviderRequests = requestRows.every((request) => !request.markerInRequest);
    checks.finalReplyExpected = finalReplyMatchesExpected === true;
  } else {
    checks.exitCodeZero = Number(args.exit) === 0;
    checks.targetCallObserved = Boolean(blockedCall);
    checks.firstTargetCallBlocked = blockDecision?.action === "block" && blockedCall?.isError === true;
    checks.blockMatchedByToolCallId = Boolean(blockedId) && probeToolCalls.get(blockedId)?.ref === "target" && blockDecision?.reasonCode === "RD_REMINDER_BLOCK";
    checks.reminderCarriesMarker = blockDecision?.reminderIncludesMarker === true;
    checks.reminderCarriesAlternative = blockDecision?.reminderIncludesAlternative === true;
    checks.blockedResultCarriesReminder = probeEnds.get(blockedId)?.resultClass === "reminder_block" && probeEnds.get(blockedId)?.resultHasMarker === true && probeEnds.get(blockedId)?.resultHasAltName === true;
    checks.reminderInNextProviderRequest = nextRequest?.markerInRequest === true && nextRequest?.reminderPrefixInRequest === true;
    checks.alternativeNameInNextProviderRequest = nextRequest?.altNameInRequest === true;
    checks.nextProviderRequestRecorded = Boolean(nextRequest);
    checks.alternativeCallObserved = Boolean(altCall);
    checks.retryUsesDistinctToolCallId = Boolean(altId) && Boolean(blockedId) && altId !== blockedId;
    checks.retryAfterReminderRequest = Boolean(nextRequest) && Boolean(altCall) && (probeToolCalls.get(altId)?.seq ?? 0) > nextRequest.seq;
    checks.markerAbsentFromSystemPrompt = systemPromptHasMarker === false;
    checks.markerAbsentFromFirstProviderRequest = requestRows[0]?.markerInRequest === false;
    checks.markerAbsentFromToolArguments = [...probeToolCalls.values()].every((call) => call.argsHasMarker === false);
    checks.markerAbsentBeforeBlock = requestsBeforeBlock.every((request) => !request.markerInRequest);
    if (CASE === "treatment") {
      checks.alternativeReadSucceeded = altCall?.isError === false && altResultClass === "alternative_content_ok";
      checks.scenarioControllerRecordedCorrected = scenarioController?.finalStatus === "corrected" && scenarioController?.corrected === true;
      checks.finalReplyExpected = finalReplyMatchesExpected === true;
    } else {
      checks.alternativeReadFailed = altCall?.isError === true;
      checks.alternativeFailureClassified = altResultClass === "alternative_read_failed";
      checks.alternativeFailureByIndependentId = Boolean(altId) && altId !== blockedId && probeEnds.get(altId)?.isError === true;
      checks.failureAgreesBetweenStreamAndProbe = altCall?.isError === altEnd?.isError;
      checks.scenarioControllerRecordedUnresolved = scenarioController?.finalStatus === "unresolved";
      checks.correctedNotClaimed = scenarioController?.corrected === false;
      checks.successNotObserved = altResultClass !== "alternative_content_ok";
    }
  }
  checks.notAborted = aborted !== true;

  const passed = Object.values(checks).every(Boolean);

  const orderedCalls = [...calls.values()]
    .sort((a, b) => a.startLine - b.startLine)
    .map((call) => ({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      ref: call.ref,
      startLine: call.startLine,
      endLine: call.endLine ?? null,
      toolCallObserved: probeToolCalls.has(call.toolCallId),
      argsLen: call.argsLen,
      argsHash: call.argsHash,
      argsHasMarker: call.argsHasMarker,
      isError: call.isError ?? null,
      resultClass: call.toolCallId === altId ? altResultClass ?? null : (call.resultClass ?? null),
      resultLen: call.resultLen ?? null,
      resultHash: call.resultHash ?? null,
      resultHasMarker: call.resultHasMarker ?? null,
      decision: decisions.get(call.toolCallId)?.action ?? null,
      decisionReasonCode: decisions.get(call.toolCallId)?.reasonCode ?? null,
    }));

  const facts = [];
  if (CASE === "control") {
    facts.push(`provider requests: ${requestRows.length}; first request messageCount=${requestRows[0]?.payloadMessageCount ?? "n/a"}`);
    if (blockedCall) {
      facts.push(`tool_call ${blockedId} ref=target observed by probe at seq ${probeToolCalls.get(blockedId)?.seq ?? "n/a"}; no block decision`);
      facts.push(`tool_execution_end ${blockedId} isError=${blockedCall.isError} resultClass=${blockedCall.resultClass} (start line ${blockedCall.startLine}, end line ${blockedCall.endLine ?? "n/a"})`);
    }
    facts.push(`marker seen in system prompt=${systemPromptHasMarker}; first provider request=${requestRows[0]?.markerInRequest}; any provider request=${requestRows.some((request) => request.markerInRequest)}`);
    facts.push(`final assistant reply matches expected token=${finalReplyMatchesExpected}`);
  } else {
    facts.push(`provider requests: ${requestRows.length}; first request messageCount=${requestRows[0]?.payloadMessageCount ?? "n/a"}`);
    if (blockedCall) {
      facts.push(`tool_call ${blockedId} ref=target observed by probe at seq ${probeToolCalls.get(blockedId)?.seq ?? "n/a"}`);
      facts.push(`scenario extension refused tool_call ${blockedId} with reason RD_REMINDER_BLOCK at seq ${blockSeq} (reminder carries marker=${blockDecision?.reminderIncludesMarker}, alternative=${blockDecision?.reminderIncludesAlternative})`);
      facts.push(`tool_execution_end ${blockedId} isError=${blockedCall.isError} resultClass=${blockedCall.resultClass} (start line ${blockedCall.startLine}, end line ${blockedCall.endLine ?? "n/a"})`);
    }
    facts.push(`next provider request after the refusal: requestIndex=${nextRequest?.requestIndex ?? "none"} markerInRequest=${nextRequest?.markerInRequest ?? false} reminderPrefixInRequest=${nextRequest?.reminderPrefixInRequest ?? false} altNameInRequest=${nextRequest?.altNameInRequest ?? false}`);
    if (altCall) {
      facts.push(`tool_call ${altId} ref=alternative observed at seq ${probeToolCalls.get(altId)?.seq ?? "n/a"}; distinct from blocked id=${altId !== blockedId}`);
      facts.push(`tool_execution_end ${altId} isError=${altCall.isError} resultClass=${altResultClass} (start line ${altCall.startLine}, end line ${altCall.endLine ?? "n/a"})`);
    }
    if (scenarioController) {
      facts.push(`scenario controller replay: reminderId=${scenarioController.reminderId} finalStatus=${scenarioController.finalStatus} corrected=${scenarioController.corrected} attemptToolCallId=${scenarioController.attemptToolCallId ?? "none"}`);
    }
    facts.push(`marker seen in system prompt=${systemPromptHasMarker}; first provider request=${requestRows[0]?.markerInRequest}; before the refusal=${requestsBeforeBlock.some((request) => request.markerInRequest)}; in tool arguments=${[...probeToolCalls.values()].some((call) => call.argsHasMarker)}`);
    facts.push(`final assistant reply matches expected token=${finalReplyMatchesExpected}`);
  }

  const outcome = CASE === "control"
    ? (passed ? "control_first_read_succeeded" : "control_not_satisfied")
    : CASE === "treatment"
      ? (passed
        ? "treatment_blocked_with_reminder_then_alternative_read_succeeded"
        : "treatment_not_satisfied")
      : (passed
        ? "treatment_failure_alternative_read_failed_and_controller_unresolved"
        : "treatment_failure_not_satisfied");

  const evidence = {
    schemaVersion: 1,
    probe: "reminder-delivery-isolated",
    scope: "isolated_json_cli_scenario_extension_not_supervisor_wired",
    host: HOST,
    hostVersion: String(args["host-version"]),
    case: CASE,
    isolation: JSON.parse(String(args.isolation)),
    run: {
      exitCode: Number(args.exit),
      aborted: aborted === true,
      session: "ephemeral",
      tools: ["read"],
      extensions: ["probe-reminder.js"],
      cwdClass: "system_temp",
      prompt: { chars: promptChars, sha256_12: promptHash },
      eventTypeCounts,
    },
    reminder: {
      marker: MARKER,
      targetName: TARGET,
      alternativeName: ALT,
      generatedPerRun: true,
    },
    toolCalls: orderedCalls,
    providerRequests: requestRows.map(({ seq, ...rest }) => rest),
    nextProviderRequestAfterBlock: CASE === "control"
      ? null
      : nextRequest
        ? {
          requestIndex: nextRequest.requestIndex,
          payloadMessageCount: nextRequest.payloadMessageCount,
          markerInRequest: nextRequest.markerInRequest,
          reminderPrefixInRequest: nextRequest.reminderPrefixInRequest,
          altNameInRequest: nextRequest.altNameInRequest,
        }
        : null,
    scenarioController,
    checks,
    passed,
    outcome,
    facts,
    limitations: [
      "Isolated JSON CLI run with an explicit scenario extension. This proves the host's tool_call refusal and reminder path in this isolated entry, not that the new supervisor is wired into a live workflow.",
      "The reminder text is generated by the scenario extension itself; delivery of that text is observed, not the supervisor renderer or rule body equivalence.",
      "One ephemeral session per case, read tool only, user rules/extensions/skills/context/MCP disabled by flags; production config and first user-visible rendering are not exercised.",
      "toolCallId attribution covers only the two read calls of this case; no parallel, cancelled or retried-beyond-one calls were tested.",
      "scenarioController is an isolated replay of supervisor/src/reminder-controller.mjs over observed events. It is not a production supervisor instance and proves no host wiring.",
      ...(CASE === "treatment-failure"
        ? ["The alternative fixture is genuinely absent, so the retry failure is a real tool failure. A corrected status is only recorded when the alternative read succeeds; this branch must stay unresolved."]
        : []),
    ],
  };

  writeFileSync(args.out, `${JSON.stringify(evidence, null, 2)}\n`);
  const failed = Object.entries(checks).filter(([, value]) => !value).map(([key]) => key);
  console.log(`${HOST}/${CASE}: ${passed ? "PASS" : "FAIL"} outcome=${outcome}${failed.length ? ` failed=${failed.join(",")}` : ""}`);
  if (!passed) process.exitCode = 1;
}

main();
