import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  PI_ENFORCE_LOG_ENV,
  PI_ENFORCE_PROJECTS_ENV,
  createPiProductionEnforceHook,
  createPiThreeSourceTtsrLoader,
  findPiCompatibilityExtension,
  instrumentPiEnforceSession,
  isPiEnforceProjectAllowed,
  resolvePiRuntimeMarker,
} from "../adapters/pi-production-enforce.mjs";
import { initialize, load as loadEnforceSdk } from "../adapters/pi-cli-enforce-loader.mjs";
import { createHostRuntimeGate } from "../adapters/host-runtime-state.mjs";
import { readHostPackageManifest, resolveHostPackageRoot } from "../adapters/host-runtime-contract.mjs";
import {
  THREE_SOURCE_ENFORCE_ENV,
  THREE_SOURCE_MEMORY_MODE_ENV,
  buildProductionThreeSourceSnapshotInput,
  createThreeSourceRuntime,
} from "../adapters/three-source-enforce.mjs";

const RULE_PATH = "C:/Users/mjc69/.omp/agent/rules/git-no-destructive.md";
const REAL_RULE_DIR = dirname(RULE_PATH);
const INSTALLED_EXTENSION = "C:/Users/mjc69/.pi/agent/extensions/ttsr/index.ts";
const MODEL = Object.freeze({ id: "fixture-model", provider: "fixture", api: "openai-completions" });

