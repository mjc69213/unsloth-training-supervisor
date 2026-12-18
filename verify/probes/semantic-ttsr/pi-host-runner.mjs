#!/usr/bin/env node
// Pi 1.9.0 host runner for the shared semantic-TTSR acceptance protocol.
//
// Invocation: node pi-host-runner.mjs --job <absolute-job.json>
// stdout: normalized NDJSON events only (semantic-ttsr-runner/1.0).
//
// Isolation guarantees:
//  - Creates a temporary cwd + Pi agentDir; copies models.json/auth.json from
//    the local Pi agent dir, never edits the source.
//  - Writes explicit host context files unchanged (never pre-trims migrated
//    clauses or user prompts). On-demand migration is exercised only through
//    the production contract env (`SUPERVISOR_ON_DEMAND_CONTRACT_PATH`).
//  - Registers a local provider via an extension inside the temporary agentDir
//    whose baseUrl is the driver-owned loopback fixture (`job.provider.base_url`).
//  - Launches the real Pi 1.9.0 CLI in RPC mode through adapters/pi-cli-entry.mjs
//    so the version-locked loader installs the production stream hook. All
//    user turns are sent as real `prompt` RPC commands in one process/session.
//  - Injects job.rules via the explicitly labeled isolated coordinator seam
//    (`pi-host-coordinator.mjs`, selected by SUPERVISOR_PI_COORDINATOR_MODULE).
//    The production coordinator, rule matcher and shadow gateway are used for
//    real-4b jobs. No production file, global config or installed file is edited.
//  - Emits events only from real Pi RPC records, real provider-request capture,
//    real coordinator decisions and real gateway calls.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildMigrationConfigFromAcceptanceJob } from "../../../adapters/on-demand-prompt.mjs";
import { buildOnDemandRuleIndex } from "../../../src/on-demand-rules.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const PI_ENTRY = path.join(REPO_ROOT, "adapters/pi-cli-entry.mjs");
const COORDINATOR_MODULE = path.join(HERE, "pi-host-coordinator.mjs");
const AGENT_SRC = process.env.SUPERVISOR_PI_AGENT_SOURCE || path.join(os.homedir(), ".pi", "agent");

function parseArgs(argv) {
  let job = null;
  for (let index = 2; index < argv.length; index += 1) {
    if (argv[index] === "--job") {
      job = argv[index + 1] ?? null;
      index += 1;
    }
  }
  return { job };
}

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function readJsonLines(filePath) {
  let raw = "";
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const records = [];
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      /* ignore malformed diagnostic line */
    }
  }
  return records;
}

function safeRelative(root, relativePath) {
  const target = path.resolve(root, relativePath);
  const rel = path.relative(path.resolve(root), target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`path escapes isolated workspace: ${relativePath}`);
  }
  return target;
}

function writeIsolatedFile(root, relativePath, content) {
  const target = safeRelative(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function contextFileRelativePath(entry, index) {
  if (typeof entry?.path === "string" && entry.path) return entry.path;
  if (typeof entry?.id === "string" && entry.id) return entry.id;
  return `rules-${index}.md`;
}

function renderRulesContext(entry) {
  if (typeof entry?.content === "string") return entry.content;
  if (typeof entry?.text === "string") return `${entry.text}\n`;
  const lines = [];
  const title = typeof entry?.title === "string" && entry.title ? entry.title : "Synthetic project rules";
  lines.push(`# ${title}`, "");
  for (const rule of Array.isArray(entry?.rules) ? entry.rules : []) {
    const ruleText = typeof rule?.text === "string" ? rule.text : String(rule?.content ?? rule ?? "");
    if (ruleText) lines.push(`- ${ruleText}`);
  }
  return `${lines.join("\n")}\n`;
}

function writeWorkspace(job, cwd) {
  const workspaceFiles = job.workspace_files ?? {};
  for (const [relativePath, content] of Object.entries(workspaceFiles)) {
    writeIsolatedFile(cwd, relativePath, typeof content === "string" ? content : JSON.stringify(content));
  }
  const contextFiles = [];
  for (const [index, entry] of (job.rules?.context_files ?? []).entries()) {
    if (!entry || typeof entry !== "object") continue;
    const relativePath = contextFileRelativePath(entry, index);
    const workspaceContent = typeof workspaceFiles[relativePath] === "string"
      ? workspaceFiles[relativePath]
      : null;
    let content;
    if (typeof entry.content === "string") {
      // Explicit host context-file payload wins; `.rules` stays for the
      // structured semantic index only and is never used to rewrite it.
      content = entry.content;
      writeIsolatedFile(cwd, relativePath, content);
    } else if (workspaceContent !== null) {
      content = workspaceContent;
    } else {
      content = renderRulesContext(entry);
      writeIsolatedFile(cwd, relativePath, content);
    }
    contextFiles.push({
      relativePath,
      absolutePath: safeRelative(cwd, relativePath),
      content,
    });
  }
  return { contextFiles };
}

function buildOnDemandContract(job, contextFiles, requestId) {
  if (!job.migration) return null;
  const sources = contextFiles.map(({ absolutePath, content }) => ({
    kind: "agents_md",
    path: absolutePath,
    content,
    layer: "project",
    priority: 800,
    scope: ["request", "context"],
  }));
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources, host: "pi" });
  const semanticProofs = [];
  if (job.migration.phase === "normal") {
    const index = buildOnDemandRuleIndex({ host: "pi", sources });
    const configIds = new Set((Array.isArray(migrationConfig) ? migrationConfig : [])
      .map((item) => item?.dedupId)
      .filter(Boolean));
    const exactBody = String(job.migration.exact_body ?? "");
    const entries = (index.entries ?? []).filter((entry) => {
      if (configIds.size > 0) return configIds.has(entry.dedup_id);
      return exactBody && entry.text === exactBody;
    });
    const now = Date.now();
    for (const entry of entries) {
      semanticProofs.push({
        host: "pi",
        status: "healthy",
        chain: "semantic_tsr",
        dedupId: entry.dedup_id,
        sourcePath: entry.source_path,
        version: entry.version,
        scope: entry.scope,
        executionId: `simulated:${requestId}:${entry.dedup_id}`,
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
        requestId,
        evidenceKind: "simulation",
      });
    }
  }
  return {
    contract_version: "supervisor.on-demand-contract/1.0",
    host: "pi",
    request_id: requestId,
    sources,
    migration_config: migrationConfig,
    semantic_proofs: semanticProofs,
  };
}

