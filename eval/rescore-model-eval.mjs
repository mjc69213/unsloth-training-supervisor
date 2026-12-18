#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadRegistry } from "./lib/registry.mjs";
import { summarizeModelEval } from "./lib/model-eval-metrics.mjs";
import { validator } from "../src/evidence-ledger.mjs";

const { values } = parseArgs({ options: {
  in: { type: "string" }, out: { type: "string" },
} });
assert(values.in && values.out, "--in and --out are required");

const report = JSON.parse(readFileSync(values.in, "utf8"));
const registry = loadRegistry();
assert.equal(report.registry_version, registry.version, "report registry version drift");
const validateOutput = validator("ReplayOutput");
const pending = new Map();
for (const output of report.outputs) {
  assert(validateOutput(output), `${output.case_id}: ${JSON.stringify(validateOutput.errors)}`);
  assert.equal(output.run_id, report.run_id);
  for (const assessment of output.assessments) {
    assert(!pending.has(assessment.event_id), `duplicate assessment for ${assessment.event_id}`);
    pending.set(assessment.event_id, { output, assessment });
  }
}
const rows = report.details.map((detail) => {
  const match = pending.get(detail.event_id);
  assert(match && match.output.case_id === detail.case_id && match.output.host === detail.host &&
    detail.expected.event_id === detail.event_id, `unmatched assessment for ${detail.event_id}`);
  pending.delete(detail.event_id);
  delete detail.ledger_can_resolve;
  return { ...detail, assessment: match.assessment };
});
assert.equal(pending.size, 0, "assessments without details");
const summary = summarizeModelEval(rows, registry);
// Earlier reports duplicated gate scoring under this key using the old formula.
delete report.by_cohort_gate;
const rescored = { ...report, ...summary };
writeFileSync(values.out, `${JSON.stringify(rescored, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
console.log(JSON.stringify({
  report: values.out,
  records: rescored.records,
  metrics: summary.metrics,
  reasons: summary.reasons,
}, null, 2));
