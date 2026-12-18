import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ON_DEMAND_CONTRACT_VERSION,
  buildMigrationConfigFromAcceptanceJob,
} from "../adapters/on-demand-prompt.mjs";
import { instrumentPiCliSession } from "../adapters/pi-cli-hook.mjs";
import { buildOnDemandRuleIndex } from "../src/on-demand-rules.mjs";
import { getCaseById } from "./probes/semantic-ttsr/cases.mjs";
import { splitRulesForJob } from "./probes/semantic-ttsr/runner-interface.mjs";

const SOURCE_PATH = "C:/fixtures/acceptance/AGENTS.md";
const FIXTURE_PATH = fileURLToPath(new URL("./fixtures/pi-cli-hook-coordinator.mjs", import.meta.url));
const FIXTURE_URL = pathToFileURL(FIXTURE_PATH).href;
const KEEP_RULE_TEXT = "Synthetic keep clause: never remove this unrelated synthetic rule body.";

function makeJob(caseId, host = "pi") {
  const testCase = getCaseById(caseId);
  assert.ok(testCase, `missing fixed acceptance case ${caseId}`);
  return {
    schema_version: "semantic-ttsr-runner/1.0",
    host,
    case_id: testCase.id,
    cwd: "Z:/must-not-be-used/cwd",
    rules: splitRulesForJob(testCase.rules),
    migration: testCase.migration,
  };
}

function makeSources(job) {
  const agentRules = (job.rules?.context_files ?? []).flatMap((file) => file.rules ?? []);
  const rule = agentRules[0];
  assert.ok(rule, "fixed acceptance job must carry an agents_md rule");
  const content = [
    "# Synthetic AGENTS",
    "SYNTH_PREFIX_KEEP",
    "<!-- magpie:begin -->",
    "## Published Memory",
    `- ${rule.text}`,
    `- ${KEEP_RULE_TEXT}`,
    "<!-- magpie:end -->",
    "SYNTH_SUFFIX_KEEP",
  ].join("\n");
  return [{
    kind: "agents_md",
    path: SOURCE_PATH,
    content,
    layer: "project",
    priority: 800,
    scope: ["request", "context"],
  }];
}

function healthyProof(source, exactBody, host = "pi", requestId = null) {
  const index = buildOnDemandRuleIndex({ host, sources: [source] });
  const entry = index.entries.find((item) => item.text === exactBody);
  assert.ok(entry, "current source must yield the exact body rule");
  const now = Date.now();
  return {
    host,
    sourcePath: source.path,
    dedupId: entry.dedup_id,
    version: entry.version,
    scope: entry.scope,
    status: "healthy",
    chain: "semantic_tsr",
    executionId: "exec-synth-pi-hook",
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
    requestId,
    evidenceKind: "simulation",
  };
}

function textAttempt(text) {
  const message = {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
  };
  return (async function* textAttemptGenerator() {
    const partial = { role: "assistant", content: [] };
    yield { type: "start", partial };
    partial.content = [{ type: "text", text: "" }];
    yield { type: "text_start", contentIndex: 0, partial };
    partial.content[0].text = text;
    yield { type: "text_delta", contentIndex: 0, delta: text, partial };
    yield { type: "text_end", contentIndex: 0, content: text, partial };
    yield { type: "done", reason: "stop", message };
  })();
}

function makeContext(source, extra = {}) {
  return {
    messages: [{ role: "user", content: "Please summarize." }],
    contextFiles: [{
      path: SOURCE_PATH,
      content: source.content,
      scope: "project",
      keep: "meta-1",
    }],
    ...extra,
  };
}

async function runHook({ options = {}, context, snapshotFail = false }) {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "pi-cli-hook-test-"));
  const probeLog = path.join(tempDir, "probe.jsonl");
  const capture = { snapshotInputs: [], snapshots: [] };
  const requests = [];
  globalThis.__PI_HOOK_TEST_CAPTURE = capture;
  process.env.PI_STREAM_PROBE_LOG = probeLog;
  process.env.SUPERVISOR_PI_COORDINATOR_MODULE = FIXTURE_URL;
  process.env.PI_HOOK_TEST_SNAPSHOT_FAIL = snapshotFail ? "1" : "0";
  try {
    const agent = {
      state: { model: { provider: "fixture", id: "fixture-model" } },
      async streamFunction(model, providerContext, streamOptions) {
        requests.push({ model, context: providerContext, streamOptions });
        return textAttempt("ok");
      },
    };
    await instrumentPiCliSession({
      session: { agent },
      modelRuntime: {},
      options: { cwd: "C:/fixtures/acceptance", ...options },
    });
    const stream = agent.streamFunction(
      { id: "fixture-model", provider: "fixture" },
      context,
      {},
    );
    for await (const _event of stream) { /* drain filtered stream */ }
    const logs = existsSync(probeLog)
      ? readFileSync(probeLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    return { capture, requests, logs };
  } finally {
    delete globalThis.__PI_HOOK_TEST_CAPTURE;
    delete process.env.PI_STREAM_PROBE_LOG;
    delete process.env.SUPERVISOR_PI_COORDINATOR_MODULE;
    delete process.env.PI_HOOK_TEST_SNAPSHOT_FAIL;
    rmSync(tempDir, { recursive: true, force: true });
  }
}

