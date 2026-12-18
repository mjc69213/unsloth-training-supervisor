import test from "node:test";
import assert from "node:assert/strict";
import { createPiStreamFilter, PI_USER_REQUEST_MAX_CHARS } from "../adapters/pi-stream-filter.mjs";
import {
  createOmpStreamFilter,
  normalizeOmpCoordinator,
  normalizeOmpStreamEvent,
} from "../adapters/omp-stream-filter.mjs";
import { createOmpSessionStreamHook } from "../adapters/omp-session-stream.mjs";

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
    // OMP emits `delta`, but the adapter normalization also accepts legacy `text`.
    yield { type: "text_delta", contentIndex: 0, text, partial };
    yield { type: "text_end", contentIndex: 0, content: text, partial };
    yield { type: "done", reason: "stop", partial };
  })();
}

test("OMP adapter injects host=omp and normalizes OMP event variants", async () => {
  let seenOptions = null;
  let checkpoint = null;
  const filter = createOmpStreamFilter({
    createStreamFilter(options) {
      seenOptions = options;
      return async function* testFilter(model, context, callOptions) {
        const upstream = await options.upstreamFactory(model, context, callOptions);
        for await (const event of upstream) {
          const decision = await options.coordinator.checkCheckpoint({
            host: "pi",
            phase: event.type,
            event,
          });
          assert.equal(decision.action, "allow");
          yield event;
        }
      };
    },
    upstreamFactory: () => textStream("hello"),
    coordinator: {
      checkCheckpoint(input) {
        checkpoint = input;
        return { action: "allow" };
      },
    },
  });

  assert.equal(seenOptions.host, "omp");
  assert.equal(seenOptions.contract_version, "1.0");
  const events = [];
  for await (const event of filter(MODEL, { messages: [] }, {})) events.push(event);
  assert.equal(checkpoint.host, "omp");
  const delta = events.find((event) => event.type === "text_delta");
  const done = events.find((event) => event.type === "done");
  assert.equal(delta.delta, "hello");
  assert.equal(done.message.role, "assistant");
  assert.equal(done.message.content[0].text, "hello");
});

test("OMP adapter fails open if the injected filter throws synchronously", () => {
  const hook = createOmpSessionStreamHook({
    createStreamFilter: () => {
      throw new Error("filter unavailable");
    },
    coordinator: { checkCheckpoint: () => ({ action: "allow" }) },
    onEvent() {},
  });
  let called = 0;
  const stream = hook.wrap({
    model: MODEL,
    context: { messages: [] },
    options: {},
    upstreamFactory: () => {
      called += 1;
      return textStream("plain");
    },
  });
  assert.equal(called, 1);
  assert.equal(typeof stream[Symbol.asyncIterator], "function");
});

test("fixed-stream OMP host does not release deltas before the coordinator allows", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let checkpointHosts = [];
  const events = [];
  const filter = createOmpStreamFilter({
    createStreamFilter: (options) => createPiStreamFilter({
      ...options,
      coordinator: options.coordinator,
    }),
    upstreamFactory: () => textStream("checked text"),
    coordinator: {
      async checkCheckpoint(input) {
        checkpointHosts.push(input.host);
        if (input.phase === "text_end") {
          // The producer finishes before the acceptance decision is released.
          await gate;
        }
        return { action: "allow" };
      },
    },
  });
  const done = (async () => {
    for await (const event of filter(MODEL, { messages: [] }, {})) events.push(event);
  })();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.length, 0);
  release();
  await done;
  assert.equal(events.some((event) => event.type === "done"), true);
  assert.equal(events.some((event) => JSON.stringify(event).includes("checked text")), true);
  assert.equal(checkpointHosts.every((host) => host === "omp"), true);
});

test("fixed-stream retry keeps the reminder request-local and releases only the accepted attempt", async () => {
  let calls = 0;
  const seenLengths = [];
  const originalContext = { messages: [{ role: "user", content: "request", timestamp: 1 }] };
  const filter = createOmpStreamFilter({
    createStreamFilter: (options) => createPiStreamFilter({
      ...options,
      coordinator: options.coordinator,
    }),
    upstreamFactory: (model, context) => {
      calls += 1;
      seenLengths.push(context.messages.length);
      return calls === 1 ? textStream("blocked attempt") : textStream("accepted response");
    },
    coordinator: {
      checkCheckpoint(input) {
        if (input.phase === "text_end" && input.attempt === 1) {
          return { action: "retry", reminder: "FIX_ONE_VIOLATION" };
        }
        return { action: "allow" };
      },
    },
  });
  const events = [];
  for await (const event of filter(MODEL, originalContext, {})) events.push(event);
  assert.equal(calls, 2);
  assert.deepEqual(seenLengths, [1, 2]);
  assert.equal(originalContext.messages.length, 1);
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes("blocked attempt"), false);
  assert.equal(serialized.includes("FIX_ONE_VIOLATION"), false);
  assert.equal(serialized.includes("accepted response"), true);
});

