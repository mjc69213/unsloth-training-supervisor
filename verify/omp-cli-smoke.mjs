import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SUPERVISOR = resolve(HERE, "..");
const LAUNCHER = resolve(SUPERVISOR, "adapters/omp-19.7.0-launcher.mjs");
const COORDINATOR = resolve(SUPERVISOR, "verify/fixtures/omp-cli/coordinator.mjs");
const BUN = process.env.SUPERVISOR_OMP_BUN || "C:/Users/mjc69/.bun/bin/bun.exe";
const root = mkdtempSync(join(SUPERVISOR, "tmp", "omp-cli-smoke-"));
console.log("smoke_root:", root);

const requests = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch {}
    requests.push({
      method: req.method,
      url: req.url,
      model: parsed?.model ?? null,
      stream: parsed?.stream ?? null,
      messages: Array.isArray(parsed?.messages) ? parsed.messages.length : null,
    });
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const created = Math.floor(Date.now() / 1000);
    const send = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
    send({
      id: "chatcmpl-fixture", object: "chat.completion.chunk", created, model: "fixture-model",
      choices: [{ index: 0, delta: { role: "assistant", content: "OK-FIXTURE" }, finish_reason: null }],
    });
    send({
      id: "chatcmpl-fixture", object: "chat.completion.chunk", created, model: "fixture-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

await new Promise((resolveReady) => server.listen(0, "127.0.0.1", resolveReady));
const port = server.address().port;
const agentDir = join(root, "agent");
const cwd = join(root, "project");
mkdirSync(agentDir, { recursive: true });
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, "AGENTS.md"), "# Fixture rules\n- Keep answers short and include OK-FIXTURE.\n", "utf8");
writeFileSync(join(agentDir, "models.yml"), `providers:
  fixture:
    api: openai-completions
    apiKey: fixture-key
    auth: apiKey
    baseUrl: http://127.0.0.1:${port}/v1
    models:
      - id: fixture-model
        name: fixture model
        input:
          - text
        contextWindow: 32768
        maxTokens: 4096
        cost:
          input: 0
          output: 0
          cacheRead: 0
          cacheWrite: 0
`, "utf8");
writeFileSync(join(agentDir, "config.yml"), "modelRoles: {}\n", "utf8");

const statePath = join(root, "coordinator-state.jsonl");
const streamLogPath = join(root, "omp-stream.jsonl");
const env = {
  ...process.env,
  PI_CODING_AGENT_DIR: agentDir,
  PI_DEBUG_STARTUP: "1",
  SUPERVISOR_OMP_COORDINATOR_MODULE: COORDINATOR,
  SUPERVISOR_OMP_STREAM_LOG_PATH: streamLogPath,
  SUPERVISOR_OMP_FIXTURE_STATE: statePath,
};
delete env.SUPERVISOR_OMP_STREAM_CORE_MODULE;

const child = spawn(BUN, [
  LAUNCHER,
  "-p",
  "--model", "fixture/fixture-model",
  "--cwd", cwd,
  "--no-session",
  "--no-tools",
  "--no-extensions",
  "--no-skills",
  "--no-title",
  "--no-lsp",
  "--no-pty",
  "--thinking", "off",
  "Reply with OK-FIXTURE",
], { env, cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let stdout = "";
let stderr = "";
child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
const timeout = setTimeout(() => child.kill(), 15000);
const exit = await new Promise((resolveExit) => {
  child.on("close", (code, signal) => resolveExit({ code, signal }));
});
clearTimeout(timeout);
server.close();

const state = (() => {
  try {
    return readFileSync(statePath, "utf8").trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
})();
const logs = (() => {
  try {
    return readFileSync(streamLogPath, "utf8").trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
})();
const snapshot = state.find((entry) => entry.event === "prepare_snapshot");
const checkpoints = state.filter((entry) => entry.event === "checkpoint");
const result = {
  exit_code: exit.code,
  signal: exit.signal,
  stdout_tail: stdout.slice(-300),
  stderr_tail: stderr.slice(-500),
  request_count: requests.length,
  requests,
  snapshot: snapshot ?? null,
  checkpoint_count: checkpoints.length,
  checkpoints: checkpoints.slice(0, 3),
  stream_log_events: logs.map((entry) => ({
    event: entry.event, status: entry.status ?? null, reason: entry.reason ?? null,
    rule_count: entry.rule_count ?? null, context_files_count: entry.context_files_count ?? null,
    phase: entry.phase ?? null, action: entry.action ?? null,
  })),
  paths: { root, statePath, streamLogPath },
};
console.log(JSON.stringify(result, null, 2));

assert.equal(exit.code, 0, `launcher exited ${exit.code}`);
assert.ok(requests.length >= 1, "provider fixture received no request");
assert.ok(snapshot, "prepareSnapshot was not called by OMP host");
assert.ok(snapshot.context_files.some((file) => file.path.endsWith("AGENTS.md")), "repo-rules AGENTS.md was not extracted");
assert.ok(checkpoints.length >= 1, "no coordinator checkpoint was called");
assert.ok(checkpoints.every((entry) => entry.host === "omp"), "checkpoint host was not omp");
assert.ok(checkpoints.some((entry) => entry.snapshot_bound === true), "snapshot was not bound into checkpoint");
assert.ok(logs.some((entry) => entry.event === "rule_snapshot" && entry.status === "ready"), "rule_snapshot ready log missing");
console.log("OMP_ENV_SMOKE_OK");
