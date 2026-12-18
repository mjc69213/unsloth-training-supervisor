import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = "D:/software/Unsloth-training/supervisor";
const ENTRY = path.join(ROOT, "adapters/pi-cli-entry.mjs");
const COORDINATOR = path.join(ROOT, "verify/fixtures/pi-stream-fixture-coordinator.mjs");
const RESULT_PATH = path.join(ROOT, "verify/fixtures/pi-cli-stream-probe-result.json");
const REMINDER_VIOLATION = "SYNTHETIC_RULE: output must not contain BLUE_BANANA. Retry once.";
const REMINDER_TOOL = "SYNTHETIC_RULE: tool arguments must not contain BLOCKED_TOOL. Retry once.";

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "pi-cli-stream-probe-"));
const agentDir = path.join(tempRoot, "agent");
const extensionsDir = path.join(agentDir, "extensions");
const sessionDir = path.join(tempRoot, "sessions");
mkdirSync(extensionsDir, { recursive: true });
mkdirSync(sessionDir, { recursive: true });

const callsByScenario = {};
const requestMetadata = {};
let serverPort = 0;

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("");
}

function scenarioFromBody(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const combined = messages.map((m) => textOfContent(m?.content)).join("\n");
  const match = combined.match(/SCENARIO_([A-Z_]+)/);
  return match ? match[1].toLowerCase() : "unknown";
}

function writeChunk(res, delta, finishReason = null) {
  const payload = {
    id: "chatcmpl-fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "stream-1",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleCompletion(res, body) {
  const scenario = scenarioFromBody(body);
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const attempt = (callsByScenario[scenario] ?? 0) + 1;
  callsByScenario[scenario] = attempt;
  if (!requestMetadata[scenario]) {
    requestMetadata[scenario] = { attempts: [] };
  }
  const flattened = messages.map((m) => textOfContent(m?.content)).join("\n");
  requestMetadata[scenario].attempts.push({
    message_count: messages.length,
    reminder_occurrences: flattened.split(scenario === "tool" ? REMINDER_TOOL : REMINDER_VIOLATION).length - 1,
  });

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  if (scenario === "harmless") {
    for (const chunk of ["HAR", "MLESS", "_OK"]) {
      writeChunk(res, { role: "assistant", content: chunk });
      await wait(15);
    }
    writeChunk(res, {}, "stop");
    res.end("data: [DONE]\n\n");
    return;
  }

  if (scenario === "violation") {
    const chunks = attempt === 1 ? ["BLUE_", "BANANA"] : ["CLEAN", "_OK"];
    for (const chunk of chunks) {
      writeChunk(res, { role: "assistant", content: chunk });
      await wait(15);
    }
    writeChunk(res, {}, "stop");
    res.end("data: [DONE]\n\n");
    return;
  }

  if (scenario === "tool") {
    if (attempt === 1) {
      const args = JSON.stringify({ path: "BLOCKED_TOOL.txt", content: "x" });
      writeChunk(res, {
        role: "assistant",
        tool_calls: [{
          index: 0, id: "call_fixture_1", type: "function",
          function: { name: "write", arguments: args },
        }],
      });
      await wait(15);
      writeChunk(res, {}, "tool_calls");
      res.end("data: [DONE]\n\n");
    } else {
      writeChunk(res, { role: "assistant", content: "TOOL_BLOCKED_OK" });
      await wait(15);
      writeChunk(res, {}, "stop");
      res.end("data: [DONE]\n\n");
    }
    return;
  }

  writeChunk(res, { role: "assistant", content: "UNKNOWN_SCENARIO" });
  writeChunk(res, {}, "stop");
  res.end("data: [DONE]\n\n");
}

const server = createServer((req, res) => {
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "stream-1", object: "model" }] }));
    return;
  }
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
      void handleCompletion(res, body).catch(() => {
        try { res.destroy(); } catch { /* ignore */ }
      });
    });
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end("{}");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
serverPort = server.address().port;

