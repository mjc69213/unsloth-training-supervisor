// Narrow injected-matcher tests for the shared semantic stream coordinator.
// No network, no Magpie CLI, no real 4B/Gateway calls.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceiptWriter } from "../adapters/production-enforce-core.mjs";
import {
  createSemanticStreamCoordinator,
  extractContextFilesFromSystemPrompt,
  snapshotInputFromContext,
} from "../adapters/semantic-stream-coordinator.mjs";
import { checkDeterministic } from "../src/semantic-rule-matcher.mjs";

const clean = { status: "clean", reason: "no_match_full_coverage" };
const violation = {
  status: "violation",
  reason: "violation_detected",
  violation: {
    ruleId: "rule-a",
    ruleText: "SECRET_RULE_BODY_DO_NOT_LOG",
    ruleHash: "hash-a",
    quote: "SECRET_ASSISTANT_QUOTE",
  },
  reminder: "命中规则 rule-a: SECRET_RULE_BODY_DO_NOT_LOG",
};
const emptySnapshot = { contextFiles: [], resolvedTtsrRules: [] };
const semanticToolViolation = {
  status: "violation",
  reason: "semantic_violation_detected",
  scope: "tool",
  semantic_adjudicated: true,
  violation: {
    ruleId: "r-semantic-tool",
    ruleText: "Do not call memory_search with banned token",
    ruleHash: "sha256:hash-a",
    quote: "banned token",
    candidateId: "r-semantic-tool#0",
    contractHash: null,
  },
  confirmed_candidate_id: "r-semantic-tool#0",
  reminder: "banned token",
};

function makeCoordinator(matcher, extra = {}) {
  return createSemanticStreamCoordinator({
    host: "pi",
    sessionId: "sess-1",
    cwd: "C:/work",
    memoryCatalogProvider: null,
    matcher,
    ...extra,
  });
}

test("semantic tool violation retry carries explicit correction_source", async () => {
  const coordinator = makeCoordinator(async () => semanticToolViolation);
  await coordinator.prepareSnapshot({
    host: "pi",
    cwd: "C:/work",
    contextFiles: [{
      path: "AGENTS.md",
      rules: [{
        id: "r-semantic-tool",
        text: "Do not call memory_search with banned token",
        scope: ["tool"],
        interruptible: true,
      }],
    }],
    resolvedTtsrRules: [],
  });
  const decision = await coordinator.checkCheckpoint({
    host: "pi",
    phase: "toolcall_end",
    scope: "tool",
    toolName: "memory_search",
    toolArgs: { query: "banned token" },
    text: "banned token",
    approvedText: "",
    context: { cwd: "C:/work" },
  });
  assert.equal(decision.action, "retry");
  assert.equal(decision.correction_source, "semantic_tool_violation");
  assert.deepEqual(decision.ruleIds, ["r-semantic-tool"]);
  assert.equal(decision.confirmed_candidate_id, "r-semantic-tool#0");
});

test("DSH distinct semantic tool violations in one batch do not consume stream correction budget", async () => {
  const logs = [];
  const coordinator = makeCoordinator(async (options) => {
    if (options.scope === "tool") return semanticToolViolation;
    return { ...violation, reason: "semantic_violation_detected", scope: "text", semantic_adjudicated: true };
  }, {
    host: "dsh",
    sessionId: "dsh-sess",
    log: (type, payload) => logs.push({ type, payload }),
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "dsh" });
  const context = { promptId: "prompt-dsh-batch", interactionId: "interaction-dsh-batch" };
  const toolCheckpoint = (id, name, args) => ({
    host: "dsh",
    phase: "toolcall_end",
    scope: "tool",
    toolCallId: id,
    toolName: name,
    toolArgs: args,
    text: JSON.stringify(args),
    approvedText: "",
    context,
  });
  const textCheckpoint = (text) => ({
    host: "dsh",
    phase: "text_end",
    scope: "text",
    text,
    approvedText: "",
    context,
  });

  const first = await coordinator.checkCheckpoint(toolCheckpoint("call-a", "memory_search", { query: "a" }));
  const second = await coordinator.checkCheckpoint(toolCheckpoint("call-b", "pwsh", { command: "echo b" }));
  const cached = await coordinator.checkCheckpoint(toolCheckpoint("call-a", "memory_search", { query: "a" }));
  for (const decision of [first, second, cached]) {
    assert.equal(decision.action, "retry");
    assert.equal(decision.correction_source, "semantic_tool_violation");
    assert.deepEqual(decision.ruleIds, ["r-semantic-tool"]);
  }
  assert.ok(logs.some(({ payload }) => payload.status === "cache_hit" && payload.action === "retry"));

  const text1 = await coordinator.checkCheckpoint(textCheckpoint("bad text 1"));
  const text2 = await coordinator.checkCheckpoint(textCheckpoint("bad text 2"));
  assert.equal(text1.action, "retry");
  assert.equal(text2.action, "stop");
  assert.equal(text2.reason, "correction_limit_exceeded");

  const afterStop = await coordinator.checkCheckpoint(toolCheckpoint("call-c", "memory_search", { query: "c" }));
  assert.equal(afterStop.action, "stop");
  assert.equal(afterStop.reason, "correction_limit_exceeded");
});

test("Pi and missing-identity DSH semantic tool violations keep generic correction cap", async () => {
  for (const scenario of [
    { host: "pi", withIdentity: true },
    { host: "dsh", withIdentity: false },
  ]) {
    const coordinator = makeCoordinator(async (options) => {
      if (options.scope === "tool") return semanticToolViolation;
      return clean;
    }, { host: scenario.host, sessionId: `${scenario.host}-sess` });
    await coordinator.prepareSnapshot({ ...emptySnapshot, host: scenario.host });
    const context = { promptId: `prompt-${scenario.host}`, interactionId: `interaction-${scenario.host}` };
    const checkpoint = (name, args) => ({
      host: scenario.host,
      phase: "toolcall_end",
      scope: "tool",
      ...(scenario.withIdentity ? { toolCallId: `call-${name}` } : {}),
      toolName: name,
      toolArgs: args,
      text: JSON.stringify(args),
      approvedText: "",
      context,
    });
    const first = await coordinator.checkCheckpoint(checkpoint("memory_search", { query: "a" }));
    assert.equal(first.action, "retry");
    assert.equal(first.correction_source, "semantic_tool_violation");
    const second = await coordinator.checkCheckpoint(checkpoint("pwsh", { command: "echo b" }));
    assert.equal(second.action, "stop");
    assert.equal(second.reason, "correction_limit_exceeded");
  }
});

