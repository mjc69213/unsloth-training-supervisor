import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

const LOG = process.env.CTX_PROBE_LOG;
const HOST = process.env.CTX_PROBE_HOST || "unknown";
const VERSION = process.env.CTX_PROBE_VERSION || "";
const MARKERS = (() => {
  try {
    const parsed = JSON.parse(process.env.CTX_PROBE_MARKERS || "[]");
    return Array.isArray(parsed) ? parsed.filter(m => typeof m === "string" && m) : [];
  } catch {
    return [];
  }
})();
const FIXTURE = (process.env.CTX_PROBE_FIXTURE || "").replace(/\\/g, "/");
const PROJECT = (process.env.CTX_PROBE_PROJECT || "").replace(/\\/g, "/");
const HOME_DIR = (process.env.HOME || process.env.USERPROFILE || "").replace(/\\/g, "/");
const CONTROL = process.env.CTX_PROBE_CONTROL === "1";

let seq = 0;
let reqSeq = 0;
let payloadSeen = 0;

function sha12(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

function flatten(value) {
  const parts = [];
  const walk = (v, depth) => {
    if (depth > 8 || v === null || v === undefined) return;
    if (typeof v === "string") {
      parts.push(v);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    if (typeof v === "object") {
      for (const key of Object.keys(v)) walk(v[key], depth + 1);
    }
  };
  walk(value, 0);
  return parts.join("\n");
}

function scan(value) {
  const text = flatten(value);
  const found = MARKERS.map(marker => {
    const at = text.indexOf(marker);
    let count = 0;
    let from = 0;
    for (;;) {
      const hit = text.indexOf(marker, from);
      if (hit === -1) break;
      count += 1;
      from = hit + marker.length;
    }
    return { marker, count, first_index: at };
  });
  return { text_chars: text.length, markers: found };
}

function scopeOf(pathValue) {
  const path = String(pathValue || "").replace(/\\/g, "/");
  if (!path) return "unknown";
  if (FIXTURE && path.startsWith(FIXTURE)) return "probe_fixture";
  if (PROJECT && path.startsWith(PROJECT)) return "project";
  if (HOME_DIR && path.startsWith(HOME_DIR)) return "user";
  return "other";
}

function fileMeta(entry) {
  const path = typeof entry === "string" ? entry : String(entry?.path ?? entry?.filePath ?? entry?.file ?? "");
  const content = typeof entry === "object" && entry ? entry.content : undefined;
  const name = path ? path.replace(/\\/g, "/").split("/").pop() : String(entry?.name ?? "unnamed");
  const record = { name, scope: scopeOf(path) };
  if (typeof content === "string") {
    record.sha12 = sha12(content);
    record.chars = content.length;
    record.markers = MARKERS.filter(marker => content.includes(marker));
  }
  return record;
}

function contextFilesOf(event) {
  const files = event?.systemPromptOptions?.contextFiles;
  if (!Array.isArray(files)) return null;
  return files.map(fileMeta);
}

function sessionToken(ctx) {
  let id = "";
  try {
    id = ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId || "";
  } catch {
    id = "";
  }
  return id ? sha12(id) : "";
}

function emit(event, extra) {
  if (!LOG) return;
  const row = {
    seq: ++seq,
    ts: new Date().toISOString(),
    host: HOST,
    host_version: VERSION,
    control_no_context: CONTROL,
    event,
    ...extra,
  };
  try {
    appendFileSync(LOG, `${JSON.stringify(row)}\n`);
  } catch {
    // never break the host run
  }
}

export default function (pi) {
  const keys = obj => (obj && typeof obj === "object" ? Object.keys(obj).slice(0, 24) : []);

  pi.on("session_start", async (event, ctx) => {
    emit("session_start", {
      reason: typeof event?.reason === "string" ? event.reason : "",
      session_token: sessionToken(ctx),
      event_keys: keys(event),
    });
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const prompt = scan(event?.systemPrompt);
    const files = contextFilesOf(event);
    emit("before_agent_start", {
      session_token: sessionToken(ctx),
      text_chars: prompt.text_chars,
      markers: prompt.markers,
      context_file_count: Array.isArray(files) ? files.length : null,
      context_files: files,
      event_keys: keys(event),
    });
  });

  pi.on("context", async (event, ctx) => {
    const messages = scan(event?.messages);
    emit("context", {
      session_token: sessionToken(ctx),
      request_seq: ++reqSeq,
      text_chars: messages.text_chars,
      markers: messages.markers,
      message_count: Array.isArray(event?.messages) ? event.messages.length : null,
      event_keys: keys(event),
    });
  });

  pi.on("before_provider_request", async (event, ctx) => {
    const payload = scan(event?.payload);
    payloadSeen += 1;
    emit("before_provider_request", {
      session_token: sessionToken(ctx),
      request_seq: ++reqSeq,
      payload_call: payloadSeen,
      text_chars: payload.text_chars,
      markers: payload.markers,
      event_keys: keys(event),
    });
  });

  pi.on("after_provider_response", async event => {
    emit("after_provider_response", {
      status: typeof event?.status === "number" ? event.status : null,
    });
  });
}