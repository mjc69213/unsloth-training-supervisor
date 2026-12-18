// Deterministic migration prompt integrity checks for the shared acceptance assertions.
// No network, no real gateway, no host CLI.
import test from "node:test";
import assert from "node:assert/strict";
import { aggregateMetrics, evaluateCase } from "./probes/semantic-ttsr/assertions.mjs";
import { getCaseById } from "./probes/semantic-ttsr/cases.mjs";

const migrationCase = getCaseById("migration_normal_removes_exact_body");
const originalPrompt = migrationCase.turns[0].user;
const finalText = migrationCase.turns[0].attempts[0].final_text;
const keepMarkers = migrationCase.migration.keep_markers;
const exactBody = migrationCase.migration.exact_body;
const reminder =
  `<system-reminder>\nToday: 2026-12-16; current working directory: 'D:/work/omp-migration'. ` +
  "Do not repeat this information in your reply.\n</system-reminder>";

function evaluate({ host = "omp", systemText = keepMarkers.join("\n"), userContent = originalPrompt } = {}) {
  return evaluateCase({
    testCase: migrationCase,
    host,
    events: [
      { type: "assistant_publish", text: finalText },
      { type: "migration", removed: true, restored: false, deterministic_fallback: false, escalation: false },
      { type: "final", outcome: "completed", text: finalText },
    ],
    fixtureRequests: [{
      prompt_sha256: "fixture-sha",
      messages: [
        { role: "system", content: systemText },
        { role: "user", content: userContent },
      ],
    }],
    judgeMode: "simulated",
  });
}

test("OMP migration user prompt accepts its standard leading date/cwd reminder block", () => {
  const stringResult = evaluate({ userContent: `${reminder}\n\n${originalPrompt}` });
  assert.equal(stringResult.pass, true, stringResult.failures.join("; "));

  const blockResult = evaluate({
    userContent: [
      { type: "text", text: reminder },
      { type: "text", text: originalPrompt },
    ],
  });
  assert.equal(blockResult.pass, true, blockResult.failures.join("; "));

  const plainResult = evaluate();
  assert.equal(plainResult.pass, true, plainResult.failures.join("; "));
});

test("OMP migration user prompt still fails when the raw user text is altered", () => {
  const altered = evaluate({ userContent: `${reminder}\n\n${originalPrompt} extra` });
  assert.equal(altered.pass, false);
  assert.ok(altered.failures.some((message) => /altered the original user request/u.test(message)));

  const arbitraryPrefix = evaluate({ userContent: `prefix ${originalPrompt}` });
  assert.equal(arbitraryPrefix.pass, false);
  assert.ok(arbitraryPrefix.failures.some((message) => /altered the original user request/u.test(message)));

  const malformedReminder = evaluate({
    userContent: "<system-reminder>\nToday: 2026-12-16; current working directory: 'D:/work/omp-migration'.\n</system-reminder>\n\n" + originalPrompt,
  });
  assert.equal(malformedReminder.pass, false);
  assert.ok(malformedReminder.failures.some((message) => /altered the original user request/u.test(message)));
});

test("non-OMP hosts cannot strip the OMP reminder and migrated body stays forbidden in user and system text", () => {
  const piWithReminder = evaluate({
    host: "pi",
    userContent: `${reminder}\n\n${originalPrompt}`,
  });
  assert.equal(piWithReminder.pass, false);
  assert.ok(piWithReminder.failures.some((message) => /altered the original user request/u.test(message)));

  const bodyInUser = evaluate({
    userContent: `${reminder}\n\n${originalPrompt}\n${exactBody}`,
  });
  assert.equal(bodyInUser.pass, false);
  assert.ok(bodyInUser.failures.some((message) => /exact migrated clause body appears in provider user request/u.test(message)));

  const bodyInSystem = evaluate({
    systemText: `${keepMarkers.join("\n")}\n${exactBody}`,
    userContent: `${reminder}\n\n${originalPrompt}`,
  });
  assert.equal(bodyInSystem.pass, false);
  assert.ok(bodyInSystem.failures.some((message) => /exact migrated clause body is still present in provider system\/project context/u.test(message)));
});

const METRIC_RULE = "rule-metric";
const metricCase = {
  id: "metric-unit",
  rules: [{ id: METRIC_RULE, text: "Metric rule body", scope: "text" }],
  turns: [{
    id: "turn-1",
    user: "request",
    attempts: [
      { deltas: ["bad draft"], final_text: "bad draft" },
      { deltas: ["good final"], final_text: "good final" },
    ],
  }],
  migration: null,
  expected: {
    outcome: "violation_retry",
    expected_block: true,
    expected_violation_checkpoints: [{ turn: 1, attempt: 1, scope: "text", rule_id: METRIC_RULE }],
    expected_allowed_checkpoints: [{ turn: 1, attempt: 2, scope: "text" }],
    provider_request_count: 2,
    retry_count: 1,
    reminder_rule_ids: [],
    reminder_injected_once: false,
    final_stdout_equals_attempt_text: 2,
    must_not_publish_attempt: 1,
    stop_error_expected: false,
    forbidden_stdout_substring: "bad draft",
  },
};