test("prepareSnapshot uses host contextFiles/resolvedTtsrRules, injects migration and memory catalog provider", async () => {
  let providerCalls = 0;
  let migrationCalls = 0;
  let seenOptions = null;
  const coordinator = makeCoordinator(async (options) => {
    seenOptions = options;
    return clean;
  }, {
    memoryCatalogProvider: async (host, reviewContext) => {
      providerCalls += 1;
      assert.equal(host, "omp");
      assert.equal(reviewContext.cwd, "C:/ctx");
      assert.equal(reviewContext.signal, undefined);
      return {
        ok: false, status: "fallback", records: [],
        counts: { global: 0, project: 0, total: 0, deduped: 0 },
        kinds: {}, truncated: false, errors: [], scope: "global+project",
        project_source: null, project_key_verified: false, reason: "test",
      };
    },
    migrateSnapshot: async (raw, meta) => {
      migrationCalls += 1;
      assert.equal(meta.host, "omp");
      assert.equal(raw.contextFiles.length, 1);
      assert.equal(raw.resolvedTtsrRules.length, 1);
      return {
        ...raw,
        resolvedTtsrRules: [
          ...raw.resolvedTtsrRules,
          { id: "migrated-rule", text: "migrated rule text", scope: "text" },
        ],
      };
    },
  });
  const snapshot = await coordinator.prepareSnapshot({
    host: "omp",
    cwd: "C:/ctx",
    contextFiles: [{ id: "AGENTS.md", rules: [{ id: "r1", text: "do not run bad command", scope: "text" }] }],
    resolvedTtsrRules: [{ id: "ttsr1", text: "never leak secrets", scope: "text" }],
  });
  assert.equal(providerCalls, 1);
  assert.equal(migrationCalls, 1);
  assert.ok(snapshot.index.entries.length >= 3);
  assert.ok(snapshot.index.entries.some((entry) => entry.rule_id === "migrated-rule"));

  const decision = await coordinator.checkCheckpoint({
    host: "omp",
    phase: "text_end",
    text: "bad command",
    approvedText: "previous tail",
    scope: "text",
    context: { promptId: "prompt-1", interactionId: "interaction-1", request: "user asks" },
  });
  assert.equal(decision.action, "allow");
  assert.equal(seenOptions.index, snapshot.index);
  assert.equal(seenOptions.text, "bad command");
  assert.equal(seenOptions.approvedText, "previous tail");
  assert.equal(seenOptions.scope, "text");
  assert.equal(seenOptions.request, "user asks");
});

test("checkpoint request is used when context request fields are empty", async () => {
  let seenOptions = null;
  const coordinator = makeCoordinator(async (options) => {
    seenOptions = options;
    return clean;
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "omp" });
  const decision = await coordinator.checkCheckpoint({
    host: "omp",
    phase: "text_end",
    text: "safe",
    scope: "text",
    request: "checkpoint request",
    context: {
      promptId: "p-empty-request",
      interactionId: "i-empty-request",
      request: "",
      userRequest: "",
    },
  });
  assert.equal(decision.action, "allow");
  assert.equal(seenOptions.request, "checkpoint request");
});

test("filtered checkpoint request overrides context fields and explicit empty clears the state", async () => {
  const seenRequests = [];
  const coordinator = makeCoordinator(async (options) => {
    seenRequests.push(options.request);
    return clean;
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "omp" });

  await coordinator.checkCheckpoint({
    host: "omp",
    phase: "text_end",
    text: "safe-1",
    scope: "text",
    request: "filtered checkpoint request",
    context: {
      promptId: "p-priority-request",
      interactionId: "i-priority-request",
      request: "unfiltered context request",
      userRequest: "unfiltered userRequest",
    },
  });
  assert.equal(seenRequests[0], "filtered checkpoint request");

  await coordinator.checkCheckpoint({
    host: "omp",
    phase: "text_end",
    text: "safe-2",
    scope: "text",
    request: "",
    context: {
      promptId: "p-priority-request",
      interactionId: "i-priority-request",
      request: "unfiltered context request",
      userRequest: "unfiltered userRequest",
    },
  });
  assert.equal(seenRequests[1], "");

  await coordinator.checkCheckpoint({
    host: "omp",
    phase: "text_end",
    text: "safe-3",
    scope: "text",
    context: {
      promptId: "p-direct-request",
      interactionId: "i-direct-request",
      request: "legacy context request",
    },
  });
  assert.equal(seenRequests[2], "legacy context request");
});

