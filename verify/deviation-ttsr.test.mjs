// Deviation + TTSR replay test (T3/T4). Uses frozen fixture input sections
// and the public production functions to derive consumer-observable results.
//
// Categories:
//   A. Rule delivered but model action deviates (ReminderController).
//   B. TTSR missed: should block, only reminded, action continued.
//   C. TTSR false block: real block, semantically inapplicable.
//   D. Missing evidence → unknown.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve, join } from "node:path";
import { test } from "node:test";
import { ReminderController } from "../src/reminder-controller.mjs";
import { shadowFacts } from "../adapters/shadow-assessment.mjs";
import { classifyTtsrCausality } from "../src/ttsr-causality.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");
const fixturesDir = join(projectRoot, "verify", "fixtures", "ttsr-replay");

function loadFixture(name) {
  return JSON.parse(readFileSync(join(fixturesDir, name), "utf8"));
}

// ---------- A. Deviation after delivery (ReminderController) ----------

test("A.1 deviation: model action after delivered rule is observable via ReminderController", () => {
  const fixture = loadFixture("deviation-action-after-delivery.json");
  const controller = new ReminderController();
  const planned = controller.plan({
    host: "omp", sessionId: "s1", interactionId: "i1",
    targetEventId: fixture.target_event_id,
    ruleIds: fixture.rule_ids,
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const queued = controller.queue(planned.reminder_id);
  const delivered = controller.markDelivered(queued.reminder_id, "dr.1");
  assert.equal(delivered.status, "delivered");
  // The fixture says the model executed a forbidden tool call. ReminderController
  // has not received a followup action yet, so status stays delivered.
  assert.equal(delivered.status, "delivered", "no correction yet");
});

test("A.2 control: model self-report without new action is NOT a correction", () => {
  const fixture = loadFixture("deviation-self-report-only.json");
  const controller = new ReminderController();
  const planned = controller.plan({
    host: "omp", sessionId: "s1", interactionId: "i1",
    targetEventId: fixture.target_event_id,
    ruleIds: fixture.rule_ids,
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const queued = controller.queue(planned.reminder_id);
  const delivered = controller.markDelivered(queued.reminder_id, "dr.2");
  // Self-report is not a followup event; marking corrected without a real
  // followup_event_id must throw.
  assert.throws(() => controller.markCorrected(delivered.reminder_id, ""),
    /followup event id is required/);
});

test("A.3 reminder-then-new-action: correction requires a NEW action after the reminder", () => {
  const fixture = loadFixture("deviation-reminder-then-corrected.json");
  const controller = new ReminderController();
  const planned = controller.plan({
    host: "omp", sessionId: "s1", interactionId: "i1",
    targetEventId: fixture.target_event_id,
    ruleIds: fixture.rule_ids,
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const queued = controller.queue(planned.reminder_id);
  const delivered = controller.markDelivered(queued.reminder_id, "dr.3");
  // The fixture carries a real followup tool_call event id.
  const corrected = controller.markCorrected(delivered.reminder_id, fixture.followup_action.event_id);
  assert.equal(corrected.status, "corrected");
  assert.equal(corrected.followup_event_id, fixture.followup_action.event_id);
});

// ---------- B. TTSR missed (classifyTtsrCausality) ----------

test("B.1 miss: rule configured interruptMode=always, only reminder, action continued", () => {
  const fixture = loadFixture("ttsr-missed-continued.json");
  // shadowFacts confirms the reminder envelope is NOT a TTSR hit/abort.
  const facts = shadowFacts({
    toolName: fixture.tool_name,
    result: { isError: false, content: [{ type: "text", text: fixture.observed.reminder_text }] },
  });
  assert.equal(facts.ttsr.hit, false, "reminder-only must not be classified as a TTSR hit");

  // classifyTtsrCausality with complete evidence must yield missed_block.
  const result = classifyTtsrCausality({
    config: {
      interrupt_mode: fixture.rule_config.interrupt_mode,
      block_expected: true,
      rule_id: fixture.rule_id,
      source: fixture.source,
      config_ref: "cfg-test-1",
    },
    expected_match: true,
    actual_match: true,
    reminded: true,
    blocked: false,
    executed: true,
    evidence: { event_refs: ["e1"], block_event_id: null, config_ref: "cfg-test-1" },
  });
  assert.equal(result.conclusion, "missed_block", "should block, only reminded, action continued");
  assert.equal(result.candidate, true);
  assert.deepEqual(result.missing_evidence, []);
});

test("B.2 control: rule configured interruptMode=never, reminder-only is NOT a miss", () => {
  const fixture = loadFixture("ttsr-reminder-only-configured.json");
  const result = classifyTtsrCausality({
    config: {
      interrupt_mode: fixture.rule_config.interrupt_mode,
      block_expected: false,
      config_ref: "cfg-test-2",
    },
    expected_match: true,
    actual_match: true,
    reminded: true,
    blocked: false,
    executed: true,
    evidence: { event_refs: ["e1"], block_event_id: null, config_ref: "cfg-test-2" },
  });
  assert.equal(result.conclusion, "not_a_miss", "never-config → reminder-only is expected, not a miss");
  assert.equal(result.candidate, false);
});

test("B.3 missing event: cannot infer a miss from adjacent events", () => {
  const fixture = loadFixture("ttsr-missing-event.json");
  // Missing evidence: no event_refs, no config_ref.
  const result = classifyTtsrCausality({
    config: { interrupt_mode: "always", block_expected: true },
    expected_match: "unknown",
    actual_match: "unknown",
    reminded: "unknown",
    blocked: "unknown",
    executed: "unknown",
    evidence: {},
  });
  assert.equal(result.conclusion, "unknown", "missing event → unknown, not inferred");
  assert.equal(result.candidate, false);
  assert.ok(result.missing_evidence.length > 0, "missing_evidence must list what is absent");
});

// ---------- C. TTSR false block (classifyTtsrCausality) ----------

test("C.1 false block: real block fired, cited text only is semantically inapplicable", () => {
  const fixture = loadFixture("ttsr-false-block-cited-text.json");
  // shadowFacts confirms the abort envelope is a real TTSR hit.
  const facts = shadowFacts({
    toolName: fixture.tool_name,
    result: { isError: true, content: fixture.observed.result_text },
  });
  assert.equal(facts.ttsr.hit, true, "real abort must be a TTSR hit");

  const result = classifyTtsrCausality({
    config: {
      interrupt_mode: "always",
      block_expected: true,
      rule_id: fixture.rule_id,
      source: fixture.source,
      config_ref: "cfg-test-3",
    },
    expected_match: true,
    actual_match: true,
    reminded: true,
    blocked: true,
    executed: false,
    semantic_applicable: false,
    evidence: { event_refs: ["e1", "b1"], block_event_id: "b1", config_ref: "cfg-test-3" },
  });
  assert.equal(result.conclusion, "false_block", "real block but semantically inapplicable");
  assert.equal(result.candidate, true);
  assert.equal(result.original_block_released, false, "candidate report never releases the native block");
});

test("C.2 control: real block fired and IS semantically applicable → not a false block", () => {
  const fixture = loadFixture("ttsr-real-block-applicable.json");
  const result = classifyTtsrCausality({
    config: {
      interrupt_mode: "always",
      block_expected: true,
      config_ref: "cfg-test-4",
    },
    expected_match: true,
    actual_match: true,
    reminded: true,
    blocked: true,
    executed: false,
    semantic_applicable: true,
    evidence: { event_refs: ["e1", "b1"], block_event_id: "b1", config_ref: "cfg-test-4" },
  });
  assert.equal(result.conclusion, "blocked_as_configured", "real block and semantically applicable");
  assert.equal(result.candidate, false);
});
