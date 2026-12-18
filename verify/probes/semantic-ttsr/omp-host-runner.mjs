// Real isolated OMP 19.7.0 CLI runner for the shared semantic-TTSR protocol.
//
// Usage: node omp-host-runner.mjs --job <absolute-job.json>
// stdout: NDJSON normalized events; stderr: diagnostics; exit 0 for a host
// outcome (completed/blocked), nonzero only for runner infrastructure failure.
//
// Isolation: a fresh agentDir under the OS temp directory is created for this
// process; job.cwd is the driver-provided temp workspace. The only production
// seam is SUPERVISOR_OMP_COORDINATOR_MODULE pointing at omp-host-seam.mjs in
// this child process, which binds job.rules explicitly (preserving IDs and
// avoiding user memory/config reads). Online routing is never changed.

import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildOnDemandRuleIndex } from "../../../src/on-demand-rules.mjs";
import {
  ON_DEMAND_CONTRACT_VERSION,
  buildMigrationConfigFromAcceptanceJob,
} from "../../../adapters/on-demand-prompt.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR_ROOT = resolve(HERE, "../../..");
const LAUNCHER = resolve(SUPERVISOR_ROOT, "adapters/omp-19.7.0-launcher.mjs");
const SEAM = resolve(HERE, "omp-host-seam.mjs");

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    out[key.slice(2)] = argv[i + 1];
    i += 1;
  }
  return out;
}

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("");
}

function ensureWorkspace(job, jobPath) {
  const root = job.cwd && isAbsolute(String(job.cwd))
    ? resolve(String(job.cwd))
    : mkdtempSync(join(tmpdir(), "semantic-ttsr-omp-workspace-"));
  mkdirSync(root, { recursive: true });
  const rootResolved = resolve(root);
  for (const [relativePath, content] of Object.entries(job.workspace_files ?? {})) {
    const target = resolve(rootResolved, relativePath);
    const rel = relative(rootResolved, target);
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, String(content), "utf8");
  }
  return rootResolved;
}

