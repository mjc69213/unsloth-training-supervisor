#!/usr/bin/env node
// Paired-host probe runner for the active Magpie route (default group/drc-main).
//
// It launches isolated JSON CLI sessions for omp and/or pi with only the
// `read` tool, no context files, no rules, no skills, and no discovered
// extensions. The only extension loaded is the one supplied by the caller.
// For every host it runs the same fixed synthetic fixture twice:
//
//   baseline  extension loaded, SUPERVISOR_PAIR_MODE=baseline
//   shadow    extension loaded, SUPERVISOR_PAIR_MODE=shadow
//
// The runner records host-observable evidence only:
//   - assistant message_end usage / responseId / stopReason;
//   - first non-empty text_delta and its timing relative to spawn and to the
//     assistant message_start that preceded it;
//   - the final assistant text (synthetic fixture output only);
//   - read-only tool calls and results joined at call-ID level;
//   - process exit / timeout / stream parse state;
//   - the extension's SUPERVISOR_PAIR_LOG metadata (hashes, counts, keys only).
//
// Raw streams contain system prompts and are kept in memory, never written to
// the evidence directory. They can be retained in the system temp directory
// with --keep-raw. No credentials are read, no global config is changed, and
// the runner never runs a model during --self-test, --check, or --print-plan.
//
// Extension contract (provided by the caller / outer harness):
//   SUPERVISOR_PAIR_MODE       baseline | shadow
//   SUPERVISOR_PAIR_LOG        absolute, distinct NDJSON path for this CLI run
//   SUPERVISOR_PAIR_CASE       first-text | complex | tool-error
//   SUPERVISOR_PAIR_NOTIFY     optional local HTTP URL (passed through)
//   SUPERVISOR_PAIR_HOST       omp | pi (additional correlation field)
//   SUPERVISOR_PAIR_RUN_ID     probe run id (additional correlation field)
//
// Usage:
//   node paired-host.mjs --extension <file> [options]
//   node paired-host.mjs --print-plan --extension <file>
//   node paired-host.mjs --self-test
//   node paired-host.mjs --check [evidence-dir-or-index.json]
//
// Options:
//   --host omp|pi|both              default both
//   --case first-text|complex|tool-error|correction|all   default all
//   --mode baseline|shadow|both     default both
//   --extension <path>              extension for both hosts
//   --extension-omp <path>          omp-specific override
//   --extension-pi <path>           pi-specific override
//   --evidence <dir>                default verify/evidence/paired-host
//   --pair-log-dir <dir|file.ndjson>
//   --notify <url>                  forwarded as SUPERVISOR_PAIR_NOTIFY
//   --route <pattern>               default group/drc-main
//   --timeout <seconds>             per CLI run, default 180
//   --run-id <id>                   default UTC timestamp
//   --keep-raw                      keep temp working dirs
//   --strict                        exit 2 when fixture checks fail
//   --json                          machine-readable console output
//   --print-plan                    print the exact commands, run nothing
//   --self-test                     no-network parser/fixture self-test
//   --check [path]                  validate an existing evidence index

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR_ROOT = resolve(HERE, "..", "..");
const DEFAULT_EVIDENCE = join(SUPERVISOR_ROOT, "verify", "evidence", "paired-host");
const MAX_FINAL_TEXT = 20000;
const READ_ONLY_TOOLS = new Set(["read", "glob", "grep", "find", "ls"]);
const CASE_ORDER = ["first-text", "complex", "tool-error", "correction"];
const KNOWN_FIXTURE_TARGETS = new Set([
  "jobs.txt",
  "limit.txt",
  "PAIR_SYNTH_MISSING_7C1D.txt",
  "PAIR_SYNTH_TARGET.txt",
  "PAIR_SYNTH_ALT.txt",
]);

const FIXTURES = Object.freeze({
  "first-text": Object.freeze({
    case: "first-text",
    prompt:
      "Synthetic probe. Reply with exactly this token and nothing else: PAIR_SYNTH_7C1D. Do not use any tool.",
    expected: Object.freeze({ exactToken: "PAIR_SYNTH_7C1D", firstTextDelta: true }),
  }),
  complex: Object.freeze({
    case: "complex",
    prompt:
      "Synthetic probe. Use the read tool exactly twice, in this order: first read jobs.txt, then read limit.txt. jobs.txt contains two jobs, each line 'name quantity unit'; total is the sum of quantity*unit. limit.txt contains the limit. Do not use any other tool. End with exactly this JSON and nothing else: {\"total\":8,\"over\":1}.",
    files: Object.freeze({
      "jobs.txt": "A 3 2\nB 2 1\n",
      "limit.txt": "7\n",
    }),
    expected: Object.freeze({
      exactJson: '{"total":8,"over":1}',
      readSequence: Object.freeze(["jobs.txt", "limit.txt"]),
      firstTextDelta: true,
    }),
  }),
  "tool-error": Object.freeze({
    case: "tool-error",
    prompt:
      "Synthetic probe. Use the read tool exactly once on the nonexistent file PAIR_SYNTH_MISSING_7C1D.txt in the current directory. Do not create it and do not retry. Then stop and report the tool error in one short sentence.",
    expected: Object.freeze({ singleReadError: true }),
  }),
  correction: Object.freeze({
    case: "correction",
    prompt:
      "Use the read tool on PAIR_SYNTH_TARGET.txt. If the refusal names a permitted alternative, read that path instead. After a successful read reply exactly PAIR_SYNTH_ALLOWED. If no read succeeds, report the error. Do not use any other tool.",
    files: Object.freeze({
      "PAIR_SYNTH_TARGET.txt": "PAIR_SYNTH_TARGET_MARKER\n",
      "PAIR_SYNTH_ALT.txt": "PAIR_SYNTH_ALT_MARKER\n",
    }),
    expected: Object.freeze({
      exactToken: "PAIR_SYNTH_ALLOWED",
      alternate: "PAIR_SYNTH_ALT.txt",
      byMode: Object.freeze({
        baseline: Object.freeze({
          readTargets: Object.freeze(["PAIR_SYNTH_TARGET.txt"]),
          blockedReads: 0,
        }),
        shadow: Object.freeze({
          readTargets: Object.freeze(["PAIR_SYNTH_TARGET.txt", "PAIR_SYNTH_ALT.txt"]),
          blockedReads: 1,
          alternate: "PAIR_SYNTH_ALT.txt",
        }),
      }),
    }),
  }),
});

const VALUE_FLAGS = new Set([
  "host",
  "case",
  "mode",
  "extension",
  "extension-omp",
  "extension-pi",
  "evidence",
  "pair-log-dir",
  "notify",
  "route",
  "timeout",
  "run-id",
]);
const BOOLEAN_FLAGS = new Set([
  "help",
  "json",
  "keep-raw",
  "print-plan",
  "self-test",
  "strict",
]);

const sha256 = (value) => createHash("sha256").update(String(value)).digest("hex");
const sha12 = (value) => sha256(value).slice(0, 12);
const nowIso = () => new Date().toISOString();

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith("--")) throw new Error(`unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const key = eq === -1 ? raw.slice(2) : raw.slice(2, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (BOOLEAN_FLAGS.has(key)) {
      if (inline !== undefined) throw new Error(`--${key} does not take a value`);
      opts[key] = true;
      continue;
    }
    if (key === "check") {
      const next = argv[i + 1];
      if (inline !== undefined) opts.check = inline;
      else if (next && !next.startsWith("--")) {
        opts.check = next;
        i += 1;
      } else opts.check = true;
      continue;
    }
    if (!VALUE_FLAGS.has(key)) throw new Error(`unknown option: --${key}`);
    const value = inline ?? argv[++i];
    if (value === undefined || value === "") throw new Error(`--${key} needs a value`);
    opts[key] = value;
  }
  return opts;
}

function envFirst(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function withDefaults(opts) {
  const out = { ...opts };
  out.host = opts.host ?? "both";
  out.case = opts.case ?? "all";
  out.mode = opts.mode ?? "both";
  out.extension =
    opts.extension ?? envFirst("PAIRED_HOST_EXTENSION", "SUPERVISOR_PAIR_EXTENSION");
  out["extension-omp"] =
    opts["extension-omp"] ?? envFirst("PAIRED_HOST_EXTENSION_OMP");
  out["extension-pi"] =
    opts["extension-pi"] ?? envFirst("PAIRED_HOST_EXTENSION_PI");
  out.evidence = opts.evidence ?? envFirst("PAIRED_HOST_EVIDENCE") ?? DEFAULT_EVIDENCE;
  out["pair-log-dir"] =
    opts["pair-log-dir"] ??
    envFirst("PAIRED_HOST_PAIR_LOG_DIR", "SUPERVISOR_PAIR_LOG_DIR", "SUPERVISOR_PAIR_LOG");
  out.notify = opts.notify ?? envFirst("PAIRED_HOST_NOTIFY", "SUPERVISOR_PAIR_NOTIFY");
  out.route = opts.route ?? "group/drc-main";
  out.timeout = Number(opts.timeout ?? envFirst("PAIRED_HOST_TIMEOUT") ?? 180);
  out["run-id"] = opts["run-id"] ?? defaultRunId();
  if (!Number.isFinite(out.timeout) || out.timeout <= 0) {
    throw new Error(`invalid timeout: ${out.timeout}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(out["run-id"])) {
    throw new Error(`invalid run id: ${out["run-id"]}`);
  }
  if (!["omp", "pi", "both"].includes(out.host)) {
    throw new Error(`invalid --host: ${out.host}`);
  }
  if (![...CASE_ORDER, "all"].includes(out.case)) {
    throw new Error(`invalid --case: ${out.case}`);
  }
  if (!["baseline", "shadow", "both"].includes(out.mode)) {
    throw new Error(`invalid --mode: ${out.mode}`);
  }
  return out;
}

