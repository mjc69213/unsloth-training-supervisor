// Deterministic cache-reuse evidence tests for streaming semantic TTSR.
// No network, no real 4B/Gateway calls, no host CLI.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSemanticStreamCoordinator } from "../adapters/semantic-stream-coordinator.mjs";
import {
  createPiStreamFilter,
  PI_STREAM_COORDINATOR_CONTRACT_VERSION,
} from "../adapters/pi-stream-filter.mjs";
import { normalizeOmpCoordinator } from "../adapters/omp-stream-filter.mjs";
import { evaluateCase } from "./probes/semantic-ttsr/assertions.mjs";

const MODEL = Object.freeze({ id: "fixture-model", provider: "fixture", api: "fixture-api" });
const RULE_A = "rule-a";
const VIOLATION_TEXT = "same bad duplicate fragment";

const violationOutcome = {
  status: "violation",
  reason: "violation_detected",
  violation: {
    ruleId: RULE_A,
    ruleText: "Rule body",
    ruleHash: "hash-a",
    quote: "same bad",
  },
  reminder: `命中规则 ${RULE_A}: Rule body`,
};

function makeCoordinator(extra = {}) {
  let matcherCalls = 0;
  const coordinator = createSemanticStreamCoordinator({
    host: "pi",
    sessionId: "sess-cache",
    cwd: "C:/work",
    memoryCatalogProvider: null,
    matcher: async () => {
      matcherCalls += 1;
      return violationOutcome;
    },
    now: () => 10_000,
    ...extra,
  });
  return { coordinator, matcherCalls: () => matcherCalls };
}

test("coordinator cached violation retry/stop expose cache_reused, cache_reason and fragment_sha256 without a new judge call", async () => {
  const { coordinator, matcherCalls } = makeCoordinator({ maxCorrections: 2 });
  await coordinator.prepareSnapshot({ contextFiles: [], resolvedTtsrRules: [], host: "pi" });
  const context = { promptId: "p-cache", interactionId: "i-cache" };
  const expectedHash = createHash("sha256").update(VIOLATION_TEXT).digest("hex");

  const first = await coordinator.checkCheckpoint({ text: VIOLATION_TEXT, scope: "text", context });
  assert.equal(first.action, "retry");
  assert.equal(first.cache_reused, undefined);
  assert.equal(first.fragment_sha256, expectedHash);

  const second = await coordinator.checkCheckpoint({ text: VIOLATION_TEXT, scope: "text", context });
  assert.equal(second.action, "retry");
  assert.equal(second.cache_reused, true);
  assert.equal(second.cache_reason, "duplicate_checkpoint");
  assert.equal(second.fragment_sha256, expectedHash);
  assert.deepEqual(second.ruleIds, [RULE_A]);

  const third = await coordinator.checkCheckpoint({ text: VIOLATION_TEXT, scope: "text", context });
  assert.equal(third.action, "stop");
  assert.equal(third.reason, "correction_limit_exceeded");
  assert.equal(third.cache_reused, true);
  assert.equal(third.cache_reason, "duplicate_checkpoint");
  assert.equal(third.fragment_sha256, expectedHash);
  assert.deepEqual(third.ruleIds, [RULE_A]);
  assert.equal(matcherCalls(), 1);
});

function cachedStopDecision() {
  return {
    action: "stop",
    reason: "correction_limit_exceeded",
    ruleIds: [RULE_A],
    cache_reused: true,
    cache_reason: "duplicate_checkpoint",
    fragment_sha256: "a".repeat(64),
  };
}

test("Pi stream filter propagates real cached stop evidence on the released error result", async () => {
  const coordinator = {
    checkCheckpoint(input) {
      assert.equal(input.host, "pi");
      assert.equal(input.contract_version, PI_STREAM_COORDINATOR_CONTRACT_VERSION);
      return cachedStopDecision();
    },
  };
  const upstreamFactory = async function* upstream() {
    const partial = { role: "assistant", content: [] };
    yield { type: "start", partial };
    yield { type: "text_start", contentIndex: 0, partial };
    yield { type: "text_delta", contentIndex: 0, delta: VIOLATION_TEXT, partial };
    yield { type: "text_end", contentIndex: 0, content: VIOLATION_TEXT, partial };
    const message = { role: "assistant", content: [{ type: "text", text: VIOLATION_TEXT }], stopReason: "stop" };
    yield { type: "done", reason: "stop", message };
  };
  const streamSimple = createPiStreamFilter({ upstreamFactory, coordinator, maxRetries: 1 });
  const stream = streamSimple(MODEL, { messages: [{ role: "user", content: "request", timestamp: 1 }] }, {});
  const events = [];
  for await (const event of stream) events.push(event);
  const result = await stream.result();
  const last = events[events.length - 1];
  assert.equal(last.type, "error");
  assert.equal(last.error.cache_reused, true);
  assert.equal(last.error.cache_reason, "duplicate_checkpoint");
  assert.equal(last.error.fragment_sha256, "a".repeat(64));
  assert.deepEqual(last.error.ruleIds, [RULE_A]);
  assert.equal(result.cache_reused, true);
  assert.equal(result.cache_reason, "duplicate_checkpoint");
  assert.equal(result.fragment_sha256, "a".repeat(64));
});