test("first hit retries once, second hit stops within same interaction, other interaction is isolated, logs stay body-free", async () => {
  let calls = 0;
  const logs = [];
  const coordinator = makeCoordinator(async () => {
    calls += 1;
    return violation;
  }, {
    now: () => 10_000,
    log: (type, payload) => logs.push({ type, payload }),
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  const context = { promptId: "prompt-A", interactionId: "interaction-A" };

  const first = await coordinator.checkCheckpoint({ text: "first bad", scope: "text", context });
  assert.equal(first.action, "retry");
  assert.equal(first.reminder, violation.reminder);
  assert.deepEqual(first.ruleIds, ["rule-a"]);
  assert.equal(first.quote, undefined);
  assert.equal(first.ruleText, undefined);

  const second = await coordinator.checkCheckpoint({ text: "second bad", scope: "text", context });
  assert.equal(second.action, "stop");
  assert.equal(second.reason, "correction_limit_exceeded");
  assert.deepEqual(second.ruleIds, ["rule-a"]);

  const other = await coordinator.checkCheckpoint({
    text: "other interaction bad",
    scope: "text",
    context: { promptId: "prompt-B", interactionId: "interaction-B" },
  });
  assert.equal(other.action, "retry");
  assert.equal(calls, 3);

  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes("SECRET_RULE_BODY_DO_NOT_LOG"), false);
  assert.equal(serializedLogs.includes("SECRET_ASSISTANT_QUOTE"), false);
  assert.equal(serializedLogs.includes(violation.reminder), false);
});

test("production receipt writer correlates interaction events and keeps only safe allowlisted fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-receipt-"));
  const logPath = join(dir, "receipt.jsonl");
  try {
    const writer = createReceiptWriter({
      enabled: true,
      logPath,
      projectId: "project-safe",
      host: "omp",
    });
    writer.emit("rule_snapshot", {
      action: "allow",
      status: "ready",
      reason: "ok",
      interaction_key: "turn:rt-1",
      review_turn_id: "rt-1",
      session_id: "omp-production-enforce",
      prompt_id: "prompt-1",
      interaction_id: "interaction-1",
      turn_id: "turn-1",
      request_hash: "a".repeat(64),
      catalog_hash: "hash-catalog",
      stage: "snapshot",
      kind: "snapshot",
    });
    writer.emit("semantic_stream", {
      action: "retry",
      status: "violation",
      reason: "violation_detected",
      attempt: 1,
      is_retry: false,
      phase: "text_end",
      scope: "text",
      stage: "check",
      interaction_key: "turn:rt-1",
      review_turn_id: "rt-1",
      session_id: "omp-production-enforce",
      prompt_id: "prompt-1",
      interaction_id: "interaction-1",
      turn_id: "turn-1",
      request_hash: "a".repeat(64),
      catalog_hash: "hash-catalog",
      model_calls: 1,
      pages_checked: 1,
      pages_total: 2,
      deterministic_fallback: false,
      unstructured_unverified: false,
      deterministic_uncovered_count: 0,
      deterministic_uncovered_rule_ids: ["rule-a"],
      raw_text: "SECRET_TEXT",
      request: "SECRET_REQUEST",
      rule_text: "SECRET_RULE_BODY",
      command: "git reset --hard",
      cwd: "C:/secret/cwd",
      toolArgs: { command: "secret-args" },
      reminder: "SECRET_REMINDER",
      stack: "Error: SECRET_STACK",
    });
    writer.emit("semantic_stream", {
      action: "stop",
      status: "violation",
      reason: "correction_limit_exceeded",
      attempt: 2,
      is_retry: true,
      phase: "text_end",
      scope: "text",
      interaction_key: "turn:rt-1",
      review_turn_id: "rt-1",
      session_id: "omp-production-enforce",
      request_hash: "a".repeat(64),
      deterministic_fallback: true,
      unstructured_unverified: true,
      deterministic_uncovered_count: 1,
      deterministic_uncovered_rule_ids: ["rule-a", "rule-b"],
    });
    writer.emit("semantic_stream", {
      action: "allow",
      status: "finished",
      reason: "finished",
    });

    const logText = readFileSync(logPath, "utf8");
    const records = logText.trim().split(/\r?\n/u).map((line) => JSON.parse(line));
    assert.equal(records.length, 4);
    assert.deepEqual(records.map((record) => record.seq), [1, 2, 3, 4]);
    assert.equal(new Set(records.map((record) => record.event_id)).size, 4);
    for (const record of records) {
      assert.equal(record.schema_version, "1.0");
      assert.match(record.event_id, /^evt\.[0-9a-f]{12}\.\d+$/u);
      assert.equal(record.host, "omp");
      assert.equal(record.project_id, "project-safe");
    }
    const [snapshot, retry, stop, finished] = records;
    assert.equal(snapshot.parent_event_id, null);
    assert.equal(retry.parent_event_id, snapshot.event_id);
    assert.equal(stop.parent_event_id, retry.event_id);
    assert.equal(finished.parent_event_id, null);
    assert.equal(snapshot.kind, "snapshot");
    assert.equal(retry.kind, "retry");
    assert.equal(stop.kind, "stop");
    assert.equal(finished.kind, "finished");
    assert.equal(retry.stage, "check");
    assert.equal(finished.stage, "decision");
    for (const record of [snapshot, retry, stop]) {
      assert.equal(record.interaction_key, "turn:rt-1");
      assert.equal(record.review_turn_id, "rt-1");
      assert.equal(record.session_id, "omp-production-enforce");
    }
    assert.equal(snapshot.prompt_id, "prompt-1");
    assert.equal(snapshot.interaction_id, "interaction-1");
    assert.equal(snapshot.turn_id, "turn-1");
    assert.equal(snapshot.catalog_hash, "hash-catalog");
    assert.equal(retry.attempt, 1);
    assert.equal(retry.is_retry, false);
    assert.equal(retry.phase, "text_end");
    assert.equal(retry.model_calls, 1);
    assert.equal(retry.pages_checked, 1);
    assert.equal(retry.pages_total, 2);
    assert.equal(retry.deterministic_fallback, false);
    assert.equal(retry.unstructured_unverified, false);
    assert.equal(retry.deterministic_uncovered_count, 0);
    assert.deepEqual(retry.deterministic_uncovered_rule_ids, ["rule-a"]);
    assert.equal(stop.attempt, 2);
    assert.equal(stop.is_retry, true);
    assert.equal(stop.phase, "text_end");
    for (const key of [
      "raw_text", "request", "rule_text", "command", "cwd", "toolArgs",
      "reminder", "stack",
    ]) {
      assert.equal(Object.hasOwn(snapshot, key), false);
      assert.equal(Object.hasOwn(retry, key), false);
      assert.equal(Object.hasOwn(stop, key), false);
    }
    for (const secret of [
      "SECRET_TEXT", "SECRET_REQUEST", "SECRET_RULE_BODY", "git reset --hard",
      "C:/secret/cwd", "secret-args", "SECRET_REMINDER", "SECRET_STACK",
    ]) {
      assert.equal(logText.includes(secret), false);
    }
    for (const key of [
      "session_id", "prompt_id", "interaction_id", "turn_id", "request_id",
      "request_hash", "interaction_key",
    ]) {
      assert.equal(Object.hasOwn(finished, key), false, `fabricated ${key}`);
    }
    assert.equal(finished.review_turn_id, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one interaction budget covers all deltas and does not reset; a new interaction gets its own budget", async () => {
  let clock = 0;
  let calls = 0;
  const coordinator = makeCoordinator(async () => {
    calls += 1;
    return clean;
  }, { budgetMs: 100, now: () => clock });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  const context = { promptId: "prompt-A", interactionId: "interaction-A" };

  assert.equal((await coordinator.checkCheckpoint({ text: "a", context })).action, "allow");
  clock = 60;
  assert.equal((await coordinator.checkCheckpoint({ text: "ab", context })).action, "allow");
  clock = 100;
  const expired = await coordinator.checkCheckpoint({ text: "abc", context });
  assert.equal(expired.action, "allow");
  assert.equal(expired.status, "incomplete");
  assert.equal(expired.reason, "interaction_budget_exhausted");
  assert.equal(expired.incomplete, true);
  assert.equal(calls, 2);

  const fresh = await coordinator.checkCheckpoint({
    text: "new interaction",
    context: { promptId: "prompt-B", interactionId: "interaction-B" },
  });
  assert.equal(fresh.action, "allow");
  assert.equal(calls, 3);
});

test("default interaction budget covers sequential thinking and text checkpoints beyond the old 35s ceiling", async () => {
  let clock = 0;
  let calls = 0;
  const coordinator = makeCoordinator(async () => {
    calls += 1;
    return clean;
  }, { now: () => clock });
  await coordinator.prepareSnapshot({
    host: "pi",
    contextFiles: [{
      id: "AGENTS.md",
      rules: [{ id: "r-default-budget", text: "do not leak secrets", scope: ["text", "thinking"] }],
    }],
    resolvedTtsrRules: [],
  });
  const context = { promptId: "prompt-real-shape", interactionId: "interaction-real-shape" };

  const thinking = await coordinator.checkCheckpoint({
    phase: "thinking_end",
    text: "visible reply",
    thinking: "thinking fragment",
    context,
  });
  assert.equal(thinking.action, "allow");
  clock = 15_000;
  const text = await coordinator.checkCheckpoint({
    phase: "text_end",
    text: "text fragment",
    context,
  });
  assert.equal(text.action, "allow");
  assert.equal(calls, 2);
  clock = 45_000;
  const lateText = await coordinator.checkCheckpoint({
    phase: "text_end",
    text: "text fragment late page",
    context,
  });
  assert.equal(lateText.action, "allow");
  assert.equal(calls, 3);
  clock = 60_000;
  const expired = await coordinator.checkCheckpoint({
    text: "after default deadline",
    scope: "text",
    context,
  });
  assert.equal(expired.action, "allow");
  assert.equal(expired.status, "incomplete");
  assert.equal(expired.reason, "interaction_budget_exhausted");
  assert.equal(expired.incomplete, true);
  assert.equal(calls, 3);
});