test("OMP event normalization fills optional fields without mutating original", async () => {
  const rawPartial = baseMessage();
  rawPartial.content = [{ type: "toolCall", id: "t1", name: "read", arguments: {} }];
  const raw = { type: "toolcall_end", contentIndex: 0, partial: rawPartial };
  const normalized = normalizeOmpStreamEvent(raw);
  assert.equal(normalized.toolCall.id, "t1");
  assert.equal(raw.toolCall, undefined);
  const coordinator = normalizeOmpCoordinator({
    checkCheckpoint(input) {
      return { action: "allow", host: input.host };
    },
  });
  const decision = await coordinator.checkCheckpoint({ host: "pi", phase: "text_end", text: "x" });
  assert.equal(decision.host, "omp");
});

test("100 text deltas cause one coordinator judgment, not one per delta", async () => {
  let judgmentCalls = 0;
  const partial = baseMessage();
  const upstream = (async function* generate() {
    partial.content = [];
    yield { type: "start", partial };
    partial.content = [{ type: "text", text: "" }];
    yield { type: "text_start", contentIndex: 0, partial };
    for (let index = 0; index < 100; index += 1) {
      partial.content[0].text += "x";
      yield { type: "text_delta", contentIndex: 0, delta: "x", partial };
    }
    yield { type: "text_end", contentIndex: 0, content: partial.content[0].text, partial };
    yield { type: "done", reason: "stop", partial, message: partial };
  })();
  const filter = createOmpStreamFilter({
    createStreamFilter: (options) => createPiStreamFilter(options),
    upstreamFactory: () => upstream,
    coordinator: {
      checkCheckpoint() {
        judgmentCalls += 1;
        return { action: "allow" };
      },
    },
  });
  for await (const _event of filter(MODEL, { messages: [] }, {})) {
    /* consume accepted stream */
  }
  assert.equal(judgmentCalls, 1);
});

test("OMP request snapshot comes from context.systemPrompt repo-rules and binds checkpoints", async () => {
  const seen = {};
  let checkpointInput = null;
  const createStreamFilter = (options) => async function* filter() {
    const upstream = await options.upstreamFactory(MODEL, { messages: [] }, {});
    for await (const event of upstream) {
      await options.coordinator.checkCheckpoint({
        host: "omp", contract_version: "1.0", attempt: 1, phase: event.type,
        event, text: "hello", thinking: "", toolCalls: [],
      });
      yield event;
    }
  };
  const coordinator = {
    async prepareSnapshot(input) {
      seen.prepare = input;
      return {
        host: "omp",
        cwd: input.cwd,
        index: { entries: [{ index: 0 }], catalog_hash: "sha256:test" },
        catalog: null,
      };
    },
    checkCheckpoint(input) {
      checkpointInput = input;
      return { action: "allow" };
    },
  };
  const logged = [];
  const hook = createOmpSessionStreamHook({
    createStreamFilter,
    coordinator,
    log(event, fields) {
      logged.push({ event, ...fields });
    },
  });
  const context = {
    messages: [{ role: "user", content: "request" }],
    systemPrompt: [
      "prefix",
      "<repo-rules>\n<file path=\"AGENTS.md\">\nMUST NOT DO X\n</file>\n</repo-rules>",
    ],
  };
  const stream = await hook.wrap({
    model: MODEL,
    context,
    options: {},
    upstreamFactory: () => textStream("hello"),
  });
  for await (const _event of stream) {
    /* consume accepted stream */
  }
  assert.deepEqual(seen.prepare.contextFiles, [
    { path: "AGENTS.md", content: "MUST NOT DO X" },
  ]);
  assert.deepEqual(seen.prepare.resolvedTtsrRules, []);
  assert.equal(seen.prepare.snapshotMeta.resolved_ttsr_rules_status, "unavailable");
  assert.equal(seen.prepare.snapshotMeta.origin, "omp_context_system_prompt");
  assert.equal(checkpointInput.host, "omp");
  assert.equal(checkpointInput.snapshot.index.catalog_hash, "sha256:test");
  assert.equal(logged.some((entry) => entry.event === "rule_snapshot" && entry.status === "ready"), true);
});

