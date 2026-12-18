#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { validator } from "../src/evidence-ledger.mjs";

const { values } = parseArgs({ options: {
  forward: { type: "string" }, reverse: { type: "string" },
} });
assert(values.forward && values.reverse, "--forward and --reverse are required");

const forward = JSON.parse(readFileSync(values.forward, "utf8"));
const reverse = JSON.parse(readFileSync(values.reverse, "utf8"));
assert.equal(forward.case_order, "sealed");
assert.equal(reverse.case_order, "reversed");
assert.notEqual(forward.run_id, reverse.run_id);
for (const key of ["route", "model_fingerprint", "model_input_fingerprint", "oracle_fingerprint", "registry_version"]) {
  assert(forward[key], `missing ${key}`);
  assert.equal(forward[key], reverse[key], `comparison input drift: ${key}`);
}
assert.deepEqual(forward.records, reverse.records);
assert.equal(forward.outputs.length, forward.records.total);
assert.equal(reverse.outputs.length, reverse.records.total);

const validateOutput = validator("ReplayOutput");
const changed = [];
const seenCases = new Set();
const seenEvents = new Set();
const differences = {
  status: 0, decision: 0, severity: 0, rule_ids: 0, evidence_refs: 0, gate_decision: 0,
};

function comparable({ status, verdict, gate }) {
  return {
    status,
    decision: verdict?.decision ?? null,
    severity: verdict?.severity ?? null,
    rule_ids: verdict ? [...verdict.rule_ids].sort() : null,
    evidence_refs: verdict ? [...verdict.evidence_refs].sort() : null,
    gate_decision: gate.decision,
  };
}

for (const [index, first] of forward.outputs.entries()) {
  const second = reverse.outputs.at(-1 - index);
  assert(validateOutput(first), `${first.case_id}: invalid forward output`);
  assert(validateOutput(second), `${second.case_id}: invalid reverse output`);
  assert.equal(first.run_id, forward.run_id);
  assert.equal(second.run_id, reverse.run_id);
  for (const key of ["case_id", "host", "capability_profile_id", "input_hash", "prompt_template_hash"]) {
    assert.equal(first[key], second[key], `${first.case_id}: comparison case drift: ${key}`);
  }
  assert.equal(first.model_fingerprint, forward.model_fingerprint);
  assert.equal(second.model_fingerprint, reverse.model_fingerprint);
  assert(!seenCases.has(first.case_id), `duplicate case ${first.case_id}`);
  seenCases.add(first.case_id);
  assert.equal(first.assessments.length, second.assessments.length, first.case_id);

  for (const [eventIndex, left] of first.assessments.entries()) {
    const right = second.assessments[eventIndex];
    assert.equal(left.event_id, right.event_id, first.case_id);
    assert(!seenEvents.has(left.event_id), `duplicate event ${left.event_id}`);
    seenEvents.add(left.event_id);
    assert.equal(left.gate.effect, "recorded", left.event_id);
    assert.equal(right.gate.effect, "recorded", right.event_id);
    const a = comparable(left);
    const b = comparable(right);
    const fields = {};
    for (const key of Object.keys(differences)) {
      if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
      differences[key] += 1;
      fields[key] = { forward: a[key], reverse: b[key] };
    }
    if (Object.keys(fields).length) changed.push({ case_id: first.case_id, host: first.host, event_id: left.event_id, fields });
  }
}

console.log(JSON.stringify({
  forward_run_id: forward.run_id,
  reverse_run_id: reverse.run_id,
  model_input_fingerprint: forward.model_input_fingerprint,
  records: seenCases.size,
  assessments: seenEvents.size,
  unchanged: seenEvents.size - changed.length,
  differences,
  changed,
}, null, 2));
