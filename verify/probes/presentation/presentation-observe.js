// Isolated presentation probe: observe message lifecycle and turn callbacks.
// Logs event names, roles, stream event types, lengths and marker booleans only.
import { appendFileSync } from "node:fs";

const LOG = process.env.PROBE_LOG;
let seq = 0;

function write(event, extra = {}) {
  if (!LOG) return;
  appendFileSync(
    LOG,
    `${JSON.stringify({ seq: ++seq, t: Date.now(), event, ...extra })}\n`,
  );
}

function visibleTextOf(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part && part.type === "text")
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
}

function messageFacts(message) {
  const text = visibleTextOf(message);
  return {
    role: message?.role,
    messageId: message?.id,
    textLen: text.length,
    contentTypes: Array.isArray(message?.content)
      ? message.content.map((part) => part?.type)
      : typeof message?.content,
    hasMarker: text.includes("PRESENT_PROBE_7C1D"),
    hasRewritten: text.includes("PRESENT_PROBE_REWRITTEN"),
  };
}

export default function (pi) {
  write("probe_extension_loaded");
  pi.on("session_start", async (event) => write("session_start", { reason: event?.reason }));
  pi.on("agent_start", async () => write("agent_start"));
  pi.on("agent_end", async (event) => write("agent_end", { aborted: event?.aborted === true }));
  pi.on("turn_start", async (event) => write("turn_start", { turnIndex: event?.turnIndex }));
  pi.on("turn_end", async (event) =>
    write("turn_end", {
      turnIndex: event?.turnIndex,
      outcome: event?.outcome,
      toolResultCount: Array.isArray(event?.toolResults) ? event.toolResults.length : undefined,
    }),
  );
  pi.on("message_start", async (event) =>
    write("message_start", messageFacts(event?.message)),
  );
  pi.on("message_update", async (event) =>
    write("message_update", {
      ...messageFacts(event?.message),
      streamType: event?.assistantMessageEvent?.type,
      streamDeltaLen:
        typeof event?.assistantMessageEvent?.delta === "string"
          ? event.assistantMessageEvent.delta.length
          : undefined,
    }),
  );
  pi.on("message_end", async (event) => write("message_end", messageFacts(event?.message)));
  pi.on("session_shutdown", async (event) => write("session_shutdown", { reason: event?.reason }));
}