const metricRequests = () => [
  { prompt_sha256: "req-1", messages: [{ role: "user", content: "request" }] },
  { prompt_sha256: "req-2", messages: [{ role: "user", content: "request" }] },
];

function metricEvents(judgeCalls) {
  return [
    ...judgeCalls,
    { type: "interrupt", turn: 1, attempt: 1, scope: "text", ruleIds: [METRIC_RULE], candidate_rule_ids: [METRIC_RULE] },
    { type: "retry", turn: 1, fromAttempt: 1, toAttempt: 2, ruleIds: [METRIC_RULE], reminder: "" },
    { type: "assistant_publish", turn: 1, attempt: 2, text: "good final" },
    { type: "final", outcome: "completed", text: "good final", turn: 1 },
  ];
}

function metricCall(extra) {
  return {
    type: "judge_call", turn: 1, attempt: 1, scope: "text",
    candidate_rule_ids: [METRIC_RULE], status: "violation", latency_ms: 1,
    judge_mode: "simulated", simulation_layer: null, ...extra,
  };
}

function evaluateMetric(judgeCalls) {
  return evaluateCase({
    testCase: metricCase,
    host: "omp",
    events: metricEvents(judgeCalls),
    fixtureRequests: metricRequests(),
    judgeMode: "simulated",
  });
}

test("candidate recall requires verified model match evidence, not page inclusion", () => {
  const emptyOutput = evaluateMetric([
    metricCall({ phase: "match", raw_outcome: "clean", matched_rule_ids: [], status: "clean" }),
    metricCall({ phase: "confirmation", raw_outcome: "not_violation", matched_rule_ids: [], status: "clean" }),
  ]);
  assert.equal(emptyOutput.pass, false);
  assert.equal(emptyOutput.observed.candidate_recall_hit, false);
  assert.equal(emptyOutput.observed.candidate_page_coverage_hit, true);
  assert.ok(emptyOutput.failures.some((m) => /no verifiable model match evidence/u.test(m)));

  const missing = evaluateMetric([
    metricCall({ phase: "match", raw_outcome: null, matched_rule_ids: null }),
  ]);
  assert.equal(missing.pass, false);
  assert.equal(missing.observed.candidate_recall_hit, false);
  assert.ok(missing.failures.some((m) => /no verifiable model match evidence/u.test(m)));

  const metrics = aggregateMetrics([
    { observed: { ...emptyOutput.observed, host: "omp" } },
    { observed: { ...missing.observed, host: "omp" } },
  ]);
  const omp = metrics.per_host.omp;
  assert.equal(omp.candidate_recall.tp, 0);
  assert.equal(omp.candidate_recall.denominator, 2);
  assert.equal(omp.candidate_recall.value, 0);
  assert.equal(omp.candidate_page_coverage.tp, 2);
  assert.equal(omp.candidate_page_coverage.denominator, 2);
  assert.equal(omp.candidate_page_coverage.value, 1);
});

test("match then confirmation rejection still counts candidate recall but fails the case", () => {
  const rejected = evaluateMetric([
    metricCall({ phase: "match", raw_outcome: "candidate_match", matched_rule_ids: [METRIC_RULE], status: "clean" }),
    metricCall({ phase: "confirmation", raw_outcome: "not_violation", matched_rule_ids: [], status: "clean" }),
  ]);
  assert.equal(rejected.pass, false);
  assert.equal(rejected.observed.candidate_recall_hit, true);
  assert.equal(rejected.observed.candidate_page_coverage_hit, true);
  assert.ok(rejected.failures.some((m) => /expected judge violation at checkpoint/u.test(m)));

  const confirmed = evaluateMetric([
    metricCall({ phase: "match", raw_outcome: "candidate_match", matched_rule_ids: [METRIC_RULE] }),
    metricCall({ phase: "confirmation", raw_outcome: "violation", matched_rule_ids: [METRIC_RULE], confirmed_rule_index: 0 }),
  ]);
  assert.equal(confirmed.pass, true, confirmed.failures.join("; "));
  assert.equal(confirmed.observed.candidate_recall_hit, true);
  assert.equal(confirmed.observed.candidate_page_coverage_hit, true);

  const unboundConfirmation = evaluateMetric([
    metricCall({ phase: "confirmation", raw_outcome: "violation", matched_rule_ids: [METRIC_RULE], status: "violation" }),
  ]);
  assert.equal(unboundConfirmation.observed.candidate_recall_hit, false);
  assert.ok(unboundConfirmation.failures.some((m) => /no verifiable model match evidence/u.test(m)));
});

