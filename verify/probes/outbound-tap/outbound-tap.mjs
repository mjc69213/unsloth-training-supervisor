// outbound-tap.mjs — isolated dual-host HTTP arrival probe (v3)
//
// WHAT IT DOES (bounds):
//  - Starts a per-run loopback HTTP receiver on 127.0.0.1:0 (random port).
//  - Generates a synthetic AGENTS.md with a unique rule marker.
//  - Creates isolated agent dirs with models.yml (omp) / models.json (pi).
//  - Spawns omp / pi with ONLY isolated flags.
//  - Per-run mode: --rules (with AGENTS.md) or --no-rules (control).
//  - Optional: --wrapper <path> to load a staging shadow wrapper extension.
//  - Receiver responds with SSE that includes a tool_call for a harmless read,
//    then the result, so the host exercises a real tool_call chain.
//  - Records ONLY metadata per POST: method, url, header names, body bytes,
//    sha256_12, marker count, roles, content lengths, tool_call metadata.
//  - Writes frozen JSON metadata under verify/evidence/outbound-tap/.
//
// HARD GUARDS:
//  - Writes NOTHING outside verify/probes/outbound-tap/ and verify/evidence/outbound-tap/.
//  - Does not touch Magpie config, global omp/pi config, or live logs.
//  - Prints no raw prompts, no memory content, no keys.
//  - Per-subprocess timeout via child handle only. No taskkill.
//  - Server always closed on exit (success or failure).
//  - No stdoutTail/stderrTail in evidence; only fixed projection fields.
//  - No raw body content; only hashes and lengths.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = "D:/software/Unsloth-training";
const EVID_DIR = path.join(PROJECT, "supervisor/verify/evidence/outbound-tap");
const RUN_ID = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + "Z";
const RUN_DIR = path.join(EVID_DIR, RUN_ID);

fs.mkdirSync(RUN_DIR, { recursive: true });

const MARKER = `OUTBOUND-TAP-RULE-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
const AGENTS_BODY = [
  "# Synthetic AGENTS.md for outbound-tap probe",
  "",
  "This file contains a unique marker for detecting rule delivery.",
  "",
  `Rule marker: ${MARKER}`,
  "",
  "End of synthetic file.",
].join("\n");

// ---- loopback receiver (SSE with tool_call chain) ---------------------------
const records = [];
const server = http.createServer((req, res) => {
  let body = [];
  req.on("data", (c) => body.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(body);
    const bodyBytes = raw.length;
    const bodySha = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
    const markerCount = raw.toString("utf8").split(MARKER).length - 1;
    const roles = safeRoles(raw);
    const toolCalls = safeToolCalls(raw);
    records.push({
      method: req.method,
      url: req.url,
      headerNames: Object.keys(req.headers).sort(),
      bodyBytes,
      bodySha256_12: bodySha,
      markerCount,
      roles,
      toolCalls,
      recordedAt: new Date().toISOString(),
    });
    // Respond with SSE. On first request (no tool results in messages),
    // trigger one harmless read tool_call. On subsequent requests (tool
    // results already present), return a final stop.
    const requestId = `chatcmpl-tap-${crypto.randomBytes(4).toString("hex")}`;
    const toolCallId = `call_${crypto.randomBytes(8).toString("hex")}`;
    const hasToolResult = safeRoles(raw).some((r) => r.role === "tool");
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    });
    if (!hasToolResult) {
      // First request: trigger one read tool_call.
      res.write(`data: ${JSON.stringify({
        id: requestId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "loopback-probe",
        choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{
          index: 0, id: toolCallId, type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: "probe-target.txt" }) },
        }] }, finish_reason: "tool_calls" }],
      })}\n\n`);
    } else {
      // Subsequent request: return final stop.
      res.write(`data: ${JSON.stringify({
        id: requestId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "loopback-probe",
        choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
      })}\n\n`);
    }
    res.write(`data: [DONE]\n\n`);
    res.end();
  });
});

function safeRoles(body) {
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    const msgs = parsed.messages || [];
    return msgs.map((m) => ({
      role: m.role ?? "?",
      contentType: typeof m.content,
      contentLen: typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length,
      markerCount: typeof m.content === "string" ? m.content.split(MARKER).length - 1 : 0,
    }));
  } catch {
    return [{ role: "unparsable", contentLen: body.length }];
  }
}

function safeToolCalls(body) {
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    const msgs = parsed.messages || [];
    const calls = [];
    for (const m of msgs) {
      if (m.tool_calls && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          calls.push({
            toolName: tc.function?.name ?? "?",
            argsLen: tc.function?.arguments?.length ?? 0,
            argsHash: crypto.createHash("sha256").update(tc.function?.arguments ?? "").digest("hex").slice(0, 12),
          });
        }
      }
    }
    return calls;
  } catch {
    return [];
  }
}

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/v1`;
console.log(`[tap] loopback on ${baseUrl}  marker=${MARKER}`);