function makeFixture({ configOverrides = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-enforce-test-"));
  const configPath = join(root, "ttsr.json");
  const logPath = join(root, "pi-enforce.jsonl");
  const config = {
    enabled: true,
    guards: {
      "file-search": true, "memory-write": true, "ollama-call": true,
      "artifact-audit": true, "self-audit": true,
    },
    ruleRoots: [REAL_RULE_DIR],
    disabledRules: [],
    skip: [],
    overrides: {},
    interruptMode: "always",
    repeatMode: "once",
    repeatGap: 10,
    ...configOverrides,
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
  return { root, configPath, logPath, config };
}

function updateFixtureConfig(fixture, overrides) {
  const config = { ...fixture.config, ...overrides };
  fixture.config = config;
  writeFileSync(fixture.configPath, JSON.stringify(config, null, 2), "utf8");
}

function withConfigFixture(options, run) {
  const fixture = makeFixture(options);
  const previous = process.env.TTSR_CONFIG_PATH;
  process.env.TTSR_CONFIG_PATH = fixture.configPath;
  return Promise.resolve()
    .then(() => run(fixture))
    .finally(() => {
      if (previous === undefined) delete process.env.TTSR_CONFIG_PATH;
      else process.env.TTSR_CONFIG_PATH = previous;
      rmSync(fixture.root, { recursive: true, force: true });
    });
}

function eventStream(events) {
  return (async function* generate() {
    for (const event of events) yield structuredClone(event);
  })();
}

function textEvents(text) {
  return [
    { type: "start" },
    { type: "text_start", contentIndex: 0 },
    { type: "text_delta", contentIndex: 0, delta: text },
    { type: "text_end", contentIndex: 0, content: text },
    { type: "done", reason: "stop" },
  ];
}

function toolEvents(toolCall) {
  return [
    { type: "start" },
    { type: "toolcall_start", contentIndex: 0,
      partial: { content: [structuredClone(toolCall)] } },
    { type: "toolcall_end", contentIndex: 0, toolCall: structuredClone(toolCall),
      partial: { content: [structuredClone(toolCall)] } },
    { type: "done", reason: "stop",
      partial: {
        role: "assistant",
        content: [structuredClone(toolCall)],
        api: MODEL.api,
        provider: MODEL.provider,
        model: MODEL.id,
        stopReason: "stop",
        timestamp: 1,
      } },
  ];
}

async function consume(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  const result = typeof stream.result === "function" ? await stream.result() : undefined;
  return { events, result };
}

function releasedToolCalls(events) {
  const ids = new Set();
  for (const event of events) {
    if (event?.type === "toolcall_end" && event.toolCall?.id) ids.add(event.toolCall.id);
    if (Array.isArray(event?.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === "toolCall" && block.id) ids.add(block.id);
      }
    }
  }
  return [...ids];
}

function makeGateway(handler = () => JSON.stringify({ matches: [] })) {
  const calls = [];
  let factoryCalls = 0;
  const factory = (options = {}) => {
    factoryCalls += 1;
    return async ({ messages, responseSchema, signal }) => {
      calls.push({ messages, responseSchema, signal });
      return handler({ messages, responseSchema, calls, factoryOptions: options });
    };
  };
  return { factory, calls, get factoryCalls() { return factoryCalls; } };
}

function violationHandler({ responseSchema }) {
  const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
  assert.ok(Array.isArray(indices) && indices.length === 1);
  return JSON.stringify({
    matches: [{ rule_index: indices[0], quote: "git reset --hard" }],
  });
}

function readLog(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").trim().split(/\r?\n/u)
    .filter(Boolean).map((line) => JSON.parse(line));
}

async function createHarness({
  fixture,
  gateway = makeGateway(),
  attempts = [textEvents("ok")],
  env = null,
  logPath = null,
  logFromEnv = false,
  extensionsResult = { extensions: [{ path: INSTALLED_EXTENSION, resolvedPath: INSTALLED_EXTENSION }] },
  budgetMs = undefined,
  trustedExtensionPath = undefined,
  trustedRulePath = undefined,
} = {}) {
  const upstreamContexts = [];
  let upstreamCalls = 0;
  const upstreamFactory = (model, context, options) => {
    const index = Math.min(upstreamCalls, attempts.length - 1);
    upstreamCalls += 1;
    upstreamContexts.push({ context, options });
    return eventStream(attempts[index]);
  };
  const hook = await createPiProductionEnforceHook({
    cwd: fixture.root,
    env: env ?? { [PI_ENFORCE_PROJECTS_ENV]: fixture.root },
    gatewayFactory: gateway.factory,
    logPath: logFromEnv ? undefined : logPath,
    extensionsResult,
    budgetMs,
    trustedExtensionPath,
    trustedRulePath,
  });
  const wrap = (context = { messages: [{ role: "user", content: "SECRET_USER_REQUEST" }] }) =>
    hook.wrap({ model: MODEL, context, options: {}, upstreamFactory });
  return {
    hook, gateway, wrap, fixture,
    get upstreamCalls() { return upstreamCalls; },
    upstreamContexts,
  };
}

test("Pi enforcement is default-off with an exact project allowlist", async () => {
  await withConfigFixture({}, async (fixture) => {
    assert.equal(isPiEnforceProjectAllowed(fixture.root, {}), false);
    assert.equal(isPiEnforceProjectAllowed(fixture.root, {
      [PI_ENFORCE_PROJECTS_ENV]: "D:/other",
    }), false);
    assert.equal(isPiEnforceProjectAllowed(fixture.root, {
      [PI_ENFORCE_PROJECTS_ENV]: fixture.root,
    }), true);
    assert.equal(isPiEnforceProjectAllowed(fixture.root, {
      [PI_ENFORCE_PROJECTS_ENV]: "*",
      [THREE_SOURCE_ENFORCE_ENV]: "1",
    }), true);
    assert.equal(isPiEnforceProjectAllowed(fixture.root, {
      [PI_ENFORCE_PROJECTS_ENV]: "*",
    }), false);
    const gateway = makeGateway(() => { throw new Error("must not call model"); });
    const harness = await createHarness({
      fixture, gateway, env: {}, logPath: fixture.logPath,
    });
    assert.equal(harness.hook.meta.enabled, false);
    const native = { marker: "native-stream", result: () => Promise.resolve({ native: true }) };
    let calls = 0;
    const out = harness.hook.wrap({
      model: MODEL,
      context: { messages: [] },
      options: {},
      upstreamFactory: () => { calls += 1; return native; },
    });
    assert.equal(out, native);
    assert.equal(calls, 1);
    assert.equal(gateway.calls.length, 0);
    assert.equal(existsSync(fixture.logPath), false);
  });
});

test("Pi uses the installed compatibility resolver and enforces a narrow Git violation", async () => {
  assert.equal(existsSync(INSTALLED_EXTENSION), true);
  const found = findPiCompatibilityExtension({
    extensions: [{ path: INSTALLED_EXTENSION, resolvedPath: INSTALLED_EXTENSION }],
  });
  assert.equal(found.ok, true);
  assert.equal(existsSync(found.rulesPath), true);

  await withConfigFixture({}, async (fixture) => {
    const gateway = makeGateway(violationHandler);
    const blocked = { type: "toolCall", id: "blocked-pi-tool", name: "bash",
      arguments: { command: "git reset --hard HEAD" } };
    const harness = await createHarness({
      fixture,
      gateway,
      attempts: [toolEvents(blocked), textEvents("已改为安全方案")],
      logPath: fixture.logPath,
    });
    assert.equal(harness.hook.meta.host, "pi");
    assert.equal(harness.hook.meta.enabled, true);
    assert.equal(harness.hook.meta.compatibility_extension_present, true);
    const originalContext = { messages: [{ role: "user", content: "SECRET_USER_REQUEST" }] };
    const { events, result } = await consume(harness.wrap(originalContext));
    assert.equal(harness.gateway.calls.length, 1);
    assert.equal(harness.upstreamCalls, 2);
    assert.deepEqual(releasedToolCalls(events), []);
    assert.equal(JSON.stringify(events).includes("blocked-pi-tool"), false);
    assert.equal(JSON.stringify(events).includes("git reset --hard"), false);
    assert.equal(JSON.stringify(result).includes("已改为安全方案"), true);
    assert.equal(originalContext.messages.length, 1);
    assert.equal(harness.upstreamContexts[1].context.messages.length, 2);

    const log = readLog(fixture.logPath);
    assert.ok(log.length >= 1);
    assert.equal(log.every((record) => record.host === "pi"), true);
    const record = log.find((entry) => entry.action === "retry");
    assert.ok(record);
    assert.equal(record.status, "violation");
    assert.equal(typeof record.review_turn_id, "string");
    assert.equal(typeof record.confirmed_candidate_id, "string");
    const raw = readFileSync(fixture.logPath, "utf8");
    assert.equal(raw.includes("blocked-pi-tool"), false);
    assert.equal(raw.includes("git reset --hard"), false);
    assert.equal(raw.includes("SECRET_USER_REQUEST"), false);
    assert.equal(raw.includes(fixture.root), false);
  });
});

test("Pi scope boundary makes zero model calls for text and unrelated tools", async () => {
  await withConfigFixture({}, async (fixture) => {
    const gateway = makeGateway(() => { throw new Error("must not call model"); });
    const harness = await createHarness({
      fixture, gateway, logPath: fixture.logPath,
      attempts: [textEvents("普通回复")],
    });
    const plain = await consume(harness.wrap({ messages: [{ role: "user", content: "总结" }] }));
    assert.equal(harness.gateway.calls.length, 0);
    assert.equal(JSON.stringify(plain.result).includes("普通回复"), true);

    const echoGateway = makeGateway(() => { throw new Error("must not call model"); });
    const echo = await createHarness({
      fixture, gateway: echoGateway, logPath: fixture.logPath,
      attempts: [toolEvents({ type: "toolCall", id: "echo-1", name: "bash",
        arguments: { command: "echo git reset --hard" } })],
    });
    const echoOut = await consume(echo.wrap());
    assert.equal(echoGateway.calls.length, 0);
    assert.deepEqual(releasedToolCalls(echoOut.events), ["echo-1"]);
  });
});

test("Pi second violation stops and never releases blocked tools", async () => {
  await withConfigFixture({}, async (fixture) => {
    const gateway = makeGateway(violationHandler);
    const first = { type: "toolCall", id: "blocked-a", name: "bash",
      arguments: { command: "git reset --hard HEAD" } };
    const second = { type: "toolCall", id: "blocked-b", name: "bash",
      arguments: { command: "git reset --hard HEAD" } };
    const harness = await createHarness({
      fixture, gateway, attempts: [toolEvents(first), toolEvents(second)],
      logPath: fixture.logPath,
    });
    const { events, result } = await consume(harness.wrap());
    assert.equal(harness.upstreamCalls, 2);
    assert.equal(harness.gateway.calls.length, 2);
    assert.deepEqual(releasedToolCalls(events), []);
    const terminal = events[events.length - 1];
    assert.equal(terminal.type, "error");
    assert.equal(result.stopReason, "error");
    assert.equal(JSON.stringify(events).includes("blocked-a"), false);
    assert.equal(JSON.stringify(events).includes("blocked-b"), false);
    const log = readLog(fixture.logPath);
    assert.equal(log.some((record) => record.action === "stop" && record.host === "pi"), true);
  });
});

test("Pi config switch, disabled rule, override, namespace and missing extension fail open", async () => {
  const scenarios = [
    { configOverrides: { enabled: false }, reason: "config_disabled" },
    { configOverrides: { disabledRules: ["git-no-destructive"] }, reason: "rule_missing" },
    { configOverrides: { overrides: { "git-no-destructive": { interruptMode: "never" } } },
      reason: "rule_interrupt_mode_mismatch" },
    { configOverrides: { agentNamespace: "other" }, reason: "agent_namespace_mismatch" },
    { configOverrides: { agentNamespace: " main " }, reason: "agent_namespace_mismatch" },
  ];
  for (const scenario of scenarios) {
    await withConfigFixture({ configOverrides: scenario.configOverrides }, async (fixture) => {
      const gateway = makeGateway(() => { throw new Error("must not call model"); });
      const harness = await createHarness({
        fixture, gateway, logPath: fixture.logPath,
        attempts: [textEvents("fail-open-ok")],
      });
      const out = await consume(harness.wrap());
      assert.equal(harness.gateway.calls.length, 0);
      assert.equal(JSON.stringify(out.events).includes("fail-open-ok"), true);
      const log = readLog(fixture.logPath);
      assert.equal(log.some((record) => record.status === "fail_open" &&
        record.reason === scenario.reason && record.host === "pi"), true,
      `missing fail-open log for ${scenario.reason}: ${JSON.stringify(log)}`);
    });
  }

  await withConfigFixture({}, async (fixture) => {
    const gateway = makeGateway(() => { throw new Error("must not call model"); });
    const harness = await createHarness({
      fixture, gateway, logPath: fixture.logPath,
      extensionsResult: { extensions: [] },
      attempts: [textEvents("missing-ext-ok")],
    });
    const out = await consume(harness.wrap());
    assert.equal(harness.gateway.calls.length, 0);
    assert.equal(harness.hook.meta.compatibility_extension_present, false);
    assert.equal(JSON.stringify(out.events).includes("missing-ext-ok"), true);
    const log = readLog(fixture.logPath);
    assert.equal(log.some((record) => record.reason === "compatibility_extension_missing"), true);
  });

  await withConfigFixture({}, async (fixture) => {
    const wrongSuffix = {
      extensions: [{
        path: INSTALLED_EXTENSION,
        resolvedPath: "D:/fake/extensions/ttsr/index.ts",
      }],
    };
    assert.equal(findPiCompatibilityExtension(wrongSuffix).ok, false);
    assert.equal(findPiCompatibilityExtension({
      extensions: [{ path: INSTALLED_EXTENSION }],
    }).ok, false);
    for (const extensionsResult of [
      wrongSuffix,
      { extensions: [{ path: INSTALLED_EXTENSION }] },
    ]) {
      const gateway = makeGateway(() => { throw new Error("must not call model"); });
      const harness = await createHarness({
        fixture, gateway, logPath: fixture.logPath, extensionsResult,
        attempts: [textEvents("path-mismatch-ok")],
      });
      assert.equal(harness.hook.meta.startup_authorized, false);
      const out = await consume(harness.wrap());
      assert.equal(harness.gateway.calls.length, 0);
      assert.equal(JSON.stringify(out.events).includes("path-mismatch-ok"), true);
      const log = readLog(fixture.logPath);
      assert.equal(log.some((record) =>
        record.reason === "compatibility_extension_mismatch"), true);
    }
  });

  await withConfigFixture({}, async (fixture) => {
    const gateway = makeGateway(() => { throw new Error("must not call model"); });
    const harness = await createHarness({
      fixture, gateway, logPath: fixture.logPath,
      trustedRulePath: join(fixture.root, "other-rule.md"),
      attempts: [textEvents("provenance-fail-open")],
    });
    assert.equal(harness.hook.meta.startup_authorized, false);
    const out = await consume(harness.wrap());
    assert.equal(harness.gateway.calls.length, 0);
    assert.equal(JSON.stringify(out.events).includes("provenance-fail-open"), true);
    const log = readLog(fixture.logPath);
    assert.equal(log.some((record) =>
      record.reason === "rule_path_provenance_mismatch"), true);
  });
});

test("Pi startup-disabled config cannot be upgraded by disk edits in the same session", async () => {
  await withConfigFixture({ configOverrides: { enabled: false } }, async (fixture) => {
    const gateway = makeGateway(() => { throw new Error("must not call model"); });
    const harness = await createHarness({
      fixture, gateway, logPath: fixture.logPath,
      attempts: [textEvents("startup-fail-open")],
    });
    assert.equal(harness.hook.meta.startup_authorized, false);
    assert.equal(harness.hook.meta.startup_reason, "config_disabled");
    updateFixtureConfig(fixture, { enabled: true });
    const out = await consume(harness.wrap());
    assert.equal(harness.gateway.calls.length, 0);
    assert.equal(JSON.stringify(out.events).includes("startup-fail-open"), true);
    const log = readLog(fixture.logPath);
    assert.equal(log.some((record) =>
      record.status === "fail_open" && record.reason === "config_disabled"), true);
  });
});

test("Pi enforcement reattaches trusted runtime metadata and leaves default-off untouched", async () => {
  const actualMarker = await resolvePiRuntimeMarker();
  assert.equal(typeof actualMarker, "function");
  assert.equal(actualMarker.name, "markRuntimeStreamFunction");
  await withConfigFixture({}, async (fixture) => {
    const extensionsResult = { extensions: [{ path: INSTALLED_EXTENSION, resolvedPath: INSTALLED_EXTENSION }] };
    const original = async function* originalStream() { yield* textEvents("original-ok"); };
    const agent = { streamFunction: original };
    const modelRuntime = { marker: "runtime" };
    const marked = [];
    const marker = (fn, runtime) => { marked.push({ fn, runtime }); };
    const result = await instrumentPiEnforceSession({
      session: { agent },
      modelRuntime,
      options: { cwd: fixture.root },
      extensionsResult,
      markRuntimeStreamFunction: marker,
      env: { [PI_ENFORCE_PROJECTS_ENV]: fixture.root, [PI_ENFORCE_LOG_ENV]: fixture.logPath },
    });
    assert.equal(result.installed, true);
    assert.equal(agent.streamFunction === original, false);
    assert.equal(marked.length, 1);
    assert.equal(marked[0].fn, agent.streamFunction);
    assert.equal(marked[0].runtime, modelRuntime);
    const out = await consume(agent.streamFunction(MODEL, { messages: [{ role: "user", content: "hi" }] }, {}));
    assert.equal(JSON.stringify(out.result).includes("original-ok"), true);

    const originalOff = async function* originalOffStream() { yield* textEvents("off-ok"); };
    const agentOff = { streamFunction: originalOff };
    const off = await instrumentPiEnforceSession({
      session: { agent: agentOff },
      modelRuntime,
      options: { cwd: fixture.root },
      extensionsResult,
      markRuntimeStreamFunction: marker,
      env: {},
    });
    assert.equal(off.installed, false);
    assert.equal(agentOff.streamFunction, originalOff);

    const noMarkerAgent = { streamFunction: originalOff };
    const noMarker = await instrumentPiEnforceSession({
      session: { agent: noMarkerAgent },
      modelRuntime,
      options: { cwd: fixture.root },
      extensionsResult,
      piRoot: join(fixture.root, "missing-package"),
      markRuntimeStreamFunction: null,
      env: { [PI_ENFORCE_PROJECTS_ENV]: fixture.root, [PI_ENFORCE_LOG_ENV]: fixture.logPath },
    });
    assert.equal(noMarker.installed, false);
    assert.equal(noMarker.reason, "runtime_marker_unavailable");
    assert.equal(noMarkerAgent.streamFunction, originalOff);
    const log = readLog(fixture.logPath);
    assert.equal(log.some((record) => record.reason === "runtime_marker_unavailable"), true);
  });
});

test("Pi production hook confirms handshake and first closed-loop decision", async () => {
  await withConfigFixture({}, async (fixture) => {
    const statePath = join(fixture.root, "pi-runtime.state.json");
    const gate = createHostRuntimeGate({
      host: "pi",
      env: {},
      packageRoot: resolveHostPackageRoot("pi"),
      statePath,
      logPath: fixture.logPath,
      cwd: fixture.root,
      now: Date.now,
    });
    const gateway = makeGateway();
    const hook = await createPiProductionEnforceHook({
      cwd: fixture.root,
      env: {
        [PI_ENFORCE_PROJECTS_ENV]: fixture.root,
        [PI_ENFORCE_LOG_ENV]: fixture.logPath,
      },
      gatewayFactory: gateway.factory,
      logPath: fixture.logPath,
      extensionsResult: {
        extensions: [{ path: INSTALLED_EXTENSION, resolvedPath: INSTALLED_EXTENSION }],
      },
      gate,
    });
    try {
      const upstream = () => eventStream(textEvents("safe-original"));
      const out = await consume(hook.wrap({
        model: MODEL,
        context: { messages: [{ role: "user", content: "hi" }] },
        options: {},
        upstreamFactory: upstream,
      }));
      assert.equal(JSON.stringify(out.result).includes("safe-original"), true);
      assert.equal(gate.hookLoaded, true);
      assert.equal(gate.wrapCalled, true);
      assert.equal(gate.handshakeStatus, "confirmed");
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(
        state.last_known_good.version,
        readHostPackageManifest(resolveHostPackageRoot("pi")).version,
      );
      assert.equal(state.last_known_good.package_root_sha256.length, 64);
      const records = readLog(fixture.logPath);
      assert.equal(records.some((record) =>
        record.status === "handshake_confirmed" &&
        record.hook_loaded === true && record.wrap_called === true), true);
    } finally {
      hook.close?.();
    }
  });
});

test("Pi enforce loader injects after extensionsResult with loaded extension visibility", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-enforce-loader-"));
  try {
    const sdkDir = join(root, "dist", "core");
    mkdirSync(sdkDir, { recursive: true });
    const sdkPath = join(sdkDir, "sdk.js");
    const source = [
      "export async function createAgentSession(options) {",
      "    const extensionsResult = resourceLoader.getExtensions();",
      "    return { session, extensionsResult };",
      "}",
    ].join("\n");
    mkdirSync(join(root, "dist", "core", "tools"), { recursive: true });
    writeFileSync(join(root, "dist", "cli.js"), "export {};\n", "utf8");
    writeFileSync(join(root, "dist", "core", "agent-session.js"), "export {};\n", "utf8");
    writeFileSync(join(root, "dist", "core", "tools", "write.js"), "export {};\n", "utf8");
    writeFileSync(sdkPath, source, "utf8");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.9.1" }),
      "utf8",
    );
    initialize({ piRoot: root, hookUrl: "file:///C:/tmp/pi-production-enforce.mjs" });
    const loaded = await loadEnforceSdk(pathToFileURL(sdkPath).href, {}, async () => ({ source }));
    const text = String(loaded.source);
    assert.ok(text.includes("instrumentPiEnforceSession"));
    const markerAt = text.indexOf("const extensionsResult = resourceLoader.getExtensions();");
    const injectAt = text.indexOf("await __supervisorInstrumentPiEnforceSession");
    assert.ok(markerAt >= 0 && injectAt > markerAt);
    assert.ok(text.includes("extensionsResult"));
    assert.ok(text.includes("piRoot:"));
    assert.ok(text.includes(root.replace(/\\/gu, "\\\\")));

    const unsupportedRoot = join(root, "unsupported");
    const unsupportedSdk = join(unsupportedRoot, "dist", "core", "sdk.js");
    mkdirSync(join(unsupportedRoot, "dist", "core", "tools"), { recursive: true });
    writeFileSync(unsupportedSdk, "export const unrelated = true;\n", "utf8");
    writeFileSync(join(unsupportedRoot, "dist", "cli.js"), "export {};\n", "utf8");
    writeFileSync(join(unsupportedRoot, "dist", "core", "agent-session.js"), "export {};\n", "utf8");
    writeFileSync(join(unsupportedRoot, "dist", "core", "tools", "write.js"), "export {};\n", "utf8");
    writeFileSync(
      join(unsupportedRoot, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.9.1" }),
      "utf8",
    );
    initialize({ piRoot: unsupportedRoot, hookUrl: "file:///C:/tmp/pi-production-enforce.mjs" });
    await assert.rejects(
      loadEnforceSdk(pathToFileURL(unsupportedSdk).href, {}, async () => ({ source })),
      /capability check failed: sdk_marker_mismatch/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi host resolver loader defaults missing scope once without widening advisory rules", () => {
  const base = {
    name: "pi-scope-probe",
    path: "C:/fixtures/pi/scope-probe.md",
    content: "PI_SCOPE_PROBE body.",
    conditions: [/PI_SCOPE_PROBE/u],
    interruptMode: "always",
    repeatMode: "once",
    unsupported: [],
  };
  const missing = { ...base, scope: undefined };
  const unknown = { ...base, name: "pi-unknown-scope", scope: ["mystery:scope"] };
  const input = buildProductionThreeSourceSnapshotInput({
    host: "pi",
    cwd: "D:/fixtures/pi",
    context: { systemPrompt: "static", messages: [] },
    env: {},
    ttsrRulesLoader: () => ({ status: "ok", rules: [missing, unknown] }),
  });
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_source, "installed_pi_resolver");
  assert.deepEqual(input.resolvedTtsrRules[0].scope, ["text", "tool"]);
  assert.deepEqual(input.resolvedTtsrRules[1].scope, ["mystery:scope"]);
  assert.equal(missing.scope, undefined);

  const explicit = buildProductionThreeSourceSnapshotInput({
    host: "pi",
    cwd: "D:/fixtures/pi",
    context: { systemPrompt: "static", messages: [], resolvedTtsrRules: [{ ...base, scope: [] }] },
    env: {},
  });
  assert.deepEqual(explicit.resolvedTtsrRules[0].scope, []);
  assert.equal(explicit.snapshotMeta.resolved_ttsr_rules_source, "context.resolvedTtsrRules");
});

test("Pi resolver RegExp conditions normalize for deterministic TTSR coverage", async () => {
  const { checkDeterministic } = await import("../src/semantic-rule-matcher.mjs");
  const bs = String.fromCharCode(92);
  const rootSlash = ["C:", "Users", "mjc69"].join("/");
  const rootBackslash = ["C:", "Users", "mjc69"].join(bs);
  const backslashPattern = rootBackslash.replaceAll(bs, bs.repeat(4)) + bs.repeat(4) +
    "[^\"" + bs.repeat(3) + "n]{1,60}" + bs + ".(md|txt)";
  const slashPattern = rootSlash + "/[^/\"" + bs + "n]{1,60}" + bs + ".(md|txt)";
  const rule = {
    name: "file-placement-guard",
    path: "C:/fixtures/pi/file-placement-guard.md",
    content: "禁止用 edit 直接改用户根目录下的交付件。",
    conditions: [new RegExp(backslashPattern, "u"), new RegExp(slashPattern, "u")],
    scope: ["tool:edit"],
    interruptMode: "always",
    repeatMode: "after-gap",
    unsupported: [],
  };
  const input = buildProductionThreeSourceSnapshotInput({
    host: "pi",
    cwd: "D:/fixtures/pi",
    context: { systemPrompt: "static", messages: [] },
    env: {},
    ttsrRulesLoader: () => ({ status: "ok", rules: [rule] }),
  });
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_source, "installed_pi_resolver");
  const normalized = input.resolvedTtsrRules[0];
  assert.deepEqual(normalized.condition, [rule.conditions[0].source, rule.conditions[1].source]);

  const run = (toolArgs) => checkDeterministic({
    host: "pi",
    cwd: "D:/fixtures/pi",
    hostSnapshot: input,
    scope: "tool",
    toolName: "edit",
    toolArgs,
    text: JSON.stringify(toolArgs),
  });

  const safe = await run({ path: "D:/fixtures/pi/safe.txt", oldText: "a", newText: "b" });
  assert.equal(safe.status, "clean");
  assert.equal(safe.deterministic_uncovered_count, 0);
  assert.deepEqual(safe.deterministic_uncovered_rule_ids, []);

  for (const target of [rootSlash + "/AGENTS.md", rootBackslash + bs + "AGENTS.md"]) {
    const violating = await run({ path: target, oldText: "a", newText: "b" });
    assert.equal(violating.status, "violation", target);
    assert.equal(violating.reason, "deterministic_ttsr_condition_violation", target);
    assert.equal(violating.violation.ruleId, "file-placement-guard", target);
    assert.equal(violating.deterministic_uncovered_count, 0, target);
  }
});