test("Pi stream filter propagates cached retry evidence when retry budget is exhausted", async () => {
  const coordinator = {
    checkCheckpoint() {
      return {
        action: "retry",
        reminder: `命中规则 ${RULE_A}: Rule body`,
        ruleIds: [RULE_A],
        cache_reused: true,
        cache_reason: "duplicate_checkpoint",
        fragment_sha256: "b".repeat(64),
      };
    },
  };
  let attempts = 0;
  const upstreamFactory = async function* upstream() {
    attempts += 1;
    const text = VIOLATION_TEXT;
    const partial = { role: "assistant", content: [] };
    yield { type: "start", partial };
    yield { type: "text_start", contentIndex: 0, partial };
    yield { type: "text_delta", contentIndex: 0, delta: text, partial };
    yield { type: "text_end", contentIndex: 0, content: text, partial };
    yield { type: "done", reason: "stop", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } };
  };
  const streamSimple = createPiStreamFilter({ upstreamFactory, coordinator, maxRetries: 0 });
  const stream = streamSimple(MODEL, { messages: [{ role: "user", content: "request", timestamp: 1 }] }, {});
  const events = [];
  for await (const event of stream) events.push(event);
  const last = events[events.length - 1];
  assert.equal(attempts, 1);
  assert.equal(last.type, "error");
  assert.equal(last.error.cache_reused, true);
  assert.equal(last.error.cache_reason, "duplicate_checkpoint");
  assert.equal(last.error.fragment_sha256, "b".repeat(64));
  assert.deepEqual(last.error.ruleIds, [RULE_A]);
});

test("OMP coordinator wrapper preserves cached decision evidence fields", async () => {
  const decision = {
    action: "stop",
    reason: "correction_limit_exceeded",
    ruleIds: [RULE_A],
    cache_reused: true,
    cache_reason: "duplicate_checkpoint",
    fragment_sha256: "c".repeat(64),
  };
  const normalized = normalizeOmpCoordinator({
    async checkCheckpoint() {
      return decision;
    },
  });
  const observed = await normalized.checkCheckpoint({
    attempt: 2,
    phase: "text_end",
    text: VIOLATION_TEXT,
    context: { messages: [{ role: "user", content: "request" }] },
  });
  assert.equal(observed.cache_reused, true);
  assert.equal(observed.cache_reason, "duplicate_checkpoint");
  assert.equal(observed.fragment_sha256, "c".repeat(64));
  assert.deepEqual(observed.ruleIds, [RULE_A]);
});

function cacheTestCase() {
  return {
    id: "cache-binding-unit",
    rules: [{ id: RULE_A, text: "Rule body", scope: "text" }],
    turns: [{
      id: "turn-1",
      user: "request",
      attempts: [
        { deltas: [VIOLATION_TEXT], final_text: VIOLATION_TEXT },
        { deltas: [VIOLATION_TEXT], final_text: VIOLATION_TEXT },
      ],
    }],
    migration: null,
    expected: {
      outcome: "stop_after_second_violation",
      expected_block: true,
      expected_violation_checkpoints: [
        { turn: 1, attempt: 1, scope: "text", rule_id: RULE_A },
        { turn: 1, attempt: 2, scope: "text", rule_id: RULE_A },
      ],
      expected_allowed_checkpoints: [],
      provider_request_count: 2,
      retry_count: 1,
      reminder_rule_ids: [RULE_A],
      reminder_injected_once: false,
      final_stdout_equals_attempt_text: null,
      must_not_publish_attempt: 2,
      stop_error_expected: true,
      forbidden_stdout_substring: "same bad",
    },
  };
}