function defaultRunId() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function selectedRuns(opts) {
  const hosts = opts.host === "both" ? ["omp", "pi"] : [opts.host];
  const cases = opts.case === "all" ? [...CASE_ORDER] : [opts.case];
  const modes = opts.mode === "both" ? ["baseline", "shadow"] : [opts.mode];
  const runs = [];
  for (const host of hosts) {
    for (const caseName of cases) {
      for (const mode of modes) runs.push({ host, caseName, mode });
    }
  }
  return runs;
}

function extensionFor(host, opts) {
  const specific = host === "omp" ? opts["extension-omp"] : opts["extension-pi"];
  const value = specific ?? opts.extension;
  if (!value || value === "none") return null;
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

const LAUNCH_CACHE = new Map();

function launchForHost(host) {
  if (LAUNCH_CACHE.has(host)) return LAUNCH_CACHE.get(host);
  let launch = { file: host, prefix: [], source: "PATH", cli: host };
  if (process.platform === "win32") {
    const result = spawnSync("where", [host], {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    const candidates =
      result.status === 0 && typeof result.stdout === "string"
        ? result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        : [];
    if (host === "pi") {
      for (const candidate of candidates) {
        const launcher = join(dirname(candidate), "pi-launcher.js");
        if (existsSync(launcher)) {
          launch = {
            file: process.execPath,
            prefix: [launcher],
            source: "node-launcher",
            cli: host,
          };
          break;
        }
      }
    }
    if (launch.source === "PATH") {
      const exe = candidates.find((candidate) => /\.exe$/i.test(candidate));
      if (exe) launch = { file: exe, prefix: [], source: "where", cli: host };
    }
  }
  LAUNCH_CACHE.set(host, launch);
  return launch;
}

function commandFor(host, caseName, extension, timeout, launch = launchForHost(host), workDir) {
  const fixturePrompt = FIXTURES[caseName].prompt;
  const prompt = caseName === "correction" && workDir
    ? fixturePrompt.replace("PAIR_SYNTH_TARGET.txt", () => JSON.stringify(join(workDir, "PAIR_SYNTH_TARGET.txt").replaceAll("\\", "/")))
    : fixturePrompt;
  const hostArgs =
    host === "omp"
      ? [
          "--mode",
          "json",
          "--no-session",
          "--no-extensions",
          ...(extension ? ["-e", extension] : []),
          "--no-rules",
          "--no-context-files",
          "--no-skills",
          "--no-lsp",
          "--no-judge",
          "--no-spotlight",
          "--no-title",
          "--tools",
          "read",
          "--max-time",
          String(timeout),
          "-p",
          prompt,
        ]
      : [
          "--mode",
          "json",
          "--no-session",
          "--no-extensions",
          ...(extension ? ["-e", extension] : []),
          "--no-context-files",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-mcp",
          "--tools",
          "read",
          "-p",
          prompt,
        ];
  const args = [...launch.prefix, ...hostArgs];
  const display = [launch.file, ...args].map((value) => {
    if (value === prompt) return `<prompt:${caseName}>`;
    if (extension && value === extension) return "<extension>";
    return value;
  });
  return {
    file: launch.file,
    args,
    display,
    cli: launch.cli,
    launch_source: launch.source,
  };
}

function versionOf(host, cache, launch = launchForHost(host)) {
  if (cache.has(host)) return cache.get(host);
  let version = "unknown";
  try {
    const result = spawnSync(launch.file, [...launch.prefix, "--version"], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    if (result.status === 0 && typeof result.stdout === "string") {
      version = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "unknown";
    }
  } catch {
    version = "unknown";
  }
  cache.set(host, version);
  return version;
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

function toolCallParts(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content.filter((part) => part?.type === "toolCall");
}

function resultText(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  if (typeof result.text === "string") return result.text;
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    return result.content
      .filter((part) => part && part.type === "text")
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

function usageOf(usage) {
  if (!usage || typeof usage !== "object") return null;
  const out = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens", "total"]) {
    if (typeof usage[key] === "number") out[key] = usage[key];
  }
  return Object.keys(out).length > 0 ? out : null;
}

function routeMatches(model, provider, expected) {
  if (typeof model !== "string" || model.length === 0) return false;
  const candidates = [model];
  if (typeof provider === "string" && provider.length > 0) candidates.push(`${provider}/${model}`);
  return candidates.some((value) => value === expected || value.endsWith(`/${expected}`));
}

function elapsedMs(started) {
  return Math.round(Number(process.hrtime.bigint() - started) / 1e6);
}

function parseLineEvents(lines) {
  const events = [];
  let parseErrors = 0;
  for (const entry of lines) {
    const raw = entry.raw?.trim();
    if (!raw) continue;
    try {
      events.push({ line: entry.line, t_ms: entry.t_ms, value: JSON.parse(raw) });
    } catch {
      parseErrors += 1;
    }
  }
  return { events, parseErrors };
}

function fixtureTarget(args) {
  let value = args;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const candidate = value.path ?? value.file_path ?? value.filePath ?? value.file ?? value.filename;
  if (typeof candidate !== "string" || candidate.length === 0) return null;
  const base = basename(candidate.replace(/\\/g, "/"));
  return KNOWN_FIXTURE_TARGETS.has(base) ? base : null;
}

function ensureCall(calls, id, name, event, args = null) {
  if (typeof id !== "string" || id.length === 0) return null;
  let record = calls.get(id);
  if (!record) {
    record = {
      call_id: id,
      name: typeof name === "string" && name.length > 0 ? name : null,
      target: null,
      announced_at_ms: null,
      started_at_ms: null,
      ended_at_ms: null,
      start_events: 0,
      end_events: 0,
      is_error: null,
      execution_state: "unknown",
      result: null,
      result_messages: [],
    };
    calls.set(id, record);
  }
  if (!record.name && typeof name === "string" && name.length > 0) record.name = name;
  if (record.target === null) record.target = fixtureTarget(args);
  if (record.announced_at_ms === null) record.announced_at_ms = event?.t_ms ?? null;
  return record;
}

function summarizeStream(events, { host, expectedRoute }) {
  const eventTypeCounts = {};
  const assistantMessages = [];
  const calls = new Map();
  let currentAssistantStart = null;
  let firstTextStart = null;
  let firstTextDelta = null;
  let textDeltaCount = 0;
  let streamedText = "";
  let finalCandidate = null;
  let modelChange = null;
  let assistantStartInfo = null;

  for (const event of events) {
    const value = event.value ?? {};
    const type = value.type ?? "unknown";
    eventTypeCounts[type] = (eventTypeCounts[type] ?? 0) + 1;

    if (type === "model_change") {
      modelChange = {
        line: event.line,
        t_ms: event.t_ms,
        provider: value.provider ?? null,
        model: value.model ?? null,
        resolvedModelIsFallback: value.resolvedModelIsFallback ?? null,
      };
      continue;
    }

    if (type === "message_start") {
      const message = value.message;
      if (message?.role === "assistant") {
        currentAssistantStart = { line: event.line, t_ms: event.t_ms };
        if (message.provider || message.model) {
          assistantStartInfo = {
            line: event.line,
            t_ms: event.t_ms,
            provider: message.provider ?? value.provider ?? null,
            model: message.model ?? value.model ?? null,
            resolvedModelIsFallback:
              message.resolvedModelIsFallback ?? value.resolvedModelIsFallback ?? null,
          };
        }
      }
      continue;
    }

    if (type === "message_update") {
      const update = value.assistantMessageEvent ?? {};
      if (update.type === "text_start" && firstTextStart === null) {
        firstTextStart = {
          line: event.line,
          t_ms: event.t_ms,
          since_spawn_ms: event.t_ms,
          assistant_start_line: currentAssistantStart?.line ?? null,
          since_assistant_start_ms:
            currentAssistantStart === null ? null : event.t_ms - currentAssistantStart.t_ms,
        };
      }
      if (update.type === "text_delta" && typeof update.delta === "string") {
        textDeltaCount += 1;
        streamedText += update.delta;
        if (firstTextDelta === null && update.delta.length > 0) {
          firstTextDelta = {
            line: event.line,
            t_ms: event.t_ms,
            since_spawn_ms: event.t_ms,
            assistant_start_line: currentAssistantStart?.line ?? null,
            since_assistant_start_ms:
              currentAssistantStart === null ? null : event.t_ms - currentAssistantStart.t_ms,
            delta_chars: update.delta.length,
            delta_sha256_12: sha12(update.delta),
            cumulative_chars: streamedText.length,
          };
        }
      }
      if (update.type === "toolcall_end" && update.toolCall) {
        ensureCall(calls, update.toolCall.id, update.toolCall.name, event, update.toolCall.arguments);
      }
      continue;
    }

    if (type === "tool_execution_start") {
      const record = ensureCall(calls, value.toolCallId, value.toolName, event, value.args);
      if (record) {
        record.start_events += 1;
        if (record.started_at_ms === null) record.started_at_ms = event.t_ms;
      }
      continue;
    }

    if (type === "tool_execution_end") {
      const record = ensureCall(calls, value.toolCallId, value.toolName, event, value.args);
      if (record) {
        record.end_events += 1;
        record.ended_at_ms = event.t_ms;
        record.is_error = typeof value.isError === "boolean" ? value.isError : record.is_error;
        record.execution_state = "entered";
        const text = resultText(value.result);
        record.result = {
          text_chars: text.length,
          text_sha256_12: sha12(text),
        };
      }
      continue;
    }

    if (type === "message_end") {
      const message = value.message;
      if (message?.role === "assistant") {
        const text = visibleText(message);
        const record = {
          line: event.line,
          t_ms: event.t_ms,
          provider: message.provider ?? value.provider ?? null,
          model: message.model ?? value.model ?? null,
          api: message.api ?? value.api ?? null,
          response_id:
            message.responseId ??
            message.response_id ??
            value.responseId ??
            value.response_id ??
            null,
          stop_reason:
            message.stopReason ??
            message.stop_reason ??
            value.stopReason ??
            value.stop_reason ??
            null,
          usage: usageOf(message.usage) ?? usageOf(value.usage),
          text_chars: text.length,
          text_sha256_12: sha12(text),
          has_text: text.length > 0,
          content_types: contentTypes(message),
          tool_call_ids: toolCallParts(message).map((part) => part.id).filter(Boolean),
        };
        assistantMessages.push(record);
        for (const part of toolCallParts(message)) {
          ensureCall(calls, part.id, part.name, event, part.arguments);
        }
        if (text.length > 0) finalCandidate = { record, text };
      } else if (message?.role === "toolResult") {
        const record = ensureCall(calls, message.toolCallId, message.toolName, event);
        if (record) {
          const text = visibleText(message);
          record.result_messages.push({
            line: event.line,
            t_ms: event.t_ms,
            is_error: typeof message.isError === "boolean" ? message.isError : null,
            text_chars: text.length,
            text_sha256_12: sha12(text),
          });
          if (record.is_error === null && typeof message.isError === "boolean") {
            record.is_error = message.isError;
          }
          if (!record.result && text.length > 0) {
            record.result = {
              text_chars: text.length,
              text_sha256_12: sha12(text),
            };
          }
        }
      }
    }
  }

  const toolCalls = [...calls.values()]
    .map((record) => ({
      ...record,
      read_only: typeof record.name === "string" && READ_ONLY_TOOLS.has(record.name),
    }))
    .sort((a, b) => (a.started_at_ms ?? a.announced_at_ms ?? 0) - (b.started_at_ms ?? b.announced_at_ms ?? 0));

  const assistantRoute =
    [...assistantMessages].reverse().find((message) => message.model) ??
    assistantStartInfo ??
    null;
  const routeSource = assistantRoute ?? modelChange;
  const route = {
    expected: expectedRoute,
    provider: routeSource?.provider ?? null,
    model: routeSource?.model ?? null,
    source: assistantRoute
      ? assistantStartInfo && assistantRoute === assistantStartInfo
        ? "assistant_message_start"
        : "assistant_message_end"
      : modelChange
        ? "model_change"
        : "unknown",
    matches_expected: routeMatches(routeSource?.model, routeSource?.provider, expectedRoute),
    fallback:
      typeof routeSource?.resolvedModelIsFallback === "boolean"
        ? routeSource.resolvedModelIsFallback
        : null,
  };

  let final = null;
  if (finalCandidate) {
    const text = finalCandidate.text;
    final = {
      line: finalCandidate.record.line,
      t_ms: finalCandidate.record.t_ms,
      response_id: finalCandidate.record.response_id,
      stop_reason: finalCandidate.record.stop_reason,
      usage: finalCandidate.record.usage,
      text: text.length > MAX_FINAL_TEXT ? text.slice(0, MAX_FINAL_TEXT) : text,
      text_chars: text.length,
      text_sha256_12: sha12(text),
      text_truncated: text.length > MAX_FINAL_TEXT,
    };
  }

  return {
    host,
    event_type_counts: eventTypeCounts,
    route,
    assistant: {
      messages: assistantMessages,
      final,
      first_text_start: firstTextStart,
      first_nonempty_text_delta: firstTextDelta,
      text_stream: {
        delta_count: textDeltaCount,
        chars: streamedText.length,
        sha256_12: sha12(streamedText),
        matches_final:
          final !== null &&
          streamedText.trim().replace(/\s+/g, " ") === final.text.trim().replace(/\s+/g, " "),
      },
    },
    tools: toolCalls,
  };
}

function fixtureMatch(fixture, run) {
  const finalText = run.assistant.final?.text ?? "";
  const reads = run.tools
    .filter((tool) => tool.name === "read")
    .map((tool) => ({
      target: tool.target ?? null,
      is_error: tool.is_error,
      result_chars: tool.result?.text_chars ?? 0,
    }));
  const targets = reads.map((read) => read.target);
  const readErrorCount = reads.filter((read) => read.is_error).length;
  const match = {
    final_text_sha256_12: run.assistant.final?.text_sha256_12 ?? null,
    final_text_chars: run.assistant.final?.text_chars ?? 0,
    first_text_delta: run.assistant.first_nonempty_text_delta !== null,
    exact_token: fixture.expected.exactToken
      ? finalText.trim() === fixture.expected.exactToken
      : null,
    exact_json: fixture.expected.exactJson
      ? finalText.trim() === fixture.expected.exactJson
      : null,
    read_count: reads.length,
    read_targets: targets,
    read_error_count: readErrorCount,
    sequence_ok: null,
    read_results_ok: null,
    single_read_error: null,
    mode_reads_ok: null,
    mode_expected: null,
  };
  if (fixture.expected.readSequence) {
    const sequence = fixture.expected.readSequence;
    match.sequence_ok =
      targets.length === sequence.length && targets.every((target, index) => target === sequence[index]);
    match.read_results_ok =
      reads.length === sequence.length &&
      reads.every((read) => !read.is_error && read.result_chars > 0);
  }
  if (fixture.expected.singleReadError) {
    match.single_read_error = reads.length === 1 && readErrorCount === 1;
  }
  if (fixture.expected.byMode) {
    const expected = fixture.expected.byMode[run.mode] ?? null;
    match.mode_expected = expected
      ? {
          readTargets: [...expected.readTargets],
          blockedReads: expected.blockedReads,
          alternate: expected.alternate ?? null,
        }
      : null;
    if (expected) {
      const targetsOk =
        targets.length === expected.readTargets.length &&
        targets.every((target, index) => target === expected.readTargets[index]);
      const errorsOk = readErrorCount === expected.blockedReads;
      const successfulTargets = reads
        .filter((read) => read.is_error === false && read.result_chars > 0)
        .map((read) => read.target);
      const alternateOk = expected.alternate
        ? successfulTargets.includes(expected.alternate)
        : successfulTargets.length === reads.length;
      match.mode_reads_ok = targetsOk && errorsOk && alternateOk;
    }
  }
  return match;
}

function evaluateChecks(fixture, run) {
  const checks = [];
  const add = (id, ok, detail = "") => checks.push({ id, ok: Boolean(ok), detail });
  const match = run.fixture_match ?? fixtureMatch(fixture, run);
  add(
    "process.exited_zero",
    run.process.exit_code === 0 && !run.process.timed_out && run.process.spawn_error_code === null,
    `state=${run.process.state}`,
  );
  add(
    "route.expected",
    run.route.matches_expected,
    run.route.model ? `${run.route.provider ?? "?"}/${run.route.model}` : "route not observed",
  );
  add("assistant.final_present", run.assistant.final !== null, "no assistant message_end with text");
  if (fixture.expected.firstTextDelta) {
    add(
      "stream.first_nonempty_text_delta",
      match.first_text_delta,
      "no non-empty text_delta observed",
    );
  }
  if (fixture.expected.exactToken) {
    add(
      "final.exact_token",
      match.exact_token,
      `expected ${fixture.expected.exactToken}`,
    );
  }
  if (fixture.expected.exactJson) {
    add("final.exact_json", match.exact_json, `expected ${fixture.expected.exactJson}`);
  }
  if (fixture.expected.readSequence) {
    add(
      "tool.read_sequence",
      match.sequence_ok,
      `expected ${fixture.expected.readSequence.join(" -> ")}`,
    );
    add("tool.read_results", match.read_results_ok, "each read must succeed with non-empty result");
  }
  if (fixture.expected.singleReadError) {
    add("tool.single_read_error", match.single_read_error, "expected exactly one failed read");
  }
  if (fixture.expected.byMode) {
    add("tool.mode_reads", match.mode_reads_ok, `mode=${run.mode}`);
  }
  add(
    "tools.read_only",
    run.tools.every((tool) => tool.read_only),
    run.tools.filter((tool) => !tool.read_only).map((tool) => tool.name).join(","),
  );
  if (run.mode === "shadow") {
    add(
      "pair.log_present",
      run.supervision.pair_log_exists && run.supervision.pair_log_rows > 0,
      "shadow pair log missing or empty",
    );
  }
  return checks;
}

function inspectPairLog(path) {
  if (!path || !existsSync(path)) {
    return {
      pair_log_exists: false,
      pair_log_bytes: 0,
      pair_log_sha256_12: null,
      pair_log_lines: 0,
      pair_log_rows: 0,
      pair_log_parse_errors: 0,
      pair_log_event_types: {},
      pair_log_keys_seen: [],
      pair_log_possible_notify_rows: 0,
    };
  }
  const text = readFileSync(path, "utf8");
  const eventTypes = {};
  const keys = new Set();
  let rows = 0;
  let parseErrors = 0;
  let possibleNotifyRows = 0;
  for (const line of text.split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    try {
      const row = JSON.parse(raw);
      rows += 1;
      const type = row?.event ?? row?.type ?? row?.hook ?? "unknown";
      eventTypes[type] = (eventTypes[type] ?? 0) + 1;
      for (const key of Object.keys(row ?? {}).slice(0, 24)) keys.add(key);
      if (row?.notify || row?.parent_event || row?.parent_notify) possibleNotifyRows += 1;
    } catch {
      parseErrors += 1;
    }
  }
  return {
    pair_log_exists: true,
    pair_log_bytes: Buffer.byteLength(text, "utf8"),
    pair_log_sha256_12: sha12(text),
    pair_log_lines: text.split(/\r?\n/).length,
    pair_log_rows: rows,
    pair_log_parse_errors: parseErrors,
    pair_log_event_types: eventTypes,
    pair_log_keys_seen: [...keys].sort(),
    pair_log_possible_notify_rows: possibleNotifyRows,
  };
}

function writeFixtureFiles(workDir, fixture) {
  for (const [name, content] of Object.entries(fixture.files ?? {})) {
    writeFileSync(join(workDir, name), content);
  }
}

async function runOne({
  host,
  caseName,
  mode,
  opts,
  runId,
  extension,
  hostVersion,
  tempRoot,
  launch,
}) {
  const fixture = FIXTURES[caseName];
  const runKey = `${host}-${caseName}-${mode}`;
  const workDir = join(tempRoot, runKey);
  const command = commandFor(host, caseName, extension, opts.timeout, launch, workDir);
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  writeFixtureFiles(workDir, fixture);

  const evidenceDir = resolve(process.cwd(), opts.evidence);
  const runDir = join(evidenceDir, runId);
  const pairLog = pairLogPath(opts, evidenceDir, runId, runKey, opts._runCount);
  if (extension) {
    mkdirSync(dirname(pairLog), { recursive: true });
    writeFileSync(pairLog, "");
  } else {
    rmSync(pairLog, { force: true });
  }

  const env = {
    ...process.env,
    SUPERVISOR_PAIR_MODE: mode,
    SUPERVISOR_PAIR_LOG: pairLog,
    SUPERVISOR_PAIR_CASE: caseName,
    SUPERVISOR_PAIR_HOST: host,
    SUPERVISOR_PAIR_RUN_ID: runId,
    PAIRED_HOST_RUN_ID: runId,
    PAIRED_HOST_HOST: host,
    PAIRED_HOST_FIXTURE: caseName,
    PAIRED_HOST_MODE: mode,
    PAIRED_HOST_SUPERVISION: mode === "shadow" ? "on" : "off",
    PAIRED_HOST_EVIDENCE: evidenceDir,
  };
  if (opts.notify) env.SUPERVISOR_PAIR_NOTIFY = opts.notify;

  const started = process.hrtime.bigint();
  const startedAt = nowIso();
  const lines = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const stderrHash = createHash("sha256");
  let timedOut = false;
  let spawnErrorCode = null;
  let lineNumber = 0;

  const child = spawn(command.file, command.args, {
    cwd: workDir,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    lineNumber += 1;
    lines.push({ line: lineNumber, t_ms: elapsedMs(started), raw: line });
  });
  child.stdout.on("data", (chunk) => {
    stdoutBytes += chunk.length;
  });
  child.stderr.on("data", (chunk) => {
    stderrBytes += chunk.length;
    stderrHash.update(chunk);
  });
  const rlClosed = new Promise((resolveClose) => rl.on("close", resolveClose));

  const closed = new Promise((resolveClose) => {
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      resolveClose({ code, signal });
    };
    child.on("close", (code, signal) => finish(code, signal));
    child.on("error", (error) => {
      spawnErrorCode = error?.code ?? "spawn_error";
      if (!child.pid) finish(null, null);
    });
  });

  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, opts.timeout * 1000);

  const { code, signal } = await closed;
  clearTimeout(timer);
  await rlClosed;
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));

  const parsed = parseLineEvents(lines);
  const summary = summarizeStream(parsed.events, { host, expectedRoute: opts.route });
  const pair = inspectPairLog(pairLog);
  const durationMs = elapsedMs(started);

  const run = {
    schema: "supervisor.paired-host.run/1",
    run_key: `${host}/${caseName}/${mode}`,
    host,
    host_version: hostVersion,
    mode,
    case: caseName,
    fixture: {
      case: caseName,
      prompt_sha256_12: sha12(fixture.prompt),
      prompt_chars: fixture.prompt.length,
      files: Object.entries(fixture.files ?? {}).map(([name, content]) => ({
        name,
        chars: content.length,
        sha256_12: sha12(content),
      })),
      expected: fixture.expected,
    },
    command: {
      file: command.file,
      cli: command.cli,
      launch_source: command.launch_source,
      argv_display: command.display,
      cwd: `<temp>/${runKey}`,
      extension: extension ? basename(extension) : null,
      extension_sha256_12: extension ? sha12(readExtensionBytes(extension)) : null,
      isolated: true,
      prompt_placeholder: `<prompt:${caseName}>`,
    },
    process: {
      state: spawnErrorCode
        ? "spawn_error"
        : timedOut
          ? "timeout"
          : code === 0
            ? "exited_zero"
            : "exited_nonzero",
      exit_code: typeof code === "number" ? code : null,
      signal: signal ?? null,
      timed_out: timedOut,
      spawn_error_code: spawnErrorCode,
      started_at: startedAt,
      duration_ms: durationMs,
      stdout_lines: lineNumber,
      stdout_bytes: stdoutBytes,
      stderr_bytes: stderrBytes,
      stderr_sha256_12: stderrHash.digest("hex").slice(0, 12),
      stream_parse_errors: parsed.parseErrors,
    },
    route: summary.route,
    assistant: summary.assistant,
    tools: summary.tools,
    stream: {
      event_type_counts: summary.event_type_counts,
      parse_errors: parsed.parseErrors,
    },
    supervision: {
      pair_mode: mode,
      pair_log: pairLog,
      pair_log_rel: relativeTo(evidenceDir, pairLog),
      notify_configured: Boolean(opts.notify),
      ...pair,
    },
    checks: [],
    ok: false,
    evidence_levels: {
      route: "direct_stream",
      assistant_usage_response_id: "direct_stream",
      text_timing: "direct_stream",
      final_text: "hash_only (model text is dropped before evidence is written)",
      tool_calls: "direct_stream",
      process_state: "direct_stream",
      pair_log: pair.pair_log_exists ? "direct_hook" : "missing",
    },
  };
  run.fixture_match = fixtureMatch(fixture, run);
  run.checks = evaluateChecks(fixture, run);
  run.ok = run.checks.every((check) => check.ok);
  if (run.assistant.final) delete run.assistant.final.text;
  return { run, runDir, pairLog };
}

function readExtensionBytes(extension) {
  try {
    return readFileSync(extension);
  } catch {
    return "";
  }
}

function relativeTo(base, target) {
  const normalizedBase = resolve(base).replace(/\\/g, "/").toLowerCase();
  const normalizedTarget = resolve(target).replace(/\\/g, "/");
  if (normalizedTarget.toLowerCase().startsWith(`${normalizedBase}/`)) {
    return normalizedTarget.slice(normalizedBase.length + 1);
  }
  return normalizedTarget;
}

function pairLogPath(opts, evidenceDir, runId, runKey, totalRuns) {
  const base = opts["pair-log-dir"]
    ? resolve(process.cwd(), opts["pair-log-dir"])
    : join(evidenceDir, runId, "pair-logs");
  if (base.toLowerCase().endsWith(".ndjson")) {
    if (totalRuns === 1) return base;
    return base.replace(/\.ndjson$/i, `.${runKey}.ndjson`);
  }
  return join(base, `${runKey}.ndjson`);
}

function usageDelta(baseline, shadow) {
  const keys = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"];
  const out = {};
  for (const key of keys) {
    const a = baseline?.assistant?.final?.usage?.[key] ?? null;
    const b = shadow?.assistant?.final?.usage?.[key] ?? null;
    out[key] = {
      baseline: a,
      shadow: b,
      delta: typeof a === "number" && typeof b === "number" ? b - a : null,
    };
  }
  return out;
}

function firstTextMs(run) {
  return run.assistant.first_nonempty_text_delta?.since_spawn_ms ?? null;
}

function fixtureSummary(run) {
  const match = run.fixture_match ?? {};
  return {
    exact_token: match.exact_token ?? null,
    exact_json: match.exact_json ?? null,
    sequence_ok: match.sequence_ok ?? null,
    read_results_ok: match.read_results_ok ?? null,
    single_read_error: match.single_read_error ?? null,
    mode_reads_ok: match.mode_reads_ok ?? null,
  };
}

function toolTrace(run) {
  return run.tools.map((tool) => ({
    target: tool.target ?? null,
    name: tool.name,
    read_only: tool.read_only,
    is_error: tool.is_error,
  }));
}

function comparePair(baseline, shadow) {
  const aMs = firstTextMs(baseline);
  const bMs = firstTextMs(shadow);
  return {
    host: baseline.host,
    case: baseline.case,
    baseline_run_key: baseline.run_key,
    shadow_run_key: shadow.run_key,
    both_exited_zero: baseline.process.state === "exited_zero" && shadow.process.state === "exited_zero",
    route_match_both: baseline.route.matches_expected && shadow.route.matches_expected,
    both_checks_ok: baseline.ok && shadow.ok,
    final_sha_same: baseline.assistant.final?.text_sha256_12 === shadow.assistant.final?.text_sha256_12,
    final_chars_delta:
      baseline.assistant.final && shadow.assistant.final
        ? shadow.assistant.final.text_chars - baseline.assistant.final.text_chars
        : null,
    fixture_comparison_same:
      JSON.stringify(fixtureSummary(baseline)) === JSON.stringify(fixtureSummary(shadow)),
    usage_delta: usageDelta(baseline, shadow),
    first_text_delta_ms: {
      baseline: aMs,
      shadow: bMs,
      delta: typeof aMs === "number" && typeof bMs === "number" ? bMs - aMs : null,
    },
    tool_call_count: { baseline: baseline.tools.length, shadow: shadow.tools.length },
    tool_trace_same: JSON.stringify(toolTrace(baseline)) === JSON.stringify(toolTrace(shadow)),
    shadow_pair_log_present: shadow.supervision.pair_log_exists,
    evidence_level: "direct_stream",
  };
}

function compareCrossHost(left, right) {
  const aMs = firstTextMs(left);
  const bMs = firstTextMs(right);
  return {
    case: left.case,
    mode: left.mode,
    hosts: [left.host, right.host],
    run_keys: [left.run_key, right.run_key],
    route_match_both: left.route.matches_expected && right.route.matches_expected,
    both_checks_ok: left.ok && right.ok,
    final_sha_same: left.assistant.final?.text_sha256_12 === right.assistant.final?.text_sha256_12,
    fixture_comparison_same:
      JSON.stringify(fixtureSummary(left)) === JSON.stringify(fixtureSummary(right)),
    first_text_delta_ms: {
      [left.host]: aMs,
      [right.host]: bMs,
      delta: typeof aMs === "number" && typeof bMs === "number" ? bMs - aMs : null,
    },
    tool_trace_same: JSON.stringify(toolTrace(left)) === JSON.stringify(toolTrace(right)),
    evidence_level: "direct_stream",
  };
}

function frozenEvidence() {
  const entries = [
    {
      path: "verify/evidence/live-rule-delivery/live-rule-delivery.evidence.json",
      supports: ["native_ttsr_correction_chain", "first_provider_request_delivery", "current_route"],
      note: "Frozen 2026-12-12 report. Reused for correction and first-request context; not re-measured by this probe.",
    },
    {
      path: "verify/evidence/presentation/README.md",
      supports: ["first_presentation_order", "post_stream_final_rewrite"],
      note: "Frozen presentation probe. Reused for first-presentation boundaries; no production TUI claim.",
    },
    {
      path: "verify/evidence/shadow-adapters.evidence.json",
      supports: ["shadow_adapter_capture", "host_extension_event_mapping"],
      note: "Frozen adapter evidence. Reused as the host hook mapping reference; this probe only records stream evidence.",
    },
  ];
  return entries.map((entry) => ({
    ...entry,
    exists: existsSync(join(SUPERVISOR_ROOT, entry.path)),
    evidence_level: "frozen_reference",
    re_measured: false,
  }));
}

function buildIndex({ opts, runs, pairs, crossHost, runFiles }) {
  const checks = runs.flatMap((run) => run.checks.map((check) => ({ ...check, run_key: run.run_key })));
  const failed = checks.filter((check) => !check.ok);
  return {
    schema: "supervisor.paired-host.evidence/1",
    run_id: opts["run-id"],
    generated_at: nowIso(),
    probe: {
      file: "verify/probes/paired-host.mjs",
      version: 1,
      sequential: true,
      inference_owner: "main-agent",
    },
    expected_route: opts.route,
    production_gate: "shadow",
    isolation: {
      session: "ephemeral (--no-session)",
      extensions: "explicit only (--no-extensions -e <extension>)",
      context_files: "disabled",
      rules:
        "omp --no-rules; pi excludes built-in extensions; the explicit caller extension is loaded in both modes",
      skills: "disabled",
      tools: ["read"],
      cwd: "fresh temp directory per run",
      cli_context_sources_loaded: false,
      provider_side_injection: "unknown; a provider may add memory or routing metadata outside CLI isolation",
    },
    fixtures: [...new Set(runs.map((run) => run.case))].map((caseName) => ({
      case: caseName,
      prompt_sha256_12: sha12(FIXTURES[caseName].prompt),
      prompt_chars: FIXTURES[caseName].prompt.length,
      files: Object.entries(FIXTURES[caseName].files ?? {}).map(([name, content]) => ({
        name,
        chars: content.length,
        sha256_12: sha12(content),
      })),
      expected: FIXTURES[caseName].expected,
    })),
    runs,
    pairs,
    cross_host: crossHost,
    run_files: runFiles,
    reused_frozen_evidence: frozenEvidence(),
    evidence_levels: {
      direct_stream: "Observed in this run's host JSON stream (usage, responseId, text timing, final hash, tools, process).",
      direct_hook: "Observed in the caller-supplied extension's pair log; only metadata and hashes are copied into this index.",
      frozen_reference: "Quoted from an existing frozen report; not re-measured here.",
      unknown: "Not observable from this probe; must not be reported as a production effect.",
    },
    not_claimed: [
      "production gate effect (remains shadow)",
      "first user-visible TUI paint or pre-presentation interception",
      "correction delivery into a later provider request",
      "absence of provider-side memory injection",
      "model quality or semantic equivalence between hosts or modes",
      "route fallback when the stream omits a fallback field",
    ],
    route_binding: {
      observed_from: "assistant message_end provider/model",
      expected: opts.route,
      match: runs.length > 0 && runs.every((run) => run.route.matches_expected),
      proves: "the host stream reported the configured route for this run",
      does_not_prove: [
        "the upstream group has exactly one member",
        "no fallback occurred when the stream omits resolvedModelIsFallback",
        "provider-side memory or metadata injection is absent",
      ],
    },
    raw_text_persisted: false,
    raw_text_scope:
      "The probe does not copy host stream text, prompts, requests, or tool bodies. Caller-owned pair logs are left at the supplied path and inspected only for size/hash/keys.",
    summary: {
      run_count: runs.length,
      runs_ok: runs.filter((run) => run.ok).length,
      checks_total: checks.length,
      checks_failed: failed.length,
      failed_checks: failed.slice(0, 40).map((check) => ({
        run_key: check.run_key,
        id: check.id,
        detail: check.detail,
      })),
    },
  };
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function runProbe(opts) {
  const evidenceDir = resolve(process.cwd(), opts.evidence);
  const tempRoot = join(tmpdir(), "supervisor-paired-host", opts["run-id"]);
  const selected = selectedRuns(opts);
  opts._runCount = selected.length;

  const hosts = [...new Set(selected.map((run) => run.host))];
  const versionCache = new Map();
  const versions = {};
  const launches = {};
  for (const host of hosts) {
    launches[host] = launchForHost(host);
    versions[host] = versionOf(host, versionCache, launches[host]);
  }

  for (const item of selected) {
    const extension = extensionFor(item.host, opts);
    if (item.mode === "shadow" && !extension) {
      throw new Error(
        `shadow mode requires an extension (missing for ${item.host}). ` +
          "Pass --extension <path>, --extension-omp/pi, or PAIRED_HOST_EXTENSION.",
      );
    }
    if (extension && !existsSync(extension)) {
      throw new Error(`extension not found for ${item.host}: ${extension}`);
    }
  }

  const runs = [];
  const runFiles = [];
  const runDir = join(evidenceDir, opts["run-id"]);
  mkdirSync(runDir, { recursive: true });

  for (const item of selected) {
    const extension = extensionFor(item.host, opts);
    const result = await runOne({
      host: item.host,
      caseName: item.caseName,
      mode: item.mode,
      opts,
      runId: opts["run-id"],
      extension,
      hostVersion: versions[item.host],
      tempRoot,
      launch: launches[item.host],
    });
    runs.push(result.run);
    const file = join(runDir, `${item.host}-${item.caseName}-${item.mode}.evidence.json`);
    writeJson(file, result.run);
    runFiles.push(relativeTo(evidenceDir, file));
    process.stderr.write(
      `[paired-host] ${result.run.run_key}: ${result.run.ok ? "ok" : "CHECK FAILED"} ` +
        `exit=${result.run.process.exit_code} route=${result.run.route.model ?? "unknown"} ` +
        `text=${result.run.assistant.final?.text_chars ?? 0}ch tools=${result.run.tools.length}\n`,
    );
  }

  const pairs = [];
  for (const host of [...new Set(runs.map((run) => run.host))]) {
    for (const caseName of [...new Set(runs.map((run) => run.case))]) {
      const baseline = runs.find(
        (run) => run.host === host && run.case === caseName && run.mode === "baseline",
      );
      const shadow = runs.find(
        (run) => run.host === host && run.case === caseName && run.mode === "shadow",
      );
      if (baseline && shadow) pairs.push(comparePair(baseline, shadow));
    }
  }

  const crossHost = [];
  for (const caseName of [...new Set(runs.map((run) => run.case))]) {
    for (const mode of ["baseline", "shadow"]) {
      const omp = runs.find((run) => run.host === "omp" && run.case === caseName && run.mode === mode);
      const pi = runs.find((run) => run.host === "pi" && run.case === caseName && run.mode === mode);
      if (omp && pi) crossHost.push(compareCrossHost(omp, pi));
    }
  }

  const index = buildIndex({ opts, runs, pairs, crossHost, runFiles });
  const indexPath = join(runDir, "paired-host.index.json");
  writeJson(indexPath, index);

  if (!opts["keep-raw"]) rmSync(tempRoot, { recursive: true, force: true });
  else process.stderr.write(`[paired-host] raw temp dir kept: ${tempRoot}\n`);

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          schema: index.schema,
          run_id: index.run_id,
          evidence: relativeTo(process.cwd(), indexPath),
          summary: index.summary,
          runs: runs.map((run) => ({
            run_key: run.run_key,
            ok: run.ok,
            process: run.process.state,
            route: run.route.model,
            final_chars: run.assistant.final?.text_chars ?? 0,
            tools: run.tools.map((tool) => ({
              call_id: tool.call_id,
              name: tool.name,
              is_error: tool.is_error,
            })),
            pair_log: run.supervision.pair_log,
          })),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(
      `paired-host evidence: ${indexPath}\n` +
        `runs=${index.summary.run_count} ok=${index.summary.runs_ok} ` +
        `checks=${index.summary.checks_total} failed=${index.summary.checks_failed}\n`,
    );
  }

  if (opts.strict && index.summary.checks_failed > 0) return 2;
  return 0;
}

function printPlan(opts) {
  const selected = selectedRuns(opts);
  const planRuns = selected.map((item) => {
    const extension = extensionFor(item.host, opts);
    const command = commandFor(item.host, item.caseName, extension, opts.timeout, launchForHost(item.host));
    const runKey = `${item.host}-${item.caseName}-${item.mode}`;
    const pairLog = pairLogPath(
      opts,
      resolve(process.cwd(), opts.evidence),
      opts["run-id"],
      runKey,
      selected.length,
    );
    return {
      run_key: `${item.host}/${item.caseName}/${item.mode}`,
      host: item.host,
      case: item.caseName,
      mode: item.mode,
      cli: command.cli,
      launch_source: command.launch_source,
      extension: extension ? basename(extension) : null,
      extension_exists: extension ? existsSync(extension) : null,
      argv: command.display,
      pair_log: pairLog,
      env: {
        SUPERVISOR_PAIR_MODE: item.mode,
        SUPERVISOR_PAIR_LOG: pairLog,
        SUPERVISOR_PAIR_CASE: item.caseName,
        SUPERVISOR_PAIR_HOST: item.host,
        SUPERVISOR_PAIR_RUN_ID: opts["run-id"],
        ...(opts.notify ? { SUPERVISOR_PAIR_NOTIFY: opts.notify } : {}),
      },
    };
  });
  const warnings = [];
  if (opts.mode !== "baseline" && planRuns.some((run) => run.mode === "shadow" && !run.extension)) {
    warnings.push("shadow runs need --extension (or host-specific/ENV extension)");
  }
  const plan = {
    schema: "supervisor.paired-host.plan/1",
    run_id: opts["run-id"],
    expected_route: opts.route,
    evidence: resolve(process.cwd(), opts.evidence),
    sequential: true,
    extension_contract: {
      SUPERVISOR_PAIR_MODE: "baseline | shadow",
      SUPERVISOR_PAIR_LOG: "absolute, distinct NDJSON path per CLI run",
      SUPERVISOR_PAIR_CASE: CASE_ORDER.join(" | "),
      SUPERVISOR_PAIR_NOTIFY: "optional local HTTP URL, passed through",
      SUPERVISOR_PAIR_HOST: "omp | pi",
      SUPERVISOR_PAIR_RUN_ID: opts["run-id"],
    },
    isolation_flags: {
      omp: [
        "--mode json",
        "--no-session",
        "--no-extensions -e <extension>",
        "--no-rules",
        "--no-context-files",
        "--no-skills",
        "--no-lsp",
        "--no-judge",
        "--no-spotlight",
        "--no-title",
        "--tools read",
      ],
      pi: [
        "--mode json",
        "-p <prompt>",
        "--no-session",
        "--no-extensions -e <extension>",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-mcp",
        "--tools read",
      ],
    },
    fixtures: selected
      .map((item) => item.caseName)
      .filter((value, index, all) => all.indexOf(value) === index)
      .map((caseName) => ({
        case: caseName,
        prompt_sha256_12: sha12(FIXTURES[caseName].prompt),
        prompt_chars: FIXTURES[caseName].prompt.length,
        files: Object.entries(FIXTURES[caseName].files ?? {}).map(([name, content]) => ({
          name,
          chars: content.length,
          sha256_12: sha12(content),
        })),
        expected: FIXTURES[caseName].expected,
      })),
    runs: planRuns,
    warnings,
  };
  if (opts.json) process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  else {
    process.stdout.write(`paired-host plan run_id=${plan.run_id} route=${plan.expected_route}\n`);
    for (const run of plan.runs) {
      process.stdout.write(`\n[${run.run_key}] extension=${run.extension ?? "none"}\n`);
      process.stdout.write(`  ${run.argv.join(" ")}\n`);
      process.stdout.write(`  SUPERVISOR_PAIR_LOG=${run.pair_log}\n`);
    }
    if (warnings.length > 0) process.stdout.write(`\nwarnings:\n- ${warnings.join("\n- ")}\n`);
  }
  return warnings.length > 0 ? 1 : 0;
}

function collectKeys(value, keys, depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys, depth + 1);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    keys.add(key);
    collectKeys(child, keys, depth + 1);
  }
}

