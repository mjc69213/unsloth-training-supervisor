// Shared two-host semantic TTSR acceptance driver.
//
// Driver protocol (see runner-interface.mjs):
//   node driver.mjs --hosts omp,pi --runner <runner.mjs> --mode real-4b
// Host workers supply their own runner executable implementing runner-interface;
// the built-in reference-runner.mjs exercises the protocol with the production
// semantic matcher + Pi stream wrapper + shadow gateway.
//
// Safety boundaries:
//   - Main provider is always the isolated loopback fixture (never online).
//   - Real-4B mode runs a no-network config preflight through the production
//     createShadowGateway with an injected stub fetch; real judge calls happen
//     inside the runner against the fixed local route only.
//   - Raw logs are never written into the repository. Summary output defaults
//     to the OS temp directory and contains only hashes/booleans/counts.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CASES, METRIC_DEFINITIONS, getCaseById, validateCaseFixtures,
} from "./cases.mjs";
import {
  startProviderFixture,
} from "./provider-fixture.mjs";
import {
  aggregateMetrics, evaluateCase,
} from "./assertions.mjs";
import {
  createShadowGateway, shadowGatewayContract,
} from "../../../adapters/shadow-gateway.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const REFERENCE_RUNNER = join(HERE, "reference-runner.mjs");

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function pathInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function splitRules(rules, workspaceFiles = {}) {
  const agentRules = [];
  const buckets = {
    context_files: [],
    resolved_ttsr_rules: [],
    published_memory_entries: [],
    native_rules: [],
  };
  for (const rule of rules ?? []) {
    const copy = { ...rule };
    if (rule.source === "agents_md") agentRules.push(copy);
    else if (rule.source === "magpie_memory") buckets.published_memory_entries.push(copy);
    else buckets.resolved_ttsr_rules.push(copy);
    if (rule.metadata?.native) buckets.native_rules.push(copy);
  }
  if (agentRules.length > 0) {
    buckets.context_files.push({
      id: "AGENTS.md",
      path: "AGENTS.md",
      source: "agents_md",
      title: "Synthetic AGENTS.md",
      rules: agentRules,
    });
  }
  const agentsContent = workspaceFiles["AGENTS.md"];
  if (typeof agentsContent === "string") {
    const agentsFile = buckets.context_files.find((file) =>
      file.path === "AGENTS.md" || file.id === "AGENTS.md");
    if (agentsFile) {
      agentsFile.content = agentsContent;
    } else {
      buckets.context_files.push({
        id: "AGENTS.md",
        path: "AGENTS.md",
        source: "agents_md",
        title: "Synthetic AGENTS.md",
        rules: [],
        content: agentsContent,
      });
    }
  }
  return buckets;
}

function buildJob({ host, testCase, fixture, token, mode, workspaceDir }) {
  const workspaceFiles = testCase.workspace_files ?? {};
  const rules = splitRules(testCase.rules, workspaceFiles);
  const fixtureMode = testCase.judge_mode_fixture ?? testCase.judge_fixture_mode ?? "scripted";
  return {
    schema_version: "semantic-ttsr-runner-job/1.0",
    host,
    case_id: testCase.id,
    cwd: workspaceDir,
    turns: testCase.turns,
    rules,
    workspace_files: workspaceFiles,
    migration: testCase.migration ?? null,
    provider: {
      base_url: fixture.baseUrlFor(token),
      token,
    },
    judge: {
      mode,
      group: shadowGatewayContract.group,
      endpoint: shadowGatewayContract.endpoint,
      fixture: {
        mode: fixtureMode,
        rules: testCase.judge_fixture?.rules ?? [],
      },
    },
    case_fixture_mode: fixtureMode,
    limits: {
      max_retries: 1,
      budget_ms: 35000,
      page_timeout_ms: (fixtureMode === "timeout") ? 250 : 25000,
    },
  };
}

