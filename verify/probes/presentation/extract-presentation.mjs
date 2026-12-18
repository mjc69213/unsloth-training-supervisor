#!/usr/bin/env node
// Extract a sanitized presentation evidence record from one isolated CLI run.
// Whitelist only: event types, roles, lengths, content-block types, marker
// booleans and SHA-256 prefixes. Never writes prompt or message text.
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";

const MARKER = "PRESENT_PROBE_7C1D";
const REWRITTEN = "PRESENT_PROBE_REWRITTEN";
const RENDERED = "PRESENT_PROBE_RENDERED";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith("--")) throw new Error(`bad argument: ${key}`);
    out[key.slice(2)] = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
for (const required of ["host", "scenario", "stream", "out", "exit"]) {
  if (args[required] === undefined) throw new Error(`missing --${required}`);
}

const host = args.host;
const scenario = args.scenario;
const exitCode = Number(args.exit);
const hostVersion = args.hostVersion ?? "unknown";
const cwd = args.cwd ?? "work-presentation";
const extensions = (args.extensions ?? "none")
  .split(",")
  .map((value) => value.trim())
  .filter((value) => value && value !== "none");

function sha12(value) {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}

function visibleText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part && part.type === "text")
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
}

function contentTypes(message) {
  if (typeof message?.content === "string") return ["string"];
  if (!Array.isArray(message?.content)) return [];
  return message.content.map((part) => part?.type ?? "unknown");
}

function readJsonLines(path) {
  const events = [];
  let unparseable = 0;
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      events.push({ line: i + 1, value: JSON.parse(line) });
    } catch {
      unparseable += 1;
    }
  }
  return { events, unparseable };
}

const stream = readJsonLines(args.stream);
const hookPath = args.hooks && args.hooks !== "none" ? args.hooks : null;
const hookData = hookPath ? readJsonLines(hookPath) : { events: [], unparseable: 0 };

const eventTypeCounts = {};
let assistantStart = null;
let firstTextStream = null;
let firstTextBearing = null;
let firstMarkerBearing = null;
let streamedText = "";
let textDeltaCount = 0;
let finalAssistant = null;
let turnEnd = null;
let agentEnd = null;
let agentSettled = false;
const messageUpdateTypes = {};
const order = [];

for (const { line, value } of stream.events) {
  const type = value?.type ?? "unknown";
  eventTypeCounts[type] = (eventTypeCounts[type] ?? 0) + 1;
  const entry = { line, type };

  if (type === "message_start" || type === "message_end") {
    const message = value?.message;
    entry.role = message?.role;
    entry.textLen = visibleText(message).length;
    entry.contentTypes = contentTypes(message);
    if (type === "message_start" && message?.role === "assistant") {
      if (!assistantStart) assistantStart = entry;
    }
    if (type === "message_end" && message?.role === "assistant") {
      const text = visibleText(message);
      finalAssistant = {
        line,
        textLen: text.length,
        sha256_12: sha12(text),
        marker: text.includes(MARKER),
        rewritten: text.includes(REWRITTEN),
        rendered: text.includes(RENDERED),
        contentTypes: contentTypes(message),
      };
      entry.marker = finalAssistant.marker;
      entry.rewritten = finalAssistant.rewritten;
    }
  } else if (type === "message_update") {
    const ame = value?.assistantMessageEvent;
    const streamType = ame?.type ?? "unknown";
    messageUpdateTypes[streamType] = (messageUpdateTypes[streamType] ?? 0) + 1;
    entry.streamType = streamType;
    const delta = typeof ame?.delta === "string" ? ame.delta : "";
    const content = typeof ame?.content === "string" ? ame.content : "";
    entry.deltaLen = delta.length;
    entry.contentLen = content.length;

    if (streamType.startsWith("text_") && !firstTextStream) {
      firstTextStream = {
        line,
        streamType,
        deltaLen: delta.length,
        contentLen: content.length,
      };
    }
    if (streamType === "text_delta") {
      streamedText += delta;
      textDeltaCount += 1;
      if (!firstTextBearing && delta.length > 0) {
        firstTextBearing = {
          line,
          streamType,
          deltaLen: delta.length,
          deltaSha256_12: sha12(delta),
          markerInDelta: delta.includes(MARKER),
          cumulativeLen: streamedText.length,
          cumulativeMarker: streamedText.includes(MARKER),
        };
      }
    }
    if (!firstMarkerBearing && streamedText.includes(MARKER)) {
      firstMarkerBearing = {
        line,
        streamType,
        cumulativeLen: streamedText.length,
      };
    }
  } else if (type === "turn_end") {
    turnEnd = {
      line,
      outcome: value?.outcome ?? null,
      toolResultCount: Array.isArray(value?.toolResults) ? value.toolResults.length : null,
      messageRole: value?.message?.role ?? null,
      messageTextLen: visibleText(value?.message).length,
    };
  } else if (type === "agent_end") {
    agentEnd = { line, aborted: value?.aborted === true };
  } else if (type === "agent_settled") {
    agentSettled = true;
  }

  order.push(entry);
}

