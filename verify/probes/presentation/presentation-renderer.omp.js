// Negative control: omp public display transform registered in JSON mode.
// Official contract: display-only, interactive mode only, setting-gated.
import { appendFileSync } from "node:fs";

const LOG = process.env.PROBE_LOG;
let seq = 0;
let rendererCalls = 0;

function write(event, extra = {}) {
  if (!LOG) return;
  appendFileSync(
    LOG,
    `${JSON.stringify({ seq: ++seq, t: Date.now(), event, ...extra })}\n`,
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
  pi.on("session_start", async (event, ctx) =>
    write("session_start", {
      reason: event?.reason,
      mode: ctx?.mode,
      hasUI: ctx?.hasUI,
    }),
  );
  pi.registerAssistantTextRenderer((context) => {
    rendererCalls += 1;
    write("assistant_text_renderer_called", {
      streaming: context?.streaming,
      hasMarker: typeof context?.text === "string" && context.text.includes("PRESENT_PROBE_7C1D"),
    });
    return typeof context?.text === "string"
      ? context.text.replaceAll("PRESENT_PROBE_7C1D", "PRESENT_PROBE_RENDERED")
      : undefined;
  });
  write("assistant_text_renderer_registered");
  pi.on("message_end", async (event) => {
    if (event?.message?.role !== "assistant") return;
    const text = textOf(event.message);
    write("assistant_message_end", {
      textLen: text.length,
      hasMarker: text.includes("PRESENT_PROBE_7C1D"),
      hasRendered: text.includes("PRESENT_PROBE_RENDERED"),
      rendererCalls,
    });
  });
}
