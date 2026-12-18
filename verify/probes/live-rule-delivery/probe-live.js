// Live rule-delivery probe: loads in omp and pi with the user's *normal* config.
// It observes provider requests and tool calls, and records only whitelisted metadata:
// no system prompt, payload, memory text, rule text, paths, or credentials are persisted.
//
// Env contract:
//   LIVE_LOG              append-only JSONL output
//   LIVE_HOST             omp | pi
//   LIVE_VERSION          host version string
//   LIVE_CASE             case label
//   LIVE_FILES            JSON [{id,path}] files expected to be loaded as context
//   LIVE_NEGATIVE_FILES   JSON [{id,path}] files expected NOT to be loaded
//   LIVE_RULES            comma-separated TTSR rule names to look for in tool results
//   LIVE_MARKERS          JSON [{id,text}] fixed non-sensitive markers to look for
import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const LOG = process.env.LIVE_LOG;
const HOST = process.env.LIVE_HOST || "unknown";
const VERSION = process.env.LIVE_VERSION || "";
const CASE = process.env.LIVE_CASE || "";
const RULE_NAMES = (process.env.LIVE_RULES || "").split(",").map(s => s.trim()).filter(Boolean);
const FIXED_MARKERS = envJson("LIVE_MARKERS").filter(m => typeof m?.text === "string" && m.text.length > 0);

const HOME_DIR = (process.env.HOME || process.env.USERPROFILE || "").replace(/\\/g, "/").toLowerCase();
const PROJECT_DIR = (process.env.LIVE_PROJECT || "").replace(/\\/g, "/").toLowerCase();

function envJson(name) {
  try {
    const value = JSON.parse(process.env[name] || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}
function sha12(value) {
  return sha256(value).slice(0, 12);
}

function loadEntry(entry, kind) {
  const id = String(entry?.id || "");
  let text = "";
  try {
    text = readFileSync(String(entry?.path || ""), "utf8");
  } catch {
    return { id, kind, readable: false, sha256: null, chars: 0, text: "", snippet: null };
  }
  return { id, kind, readable: true, sha256: sha256(text), chars: text.length, text, snippet: null };
}

const EXPECTED = envJson("LIVE_FILES").map(e => loadEntry(e, "expected"));
const NEGATIVE = envJson("LIVE_NEGATIVE_FILES").map(e => loadEntry(e, "negative"));
const ALL_FILES = [...EXPECTED, ...NEGATIVE];

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

// Choose a distinctive slice that occurs once in this file and nowhere in the other
// candidate files. The slice is kept in memory only; the log records its length.
function pickSnippet(file) {
  const others = ALL_FILES.filter(other => other !== file).map(other => other.text);
  const candidates = file.text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length >= 48 && line.length <= 160)
    .filter(line => countOccurrences(file.text, line) === 1)
    .filter(line => others.every(other => !other.includes(line)));
  candidates.sort((a, b) => b.length - a.length);
  if (candidates[0]) return candidates[0];
  // Fallback for files whose lines are very long (no usable whole line): take a
  // window that is unique in this file and absent from every other candidate.
  for (const width of [64, 48, 40]) {
    for (const line of file.text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length < width) continue;
      for (let start = 0; start + width <= trimmed.length; start += 16) {
        const window = trimmed.slice(start, start + width);
        if (countOccurrences(file.text, window) === 1 && others.every(other => !other.includes(window))) return window;
      }
    }
  }
  return null;
}

for (const file of ALL_FILES) file.snippet = pickSnippet(file);

function markerChecks(text) {
  return FIXED_MARKERS.map(marker => {
    const count = countOccurrences(text, marker.text);
    return { id: String(marker.id || ""), len: marker.text.length, present: count > 0, count, first_index: text.indexOf(marker.text) };
  });
}

function checkText(text) {
  return ALL_FILES.map(file => {
    const count = file.snippet ? countOccurrences(text, file.snippet) : 0;
    const first = file.snippet ? text.indexOf(file.snippet) : -1;
    return {
      id: file.id,
      expectation: file.kind,
      snippet_len: file.snippet ? file.snippet.length : 0,
      present: count > 0,
      count,
      first_index: first,
    };
  });
}

function flatten(value) {
  const parts = [];
  const walk = (v, depth) => {
    if (depth > 10 || v === null || v === undefined) return;
    if (typeof v === "string") { parts.push(v); return; }
    if (Array.isArray(v)) { for (const item of v) walk(item, depth + 1); return; }
    if (typeof v === "object") { for (const key of Object.keys(v)) walk(v[key], depth + 1); }
  };
  walk(value, 0);
  return parts.join("\n");
}

function scopeOf(pathValue) {
  const path = String(pathValue || "").replace(/\\/g, "/");
  const lower = path.toLowerCase();
  if (!path) return "unknown";
  if (PROJECT_DIR && lower.startsWith(PROJECT_DIR)) return "project";
  if (HOME_DIR && lower.startsWith(HOME_DIR)) return "user";
  return "other";
}