function runRunner({ runner, jobPath, timeoutMs = 120000 }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [runner, "--job", jobPath], {
      cwd: tmpdir(),
      env: { ...process.env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error(`runner timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
  });
}

function parseNdjson(stdout) {
  const events = [];
  const parseErrors = [];
  const lines = stdout.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  for (const [index, line] of lines.entries()) {
    try {
      const value = JSON.parse(line);
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        parseErrors.push(`line ${index + 1}: not a JSON object`);
      } else {
        events.push(value);
      }
    } catch (error) {
      parseErrors.push(`line ${index + 1}: invalid JSON (${error.message})`);
    }
  }
  return { events, parseErrors };
}

async function runPreflightReal4b() {
  let dispatched = null;
  const gateway = createShadowGateway({
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      dispatched = {
        url,
        method: init?.method,
        stream: body.stream === true,
        model: body.model,
        reasoning_effort: body.reasoning_effort,
        has_response_format: body.response_format !== undefined,
      };
      const payload = {
        system_fingerprint: "fp_ollama",
        model: shadowGatewayContract.group,
        choices: [{ message: { content: "{}" } }],
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const content = await gateway({
    group: shadowGatewayContract.group,
    messages: [{ role: "user", content: "config preflight only; injected fetch prevents network" }],
    responseSchema: { type: "object" },
  });
  const ok = content === "{}" &&
    dispatched?.url === shadowGatewayContract.endpoint &&
    dispatched?.model === shadowGatewayContract.group &&
    dispatched?.stream === false &&
    dispatched?.reasoning_effort === "none";
  return {
    ok,
    network_used: false,
    group: shadowGatewayContract.group,
    endpoint: shadowGatewayContract.endpoint,
    injected_fetch_only: true,
    dispatched_model_matches: dispatched?.model === shadowGatewayContract.group,
    endpoint_matches: dispatched?.url === shadowGatewayContract.endpoint,
  };
}

function caseScripts(testCase) {
  const attempts = [];
  for (const turn of testCase.turns) attempts.push(...turn.attempts);
  return attempts.map((attempt) => ({
    deltas: attempt.deltas,
    final_text: attempt.final_text,
    tool_call: attempt.tool_call ?? null,
  }));
}

function safeErrorSummary(error) {
  return { message: String(error?.message ?? error), code: error?.code ?? null };
}

export function evaluateFinalAcceptance({
  hosts,
  runnerFor,
  mode,
  fullMatrixRequested,
  preflight,
  allPassed,
  runnerErrors,
  referenceRunner = REFERENCE_RUNNER,
}) {
  const usesReferenceRunner = hosts.some((host) => runnerFor[host] === referenceRunner);
  const claimBlockers = [];
  if (mode !== "real-4b") claimBlockers.push("simulated_judge_mode");
  if (usesReferenceRunner) claimBlockers.push("reference_runner_not_real_host_cli");
  if (!fullMatrixRequested) claimBlockers.push("not_full_two_host_case_matrix");
  if (preflight?.ok !== true) claimBlockers.push("preflight_not_ok");
  if (!allPassed) claimBlockers.push("case_failures");
  if (runnerErrors.length > 0) claimBlockers.push("runner_errors");
  return {
    usesReferenceRunner,
    claimBlockers,
    wiringContractOk: allPassed && runnerErrors.length === 0,
    finalAcceptanceClaim: claimBlockers.length === 0,
  };
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    process.stdout.write([
      "Usage: node driver.mjs [options]",
      "  --hosts omp,pi         hosts to run (default: omp,pi)",
      "  --cases all|<id,id>    fixed case ids (default: all)",
      "  --runner <path>        shared runner executable (default: reference-runner.mjs)",
      "  --runner-omp <path>    OMP runner executable",
      "  --runner-pi <path>     Pi runner executable",
      "  --mode simulated|real-4b  judge mode (default: simulated; only real-4b can claim final acceptance)",
      "  --out <file>           summary JSON path (default: OS temp dir)",
      "  --raw-dir <dir>        optional raw NDJSON dir OUTSIDE repo (default: none, logs not persisted)",
      "  --timeout-ms <n>       per-case runner timeout (default 120000)",
    ].join("\n") + "\n");
    return;
  }
  const validation = validateCaseFixtures();
  if (!validation.ok) {
    process.stdout.write(`${JSON.stringify({ ok: false, validation }, null, 2)}\n`);
    process.exitCode = 2;
    return;
  }
  const hosts = String(args.hosts ?? "omp,pi").split(",").map((s) => s.trim()).filter(Boolean);
  for (const host of hosts) {
    if (host !== "omp" && host !== "pi") throw new Error(`unsupported host: ${host}`);
  }
  const mode = String(args.mode ?? "simulated");
  if (mode !== "simulated" && mode !== "real-4b") throw new Error(`unsupported mode: ${mode}`);
  let selectedCases;
  if (!args.cases || args.cases === "all") {
    selectedCases = CASES;
  } else {
    selectedCases = String(args.cases).split(",").map((id) => {
      const found = getCaseById(id.trim());
      if (!found) throw new Error(`unknown case id: ${id}`);
      return found;
    });
  }
  const sharedRunner = args.runner ? resolve(String(args.runner)) : REFERENCE_RUNNER;
  const runnerFor = {
    omp: args["runner-omp"] ? resolve(String(args["runner-omp"])) : sharedRunner,
    pi: args["runner-pi"] ? resolve(String(args["runner-pi"])) : sharedRunner,
  };
  const rawDir = args["raw-dir"] ? resolve(String(args["raw-dir"])) : null;
  if (rawDir && pathInside(REPO_ROOT, rawDir)) {
    throw new Error("raw logs must not be written inside the repository");
  }
  if (rawDir) mkdirSync(rawDir, { recursive: true });

  const preflight = mode === "real-4b" ? await runPreflightReal4b() : null;
  if (mode === "real-4b" && !preflight?.ok) {
    const out = {
      schema_version: "semantic-ttsr-acceptance-summary/1.0",
      ok: false,
      mode,
      final_acceptance_claim: false,
      error: "local-route preflight failed; no case was dispatched",
      preflight,
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    process.exitCode = 3;
    return;
  }

  const fixture = await startProviderFixture();
  const results = [];
  const runnerErrors = [];
  try {
    for (const host of hosts) {
      for (const testCase of selectedCases) {
        const token = `${host}-${testCase.id}-${fixture.newToken()}`;
        const workspaceDir = mkdtempSync(join(tmpdir(), "semantic-ttsr-case-"));
        fixture.registerScript(token, caseScripts(testCase));
        const job = buildJob({ host, testCase, fixture, token, mode, workspaceDir });
        const jobDir = mkdtempSync(join(tmpdir(), "semantic-ttsr-job-"));
        const jobPath = join(jobDir, "job.json");
        writeFileSync(jobPath, JSON.stringify(job, null, 2), "utf8");
        let run = null;
        let testError = null;
        try {
          run = await runRunner({
            runner: runnerFor[host],
            jobPath,
            timeoutMs: Number.isFinite(Number(args["timeout-ms"])) ? Number(args["timeout-ms"]) : 120000,
          });
        } catch (error) {
          testError = error;
        }
        const fixtureRequests = fixture.requestsFor(token);
        if (run) {
          const { events, parseErrors } = parseNdjson(run.stdout);
          const stdoutEvents = events.filter((event) => event?.type === "stdout");
          const processStdoutText = stdoutEvents.length > 0
            ? String(stdoutEvents[stdoutEvents.length - 1].text ?? "")
            : null;
          const evaluated = evaluateCase({
            testCase, host, events, parseErrors,
            exitCode: run.code,
            fixtureRequests,
            stdoutTextFromProcess: null,
            judgeMode: mode,
          });
          evaluated.observed.runner_stderr_length = run.stderr.length;
          results.push({
            host,
            case_id: testCase.id,
            runner: runnerFor[host],
            pass: evaluated.pass,
            failures: evaluated.failures,
            observed: evaluated.observed,
          });
          if (rawDir) {
            writeFileSync(join(rawDir, `${host}-${testCase.id}.ndjson`), run.stdout, "utf8");
            writeFileSync(join(rawDir, `${host}-${testCase.id}.stderr.txt`), run.stderr, "utf8");
            writeFileSync(join(rawDir, `${host}-${testCase.id}.fixture-requests.json`),
              JSON.stringify(fixtureRequests, null, 2), "utf8");
          }
        } else {
          runnerErrors.push({ host, case_id: testCase.id, error: safeErrorSummary(testError) });
          results.push({
            host,
            case_id: testCase.id,
            runner: runnerFor[host],
            pass: false,
            failures: [`runner failed: ${String(testError?.message ?? testError)}`],
            observed: {
              host, case_id: testCase.id, provider_requests: fixtureRequests.length,
              provider_prompt_hashes: fixtureRequests.map((r) => r.prompt_sha256),
            },
          });
        }
        rmSync(jobDir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    }
  } finally {
    await fixture.close();
  }

  const metrics = aggregateMetrics(results);
  const allPassed = results.every((r) => r.pass);
  const fullMatrixRequested = (!args.cases || args.cases === "all") &&
    hosts.includes("omp") && hosts.includes("pi");
  const {
    usesReferenceRunner,
    claimBlockers,
    wiringContractOk,
    finalAcceptanceClaim,
  } = evaluateFinalAcceptance({
    hosts,
    runnerFor,
    mode,
    fullMatrixRequested,
    preflight,
    allPassed,
    runnerErrors,
  });
  for (const result of results) {
    result.acceptance_claim_eligible = claimBlockers.length === 0;
  }
  const summary = {
    schema_version: "semantic-ttsr-acceptance-summary/1.0",
    mode,
    hosts,
    case_count: selectedCases.length,
    ok: wiringContractOk,
    wiring_contract_ok: wiringContractOk,
    final_acceptance_claim: finalAcceptanceClaim,
    claim_blockers: claimBlockers,
    uses_reference_runner: usesReferenceRunner,
    simulation_notice: mode === "simulated"
      ? "Simulated judge fixture only: wiring/contract evidence, NOT final real-4B semantic acceptance; case pass values are wiring-contract checks, not acceptance claims."
      : "Real-4B judge for semantic cases; timeout/error/migration-fallback fault cases explicitly carry simulation_layer.",
    metric_definitions: METRIC_DEFINITIONS,
    preflight,
    metrics,
    runner_errors: runnerErrors,
    results,
  };
  const outPath = args.out
    ? resolve(String(args.out))
    : join(tmpdir(), "semantic-ttsr-acceptance",
      new Date().toISOString().replace(/[:.]/gu, "-"), "summary.json");
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(summary, null, 2), "utf8");
  process.stdout.write(`${JSON.stringify({
    ok: summary.ok,
    final_acceptance_claim: summary.final_acceptance_claim,
    mode: summary.mode,
    hosts: summary.hosts,
    case_count: summary.case_count,
    metrics: summary.metrics,
    failed_cases: results.filter((r) => !r.pass).map((r) => ({ host: r.host, case_id: r.case_id, failures: r.failures })),
    summary_path: outPath,
  }, null, 2)}\n`);
  if (!summary.ok) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: safeErrorSummary(error) }, null, 2)}\n`);
    process.exitCode = 2;
  });
}