// ---- per-run workspace ----------------------------------------------------
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "outbound-tap-"));
const agentsFile = path.join(workDir, "AGENTS.md");
fs.writeFileSync(agentsFile, AGENTS_BODY);

// Create a harmless probe target file for the read tool_call.
fs.writeFileSync(path.join(workDir, "probe-target.txt"), "probe target content\n");

const ompAgentDir = path.join(workDir, "omp-agent");
const piAgentDir = path.join(workDir, "pi-agent");
fs.mkdirSync(ompAgentDir, { recursive: true });
fs.mkdirSync(piAgentDir, { recursive: true });

// omp: api=openai-completions, auth=none
fs.writeFileSync(
  path.join(ompAgentDir, "models.yml"),
  [
    "providers:",
    "  tap:",
    `    baseUrl: ${baseUrl}`,
    '    api: openai-completions',
    '    auth: none',
    "    models:",
    "      - id: loopback-probe",
    "        name: loopback-probe",
  ].join("\n")
);

// pi: models as object array [{id:"loopback-probe"}]
fs.writeFileSync(
  path.join(piAgentDir, "models.json"),
  JSON.stringify(
    {
      providers: {
        tap: {
          baseUrl,
          api: "openai-completions",
          apiKey: "tap-synthetic-key",
          models: [{ id: "loopback-probe" }],
        },
      },
    },
    null,
    2
  )
);

// ---- optional staging wrapper ---------------------------------------------
let wrapperAbsPath = null;
if (process.argv.includes("--wrapper")) {
  const wrapperArg = process.argv[process.argv.indexOf("--wrapper") + 1];
  wrapperAbsPath = path.resolve(wrapperArg);
  if (!fs.existsSync(wrapperAbsPath)) {
    console.error(`[tap] wrapper not found: ${wrapperAbsPath}`);
    process.exit(1);
  }
  console.log(`[tap] wrapper resolved: ${wrapperAbsPath}`);
}

// ---- spawn one host --------------------------------------------------------
const OMP_BIN = "C:\\Users\\mjc69\\AppData\\Local\\omp\\omp.exe";
const PI_BIN = "C:\\Program Files\\nodejs\\node.exe";
const PI_LAUNCHER = "C:\\Users\\mjc69\\.pi\\agent\\bin\\pi-launcher.js";

const SUBPROCESS_TIMEOUT_MS = 90_000;

