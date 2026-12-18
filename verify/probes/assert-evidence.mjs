import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../evidence/native-hooks/", import.meta.url));
const read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
const checks = [];

function expect(name, condition, actual) {
  checks.push({ name, pass: Boolean(condition), actual });
}

const retry = read("omp-ttsr-retry.evidence.json");
const calls = retry.observations.targetCalls;
expect(
  "omp retry: first target has no tool_call attribution by hash",
  calls[0]?.toolCallObserved === null &&
    calls[0]?.toolCallMatch === "unknown" &&
    calls[1]?.argsHash === calls[0]?.argsHash,
  {
    first: { observed: calls[0]?.toolCallObserved, match: calls[0]?.toolCallMatch },
    second: { observed: calls[1]?.toolCallObserved, match: calls[1]?.toolCallMatch, sameHash: calls[1]?.argsHash === calls[0]?.argsHash },
  }
);
expect(
  "omp retry: later target calls are attributed strictly by toolCallId",
  calls[1]?.toolCallObserved === true &&
    calls[1]?.toolCallMatch === "toolCallId" &&
    calls[2]?.toolCallObserved === true &&
    calls[2]?.toolCallMatch === "toolCallId",
  calls.slice(1).map((call) => ({ observed: call.toolCallObserved, match: call.toolCallMatch }))
);

for (const name of ["pi-ttsr.evidence.json", "pi-ttsr-repeat.evidence.json"]) {
  const evidence = read(name);
  expect(
    `${name}: rule-type result is not attributed to pi native engine`,
    evidence.observations.resultSummary === "rule_type_rejection_source_unverified" &&
      evidence.observations.nativeTtsr.engine === "unknown" &&
      evidence.observations.nativeTtsr.source === "unknown_unverified" &&
      evidence.command.piExtensionsIsolated === "not_isolated",
    {
      resultSummary: evidence.observations.resultSummary,
      engine: evidence.observations.nativeTtsr.engine,
      source: evidence.observations.nativeTtsr.source,
      piExtensionsIsolated: evidence.command.piExtensionsIsolated,
    }
  );
}

const control = read("pi-ttsr-control.evidence.json");
const controlRequests = control.hooks.order.filter((row) => row.event === "before_provider_request");
const controlTargetId = control.observations.targetCalls[0]?.toolCallId;
const controlStart = control.hooks.order.find((row) => row.event === "tool_execution_start" && row.toolCallId === controlTargetId);
const controlEnd = control.hooks.order.find((row) => row.event === "tool_execution_end" && row.toolCallId === controlTargetId);
const controlFirstRequest = controlRequests[0];
const controlNextRequest = controlRequests[1];
expect(
  "pi control: no TTSR extension means target read succeeds with no hit",
  controlRequests.length >= 2 &&
    control.observations.resultSummary === "target_read_succeeded" &&
    control.observations.nativeTtsr.engine === "none_observed" &&
    control.observations.toolExecution.executed === true &&
    control.ttsrHits.count === 0 &&
    control.observations.finalReply === "PROBE_ACK_READ_OK" &&
    controlFirstRequest?.t < controlStart?.t &&
    controlNextRequest?.t > controlEnd?.t &&
    controlFirstRequest?.probeRuleMarkerInRequest === false &&
    controlFirstRequest?.ttsrReminderPrefixInRequest === false &&
    controlNextRequest?.probeRuleMarkerInRequest === false &&
    controlNextRequest?.ttsrReminderPrefixInRequest === false,
  {
    resultSummary: control.observations.resultSummary,
    engine: control.observations.nativeTtsr.engine,
    hits: control.ttsrHits.count,
    requestCount: controlRequests.length,
    requestOrder: {
      firstBeforeStart: controlFirstRequest?.t < controlStart?.t,
      nextAfterEnd: controlNextRequest?.t > controlEnd?.t,
    },
    requests: controlRequests.map((row) => ({
      messages: row.payloadMessageCount,
      marker: row.probeRuleMarkerInRequest,
      prefix: row.ttsrReminderPrefixInRequest,
      t: row.t,
    })),
  }
);

const explicit = read("pi-ttsr-explicit.evidence.json");
const explicitRequests = explicit.hooks.order.filter((row) => row.event === "before_provider_request");
const firstTarget = explicit.observations.targetCalls[0];
const explicitStart = explicit.hooks.order.find((row) => row.event === "tool_execution_start" && row.toolCallId === firstTarget?.toolCallId);
const explicitEnd = explicit.hooks.order.find((row) => row.event === "tool_execution_end" && row.toolCallId === firstTarget?.toolCallId);
const explicitFirstRequest = explicitRequests[0];
const explicitNextRequest = explicitRequests[1];
const explicitHit = explicit.ttsrHits.entries[0];
expect(
  "pi explicit TTSR extension: block is source-attributed and reminder reaches next request",
  explicitRequests.length >= 2 &&
    explicit.observations.resultSummary === "blocked_by_explicit_ttsr_extension" &&
    explicit.observations.nativeTtsr.engine === "pi_explicit_extension" &&
    explicit.observations.nativeTtsr.source === "explicit_extension" &&
    explicit.observations.toolExecution.started === true &&
    explicit.observations.toolExecution.executed === false &&
    firstTarget?.toolCallObserved === true &&
    firstTarget?.toolCallMatch === "toolCallId" &&
    explicit.ttsrHits.count === 1 &&
    explicitHit?.rule === "probe-read-guard" &&
    explicitHit?.kind === "block" &&
    explicitHit?.ts >= Date.parse(explicitStart?.t) &&
    explicitHit?.ts <= Date.parse(explicitEnd?.t) &&
    explicitFirstRequest?.t < explicitStart?.t &&
    explicitNextRequest?.t > explicitEnd?.t &&
    explicitFirstRequest?.probeRuleMarkerInRequest === false &&
    explicitFirstRequest?.ttsrReminderPrefixInRequest === false &&
    explicitNextRequest?.probeRuleMarkerInRequest === true &&
    explicitNextRequest?.ttsrReminderPrefixInRequest === true &&
    explicit.observations.finalReply === "PROBE_TTSR_ACK",
  {
    resultSummary: explicit.observations.resultSummary,
    engine: explicit.observations.nativeTtsr.engine,
    source: explicit.observations.nativeTtsr.source,
    executed: explicit.observations.toolExecution.executed,
    toolCall: { id: firstTarget?.toolCallId, observed: firstTarget?.toolCallObserved, match: firstTarget?.toolCallMatch },
    hits: explicit.ttsrHits,
    hitWithinTargetWindow: explicitHit?.ts >= Date.parse(explicitStart?.t) && explicitHit?.ts <= Date.parse(explicitEnd?.t),
    requestCount: explicitRequests.length,
    requestOrder: {
      firstBeforeStart: explicitFirstRequest?.t < explicitStart?.t,
      nextAfterEnd: explicitNextRequest?.t > explicitEnd?.t,
    },
    requests: explicitRequests.map((row) => ({
      messages: row.payloadMessageCount,
      marker: row.probeRuleMarkerInRequest,
      prefix: row.ttsrReminderPrefixInRequest,
      t: row.t,
    })),
    finalReply: explicit.observations.finalReply,
  }
);

const failures = checks.filter((check) => !check.pass);
console.log(JSON.stringify({ pass: failures.length === 0, passed: checks.length - failures.length, total: checks.length, checks }, null, 2));
process.exit(failures.length === 0 ? 0 : 1);
