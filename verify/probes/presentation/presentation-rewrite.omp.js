// Isolated presentation probe: documented omp final-message rewrite.
// Logs only event names and booleans/lengths; never prompt or message text.
import { appendFileSync } from "node:fs";

const LOG = process.env.PROBE_LOG;
let seq = 0;

function write(event, extra = {}) {
  if (!LOG) return;
  appendFileSync(
    LOG,
    `${JSON.stringify({ seq: ++seq, t: new Date().toISOString(), event, ...extra })}\n`,
  );
}

function textOf(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part && part.type === "text")
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
}

export default function (pi) {
  write("probe_extension_loaded");
  pi.on("assistant_message", async (event) => {
    const text = textOf(event?.message);
    write("assistant_message", {
      markerInText: text.includes("PRESENT_PROBE_7C1D"),
      textLen: text.length,
      blocks: Array.isArray(event?.message?.content) ? event.message.content.length : 0,
    });
    if (!text.includes("PRESENT_PROBE_7C1D")) return undefined;
    return {
      content: event.message.content.map((part) =>
        part && typeof part.text === "string"
          ? { ...part, text: part.text.replaceAll("PRESENT_PROBE_7C1D", "PRESENT_PROBE_REWRITTEN") }
          : part,
      ),
    };
  });
  pi.on("message_end", async (event) => {
    const text = textOf(event?.message);
    write("message_end", {
      role: event?.message?.role,
      markerInText: text.includes("PRESENT_PROBE_7C1D"),
      rewrittenInText: text.includes("PRESENT_PROBE_REWRITTEN"),
      textLen: text.length,
    });
  });
}
