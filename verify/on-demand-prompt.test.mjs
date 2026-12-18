import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildMigrationConfigFromAcceptanceJob,
  prepareOmpContextForUpstream,
  preparePiContextForUpstream,
  validateSemanticProofs,
} from "../adapters/on-demand-prompt.mjs";
import { buildOnDemandRuleIndex } from "../src/on-demand-rules.mjs";
import { getCaseById } from "./probes/semantic-ttsr/cases.mjs";
import { splitRulesForJob } from "./probes/semantic-ttsr/runner-interface.mjs";

const SOURCE_PATH = "C:/fixtures/acceptance/AGENTS.md";
const KEEP_RULE_TEXT = "Synthetic keep clause: never remove this unrelated synthetic rule body.";
const WRONG_CWD = "Z:/must-not-be-used/cwd";

function makeJob(caseId, host = "omp") {
  const testCase = getCaseById(caseId);
  assert.ok(testCase, `missing fixed acceptance case ${caseId}`);
  return {
    schema_version: "semantic-ttsr-runner/1.0",
    host,
    case_id: testCase.id,
    cwd: WRONG_CWD,
    rules: splitRulesForJob(testCase.rules),
    migration: testCase.migration,
  };
}

// Current sources are explicit and contain a published block, the common
// AGENTS.md shape that the existing parser accepts without guessing a cwd.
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

function makeOmpContext(source, job) {
  const systemPrompt = [
    "static prompt",
    "<project-context>",
    "<repo-rules>",
    `<file path="${SOURCE_PATH}">`,
    source.content,
    "</file>",
    "</repo-rules>",
    "</project-context>",
  ].join("\n");
  return {
    systemPrompt,
    messages: [{ role: "user", content: `Please summarize. ${job.migration.exact_body}` }],
    cwd: WRONG_CWD,
  };
}

function healthyProof(source, exactBody, host = "omp", requestId = null) {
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
    executionId: "exec-synth-adapter",
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
    requestId,
    evidenceKind: "simulation",
  };
}

function makeLogs() {
  const logs = [];
  return {
    logs,
    log: (event, payload) => logs.push({ event, payload }),
  };
}

test("no migrationConfig leaves OMP context unchanged and logs safe not_configured", () => {
  const job = makeJob("migration_normal_removes_exact_body");
  const [source] = makeSources(job);
  const context = makeOmpContext(source, job);
  const { logs, log } = makeLogs();
  const result = prepareOmpContextForUpstream({
    context,
    sources: [source],
    log,
    requestId: "req-no-config",
  });
  assert.equal(result.changed, false);
  assert.equal(result.context, context);
  assert.equal(result.systemPrompt, context.systemPrompt);
  assert.equal(result.escalation, false);
  assert.equal(result.summary.event, "on_demand_skip");
  assert.equal(result.summary.reason, "not_configured");
  assert.equal(logs.some((entry) => entry.event === "on_demand_skip"), true);
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
});