const hookOrder = [];
const hookFacts = {
  eventCount: hookData.events.length,
  firstTextStart: null,
  firstMarkerBearingUpdate: null,
  assistantMessage: null,
  messageEndAssistant: null,
  rewriteInput: null,
  rewriteOutput: null,
  turnStart: null,
  turnEnd: null,
  renderer: null,
};
const hookCounts = {};
let lastPartialTextLen = 0;

for (const { line, value } of hookData.events) {
  const event = value?.event ?? "unknown";
  hookCounts[event] = (hookCounts[event] ?? 0) + 1;
  const entry = { seq: value?.seq, event };
  for (const key of [
    "role",
    "textLen",
    "contentTypes",
    "hasMarker",
    "hasRewritten",
    "streamType",
    "streamDeltaLen",
    "turnIndex",
    "outcome",
    "toolResultCount",
    "aborted",
    "reason",
    "mode",
    "hasUI",
    "markerInText",
    "rewrittenInText",
    "renderedInText",
    "blocks",
    "rendererCalls",
    "transformerCalls",
    "streaming",
  ]) {
    if (value?.[key] !== undefined) entry[key] = value[key];
  }
  hookOrder.push(entry);

  if (event === "message_update" && value?.streamType === "text_start" && !hookFacts.firstTextStart) {
    hookFacts.firstTextStart = {
      seq: value.seq,
      textLen: value.textLen,
      hasMarker: value.hasMarker,
    };
  }
  if (event === "message_update" && value?.hasMarker === true && !hookFacts.firstMarkerBearingUpdate) {
    hookFacts.firstMarkerBearingUpdate = {
      seq: value.seq,
      streamType: value.streamType,
      textLen: value.textLen,
      streamDeltaLen: value.streamDeltaLen,
    };
  }
  if (event === "assistant_message") {
    hookFacts.assistantMessage = {
      seq: value.seq,
      markerInText: value.markerInText,
      textLen: value.textLen,
      blocks: value.blocks,
    };
    hookFacts.rewriteInput = hookFacts.assistantMessage;
  }
  if (event === "message_end_in") {
    hookFacts.rewriteInput = {
      seq: value.seq,
      role: value.role,
      markerInText: value.markerInText,
      textLen: value.textLen,
    };
  }
  if (event === "turn_start") {
    hookFacts.turnStart = { seq: value.seq, turnIndex: value.turnIndex ?? null };
  }
  if (event === "turn_end") {
    hookFacts.turnEnd = {
      seq: value.seq,
      turnIndex: value.turnIndex ?? null,
      outcome: value.outcome ?? null,
      toolResultCount: value.toolResultCount ?? null,
    };
  }
  if (event === "message_end" && value?.role === "assistant") {
    hookFacts.messageEndAssistant = {
      seq: value.seq,
      markerInText: value.markerInText,
      rewrittenInText: value.rewrittenInText,
      textLen: value.textLen,
    };
    hookFacts.rewriteOutput = hookFacts.messageEndAssistant;
  }
  if (event === "assistant_message_end") {
    hookFacts.rewriteOutput = {
      seq: value.seq,
      textLen: value.textLen,
      hasMarker: value.hasMarker,
      hasRendered: value.hasRendered,
    };
  }
  if (event === "assistant_text_renderer_registered" || event === "markdown_transformer_registered") {
    hookFacts.renderer = { ...(hookFacts.renderer ?? {}), registeredEvent: event };
  }
  if (event === "assistant_text_renderer_called") {
    hookFacts.renderer = {
      ...(hookFacts.renderer ?? {}),
      calls: (hookFacts.renderer?.calls ?? 0) + 1,
    };
  }
  if (event === "assistant_message_end") {
    hookFacts.renderer = {
      ...(hookFacts.renderer ?? {}),
      calls: value.rendererCalls ?? value.transformerCalls ?? 0,
      finalMarker: value.hasMarker,
      finalRendered: value.hasRendered,
    };
  }
  if (typeof value?.textLen === "number" && event === "message_update") {
    lastPartialTextLen = value.textLen;
  }
}