test("missing rule snapshot fails open and records unavailable", async () => {
  const logged = [];
  const hook = createOmpSessionStreamHook({
    createStreamFilter: (options) => createPiStreamFilter(options),
    coordinator: {
      async prepareSnapshot() {
        return { host: "omp", cwd: "." };
      },
      checkCheckpoint() {
        return { action: "allow" };
      },
    },
    log(event, fields) {
      logged.push({ event, ...fields });
    },
  });
  let upstreamCalls = 0;
  const stream = await hook.wrap({
    model: MODEL,
    context: { messages: [], systemPrompt: [] },
    options: {},
    upstreamFactory: () => {
      upstreamCalls += 1;
      return textStream("fail open text");
    },
  });
  const events = [];
  for await (const event of stream) events.push(event);
  assert.equal(upstreamCalls, 1);
  assert.equal(events.some((event) => event.type === "done"), true);
  assert.equal(logged.some((entry) => entry.event === "rule_snapshot" &&
    entry.status === "unavailable" && entry.reason === "missing_rule_snapshot"), true);
});

test("empty structured OMP snapshot with complete source enters coordinator and filters", async () => {
  const logged = [];
  let checkpoints = 0;
  const coordinator = {
    async prepareSnapshot() {
      return { host: "omp", cwd: ".", index: { entries: [], catalog_hash: "sha256:empty" } };
    },
    checkCheckpoint() {
      checkpoints += 1;
      return { action: "allow", status: "true_vacuum", reason: "vacuum_no_interruptible_rules" };
    },
  };
  const hook = createOmpSessionStreamHook({
    createStreamFilter: (options) => createPiStreamFilter(options),
    coordinator,
    log(event, fields) {
      logged.push({ event, ...fields });
    },
  });
  let upstreamCalls = 0;
  const stream = await hook.wrap({
    model: MODEL,
    context: { messages: [], systemPrompt: [] },
    options: {},
    upstreamFactory: () => {
      upstreamCalls += 1;
      return textStream("empty snapshot text");
    },
  });
  const events = [];
  for await (const event of stream) events.push(event);
  assert.equal(upstreamCalls, 1);
  assert.equal(checkpoints > 0, true);
  assert.equal(events.some((event) => event.type === "done"), true);
  assert.equal(logged.some((entry) => entry.event === "rule_snapshot" &&
    entry.status === "ready" && entry.reason === "empty_rule_snapshot" &&
    entry.source_completeness === "complete"), true);
});

test("empty snapshot with unavailable/incomplete source fails open upstream", async () => {
  for (const scenario of [
    { name: "missing systemPrompt source", context: { messages: [] }, status: "unavailable" },
    {
      name: "incomplete snapshot metadata",
      context: { messages: [], systemPrompt: "<repo-rules></repo-rules>" },
      snapshotCatalog: { snapshot_meta: { source_completeness: "incomplete" } },
      status: "incomplete",
    },
  ]) {
    const logged = [];
    let checkpoints = 0;
    const hook = createOmpSessionStreamHook({
      createStreamFilter: (options) => createPiStreamFilter(options),
      coordinator: {
        async prepareSnapshot(input) {
          return {
            host: "omp",
            cwd: ".",
            index: { entries: [], catalog_hash: `sha256:${scenario.name}` },
            ...(scenario.snapshotCatalog ? { catalog: scenario.snapshotCatalog } : {}),
            preparedSnapshotMeta: input.snapshotMeta,
          };
        },
        checkCheckpoint() {
          checkpoints += 1;
          return { action: "allow", status: "true_vacuum" };
        },
      },
      log(event, fields) {
        logged.push({ event, ...fields });
      },
    });
    let upstreamCalls = 0;
    const stream = await hook.wrap({
      model: MODEL,
      context: scenario.context,
      options: {},
      upstreamFactory: () => {
        upstreamCalls += 1;
        return textStream("fail open incomplete source");
      },
    });
    const events = [];
    for await (const event of stream) events.push(event);
    assert.equal(upstreamCalls, 1, scenario.name);
    assert.equal(checkpoints, 0, scenario.name);
    assert.equal(events.some((event) => event.type === "done"), true, scenario.name);
    assert.equal(logged.some((entry) => entry.event === "rule_snapshot" &&
      entry.status === "unavailable" &&
      entry.reason === "incomplete_rule_snapshot"), true, scenario.name);
  }
});