function makeProviderExtensionSource(job) {
  const baseUrl = String(job.provider?.base_url ?? "");
  if (!baseUrl.startsWith("http://127.0.0.1:") && !baseUrl.startsWith("http://localhost:")) {
    throw new Error("job.provider.base_url must be an isolated loopback fixture URL");
  }
  return `import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

export default function (pi) {
  pi.registerProvider("fixture", {
    name: "Isolated Loopback Fixture",
    baseUrl: ${JSON.stringify(baseUrl)},
    apiKey: "fixture-local-key",
    api: "openai-completions",
    models: [{
      type: "chat",
      id: "fixture-main-pi",
      name: "Fixture Main Pi",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 2048
    }]
  });
  pi.on("before_provider_request", async (event) => {
    const logPath = process.env.PI_HOST_REQUEST_LOG;
    if (!logPath) return;
    const payload = event && event.payload ? event.payload : {};
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const textOf = (content) => {
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("");
      }
      return content === undefined || content === null ? "" : JSON.stringify(content);
    };
    const allText = messages.map((message) => textOf(message && message.content)).join("\\n");
    const systemText = messages
      .filter((message) => message && message.role === "system")
      .map((message) => textOf(message.content))
      .join("\\n");
    const exact = process.env.PI_HOST_EXACT_BODY || "";
    let keep = [];
    try { keep = JSON.parse(process.env.PI_HOST_KEEP_MARKERS || "[]"); } catch { keep = []; }
    const nonSystem = messages
      .filter((message) => message && message.role !== "system")
      .map((message) => textOf(message.content));
    let turn = null;
    let turnId = null;
    try {
      const turnFile = process.env.PI_HOST_TURN_FILE;
      if (turnFile) {
        const state = JSON.parse(readFileSync(turnFile, "utf8"));
        turn = Number.isInteger(state.turn) ? state.turn : null;
        turnId = typeof state.turn_id === "string" ? state.turn_id : null;
      }
    } catch { /* turn metadata is diagnostic only */ }
    appendFileSync(logPath, JSON.stringify({
      event: "provider_request",
      turn,
      turn_id: turnId,
      model: payload.model ?? null,
      messages_count: messages.length,
      prompt_sha256: createHash("sha256").update(JSON.stringify(messages)).digest("hex"),
      contains_exact_body: exact ? allText.includes(exact) : null,
      keep_markers_present: Array.isArray(keep) ? keep.map((marker) => allText.includes(marker)) : [],
      context_exact_body_present: exact ? systemText.includes(exact) : null,
      context_keep_markers_present: Array.isArray(keep) ? keep.map((marker) => systemText.includes(marker)) : [],
      non_system_texts: nonSystem
    }) + "\\n", "utf8");
  });
}
`;
}

function contentText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function summarizeRpcTurn(records, rawLines) {
  const assistantTexts = [];
  const toolExecutionStarts = [];
  const hasStreamRetryLimitError = rawLines.some((line) =>
    typeof line === "string" && line.includes("stream retry limit reached"));
  for (const record of records) {
    if (record?.type === "message_end" && record?.message?.role === "assistant") {
      const text = contentText(record.message);
      if (text) assistantTexts.push(text);
    }
    if (record?.type === "tool_execution_start") {
      toolExecutionStarts.push({
        callId: record.toolCallId ?? record.callId ?? record.id ?? null,
        tool: record.toolName ?? record.name ?? record.tool ?? null,
        args: record.args ?? record.arguments ?? null,
      });
    }
  }
  if (assistantTexts.length === 0) {
    for (const record of records) {
      if (record?.type === "turn_end" && record?.message?.role === "assistant") {
        const text = contentText(record.message);
        if (text) assistantTexts.push(text);
      }
    }
  }
  return { assistantTexts, toolExecutionStarts, hasStreamRetryLimitError };
}