test("Pi resolver RegExp conditions preserve inline flags for deterministic TTSR coverage", async () => {
  const { checkDeterministic } = await import("../src/semantic-rule-matcher.mjs");
  const rule = {
    name: "case-insensitive-guard",
    path: "C:/fixtures/pi/case-insensitive-guard.md",
    content: "禁止在编辑内容中写入 FORBIDDEN。",
    conditions: [new RegExp("forbidden", "i")],
    scope: ["tool:edit"],
    interruptMode: "always",
    repeatMode: "after-gap",
    unsupported: [],
  };
  const input = buildProductionThreeSourceSnapshotInput({
    host: "pi",
    cwd: "D:/fixtures/pi",
    context: { systemPrompt: "static", messages: [] },
    env: {},
    ttsrRulesLoader: () => ({ status: "ok", rules: [rule] }),
  });
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_source, "installed_pi_resolver");
  assert.deepEqual(input.resolvedTtsrRules[0].condition, ["(?i)forbidden"]);

  const run = (toolArgs) => checkDeterministic({
    host: "pi",
    cwd: "D:/fixtures/pi",
    hostSnapshot: input,
    scope: "tool",
    toolName: "edit",
    toolArgs,
    text: JSON.stringify(toolArgs),
  });

  const safe = await run({ path: "D:/fixtures/pi/a.txt", oldText: "ok", newText: "safe" });
  assert.equal(safe.status, "clean");
  assert.equal(safe.deterministic_uncovered_count, 0);

  // The installed resolver compiled /forbidden/i; the normalized string must
  // keep matching mixed-case variants instead of silently dropping the i flag.
  const violating = await run({ path: "D:/fixtures/pi/a.txt", oldText: "ok", newText: "Forbidden" });
  assert.equal(violating.status, "violation");
  assert.equal(violating.reason, "deterministic_ttsr_condition_violation");
  assert.equal(violating.violation.ruleId, "case-insensitive-guard");
  assert.equal(violating.deterministic_uncovered_count, 0);
});