test("OMP filter forwards thinking scope and fragments through the shared Pi core", async () => {
  const seen = [];
  const filter = createOmpStreamFilter({
    createStreamFilter: (options) => createPiStreamFilter(options),
    upstreamFactory: () => (async function* thinkingTextGenerator() {
      const partial = baseMessage();
      partial.content = [];
      yield { type: "start", partial };
      partial.content[0] = { type: "thinking", thinking: "" };
      yield { type: "thinking_start", contentIndex: 0, partial };
      partial.content[0].thinking = "hidden plan";
      yield { type: "thinking_delta", contentIndex: 0, delta: "hidden plan", partial };
      partial.content[1] = { type: "text", text: "" };
      yield { type: "text_start", contentIndex: 1, partial };
      partial.content[1].text = "visible reply";
      yield { type: "text_delta", contentIndex: 1, delta: "visible reply", partial };
      yield { type: "thinking_end", contentIndex: 0, content: "hidden plan", partial };
      yield { type: "text_end", contentIndex: 1, content: "visible reply", partial };
      const message = baseMessage();
      message.content = [
        { type: "thinking", thinking: "hidden plan" },
        { type: "text", text: "visible reply" },
      ];
      yield { type: "done", reason: "stop", message };
    })(),
    coordinator: {
      checkCheckpoint(input) {
        seen.push({
          host: input.host,
          phase: input.phase,
          scope: input.scope,
          text: input.text,
          thinking: input.thinking,
        });
        return { action: "allow" };
      },
    },
  });
  const events = [];
  for await (const event of filter(MODEL, { messages: [] }, {})) events.push(event);
  const thinkingCall = seen.find((item) => item.phase === "thinking_end");
  const textCall = seen.find((item) => item.phase === "text_end");
  assert.equal(thinkingCall.host, "omp");
  assert.equal(thinkingCall.scope, "thinking");
  assert.equal(thinkingCall.text, "hidden plan");
  assert.equal(thinkingCall.thinking, "hidden plan");
  assert.equal(textCall.host, "omp");
  assert.equal(textCall.scope, "text");
  assert.equal(textCall.text, "visible reply");
  assert.equal(textCall.thinking, "hidden plan");
  assert.equal(events.some((event) => event.type === "done"), true);
});

test("OMP adapter extracts bounded current request for checkpoints and preflight and ignores injected reminders", async () => {
  const seen = [];
  const coordinator = normalizeOmpCoordinator({
    checkCheckpoint(input) {
      seen.push({ method: "check", request: input.request });
      return { action: "allow" };
    },
    preflightToolCall(input) {
      seen.push({ method: "preflight", request: input.request });
      return { action: "allow" };
    },
  });
  const currentRequest = "请只回复：这是蓝色香蕉的说明。";
  const injected = "[supervisor-rule-recall:r-hidden] 注入提醒不应成为请求";
  const context = {
    messages: [
      { role: "user", content: "旧请求" },
      { role: "assistant", content: "旧回答" },
      { role: "user", content: [{ type: "text", text: currentRequest }] },
      { role: "user", content: injected },
    ],
  };
  await coordinator.checkCheckpoint({ phase: "text_end", text: "x", context });
  await coordinator.preflightToolCall({
    toolCall: { id: "tool-1", name: "edit", arguments: { path: "ok.txt" } },
    context,
  });
  await coordinator.checkCheckpoint({
    phase: "text_end",
    text: "y",
    isRetry: true,
    context: {
      messages: [
        { role: "user", content: currentRequest },
        { role: "user", content: "命中规则 r: injected retry reminder" },
      ],
    },
  });
  const longRequest = `${"请检查".repeat(400)}TAIL_MARKER_蓝色香蕉`;
  await coordinator.checkCheckpoint({
    phase: "text_end",
    text: "z",
    context: { messages: [{ role: "user", content: longRequest }] },
  });
  await coordinator.checkCheckpoint({
    phase: "text_end",
    text: "w",
    context: { messages: [{ role: "user", content: injected }] },
  });
  assert.equal(seen[0].method, "check");
  assert.equal(seen[0].request, currentRequest);
  assert.equal(seen[1].method, "preflight");
  assert.equal(seen[1].request, currentRequest);
  assert.equal(seen[2].request, currentRequest);
  assert.equal(seen[3].request.endsWith("TAIL_MARKER_蓝色香蕉"), true);
  assert.equal(seen[3].request.includes("…（中间省略）…"), true);
  assert.equal(seen[3].request.length, PI_USER_REQUEST_MAX_CHARS);
  assert.equal(seen[4].request, "");
  await coordinator.checkCheckpoint({
    phase: "text_end",
    text: "explicit-empty",
    request: "",
    context: {
      request: "旧上下文请求不应复活",
      messages: [{ role: "user", content: injected }],
    },
  });
  await coordinator.checkCheckpoint({
    phase: "text_end",
    text: "explicit-filtered",
    request: currentRequest,
    context: {
      request: "旧上下文请求不应遮盖",
      userRequest: "旧 userRequest 不应遮盖",
      messages: [{ role: "user", content: injected }],
    },
  });
  assert.equal(seen[5].request, "");
  assert.equal(seen[6].request, currentRequest);
});