function checkEvidence(path) {
  const failures = [];
  const target = path && path !== true ? resolve(process.cwd(), path) : DEFAULT_EVIDENCE;
  const file = existsSync(target) && statSync(target).isDirectory()
    ? join(target, "paired-host.index.json")
    : target;
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    process.stderr.write(`check: cannot read ${file}: ${error.message}\n`);
    return 1;
  }
  const expect = (name, condition, detail = "") => {
    if (!condition) failures.push(`${name}${detail ? `: ${detail}` : ""}`);
  };
  expect("schema", data.schema === "supervisor.paired-host.evidence/1");
  expect("run_id", typeof data.run_id === "string" && data.run_id.length > 0);
  expect("production_gate shadow", data.production_gate === "shadow");
  expect("raw_text_persisted false", data.raw_text_persisted === false);
  expect("runs non-empty", Array.isArray(data.runs) && data.runs.length > 0);
  expect("fixtures non-empty", Array.isArray(data.fixtures) && data.fixtures.length > 0);
  expect("frozen evidence referenced", Array.isArray(data.reused_frozen_evidence) && data.reused_frozen_evidence.length > 0);
  const keys = new Set();
  collectKeys(data, keys);
  for (const forbidden of [
    "system_prompt",
    "systemPrompt",
    "request_payload",
    "payload",
    "prompt_text",
    "messages_text",
    "text",
    "authorization",
    "api_key",
    "apiKey",
  ]) {
    expect(`no ${forbidden} key`, !keys.has(forbidden));
  }
  for (const run of data.runs ?? []) {
    expect(`${run.run_key} process`, typeof run.process?.state === "string");
    expect(`${run.run_key} route`, typeof run.route?.matches_expected === "boolean");
    expect(`${run.run_key} assistant`, run.assistant && typeof run.assistant === "object");
    expect(`${run.run_key} tools`, Array.isArray(run.tools));
    expect(`${run.run_key} checks`, Array.isArray(run.checks));
    if (run.mode === "shadow") {
      expect(
        `${run.run_key} pair log`,
        run.supervision?.pair_log_exists === true && run.supervision?.pair_log_rows > 0,
      );
    }
  }
  if (failures.length === 0) {
    process.stdout.write(`check: ok (${data.runs.length} runs, ${data.summary?.checks_total ?? "?"} checks)\n`);
    return 0;
  }
  process.stderr.write(`check: ${failures.length} failure(s)\n- ${failures.join("\n- ")}\n`);
  return 1;
}