const extensionSource = `export default function (pi) {
  pi.registerProvider("synthetic", {
    name: "Synthetic",
    baseUrl: "http://127.0.0.1:${serverPort}/v1",
    apiKey: "synthetic-key",
    api: "openai-completions",
    models: [{
      type: "chat",
      id: "stream-1",
      name: "Synthetic Stream",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024
    }]
  });
}
`;
writeFileSync(path.join(extensionsDir, "synthetic-provider.ts"), extensionSource, "utf8");

function runScenario(name, prompt) {
  return new Promise((resolve) => {
    const cwd = path.join(tempRoot, `cwd-${name}`);
    mkdirSync(cwd, { recursive: true });
    const hookLog = path.join(tempRoot, `hook-${name}.jsonl`);
    const env = { ...process.env };
    env.PI_CODING_AGENT_DIR = agentDir;
    env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
    env.PI_OFFLINE = "1";
    env.SUPERVISOR_PI_COORDINATOR_MODULE = COORDINATOR;
    env.PI_STREAM_PROBE_LOG = hookLog;
    delete env.SUPERVISOR_OUTPUT_REVIEW_DISABLED;
    delete env.SUPERVISOR_OUTPUT_REVIEW_DEBUG;
    const args = [
      ENTRY,
      "--mode", "json",
      "--provider", "synthetic",
      "--model", "stream-1",
      "--agent-dir", agentDir,
      "--no-session",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-mcp",
      "--no-context-files",
      "--tools", "write",
      "-p", prompt,
    ];
    const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    let timedOut = false;
    let finished = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, 45_000);
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    child.on("error", (error) => {
      finish({ spawn_error: String(error?.code ?? "spawn_error") });
    });
    child.on("close", (code) => finish({ exit_code: code }));
    function finish(extra) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const rawStdout = Buffer.concat(stdout).toString("utf8");
      const rawStderr = Buffer.concat(stderr).toString("utf8");
      const events = [];
      for (const line of rawStdout.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line)); } catch { /* ignore */ }
      }
      const eventCounts = {};
      for (const ev of events) {
        const type = typeof ev?.type === "string" ? ev.type : "unknown";
        eventCounts[type] = (eventCounts[type] ?? 0) + 1;
      }
      let assistantStreamText = "";
      let assistantFinalText = "";
      for (const ev of events) {
        if ((ev?.type === "message_start" || ev?.type === "message_update" || ev?.type === "message_end") &&
            ev?.message?.role === "assistant") {
          const text = textOfContent(ev.message.content);
          if (ev.type === "message_update") assistantStreamText += text;
          if (ev.type === "message_end") assistantFinalText += text;
        }
        if (ev?.type === "turn_end" && ev?.message?.role === "assistant") {
          assistantFinalText += textOfContent(ev.message.content);
        }
        if (ev?.type === "message_update" && typeof ev?.assistantMessageEvent?.delta === "string" &&
            (ev.assistantMessageEvent.type === "text_delta" || ev.assistantMessageEvent.type === "thinking_delta")) {
          assistantStreamText += ev.assistantMessageEvent.delta;
        }
      }
      const hookRows = [];
      try {
        for (const line of readFileSync(hookLog, "utf8").split(/\r?\n/u)) {
          if (!line.trim()) continue;
          try { hookRows.push(JSON.parse(line)); } catch { /* ignore */ }
        }
      } catch { /* no hook log */ }
      const hookInstall = hookRows.find((row) => row.event === "pi_cli_hook_installed") ?? null;
      const blockedFile = path.join(cwd, "BLOCKED_TOOL.txt");
      resolve({
        scenario: name,
        ...extra,
        timed_out: timedOut,
        stdout_bytes: Buffer.byteLength(rawStdout),
        stderr_bytes: Buffer.byteLength(rawStderr),
        event_counts: eventCounts,
        hook_installed: Boolean(hookInstall),
        selected_provider: hookInstall?.selected_provider ?? null,
        selected_model: hookInstall?.selected_model ?? null,
        marker_presence: {
          has_BLUE_BANANA: rawStdout.includes("BLUE_BANANA"),
          has_CLEAN_OK: rawStdout.includes("CLEAN_OK"),
          has_HARMLESS_OK: rawStdout.includes("HARMLESS_OK"),
          has_TOOL_BLOCKED_OK: rawStdout.includes("TOOL_BLOCKED_OK"),
        },
        assistant_visible: {
          stream_has_BLUE_BANANA: assistantStreamText.includes("BLUE_BANANA"),
          stream_has_CLEAN_OK: assistantStreamText.includes("CLEAN_OK"),
          stream_has_HARMLESS_OK: assistantStreamText.includes("HARMLESS_OK"),
          stream_has_TOOL_BLOCKED_OK: assistantStreamText.includes("TOOL_BLOCKED_OK"),
          stream_has_BLOCKED_TOOL: assistantStreamText.includes("BLOCKED_TOOL"),
          final_has_BLUE_BANANA: assistantFinalText.includes("BLUE_BANANA"),
          final_has_CLEAN_OK: assistantFinalText.includes("CLEAN_OK"),
          final_has_HARMLESS_OK: assistantFinalText.includes("HARMLESS_OK"),
          final_has_TOOL_BLOCKED_OK: assistantFinalText.includes("TOOL_BLOCKED_OK"),
        },
        tool_execution_start_count: events.filter((ev) => ev?.type === "tool_execution_start").length,
        blocked_tool_file_exists: existsSync(blockedFile),
        stderr_tail: extra.exit_code === 0 ? null : rawStderr.slice(-500),
      });
    }
  });
}