test("OMP coordinator wrapper scopes dedupe by review turn and request hash and forwards lifecycle", async () => {
  const seen = [];
  const lifecycle = [];
  const normalized = normalizeOmpCoordinator({
    beginInteraction(reviewTurnId) { lifecycle.push(`begin:${reviewTurnId}`); },
    finishInteraction(reviewTurnId, reason) { lifecycle.push(`finish:${reviewTurnId}:${reason}`); },
    checkCheckpoint(input) {
      seen.push({
        reviewTurnId: input.reviewTurnId,
        attempt: input.attempt,
        requestHash: input.requestHash,
        text: input.text,
      });
      return { action: "allow" };
    },
  });
  await normalized.beginInteraction("turn-omp-a");
  const base = {
    phase: "text_end",
    reviewTurnId: "turn-omp-a",
    attempt: 1,
    requestHash: "hash-a",
    text: "same fragment",
  };
  await normalized.checkCheckpoint({ ...base });
  const duplicate = await normalized.checkCheckpoint({ ...base });
  assert.equal(duplicate.reason, "duplicate_boundary");
  await normalized.checkCheckpoint({ ...base, attempt: 2 });
  await normalized.checkCheckpoint({ ...base, requestHash: "hash-b" });
  await normalized.checkCheckpoint({ ...base, reviewTurnId: "turn-omp-b" });
  await normalized.finishInteraction("turn-omp-a", "done");
  assert.equal(seen.length, 4);
  assert.deepEqual(seen.map((item) => item.attempt), [1, 2, 1, 1]);
  assert.deepEqual(seen.map((item) => item.requestHash), ["hash-a", "hash-a", "hash-b", "hash-a"]);
  assert.deepEqual(lifecycle, ["begin:turn-omp-a", "finish:turn-omp-a:done"]);
});

test("OMP coordinator normalization preserves raw allow status, reason, and incomplete fields", async () => {
  const normalized = normalizeOmpCoordinator({
    checkCheckpoint() {
      return { action: "allow", status: "timeout", reason: "deadline", incomplete: true };
    },
  });
  const decision = await normalized.checkCheckpoint({ phase: "text_end", text: "fragment" });
  assert.equal(decision.action, "allow");
  assert.equal(decision.status, "timeout");
  assert.equal(decision.reason, "deadline");
  assert.equal(decision.incomplete, true);
});

test("OMP adapter forwards fallback object unchanged and uses fallback context once", async () => {
  const migratedContext = { messages: [{ role: "user", content: "migrated omp context" }] };
  const fallbackContext = { messages: [{ role: "user", content: "original omp context" }] };
  const seen = { migrated: [], fallback: [], coordinator: 0, records: [], options: null };
  const fallback = {
    context: fallbackContext,
    onFallback: (record) => seen.records.push(record),
  };
  const filter = createOmpStreamFilter({
    createStreamFilter: (options) => {
      seen.options = options;
      return createPiStreamFilter(options);
    },
    upstreamFactory: (model, context) => {
      if (context === fallbackContext) {
        seen.fallback.push(context);
        return textStream("fallback omp content");
      }
      seen.migrated.push(context);
      return textStream("migrated omp content");
    },
    fallback,
    coordinator: {
      checkCheckpoint() {
        seen.coordinator += 1;
        return { action: "allow", status: "skipped", reason: "shared_capacity_busy" };
      },
    },
  });
  assert.equal(seen.options.fallback, fallback);
  const events = [];
  for await (const event of filter(MODEL, migratedContext, {})) events.push(event);
  assert.equal(seen.migrated.length, 1);
  assert.equal(seen.migrated[0], migratedContext);
  assert.equal(seen.fallback.length, 1);
  assert.deepEqual(seen.fallback[0], fallbackContext);
  assert.equal(seen.coordinator, 1);
  assert.equal(JSON.stringify(events).includes("migrated omp content"), false);
  assert.equal(JSON.stringify(events).includes("fallback omp content"), true);
  assert.equal(events[events.length - 1].type, "done");
  assert.equal(events[events.length - 1].message.content[0].text, "fallback omp content");
  assert.deepEqual(seen.records, [{ status: "skipped", reason: "shared_capacity_busy" }]);
});