function contextFilesOf(event) {
  const files = event?.systemPromptOptions?.contextFiles;
  if (!Array.isArray(files)) return null;
  return files.map(entry => {
    const path = typeof entry === "string" ? entry : String(entry?.path ?? entry?.filePath ?? entry?.file ?? "");
    const content = typeof entry === "object" && entry ? entry.content : undefined;
    const name = path ? path.replace(/\\/g, "/").split("/").pop() : String(entry?.name ?? "unnamed");
    const record = { name, scope: scopeOf(path) };
    if (typeof content === "string") {
      record.sha256 = sha256(content);
      record.chars = content.length;
      record.matched_id = ALL_FILES.find(file => file.sha256 === record.sha256)?.id ?? null;
    } else if (path) {
      try {
        const contentOnDisk = readFileSync(path, "utf8");
        record.sha256 = sha256(contentOnDisk);
        record.chars = contentOnDisk.length;
        record.matched_id = ALL_FILES.find(file => file.sha256 === record.sha256)?.id ?? null;
        record.source = "disk";
      } catch {
        record.sha256 = null;
      }
    }
    record.markers = fileMarkers(content);
    return record;
  });
}

function fileMarkers(content) {
  if (typeof content !== "string") return undefined;
  return ALL_FILES.filter(file => file.snippet && content.includes(file.snippet)).map(file => file.id);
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

let seq = 0;
let requestSeq = 0;
function emit(event, extra) {
  if (!LOG) return;
  const row = {
    seq: ++seq,
    ts: new Date().toISOString(),
    host: HOST,
    host_version: VERSION,
    case: CASE,
    event,
    ...extra,
  };
  try {
    appendFileSync(LOG, `${JSON.stringify(row)}\n`);
  } catch {
    // observation must never break the host run
  }
}

function keysOf(obj) {
  return obj && typeof obj === "object" ? Object.keys(obj).slice(0, 24) : [];
}

export default function (pi) {
  pi.on("session_start", async (event, ctx) => {
    emit("session_start", {
      session_token: sessionToken(ctx),
      reason: typeof event?.reason === "string" ? event.reason : "",
      event_keys: keysOf(event),
    });
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const prompt = flatten(event?.systemPrompt);
    const files = contextFilesOf(event);
    emit("before_agent_start", {
      session_token: sessionToken(ctx),
      system_prompt_sha256: prompt ? sha256(prompt) : null,
      text_chars: prompt.length,
      context_file_count: Array.isArray(files) ? files.length : null,
      context_files: files,
      checks: checkText(prompt),
      fixed_markers: markerChecks(prompt),
      expected_file_hashes: ALL_FILES.map(file => ({
        id: file.id,
        expectation: file.kind,
        readable: file.readable,
        sha256: file.sha256,
        chars: file.chars,
        snippet_len: file.snippet ? file.snippet.length : 0,
      })),
      event_keys: keysOf(event),
    });
  });

  pi.on("context", async (event, ctx) => {
    const messages = flatten(event?.messages);
    emit("context", {
      session_token: sessionToken(ctx),
      request_seq: ++requestSeq,
      message_count: Array.isArray(event?.messages) ? event.messages.length : null,
      messages_chars: messages.length,
      messages_sha256: messages ? sha256(messages) : null,
      event_keys: keysOf(event),
    });
  });

  pi.on("before_provider_request", async (event, ctx) => {
    const payload = flatten(event?.payload);
    emit("before_provider_request", {
      session_token: sessionToken(ctx),
      request_seq: ++requestSeq,
      payload_chars: payload.length,
      payload_sha256: sha256(payload),
      checks: checkText(payload),
      fixed_markers: markerChecks(payload),
      event_keys: keysOf(event),
    });
  });

  pi.on("after_provider_response", async (event, ctx) => {
    emit("after_provider_response", {
      session_token: sessionToken(ctx),
      status: event?.status ?? null,
      event_keys: keysOf(event),
    });
  });

  pi.on("tool_call", async (event, ctx) => {
    const input = event?.input ?? event?.args ?? null;
    emit("tool_call", {
      session_token: sessionToken(ctx),
      tool_name: String(event?.toolName || event?.name || ""),
      tool_call_id: event?.toolCallId ? sha12(event.toolCallId) : "",
      input_keys: keysOf(input),
      input_sha12: input ? sha12(JSON.stringify(input)) : "",
      event_keys: keysOf(event),
    });
  });

  pi.on("tool_result", async (event, ctx) => {
    const text = flatten(event?.content ?? event?.result ?? event?.output);
    emit("tool_result", {
      session_token: sessionToken(ctx),
      tool_name: String(event?.toolName || event?.name || ""),
      tool_call_id: event?.toolCallId ? sha12(event.toolCallId) : "",
      is_error: Boolean(event?.isError ?? event?.is_error),
      text_chars: text.length,
      rule_mentions: RULE_NAMES.filter(name => text.includes(name)),
      event_keys: keysOf(event),
    });
  });
}