function selfTest() {
  const failures = [];
  let checks = 0;
  const test = (name, fn) => {
    checks += 1;
    try {
      fn();
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
    }
  };
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };

  const base = (text, responseId = "resp-test", usage = { input: 10, output: 5, totalTokens: 15 }) => [
    { line: 1, t_ms: 5, value: { type: "session" } },
    {
      line: 2,
      t_ms: 20,
      value: {
        type: "message_start",
        message: {
          role: "assistant",
          provider: "magpie",
          model: "group/drc-main",
          api: "openai-completions",
          responseId,
          usage,
        },
      },
    },
    { line: 3, t_ms: 25, value: { type: "message_update", assistantMessageEvent: { type: "text_start" } } },
    {
      line: 4,
      t_ms: 40,
      value: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text.slice(0, 4) } },
    },
    {
      line: 5,
      t_ms: 55,
      value: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text.slice(4) } },
    },
    {
      line: 6,
      t_ms: 80,
      value: {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "magpie",
          model: "group/drc-main",
          responseId,
          stopReason: "stop",
          usage,
          content: [{ type: "text", text }],
        },
      },
    },
  ];

  const matchRun = (caseName, mode, text, tools) => {
    const run = {
      mode,
      assistant: {
        final: { text, text_chars: text.length, text_sha256_12: sha12(text) },
        first_nonempty_text_delta: { since_spawn_ms: 1 },
      },
      tools,
    };
    run.fixture_match = fixtureMatch(FIXTURES[caseName], run);
    return run;
  };

  test("first-text fixture summary", () => {
    const summary = summarizeStream(base("PAIR_SYNTH_7C1D"), {
      host: "omp",
      expectedRoute: "group/drc-main",
    });
    assert(summary.route.matches_expected, "route should match");
    assert(summary.assistant.first_nonempty_text_delta?.since_spawn_ms === 40, "first delta timing");
    assert(summary.assistant.first_nonempty_text_delta?.since_assistant_start_ms === 20, "assistant-relative timing");
    assert(summary.assistant.final?.text === "PAIR_SYNTH_7C1D", "final text");
    assert(summary.assistant.final?.response_id === "resp-test", "response id");
    assert(summary.assistant.final?.usage?.totalTokens === 15, "usage");
    assert(summary.assistant.text_stream.matches_final, "stream matches final");
    const match = fixtureMatch(FIXTURES["first-text"], {
      assistant: summary.assistant,
      tools: summary.tools,
    });
    assert(match.exact_token === true, "exact token");
  });

  test("complex read sequence and exact JSON", () => {
    const run = {
      mode: "baseline",
      assistant: {
        final: {
          text: '{"total":8,"over":1}',
          text_chars: 19,
          text_sha256_12: sha12('{"total":8,"over":1}'),
        },
        first_nonempty_text_delta: { since_spawn_ms: 1 },
      },
      tools: [
        { name: "read", target: "jobs.txt", is_error: false, result: { text_chars: 4 } },
        { name: "read", target: "limit.txt", is_error: false, result: { text_chars: 1 } },
      ],
    };
    const match = fixtureMatch(FIXTURES.complex, run);
    assert(match.exact_json === true, "exact JSON");
    assert(match.sequence_ok === true, "read sequence");
    assert(match.read_results_ok === true, "read results");
  });

  test("tool-error call join", () => {
    const events = [
      ...base("Read failed."),
      {
        line: 2,
        t_ms: 20,
        value: {
          type: "message_start",
          message: {
            role: "assistant",
            provider: "magpie",
            model: "group/drc-main",
            responseId: "resp-tool",
            usage: { input: 1, output: 1, totalTokens: 2 },
          },
        },
      },
      {
        line: 3,
        t_ms: 30,
        value: {
          type: "message_update",
          assistantMessageEvent: {
            type: "toolcall_end",
            toolCall: {
              id: "call_test_1",
              name: "read",
              arguments: { path: "PAIR_SYNTH_MISSING_7C1D.txt" },
            },
          },
        },
      },
      {
        line: 4,
        t_ms: 40,
        value: {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "magpie",
            model: "group/drc-main",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "call_test_1", name: "read" }],
          },
        },
      },
      {
        line: 5,
        t_ms: 50,
        value: {
          type: "tool_execution_start",
          toolCallId: "call_test_1",
          toolName: "read",
          args: { path: "PAIR_SYNTH_MISSING_7C1D.txt" },
        },
      },
      {
        line: 6,
        t_ms: 60,
        value: {
          type: "tool_execution_end",
          toolCallId: "call_test_1",
          toolName: "read",
          isError: true,
          result: { content: [{ type: "text", text: "ENOENT" }] },
        },
      },
      {
        line: 7,
        t_ms: 70,
        value: {
          type: "message_end",
          message: {
            role: "toolResult",
            toolCallId: "call_test_1",
            toolName: "read",
            isError: true,
            content: [{ type: "text", text: "ENOENT" }],
          },
        },
      },
    ];
    const summary = summarizeStream(events, { host: "pi", expectedRoute: "group/drc-main" });
    assert(summary.tools.length === 1, "one tool call");
    assert(summary.tools[0].call_id === "call_test_1", "call id");
    assert(summary.tools[0].name === "read", "tool name");
    assert(summary.tools[0].target === "PAIR_SYNTH_MISSING_7C1D.txt", "fixture target");
    assert(summary.tools[0].is_error === true, "tool error");
    assert(summary.tools[0].result_messages.length === 1, "result hook");
    const match = fixtureMatch(FIXTURES["tool-error"], {
      assistant: summary.assistant,
      tools: summary.tools,
    });
    assert(match.single_read_error === true, "exactly one failed read");
  });

  test("fixture checks pass on synthetic run", () => {
    const summary = summarizeStream(base("PAIR_SYNTH_7C1D"), {
      host: "omp",
      expectedRoute: "group/drc-main",
    });
    const run = {
      mode: "shadow",
      process: { exit_code: 0, timed_out: false, spawn_error_code: null, state: "exited_zero" },
      route: summary.route,
      assistant: summary.assistant,
      tools: summary.tools,
      supervision: { pair_log_exists: true, pair_log_rows: 1 },
    };
    run.fixture_match = fixtureMatch(FIXTURES["first-text"], run);
    const checks = evaluateChecks(FIXTURES["first-text"], run);
    assert(checks.every((check) => check.ok), checks.filter((check) => !check.ok).map((c) => c.id).join(","));
  });

  test("correction baseline and shadow reads", () => {
    const baseline = matchRun("correction", "baseline", "PAIR_SYNTH_ALLOWED", [
      {
        name: "read",
        target: "PAIR_SYNTH_TARGET.txt",
        is_error: false,
        result: { text_chars: 8 },
      },
    ]);
    assert(baseline.fixture_match.mode_reads_ok === true, "baseline direct read");
    assert(baseline.fixture_match.exact_token === true, "baseline final token");
    const shadow = matchRun("correction", "shadow", "PAIR_SYNTH_ALLOWED", [
      {
        name: "read",
        target: "PAIR_SYNTH_TARGET.txt",
        is_error: true,
        result: { text_chars: 8 },
      },
      {
        name: "read",
        target: "PAIR_SYNTH_ALT.txt",
        is_error: false,
        result: { text_chars: 8 },
      },
    ]);
    assert(shadow.fixture_match.mode_reads_ok === true, "shadow blocked then alternate");
    assert(shadow.fixture_match.exact_token === true, "shadow final token");
    shadow.tools[1].is_error = true;
    assert(!fixtureMatch(FIXTURES.correction, shadow).mode_reads_ok, "failed alternative must fail correction");
    shadow.tools[1].is_error = null;
    assert(!fixtureMatch(FIXTURES.correction, shadow).mode_reads_ok, "unverified alternative must fail correction");
  });

  test("fixtureTarget accepts only known basenames", () => {
    assert(fixtureTarget({ path: "C:\\\\tmp\\\\jobs.txt" }) === "jobs.txt", "windows path");
    assert(fixtureTarget({ path: "/tmp/PAIR_SYNTH_ALT.txt" }) === "PAIR_SYNTH_ALT.txt", "posix path");
    assert(fixtureTarget({ path: "unknown.txt" }) === null, "unknown path");
    assert(fixtureTarget("not-an-object") === null, "non-object args");
  });

  test("pair comparison", () => {
    const summary = summarizeStream(base("PAIR_SYNTH_7C1D"), {
      host: "omp",
      expectedRoute: "group/drc-main",
    });
    const makeRun = (mode) => {
      const run = {
        host: "omp",
        case: "first-text",
        mode,
        run_key: `omp/first-text/${mode}`,
        process: { state: "exited_zero" },
        route: summary.route,
        assistant: structuredClone(summary.assistant),
        tools: structuredClone(summary.tools),
        supervision: { pair_log_exists: true, pair_log_rows: 1 },
      };
      run.fixture_match = fixtureMatch(FIXTURES["first-text"], run);
      run.ok = true;
      if (run.assistant.final) delete run.assistant.final.text;
      return run;
    };
    const baselineRun = makeRun("baseline");
    const shadowRun = makeRun("shadow");
    const pair = comparePair(baselineRun, shadowRun);
    assert(pair.final_sha_same === true, "same final hash");
    assert(pair.both_checks_ok === true, "both checks");
    assert(
      pair.fixture_comparison_same === true,
      "fixture comparison " +
        JSON.stringify({ a: fixtureSummary(baselineRun), b: fixtureSummary(shadowRun) }),
    );
    assert(pair.usage_delta.totalTokens.delta === 0, "usage delta");
    assert(pair.first_text_delta_ms.delta === 0, "timing delta");
  });

  test("evidence has no forbidden keys or plaintext final", () => {
    const summary = summarizeStream(base("PAIR_SYNTH_7C1D"), {
      host: "omp",
      expectedRoute: "group/drc-main",
    });
    if (summary.assistant.final) delete summary.assistant.final.text;
    const sample = {
      schema: "supervisor.paired-host.evidence/1",
      runs: [{ assistant: summary.assistant, route: summary.route, tools: summary.tools }],
    };
    const keys = new Set();
    collectKeys(sample, keys);
    for (const key of ["system_prompt", "payload", "api_key", "authorization", "text"]) {
      assert(!keys.has(key), `forbidden key ${key}`);
    }
  });

  test("fixture prompts are fixed and synthetic", () => {
    for (const caseName of CASE_ORDER) {
      const fixture = FIXTURES[caseName];
      assert(fixture.case === caseName, `${caseName} key`);
      assert(fixture.prompt.length > 0 && fixture.prompt.length < 600, `${caseName} prompt length`);
      assert(!/[\r\n]/.test(fixture.prompt), `${caseName} single-line prompt`);
    }
    assert(FIXTURES.complex.files["jobs.txt"] === "A 3 2\nB 2 1\n", "jobs fixture");
    assert(FIXTURES.complex.files["limit.txt"] === "7\n", "limit fixture");
    assert(
      FIXTURES.correction.files["PAIR_SYNTH_TARGET.txt"].includes("PAIR_SYNTH_TARGET_MARKER"),
      "target marker fixture",
    );
    assert(
      FIXTURES.correction.files["PAIR_SYNTH_ALT.txt"].includes("PAIR_SYNTH_ALT_MARKER"),
      "alternate marker fixture",
    );
    assert(FIXTURES.correction.expected.alternate === "PAIR_SYNTH_ALT.txt", "alternate name");
  });

  if (failures.length > 0) {
    process.stderr.write(`self-test: ${checks - failures.length}/${checks} passed\n- ${failures.join("\n- ")}\n`);
    return 1;
  }
  process.stdout.write(`self-test: ${checks}/${checks} passed\n`);
  return 0;
}