function sha256HexTest(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

test("createPiThreeSourceTtsrLoader treats disabled config as trusted empty and keeps errors unavailable", () => {
  assert.equal(createPiThreeSourceTtsrLoader(null), null);
  assert.equal(createPiThreeSourceTtsrLoader({ loadConfig: () => ({}) }), null);
  assert.equal(createPiThreeSourceTtsrLoader({ loadRules: () => [] }), null);

  const disabled = createPiThreeSourceTtsrLoader({
    loadConfig: () => ({ enabled: false }),
    loadRules: () => { throw new Error("must not load rules when disabled"); },
  });
  assert.deepEqual(disabled({ cwd: "C:/fixture" }), { status: "ok", rules: [] });

  const nonArray = createPiThreeSourceTtsrLoader({
    loadConfig: () => ({ enabled: true }),
    loadRules: () => "not-an-array",
  });
  assert.deepEqual(nonArray({ cwd: "C:/fixture" }), {
    status: "unavailable",
    rules: [],
    reason: "resolved_rules_unavailable",
  });

  const failed = createPiThreeSourceTtsrLoader({
    loadConfig: () => ({ enabled: true }),
    loadRules: () => { throw new TypeError("boom"); },
  })({ cwd: "C:/fixture" });
  assert.equal(failed.status, "unavailable");
  assert.deepEqual(failed.rules, []);
  assert.equal(typeof failed.reason, "string");
});

test("Pi scope defaults reject invalid shapes and keep loader digest strict", async () => {
  const base = {
    name: "pi-invalid-scope",
    path: "C:/fixtures/pi/invalid.md",
    content: "PI_INVALID_SCOPE body.",
    conditions: [/PI_INVALID_SCOPE/u],
    interruptMode: "always",
    repeatMode: "once",
    unsupported: [],
  };
  for (const scope of [123, [123], [null], { bad: true }]) {
    const input = buildProductionThreeSourceSnapshotInput({
      host: "pi",
      cwd: "D:/fixtures/pi",
      context: { systemPrompt: "static", messages: [] },
      env: {},
      ttsrRulesLoader: () => ({ status: "ok", rules: [{ ...base, scope }] }),
    });
    assert.deepEqual(input.resolvedTtsrRules[0].scope, scope);
  }
  for (const scope of [undefined, null, "", [], ["", "  "]]) {
    const input = buildProductionThreeSourceSnapshotInput({
      host: "pi",
      cwd: "D:/fixtures/pi",
      context: { systemPrompt: "static", messages: [] },
      env: {},
      ttsrRulesLoader: () => ({ status: "ok", rules: [{ ...base, scope }] }),
    });
    assert.deepEqual(input.resolvedTtsrRules[0].scope, ["text", "tool"]);
  }

  const rule = {
    ...base,
    name: "pi-digest-probe",
    scope: ["tool:write", "tool:edit(*.{html,js})"],
    globs: ["**\\*.TS", "**/*.ts", "  "],
  };
  const logs = [];
  const runtime = createThreeSourceRuntime({
    host: "pi",
    cwd: "D:/fixtures/pi",
    env: {
      [THREE_SOURCE_ENFORCE_ENV]: "1",
      [THREE_SOURCE_MEMORY_MODE_ENV]: "empty",
    },
    log: (event, payload = {}) => logs.push({ event, payload }),
    gatewayFactory: makeGateway(() => JSON.stringify({ matches: [] })).factory,
    ttsrRulesLoader: () => ({ status: "ok", rules: [rule] }),
  });
  try {
    await runtime.prepareRequest({
      context: { systemPrompt: "static", messages: [] },
    });
    const snapshotLog = logs.find((item) => item.event === "rule_snapshot");
    assert.ok(snapshotLog);
    const tokens = ["tool:edit(*.{html,js})", "tool:write"];
    const globs = ["**/*.ts"];
    const records = [{
      id_sha256: sha256HexTest(rule.name),
      body_sha256: sha256HexTest(rule.content),
      scope_sha256: sha256HexTest(JSON.stringify({ v: 1, tokens, globs })),
      scope_count: 2,
      globs_count: 1,
    }];
    assert.equal(snapshotLog.payload.ttsr_rules_digest_authority, "installed_pi_resolver");
    assert.equal(snapshotLog.payload.ttsr_rules_digest, sha256HexTest(JSON.stringify(records)));
  } finally {
    runtime.close();
  }
});

test("Pi missing resolver directory fallback is advisory and incomplete without digest authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-plan-a-fallback-"));
  try {
    const rulesDir = join(root, "rules");
    mkdirSync(rulesDir);
    const configPath = join(root, "ttsr.json");
    writeFileSync(configPath, JSON.stringify({
      enabled: true,
      ruleRoots: [rulesDir],
      disabledRules: [],
      skip: [],
      overrides: {},
    }));
    writeFileSync(join(rulesDir, "dir-probe.md"), [
      "---",
      "description: directory advisory probe",
      'condition: "PI_DIR_PROBE"',
      "scope: tool:write",
      'globs: ["**/*.ts"]',
      "interruptMode: always",
      "---",
      "PI_DIR_PROBE body.",
      "",
    ].join("\n"));
    const env = { TTSR_CONFIG_PATH: configPath };
    const input = buildProductionThreeSourceSnapshotInput({
      host: "pi",
      cwd: root,
      context: { systemPrompt: "static", messages: [] },
      env,
    });
    assert.equal(input.snapshotMeta.resolved_ttsr_rules_status, "advisory");
    assert.equal(input.snapshotMeta.resolved_ttsr_rules_source, "src/ttsr-rules-source.mjs");
    assert.equal(input.snapshotMeta.source_completeness, "incomplete");
    assert.equal(input.resolvedTtsrRules.length >= 1, true);
    assert.ok(input.resolvedTtsrRules.some((rule) => rule.name === "dir-probe"));
    assert.equal(input.resolvedTtsrRules.every((rule) => rule.host_path_globs === undefined), true);

    const logs = [];
    const runtime = createThreeSourceRuntime({
      host: "pi",
      cwd: root,
      env: {
        ...env,
        [THREE_SOURCE_ENFORCE_ENV]: "1",
        [THREE_SOURCE_MEMORY_MODE_ENV]: "empty",
      },
      log: (event, payload = {}) => logs.push({ event, payload }),
      gatewayFactory: makeGateway(() => JSON.stringify({ matches: [] })).factory,
    });
    try {
      await runtime.prepareRequest({
        context: { systemPrompt: "static", messages: [] },
      });
      const snapshotLog = logs.find((item) => item.event === "rule_snapshot");
      assert.ok(snapshotLog);
      assert.equal(snapshotLog.payload.resolved_ttsr_rules_status, "advisory");
      assert.equal(snapshotLog.payload.source_completeness, "incomplete");
      assert.equal(snapshotLog.payload.ttsr_rules_digest, undefined);
      assert.equal(snapshotLog.payload.ttsr_rules_digest_authority, undefined);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Pi disabled installed resolver is a trusted complete empty source with empty digest", async () => {
  const logs = [];
  const runtime = createThreeSourceRuntime({
    host: "pi",
    cwd: "D:/fixtures/pi",
    env: {
      [THREE_SOURCE_ENFORCE_ENV]: "1",
      [THREE_SOURCE_MEMORY_MODE_ENV]: "empty",
    },
    log: (event, payload = {}) => logs.push({ event, payload }),
    gatewayFactory: makeGateway(() => JSON.stringify({ matches: [] })).factory,
    ttsrRulesLoader: createPiThreeSourceTtsrLoader({
      loadConfig: () => ({ enabled: false }),
      loadRules: () => { throw new Error("must not load disabled rules"); },
    }),
  });
  try {
    const info = await runtime.prepareRequest({
      context: { systemPrompt: "static", messages: [] },
    });
    assert.equal(info.ok, true);
    const snapshotLog = logs.find((item) => item.event === "rule_snapshot");
    assert.ok(snapshotLog);
    assert.equal(snapshotLog.payload.resolved_ttsr_rules_status, "provided");
    assert.equal(snapshotLog.payload.source_completeness, "complete");
    assert.equal(snapshotLog.payload.empty, true);
    assert.equal(snapshotLog.payload.true_vacuum, true);
    assert.equal(snapshotLog.payload.ttsr_rules_digest_authority, "installed_pi_resolver");
    assert.equal(snapshotLog.payload.ttsr_rules_digest, sha256HexTest("[]"));
  } finally {
    runtime.close();
  }
});