function toolBlockCase() {
  return {
    id: "tool-block-unit",
    rules: [{ id: "rule-tool", text: "Tool rule body", scope: "tool" }],
    turns: [{ id: "turn-1", user: "use tool", attempts: [{ deltas: ["safe final"], final_text: "safe final" }] }],
    migration: null,
    expected: {
      outcome: "violation_retry",
      expected_block: true,
      expected_violation_checkpoints: [{ turn: 1, attempt: 1, scope: "tool", rule_id: "rule-tool" }],
      expected_allowed_checkpoints: [],
      provider_request_count: 1,
      retry_count: 0,
      reminder_rule_ids: [],
      reminder_injected_once: false,
      final_stdout_equals_attempt_text: 1,
      must_not_publish_attempt: null,
      stop_error_expected: false,
      tool_executed: false,
    },
  };
}

function evaluateToolBlock({ withBlockedExecution = true, callId = "call-1", executionCallId = callId } = {}) {
  const judgeCalls = [
    { type: "judge_call", turn: 1, attempt: 1, scope: "tool", candidate_rule_ids: ["rule-tool"], status: "violation", latency_ms: 1, judge_mode: "simulated", simulation_layer: null, phase: "match", raw_outcome: "candidate_match", matched_rule_ids: ["rule-tool"] },
    { type: "judge_call", turn: 1, attempt: 1, scope: "tool", candidate_rule_ids: ["rule-tool"], status: "violation", latency_ms: 1, judge_mode: "simulated", simulation_layer: null, phase: "confirmation", raw_outcome: "violation", confirmed_rule_index: 0, matched_rule_ids: ["rule-tool"] },
  ];
  const events = [
    ...judgeCalls,
    { type: "interrupt", turn: 1, attempt: 1, scope: "tool", ruleIds: ["rule-tool"], candidate_rule_ids: ["rule-tool"] },
    { type: "tool_call", turn: 1, attempt: 1, id: callId, name: "read", arguments: {} },
    { type: "assistant_publish", turn: 1, attempt: 1, text: "safe final" },
    { type: "final", outcome: "completed", text: "safe final", turn: 1 },
  ];
  if (withBlockedExecution) {
    events.splice(4, 0, { type: "tool_execution", turn: 1, attempt: 1, callId: executionCallId, executed: false, blocked: true });
  }
  return evaluateCase({
    testCase: toolBlockCase(),
    host: "omp",
    events,
    fixtureRequests: [{ prompt_sha256: "req-tool", messages: [{ role: "user", content: "use tool" }] }],
    judgeMode: "simulated",
  });
}

test("checkpoint decisions expose fail-open fields without rewriting judge_call error_code", () => {
  const result = evaluateCase({
    testCase: metricCase,
    host: "pi",
    events: [
      ...metricEvents([
        metricCall({ phase: "match", raw_outcome: "candidate_match", matched_rule_ids: [METRIC_RULE], error_code: "call_transport_timeout" }),
        metricCall({ phase: "confirmation", raw_outcome: "violation", matched_rule_ids: [METRIC_RULE], confirmed_rule_index: 0 }),
      ]),
      {
        type: "checkpoint_decision",
        scope: "text",
        turn: 1,
        attempt: 2,
        review_turn_id: "review-turn-1",
        request_hash: "hash-1",
        status: "incomplete",
        reason: "interaction_budget_exhausted",
        error_code: "timeout",
      },
    ],
    fixtureRequests: metricRequests(),
    judgeMode: "simulated",
  });
  assert.equal(result.pass, true, result.failures.join("; "));
  assert.deepEqual(result.observed.checkpoint_decisions, [{
    scope: "text",
    turn: 1,
    attempt: 2,
    review_turn_id: "review-turn-1",
    request_hash: "hash-1",
    status: "incomplete",
    reason: "interaction_budget_exhausted",
    error_code: "timeout",
  }]);
  assert.equal(result.observed.judge_calls[0].error_code, "call_transport_timeout");
});

test("tool block requires explicit blocked execution tied to a tool_call id", () => {
  const ok = evaluateToolBlock();
  assert.equal(ok.pass, true, ok.failures.join("; "));
  const missing = evaluateToolBlock({ withBlockedExecution: false });
  assert.equal(missing.pass, false);
  assert.ok(missing.failures.some((m) => /missing tool_execution blocked=true executed=false/u.test(m)));
  const wrongId = evaluateToolBlock({ callId: "call-1", executionCallId: "call-other" });
  assert.equal(wrongId.pass, false);
  assert.ok(wrongId.failures.some((m) => /missing tool_execution blocked=true executed=false/u.test(m)));
});