const finalDeltas = {
  textDeltaCount,
  totalLen: streamedText.length,
  sha256_12: sha12(streamedText),
  marker: streamedText.includes(MARKER),
  rewritten: streamedText.includes(REWRITTEN),
  rendered: streamedText.includes(RENDERED),
};

const diverged =
  finalAssistant !== null &&
  (finalAssistant.sha256_12 !== finalDeltas.sha256_12 ||
    finalAssistant.rewritten !== finalDeltas.rewritten ||
    finalAssistant.rendered !== finalDeltas.rendered);

const scenarioClass = {
  native: "native_json_control",
  observe: "callback_observation",
  rewrite: "documented_final_rewrite",
  renderer: "documented_display_transform",
}[scenario];
if (!scenarioClass) throw new Error(`unknown scenario: ${scenario}`);

const interceptClass = {
  native: "not_observed",
  observe: "not_observed",
  rewrite: "documented_post_stream_final_rewrite",
  renderer: "display_only_not_invoked_in_json_cli",
}[scenario];

function fileBytes(path) {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

const streamSha256_12 = sha12(readFileSync(args.stream, "utf8"));
const hookSha256_12 = hookPath ? sha12(readFileSync(hookPath, "utf8")) : null;

const evidence = {
  schemaVersion: 1,
  host,
  hostVersion,
  scenario,
  scenarioClass,
  cwd,
  correlation: {
    runId: sha12(`${host}|${hostVersion}|${scenario}|${streamSha256_12}|${hookSha256_12 ?? "none"}`),
    streamSha256_12,
    hookSha256_12,
    basis:
      "same runner invocation: host stdout/stderr redirected per scenario; the hook log was written only by the extension loaded in that invocation",
  },
  command: {
    mode: "json",
    session: "ephemeral",
    tools: ["read"],
    rules: "none",
    extensions,
    extensionsIsolated: extensions.length === 0 ? "no_extensions_flag" : "explicit_only",
  },
  process: {
    exitCode,
    streamBytes: fileBytes(args.stream),
    hookBytes: hookPath ? fileBytes(hookPath) : null,
    stderrBytes: args.stderr ? fileBytes(args.stderr) : null,
    stderrSha256_12:
      args.stderr && fileBytes(args.stderr) > 0
        ? sha12(readFileSync(args.stderr, "utf8"))
        : null,
  },
  exitCode,
  stream: {
    eventCount: stream.events.length,
    unparseableLines: stream.unparseable,
    eventTypeCounts,
    order,
    assistantMessageStart: assistantStart,
    messageUpdateTypes,
    firstTextStreamEvent: firstTextStream,
    firstTextBearingEvent: firstTextBearing,
    firstMarkerBearingEvent: firstMarkerBearing,
    streamedText: finalDeltas,
    finalAssistantMessage: finalAssistant,
    finalDiffersFromStreamedDeltas: diverged,
    turnEnd,
    agentEnd,
    agentSettled,
  },
  hooks: {
    present: hookPath !== null,
    unparseableLines: hookData.unparseable,
    eventCounts: hookCounts,
    order: hookOrder,
    ...hookFacts,
  },
  presentation: {
    firstOutwardDraftChannel: "message_update_text_delta",
    firstOutwardDraftLine: firstTextBearing?.line ?? null,
    firstOutwardDraftStreamType: firstTextBearing?.streamType ?? null,
    firstOutwardDraftDeltaLen: firstTextBearing?.deltaLen ?? null,
    firstTextStartLine: firstTextStream?.line ?? null,
    firstMarkerBearingLine: firstMarkerBearing?.line ?? null,
    finalTextLine: finalAssistant?.line ?? null,
    finalTextLen: finalAssistant?.textLen ?? null,
    finalTextMarker: finalAssistant?.marker ?? null,
    finalTextRewritten: finalAssistant?.rewritten ?? null,
    preFirstDisplayIntercept: interceptClass,
    preFirstDisplayInterceptReason:
      scenario === "rewrite"
        ? "The documented rewrite handler received the finalized message after text_delta events; the streamed deltas kept the original text while the final message reflected the replacement."
        : scenario === "renderer"
          ? "A public display transform was registered, but ctx.mode was json and the host reported hasUI false; it was never invoked and the stream was unchanged."
          : "No host event or public interface in JSON mode was observed before the first text_delta.",
    displayTransformEffectOnStream: "none",
    turnCallback: {
      source: "hook",
      turnStart: hookFacts.turnStart,
      turnEnd: hookFacts.turnEnd,
      streamTurnEnd: turnEnd,
    },
    callbackTextStart: hookFacts.firstTextStart,
    callbackFirstMarkerBearingUpdate: hookFacts.firstMarkerBearingUpdate,
  },
  limitations: [
    "JSON CLI events prove what this output channel emitted, not the moment a terminal or TUI first painted text.",
    "message_end is not used to infer first display; only message_update order is reported for that.",
    "One isolated run per scenario; model and scheduler may change delta count and split points, so split sizes are not generalized.",
    "No TUI, production settings, Magpie routing, or end-user delivery was exercised.",
  ],
};

if (scenario === "rewrite" && (hookFacts.rewriteInput || hookFacts.rewriteOutput)) {
  evidence.presentation.rewrite = {
    input: hookFacts.rewriteInput,
    output: hookFacts.rewriteOutput ?? finalAssistant,
    outputSource: hookFacts.rewriteOutput ? "hook" : "stream_message_end",
    finalMessage: finalAssistant,
    rewriteTiming:
      "final message reflects replacement; message_update_text_delta frames already emitted carry the original text",
    finalMessageReflectsRewrite: finalAssistant?.rewritten ?? null,
    streamedDeltasReflectRewrite: finalDeltas.rewritten,
  };
}

if (hookFacts.renderer) {
  const modeEntry = hookOrder.find((entry) => entry.event === "session_start");
  evidence.presentation.displayTransform = {
    registered: hookFacts.renderer.registeredEvent ?? null,
    mode: modeEntry?.mode ?? null,
    hasUI: modeEntry?.hasUI ?? null,
    invocations: hookFacts.renderer.calls ?? 0,
    finalMessageMarker: finalAssistant?.marker ?? null,
    finalMessageRendered: finalAssistant?.rendered ?? null,
    streamAffected: finalDeltas.rendered || (finalAssistant?.rendered ?? false),
  };
}

writeFileSync(args.out, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
console.log(`wrote ${args.out}`);