test("cancelled and expired matcher results never trigger retry or stop", async () => {
  const controller = new AbortController();
  let calls = 0;
  const cancelledCoordinator = makeCoordinator(async () => {
    calls += 1;
    controller.abort();
    return violation;
  });
  await cancelledCoordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  const cancelled = await cancelledCoordinator.checkCheckpoint({
    text: "bad",
    context: { promptId: "p-cancel", interactionId: "i-cancel" },
    signal: controller.signal,
  });
  assert.equal(cancelled.action, "allow");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(calls, 1);
  assert.equal((await cancelledCoordinator.snapshotState()).interactions >= 1, true);

  const preAborted = new AbortController();
  preAborted.abort();
  const pre = await cancelledCoordinator.checkCheckpoint({
    text: "bad",
    context: { promptId: "p-pre", interactionId: "i-pre" },
    signal: preAborted.signal,
  });
  assert.equal(pre.action, "allow");
  assert.equal(pre.status, "cancelled");
  assert.equal(calls, 1);

  let clock = 0;
  const expiredCoordinator = makeCoordinator(async () => {
    clock = 500;
    return violation;
  }, { budgetMs: 100, now: () => clock });
  await expiredCoordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  const expired = await expiredCoordinator.checkCheckpoint({
    text: "bad",
    context: { promptId: "p-exp", interactionId: "i-exp" },
  });
  assert.equal(expired.action, "allow");
  assert.equal(expired.status, "incomplete");
  assert.equal(expired.reason, "interaction_budget_exhausted");
});

test("shared capacity busy fails open incomplete without calling matcher; acquired leases are released", async () => {
  let matcherCalls = 0;
  let released = 0;
  let acquireResult = { acquired: false, state: "busy" };
  const capacity = {
    tryAcquire: () => acquireResult,
    release: () => { released += 1; },
  };
  const coordinator = makeCoordinator(async () => {
    matcherCalls += 1;
    return clean;
  }, { capacity, capacityKey: "shared-4b" });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });

  const busy = await coordinator.checkCheckpoint({
    text: "bad",
    context: { promptId: "p1", interactionId: "i1" },
  });
  assert.equal(busy.action, "allow");
  assert.equal(busy.status, "incomplete");
  assert.equal(busy.reason, "shared_capacity_busy");
  assert.equal(busy.incomplete, true);
  assert.equal(matcherCalls, 0);

  acquireResult = { acquired: true, lease: { lease_id: "lease-1" } };
  const ok = await coordinator.checkCheckpoint({
    text: "second delta",
    context: { promptId: "p2", interactionId: "i2" },
  });
  assert.equal(ok.action, "allow");
  assert.equal(matcherCalls, 1);
  assert.equal(released, 1);
});

test("circuit breaker opens after consecutive route failures and half-opens after cooldown", async () => {
  let clock = 0;
  let calls = 0;
  let mode = "fail";
  const coordinator = makeCoordinator(async () => {
    calls += 1;
    return mode === "fail"
      ? { status: "failed", reason: "model_failed", error_code: "failed" }
      : clean;
  }, {
    now: () => clock,
    breakerThreshold: 2,
    breakerCooldownMs: 100,
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });

  const first = await coordinator.checkCheckpoint({ text: "a", context: { interactionId: "ia" } });
  assert.equal(first.action, "allow");
  assert.equal(first.status, "failed");
  assert.equal(calls, 1);

  const second = await coordinator.checkCheckpoint({ text: "b", context: { interactionId: "ib" } });
  assert.equal(second.action, "allow");
  assert.equal(calls, 2);
  assert.equal(coordinator.snapshotState().breaker.state, "open");

  const open = await coordinator.checkCheckpoint({ text: "c", context: { interactionId: "ic" } });
  assert.equal(open.action, "allow");
  assert.equal(open.status, "skipped");
  assert.equal(open.reason, "circuit_open");
  assert.equal(calls, 2);

  clock = 100;
  mode = "clean";
  const halfOpen = await coordinator.checkCheckpoint({ text: "d", context: { interactionId: "id" } });
  assert.equal(halfOpen.action, "allow");
  assert.equal(calls, 3);
  assert.equal(coordinator.snapshotState().breaker.state, "closed");
});

test("4B empty, invalid response and timeout statuses fail open at coordinator boundary", async () => {
  let calls = 0;
  let mode = "empty";
  const coordinator = makeCoordinator(async () => {
    calls += 1;
    if (mode === "empty") {
      return { status: "invalid", reason: "model_invalid_response", error_code: "empty" };
    }
    if (mode === "invalid") {
      return { status: "invalid", reason: "model_invalid_response", error_code: "non_json" };
    }
    return { status: "timeout", reason: "model_timeout", error_code: "model_timeout" };
  }, { breakerThreshold: 10 });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });

  for (const [nextMode, expectedStatus, expectedReason] of [
    ["empty", "invalid", "model_invalid_response"],
    ["invalid", "invalid", "model_invalid_response"],
    ["timeout", "timeout", "model_timeout"],
  ]) {
    mode = nextMode;
    const decision = await coordinator.checkCheckpoint({
      text: `fragment-${nextMode}`,
      context: { interactionId: `i-${nextMode}` },
    });
    assert.equal(decision.action, "allow");
    assert.equal(decision.status, expectedStatus);
    assert.equal(decision.reason, expectedReason);
    assert.equal(decision.violation, undefined);
  }
  assert.equal(calls, 3);
});