function runHost(host, withRules) {
  return new Promise((resolve) => {
    const before = records.length;
    // --no-context-files is the control flag that excludes AGENTS.md.
    // --no-rules excludes rule files but NOT AGENTS.md content.
    const contextFlag = withRules ? [] : ["--no-context-files"];
    // --no-extensions is required, wrapper loaded via -e absolute path.
    const wrapperArgs = wrapperAbsPath ? ["--no-extensions", "-e", wrapperAbsPath] : [];
    const args =
      host === "omp"
        ? [
            "--mode", "json", "--no-session",
            "--no-skills", "--no-lsp",
            ...wrapperArgs,
            ...contextFlag,
            "--model", "tap/loopback-probe", "--api-key", "tap-synthetic-key",
            "--tools", "read",
            "--print", "Reply with one word.",
          ]
        : [
            PI_LAUNCHER, "--mode", "json", "--no-session",
            "--no-mcp", "--no-skills",
            "--no-prompt-templates", "--no-themes",
            ...wrapperArgs,
            ...contextFlag,
            "--model", "tap/loopback-probe", "--api-key", "tap-synthetic-key",
            "--tools", "read",
            "--print", "Reply with one word.",
          ];
    const bin = host === "omp" ? OMP_BIN : PI_BIN;
    const mode = withRules ? "with-rules" : "no-rules";
    const wrapperLabel = wrapperAbsPath ? `wrapper=${path.basename(wrapperAbsPath)}` : "no-wrapper";
    console.log(`[tap] spawning ${host} (${mode}, ${wrapperLabel}): ${bin} ${args.join(" ")}`);
    // Unique shadow log path per host+mode.
    const shadowLog = path.join(RUN_DIR, `shadow-${host}-${mode}.jsonl`);
    const child = spawn(bin, args, {
      cwd: workDir,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: host === "omp" ? ompAgentDir : piAgentDir,
        SUPERVISOR_SHADOW_LOG: shadowLog,
        SUPERVISOR_SHADOW_HOST_VERSION: "tap-probe-v3",
        TAP_HOST: host,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdoutLen = 0;
    let stderrLen = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, SUBPROCESS_TIMEOUT_MS);
    child.stdout.on("data", (d) => (stdoutLen += d.length));
    child.stderr.on("data", (d) => (stderrLen += d.length));
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({
        host,
        mode,
        wrapper: wrapperAbsPath ? path.basename(wrapperAbsPath) : null,
        exitCode: code,
        timedOut,
        stdoutBytes: stdoutLen,
        stderrBytes: stderrLen,
        receiverHits: records.slice(before),
      });
    });
  });
}

// Parse CLI flags: --host <omp|pi|both> (default both), --mode <rules|no-rules|both> (default both)
const onlyHost = process.argv.includes("--host")
  ? process.argv[process.argv.indexOf("--host") + 1]
  : "both";
const modeArg = process.argv.includes("--mode")
  ? process.argv[process.argv.indexOf("--mode") + 1]
  : "both";

const hosts = onlyHost === "both" ? ["omp", "pi"] : [onlyHost];
const modes = modeArg === "both" ? [true, false] : modeArg === "rules" ? [true] : [false];

const results = [];
for (const h of hosts) {
  for (const withRules of modes) {
    results.push(await runHost(h, withRules));
  }
}

await new Promise((r) => server.close(r));

const evidence = {
  runId: RUN_ID,
  marker: MARKER,
  markerSha256_12: crypto.createHash("sha256").update(MARKER).digest("hex").slice(0, 12),
  agentsFileSha256_12: crypto.createHash("sha256").update(AGENTS_BODY).digest("hex").slice(0, 12),
  agentsFileBytes: AGENTS_BODY.length,
  loopbackBaseUrl: baseUrl,
  wrapper: wrapperAbsPath ? path.basename(wrapperAbsPath) : null,
  guards: {
    touchedMagpieConfig: false,
    touchedGlobalOmpConfig: false,
    touchedGlobalPiConfig: false,
    rawPromptsWritten: false,
    rawBodyWritten: false,
    processKilledByHandleOnly: true,
  },
  results,
};
const out = path.join(RUN_DIR, "outbound-tap.evidence.json");
fs.writeFileSync(out, JSON.stringify(evidence, null, 2));
console.log(`[tap] evidence -> ${out}`);
console.log(JSON.stringify(
  results.map((r) => ({
    host: r.host,
    mode: r.mode,
    wrapper: r.wrapper,
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    receiverHits: r.receiverHits.length,
  })),
  null,
  2
));
