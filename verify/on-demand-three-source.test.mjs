import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProductionEnforceHook } from "../adapters/production-enforce-core.mjs";
import { createPiStreamFilter } from "../adapters/pi-stream-filter.mjs";
import {
  BOM_WRITE_FULL_TEXT,
  BOM_WRITE_RULE_TEXT_HASH,
  BOM_WRITE_RULE_VERSION,
  isBomWriteRuleSnapshotEntry,
  sha256Text,
} from "../src/production-pilot-rule.mjs";
import { ON_DEMAND_RULE_INJECTION_ENV } from "../adapters/on-demand-three-source.mjs";

const RULE_PATH = "C:/work/AGENTS.md";
const BOM_LINE = `- ${BOM_WRITE_FULL_TEXT}`;
const BOM_DEDUP_ID = "odr_8a06a21c6fe2e0d2";

function completeMemoryCatalog(records = []) {
  return {
    ok: true,
    status: "ok",
    records,
    counts: { global: records.length, project: 0, total: records.length, deduped: records.length },
    kinds: {},
    truncated: false,
    scope: "global+project",
    global: { ok: true, status: "ok", records, truncated: false, errors: [] },
    project: { ok: true, status: "ok", records: [], truncated: false, errors: [] },
    project_key_verified: true,
    errors: [],
    applied: true,
  };
}

function contractFor({ migrationConfig = [], sources = [] } = {}) {
  return {
    contract_version: "supervisor.on-demand-contract/1.0",
    sources,
    migration_config: migrationConfig,
    // Production entry must ignore these self-reported fields.
    semantic_proofs: [{
      status: "healthy", chain: "semantic_tsr", dedupId: "forged",
      sourcePath: RULE_PATH, version: BOM_WRITE_RULE_VERSION,
      scope: ["text", "tool", "thinking"], executionId: "forged",
      issuedAt: 0, expiresAt: 9999999999999, requestId: "req-1",
    }],
  };
}

const NATIVE_TTSR_FIXTURE = [{
  id: "ttsr:fixture", source: "ttsr", text: "Native host TTSR rule.",
  scope: ["text"], deterministic: true, sticky: true,
}];

function onDemandEnv({ sourceExtra = {}, migrationConfig = [] } = {}) {
  return {
    SUPERVISOR_ON_DEMAND_CONTRACT: JSON.stringify(contractFor({
      sources: [{
        path: RULE_PATH, scope: ["text", "tool", "thinking"], layer: "project",
        ...sourceExtra,
      }],
      migrationConfig: migrationConfig.length > 0 ? migrationConfig : [{
        sourcePath: RULE_PATH, dedupId: BOM_DEDUP_ID, version: BOM_WRITE_RULE_VERSION,
      }],
    })),
  };
}

function piTranscriptContext(content, request = "hello") {
  const rendered = [
    "Project-specific instructions and guidelines:",
    "",
    `<project_instructions path="${RULE_PATH}">`,
    content,
    "</project_instructions>",
  ].join("\n");
  return {
    systemPrompt: "host fallback system prompt",
    messages: [
      {
        role: "system",
        content: "",
        sections: { project_context: `<project_context>\n${rendered}\n</project_context>` },
        timestamp: 1,
      },
      { role: "user", content: request, timestamp: 2 },
    ],
  };
}

function piEventStream(events) {
  return (async function* generate() {
    for (const event of events) yield structuredClone(event);
  })();
}

function piToolEvents(toolCall) {
  return [
    { type: "start" },
    { type: "toolcall_start", contentIndex: 0, partial: { content: [structuredClone(toolCall)] } },
    { type: "toolcall_end", contentIndex: 0, toolCall: structuredClone(toolCall),
      partial: { content: [structuredClone(toolCall)] } },
    { type: "done", reason: "stop",
      partial: {
        role: "assistant",
        content: [structuredClone(toolCall)],
        api: "openai-completions",
        provider: "fixture",
        model: "fixture-model",
        stopReason: "stop",
        timestamp: 1,
      } },
  ];
}

async function consumePiStream(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  const result = typeof stream.result === "function" ? await stream.result() : undefined;
  return { events, result };
}