test("migration_normal_removes_exact_body removes the exact clause and keeps markers, other rules and messages", () => {
  const job = makeJob("migration_normal_removes_exact_body");
  const [source] = makeSources(job);
  const context = makeOmpContext(source, job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  assert.equal(migrationConfig.length, 1);
  assert.equal(migrationConfig[0].sourcePath, SOURCE_PATH);
  assert.equal(JSON.stringify(migrationConfig).includes(WRONG_CWD), false);
  const proof = healthyProof(source, job.migration.exact_body, "omp", "req-normal");
  const { logs, log } = makeLogs();
  const result = prepareOmpContextForUpstream({
    context,
    sources: [source],
    migrationConfig,
    semanticProofs: [proof],
    requestId: "req-normal",
    log,
    allowSimulationEvidence: true,
  });
  assert.equal(result.changed, true);
  assert.equal(result.systemPrompt.includes(job.migration.exact_body), false);
  assert.equal(result.systemPrompt.includes("SYNTH_PREFIX_KEEP"), true);
  assert.equal(result.systemPrompt.includes("SYNTH_SUFFIX_KEEP"), true);
  assert.equal(result.systemPrompt.includes(KEEP_RULE_TEXT), true);
  assert.equal(result.context.messages, context.messages);
  assert.equal(result.context.messages[0].content.includes(job.migration.exact_body), true);
  assert.equal(result.summary.phase, "normal");
  assert.equal(result.summary.removed, true);
  assert.equal(result.summary.restored, false);
  assert.equal(result.summary.escalation, false);
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
  assert.equal(result.events.some((event) =>
    event.event === "on_demand_summary" && event.removed === true), true);
});

test("Pi structured contextFiles removes the exact clause while preserving metadata and order", () => {
  const job = makeJob("migration_normal_removes_exact_body", "pi");
  const [source] = makeSources(job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const proof = healthyProof(source, job.migration.exact_body, "pi", "req-pi-normal");
  const options = {
    selectedTools: ["read"],
    contextFiles: [
      { path: SOURCE_PATH, content: source.content, scope: "project", keep: "meta-1" },
      { path: "C:/fixtures/acceptance/OTHER.md", content: "unrelated content", keep: "meta-2" },
    ],
  };
  const { logs, log } = makeLogs();
  const result = preparePiContextForUpstream({
    systemPromptOptions: options,
    sources: [source],
    migrationConfig,
    semanticProofs: [proof],
    requestId: "req-pi-normal",
    log,
    allowSimulationEvidence: true,
  });
  assert.equal(result.changed, true);
  assert.notEqual(result.systemPromptOptions, options);
  assert.deepEqual(result.systemPromptOptions.selectedTools, ["read"]);
  assert.deepEqual(result.systemPromptOptions.contextFiles.map((file) => file.path), [
    SOURCE_PATH,
    "C:/fixtures/acceptance/OTHER.md",
  ]);
  assert.equal(result.systemPromptOptions.contextFiles[0].keep, "meta-1");
  assert.equal(result.systemPromptOptions.contextFiles[0].content.includes(job.migration.exact_body), false);
  assert.equal(result.systemPromptOptions.contextFiles[0].content.includes("SYNTH_PREFIX_KEEP"), true);
  assert.equal(result.systemPromptOptions.contextFiles[0].content.includes(KEEP_RULE_TEXT), true);
  assert.equal(result.systemPromptOptions.contextFiles[1].keep, "meta-2");
  assert.equal(options.contextFiles[0].content.includes(job.migration.exact_body), true);
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
});

test("forceSystemPrompt leaves Pi options unchanged and records the safe bypass reason", () => {
  const job = makeJob("migration_normal_removes_exact_body", "pi");
  const [source] = makeSources(job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const proof = healthyProof(source, job.migration.exact_body, "pi", "req-pi-forced");
  const options = {
    forceSystemPrompt: "forced prompt",
    contextFiles: [{ path: SOURCE_PATH, content: source.content }],
  };
  const { logs, log } = makeLogs();
  const result = preparePiContextForUpstream({
    systemPromptOptions: options,
    sources: [source],
    migrationConfig,
    semanticProofs: [proof],
    requestId: "req-pi-forced",
    log,
    allowSimulationEvidence: true,
  });
  assert.equal(result.changed, false);
  assert.equal(result.systemPromptOptions, options);
  assert.equal(result.summary.reason, "force_system_prompt_present");
  assert.equal(result.escalation, false);
  assert.equal(logs.some((entry) => entry.payload.reason === "force_system_prompt_present"), true);
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
});

test("acceptance migration_fallback_restores_original (fixture migration_fallback_restores_clause) restores original with escalation=false", () => {
  const job = makeJob("migration_fallback_restores_clause");
  const [source] = makeSources(job);
  const context = makeOmpContext(source, job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  assert.equal(migrationConfig.length, 1);
  const { logs, log } = makeLogs();
  const result = prepareOmpContextForUpstream({
    context,
    sources: [source],
    migrationConfig,
    semanticProofs: [],
    requestId: "req-fallback",
    log,
  });
  assert.equal(result.changed, false);
  assert.equal(result.context, context);
  assert.equal(result.systemPrompt, context.systemPrompt);
  assert.equal(result.systemPrompt.includes(job.migration.exact_body), true);
  assert.equal(result.summary.phase, "fallback");
  assert.equal(result.summary.restored, true);
  assert.equal(result.summary.deterministic_fallback, true);
  assert.equal(result.summary.escalation, false);
  assert.equal(result.summary.reason, "healthy_proof_missing");
  const summaryLog = logs.find((entry) => entry.event === "on_demand_summary");
  assert.ok(summaryLog, "fallback summary must reach the injected log");
  assert.equal(summaryLog.payload.restored, true);
  assert.equal(summaryLog.payload.escalation, false);
  assert.equal(JSON.stringify(logs).includes(job.migration.exact_body), false);
  assert.equal(result.events.some((event) =>
    event.event === "on_demand_mid_request_degraded"), false);
});

test("a proof with one source path and another source's dedup cannot authorize migration", () => {
  const job = makeJob("migration_normal_removes_exact_body");
  const [source] = makeSources(job);
  const otherPath = "C:/fixtures/acceptance/OTHER_AGENTS.md";
  const otherSource = { ...source, path: otherPath };
  const context = makeOmpContext(source, job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const proof = {
    ...healthyProof(source, job.migration.exact_body, "omp", "req-cross-source"),
    sourcePath: otherPath,
  };
  const result = prepareOmpContextForUpstream({
    context,
    sources: [source, otherSource],
    migrationConfig,
    semanticProofs: [proof],
    requestId: "req-cross-source",
    allowSimulationEvidence: true,
  });
  assert.equal(result.changed, false);
  assert.equal(result.context, context);
  assert.equal(result.systemPrompt, context.systemPrompt);
  assert.equal(result.systemPrompt.includes(job.migration.exact_body), true);
  assert.equal(result.summary.phase, "fallback");
  assert.equal(result.summary.restored, true);
  assert.equal(result.summary.deterministic_fallback, true);
});

test("simulation proof is rejected by default and allowed only with explicit isolated seam flag", () => {
  const job = makeJob("migration_normal_removes_exact_body");
  const [source] = makeSources(job);
  const context = makeOmpContext(source, job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const proof = {
    ...healthyProof(source, job.migration.exact_body, "omp", "req-simulation"),
    evidenceKind: "simulation",
  };
  const rejected = prepareOmpContextForUpstream({
    context,
    sources: [source],
    migrationConfig,
    semanticProofs: [proof],
    requestId: "req-simulation",
  });
  assert.equal(rejected.changed, false);
  assert.equal(rejected.context, context);
  const accepted = prepareOmpContextForUpstream({
    context,
    sources: [source],
    migrationConfig,
    semanticProofs: [proof],
    requestId: "req-simulation",
    allowSimulationEvidence: true,
  });
  assert.equal(accepted.changed, true);
});

test("self-reported production proof is rejected even when fields match and simulation is allowed", () => {
  const job = makeJob("migration_normal_removes_exact_body");
  const [source] = makeSources(job);
  const context = makeOmpContext(source, job);
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({ job, sources: [source] });
  const proof = {
    ...healthyProof(source, job.migration.exact_body, "omp", "req-production"),
    evidenceKind: "production",
  };
  const check = validateSemanticProofs([proof], {
    host: "omp",
    requestId: "req-production",
    sources: [source],
    allowSimulationEvidence: true,
  });
  assert.equal(check.proofs.length, 0);
  assert.equal(check.rejected[0].reason, "production_proof_untrusted");
  for (const allowSimulationEvidence of [false, true]) {
    const result = prepareOmpContextForUpstream({
      context,
      sources: [source],
      migrationConfig,
      semanticProofs: [proof],
      requestId: "req-production",
      allowSimulationEvidence,
    });
    assert.equal(result.changed, false);
    assert.equal(result.context, context);
    assert.equal(result.systemPrompt.includes(job.migration.exact_body), true);
    assert.equal(result.summary.reason, "healthy_proof_missing");
  }
});
