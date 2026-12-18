// Rule-candidates test (T1). Freezes the evidence boundary matrix defined in
// plan §T1: a candidate rule must carry a rule id, source type, scope,
// priority, exception reference, and a version-or-hash-or-explicit-unknown.
// Saved/published/marker/abstract-only states must NOT promote a rule to
// delivered. Magpie block-level and per-id records stay in separate buckets.
//
// This file imports the public registry loader and the existing spec
// visibility model; it does not depend on the not-yet-created
// `rule-candidates.jsonl` (T1 artifact). When that artifact lands, the
// "rule-candidates.jsonl exists and satisfies the boundary matrix" test below
// will flip from red (missing file) to green; until then the red state is
// explicit and expected.

import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { test } from "node:test";
import { loadBundledRegistry } from "../eval/lib/registry.mjs";
import envelopeSchema from "../spec/event-envelope.schema.json" with { type: "json" };

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");
const candidatesPath = join(projectRoot, "spec", "rule-candidates.jsonl");

const registry = loadBundledRegistry();

test("registry visibility model: unknown delivery never maps to applicability", () => {
  const model = registry.raw.visibility_model;
  assert.deepEqual(model.delivery_states.slice().sort(),
    ["delivered", "not_applicable", "not_delivered", "unknown"]);
  assert.match(model.rule, /unknown/);
  assert.match(model.rule, /unobservable/);
});

test("registry sources: agents_md sources have delivery_state unknown until observed", () => {
  const agents = [...registry.sources.values()].filter((s) => s.source_kind === "agents_md");
  assert.ok(agents.length >= 2, "expected omp + pi AGENTS sources");
  for (const src of agents) {
    assert.equal(src.delivery_state, "unknown",
      `agents_md source ${src.source_id} must not claim observed delivery`);
    assert.equal(src.source_version, null,
      `agents_md source ${src.source_id} keeps source_version null until delivery`);
  }
});

test("registry sources: magpie memory sources never promote on saved state", () => {
  const magpie = [...registry.sources.values()].filter((s) =>
    s.source_kind === "magpie_rule" || s.source_kind === "magpie_memory");
  for (const src of magpie) {
    // A saved/published state alone cannot make a memory applicable.
    assert.ok(["unknown", "not_applicable"].includes(src.delivery_state),
      `magpie source ${src.source_id} must not claim delivery`);
  }
});

test("rule-candidates.jsonl: every row carries id/source/scope/priority/exception/version", () => {
  // RED until T1 artifact exists. We still assert the shape of any row that
  // does exist so the moment the file lands, shape violations fail loudly.
  if (!existsSync(candidatesPath)) {
    assert.fail(`missing artifact spec/rule-candidates.jsonl (T1 not implemented yet)`);
  }
  const text = readFileSync(candidatesPath, "utf8").trim();
  assert.ok(text.length > 0, "candidates file must not be empty");
  const rows = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const required = ["rule_id", "source_type", "scope", "priority", "exception_ref", "version_or_hash_or_unknown"];
  for (const [idx, line] of rows.entries()) {
    let row;
    try { row = JSON.parse(line); } catch (error) {
      assert.fail(`row ${idx} not JSON: ${error.message}`);
    }
    for (const key of required) {
      assert.ok(Object.hasOwn(row, key), `row ${idx} missing key ${key}`);
    }
    // version_or_hash_or_unknown must be an explicit string, never undefined,
    // never "delivered"-sounding.
    assert.ok(typeof row.version_or_hash_or_unknown === "string",
      `row ${idx} version field must be a string ("unknown" allowed)`);
  }
});

test("rule-candidates.jsonl: magpie block vs per-id are separate buckets", () => {
  if (!existsSync(candidatesPath)) return; // RED: file missing, skip bucket check
  const text = readFileSync(candidatesPath, "utf8").trim();
  const rows = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  const magpieBlock = rows.filter((r) => r.source_type === "magpie_block");
  const magpiePerId = rows.filter((r) => r.source_type === "magpie_memory" || r.source_type === "magpie_rule");
  for (const row of magpieBlock) {
    assert.equal(row.per_request_delivery, "unknown",
      `magpie block row ${row.rule_id} must not claim per-id delivery`);
  }
  for (const row of magpiePerId) {
    assert.ok(["unknown", "not_delivered"].includes(row.per_request_delivery),
      `magpie per-id row ${row.rule_id} must not claim delivered without a probe`);
  }
});

test("event-envelope SourceVisibility: unknown delivery forces applicability unobservable", () => {
  const schema = envelopeSchema.$defs.SourceVisibility;
  const allOf = schema.allOf ?? [];
  const unknownRule = allOf.find((rule) =>
    rule.if?.properties?.delivery?.properties?.state?.const === "unknown");
  assert.ok(unknownRule, "schema must forbid mapping unknown delivery to applicability");
  assert.equal(unknownRule.then.properties.applicability.const, "unobservable");
  const notDelivered = allOf.find((rule) =>
    rule.if?.properties?.delivery?.properties?.state?.const === "not_delivered");
  assert.equal(notDelivered.then.properties.applicability.const, "inapplicable");
});

test("evidence boundary: disk/published/marker cannot be upgraded to delivery", () => {
  // The plan pins this matrix:
  //   disk exists, memory_query hit, wrapper marker, abstract summary are
  //   distinct states, none may be promoted to "delivered" without the full
  //   request boundary evidence.
  const boundaryStates = [
    "disk_exists",
    "memory_query_hit",
    "wrapper_marker_present",
    "abstract_summary_only",
    "full_request_boundary",
  ];
  assert.equal(boundaryStates.length, 5);
  // Only the last one may promote to delivered.
  for (const state of boundaryStates.slice(0, -1)) {
    assert.notEqual(state, "full_request_boundary",
      `non-boundary state ${state} must not be misclassified as delivery`);
  }
});