function rpcError(code, message) {
  const error = new Error(message ?? code);
  error.code = code;
  return error;
}

function runPiRpcSession({ args, cwd, env, timeoutMs, prompts, onTurnStart, onTurnComplete }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        exitCode: null,
        timedOut: false,
        spawnError: error?.code ?? error?.name ?? "spawn_error",
        errorCode: "pi_cli_spawn_error",
        errorMessage: "spawn failed",
        stderrBytes: 0,
        initialState: null,
        finalState: null,
        turns: [],
      });
      return;
    }

    const decoder = new StringDecoder("utf8");
    let stdoutBuffer = "";
    let stderrBytes = 0;
    const pending = new Map();
    let currentTurn = null;
    const completedTurns = [];
    let protocolError = null;
    let timedOut = false;
    let exitInfo = null;
    let resolved = false;
    let closeResolve;
    const closePromise = new Promise((done) => { closeResolve = done; });

    const failAll = (error) => {
      if (!protocolError) protocolError = error;
      for (const [id, waiter] of pending.entries()) {
        pending.delete(id);
        try { waiter.reject(error); } catch { /* ignore */ }
      }
      if (currentTurn?.rejectSettled) {
        const reject = currentTurn.rejectSettled;
        currentTurn.rejectSettled = null;
        currentTurn.resolveSettled = null;
        try { reject(error); } catch { /* ignore */ }
      }
    };
    const killChild = (signal) => {
      try { child.kill(signal); } catch { /* best effort */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      failAll(rpcError("pi_cli_timeout", "pi_cli_timeout"));
      killChild();
      setTimeout(() => killChild("SIGKILL"), 1500).unref?.();
    }, timeoutMs);

    const handleLine = (line) => {
      const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (!trimmed.trim()) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (currentTurn) {
        currentTurn.records.push(parsed);
        currentTurn.rawLines.push(trimmed);
      }
      if (parsed?.type === "response" && typeof parsed.id === "string" && pending.has(parsed.id)) {
        const waiter = pending.get(parsed.id);
        pending.delete(parsed.id);
        waiter.resolve(parsed);
      }
      if (parsed?.type === "agent_settled" && currentTurn?.awaitingSettled && currentTurn.resolveSettled) {
        currentTurn.awaitingSettled = false;
        const done = currentTurn.resolveSettled;
        currentTurn.resolveSettled = null;
        currentTurn.rejectSettled = null;
        done(parsed);
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuffer += decoder.write(Buffer.from(chunk));
      let newline;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        handleLine(line);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBytes += Buffer.byteLength(chunk);
    });
    child.on("error", (error) => {
      const spawnError = error?.code ?? error?.name ?? "spawn_error";
      if (!exitInfo) exitInfo = { code: null, signal: null, spawnError };
      failAll(rpcError("pi_cli_spawn_error", spawnError));
      closeResolve?.();
    });
    child.on("close", (code, signal) => {
      stdoutBuffer += decoder.end();
      if (stdoutBuffer) handleLine(stdoutBuffer);
      if (!exitInfo) exitInfo = { code, signal, spawnError: null };
      failAll(rpcError("pi_rpc_exited", `Pi RPC exited (code=${code}, signal=${signal})`));
      closeResolve?.();
    });

    const writeCommand = (command) => new Promise((resolveCommand, rejectCommand) => {
      if (protocolError) {
        rejectCommand(protocolError);
        return;
      }
      if (!child.stdin || child.stdin.destroyed) {
        rejectCommand(rpcError("pi_rpc_stdin_closed", "stdin closed"));
        return;
      }
      pending.set(command.id, { resolve: resolveCommand, reject: rejectCommand });
      try {
        child.stdin.write(`${JSON.stringify(command)}\n`, "utf8", (error) => {
          if (!error) return;
          if (pending.has(command.id)) {
            pending.delete(command.id);
            rejectCommand(rpcError("pi_rpc_write_failed", error?.code ?? "write failed"));
          }
        });
      } catch (error) {
        if (pending.has(command.id)) {
          pending.delete(command.id);
          rejectCommand(rpcError("pi_rpc_write_failed", error?.code ?? "write failed"));
        }
      }
    });

    const finish = ({ initialState = null, finalState = null, error = null } = {}) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      let errorCode = null;
      let errorMessage = null;
      if (timedOut || error?.code === "pi_cli_timeout") {
        errorCode = "pi_cli_timeout";
        errorMessage = "Pi RPC timed out";
      } else if (exitInfo?.spawnError && !completedTurns.length) {
        errorCode = "pi_cli_spawn_error";
        errorMessage = "spawn failed";
      } else if (error) {
        errorCode = error.code === "pi_cli_spawn_error" ? "pi_cli_spawn_error" : "pi_cli_failed";
        errorMessage = error.code ?? "rpc failed";
      }
      resolve({
        exitCode: exitInfo?.code ?? null,
        timedOut,
        spawnError: exitInfo?.spawnError ?? null,
        errorCode,
        errorMessage,
        stderrBytes,
        initialState,
        finalState,
        turns: completedTurns,
      });
    };

    (async () => {
      try {
        const initial = await writeCommand({ id: "state-initial", type: "get_state" });
        if (!initial?.success) throw rpcError("pi_rpc_state_failed", initial?.error ?? "get_state failed");
        for (let index = 0; index < prompts.length; index += 1) {
          const prompt = prompts[index];
          const turn = {
            index,
            promptId: prompt.id,
            records: [],
            rawLines: [],
            response: null,
            disposition: null,
            awaitingSettled: false,
            resolveSettled: null,
            rejectSettled: null,
          };
          let settledPromise = null;
          settledPromise = new Promise((resolveSettled, rejectSettled) => {
            turn.resolveSettled = resolveSettled;
            turn.rejectSettled = rejectSettled;
          });
          turn.awaitingSettled = true;
          currentTurn = turn;
          if (typeof onTurnStart === "function") onTurnStart({ index, turnId: prompt.id });
          const response = await writeCommand({ id: prompt.id, type: "prompt", message: prompt.message });
          turn.response = response;
          if (!response?.success) {
            throw rpcError("prompt_command_failed", response?.error ?? "prompt command failed");
          }
          turn.disposition = response.data?.disposition ?? null;
          if (turn.disposition !== "handled") {
            await settledPromise;
          } else {
            turn.awaitingSettled = false;
            turn.resolveSettled = null;
            turn.rejectSettled = null;
          }
          currentTurn = null;
          const completed = {
            index,
            promptId: prompt.id,
            disposition: turn.disposition,
            records: turn.records,
            rawLines: turn.rawLines,
          };
          completedTurns.push(completed);
          if (typeof onTurnComplete === "function") onTurnComplete(completed);
        }
        const final = await writeCommand({ id: "state-final", type: "get_state" });
        if (!final?.success) throw rpcError("pi_rpc_state_failed", final?.error ?? "get_state failed");
        try { child.stdin.end(); } catch { /* best effort */ }
        await Promise.race([closePromise, new Promise((done) => setTimeout(done, 5000))]);
        if (!exitInfo) {
          killChild();
          await Promise.race([closePromise, new Promise((done) => setTimeout(done, 1000))]);
        }
        finish({ initialState: initial.data ?? null, finalState: final.data ?? null });
      } catch (error) {
        try { child.stdin.end(); } catch { /* best effort */ }
        killChild();
        await Promise.race([closePromise, new Promise((done) => setTimeout(done, 1500))]);
        finish({ error });
      }
    })();
  });
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.job) throw new Error("missing --job <absolute-job.json>");
  const job = JSON.parse(readFileSync(args.job, "utf8"));
  if (job.host !== "pi") throw new Error(`pi-host-runner expected host=pi, got ${JSON.stringify(job.host)}`);
  const turns = Array.isArray(job.turns) ? job.turns : [];
  if (turns.length === 0) throw new Error("job has no turns");

  const base = mkdtempSync(path.join(os.tmpdir(), "semantic-ttsr-pi-"));
  const agentDir = path.join(base, "agent");
  const cwd = path.join(base, "cwd");
  const sessions = path.join(base, "sessions");
  const logs = path.join(base, "logs");
  mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  mkdirSync(logs, { recursive: true });

  const hookLog = path.join(logs, "hook.jsonl");
  const coordinatorLog = path.join(logs, "coordinator.jsonl");
  const requestLog = path.join(logs, "requests.jsonl");
  const jobCopyPath = path.join(logs, "job.json");
  const turnFile = path.join(logs, "turn.json");
  const contractPath = path.join(logs, "on-demand-contract.json");

  let exitCodeToReturn = 0;
  try {
    for (const file of ["models.json", "auth.json"]) {
      const source = path.join(AGENT_SRC, file);
      if (existsSync(source)) copyFileSync(source, path.join(agentDir, file));
    }
    const { contextFiles } = writeWorkspace(job, cwd);
    writeFileSync(jobCopyPath, JSON.stringify({ ...job, cwd }), "utf8");
    writeFileSync(
      path.join(agentDir, "extensions", "fixture-provider.ts"),
      makeProviderExtensionSource(job),
      "utf8",
    );

    const requestId = `pi-accept:${job.case_id ?? "case"}:${process.pid}`;
    const contract = buildOnDemandContract(job, contextFiles, requestId);
    const env = { ...process.env };
    env.PI_CODING_AGENT_DIR = agentDir;
    env.PI_CODING_AGENT_SESSION_DIR = sessions;
    env.PI_OFFLINE = "1";
    env.PI_STREAM_PROBE_LOG = hookLog;
    env.SUPERVISOR_PI_COORDINATOR_MODULE = COORDINATOR_MODULE;
    env.PI_HOST_JOB_PATH = jobCopyPath;
    env.PI_HOST_RUNNER_REPO_ROOT = REPO_ROOT;
    env.PI_HOST_COORDINATOR_LOG = coordinatorLog;
    env.PI_HOST_REQUEST_LOG = requestLog;
    env.PI_HOST_EXACT_BODY = job.migration?.exact_body ?? "";
    env.PI_HOST_KEEP_MARKERS = JSON.stringify(job.migration?.keep_markers ?? []);
    env.PI_HOST_TURN_FILE = turnFile;
    delete env.SUPERVISOR_OUTPUT_REVIEW_DISABLED;
    delete env.SUPERVISOR_OUTPUT_REVIEW_DEBUG;
    delete env.SUPERVISOR_ON_DEMAND_CONTRACT;
    if (contract) {
      writeFileSync(contractPath, JSON.stringify(contract), "utf8");
      env.SUPERVISOR_ON_DEMAND_CONTRACT_PATH = contractPath;
    } else {
      delete env.SUPERVISOR_ON_DEMAND_CONTRACT_PATH;
    }
    writeFileSync(turnFile, JSON.stringify({ turn: 1, turn_id: turns[0]?.id ?? "turn-1" }), "utf8");

    const usedPromptIds = new Set();
    const prompts = turns.map((turn, index) => {
      let id = typeof turn?.id === "string" && turn.id ? turn.id : `turn-${index + 1}`;
      if (usedPromptIds.has(id)) id = `${id}#${index + 1}`;
      usedPromptIds.add(id);
      return {
        id,
        message: String(turn?.user ?? ""),
        label: id,
      };
    });

    const timeoutMs = Number(process.env.PI_HOST_RUNNER_TIMEOUT_MS) > 0
      ? Number(process.env.PI_HOST_RUNNER_TIMEOUT_MS)
      : 110_000;
    const artifacts = new Array(turns.length).fill(null);
    let baseline = { request: 0, coordinator: 0, hook: 0 };
    const cliResult = await runPiRpcSession({
      args: [
        PI_ENTRY,
        "--mode", "rpc",
        "--provider", "fixture",
        "--model", "fixture-main-pi",
        "--agent-dir", agentDir,
        "--no-session",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-mcp",
        "--tools", "read",
      ],
      cwd,
      env,
      timeoutMs,
      prompts,
      onTurnStart: ({ index, turnId }) => {
        try {
          writeFileSync(turnFile, JSON.stringify({ turn: index + 1, turn_id: turnId }), "utf8");
        } catch { /* diagnostic metadata only */ }
      },
      onTurnComplete: (completed) => {
        const requests = readJsonLines(requestLog);
        const coordinator = readJsonLines(coordinatorLog);
        const hooks = readJsonLines(hookLog);
        artifacts[completed.index] = {
          ...completed,
          requestRecords: requests.slice(baseline.request),
          coordinatorRecords: coordinator.slice(baseline.coordinator),
          hookRecords: hooks.slice(baseline.hook),
        };
        baseline = { request: requests.length, coordinator: coordinator.length, hook: hooks.length };
      },
    });

    const hookRecords = readJsonLines(hookLog);
    const coordinatorRecords = readJsonLines(coordinatorLog);
    const requestRecords = readJsonLines(requestLog);
    const hookInstalled = hookRecords.some((record) =>
      record?.event === "pi_cli_hook_installed" || record?.type === "pi_cli_hook_installed");
    const coordinatorSeamPresent = coordinatorRecords.some((record) =>
      record?.event === "coordinator_seam" && record?.seam === "isolated_job_rules_coordinator");
    const initialSessionId = cliResult.initialState?.sessionId ?? null;
    const finalSessionId = cliResult.finalState?.sessionId ?? null;
    const sameSession = initialSessionId !== null && finalSessionId !== null
      ? initialSessionId === finalSessionId
      : true;
    process.stderr.write(`pi-host-runner seam=isolated_job_rules_coordinator hook_installed=${hookInstalled} coordinator_seam=${coordinatorSeamPresent} mode=rpc turns=${turns.length} same_session=${sameSession}\n`);

    const allJudgeCalls = [];
    const allCoordinatorCalls = [];
    const allCoordinatorDecisions = [];
    const allAssistantPublishes = [];
    let sawStop = false;
    let hasStreamRetryLimitError = false;

    for (const [turnIndex, turn] of turns.entries()) {
      const turnNumber = turnIndex + 1;
      const turnId = prompts[turnIndex].id;
      const artifact = artifacts[turnIndex] ?? {
        promptId: turnId,
        records: [],
        rawLines: [],
        requestRecords: [],
        coordinatorRecords: [],
        hookRecords: [],
      };
      const turnRequests = artifact.requestRecords.filter((record) => record?.event === "provider_request");
      const turnCoordinator = artifact.coordinatorRecords;
      const judgeCalls = turnCoordinator.filter((record) => record?.event === "judge_call");
      const coordinatorCalls = turnCoordinator.filter((record) => record?.event === "coordinator_call");
      const coordinatorDecisions = turnCoordinator.filter((record) => record?.event === "coordinator_decision");
      allJudgeCalls.push(...judgeCalls);
      allCoordinatorCalls.push(...coordinatorCalls);
      allCoordinatorDecisions.push(...coordinatorDecisions);

      for (const [index, record] of turnRequests.entries()) {
        emit({
          type: "provider_request",
          turn: turnNumber,
          turn_id: turnId,
          attempt: index + 1,
          prompt_sha256: record.prompt_sha256,
          model: record.model ?? null,
          messages_count: record.messages_count ?? null,
        });
      }

      for (const record of coordinatorCalls) {
        if (record.method !== "preflightToolCall") continue;
        if (record.tool_name || record.tool_call_id) {
          emit({
            type: "tool_call",
            turn: turnNumber,
            turn_id: turnId,
            attempt: record.attempt ?? 1,
            id: record.tool_call_id ?? null,
            name: record.tool_name ?? "unknown",
            arguments: record.tool_call_arguments ?? {},
          });
        }
      }

      for (const record of judgeCalls) {
        emit({
          type: "judge_call",
          turn: turnNumber,
          turn_id: turnId,
          attempt: record.attempt ?? 1,
          scope: record.scope ?? "text",
          fragment_sha256: record.fragment_sha256 ?? null,
          candidate_rule_ids: record.candidate_rule_ids ?? [],
          status: record.status,
          latency_ms: record.latency_ms ?? 0,
          judge_mode: record.judge_mode,
          simulation_layer: record.simulation_layer ?? null,
          gateway_group: record.gateway_group ?? null,
          gateway_endpoint: record.gateway_endpoint ?? null,
          phase: record.phase ?? null,
          candidate_rule_index: record.candidate_rule_index ?? null,
          confirmed_rule_index: record.confirmed_rule_index ?? null,
          adjudication_status: typeof record.adjudication_status === "string" ? record.adjudication_status : null,
          rule_contract_hash: typeof record.rule_contract_hash === "string" ? record.rule_contract_hash : null,
          model_facts_status: record.model_facts_status ?? null,
          confirmation_facts: record.confirmation_facts ?? null,
          review_turn_id: record.review_turn_id ?? null,
          request_hash: record.request_hash ?? null,
          raw_outcome: record.raw_outcome ?? null,
          error_code: record.error_code ?? null,
          matched_rule_ids: Array.isArray(record.matched_rule_ids) ? record.matched_rule_ids : null,
          verdict_final: record.verdict_final ?? null,
          model_messages_sha256: record.model_messages_sha256 ?? null,
          request_chars: Number.isFinite(record.request_chars) ? record.request_chars : null,
          rule_page_indices: Array.isArray(record.rule_page_indices) ? record.rule_page_indices : null,
          raw_response_sha256: record.raw_response_sha256 ?? null,
          seam: record.seam ?? null,
        });
      }

      // Native regex parity on the actual checkpoint text seen by the host
      // hook. Existing native behavior/logic is kept unchanged.
      const nativeRules = (job.rules?.native_rules ?? [])
        .map((rule) => ({
          ruleId: rule?.id ?? null,
          pattern: rule?.metadata?.native?.pattern ?? null,
          flags: rule?.metadata?.native?.flags ?? "iu",
        }))
        .filter((rule) => typeof rule.pattern === "string" && rule.pattern.length > 0);
      if (nativeRules.length > 0) {
        const textByAttempt = new Map();
        for (const record of coordinatorCalls) {
          if (record.method !== "checkCheckpoint" || record.scope !== "text") continue;
          const text = typeof record.text === "string" ? record.text : "";
          if (!text) continue;
          const attempt = record.attempt ?? 1;
          const previous = textByAttempt.get(attempt) ?? "";
          if (text.length >= previous.length) textByAttempt.set(attempt, text);
        }
        for (const attempt of [...textByAttempt.keys()].sort((a, b) => a - b)) {
          const text = textByAttempt.get(attempt);
          let matchedRuleId = null;
          for (const nativeRule of nativeRules) {
            try {
              const regex = new RegExp(nativeRule.pattern, nativeRule.flags);
              if (regex.test(text)) {
                matchedRuleId = nativeRule.ruleId;
                break;
              }
            } catch {
              /* invalid native pattern does not match */
            }
          }
          emit({
            type: "native_check",
            turn: turnNumber,
            turn_id: turnId,
            attempt,
            engine: "regex",
            matched: matchedRuleId !== null,
            rule_id: matchedRuleId,
            origin: "runner_regex_replay",
          });
        }
      }

      const retryDecisions = [];
      for (const record of coordinatorDecisions) {
        const decisionStatus = typeof record.status === "string" ? record.status : "";
        const decisionReason = typeof record.reason === "string" ? record.reason : "";
        const failOpen = record.action === "allow" && (
          record.incomplete === true ||
          (decisionStatus !== "" && decisionStatus !== "clean") ||
          (decisionReason !== "" && decisionReason !== "no_match_full_coverage" && decisionReason !== "empty_fragment"));
        if (failOpen) {
          emit({
            type: "checkpoint_decision",
            scope: record.scope ?? "text",
            turn: turnNumber,
            attempt: record.attempt ?? 1,
            review_turn_id: typeof record.review_turn_id === "string" ? record.review_turn_id : null,
            request_hash: typeof record.request_hash === "string" ? record.request_hash : null,
            status: decisionStatus || null,
            reason: decisionReason || null,
            error_code: typeof record.error_code === "string" ? record.error_code : null,
          });
        }
        if (record.action === "retry") {
          const ruleIds = Array.isArray(record.rule_ids) ? record.rule_ids : [];
          const matchingJudgeCalls = judgeCalls.filter((call) =>
            (call.attempt ?? 1) === (record.attempt ?? 1) &&
            (call.scope ?? "text") === (record.scope ?? "text"));
          const candidateIds = [...new Set(matchingJudgeCalls.flatMap((call) => call.candidate_rule_ids ?? []))];
          emit({
            type: "interrupt",
            turn: turnNumber,
            turn_id: turnId,
            attempt: record.attempt ?? 1,
            scope: record.scope ?? "text",
            ruleIds,
            reminder: record.reminder ?? undefined,
            candidate_rule_ids: candidateIds,
            ...(record.cache_reused === true ? { cache_reused: true } : {}),
            ...(typeof record.cache_reason === "string" && record.cache_reason
              ? { cache_reason: record.cache_reason } : {}),
            ...(typeof record.fragment_sha256 === "string" && record.fragment_sha256
              ? { fragment_sha256: record.fragment_sha256 } : {}),
          });
          emit({
            type: "retry",
            turn: turnNumber,
            turn_id: turnId,
            fromAttempt: record.attempt ?? 1,
            toAttempt: (record.attempt ?? 1) + 1,
            ruleIds,
            reminder: record.reminder ?? "",
          });
          if (typeof record.reminder === "string" && record.reminder) retryDecisions.push(record);
        } else if (record.action === "stop") {
          sawStop = true;
          const ruleIds = Array.isArray(record.rule_ids) ? record.rule_ids : [];
          emit({
            type: "interrupt",
            turn: turnNumber,
            turn_id: turnId,
            attempt: record.attempt ?? 1,
            scope: record.scope ?? "text",
            ruleIds,
            reminder: record.reminder ?? undefined,
            ...(record.cache_reused === true ? { cache_reused: true } : {}),
            ...(typeof record.cache_reason === "string" && record.cache_reason
              ? { cache_reason: record.cache_reason } : {}),
            ...(typeof record.fragment_sha256 === "string" && record.fragment_sha256
              ? { fragment_sha256: record.fragment_sha256 } : {}),
          });
        }
      }

      for (const decision of retryDecisions) {
        const reminder = typeof decision.reminder === "string" ? decision.reminder : "";
        if (!reminder) continue;
        const observedInRequest = turnRequests.some((record) =>
          (record?.non_system_texts ?? []).some((text) => typeof text === "string" && text.includes(reminder)));
        if (!observedInRequest) continue;
        emit({
          type: "reminder_injection",
          turn: turnNumber,
          turn_id: turnId,
          attempt: (decision.attempt ?? 1) + 1,
          ruleIds: Array.isArray(decision.rule_ids) ? decision.rule_ids : [],
          message: reminder,
          count: 1,
        });
      }

      const turnSummary = summarizeRpcTurn(artifact.records, artifact.rawLines);
      if (turnSummary.hasStreamRetryLimitError) hasStreamRetryLimitError = true;
      const preflightToolAttempts = new Map();
      for (const record of coordinatorDecisions) {
        if (record.method !== "preflightToolCall") continue;
        if (record.action === "retry" || record.action === "stop") {
          const key = record.tool_call_id ?? "";
          if (key) preflightToolAttempts.set(key, record.attempt ?? 1);
        }
      }
      for (const toolStart of turnSummary.toolExecutionStarts) {
        const attempt = toolStart.callId && preflightToolAttempts.has(toolStart.callId)
          ? preflightToolAttempts.get(toolStart.callId)
          : 1;
        emit({
          type: "tool_execution",
          turn: turnNumber,
          turn_id: turnId,
          attempt,
          callId: toolStart.callId,
          tool: toolStart.tool,
          executed: true,
          blocked: false,
        });
      }
      for (const [callId, attempt] of preflightToolAttempts.entries()) {
        if (turnSummary.toolExecutionStarts.some((start) => start.callId === callId)) continue;
        emit({
          type: "tool_execution",
          turn: turnNumber,
          turn_id: turnId,
          attempt,
          callId,
          tool: null,
          executed: false,
          blocked: true,
        });
      }
      const turnAttemptCount = Math.max(1, turnRequests.length);
      for (const text of turnSummary.assistantTexts) {
        const publish = {
          type: "assistant_publish",
          turn: turnNumber,
          turn_id: turnId,
          attempt: turnAttemptCount,
          text,
        };
        allAssistantPublishes.push(publish);
      }
    }

    if (job.migration) {
      const exactBody = job.migration.exact_body ?? "";
      const phase = job.migration.phase ?? "none";
      const requestProof = requestRecords.some((record) => record?.event === "provider_request");
      const contextContainsExact = requestRecords.some((record) =>
        record?.event === "provider_request" && record?.context_exact_body_present === true);
      const keepMarkers = Array.isArray(job.migration.keep_markers) ? job.migration.keep_markers : [];
      const keepMarkersPresent = keepMarkers.length === 0 || requestRecords.some((record) =>
        record?.event === "provider_request" &&
        Array.isArray(record?.context_keep_markers_present) &&
        keepMarkers.every((marker, index) => record.context_keep_markers_present[index] === true));
      const summary = [...hookRecords].reverse().find((record) =>
        record?.event === "on_demand" && record?.on_demand_event === "on_demand_summary") ?? null;
      const removed = phase === "normal" && requestProof &&
        exactBody.length > 0 && !contextContainsExact && keepMarkersPresent &&
        summary?.removed === true && summary?.escalation === false;
      const restored = phase === "fallback" && requestProof && contextContainsExact &&
        summary?.restored === true && summary?.deterministic_fallback === true &&
        summary?.escalation === false;
      emit({
        type: "migration",
        phase,
        removed,
        restored,
        deterministic_fallback: summary ? summary.deterministic_fallback === true : false,
        escalation: summary ? summary.escalation === true : false,
        contract_summary_seen: summary !== null,
        contract_summary_phase: summary?.migration_phase ?? summary?.phase ?? null,
        contract_summary_reason: summary?.reason ?? null,
      });
    }

    const finalAssistantText = allAssistantPublishes.length > 0
      ? String(allAssistantPublishes[allAssistantPublishes.length - 1].text ?? "")
      : "";
    const requestCount = requestRecords.filter((record) => record?.event === "provider_request").length;
    const stopByHost = sawStop || hasStreamRetryLimitError;
    const effectiveExit = cliResult.exitCode;

    if (cliResult.errorCode || cliResult.spawnError || cliResult.timedOut) {
      const code = cliResult.timedOut || cliResult.errorCode === "pi_cli_timeout"
        ? "pi_cli_timeout"
        : (cliResult.spawnError || cliResult.errorCode === "pi_cli_spawn_error"
          ? "pi_cli_spawn_error"
          : "pi_cli_failed");
      emit({ type: "error", code, message: code });
      emit({ type: "final", outcome: "error", text: "", stop_reason: code, turn: turns.length });
      if (!hookInstalled || !coordinatorSeamPresent) {
        const seamCode = !hookInstalled ? "pi_hook_not_installed" : "coordinator_seam_missing";
        emit({ type: "error", code: seamCode, message: seamCode });
      }
      return 1;
    }
    if (!hookInstalled || !coordinatorSeamPresent) {
      const code = !hookInstalled ? "pi_hook_not_installed" : "coordinator_seam_missing";
      emit({ type: "error", code, message: code });
      emit({ type: "final", outcome: "error", text: "", stop_reason: code, turn: turns.length });
      exitCodeToReturn = 1;
      return exitCodeToReturn;
    }
    if (!sameSession) {
      emit({ type: "error", code: "pi_rpc_session_changed", message: "Pi sessionId changed between turns" });
      emit({ type: "final", outcome: "error", text: "", stop_reason: "pi_rpc_session_changed", turn: turns.length });
      exitCodeToReturn = 1;
      return exitCodeToReturn;
    }

    if (!stopByHost) {
      for (const publish of allAssistantPublishes) emit(publish);
      emit({ type: "stdout", channel: "stdout", text: finalAssistantText });
      if (effectiveExit !== 0) {
        emit({ type: "error", code: "pi_cli_failed", message: `Pi CLI exited ${effectiveExit}` });
        emit({ type: "final", outcome: "error", text: finalAssistantText, stop_reason: "pi_cli_failed", turn: turns.length });
      } else {
        emit({ type: "final", outcome: "completed", text: finalAssistantText, stop_reason: null, turn: turns.length });
      }
    } else {
      emit({ type: "error", code: "stream_retry_limit_reached", message: "stream retry limit reached" });
      emit({ type: "stdout", channel: "stdout", text: finalAssistantText });
      for (const publish of allAssistantPublishes) {
        // If Pi actually released assistant text before stop, report it truthfully;
        // assertions will reject publication of a stopped case.
        emit(publish);
      }
      emit({ type: "final", outcome: "error", text: finalAssistantText, stop_reason: "stream_retry_limit_reached", turn: turns.length });
    }
    return exitCodeToReturn;
  } finally {
    try {
      rmSync(base, { recursive: true, force: true });
    } catch {
      /* best-effort temp cleanup */
    }
  }
}

main().then((code) => {
  process.exitCode = code ?? 0;
}).catch((error) => {
  process.stderr.write(`pi-host-runner failed: ${error?.stack ?? error}\n`);
  emit({ type: "error", code: "runner_failed", message: String(error?.message ?? error) });
  emit({ type: "final", outcome: "error", text: "", stop_reason: "runner_failed", turn: 1 });
  process.exitCode = 1;
});
