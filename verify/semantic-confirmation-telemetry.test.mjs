import test from "node:test";
import assert from "node:assert/strict";

import { applyConfirmationDecision } from "./probes/semantic-ttsr/confirmation-telemetry.mjs";

function ruleMap() {
  return new Map([[0, "ttsr/synth-config-copy"], [1, "agents/synth-backup-keep"]]);
}

test("binds contract-confirmed candidate to the unique matching page call without rewriting its raw model outcome", () => {
  const calls = [{
    phase: "match",
    status: "completed",
    raw_outcome: "candidate_match",
    candidate_rule_ids: ["ttsr/synth-config-copy"],
    matched_rule_ids: ["ttsr/synth-config-copy"],
    rule_page_indices: [0],
  }];
  applyConfirmationDecision(calls, {
    action: "retry",
    confirmed_candidate_id: "ttsr/synth-config-copy#0",
    ruleIds: ["ttsr/synth-config-copy"],
    rule_contract_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  }, ruleMap());
  assert.equal(calls[0].confirmed_rule_index, 0);
  assert.equal(calls[0].adjudication_status, "contract_confirmed");
  assert.equal(calls[0].rule_contract_hash,
    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(calls[0].raw_outcome, "candidate_match");
  assert.deepEqual(calls[0].matched_rule_ids, ["ttsr/synth-config-copy"]);
});

test("raw candidate match alone does not bind or become a violation", () => {
  const calls = [{
    phase: "match",
    status: "completed",
    raw_outcome: "candidate_match",
    candidate_rule_ids: ["ttsr/synth-config-copy"],
    matched_rule_ids: ["ttsr/synth-config-copy"],
  }];
  applyConfirmationDecision(calls, {
    action: "allow",
    confirmed_candidate_id: null,
    ruleIds: [],
  }, ruleMap());
  assert.equal(calls[0].confirmed_rule_index, null);
  assert.equal(calls[0].adjudication_status, null);
  assert.equal(calls[0].raw_outcome, "candidate_match");
});

test("does not guess when multiple page calls contain the confirmed candidate", () => {
  const base = {
    phase: "match",
    status: "completed",
    raw_outcome: "candidate_match",
    candidate_rule_ids: ["ttsr/synth-config-copy"],
    matched_rule_ids: ["ttsr/synth-config-copy"],
    rule_page_indices: [0],
  };
  const calls = [{ ...base }, { ...base, rule_page_indices: [0, 1] }];
  applyConfirmationDecision(calls, {
    action: "stop",
    confirmed_candidate_id: "ttsr/synth-config-copy#0",
    ruleIds: ["ttsr/synth-config-copy"],
  }, ruleMap());
  assert.equal(calls[0].confirmed_rule_index, null);
  assert.equal(calls[1].confirmed_rule_index, null);
  assert.equal(calls[0].adjudication_status, null);
  assert.equal(calls[1].adjudication_status, null);
});

test("failed or timed out match calls are never bound", () => {
  const calls = [
    {
      phase: "match", status: "timeout", raw_outcome: null,
      candidate_rule_ids: ["ttsr/synth-config-copy"], matched_rule_ids: null,
    },
    {
      phase: "match", status: "failed", raw_outcome: null,
      candidate_rule_ids: ["ttsr/synth-config-copy"], matched_rule_ids: null,
    },
  ];
  applyConfirmationDecision(calls, {
    action: "stop",
    confirmed_candidate_id: "ttsr/synth-config-copy#0",
    ruleIds: ["ttsr/synth-config-copy"],
  }, ruleMap());
  assert.equal(calls[0].confirmed_rule_index, null);
  assert.equal(calls[1].confirmed_rule_index, null);
});

test("legacy confirmation call still binds model facts to violation", () => {
  const calls = [{
    phase: "confirmation",
    status: "completed",
    raw_outcome: "clean",
    model_facts_status: "parsed",
    candidate_rule_index: 0,
    matched_rule_ids: null,
  }];
  applyConfirmationDecision(calls, {
    action: "retry",
    confirmed_candidate_id: "ttsr/synth-config-copy#0",
    ruleIds: ["ttsr/synth-config-copy"],
  }, ruleMap());
  assert.equal(calls[0].confirmed_rule_index, 0);
  assert.equal(calls[0].raw_outcome, "violation");
  assert.deepEqual(calls[0].matched_rule_ids, ["ttsr/synth-config-copy"]);
});
