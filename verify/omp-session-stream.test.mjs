import test from "node:test";
import assert from "node:assert/strict";
import { createPiStreamFilter } from "../adapters/pi-stream-filter.mjs";
import { createOmpSessionStreamHook } from "../adapters/omp-session-stream.mjs";
import {
  ON_DEMAND_CONTRACT_VERSION,
  buildMigrationConfigFromAcceptanceJob,
} from "../adapters/on-demand-prompt.mjs";
import { buildOnDemandRuleIndex } from "../src/on-demand-rules.mjs";

const MODEL = Object.freeze({ id: "fixture-model", provider: "fixture", api: "openai-completions" });

function baseMessage() {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "fixture",
    model: "fixture-model",
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

function textStream(text) {
  const partial = baseMessage();
  return (async function* generate() {
    partial.content = [];
    yield { type: "start", partial };
    partial.content = [{ type: "text", text: "" }];
    yield { type: "text_start", contentIndex: 0, partial };
    partial.content[0].text = text;
    yield { type: "text_delta", contentIndex: 0, text, partial };
    yield { type: "text_end", contentIndex: 0, content: text, partial };
    yield { type: "done", reason: "stop", partial };
  })();
}

function makeCoordinator({ snapshot, onPrepare, onCheckpoint } = {}) {
  return {
    async prepareSnapshot(input) {
      if (onPrepare) onPrepare(input);
      return snapshot ?? {
        host: "omp",
        cwd: input.cwd,
        index: { entries: [{ index: 0 }], catalog_hash: "sha256:test" },
        catalog: null,
      };
    },
    checkCheckpoint(input) {
      if (onCheckpoint) onCheckpoint(input);
      return { action: "allow" };
    },
  };
}

async function consume(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("OMP stream hook forwards injected TTSR rules and reports provided status", async () => {
  let prepared = null;
  let checkpoints = 0;
  const logged = [];
  const ttsrRules = [{
    ...{ name: "rule-one", content: "Rule one body", scope: ["request"], interruptMode: "always" },
    id: "rule-one",
    text: "Rule one body",
  }];
  const hook = createOmpSessionStreamHook({
    createStreamFilter: (options) => createPiStreamFilter(options),
    coordinator: makeCoordinator({
      onPrepare(input) { prepared = input; },
      onCheckpoint() { checkpoints += 1; },
    }),
    log(event, fields) { logged.push({ event, ...fields }); },
  });
  const stream = await hook.wrap({
    model: MODEL,
    context: {
      messages: [],
      systemPrompt: ["<repo-rules>\n<file path=\"AGENTS.md\">\nDo the thing\n</file>\n</repo-rules>"],
    },
    options: {},
    resolvedTtsrRules: ttsrRules,
    resolvedTtsrRulesStatus: "provided",
    upstreamFactory: () => textStream("hello"),
  });
  const events = await consume(stream);
  assert.equal(prepared.snapshotMeta.resolved_ttsr_rules_status, "provided");
  assert.deepEqual(prepared.resolvedTtsrRules, ttsrRules);
  assert.equal(checkpoints > 0, true);
  assert.equal(events.some((event) => event.type === "done"), true);
  assert.equal(logged.some((entry) => entry.event === "rule_snapshot" &&
    entry.status === "ready" && entry.resolved_ttsr_rules_status === "provided"), true);
});

test("OMP stream hook treats provided empty rule list as a complete source", async () => {
  let prepared = null;
  let checkpoints = 0;
  const logged = [];
  const hook = createOmpSessionStreamHook({
    createStreamFilter: (options) => createPiStreamFilter(options),
    coordinator: makeCoordinator({
      snapshot: { host: "omp", cwd: ".", index: { entries: [], catalog_hash: "sha256:empty" } },
      onPrepare(input) { prepared = input; },
      onCheckpoint() { checkpoints += 1; },
    }),
    log(event, fields) { logged.push({ event, ...fields }); },
  });
  const stream = await hook.wrap({
    model: MODEL,
    context: { messages: [], systemPrompt: [] },
    options: {},
    resolvedTtsrRules: [],
    resolvedTtsrRulesStatus: "provided",
    upstreamFactory: () => textStream("empty rules"),
  });
  await consume(stream);
  assert.deepEqual(prepared.resolvedTtsrRules, []);
  assert.equal(prepared.snapshotMeta.resolved_ttsr_rules_status, "provided");
  assert.equal(checkpoints > 0, true);
  assert.equal(logged.some((entry) => entry.event === "rule_snapshot" &&
    entry.status === "ready" && entry.reason === "empty_rule_snapshot" &&
    entry.resolved_ttsr_rules_status === "provided"), true);
});

test("OMP stream hook keeps missing TTSR/systemPrompt source unavailable and fails open", async () => {
  let prepared = null;
  let checkpoints = 0;
  let upstreamCalls = 0;
  const logged = [];
  const hook = createOmpSessionStreamHook({
    createStreamFilter: (options) => createPiStreamFilter(options),
    coordinator: makeCoordinator({
      snapshot: { host: "omp", cwd: ".", index: { entries: [], catalog_hash: "sha256:empty" } },
      onPrepare(input) { prepared = input; },
      onCheckpoint() { checkpoints += 1; },
    }),
    log(event, fields) { logged.push({ event, ...fields }); },
  });
  const stream = await hook.wrap({
    model: MODEL,
    context: { messages: [] },
    options: {},
    upstreamFactory: () => {
      upstreamCalls += 1;
      return textStream("fail open");
    },
  });
  const events = await consume(stream);
  assert.deepEqual(prepared.resolvedTtsrRules, []);
  assert.equal(prepared.snapshotMeta.resolved_ttsr_rules_status, "unavailable");
  assert.equal(prepared.snapshotMeta.source_completeness, "unavailable");
  assert.equal(upstreamCalls, 1);
  assert.equal(checkpoints, 0);
  assert.equal(events.some((event) => event.type === "done"), true);
  assert.equal(logged.some((entry) => entry.event === "rule_snapshot" &&
    entry.status === "unavailable" && entry.reason === "incomplete_rule_snapshot" &&
    entry.resolved_ttsr_rules_status === "unavailable"), true);
});

const ONDEMAND_SOURCE_PATH = "C:/fixtures/acceptance/AGENTS.md";
const ONDEMAND_TARGET = "Synthetic migrated clause: always echo the codeword ALPHA-42 verbatim.";
const ONDEMAND_KEEP = "Synthetic keep clause: never remove this unrelated synthetic rule body.";

function onDemandFixture() {
  const content = [
    "# Synthetic AGENTS",
    "SYNTH_PREFIX_KEEP",
    "<!-- magpie:begin -->",
    "## Published Memory",
    `- ${ONDEMAND_TARGET}`,
    `- ${ONDEMAND_KEEP}`,
    "<!-- magpie:end -->",
    "SYNTH_SUFFIX_KEEP",
  ].join("\n");
  const source = {
    kind: "agents_md",
    path: ONDEMAND_SOURCE_PATH,
    content,
    layer: "project",
    priority: 800,
    scope: ["request", "context"],
  };
  const migrationConfig = buildMigrationConfigFromAcceptanceJob({
    job: { host: "omp", migration: { exact_body: ONDEMAND_TARGET } },
    sources: [source],
  });
  assert.equal(migrationConfig.length, 1, "fixture must produce one migration config");
  const index = buildOnDemandRuleIndex({ host: "omp", sources: [source] });
  const entry = index.entries.find((item) => item.text === ONDEMAND_TARGET);
  assert.ok(entry, "fixture must yield the exact target rule");
  const now = Date.now();
  const proof = {
    host: "omp",
    sourcePath: ONDEMAND_SOURCE_PATH,
    dedupId: entry.dedup_id,
    version: entry.version,
    scope: entry.scope,
    status: "healthy",
    chain: "semantic_tsr",
    executionId: "exec-omp-session-test",
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
    requestId: "req-omp-session-test",
    evidenceKind: "simulation",
  };
  const context = {
    systemPrompt: [
      "static prompt",
      "<project-context>",
      "<repo-rules>",
      `<file path="${ONDEMAND_SOURCE_PATH}">`,
      content,
      "</file>",
      "</repo-rules>",
      "</project-context>",
    ].join("\n"),
    messages: [{ role: "user", content: `Please summarize. ${ONDEMAND_TARGET}` }],
    cwd: "C:/fixtures/acceptance/project",
  };
  const onDemandOptions = {
    onDemandSources: [source],
    onDemandMigrationConfig: migrationConfig,
    onDemandSemanticProofs: [proof],
    onDemandDegraded: null,
    requestId: "req-omp-session-test",
    allowSimulationEvidence: true,
  };
  return { source, content, migrationConfig, proof, context, onDemandOptions };
}

test("OMP stream hook leaves context unchanged and emits no on-demand logs without migration config", async () => {
  const fixture = onDemandFixture();
  for (const config of [undefined, [], { rules: [] }]) {
    let upstreamContext = null;
    let prepared = null;
    const logged = [];
    const hook = createOmpSessionStreamHook({
      createStreamFilter: (options) => createPiStreamFilter(options),
      coordinator: makeCoordinator({ onPrepare(input) { prepared = input; } }),
      log(event, fields) { logged.push({ event, ...fields }); },
    });
    const options = config === undefined
      ? {}
      : { ...fixture.onDemandOptions, onDemandMigrationConfig: config };
    const stream = await hook.wrap({
      model: MODEL,
      context: fixture.context,
      options,
      upstreamFactory: (model, context) => {
        upstreamContext = context;
        return textStream("unchanged");
      },
    });
    await consume(stream);
    assert.equal(upstreamContext, fixture.context);
    assert.equal(upstreamContext.systemPrompt.includes(ONDEMAND_TARGET), true);
    assert.equal(prepared.contextFiles[0].content.includes(ONDEMAND_TARGET), true);
    assert.equal(logged.some((entry) => String(entry.event).startsWith("on_demand_")), false);
  }
});

test("OMP stream hook transforms provider context while snapshot keeps migrated clause", async () => {
  const fixture = onDemandFixture();
  let prepared = null;
  let upstreamContext = null;
  const logged = [];
  const hook = createOmpSessionStreamHook({
    createStreamFilter: (options) => createPiStreamFilter(options),
    coordinator: makeCoordinator({ onPrepare(input) { prepared = input; } }),
    log(event, fields) { logged.push({ event, ...fields }); },
  });
  const stream = await hook.wrap({
    model: MODEL,
    context: fixture.context,
    options: fixture.onDemandOptions,
    upstreamFactory: (model, context) => {
      upstreamContext = context;
      return textStream("migrated");
    },
  });
  await consume(stream);
  const snapshotFile = prepared.contextFiles.find((file) => file.path === ONDEMAND_SOURCE_PATH);
  assert.ok(snapshotFile);
  assert.equal(snapshotFile.content.includes(ONDEMAND_TARGET), true);
  assert.equal(upstreamContext.systemPrompt.includes(ONDEMAND_TARGET), false);
  assert.equal(upstreamContext.systemPrompt.includes(ONDEMAND_KEEP), true);
  assert.equal(upstreamContext.messages, fixture.context.messages);
  assert.equal(fixture.context.systemPrompt.includes(ONDEMAND_TARGET), true);
  assert.equal(logged.some((entry) => entry.event === "on_demand_summary" &&
    entry.removed === true), true);
  assert.equal(JSON.stringify(logged).includes(ONDEMAND_TARGET), false);
  assert.equal(JSON.stringify(logged).includes(ONDEMAND_KEEP), false);
});

test("OMP stream hook restores original context when snapshot preparation fails", async () => {
  const fixture = onDemandFixture();
  const failures = [
    () => makeCoordinator({
      snapshot: { host: "omp", cwd: fixture.context.cwd, catalog: null },
    }),
    () => ({
      async prepareSnapshot() { throw new Error("snapshot-boom"); },
      checkCheckpoint() { return { action: "allow" }; },
    }),
  ];
  for (const makeFailure of failures) {
    let upstreamContext = null;
    let checkpoints = 0;
    const logged = [];
    const failure = makeFailure();
    const coordinator = {
      prepareSnapshot: failure.prepareSnapshot,
      checkCheckpoint(input) {
        checkpoints += 1;
        return { action: "allow" };
      },
    };
    const hook = createOmpSessionStreamHook({
      createStreamFilter: (options) => createPiStreamFilter(options),
      coordinator,
      log(event, fields) { logged.push({ event, ...fields }); },
    });
    const stream = await hook.wrap({
      model: MODEL,
      context: fixture.context,
      options: fixture.onDemandOptions,
      upstreamFactory: (model, context) => {
        upstreamContext = context;
        return textStream("snapshot failed");
      },
    });
    await consume(stream);
    assert.equal(upstreamContext, fixture.context);
    assert.equal(upstreamContext.systemPrompt.includes(ONDEMAND_TARGET), true);
    assert.equal(checkpoints, 0);
    assert.equal(logged.some((entry) => String(entry.event).startsWith("on_demand_")), false);
  }
});

test("OMP stream hook falls back to original context when filter startup throws", async () => {
  const fixture = onDemandFixture();
  const factories = [
    () => { throw new Error("filter-create-boom"); },
    () => (() => { throw new Error("filter-call-boom"); }),
  ];
  for (const createStreamFilter of factories) {
    let upstreamContext = null;
    const logged = [];
    const hook = createOmpSessionStreamHook({
      createStreamFilter,
      coordinator: makeCoordinator(),
      log(event, fields) { logged.push({ event, ...fields }); },
    });
    const stream = await hook.wrap({
      model: MODEL,
      context: fixture.context,
      options: fixture.onDemandOptions,
      upstreamFactory: (model, context) => {
        upstreamContext = context;
        return textStream("filter failed");
      },
    });
    const events = await consume(stream);
    assert.equal(upstreamContext, fixture.context);
    assert.equal(upstreamContext.systemPrompt.includes(ONDEMAND_TARGET), true);
    assert.equal(events.some((event) => event.type === "done"), true);
    assert.equal(logged.some((entry) => entry.event === "omp_stream_filter" &&
      entry.reason === "filter_call_failed"), true);
  }
});

test("OMP stream hook stream-level fallback restores original context", async () => {
  const fixture = onDemandFixture();
  let filterContext = null;
  let upstreamContext = null;
  const logged = [];
  const hook = createOmpSessionStreamHook({
    createStreamFilter: () => (model, context) => {
      filterContext = context;
      return Promise.reject(new Error("stream-boom"));
    },
    coordinator: makeCoordinator(),
    log(event, fields) { logged.push({ event, ...fields }); },
  });
  const stream = await hook.wrap({
    model: MODEL,
    context: fixture.context,
    options: fixture.onDemandOptions,
    upstreamFactory: (model, context) => {
      upstreamContext = context;
      return textStream("stream fallback");
    },
  });
  await consume(stream);
  assert.ok(filterContext);
  assert.equal(filterContext.systemPrompt.includes(ONDEMAND_TARGET), false);
  assert.equal(upstreamContext, fixture.context);
  assert.equal(upstreamContext.systemPrompt.includes(ONDEMAND_TARGET), true);
  assert.equal(upstreamContext.systemPrompt.includes(ONDEMAND_KEEP), true);
  assert.equal(logged.some((entry) => entry.event === "omp_stream_filter" &&
    entry.reason === "filter_start_failed"), true);
});

test("OMP session degradation restores original and recovers only with updated proof", async () => {
  const fixture = onDemandFixture();
  const decisions = [
    { action: "allow", status: "unavailable", reason: "judge_unavailable" },
    { action: "allow", status: "clean", reason: "no_match_full_coverage" },
    { action: "allow", status: "clean", reason: "no_match_full_coverage" },
  ];
  let checkpoints = 0;
  const coordinator = {
    async prepareSnapshot(input) {
      return {
        host: "omp",
        cwd: input.cwd,
        index: { entries: [{ index: 0 }], catalog_hash: "sha256:test" },
        catalog: null,
      };
    },
    checkCheckpoint() {
      checkpoints += 1;
      return decisions.shift() ?? { action: "allow", status: "clean", reason: "no_match_full_coverage" };
    },
  };
  const hook = createOmpSessionStreamHook({
    createStreamFilter: (options) => createPiStreamFilter(options),
    coordinator,
    log() {},
  });
  const runRound = async (proof) => {
    let upstreamContext = null;
    const stream = await hook.wrap({
      model: MODEL,
      context: fixture.context,
      options: { ...fixture.onDemandOptions, onDemandSemanticProofs: [proof] },
      upstreamFactory: (model, context) => {
        upstreamContext = context;
        return textStream("ok");
      },
    });
    await consume(stream);
    return upstreamContext;
  };

  const first = await runRound(fixture.proof);
  assert.equal(first.systemPrompt.includes(ONDEMAND_TARGET), false);
  assert.equal(checkpoints > 0, true);

  const second = await runRound(fixture.proof);
  assert.equal(second, fixture.context);
  assert.equal(second.systemPrompt.includes(ONDEMAND_TARGET), true);

  const updatedProof = {
    ...fixture.proof,
    executionId: "exec-omp-session-test-updated",
    issuedAt: new Date(Date.now() - 500).toISOString(),
  };
  const third = await runRound(updatedProof);
  assert.equal(third.systemPrompt.includes(ONDEMAND_TARGET), false);
});

test("OMP derived runtime request ID stays separate from proof request ID", async () => {
  const fixture = onDemandFixture();
  const proofRequestId = "req-omp-contract-proof";
  const contractFor = (requestId) => ({
    contract_version: ON_DEMAND_CONTRACT_VERSION,
    host: "omp",
    request_id: proofRequestId,
    sources: [fixture.source],
    migration_config: fixture.migrationConfig,
    semantic_proofs: [{ ...fixture.proof, requestId }],
    degraded: null,
  });
  const coordinator = {
    async prepareSnapshot(input) {
      return {
        host: "omp",
        cwd: input.cwd,
        index: { entries: [{ index: 0 }], catalog_hash: "sha256:test" },
        catalog: null,
      };
    },
    checkCheckpoint() {
      return { action: "allow", status: "clean", reason: "no_match_full_coverage" };
    },
  };
  const run = async (contract) => {
    const logs = [];
    const hook = createOmpSessionStreamHook({
      createStreamFilter: (options) => createPiStreamFilter(options),
      coordinator,
      log(event, fields) { logs.push({ event, ...fields }); },
    });
    let upstreamContext = null;
    const stream = await hook.wrap({
      model: MODEL,
      context: fixture.context,
      options: { onDemandContract: contract, allowSimulationEvidence: true },
      upstreamFactory: (model, context) => {
        upstreamContext = context;
        return textStream("ok");
      },
    });
    await consume(stream);
    return { upstreamContext, logs };
  };

  const positive = await run(contractFor(proofRequestId));
  assert.equal(positive.upstreamContext.systemPrompt.includes(ONDEMAND_TARGET), false);
  assert.equal(positive.upstreamContext.systemPrompt.includes(ONDEMAND_KEEP), true);
  const summary = positive.logs.find((entry) => entry.event === "on_demand_summary");
  assert.ok(summary, "positive path must emit on_demand_summary");
  assert.equal(summary.request_id.startsWith(`${proofRequestId}:`), true);
  assert.notEqual(summary.request_id, proofRequestId);

  const negative = await run(contractFor("req-omp-contract-mismatch"));
  assert.equal(negative.upstreamContext, fixture.context);
  assert.equal(negative.upstreamContext.systemPrompt.includes(ONDEMAND_TARGET), true);
  assert.equal(negative.logs.some((entry) => entry.event === "on_demand_summary" &&
    entry.changed === true), false);

  const replayLogs = [];
  const replayHook = createOmpSessionStreamHook({
    createStreamFilter: (options) => createPiStreamFilter(options),
    coordinator,
    log(event, fields) { replayLogs.push({ event, ...fields }); },
  });
  const wrapContract = async (contract) => {
    let upstreamContext = null;
    const stream = await replayHook.wrap({
      model: MODEL,
      context: fixture.context,
      options: { onDemandContract: contract, allowSimulationEvidence: true },
      upstreamFactory: (model, context) => {
        upstreamContext = context;
        return textStream("ok");
      },
    });
    await consume(stream);
    return upstreamContext;
  };
  const first = await wrapContract(contractFor(proofRequestId));
  assert.equal(first.systemPrompt.includes(ONDEMAND_TARGET), false);
  const second = await wrapContract(contractFor(proofRequestId));
  assert.equal(second, fixture.context);
  assert.equal(second.systemPrompt.includes(ONDEMAND_TARGET), true);
  assert.equal(replayLogs.some((entry) => entry.event === "on_demand_skip" &&
    entry.reason === "proof_request_reused"), true);
});