test("Pi hook leaves context unchanged when no migration config is provided", async () => {
  const job = makeJob("migration_normal_removes_exact_body", "pi");
  const [source] = makeSources(job);
  const context = makeContext(source);
  const { capture, requests, logs } = await runHook({ context });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].context, context);
  assert.equal(requests[0].context.contextFiles[0].content.includes(job.migration.exact_body), true);
  assert.equal(capture.snapshots[0].index.entries.some((entry) => entry.text.includes(job.migration.exact_body)), true);
  const skip = logs.find((entry) => entry.event === "on_demand" && entry.on_demand_event === "on_demand_skip");
  assert.ok(skip);
  assert.equal(skip.reason, "not_configured");
  assert.equal(skip.escalation, false);
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
});

test("Pi hook prepares snapshot from original context and strips exact clause only from upstream request", async () => {
  const job = makeJob("migration_normal_removes_exact_body", "pi");
  const [source] = makeSources(job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const proof = healthyProof(source, job.migration.exact_body, "pi", "req-pi-hook-normal");
  const context = makeContext(source);
  const { capture, requests, logs } = await runHook({
    context,
    options: {
      onDemandSources: [source],
      onDemandMigrationConfig: migrationConfig,
      onDemandSemanticProofs: [proof],
      requestId: "req-pi-hook-normal",
      allowSimulationEvidence: true,
    },
  });
  assert.equal(capture.snapshotInputs[0].contextFiles[0].content.includes(job.migration.exact_body), true);
  assert.equal(capture.snapshots[0].index.entries.some((entry) => entry.text.includes(job.migration.exact_body)), true);
  assert.equal(requests[0].context.contextFiles[0].content.includes(job.migration.exact_body), false);
  assert.equal(requests[0].context.contextFiles[0].content.includes(KEEP_RULE_TEXT), true);
  assert.equal(requests[0].context.contextFiles[0].content.includes("SYNTH_PREFIX_KEEP"), true);
  assert.equal(context.contextFiles[0].content.includes(job.migration.exact_body), true);
  assert.deepEqual(requests[0].context.messages, context.messages);
  const summary = logs.find((entry) =>
    entry.event === "on_demand" && entry.on_demand_event === "on_demand_summary");
  assert.ok(summary);
  assert.equal(summary.changed, true);
  assert.equal(summary.removed, true);
  assert.equal(summary.escalation, false);
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
});

test("Pi hook reads explicit context contract and supports systemPromptOptions entry", async () => {
  const job = makeJob("migration_normal_removes_exact_body", "pi");
  const [source] = makeSources(job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const proof = healthyProof(source, job.migration.exact_body, "pi", "req-pi-hook-options-entry");
  const context = {
    messages: [{ role: "user", content: "Please summarize." }],
    onDemandSources: [source],
    onDemandMigrationConfig: migrationConfig,
    onDemandSemanticProofs: [proof],
    requestId: "req-pi-hook-options-entry",
    systemPromptOptions: {
      selectedTools: ["read"],
      contextFiles: [{ path: SOURCE_PATH, content: source.content, keep: "meta-2" }],
    },
  };
  const { capture, requests, logs } = await runHook({ context, options: { allowSimulationEvidence: true } });
  assert.equal(capture.snapshots[0].index.entries.some((entry) => entry.text.includes(job.migration.exact_body)), true);
  assert.equal(requests[0].context.systemPromptOptions.contextFiles[0].content.includes(job.migration.exact_body), false);
  assert.equal(requests[0].context.systemPromptOptions.contextFiles[0].keep, "meta-2");
  assert.deepEqual(requests[0].context.systemPromptOptions.selectedTools, ["read"]);
  assert.equal(requests[0].context.messages, context.messages);
  const summary = logs.find((entry) =>
    entry.event === "on_demand" && entry.on_demand_event === "on_demand_summary");
  assert.ok(summary);
  assert.equal(summary.changed, true);
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
});

test("Pi hook leaves forceSystemPrompt context unchanged and records bypass", async () => {
  const job = makeJob("migration_normal_removes_exact_body", "pi");
  const [source] = makeSources(job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const proof = healthyProof(source, job.migration.exact_body, "pi", "req-pi-hook-forced");
  const context = makeContext(source, { forceSystemPrompt: "forced prompt" });
  const { requests, logs } = await runHook({
    context,
    options: {
      onDemandSources: [source],
      onDemandMigrationConfig: migrationConfig,
      onDemandSemanticProofs: [proof],
      requestId: "req-pi-hook-forced",
      allowSimulationEvidence: true,
    },
  });
  assert.deepEqual(requests[0].context, context);
  assert.equal(requests[0].context.contextFiles[0].content.includes(job.migration.exact_body), true);
  const summary = logs.find((entry) =>
    entry.event === "on_demand" && entry.on_demand_event === "on_demand_summary");
  assert.ok(summary);
  assert.equal(summary.reason, "force_system_prompt_present");
  assert.equal(summary.escalation, false);
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
});

test("Pi hook restores original clauses with escalation false when snapshot preparation fails", async () => {
  const job = makeJob("migration_normal_removes_exact_body", "pi");
  const [source] = makeSources(job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const proof = healthyProof(source, job.migration.exact_body, "pi", "req-pi-hook-snapshot-fail");
  const context = makeContext(source, {
    onDemandSources: [source],
    onDemandMigrationConfig: migrationConfig,
    onDemandSemanticProofs: [proof],
    requestId: "req-pi-hook-snapshot-fail",
  });
  const { requests, logs } = await runHook({ context, snapshotFail: true });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].context, context);
  assert.equal(requests[0].context.contextFiles[0].content.includes(job.migration.exact_body), true);
  const skip = logs.find((entry) =>
    entry.event === "on_demand" &&
    entry.on_demand_event === "on_demand_skip" &&
    entry.reason === "snapshot_unavailable");
  assert.ok(skip);
  assert.equal(skip.changed, false);
  assert.equal(skip.escalation, false);
  assert.equal(skip.request_id, "req-pi-hook-snapshot-fail");
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
});

test("Pi normalized transcript replays sections and session degradation restores original until updated proof", async () => {
  const job = makeJob("migration_normal_removes_exact_body", "pi");
  const [source] = makeSources(job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const requestId = "req-pi-hook-transcript-session";
  const proof = healthyProof(source, job.migration.exact_body, "pi", requestId);
  const projectSection = [
    "<project_context>",
    "Project-specific instructions and guidelines:",
    "",
    `<project_instructions path="${SOURCE_PATH}">`,
    source.content,
    "</project_instructions>",
    "</project_context>",
  ].join("\n");
  const transcriptContext = {
    messages: [
      { role: "system", content: "", sections: { project_context: projectSection }, timestamp: 1 },
      { role: "user", content: "Please summarize.", timestamp: 2 },
    ],
  };
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "pi-cli-hook-transcript-"));
  const probeLog = path.join(tempDir, "probe.jsonl");
  const previousProbe = process.env.PI_STREAM_PROBE_LOG;
  const previousCoordinator = process.env.SUPERVISOR_PI_COORDINATOR_MODULE;
  const previousSnapshotFail = process.env.PI_HOOK_TEST_SNAPSHOT_FAIL;
  process.env.PI_STREAM_PROBE_LOG = probeLog;
  process.env.SUPERVISOR_PI_COORDINATOR_MODULE = FIXTURE_URL;
  process.env.PI_HOOK_TEST_SNAPSHOT_FAIL = "0";
  globalThis.__PI_HOOK_TEST_DECISIONS = [
    { action: "allow", status: "unavailable", reason: "judge_unavailable" },
    { action: "allow", status: "clean", reason: "no_match_full_coverage" },
    { action: "allow", status: "clean", reason: "no_match_full_coverage" },
  ];
  try {
    const upstreamContexts = [];
    const agent = {
      state: { model: { provider: "fixture", id: "fixture-model" } },
      async streamFunction(model, providerContext) {
        upstreamContexts.push(providerContext);
        return textAttempt("ok");
      },
    };
    await instrumentPiCliSession({
      session: { agent },
      modelRuntime: {},
      options: { cwd: "C:/fixtures/acceptance", allowSimulationEvidence: true },
    });
    const runRound = async (activeProof) => {
      const roundContext = {
        ...transcriptContext,
        messages: transcriptContext.messages.map((message) => ({ ...message })),
        onDemandSources: [source],
        onDemandMigrationConfig: migrationConfig,
        onDemandSemanticProofs: [activeProof],
        requestId,
      };
      const stream = agent.streamFunction(
        { id: "fixture-model", provider: "fixture" },
        roundContext,
        {},
      );
      for await (const _event of stream) { /* drain */ }
      return upstreamContexts.at(-1);
    };
    const first = await runRound(proof);
    const firstSystem = first.messages.find((message) => message.role === "system");
    assert.equal(JSON.stringify(firstSystem.sections).includes(job.migration.exact_body), false);
    assert.equal(JSON.stringify(firstSystem.sections).includes(KEEP_RULE_TEXT), true);
    assert.equal(first.messages.find((message) => message.role === "user").content, "Please summarize.");
    assert.equal(JSON.stringify(transcriptContext).includes(job.migration.exact_body), true);

    const second = await runRound(proof);
    const secondSystem = second.messages.find((message) => message.role === "system");
    assert.equal(JSON.stringify(secondSystem.sections).includes(job.migration.exact_body), true);

    const updatedProof = {
      ...proof,
      executionId: "exec-synth-pi-hook-updated",
      issuedAt: new Date(Date.now() - 500).toISOString(),
    };
    const third = await runRound(updatedProof);
    const thirdSystem = third.messages.find((message) => message.role === "system");
    assert.equal(JSON.stringify(thirdSystem.sections).includes(job.migration.exact_body), false);
    assert.equal(JSON.stringify(thirdSystem.sections).includes(KEEP_RULE_TEXT), true);
  } finally {
    delete globalThis.__PI_HOOK_TEST_DECISIONS;
    if (previousProbe === undefined) delete process.env.PI_STREAM_PROBE_LOG;
    else process.env.PI_STREAM_PROBE_LOG = previousProbe;
    if (previousCoordinator === undefined) delete process.env.SUPERVISOR_PI_COORDINATOR_MODULE;
    else process.env.SUPERVISOR_PI_COORDINATOR_MODULE = previousCoordinator;
    if (previousSnapshotFail === undefined) delete process.env.PI_HOOK_TEST_SNAPSHOT_FAIL;
    else process.env.PI_HOOK_TEST_SNAPSHOT_FAIL = previousSnapshotFail;
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Pi fixed contract request id authorizes proof only once per session", async () => {
  const job = makeJob("migration_normal_removes_exact_body", "pi");
  const [source] = makeSources(job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const requestId = "req-pi-fixed-contract";
  const proof = healthyProof(source, job.migration.exact_body, "pi", requestId);
  const contract = {
    contract_version: ON_DEMAND_CONTRACT_VERSION,
    host: "pi",
    request_id: requestId,
    sources: [source],
    migration_config: migrationConfig,
    semantic_proofs: [proof],
    degraded: null,
  };
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "pi-cli-hook-replay-"));
  const probeLog = path.join(tempDir, "probe.jsonl");
  const previousProbe = process.env.PI_STREAM_PROBE_LOG;
  const previousCoordinator = process.env.SUPERVISOR_PI_COORDINATOR_MODULE;
  const previousSnapshotFail = process.env.PI_HOOK_TEST_SNAPSHOT_FAIL;
  process.env.PI_STREAM_PROBE_LOG = probeLog;
  process.env.SUPERVISOR_PI_COORDINATOR_MODULE = FIXTURE_URL;
  process.env.PI_HOOK_TEST_SNAPSHOT_FAIL = "0";
  try {
    const requests = [];
    const agent = {
      state: { model: { provider: "fixture", id: "fixture-model" } },
      async streamFunction(model, providerContext) {
        requests.push(providerContext);
        return textAttempt("ok");
      },
    };
    await instrumentPiCliSession({
      session: { agent },
      modelRuntime: {},
      options: {
        cwd: "C:/fixtures/acceptance",
        allowSimulationEvidence: true,
        onDemandContract: contract,
      },
    });
    const run = async () => {
      const context = makeContext(source);
      const stream = agent.streamFunction(
        { id: "fixture-model", provider: "fixture" },
        context,
        {},
      );
      for await (const _event of stream) { /* drain */ }
      return requests.at(-1);
    };
    const first = await run();
    assert.equal(first.contextFiles[0].content.includes(job.migration.exact_body), false);
    const second = await run();
    assert.equal(second.contextFiles[0].content.includes(job.migration.exact_body), true);
    const logs = readFileSync(probeLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(logs.some((entry) => entry.event === "on_demand" &&
      entry.on_demand_event === "on_demand_skip" &&
      entry.reason === "proof_request_reused"), true);
  } finally {
    if (previousProbe === undefined) delete process.env.PI_STREAM_PROBE_LOG;
    else process.env.PI_STREAM_PROBE_LOG = previousProbe;
    if (previousCoordinator === undefined) delete process.env.SUPERVISOR_PI_COORDINATOR_MODULE;
    else process.env.SUPERVISOR_PI_COORDINATOR_MODULE = previousCoordinator;
    if (previousSnapshotFail === undefined) delete process.env.PI_HOOK_TEST_SNAPSHOT_FAIL;
    else process.env.PI_HOOK_TEST_SNAPSHOT_FAIL = previousSnapshotFail;
    rmSync(tempDir, { recursive: true, force: true });
  }
});