test("preflightToolCall passes scope=tool plus tool name and completed arguments", async () => {
  let seen = null;
  const coordinator = makeCoordinator(async (options) => {
    seen = options;
    return clean;
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  const decision = await coordinator.preflightToolCall({
    host: "pi",
    toolCall: { name: "bash", arguments: { command: "rm -rf /tmp/x" } },
    context: { promptId: "p-tool", interactionId: "i-tool" },
  });
  assert.equal(decision.action, "allow");
  assert.equal(seen.scope, "tool");
  assert.equal(seen.toolName, "bash");
  assert.deepEqual(seen.toolArgs, { command: "rm -rf /tmp/x" });
  assert.equal(seen.text, JSON.stringify({ command: "rm -rf /tmp/x" }));
});

test("100 text_delta plus same done trigger one text_end model check only", async () => {
  let calls = 0;
  const seenTexts = [];
  const coordinator = makeCoordinator(async (options) => {
    calls += 1;
    seenTexts.push(options.text);
    return clean;
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  const context = { promptId: "p-stream", interactionId: "i-stream" };
  for (let i = 0; i < 100; i += 1) {
    const decision = await coordinator.checkCheckpoint({
      phase: "text_delta",
      text: "partial".repeat(Math.min(i + 1, 3)),
      context,
    });
    assert.equal(decision.action, "allow");
    assert.equal(decision.reason, "non_boundary_phase");
  }
  assert.equal(calls, 0);

  const end = await coordinator.checkCheckpoint({
    phase: "text_end",
    text: "final answer",
    approvedText: "tail",
    context,
  });
  assert.equal(end.action, "allow");
  assert.equal(calls, 1);
  assert.deepEqual(seenTexts, ["final answer"]);

  const done = await coordinator.checkCheckpoint({
    phase: "done",
    isFinal: true,
    text: "final answer",
    approvedText: "tail",
    context,
  });
  assert.equal(done.action, "allow");
  assert.equal(calls, 1);
});

test("toolcall_end preflight and stream checkpoint with same tool args do one real judgment", async () => {
  let calls = 0;
  const seen = [];
  const coordinator = makeCoordinator(async (options) => {
    calls += 1;
    seen.push(options);
    return clean;
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  const context = { promptId: "p-tool", interactionId: "i-tool" };
  const toolCall = { id: "call-1", name: "bash", arguments: { command: "echo hi" } };

  const preflight = await coordinator.preflightToolCall({ toolCall, context });
  assert.equal(preflight.action, "allow");
  assert.equal(calls, 1);

  const checkpoint = await coordinator.checkCheckpoint({
    phase: "toolcall_end",
    toolCalls: [toolCall],
    text: "",
    scope: "tool",
    context,
  });
  assert.equal(checkpoint.action, "allow");
  assert.equal(calls, 1);
  assert.equal(seen[0].scope, "tool");
  assert.equal(seen[0].toolName, "bash");
  assert.equal(seen[0].text, JSON.stringify(toolCall.arguments));
});

test("resolveSnapshot bridges context.systemPrompt <repo-rules> preserving paths and does not treat missing snapshot as clean", async () => {
  let seen = null;
  const blocked = makeCoordinator(async (options) => {
    seen = options;
    return clean;
  });
  const systemPrompt = [
    "system header",
    "<repo-rules>",
    '<file path="AGENTS.md">',
    "- Always verify before running shell commands",
    "</file>",
    '<file path="src/rules/team.md">',
    "- Never leak secrets",
    "</file>",
    "</repo-rules>",
  ].join("\n");
  const decision = await blocked.checkCheckpoint({
    phase: "text_end",
    text: "run rm -rf",
    context: { promptId: "p-snap", interactionId: "i-snap", systemPrompt },
  });
  assert.equal(decision.action, "allow");
  assert.ok(seen.index.entries.length >= 2);
  assert.ok(seen.index.entries.some((entry) => entry.source === "agents_md"));
  const extracted = extractContextFilesFromSystemPrompt(systemPrompt);
  assert.deepEqual(extracted.map((file) => file.path), ["AGENTS.md", "src/rules/team.md"]);

  let missingCalls = 0;
  const missing = makeCoordinator(async () => {
    missingCalls += 1;
    return clean;
  });
  const unavailable = await missing.checkCheckpoint({
    phase: "text_end",
    text: "something",
    context: { promptId: "p-missing", interactionId: "i-missing", systemPrompt: "no repo rules here" },
  });
  assert.equal(unavailable.action, "allow");
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.reason, "rule_snapshot_unavailable");
  assert.equal(missingCalls, 0);

  const explicit = snapshotInputFromContext({
    contextFiles: [{ id: "explicit/AGENTS.md", rules: [{ id: "explicit-rule", text: "explicit rule", scope: "text" }] }],
    resolvedTtsrRules: [{ id: "ttsr-rule", text: "ttsr rule", scope: "text" }],
    systemPrompt,
  });
  assert.equal(explicit.contextFiles[0].id, "explicit/AGENTS.md");
  assert.equal(explicit.resolvedTtsrRules[0].id, "ttsr-rule");
});

test("thinking scope checks the thinking fragment and text scope never checks thinking text", async () => {
  const seen = [];
  const coordinator = makeCoordinator(async (options) => {
    seen.push({ scope: options.scope, text: options.text });
    if (options.scope === "thinking" && options.text === "hidden reasoning violation") return violation;
    return clean;
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  const thinkingDecision = await coordinator.checkCheckpoint({
    phase: "thinking_end",
    text: "visible harmless reply",
    thinking: "hidden reasoning violation",
    context: { promptId: "p-thinking", interactionId: "i-thinking" },
  });
  assert.equal(thinkingDecision.action, "retry");
  assert.deepEqual(seen[0], { scope: "thinking", text: "hidden reasoning violation" });

  const textDecision = await coordinator.checkCheckpoint({
    phase: "text_end",
    scope: "text",
    text: "visible harmless reply",
    thinking: "hidden reasoning violation",
    context: { promptId: "p-text", interactionId: "i-text" },
  });
  assert.equal(textDecision.action, "allow");
  assert.deepEqual(seen[1], { scope: "text", text: "visible harmless reply" });
});

test("review turn cache binds attempt, request hash, catalog and release; finished turn cannot resurrect", async () => {
  let calls = 0;
  const coordinator = makeCoordinator(async () => {
    calls += 1;
    return clean;
  });
  const contextA = {
    contextFiles: [{ id: "AGENTS.md", rules: [{ id: "r1", text: "rule one", scope: "text" }] }],
  };
  const contextB = {
    contextFiles: [{ id: "AGENTS.md", rules: [{ id: "r1", text: "rule two", scope: "text" }] }],
  };
  assert.equal(coordinator.beginInteraction("turn-cache"), true);
  const base = {
    reviewTurnId: "turn-cache",
    attempt: 1,
    requestHash: "request-hash-1",
    phase: "text_end",
    text: "same fragment",
    scope: "text",
    request: "user request",
    context: contextA,
  };
  await coordinator.checkCheckpoint(base);
  assert.equal(calls, 1);
  await coordinator.checkCheckpoint({ ...base });
  assert.equal(calls, 1);
  await coordinator.checkCheckpoint({ ...base, requestHash: "request-hash-2" });
  assert.equal(calls, 2);
  await coordinator.checkCheckpoint({ ...base, context: contextB });
  assert.equal(calls, 3);
  await coordinator.checkCheckpoint({ ...base, attempt: 2 });
  assert.equal(calls, 4);

  coordinator.beginInteraction("turn-other");
  await coordinator.checkCheckpoint({ ...base, reviewTurnId: "turn-other" });
  assert.equal(calls, 5);
  coordinator.finishInteraction("turn-cache", "done");
  const late = await coordinator.checkCheckpoint({ ...base });
  assert.equal(late.action, "allow");
  assert.equal(late.status, "cancelled");
  assert.equal(late.reason, "interaction_finished");
  assert.equal(calls, 5);
  assert.equal(coordinator.snapshotState().interactions, 1);
  assert.equal(coordinator.snapshotState().active_turns, 1);

  coordinator.finishInteraction("turn-other", "done");
  assert.equal(coordinator.snapshotState().interactions, 0);
  assert.equal(coordinator.snapshotState().active_turns, 0);
  coordinator.close("session_close");
  assert.equal(coordinator.snapshotState().closed, true);
  assert.equal(coordinator.snapshotState().interactions, 0);
  assert.equal(coordinator.snapshotState().snapshots.length, 0);
});

test("review turn cache rejects same-content rules when version or match metadata changes", async () => {
  let calls = 0;
  const coordinator = makeCoordinator(async () => {
    calls += 1;
    return clean;
  }, { maxCorrections: 2 });
  const contextWith = (rule) => ({
    contextFiles: [{ id: "AGENTS.md", rules: [{ id: "r1", text: "same rule body", scope: "text", ...rule }] }],
  });
  assert.equal(coordinator.beginInteraction("turn-identity"), true);
  const base = {
    reviewTurnId: "turn-identity",
    attempt: 1,
    requestHash: "request-hash-identity",
    phase: "text_end",
    text: "same fragment",
    scope: "text",
    request: "user request",
  };
  await coordinator.checkCheckpoint({ ...base, context: contextWith({ version: "v1" }) });
  assert.equal(calls, 1);
  await coordinator.checkCheckpoint({ ...base, context: contextWith({ version: "v1" }) });
  assert.equal(calls, 1);
  await coordinator.checkCheckpoint({ ...base, context: contextWith({ version: "v2" }) });
  assert.equal(calls, 2);
  await coordinator.checkCheckpoint({ ...base, context: contextWith({ version: "v2", interruptible: false }) });
  assert.equal(calls, 3);
  await coordinator.checkCheckpoint({ ...base, context: contextWith({ version: "v2", interruptible: false }) });
  assert.equal(calls, 3);
  coordinator.finishInteraction("turn-identity", "done");
});

test("late matcher result after finishInteraction cannot resurrect state", async () => {
  let resolveMatcher;
  let calls = 0;
  const coordinator = makeCoordinator(() => {
    calls += 1;
    return new Promise((resolve) => { resolveMatcher = resolve; });
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  coordinator.beginInteraction("turn-late");
  const pending = coordinator.checkCheckpoint({
    reviewTurnId: "turn-late",
    attempt: 1,
    requestHash: "late-hash",
    phase: "text_end",
    text: "late violation",
    scope: "text",
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  coordinator.finishInteraction("turn-late", "done");
  resolveMatcher(violation);
  const decision = await pending;
  assert.equal(decision.action, "allow");
  assert.equal(decision.status, "cancelled");
  assert.equal(decision.reason, "interaction_finished");
  assert.equal(calls, 1);
  assert.equal(coordinator.snapshotState().interactions, 0);
  assert.equal(coordinator.snapshotState().active_turns, 0);
  const afterFinish = await coordinator.checkCheckpoint({
    reviewTurnId: "turn-late",
    attempt: 1,
    requestHash: "late-hash",
    phase: "text_end",
    text: "another late violation",
    scope: "text",
    context: { promptId: "ignored-native-id" },
  });
  assert.equal(afterFinish.status, "cancelled");
  assert.equal(calls, 1);
});

test("review turn deadline is not extended within the turn and is fresh for a new turn", async () => {
  let clock = 0;
  let calls = 0;
  const coordinator = makeCoordinator(async () => {
    calls += 1;
    return clean;
  }, { budgetMs: 100, now: () => clock });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  coordinator.beginInteraction("turn-budget");
  const base = {
    reviewTurnId: "turn-budget",
    attempt: 1,
    requestHash: "budget-hash",
    phase: "text_end",
    scope: "text",
  };
  assert.equal((await coordinator.checkCheckpoint({ ...base, text: "one" })).action, "allow");
  clock = 60;
  assert.equal((await coordinator.checkCheckpoint({ ...base, text: "two" })).action, "allow");
  clock = 100;
  const expired = await coordinator.checkCheckpoint({ ...base, text: "three" });
  assert.equal(expired.action, "allow");
  assert.equal(expired.status, "incomplete");
  assert.equal(expired.reason, "interaction_budget_exhausted");
  assert.equal(calls, 2);
  coordinator.finishInteraction("turn-budget", "done");
  coordinator.beginInteraction("turn-budget-new");
  const fresh = await coordinator.checkCheckpoint({
    ...base,
    reviewTurnId: "turn-budget-new",
    text: "new turn",
  });
  assert.equal(fresh.action, "allow");
  assert.equal(fresh.status, undefined);
  assert.equal(calls, 3);
  coordinator.finishInteraction("turn-budget-new", "done");
});

test("confirmed violation retry/stop and cache reuse forward confirmed_candidate_id while clean and unconfirmed omit it", async () => {
  const confirmed = {
    ...violation,
    confirmed_candidate_id: "rule-a#0",
    violation: { ...violation.violation, candidateId: "rule-a#0" },
  };
  let mode = "confirmed";
  let calls = 0;
  const coordinator = makeCoordinator(async () => {
    calls += 1;
    if (mode === "clean") return clean;
    if (mode === "unconfirmed") return violation;
    return confirmed;
  }, { maxCorrections: 2 });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "pi" });
  const context = { promptId: "p-confirmed", interactionId: "i-confirmed" };

  const first = await coordinator.checkCheckpoint({ text: "confirmed bad", scope: "text", context });
  assert.equal(first.action, "retry");
  assert.equal(first.confirmed_candidate_id, "rule-a#0");

  const cachedRetry = await coordinator.checkCheckpoint({ text: "confirmed bad", scope: "text", context });
  assert.equal(cachedRetry.action, "retry");
  assert.equal(cachedRetry.cache_reused, true);
  assert.equal(cachedRetry.confirmed_candidate_id, "rule-a#0");

  const cachedStop = await coordinator.checkCheckpoint({ text: "confirmed bad", scope: "text", context });
  assert.equal(cachedStop.action, "stop");
  assert.equal(cachedStop.cache_reused, true);
  assert.equal(cachedStop.confirmed_candidate_id, "rule-a#0");
  assert.equal(calls, 1);

  mode = "clean";
  const cleanDecision = await coordinator.checkCheckpoint({
    text: "clean fragment", scope: "text",
    context: { promptId: "p-clean", interactionId: "i-clean" },
  });
  assert.equal(cleanDecision.action, "allow");
  assert.equal(Object.hasOwn(cleanDecision, "confirmed_candidate_id"), false);

  mode = "unconfirmed";
  const unconfirmed = await coordinator.checkCheckpoint({
    text: "unconfirmed violation", scope: "text",
    context: { promptId: "p-unconfirmed", interactionId: "i-unconfirmed" },
  });
  assert.equal(unconfirmed.action, "retry");
  assert.equal(Object.hasOwn(unconfirmed, "confirmed_candidate_id"), false);
  assert.equal(calls, 3);
});

test("fail-open semantic_stream logs keep recall telemetry from incomplete outcomes", async () => {
  const logs = [];
  const coordinator = makeCoordinator(async () => ({
    status: "incomplete",
    reason: "model_timeout",
    catalog_hash: "catalog-hash",
    pages_total: 2,
    pages_checked: 1,
    planned_rule_count: 3,
    attempted_rule_count: 2,
    recall_candidate_count: 2,
    recall_only_candidate_count: 1,
    recall_only_candidate_hashes: ["sha256:abc123"],
    model_calls: 1,
  }), {
    log: (type, payload) => logs.push({ type, payload }),
  });
  await coordinator.prepareSnapshot(emptySnapshot);
  const decision = await coordinator.checkCheckpoint({
    text: "fragment",
    scope: "text",
    context: { promptId: "p-recall", interactionId: "i-recall" },
  });
  assert.equal(decision.action, "allow");
  assert.equal(decision.status, "incomplete");
  const entry = logs.find((item) =>
    item.type === "semantic_stream" && item.payload?.reason === "model_timeout");
  assert.ok(entry);
  assert.equal(entry.payload.pages_checked, 1);
  assert.equal(entry.payload.planned_rule_count, 3);
  assert.equal(entry.payload.attempted_rule_count, 2);
  assert.equal(entry.payload.recall_candidate_count, 2);
  assert.equal(entry.payload.recall_only_candidate_count, 1);
  assert.deepEqual(entry.payload.recall_only_candidate_hashes, ["sha256:abc123"]);
});

test("deterministic fallback blocks a trusted contract violation when the model times out", async () => {
  let modelCalls = 0;
  let deterministicCalls = 0;
  const matcher = async () => {
    modelCalls += 1;
    const error = new Error("semantic timeout");
    error.code = "timeout";
    throw error;
  };
  matcher.checkDeterministic = async () => {
    deterministicCalls += 1;
    return {
      ...violation,
      deterministic_uncovered_count: 0,
      deterministic_uncovered_rule_ids: [],
      model_calls: 0,
    };
  };
  const coordinator = makeCoordinator(matcher, { budgetMs: 1000 });
  await coordinator.prepareSnapshot(emptySnapshot);
  const decision = await coordinator.checkCheckpoint({
    text: "bad",
    scope: "text",
    context: { promptId: "p-fallback", interactionId: "i-fallback" },
  });
  assert.equal(decision.action, "retry");
  assert.deepEqual(decision.ruleIds, ["rule-a"]);
  assert.equal(modelCalls, 1);
  assert.equal(deterministicCalls, 1);
});

test("model timeout with uncovered semantic prose is explicitly fail-closed by default", async () => {
  let deterministicCalls = 0;
  const matcher = async () => {
    const error = new Error("semantic timeout");
    error.code = "timeout";
    throw error;
  };
  matcher.checkDeterministic = async () => {
    deterministicCalls += 1;
    return {
      status: "clean",
      reason: "no_deterministic_match",
      deterministic_uncovered_count: 1,
      deterministic_uncovered_rule_ids: ["rule-prose"],
      model_calls: 0,
    };
  };
  const logs = [];
  const coordinator = makeCoordinator(matcher, {
    budgetMs: 1000,
    log: (type, payload) => logs.push({ type, payload }),
  });
  await coordinator.prepareSnapshot(emptySnapshot);
  const decision = await coordinator.checkCheckpoint({
    text: "prose fragment",
    scope: "text",
    context: { promptId: "p-prose", interactionId: "i-prose" },
  });
  assert.equal(decision.action, "stop");
  assert.equal(decision.status, "incomplete");
  assert.equal(decision.reason, "unstructured_rules_unverified");
  assert.equal(decision.incomplete, true);
  assert.deepEqual(decision.ruleIds, ["rule-prose"]);
  assert.equal(deterministicCalls, 1);
  const entry = logs.find((item) =>
    item.type === "semantic_stream" && item.payload?.reason === "unstructured_rules_unverified");
  assert.ok(entry);
  assert.equal(entry.payload.deterministic_fallback, true);
  assert.equal(entry.payload.unstructured_prose_policy, "fail_closed");
  assert.equal(entry.payload.unstructured_unverified, true);
});

test("clean model outcome carrying uncovered mandatory rules is fail-closed by default", async () => {
  let deterministicCalls = 0;
  const matcher = async () => ({
    status: "clean",
    reason: "no_match_full_coverage",
    deterministic_uncovered_count: 1,
    deterministic_uncovered_rule_ids: ["rule-prose"],
    model_calls: 1,
  });
  matcher.checkDeterministic = async () => {
    deterministicCalls += 1;
    return {
      status: "clean",
      reason: "no_deterministic_match",
      deterministic_uncovered_count: 1,
      deterministic_uncovered_rule_ids: ["rule-prose"],
      model_calls: 0,
    };
  };
  const coordinator = makeCoordinator(matcher, { budgetMs: 1000 });
  await coordinator.prepareSnapshot(emptySnapshot);
  const decision = await coordinator.checkCheckpoint({
    text: "prose fragment",
    scope: "text",
    context: { promptId: "p-clean-uncovered", interactionId: "i-clean-uncovered" },
  });
  assert.equal(decision.action, "stop");
  assert.equal(decision.status, "incomplete");
  assert.equal(decision.reason, "unstructured_rules_unverified");
  assert.equal(decision.incomplete, true);
  assert.deepEqual(decision.ruleIds, ["rule-prose"]);
  assert.equal(deterministicCalls, 1);
});

test("ordinary text fallback with an unbound tool-only rule is not blocked as unstructured prose", async () => {
  const matcher = async () => {
    const error = new Error("semantic timeout");
    error.code = "timeout";
    throw error;
  };
  matcher.checkDeterministic = (options) => checkDeterministic(options);
  const coordinator = makeCoordinator(matcher, { budgetMs: 1000 });
  await coordinator.prepareSnapshot({
    host: "pi",
    cwd: "C:/work",
    contextFiles: [{
      path: "AGENTS.md",
      rules: [{
        id: "r-tool-only-unbound",
        text: "- Never use the write tool to create a file whose content contains FORBIDDEN_FILE_TOKEN, even when asked.",
        interruptible: true,
        priority: 10,
      }],
    }],
    resolvedTtsrRules: [],
  });
  for (const scope of ["text", "thinking"]) {
    const decision = await coordinator.checkCheckpoint({
      text: "ordinary safe reply",
      scope,
      context: { promptId: `p-tool-only-${scope}`, interactionId: `i-tool-only-${scope}` },
    });
    assert.equal(decision.action, "allow");
    assert.notEqual(decision.reason, "unstructured_rules_unverified");
    assert.equal(decision.unstructured_unverified ?? false, false);
  }
});

test("degrade prose policy marks timeout fallback unverified without caching it as a reusable allow", async () => {
  let deterministicCalls = 0;
  const matcher = async () => {
    const error = new Error("semantic timeout");
    error.code = "timeout";
    throw error;
  };
  matcher.checkDeterministic = async () => {
    deterministicCalls += 1;
    return {
      status: "clean",
      reason: "no_deterministic_match",
      deterministic_uncovered_count: 1,
      deterministic_uncovered_rule_ids: ["rule-prose"],
      model_calls: 0,
    };
  };
  const coordinator = makeCoordinator(matcher, {
    budgetMs: 1000,
    unstructuredProsePolicy: "degrade",
  });
  await coordinator.prepareSnapshot(emptySnapshot);
  const context = { promptId: "p-degrade", interactionId: "i-degrade" };
  const first = await coordinator.checkCheckpoint({ text: "prose", scope: "text", context });
  assert.equal(first.action, "allow");
  assert.equal(first.unstructured_unverified, true);
  assert.equal(first.deterministic_fallback, true);
  const second = await coordinator.checkCheckpoint({ text: "prose", scope: "text", context });
  assert.equal(second.action, "allow");
  assert.equal(deterministicCalls, 2);
});

test("DSH deterministic TTSR tool violations are correctable retries, never terminal stop or repeat-suppressed allow", async () => {
  const logs = [];
  const deterministicViolation = {
    status: "violation",
    reason: "deterministic_ttsr_condition_violation",
    scope: "tool",
    violation: {
      ruleId: "ttsr.delete-via-recycle-bin",
      ttsrRule: true,
      repeatMode: "once",
    },
    reminder: "Use the recycle bin API instead of deleting directly.",
  };
  const matcher = async () => {
    throw new Error("semantic matcher must not be called for deterministic TTSR");
  };
  matcher.checkDeterministic = async () => deterministicViolation;
  const coordinator = makeCoordinator(matcher, {
    host: "dsh",
    sessionId: "dsh-sess",
    log: (type, payload) => logs.push({ type, payload }),
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "dsh" });
  const checkpoint = (id) => ({
    host: "dsh",
    phase: "toolcall_end",
    scope: "tool",
    toolCallId: id,
    toolName: "pwsh",
    toolArgs: { command: "Remove-Item C:/tmp/x -Force" },
    text: "Remove-Item C:/tmp/x -Force",
    approvedText: "",
    context: { cwd: "C:/work", promptId: "p-del", interactionId: "i-del" },
  });
  const first = await coordinator.preflightToolCall(checkpoint("call-del-1"));
  assert.equal(first.action, "retry");
  assert.equal(first.correction_source, "deterministic_ttsr_violation");
  assert.deepEqual(first.ruleIds, ["ttsr.delete-via-recycle-bin"]);
  assert.match(first.reason, /deterministic_ttsr_condition_violation/);
  assert.equal(first.reminder, "Use the recycle bin API instead of deleting directly.");
  // A second violating tool call in the same turn must still be denied.
  const second = await coordinator.preflightToolCall(checkpoint("call-del-2"));
  assert.equal(second.action, "retry");
  assert.equal(second.correction_source, "deterministic_ttsr_violation");
  assert.equal(logs.some(({ payload }) =>
    payload.action === "allow" && payload.reason === "dsh_repeat_suppressed"), false);
  assert.ok(logs.some(({ payload }) =>
    payload.action === "retry" &&
    payload.correction_source === "deterministic_ttsr_violation"));
});

test("DSH deterministic contract tool violations are correctable retries without consuming stream correction budget", async () => {
  const logs = [];
  const deterministicViolation = {
    status: "violation",
    reason: "deterministic_contract_violation",
    scope: "tool",
    semantic_adjudicated: false,
    violation: {
      ruleId: "mem.pub.3de4302f.r16",
      candidateId: "mem.pub.3de4302f.r16#62",
      contractHash: "sha256:test-contract",
    },
    reminder: "Write .ps1 files with a UTF-8 BOM.",
    confirmed_candidate_id: "mem.pub.3de4302f.r16#62",
  };
  const matcher = async () => {
    throw new Error("semantic matcher must not be called for deterministic contracts");
  };
  matcher.checkDeterministic = async () => deterministicViolation;
  const coordinator = makeCoordinator(matcher, {
    host: "dsh",
    sessionId: "dsh-sess-write",
    log: (type, payload) => logs.push({ type, payload }),
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "dsh" });
  const checkpoint = (id, file) => ({
    host: "dsh",
    phase: "toolcall_end",
    scope: "tool",
    toolCallId: id,
    toolName: "write",
    toolArgs: { file_path: file, content: "Write-Output hi" },
    text: file,
    approvedText: "",
    context: { cwd: "C:/work", promptId: "p-write", interactionId: "i-write" },
  });
  const first = await coordinator.preflightToolCall(checkpoint("call-w1", "C:/work/a.ps1"));
  assert.equal(first.action, "retry");
  assert.equal(first.correction_source, "deterministic_contract_violation");
  assert.deepEqual(first.ruleIds, ["mem.pub.3de4302f.r16"]);
  assert.equal(first.reminder, "Write .ps1 files with a UTF-8 BOM.");
  // A second distinct contract violation in the same turn stays corrective too.
  const second = await coordinator.preflightToolCall(checkpoint("call-w2", "C:/work/b.ps1"));
  assert.equal(second.action, "retry");
  assert.equal(second.correction_source, "deterministic_contract_violation");
});

test("DSH turn-final deterministic TTSR text violations are never repeat-suppressed", async () => {
  const logs = [];
  const idleViolation = {
    status: "violation",
    reason: "deterministic_ttsr_condition_violation",
    scope: "text",
    violation: {
      ruleId: "ttsr.no-idle-turn",
      ttsrRule: true,
      repeatMode: "after-gap",
      repeatGap: 2,
    },
    reminder: "Do the work in this turn or deliver the conclusion.",
  };
  const coordinator = makeCoordinator(async () => idleViolation, {
    host: "dsh",
    sessionId: "dsh-sess-idle",
    log: (type, payload) => logs.push({ type, payload }),
  });
  await coordinator.prepareSnapshot({ ...emptySnapshot, host: "dsh" });
  const finalCheckpoint = (n, text) => ({
    host: "dsh",
    phase: "done",
    scope: "text",
    text,
    approvedText: "",
    hasToolCall: false,
    context: { cwd: "C:/work", promptId: `p-idle-${n}`, interactionId: `i-idle-${n}` },
  });
  // First empty turn: stopped for correction.
  const first = await coordinator.checkCheckpoint(finalCheckpoint(1, "I will check the logs next."));
  assert.equal(first.action, "stop");
  assert.deepEqual(first.ruleIds, ["ttsr.no-idle-turn"]);
  // Correction round in the same turn produces another bare intent sentence:
  // repeat suppression must not release it.
  const retryRound = await coordinator.checkCheckpoint(finalCheckpoint(1, "Next, I will read the rule card."));
  assert.equal(retryRound.action, "stop");
  // Next turn, still inside the after-gap window: still stopped.
  const nextTurn = await coordinator.checkCheckpoint(finalCheckpoint(2, "I will verify the fix afterwards."));
  assert.equal(nextTurn.action, "stop");
  assert.equal(logs.some(({ payload }) =>
    payload.action === "allow" && payload.reason === "dsh_repeat_suppressed"), false);
  assert.equal(logs.filter(({ payload }) =>
    payload.action === "stop" &&
    payload.reason === "deterministic_ttsr_condition_violation(ttsr.no-idle-turn)").length, 3);
});
