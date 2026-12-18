import { appendFileSync } from "node:fs";

const LOG = process.env.PROBE_LOG;
const TOKEN = "probe-target-7f3a91c4";
let seq = 0;

function write(record) {
  if (!LOG) return;
  try {
    appendFileSync(LOG, `${JSON.stringify({ seq: ++seq, t: new Date().toISOString(), ...record })}\n`);
  } catch {
    // Probe logging must never affect the host run.
  }
}

export default function (pi) {
  write({ event: "probe_extension_loaded", extension: "probe-block" });

  pi.on("tool_call", async (event) => {
    const serialized = JSON.stringify(event?.input ?? "");
    if (event?.toolName === "read" && serialized.includes(TOKEN)) {
      write({
        event: "probe_block_decision",
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        action: "block",
        reasonCode: "PROBE_EXT_BLOCK",
      });
      return {
        block: true,
        reason: "PROBE_EXT_BLOCK: the isolated verify probe blocks this read target.",
      };
    }
    write({
      event: "probe_block_decision",
      toolName: event?.toolName,
      toolCallId: event?.toolCallId,
      action: "pass",
    });
  });
}