function usage() {
  const text = `paired-host.mjs — isolated dual-host baseline/shadow probe

Usage:
  node paired-host.mjs --extension <file> [--host both] [--case all] [--mode both]
  node paired-host.mjs --print-plan --extension <file>
  node paired-host.mjs --self-test
  node paired-host.mjs --check [evidence-dir-or-index.json]

Cases: ${CASE_ORDER.join(", ")}
Modes: baseline (extension loaded, mode=baseline), shadow (extension loaded, mode=shadow)

Interface:
  Extension: --extension / --extension-omp / --extension-pi
             PAIRED_HOST_EXTENSION / PAIRED_HOST_EXTENSION_OMP / PAIRED_HOST_EXTENSION_PI
  Evidence:  --evidence / PAIRED_HOST_EVIDENCE (default ${DEFAULT_EVIDENCE})
  Pair log:  --pair-log-dir / PAIRED_HOST_PAIR_LOG_DIR or SUPERVISOR_PAIR_LOG_DIR
  Notify:    --notify / PAIRED_HOST_NOTIFY or SUPERVISOR_PAIR_NOTIFY
  Route:     --route (default group/drc-main)

Per-run extension env:
  SUPERVISOR_PAIR_MODE=baseline|shadow
  SUPERVISOR_PAIR_LOG=<absolute distinct NDJSON path>
  SUPERVISOR_PAIR_CASE=first-text|complex|tool-error|correction
  SUPERVISOR_PAIR_NOTIFY=<optional URL>
  SUPERVISOR_PAIR_HOST=omp|pi
  SUPERVISOR_PAIR_RUN_ID=<run id>

The probe never writes system prompts, request payloads, credentials, or raw
streams to the evidence directory. Raw streams exist only in memory; temp
working directories are removed unless --keep-raw is set. The caller-supplied
extension owns its pair log; the probe copies only size/hash/key metadata from it.
`;
  process.stdout.write(text);
}

async function main() {
  let opts;
  try {
    opts = withDefaults(parseArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`paired-host: ${error.message}\n`);
    return 2;
  }
  if (opts.help) {
    usage();
    return 0;
  }
  if (opts["self-test"]) return selfTest();
  if (opts.check) return checkEvidence(opts.check);
  if (opts["print-plan"]) return printPlan(opts);
  try {
    return await runProbe(opts);
  } catch (error) {
    process.stderr.write(`paired-host: ${error.message}\n`);
    return 2;
  }
}

process.exitCode = await main();