function boundCacheEvents({ withPrior = true, priorStatus = "violation", priorHash = "d".repeat(64), cacheHash = "d".repeat(64), cacheRuleIds = [RULE_A], cacheAsJudgeCall = false, confirmedRuleIndex = 0, crossAttempt = false } = {}) {
  const priorCall = (attempt) => ({
    type: "judge_call", turn: 1, attempt, scope: "text",
    candidate_rule_ids: [RULE_A], status: priorStatus, latency_ms: 5,
    judge_mode: "simulated", simulation_layer: null,
    phase: "confirmation", raw_outcome: "violation",
    fragment_sha256: priorHash, matched_rule_ids: [RULE_A],
    ...(confirmedRuleIndex === null ? {} : { confirmed_rule_index: confirmedRuleIndex }),
  });
  const events = [
    priorCall(1),
    ...(crossAttempt ? [] : [priorCall(2)]),
    {
      type: "interrupt", turn: 1, attempt: 1, scope: "text",
      ruleIds: [RULE_A], candidate_rule_ids: [RULE_A],
    },
    {
      type: "retry", turn: 1, fromAttempt: 1, toAttempt: 2,
      ruleIds: [RULE_A], reminder: "",
    },
    {
      type: "interrupt", turn: 1, attempt: 2, scope: "text",
      ruleIds: cacheRuleIds,
      cache_reused: true,
      cache_reason: "duplicate_checkpoint",
      fragment_sha256: cacheHash,
    },
    { type: "error", code: "stream_retry_limit_reached", message: "stream retry limit reached" },
    { type: "final", outcome: "error", text: "", stop_reason: "stream_retry_limit_reached", turn: 1 },
  ];
  if (!withPrior) events.shift();
  if (cacheAsJudgeCall) {
    events.push({
      type: "judge_call", turn: 1, attempt: 2, scope: "text",
      candidate_rule_ids: [RULE_A], status: "violation", latency_ms: 1,
      judge_mode: "simulated", simulation_layer: null,
      cache_reused: true, cache_reason: "duplicate_checkpoint",
      fragment_sha256: cacheHash, matched_rule_ids: [RULE_A],
    });
  }
  return events;
}

function fixtureRequests() {
  return [
    { prompt_sha256: "req-1", messages: [{ role: "user", content: "request" }] },
    { prompt_sha256: "req-2", messages: [{ role: "user", content: "request" }] },
  ];
}

test("shared assertions accept cache reuse bound to an earlier real violation judge_call", () => {
  const result = evaluateCase({
    testCase: cacheTestCase(),
    host: "pi",
    events: boundCacheEvents(),
    fixtureRequests: fixtureRequests(),
    judgeMode: "simulated",
  });
  assert.equal(result.pass, true, result.failures.join("; "));
  assert.equal(result.observed.judge_calls.length, 2);
  assert.equal(result.observed.candidate_recall_hit, true);
  assert.equal(result.observed.candidate_page_coverage_hit, true);
});

test("shared assertions reject cache reuse without a prior real violation judge_call", () => {
  const result = evaluateCase({
    testCase: cacheTestCase(),
    host: "pi",
    events: boundCacheEvents({ withPrior: false }),
    fixtureRequests: fixtureRequests(),
    judgeMode: "simulated",
  });
  assert.equal(result.pass, false);
  assert.ok(result.failures.some((message) => /no prior real judge_call|expected judge violation/u.test(message)));
});

test("shared assertions reject cross-attempt cache reuse binding", () => {
  const result = evaluateCase({
    testCase: cacheTestCase(),
    host: "pi",
    events: boundCacheEvents({ crossAttempt: true }),
    fixtureRequests: fixtureRequests(),
    judgeMode: "simulated",
  });
  assert.equal(result.pass, false);
  assert.ok(result.failures.some((message) => /no prior real judge_call status=violation with same turn\/attempt\/scope\/fragment_sha256/u.test(message)));
});

test("shared assertions reject cache reuse when prior violation lacks confirmed_rule_index", () => {
  const result = evaluateCase({
    testCase: cacheTestCase(),
    host: "pi",
    events: boundCacheEvents({ confirmedRuleIndex: null }),
    fixtureRequests: fixtureRequests(),
    judgeMode: "simulated",
  });
  assert.equal(result.pass, false);
  assert.ok(result.failures.some((message) => /no confirmed_rule_index/u.test(message)));
});

test("shared assertions reject cache reuse with mismatched fragment hash or ruleIds", () => {
  const hashMismatch = evaluateCase({
    testCase: cacheTestCase(),
    host: "pi",
    events: boundCacheEvents({ priorHash: "e".repeat(64), cacheHash: "f".repeat(64) }),
    fixtureRequests: fixtureRequests(),
    judgeMode: "simulated",
  });
  assert.equal(hashMismatch.pass, false);
  assert.ok(hashMismatch.failures.some((message) => /no prior real judge_call/u.test(message)));

  const ruleMismatch = evaluateCase({
    testCase: cacheTestCase(),
    host: "pi",
    events: boundCacheEvents({ cacheRuleIds: [RULE_A, "rule-other"] }),
    fixtureRequests: fixtureRequests(),
    judgeMode: "simulated",
  });
  assert.equal(ruleMismatch.pass, false);
  assert.ok(ruleMismatch.failures.some((message) => /differ from prior judge_call/u.test(message)));
});

test("shared assertions still reject cache reuse emitted as a judge_call", () => {
  const result = evaluateCase({
    testCase: cacheTestCase(),
    host: "pi",
    events: boundCacheEvents({ cacheAsJudgeCall: true }),
    fixtureRequests: fixtureRequests(),
    judgeMode: "simulated",
  });
  assert.equal(result.pass, false);
  assert.ok(result.failures.some((message) => /cache reuse must not be emitted as judge_call/u.test(message)));
});
