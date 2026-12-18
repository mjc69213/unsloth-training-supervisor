import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

const LOG = process.env.PROBE_LOG;
let seq = 0;
let streamed = 0;
const updateSeen = new Set();

function digest(value) {
  if (typeof value !== "string") return "";
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function textOf(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

function rolesOf(messages) {
  if (!Array.isArray(messages)) return "";
  return messages.map((message) => String(message?.role ?? "?")).join(",");
}

function write(event, eventObject, extra = {}) {
  if (!LOG) return;
  const record = { seq: ++seq, t: new Date().toISOString(), event, ...extra };
  if (eventObject && typeof eventObject === "object") {
    record.keys = Object.keys(eventObject).slice(0, 30);
  }
  try {
    appendFileSync(LOG, `${JSON.stringify(record)}\n`);
  } catch {
    // Probe logging must never affect the host run.
  }
}

export default function (pi) {
  write("probe_extension_loaded", {});

  pi.on("session_start", async (event) => {
    write("session_start", event, { reason: event?.reason });
  });

  pi.on("input", async (event) => {
    write("input", event, { textLen: String(event?.text ?? "").length, textHash: digest(event?.text) });
  });

  pi.on("before_agent_start", async (event) => {
    const prompt = Array.isArray(event?.systemPrompt)
      ? event.systemPrompt.join("\n")
      : String(event?.systemPrompt ?? "");
    write("before_agent_start", event, { reason: event?.reason, systemPromptLen: prompt.length });
  });

  pi.on("context", async (event) => {
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    write("context", event, {
      messageCount: messages.length,
      roles: rolesOf(messages),
      messageShapes: messages.map((message) => ({
        role: String(message?.role ?? "?"),
        len: textOf(message).length,
        hash: digest(textOf(message)),
      })),
    });
  });

  pi.on("before_provider_request", async (event) => {
    const payload = event?.payload;
    const messages = Array.isArray(payload?.messages) ? payload.messages : [];
    // Inspect only in memory; persist booleans, never message text.
    const serialized = JSON.stringify(messages);
    write("before_provider_request", event, {
      payloadKeys: payload && typeof payload === "object" ? Object.keys(payload).slice(0, 20) : [],
      payloadMessageCount: messages.length,
      model: typeof payload?.model === "string" ? payload.model : undefined,
      probeRuleMarkerInRequest: serialized.includes("PROBE_TTSR_RULE"),
      ttsrReminderPrefixInRequest: serialized.includes("TTSR matched rule: probe-read-guard"),
    });
  });

  pi.on("after_provider_response", async (event) => {
    write("after_provider_response", event, { status: event?.status });
  });

  pi.on("agent_start", async (event) => {
    write("agent_start", event);
  });

  pi.on("agent_end", async (event) => {
    write("agent_end", event, { aborted: event?.aborted });
  });

  pi.on("agent_settled", async (event) => {
    write("agent_settled", event, { aborted: event?.aborted });
  });

  pi.on("turn_start", async (event) => {
    write("turn_start", event, { turnIndex: event?.turnIndex });
  });

  pi.on("turn_end", async (event) => {
    write("turn_end", event, {
      turnIndex: event?.turnIndex,
      outcome: event?.outcome,
      toolResultCount: Array.isArray(event?.toolResults) ? event.toolResults.length : undefined,
    });
  });

  pi.on("tool_execution_start", async (event) => {
    write("tool_execution_start", event, {
      toolName: event?.toolName,
      toolCallId: event?.toolCallId,
      argsLen: JSON.stringify(event?.args ?? "").length,
      argsHash: digest(JSON.stringify(event?.args ?? "")),
    });
  });

  pi.on("tool_call", async (event) => {
    const input = event?.input ?? {};
    const targetPath = typeof input === "object" ? (input.path ?? input.file_path ?? input.target ?? input.filename ?? "") : "";
    const targetBasename = typeof targetPath === "string" ? targetPath.split(/[\\/]/).pop() : "";
    write("tool_call", event, {
      toolName: event?.toolName,
      toolCallId: event?.toolCallId,
      targetPathBasename: targetBasename || null,
      inputLen: JSON.stringify(input).length,
      inputHash: digest(JSON.stringify(input)),
    });
  });

  pi.on("tool_execution_update", async (event) => {
    const key = String(event?.toolCallId ?? "");
    if (updateSeen.has(key)) return;
    updateSeen.add(key);
    write("tool_execution_update", event, { toolName: event?.toolName, toolCallId: event?.toolCallId });
  });

  pi.on("tool_result", async (event) => {
    const text = Array.isArray(event?.content)
      ? event.content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("")
      : "";
    write("tool_result", event, {
      toolName: event?.toolName,
      toolCallId: event?.toolCallId,
      isError: event?.isError === true,
      contentLen: text.length,
      contentHash: digest(text),
    });
  });

  pi.on("tool_execution_end", async (event) => {
    write("tool_execution_end", event, {
      toolName: event?.toolName,
      toolCallId: event?.toolCallId,
      isError: event?.isError === true,
      durationMs: event?.durationMs,
    });
  });

  pi.on("message_start", async (event) => {
    const text = textOf(event?.message);
    write("message_start", event, {
      role: event?.message?.role,
      messageId: event?.message?.id,
      contentLen: text.length,
      contentHash: digest(text),
    });
  });

  pi.on("message_update", async (event) => {
    if (streamed >= 2) return;
    const text = textOf(event?.message);
    if (!text) return;
    streamed += 1;
    write("message_update", event, {
      role: event?.message?.role,
      messageId: event?.message?.id,
      contentLen: text.length,
      contentHash: digest(text),
      streamEventType: event?.assistantMessageEvent?.type,
    });
  });

  pi.on("message_end", async (event) => {
    const text = textOf(event?.message);
    write("message_end", event, {
      role: event?.message?.role,
      messageId: event?.message?.id,
      contentLen: text.length,
      contentHash: digest(text),
    });
  });

  pi.on("session_shutdown", async (event) => {
    write("session_shutdown", event, { reason: event?.reason });
  });
}