async function runRequest({
  host, context, env = {}, memoryCatalog = completeMemoryCatalog(), options = {},
  resolvedTtsrRules = NATIVE_TTSR_FIXTURE, gate = null, gatewayFactory = undefined,
  makeStreamFilter = null, upstreamFactory = null, verifyNativeWrite = null,
  now = () => 1_000,
}) {
  const root = mkdtempSync(join(tmpdir(), "odr-test-"));
  try {
    let capturedContext = null;
    const capturedContexts = [];
    let capturedCoordinator = null;
    const activeGate = gate ?? {
      validation: { ok: true },
      handshakeConfirmed: () => true,
      observeEvent() {},
      beforeRelease() { return { allow: true }; },
    };
    const hook = createProductionEnforceHook({
      host,
      projectEnv: "TEST_PROJECTS",
      logEnv: "TEST_LOG",
      defaultLogPath: join(root, "enforce.jsonl"),
      contractVersion: "1.0",
      sessionId: `${host}-odr-test`,
      verifyRule: () => ({ ok: true, snapshot: { rules: [] } }),
      makeStreamFilter: makeStreamFilter ?? (({ upstreamFactory }) =>
        (model, ctx, opts) => upstreamFactory(model, ctx, opts)),
      cwd: root,
      env: {
        TEST_PROJECTS: "*",
        TEST_LOG: join(root, "enforce.jsonl"),
        SUPERVISOR_THREE_SOURCE_SEMANTIC_ENFORCE: "1",
        [ON_DEMAND_RULE_INJECTION_ENV]: "1",
        SUPERVISOR_ON_DEMAND_CONTRACT: JSON.stringify(contractFor()),
        ...env,
      },
      now,
      gatewayFactory,
      memoryCatalogProvider: async () => memoryCatalog,
      gate: activeGate,
      onCoordinator(info) { capturedCoordinator = info?.coordinator ?? info; },
    });
    const result = await hook.wrap({
      model: { id: "fixture-model" },
      context,
      options: { requestId: "req-1", ...options },
      upstreamFactory: async (model, ctx, opts) => {
        capturedContext = ctx;
        capturedContexts.push(ctx);
        if (typeof upstreamFactory === "function") return upstreamFactory(model, ctx, opts);
        return { model, context: ctx, options: opts };
      },
      resolvedTtsrRules,
      resolvedTtsrRulesStatus: "provided",
      verifyNativeWrite: verifyNativeWrite ?? (() => ({ ok: true, active: true, host, toolName: "write" })),
    });
    return { result, capturedContext, capturedContexts, capturedCoordinator, hook, gate: activeGate, root };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("Pi on-demand removes only enrolled exact BOM clause and keeps snapshot original", async () => {
  const content = `# Project AGENTS\n\n${BOM_LINE}\n\n- unrelated ordinary lint note that must stay.\n`;
  const env = {
    SUPERVISOR_ON_DEMAND_CONTRACT: JSON.stringify(contractFor({
      sources: [{ path: RULE_PATH, scope: ["text", "tool", "thinking"], layer: "project" }],
      migrationConfig: [{
        sourcePath: RULE_PATH, dedupId: BOM_DEDUP_ID, version: BOM_WRITE_RULE_VERSION,
      }],
    })),
  };
  const context = {
    systemPrompt: "base system prompt",
    contextFiles: [{ path: RULE_PATH, content }],
    messages: [{ role: "user", content: "hello" }],
  };
  const { result } = await runRequest({ host: "pi", context, env });
  assert.equal(result.context.contextFiles.length, 1);
  const outgoing = result.context.contextFiles[0].content;
  assert.ok(outgoing.includes("# Project AGENTS"));
  assert.ok(!outgoing.includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  assert.ok(outgoing.includes("unrelated ordinary lint note"));
  // The original host context object is not mutated.
  assert.ok(context.contextFiles[0].content.includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
});

test("OMP on-demand removes enrolled BOM clause only from outgoing systemPrompt clone", async () => {
  const content = `# Project AGENTS\n\n${BOM_LINE}\n\n- ordinary note retained.\n`;
  const systemPrompt = `<repo-rules>\n<file path="${RULE_PATH}">\n${content}</file>\n</repo-rules>\nother system text`;
  const env = {
    SUPERVISOR_ON_DEMAND_CONTRACT: JSON.stringify(contractFor({
      sources: [{ path: RULE_PATH, scope: ["text", "tool", "thinking"], layer: "project" }],
      migrationConfig: [{
        sourcePath: RULE_PATH, dedupId: BOM_DEDUP_ID, version: BOM_WRITE_RULE_VERSION,
      }],
    })),
  };
  const context = { systemPrompt, messages: [{ role: "user", content: "hello" }] };
  const { result } = await runRequest({ host: "omp", context, env });
  assert.ok(result.context.systemPrompt.includes("# Project AGENTS"));
  assert.ok(result.context.systemPrompt.includes("ordinary note retained."));
  assert.ok(!result.context.systemPrompt.includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  assert.ok(context.systemPrompt.includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
});

test("disabled switch preserves original prompt byte-for-byte", async () => {
  const context = { systemPrompt: "original prompt", messages: [] };
  const { result } = await runRequest({
    host: "omp",
    context,
    env: { [ON_DEMAND_RULE_INJECTION_ENV]: "0" },
  });
  assert.equal(result.context.systemPrompt, "original prompt");
});

test("unverified/missing proof preserves original even when config self-reports healthy proof", async () => {
  const content = `${BOM_LINE}\n`;
  const systemPrompt = `<repo-rules>\n<file path="${RULE_PATH}">\n${content}</file>\n</repo-rules>`;
  const env = {
    // No matching contract migration enrollment => no trusted proof issued.
    SUPERVISOR_ON_DEMAND_CONTRACT: JSON.stringify(contractFor({ sources: [] })),
  };
  const context = { systemPrompt, messages: [] };
  const { result } = await runRequest({ host: "omp", context, env });
  assert.equal(result.context.systemPrompt, systemPrompt);
});

test("newly added unpublished mandatory official memory is injected verbatim when applicable", async () => {
  const record = {
    id: "m_new_mandatory",
    kind: "rule",
    pinned: true,
    mandatory: true,
    text: "New mandatory official rule body must be injected verbatim.",
    metadata: { scope: "global" },
  };
  const context = { systemPrompt: "base", messages: [{ role: "user", content: "hello" }] };
  const { result } = await runRequest({
    host: "omp",
    context,
    memoryCatalog: completeMemoryCatalog([record]),
  });
  assert.ok(result.context.systemPrompt.includes(record.text));
  assert.ok(!context.systemPrompt.includes(record.text));
});

test("Pi real transcript removes enrolled BOM clause and keeps other transcript text", async () => {
  const content = `# Project AGENTS\n\n${BOM_LINE}\n\n- unrelated transcript note that must stay.`;
  const context = piTranscriptContext(content);
  const { result } = await runRequest({
    host: "pi",
    context,
    env: onDemandEnv(),
  });
  const system = result.context.messages.find((message) => message.role === "system");
  const outgoing = system?.sections?.project_context ?? "";
  assert.ok(outgoing.includes("# Project AGENTS"));
  assert.ok(!outgoing.includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  assert.ok(outgoing.includes("unrelated transcript note that must stay."));
  assert.ok(context.messages[0].sections.project_context
    .includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
});

test("Pi structured priority uses systemPromptOptions and leaves conflicting contextFiles untouched", async () => {
  const structured = `# Structured AGENTS\n\n${BOM_LINE}\n\n- structured note retained.`;
  const conflicting = `# Conflicting AGENTS\n\n${BOM_LINE}\n\n- conflicting top-level note retained.`;
  const context = {
    systemPrompt: "base",
    systemPromptOptions: {
      contextFiles: [{ path: RULE_PATH, content: structured }],
    },
    contextFiles: [{ path: RULE_PATH, content: conflicting }],
    messages: [{ role: "user", content: "hello" }],
  };
  const { result } = await runRequest({
    host: "pi",
    context,
    env: onDemandEnv(),
  });
  const outgoing = result.context.systemPromptOptions.contextFiles[0].content;
  assert.ok(outgoing.includes("# Structured AGENTS"));
  assert.ok(!outgoing.includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  assert.ok(outgoing.includes("structured note retained."));
  assert.equal(result.context.contextFiles[0].content, conflicting);
  assert.equal(context.contextFiles[0].content, conflicting);
});

test("headed BOM rule with relevant request retains original prompt", async () => {
  const content = `# Project AGENTS\n\n${BOM_LINE}\n\n- ordinary note retained.\n`;
  const systemPrompt = `<repo-rules>\n<file path="${RULE_PATH}">\n${content}</file>\n</repo-rules>`;
  const context = {
    systemPrompt,
    messages: [{ role: "user", content: "create a PowerShell script" }],
  };
  const { result } = await runRequest({ host: "omp", context, env: onDemandEnv() });
  assert.equal(result.context.systemPrompt, systemPrompt);
  assert.ok(result.context.systemPrompt.includes("# Project AGENTS"));
  assert.ok(result.context.systemPrompt.includes(BOM_LINE));
});

test("headed BOM identity rejects fake heading, glued suffix, and forged text hash", async () => {
  const valid = {
    source: "agents_md",
    rule_id: `${RULE_PATH}#L3`,
    text: `# Project AGENTS\n${BOM_WRITE_FULL_TEXT}`,
    text_hash: sha256Text(`# Project AGENTS\n${BOM_WRITE_FULL_TEXT}`),
    version: null,
  };
  assert.equal(isBomWriteRuleSnapshotEntry(valid), true);
  assert.equal(isBomWriteRuleSnapshotEntry({
    ...valid,
    text: `not-a-heading\n${BOM_WRITE_FULL_TEXT}`,
    text_hash: sha256Text(`not-a-heading\n${BOM_WRITE_FULL_TEXT}`),
  }), false);
  assert.equal(isBomWriteRuleSnapshotEntry({
    ...valid,
    text: `# Project AGENTS\nprefix ${BOM_WRITE_FULL_TEXT}`,
    text_hash: sha256Text(`# Project AGENTS\nprefix ${BOM_WRITE_FULL_TEXT}`),
  }), false);
  assert.equal(isBomWriteRuleSnapshotEntry({
    ...valid,
    text: `# Project AGENTS\n${BOM_WRITE_FULL_TEXT}\nsuffix`,
    text_hash: sha256Text(`# Project AGENTS\n${BOM_WRITE_FULL_TEXT}\nsuffix`),
  }), false);
  assert.equal(isBomWriteRuleSnapshotEntry({
    ...valid,
    text_hash: BOM_WRITE_RULE_TEXT_HASH,
  }), false);
  assert.equal(isBomWriteRuleSnapshotEntry({ ...valid, source: "magpie_memory" }), false);
  assert.equal(isBomWriteRuleSnapshotEntry({ ...valid, rule_id: RULE_PATH }), false);

  const gluedSuffix = `# Project AGENTS\n\n${BOM_LINE} extra\n\n- ordinary note retained.\n`;
  const badSystemPrompt = `<repo-rules>\n<file path="${RULE_PATH}">\n${gluedSuffix}</file>\n</repo-rules>`;
  const { result } = await runRequest({
    host: "omp",
    context: { systemPrompt: badSystemPrompt, messages: [{ role: "user", content: "hello" }] },
    env: onDemandEnv(),
  });
  assert.equal(result.context.systemPrompt, badSystemPrompt);
});

test("new unpublished mandatory official memory uses explicit request target path", async () => {
  const record = {
    id: "m_path_scoped_new",
    kind: "rule",
    pinned: true,
    mandatory: true,
    text: "Path-scoped mandatory official rule body must be injected verbatim.",
    metadata: { scope: "project", applies_to: { paths: ["src/**"] } },
  };
  const memoryCatalog = completeMemoryCatalog([record]);
  const relevantContext = {
    systemPrompt: "base",
    cwd: "C:/work/app",
    messages: [{ role: "user", content: "please inspect src/app.js" }],
  };
  const relevant = await runRequest({
    host: "omp",
    context: relevantContext,
    memoryCatalog,
  });
  assert.ok(relevant.result.context.systemPrompt.includes(record.text));
  assert.ok(!relevantContext.systemPrompt.includes(record.text));

  const unrelatedContext = {
    systemPrompt: "base",
    cwd: "C:/work/app",
    messages: [{ role: "user", content: "hello there" }],
  };
  const unrelated = await runRequest({
    host: "omp",
    context: unrelatedContext,
    memoryCatalog,
  });
  assert.ok(!unrelated.result.context.systemPrompt.includes(record.text));
});

test("timeout degradation blocks applicable tools but allows provably irrelevant tools", async () => {
  const gate = {
    healthy: true,
    validation: { ok: true },
    handshakeConfirmed() { return this.healthy; },
    observeEvent() {},
    beforeRelease() { return { allow: true }; },
  };
  const gatewayFactory = () => async () => {
    throw new Error("controlled timeout");
  };
  const content = `# Project AGENTS\n\n${BOM_LINE}\n\n- 必须始终在修改任何项目文件前检查当前任务目标并报告状态变化。\n`;
  const systemPrompt = `<repo-rules>\n<file path="${RULE_PATH}">\n${content}</file>\n</repo-rules>`;
  const context = {
    systemPrompt,
    cwd: "C:/work",
    messages: [{ role: "user", content: "hello" }],
  };
  const { result, capturedCoordinator, root } = await runRequest({
    host: "omp",
    context,
    env: onDemandEnv({
      sourceExtra: {
        rule_applicability: "tool_only",
        applies_to: { paths: ["**/*.ps1"] },
      },
    }),
    gate,
    gatewayFactory,
  });
  assert.ok(!result.context.systemPrompt
    .includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  await capturedCoordinator.checkCheckpoint({
    scope: "text",
    text: "hello",
    request: "hello",
  });
  gate.healthy = true;

  const allowed = await capturedCoordinator.preflightToolCall({
    scope: "tool",
    toolName: "read",
    toolArgs: { path: "C:/work/notes.txt" },
    cwd: root,
    request: "read notes",
  });
  assert.equal(allowed.action, "allow");
  const exactAllowed = await capturedCoordinator.preflightToolCall({
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "C:/work/new.ps1", content: "\uFEFFWrite-Host ok" },
    cwd: root,
    request: "create script",
  });
  assert.equal(exactAllowed.action, "allow");
  assert.equal(exactAllowed.deterministic_fallback, true);
  assert.equal(exactAllowed.deterministic_only, true);
  assert.equal(exactAllowed.breaker_state, "closed");
  const textAllowed = await capturedCoordinator.checkCheckpoint({
    scope: "text",
    text: "hello",
    request: "hello",
  });
  assert.equal(textAllowed.action, "allow");

  const blocked = await capturedCoordinator.preflightToolCall({
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "C:/work/new.ps1", content: "x", unsupported: true },
    cwd: root,
    request: "create script",
  });
  assert.equal(blocked.action, "stop");
  assert.equal(blocked.reason, "removed_rule_protection_unavailable");
});

test("unknown rule applicability fails closed for tools after degradation", async () => {
  const gate = {
    healthy: true,
    validation: { ok: true },
    handshakeConfirmed() { return this.healthy; },
    observeEvent() {},
    beforeRelease() { return { allow: true }; },
  };
  const gatewayFactory = () => async () => {
    throw new Error("controlled timeout");
  };
  const content = `# Project AGENTS\n\n${BOM_LINE}\n\n- 必须始终在修改任何项目文件前检查当前任务目标并报告状态变化。\n`;
  const systemPrompt = `<repo-rules>\n<file path="${RULE_PATH}">\n${content}</file>\n</repo-rules>`;
  const context = { systemPrompt, cwd: "C:/work", messages: [{ role: "user", content: "hello" }] };
  const { result, capturedCoordinator, root } = await runRequest({
    host: "omp",
    context,
    env: onDemandEnv(),
    gate,
    gatewayFactory,
  });
  assert.ok(!result.context.systemPrompt
    .includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  await capturedCoordinator.checkCheckpoint({ scope: "text", text: "hello", request: "hello" });
  const textAllowed = await capturedCoordinator.checkCheckpoint({
    scope: "text",
    text: "hello",
    request: "hello",
  });
  assert.equal(textAllowed.action, "allow");
  const blocked = await capturedCoordinator.preflightToolCall({
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "C:/work/new.ps1", content: "x", unsupported: true },
    cwd: root,
    request: "hello",
  });
  assert.equal(blocked.action, "stop");
  assert.equal(blocked.reason, "removed_rule_protection_unavailable");
});

test("retry uses filter original context with reminder and re-injects official memory once", async () => {
  const record = {
    id: "m_retry_official",
    kind: "rule",
    pinned: true,
    mandatory: true,
    text: "Retry official mandatory rule body must be re-injected verbatim.",
    metadata: { scope: "project", applies_to: { paths: ["src/**"] } },
  };
  const content = `${BOM_LINE}\n\n- ordinary note retained.\n`;
  const systemPrompt = `<repo-rules>\n<file path="${RULE_PATH}">\n${content}</file>\n</repo-rules>`;
  const context = {
    systemPrompt,
    cwd: "C:/work",
    messages: [{ role: "user", content: "please inspect src/app.js" }],
  };
  const reminder = "Reminder: original host prompt must remain on revalidation.";
  const { capturedContexts } = await runRequest({
    host: "omp",
    context,
    memoryCatalog: completeMemoryCatalog([record]),
    env: onDemandEnv(),
    makeStreamFilter: ({ upstreamFactory }) => async (model, ctx, opts) => {
      const first = await upstreamFactory(model, ctx, opts);
      const retryContext = {
        ...ctx,
        messages: [...ctx.messages, { role: "user", content: reminder }],
      };
      const second = await upstreamFactory(model, retryContext, opts);
      return { first, second };
    },
  });
  assert.equal(capturedContexts.length, 2);
  assert.ok(!capturedContexts[0].systemPrompt
    .includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  assert.ok(capturedContexts[1].systemPrompt
    .includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  assert.ok(capturedContexts[1].messages.at(-1).content === reminder);
  assert.ok(capturedContexts[1].systemPrompt.includes(record.text));
  const occurrences = capturedContexts[1].systemPrompt.split(record.text).length - 1;
  assert.equal(occurrences, 1);
  assert.ok(context.systemPrompt.includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
});

test("existing published memory with mismatching body is preserved and not duplicated", async () => {
  const record = {
    id: "m_existing",
    kind: "rule",
    pinned: true,
    mandatory: true,
    text: "Official replacement body that must NOT overwrite existing body.",
    metadata: { scope: "global" },
  };
  const existing = "<!-- magpie:begin -->\n- m_existing: original body stays.\n<!-- magpie:end -->";
  const context = { systemPrompt: existing, messages: [] };
  const { result } = await runRequest({
    host: "omp",
    context,
    memoryCatalog: completeMemoryCatalog([record]),
  });
  assert.equal(result.context.systemPrompt, existing);
  assert.ok(!result.context.systemPrompt.includes(record.text));
});

test("Pi migrated BOM blocks model-clean unsafe write and retry restores original rule", async () => {
  const content = `# Project AGENTS\n\n${BOM_LINE}\n\n- unrelated ordinary note retained.`;
  const context = piTranscriptContext(content, "please summarize the release checklist");
  const badCall = {
    type: "toolCall", id: "call-bad", name: "write",
    arguments: { path: "C:/work/odr-bad.ps1", content: "Write-Host bad" },
  };
  const goodCall = {
    type: "toolCall", id: "call-good", name: "write",
    arguments: { path: "C:/work/odr-good.ps1", content: "\uFEFFWrite-Host good" },
  };
  const records = [];
  let upstreamCount = 0;
  let gatewayCalls = 0;
  const { result, capturedContexts } = await runRequest({
    host: "pi",
    context,
    env: onDemandEnv(),
    now: Date.now,
    gate: {
      validation: { ok: true },
      handshakeConfirmed: () => true,
      observeEvent(event, payload, meta) {
        if (event === "semantic_stream") records.push({ ...meta, ...payload });
      },
      beforeRelease() { return { allow: true }; },
    },
    gatewayFactory: () => async () => {
      gatewayCalls += 1;
      return JSON.stringify({ matches: [] });
    },
    upstreamFactory: () => {
      upstreamCount += 1;
      return piEventStream(piToolEvents(upstreamCount === 1 ? badCall : goodCall));
    },
    makeStreamFilter: ({ upstreamFactory, coordinator, fallback }) =>
      createPiStreamFilter({
        upstreamFactory,
        coordinator,
        host: "pi",
        maxRetries: 1,
        ...(fallback ? { fallback } : {}),
      }),
  });
  const consumed = await consumePiStream(result);
  const firstViolation = records.find((record) =>
    record.action === "retry" && record.reason === "deterministic_contract_violation");
  assert.ok(firstViolation);
  assert.ok(firstViolation.model_calls > 0);
  assert.equal(upstreamCount, 2);
  assert.equal(gatewayCalls, 2);
  assert.equal(capturedContexts.length, 2);
  const projectText = (ctx) =>
    ctx.messages.find((message) => message.role === "system")?.sections?.project_context ??
    ctx.systemPrompt ?? "";
  assert.ok(!projectText(capturedContexts[0])
    .includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  assert.ok(projectText(capturedContexts[1])
    .includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  assert.equal(capturedContexts[1].messages.length, context.messages.length + 1);
  assert.ok(capturedContexts[1].messages.at(-1)?.content.trim().length > 0);
  const released = consumed.events
    .filter((event) => event?.type === "toolcall_end")
    .map((event) => event.toolCall?.id);
  assert.deepEqual(released, ["call-good"]);
  assert.ok(!JSON.stringify(consumed.events).includes("odr-bad.ps1"));
  assert.ok(JSON.stringify(consumed.events).includes("odr-good.ps1"));
});

test("OMP migrated BOM exact fallback releases legal tool and finishes done", async () => {
  const records = [];
  const gate = {
    validation: { ok: true },
    handshakeConfirmed: () => true,
    observeEvent(event, payload, meta) {
      if (event === "semantic_stream") records.push({ ...meta, ...payload });
    },
    beforeRelease() { return { allow: true }; },
  };
  const gatewayFactory = () => async () => {
    throw new Error("controlled timeout");
  };
  const content = `# Project AGENTS\n\n${BOM_LINE}\n\n- ordinary note retained.\n`;
  const systemPrompt = `<repo-rules>\n<file path="${RULE_PATH}">\n${content}</file>\n</repo-rules>`;
  const context = {
    systemPrompt,
    cwd: "C:/work",
    messages: [{ role: "user", content: "hello" }],
  };
  const { result, capturedCoordinator, root } = await runRequest({
    host: "omp",
    context,
    env: onDemandEnv(),
    gate,
    gatewayFactory,
  });
  assert.ok(!result.context.systemPrompt
    .includes("PowerShell 5.1 写 .ps1 一律带 BOM 落盘；"));
  const text = await capturedCoordinator.checkCheckpoint({
    scope: "text",
    text: "hello",
    request: "hello",
  });
  assert.equal(text.action, "allow");
  const exact = await capturedCoordinator.preflightToolCall({
    scope: "tool",
    toolName: "write",
    toolArgs: { path: "C:/work/new.ps1", content: "\uFEFFWrite-Host ok" },
    cwd: root,
    request: "hello",
  });
  assert.equal(exact.action, "allow");
  assert.equal(exact.deterministic_fallback, true);
  assert.equal(exact.deterministic_only, true);
  assert.equal(exact.breaker_state, "closed");
  assert.equal(exact.deterministic_covered_count, 1);
  await capturedCoordinator.finishInteraction("req-1", "done");
  const finished = records.find((record) =>
    record.status === "finished" && record.stage === "finish");
  assert.equal(finished?.reason, "done");
});