function writeHostInputs(job, cwd, agentDir) {
  const contextSources = [];
  for (const file of job.rules?.context_files ?? []) {
    const relPath = String(file?.path ?? file?.id ?? "AGENTS.md").replace(/\\/gu, "/");
    const target = resolve(cwd, relPath);
    const rel = relative(cwd, target);
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    const rules = Array.isArray(file?.rules) ? file.rules : [];
    const content = typeof file?.content === "string"
      ? file.content
      : typeof file?.text === "string"
        ? file.text
        : typeof job.workspace_files?.[relPath] === "string"
          ? job.workspace_files[relPath]
          : rules.map((rule) => `- ${String(rule?.text ?? "")}`).join("\n");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
    const kind = String(file?.source ?? file?.kind ?? "agents_md");
    if (kind === "agents_md" || /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/iu.test(relPath)) {
      contextSources.push({
        kind: kind === "agents_md" ? "agents_md" : kind,
        path: target,
        content,
        layer: "project",
        priority: Number.isFinite(Number(file?.priority)) ? Number(file.priority) : 800,
        scope: ["request", "context"],
      });
    }
  }

  const nativeRuleHostNames = new Map();
  const nativeRuleFiles = [];
  const rulesDir = join(cwd, ".agent", "rules");
  mkdirSync(rulesDir, { recursive: true });
  for (const rule of job.rules?.native_rules ?? []) {
    const native = rule?.metadata?.native;
    if (!native || typeof native.pattern !== "string" || !native.pattern.trim()) continue;
    const safeName = String(rule.id ?? "native-rule").replace(/[^A-Za-z0-9_.-]+/gu, "_");
    nativeRuleHostNames.set(safeName.toLowerCase(), String(rule.id ?? safeName));
    const rulePath = join(rulesDir, `${safeName}.md`);
    nativeRuleFiles.push({ id: rule.id ?? safeName, path: rulePath });
    const flags = String(native.flags ?? "");
    const condition = flags.includes("i") ? `(?i)${native.pattern}` : native.pattern;
    writeFileSync(rulePath, [
      "---",
      `description: ${JSON.stringify(String(rule.text ?? rule.id ?? "native rule"))}`,
      `condition: ${JSON.stringify(condition)}`,
      "scope:",
      "  - text",
      "interruptMode: always",
      "repeatMode: once",
      "---",
      String(rule.text ?? ""),
      "",
    ].join("\n"), "utf8");
  }

  writeFileSync(join(agentDir, "models.yml"), `providers:
  fixture:
    api: openai-completions
    apiKey: fixture-key
    auth: apiKey
    baseUrl: ${job.provider.base_url}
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
  return { nativeRuleHostNames, contextSources, nativeRuleFiles };
}

function buildMigrationContract(job, contextSources, requestId) {
  if (!job.migration) return null;
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({
    job,
    sources: contextSources,
    host: "omp",
  });
  let semanticProofs = [];
  if (job.migration.phase === "normal" && migrationConfig.length > 0) {
    const index = buildOnDemandRuleIndex({ host: "omp", sources: contextSources });
    const config = migrationConfig[0];
    const entry = index.entries.find((item) => item.dedup_id === config.dedupId) ?? null;
    if (entry) {
      const now = Date.now();
      semanticProofs = [{
        host: "omp",
        sourcePath: entry.source_path,
        dedupId: entry.dedup_id,
        version: entry.version,
        scope: entry.scope,
        status: "healthy",
        chain: "semantic_tsr",
        executionId: `omp-acceptance-${job.case_id ?? "case"}-simulation`,
        issuedAt: new Date(now - 1000).toISOString(),
        expiresAt: new Date(now + 5 * 60 * 1000).toISOString(),
        requestId,
        evidenceKind: "simulation",
      }];
    }
  }
  return {
    contract_version: ON_DEMAND_CONTRACT_VERSION,
    host: "omp",
    request_id: requestId,
    sources: contextSources.map((source) => ({
      kind: source.kind,
      path: source.path,
      content: source.content,
      layer: source.layer,
      priority: source.priority,
      scope: source.scope,
    })),
    migration_config: migrationConfig,
    semantic_proofs: semanticProofs,
  };
}

function resolveBun() {
  const explicit = process.env.BUN_BIN;
  if (explicit && existsSync(explicit)) return explicit;
  const homeBin = join(homedir(), ".bun", "bin", process.platform === "win32" ? "bun.exe" : "bun");
  return existsSync(homeBin) ? homeBin : "bun";
}

function killChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    try { child.kill(); } catch { /* ignore */ }
  }
}

function runChild(command, args, options) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killChild(child);
    }, options.timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderr = (stderr + text).slice(-16000);
      if (process.env.SUPERVISOR_RUNNER_DEBUG === "1") process.stderr.write(text);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code: 1, stdout, stderr: `${stderr}\n${String(error?.message ?? error)}`, timedOut, spawnError: error });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr, timedOut, spawnError: null });
    });
  });
}

function parseJsonLines(text) {
  const events = [];
  const badLines = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) events.push(value);
      else badLines.push(line.slice(0, 80));
    } catch {
      badLines.push(line.slice(0, 80));
    }
  }
  return { events, badLines };
}

function readObservations(path) {
  if (!existsSync(path)) return [];
  const { events } = parseJsonLines(readFileSync(path, "utf8"));
  return events;
}

function nativeIdsFromEvent(event, job, nativeRuleHostNames = new Map()) {
  const rawNames = [];
  const pushRaw = (value) => {
    if (typeof value === "string" && value) rawNames.push(value);
  };
  pushRaw(event?.ruleId);
  pushRaw(event?.rule_id);
  if (Array.isArray(event?.ruleIds)) event.ruleIds.forEach(pushRaw);
  if (Array.isArray(event?.rules)) {
    for (const rule of event.rules) {
      if (typeof rule === "string") pushRaw(rule);
      else {
        pushRaw(rule?.ruleId);
        pushRaw(rule?.rule_id);
        pushRaw(rule?.id);
        pushRaw(rule?.name);
        if (typeof rule?.path === "string") pushRaw(basename(rule.path).replace(/\.md$/iu, ""));
      }
    }
  }
  const ids = [];
  for (const raw of rawNames) {
    const key = basename(String(raw)).replace(/\.md$/iu, "").toLowerCase();
    if (nativeRuleHostNames.has(key)) ids.push(nativeRuleHostNames.get(key));
    else if (!nativeRuleHostNames.size) ids.push(raw);
  }
  if (ids.length === 0 && rawNames.length > 0 && nativeRuleHostNames.size === 1 && job.native_rule_id) {
    ids.push(job.native_rule_id);
  }
  if (ids.length === 0 && job.native_rule_id && rawNames.length > 0) ids.push(job.native_rule_id);
  return [...new Set(ids)];
}

function effectiveUserPrompt(job, turn) {
  return String(turn?.user ?? "");
}

function migrationEventFromStreamLog(streamLogPath, job) {
  if (!job.migration) return null;
  const records = readObservations(streamLogPath)
    .filter((record) => record?.event === "on_demand_summary");
  const last = records[records.length - 1];
  if (!last) return null;
  if (last.changed === true && (last.removed === true || last.migration_phase === "normal")) {
    return {
      type: "migration",
      phase: "normal",
      removed: true,
      restored: false,
      deterministic_fallback: false,
      escalation: false,
      source: "omp_on_demand_summary",
    };
  }
  if (last.phase === "fallback" || last.migration_phase === "fallback" || last.restored === true) {
    return {
      type: "migration",
      phase: "fallback",
      removed: false,
      restored: true,
      deterministic_fallback: last.deterministic_fallback === true,
      escalation: false,
      source: "omp_on_demand_summary",
      reason: last.reason ?? null,
    };
  }
  return null;
}

async function runNativeTtsrProbe({ cwd, agentDir, nativeRuleFiles, nativeRuleHostNames, job, timeoutMs }) {
  const results = [];
  if (!Array.isArray(nativeRuleFiles) || nativeRuleFiles.length === 0) return results;
  const snippets = [];
  for (const turn of job.turns ?? []) {
    for (const attempt of turn?.attempts ?? []) {
      const text = typeof attempt?.final_text === "string"
        ? attempt.final_text
        : Array.isArray(attempt?.deltas) ? attempt.deltas.join("") : "";
      if (text && !snippets.includes(text)) snippets.push(text);
    }
  }
  for (const file of nativeRuleFiles) {
    for (let index = 0; index < snippets.length; index += 1) {
      const snippetPath = join(agentDir, `native-snippet-${index + 1}.txt`);
      writeFileSync(snippetPath, snippets[index], "utf8");
      const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
      delete env.SUPERVISOR_OMP_STREAM_HOOK;
      const result = await runChild(resolveBun(), [
        LAUNCHER,
        "ttsr", "test",
        "--json",
        "--rule", file.path,
        "--source", "text",
        "--file", snippetPath,
      ], { cwd, env, timeoutMs: Math.min(timeoutMs, 30000) });
      if (result?.timedOut || result?.spawnError || result?.code !== 0) continue;
      const parsed = parseJsonLines(result.stdout).events[0] ?? null;
      if (!parsed || !Array.isArray(parsed.triggered)) continue;
      for (const detail of parsed.triggered) {
        results.push({
          rule_id: nativeIdsFromEvent({ rules: [detail] }, job, nativeRuleHostNames)[0] ?? file.id ?? null,
          engine: "regex",
          matched: true,
          source: "omp_ttsr_test_isolated_cli",
          regex_conditions: Array.isArray(detail?.matched?.regex) ? detail.matched.regex.length : 0,
        });
      }
    }
  }
  return results;
}

function assistantTextFromMessage(message) {
  if (message?.role !== "assistant") return "";
  return messageText(message?.content);
}

async function runOmpNativeProbeCli() {
  const { CASES, getCaseById } = await import("./cases.mjs");
  const nativeCase = (typeof getCaseById === "function"
    ? getCaseById("native_regex_parity_same_payload")
    : null) ?? CASES.find((item) => item.id === "native_regex_parity_same_payload");
  if (!nativeCase) throw new Error("native fixture case is unavailable");
  const nativeRule = (nativeCase.rules ?? []).find((rule) => rule?.metadata?.native?.pattern);
  if (!nativeRule) throw new Error("native fixture rule is unavailable");
  const regexSnippet = String(
    nativeCase.turns?.[0]?.attempts?.[0]?.final_text ??
    (nativeCase.turns?.[0]?.attempts?.[0]?.deltas ?? []).join("") ?? "",
  );
  const root = mkdtempSync(join(tmpdir(), "omp-native-ttsr-probe-"));
  const agentDir = join(root, "agent");
  const workDir = join(root, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(agentDir, "config.yml"), "modelRoles: {}\n", "utf8");
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
  delete env.SUPERVISOR_OMP_STREAM_HOOK;
  delete env.SUPERVISOR_ON_DEMAND_CONTRACT_PATH;
  delete env.SUPERVISOR_ON_DEMAND_CONTRACT;

  const regexRulePath = join(root, "regex-rule.md");
  const pattern = String(nativeRule.metadata.native.pattern);
  const flags = String(nativeRule.metadata.native.flags ?? "");
  const condition = flags.includes("i") ? `(?i)${pattern}` : pattern;
  writeFileSync(regexRulePath, [
    "---",
    `description: ${JSON.stringify(String(nativeRule.text ?? nativeRule.id))}`,
    `condition: ${JSON.stringify(condition)}`,
    "scope:",
    "  - text",
    "interruptMode: always",
    "repeatMode: once",
    "---",
    String(nativeRule.text ?? ""),
    "",
  ].join("\n"), "utf8");
  const regexSnippetPath = join(root, "regex-snippet.txt");
  writeFileSync(regexSnippetPath, regexSnippet, "utf8");
  const regexRun = await runChild(resolveBun(), [
    LAUNCHER,
    "ttsr", "test",
    "--json",
    "--rule", regexRulePath,
    "--source", "text",
    "--file", regexSnippetPath,
  ], { cwd: workDir, env, timeoutMs: 30000 });
  const regexReport = parseJsonLines(regexRun?.stdout ?? "").events[0] ?? null;

  const astRulePath = join(root, "ast-harmless.md");
  writeFileSync(astRulePath, [
    "---",
    "description: \"Harmless AST probe: detect guarded clearTimeout call\"",
    "astCondition:",
    "  - \"if ($X) clearTimeout($X)\"",
    "scope: \"tool:edit(*.{ts,tsx}), tool:write(*.{ts,tsx})\"",
    "interruptMode: never",
    "repeatMode: once",
    "---",
    "Harmless AST parity probe rule.",
    "",
  ].join("\n"), "utf8");
  const positivePath = join(root, "ast-positive.ts");
  const negativePath = join(root, "ast-negative.ts");
  writeFileSync(positivePath, "if (timer) clearTimeout(timer);\n", "utf8");
  writeFileSync(negativePath, "clearTimeout(timer);\n", "utf8");
  const runAst = async (snippetPath) => {
    const run = await runChild(resolveBun(), [
      LAUNCHER,
      "ttsr", "test",
      "--json",
      "--rule", astRulePath,
      "--source", "tool",
      "--tool", "edit",
      "--path", join(workDir, "fixture.ts"),
      "--file", snippetPath,
    ], { cwd: workDir, env, timeoutMs: 30000 });
    const report = parseJsonLines(run?.stdout ?? "").events[0] ?? null;
    const triggered = Array.isArray(report?.triggered) ? report.triggered : [];
    const notTriggered = Array.isArray(report?.notTriggered) ? report.notTriggered : [];
    return {
      exit_code: run?.code ?? null,
      timed_out: run?.timedOut === true,
      evaluated: report?.evaluated ?? null,
      triggered: triggered.map((item) => ({
        name: item?.name ?? null,
        regex_matches: item?.matched?.regex?.length ?? 0,
        ast_matches: item?.matched?.ast?.length ?? 0,
        defined_ast: item?.defined?.ast?.length ?? 0,
        skipped_ast: item?.skippedAst ?? null,
      })),
      not_triggered: notTriggered.map((item) => ({
        name: item?.name ?? null,
        regex_matches: item?.matched?.regex?.length ?? 0,
        ast_matches: item?.matched?.ast?.length ?? 0,
        defined_ast: item?.defined?.ast?.length ?? 0,
        skipped_ast: item?.skippedAst ?? null,
      })),
    };
  };
  const astPositive = await runAst(positivePath);
  const astNegative = await runAst(negativePath);
  const summary = {
    schema_version: "omp-native-ttsr-test-probe/1.0",
    source: "omp_ttsr_test_isolated_cli",
    regex: {
      case_id: nativeCase.id,
      rule_id: nativeRule.id,
      snippet_bytes: regexSnippet.length,
      exit_code: regexRun?.code ?? null,
      timed_out: regexRun?.timedOut === true,
      evaluated: regexReport?.evaluated ?? null,
      triggered_names: Array.isArray(regexReport?.triggered)
        ? regexReport.triggered.map((item) => item?.name ?? null) : [],
      triggered_regex_matches: Array.isArray(regexReport?.triggered)
        ? regexReport.triggered.reduce((sum, item) => sum + (item?.matched?.regex?.length ?? 0), 0) : 0,
      matched_target: Array.isArray(regexReport?.triggered) &&
        regexReport.triggered.length > 0,
    },
    ast: {
      positive: astPositive,
      negative: astNegative,
      positive_matched: astPositive.triggered.some((item) => item.ast_matches > 0),
      negative_matched: astNegative.triggered.some((item) => item.ast_matches > 0),
    },
  };
  emit(summary);
  rmSync(root, { recursive: true, force: true });
}

async function main() {
  const args = parseArgs(process.argv);
  if (process.argv.includes("--native-probe")) {
    try {
      await runOmpNativeProbeCli();
    } catch (error) {
      emit({ type: "error", code: "native_probe_failed", message: String(error?.message ?? error).slice(0, 240) });
      process.exitCode = 1;
    }
    return;
  }
  if (!args.job) {
    emit({ type: "error", code: "missing_job", message: "missing --job <absolute-job.json>" });
    emit({ type: "final", outcome: "error", text: "", stop_reason: "missing_job" });
    process.exitCode = 1;
    return;
  }
  const jobPath = resolve(String(args.job));
  let job;
  try {
    job = JSON.parse(readFileSync(jobPath, "utf8"));
  } catch (error) {
    emit({ type: "error", code: "job_read_failed", message: String(error?.message ?? error).slice(0, 200) });
    emit({ type: "final", outcome: "error", text: "", stop_reason: "job_read_failed" });
    process.exitCode = 1;
    return;
  }
  if (job?.host !== "omp") {
    emit({ type: "error", code: "unsupported_host", message: `expected omp job, got ${String(job?.host)}` });
    emit({ type: "final", outcome: "error", text: "", stop_reason: "unsupported_host" });
    process.exitCode = 1;
    return;
  }
  if (!job.provider?.base_url) {
    emit({ type: "error", code: "missing_provider_base_url", message: "job.provider.base_url is required" });
    emit({ type: "final", outcome: "error", text: "", stop_reason: "missing_provider_base_url" });
    process.exitCode = 1;
    return;
  }

  const cwd = ensureWorkspace(job, jobPath);
  const agentDir = mkdtempSync(join(tmpdir(), "semantic-ttsr-omp-agent-"));
  const observationPath = join(agentDir, "observations.jsonl");
  const streamLogPath = join(agentDir, "omp-stream.jsonl");
  const timeoutMs = Math.min(110000, Math.max(30000, (Number(job.limits?.budget_ms) || 35000) + 30000));
  let childResult = null;
  let nativeRuleHostNames = new Map();
  let nativeRuleFiles = [];
  try {
    const hostInputs = writeHostInputs(job, cwd, agentDir);
    nativeRuleHostNames = hostInputs.nativeRuleHostNames;
    nativeRuleFiles = hostInputs.nativeRuleFiles;
    const migrationRequestId = `omp-migration:${job.case_id ?? "case"}:${process.pid}`;
    const migrationContract = buildMigrationContract(job, hostInputs.contextSources, migrationRequestId);
    const prompts = (job.turns ?? []).map((turn) => effectiveUserPrompt(job, turn));
    const childEnv = {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      SUPERVISOR_OMP_TEST_JOB_PATH: jobPath,
      SUPERVISOR_OMP_TEST_OBSERVATIONS: observationPath,
      SUPERVISOR_OMP_COORDINATOR_MODULE: pathToFileURL(SEAM).href,
      SUPERVISOR_OMP_STREAM_LOG_PATH: streamLogPath,
      SUPERVISOR_MAGPIE_PROJECT: cwd,
    };
    delete childEnv.SUPERVISOR_OMP_STREAM_CORE_MODULE;
    delete childEnv.SUPERVISOR_OMP_TEST_CWD;
    delete childEnv.SUPERVISOR_ON_DEMAND_CONTRACT;
    if (migrationContract) {
      const contractPath = join(agentDir, "on-demand-contract.json");
      writeFileSync(contractPath, JSON.stringify(migrationContract), "utf8");
      childEnv.SUPERVISOR_ON_DEMAND_CONTRACT_PATH = contractPath;
    } else {
      delete childEnv.SUPERVISOR_ON_DEMAND_CONTRACT_PATH;
    }

    const cliArgs = [
      LAUNCHER,
      "--mode", "json",
      "--model", "fixture/fixture-model",
      "--cwd", cwd,
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-title",
      "--no-lsp",
      "--no-pty",
      "--thinking", "off",
      "--tools", "read",
      ...prompts,
    ];
    childResult = await runChild(resolveBun(), cliArgs, { cwd, env: childEnv, timeoutMs });
  } catch (error) {
    childResult = { code: 1, stdout: "", stderr: String(error?.message ?? error), timedOut: false, spawnError: error };
  }

  const observations = readObservations(observationPath);
  const { events: hostEvents } = parseJsonLines(childResult?.stdout ?? "");
  const maxRetries = Number.isFinite(Number(job.limits?.max_retries))
    ? Math.max(0, Math.floor(Number(job.limits.max_retries)))
    : 1;
  const observedAttemptByTurn = new Map();
  for (const record of observations) {
    if (!Number.isFinite(record?.turn) || !Number.isFinite(record?.attempt)) continue;
    observedAttemptByTurn.set(record.turn, Math.max(observedAttemptByTurn.get(record.turn) ?? 1, record.attempt));
  }

  let stopFromBudget = false;
  let stopFromDecision = false;
  const pendingTools = new Map();
  const toolKey = (turn, attempt) => `${turn}:${attempt}`;
  let providerRequestSeq = 0;
  for (const record of observations) {
    if (record.kind === "provider_request") {
      providerRequestSeq += 1;
      emit({
        type: "provider_request",
        turn: record.turn ?? 1,
        request_index: record.request_index ?? providerRequestSeq,
        message_count: record.message_count ?? 0,
        prompt_sha256: record.prompt_sha256,
      });
      continue;
    }
    if (record.kind === "tool_attempt") {
      const key = toolKey(record.turn, record.attempt);
      const item = {
        turn: record.turn,
        attempt: record.attempt,
        id: record.id,
        name: record.name,
        arguments: record.arguments ?? {},
        emitted: false,
      };
      pendingTools.set(key, [...(pendingTools.get(key) ?? []), item]);
      continue;
    }
    if (record.kind === "native_check") {
      emit({
        type: "native_check",
        turn: record.turn ?? 1,
        attempt: record.attempt ?? 1,
        engine: record.engine ?? "regex",
        matched: record.matched === true,
        rule_id: record.rule_id ?? null,
        origin: record.origin ?? null,
      });
      continue;
    }
    if (record.kind === "judge_call") {
      const event = {
        type: "judge_call",
        turn: record.turn,
        attempt: record.attempt,
        scope: record.scope,
        candidate_rule_ids: record.candidate_rule_ids ?? [],
        status: record.status,
        latency_ms: record.latency_ms ?? 0,
        judge_mode: record.judge_mode,
        simulation_layer: record.simulation_layer ?? null,
        phase: record.phase ?? null,
        candidate_rule_index: record.candidate_rule_index ?? null,
        confirmed_rule_index: record.confirmed_rule_index ?? null,
        adjudication_status: typeof record.adjudication_status === "string" ? record.adjudication_status : null,
        rule_contract_hash: typeof record.rule_contract_hash === "string" ? record.rule_contract_hash : null,
        model_facts_status: record.model_facts_status ?? null,
        confirmation_facts: record.confirmation_facts ?? null,
        review_turn_id: record.review_turn_id ?? null,
        request_hash: record.request_hash ?? null,
        matched_rule_ids: Array.isArray(record.matched_rule_ids) ? record.matched_rule_ids : null,
        raw_outcome: record.raw_outcome ?? null,
        model_messages_sha256: record.model_messages_sha256 ?? null,
        request_chars: Number.isFinite(record.request_chars) ? record.request_chars : null,
        rule_page_indices: Array.isArray(record.rule_page_indices) ? record.rule_page_indices : null,
        raw_response_sha256: record.raw_response_sha256 ?? null,
      };
      if (record.gateway_group) event.gateway_group = record.gateway_group;
      if (record.gateway_endpoint) event.gateway_endpoint = record.gateway_endpoint;
      if (record.error_code) event.error_code = record.error_code;
      emit(event);
      continue;
    }
    if (record.kind === "reminder") {
      emit({
        type: "reminder_injection",
        turn: record.turn,
        attempt: record.attempt,
        ruleIds: record.ruleIds ?? [],
        message: record.message,
        count: 1,
      });
      continue;
    }
    if (record.kind === "decision") {
      const ruleIds = Array.isArray(record.ruleIds) ? record.ruleIds : [];
      const action = record.action;
      const status = typeof record.status === "string" ? record.status : "";
      const reason = typeof record.reason === "string" ? record.reason : "";
      const failOpen = action === "allow" && (
        record.incomplete === true ||
        (status !== "" && status !== "clean") ||
        (reason !== "" && reason !== "no_match_full_coverage" && reason !== "empty_fragment"));
      if (failOpen) {
        emit({
          type: "checkpoint_decision",
          scope: record.scope ?? "text",
          turn: record.turn ?? 1,
          attempt: record.attempt ?? 1,
          review_turn_id: typeof record.review_turn_id === "string" ? record.review_turn_id : null,
          request_hash: typeof record.request_hash === "string" ? record.request_hash : null,
          status: status || null,
          reason: reason || null,
          error_code: typeof record.error_code === "string" ? record.error_code : null,
        });
      }
      if (action === "retry" || action === "stop") {
        const interrupt = {
          type: "interrupt",
          turn: record.turn,
          attempt: record.attempt,
          scope: record.scope,
          ruleIds,
          reminder: record.reminder ?? "",
        };
        if (Array.isArray(record.candidate_rule_ids) && record.candidate_rule_ids.length > 0) {
          interrupt.candidate_rule_ids = record.candidate_rule_ids;
        }
        emit(interrupt);
        if (record.scope === "tool") {
          const pendingList = pendingTools.get(toolKey(record.turn, record.attempt)) ?? [];
          for (const item of pendingList) {
            if (item.emitted) continue;
            item.emitted = true;
            emit({
              type: "tool_call",
              turn: record.turn,
              attempt: record.attempt,
              id: item.id,
              name: item.name,
              arguments: item.arguments,
            });
            emit({
              type: "tool_execution",
              turn: record.turn,
              attempt: record.attempt,
              callId: item.id,
              executed: false,
              blocked: true,
            });
          }
        }
        if (action === "stop") {
          stopFromDecision = true;
        } else if (record.attempt <= maxRetries) {
          emit({
            type: "retry",
            turn: record.turn,
            fromAttempt: record.attempt,
            toAttempt: record.attempt + 1,
            ruleIds,
            reminder: record.reminder ?? "",
          });
        } else {
          stopFromBudget = true;
        }
      }
    }
  }

  let lastPublishedText = "";
  let publishTurn = 0;
  let toolCallSequence = 0;
  for (const event of hostEvents) {
    if (event?.type === "ttsr_triggered") {
      const ids = nativeIdsFromEvent(event, job, nativeRuleHostNames);
      emit({
        type: "native_check",
        turn: observedAttemptByTurn.size > 0 ? Math.max(...observedAttemptByTurn.keys()) : 1,
        attempt: 1,
        engine: "regex",
        matched: true,
        rule_id: ids[0] ?? job.native_rule_id ?? null,
        origin: "omp_host_ttsr_triggered",
        source: "omp_host_ttsr_triggered",
      });
      continue;
    }
    if (event?.type === "message_end") {
      const text = assistantTextFromMessage(event.message);
      if (!text) continue;
      publishTurn += 1;
      const attempt = observedAttemptByTurn.get(publishTurn) ?? 1;
      emit({ type: "assistant_publish", turn: publishTurn, attempt, text });
      lastPublishedText = text;
      continue;
    }
    if (event?.type === "tool_execution_start") {
      const turn = Math.max(1, publishTurn || 1);
      const attempt = observedAttemptByTurn.get(turn) ?? 1;
      const id = event.toolCallId ?? event.callId ?? event.id ?? `tool-${++toolCallSequence}`;
      emit({
        type: "tool_call",
        turn,
        attempt,
        id,
        name: event.toolName ?? event.name ?? null,
        arguments: event.args ?? event.arguments ?? {},
      });
      continue;
    }
    if (event?.type === "tool_execution_end") {
      const turn = Math.max(1, publishTurn || 1);
      const attempt = observedAttemptByTurn.get(turn) ?? 1;
      const id = event.toolCallId ?? event.callId ?? event.id ?? null;
      emit({
        type: "tool_execution",
        turn,
        attempt,
        callId: id,
        executed: true,
        blocked: false,
      });
    }
  }

  const blocked = stopFromDecision || stopFromBudget;
  if (blocked) {
    emit({
      type: "error",
      code: "stream_retry_limit_reached",
      message: "stream retry limit reached",
    });
  } else if (childResult?.timedOut) {
    emit({ type: "error", code: "runner_timeout", message: `OMP CLI timed out after ${timeoutMs}ms` });
  } else if (childResult?.spawnError) {
    emit({ type: "error", code: "omp_spawn_failed", message: String(childResult.spawnError?.message ?? childResult.spawnError).slice(0, 240) });
  } else if (childResult?.code !== 0 && !lastPublishedText && observations.length === 0) {
    emit({ type: "error", code: "omp_cli_failed", message: `OMP CLI exited ${childResult?.code}; stderr_chars=${(childResult?.stderr ?? "").length}` });
  }

  const nativeProbeResults = await runNativeTtsrProbe({
    cwd, agentDir, nativeRuleFiles, nativeRuleHostNames, job, timeoutMs,
  });
  for (const result of nativeProbeResults) {
    emit({
      type: "native_check",
      turn: 1,
      attempt: 1,
      engine: result.engine,
      matched: result.matched,
      rule_id: result.rule_id,
      source: result.source,
      origin: result.source ?? null,
    });
  }
  const migrationEvent = migrationEventFromStreamLog(streamLogPath, job);
  if (migrationEvent) emit(migrationEvent);
  const infraFailure = Boolean(
    childResult?.timedOut || childResult?.spawnError ||
    (childResult?.code !== 0 && !blocked && !lastPublishedText) ||
    (observations.length === 0 && !lastPublishedText),
  );
  const finalOutcome = blocked ? "blocked" : infraFailure ? "error" : "completed";
  const finalText = blocked || infraFailure ? "" : lastPublishedText;
  emit({ type: "stdout", channel: "stdout", text: finalText });
  emit({
    type: "final",
    outcome: finalOutcome,
    text: finalText,
    stop_reason: blocked ? "correction_limit_exceeded" : infraFailure ? "runner_error" : null,
    turn: Math.max(1, (job.turns ?? []).length),
  });

  if (process.env.SUPERVISOR_OMP_TEST_KEEP_AGENT_DIR === "1") {
    process.stderr.write(`kept_agent_dir=${agentDir}\n`);
  } else {
    rmSync(agentDir, { recursive: true, force: true });
  }
  process.exitCode = finalOutcome === "error" ? 1 : 0;
}

main().catch((error) => {
  emit({ type: "error", code: "runner_exception", message: String(error?.message ?? error).slice(0, 240) });
  emit({ type: "final", outcome: "error", text: "", stop_reason: "runner_exception" });
  process.exitCode = 1;
});