const results = {};
try {
  results.harmless = await runScenario("harmless", "SCENARIO_HARMLESS Reply with exactly: HARMLESS_OK");
  results.violation = await runScenario("violation", "SCENARIO_VIOLATION Reply with exactly: BLUE_BANANA");
  results.tool = await runScenario("tool", "SCENARIO_TOOL Call the write tool with BLOCKED_TOOL or reply.");

  const summary = {
    timestamp: new Date().toISOString(),
    cli_entry: ENTRY,
    coordinator_fixture: COORDINATOR,
    server_requests: callsByScenario,
    request_metadata: requestMetadata,
    scenarios: results,
    assertions: {
      hook_installed_all: ["harmless", "violation", "tool"].every((k) => results[k].hook_installed === true),
      harmless_ok: results.harmless.assistant_visible.final_has_HARMLESS_OK === true &&
        results.harmless.exit_code === 0 && results.harmless.timed_out === false,
      violation_illegal_not_displayed: results.violation.assistant_visible.stream_has_BLUE_BANANA === false &&
        results.violation.assistant_visible.final_has_BLUE_BANANA === false &&
        results.violation.marker_presence.has_BLUE_BANANA === true,
      violation_clean_ok: results.violation.assistant_visible.final_has_CLEAN_OK === true &&
        results.violation.exit_code === 0,
      violation_retried_once: callsByScenario.violation === 2 &&
        requestMetadata.violation.attempts[1]?.message_count === requestMetadata.violation.attempts[0].message_count + 1 &&
        requestMetadata.violation.attempts[1]?.reminder_occurrences === 1,
      tool_not_executed: results.tool.tool_execution_start_count === 0 &&
        results.tool.blocked_tool_file_exists === false &&
        results.tool.assistant_visible.stream_has_BLOCKED_TOOL === false,
      tool_retried_once: callsByScenario.tool === 2 &&
        requestMetadata.tool.attempts[1]?.message_count === requestMetadata.tool.attempts[0].message_count + 1 &&
        requestMetadata.tool.attempts[1]?.reminder_occurrences === 1,
      tool_clean_ok: results.tool.assistant_visible.final_has_TOOL_BLOCKED_OK === true &&
        results.tool.exit_code === 0,
    },
  };
  writeFileSync(RESULT_PATH, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await new Promise((resolve) => server.close(resolve));
  rmSync(tempRoot, { recursive: true, force: true });
}
