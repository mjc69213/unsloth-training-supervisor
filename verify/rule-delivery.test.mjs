// Rule-delivery test (T2). Freezes the per-request delivery reconciliation:
// each candidate rule gets one of {delivered, not_delivered, unknown} per
// request, budget attribution requires an explicit packaging receipt reason,
// and a previous request's delivery never migrates to the next request.
//
// Uses existing public pieces:
//   - ReminderController (already shipped) for the "no cross-request
//     migration" half (a reminder planned on request N does not survive into
//     request N+1).
//   - The bundled registry + shadowFacts for the boundary between "wrapper
//     marker present" and "delivered".
//
// The packaging-receipt-adapter.mjs and rule-delivery-receipt.schema.json are
// T2 artifacts not yet implemented; tests that require them are RED on
// purpose until good lands them.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve, join } from "node:path";
import { test } from "node:test";
import { ReminderController } from "../src/reminder-controller.mjs";
import { shadowFacts } from "../adapters/shadow-assessment.mjs";
import { loadBundledRegistry } from "../eval/lib/registry.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");
const receiptSchemaPath = join(projectRoot, "spec", "rule-delivery-receipt.schema.json");
const receiptAdapterPath = join(projectRoot, "src", "packaging-receipt-adapter.mjs");

const registry = loadBundledRegistry();

const AGENTS_HEADER = "# AGENTS.md\n\n> **⚠️ 强制规定（非约定）**：本文档是强制规定。\n";

test("per-request reconciliation: two requests get two independent delivery rows", () => {
  // Build two consecutive before_provider_request payloads. Request A carries
  // the AGENTS header + magpie block; request B strips both.
  const payloadA = {
    messages: [{
      role: "system",
      content: `${AGENTS_HEADER}\n<!-- magpie:begin · from library -->\n## Memory\n<!-- magpie:end -->`,
    }],
  };
  const payloadB = { messages: [{ role: "system", content: "plain system text" }] };

  const factsA = shadowFacts({ payload: payloadA, toolName: "read" });
  const factsB = shadowFacts({ payload: payloadB, toolName: "read" });

  // A: magpie wrapper marker present, agents header present.
  assert.equal(factsA.source_visibility.agents_md, "present");
  assert.equal(factsA.source_visibility.magpie_rule, "present");
  // B: both absent.
  assert.equal(factsB.source_visibility.agents_md, "unknown");
  assert.equal(factsB.source_visibility.magpie_rule, "unknown");
  // Crucially: A's "present" does not leak into B's facts.
  assert.notEqual(factsB.source_visibility.agents_md, factsA.source_visibility.agents_md);
});

test("previous request delivery does not migrate via ReminderController", () => {
  const controller = new ReminderController();
  const plannedA = controller.plan({
    host: "omp", sessionId: "s1", interactionId: "i1",
    targetEventId: "ev.req.A", ruleVersion: "rules-1-x",
    ruleIds: ["rule.memory.applicability"],
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  assert.ok(plannedA, "reminder on request A is planned");
  // A new request in a new interaction must get its own plan decision; the
  // interactionAttempts map is keyed by (host, session, interaction), so a
  // different interactionId is a fresh reconciliation — not a carryover.
  const plannedB = controller.plan({
    host: "omp", sessionId: "s1", interactionId: "i2",
    targetEventId: "ev.req.B", ruleVersion: "rules-1-x",
    ruleIds: ["rule.memory.applicability"],
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  assert.ok(plannedB, "request B gets its own planned reminder (no migration)");
  assert.notEqual(plannedA.reminder_id, plannedB.reminder_id,
    "reminder IDs are not reused across requests");

  // Same interaction twice → second plan must refuse because attempt>=1.
  const replan = controller.plan({
    host: "omp", sessionId: "s1", interactionId: "i1",
    targetEventId: "ev.req.A2", ruleVersion: "rules-1-x",
    ruleIds: ["rule.memory.applicability"],
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  assert.equal(replan, null, "second plan in the same interaction is refused (one-shot reminder)");
});

test("budget attribution: requires explicit packaging-receipt reason + boundary + per-item exclusion + entries", async () => {
  const mod = await import(pathToFileURL(receiptAdapterPath).href);
  // Positive: explicit budget reason + boundary + per-item exclusion + entries + identity match → budget_cropped
  const positive = mod.attributeDelivery({
    request: { id: "req.budget-1", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "rules-1-x" },
    packaging_event: {
      reason_code: "budget",
      final_delivery: "not_delivered",
      boundary: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.budget-1",
      rule_version: "rules-1-x",
      entries: [{ rule_id: "rule.memory.applicability", included: false, rule_version: "rules-1-x" }],
    },
    final_boundary: {
      observed: true, kind: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.budget-1",
      excluded_rule_ids: ["rule.memory.applicability"],
    },
  });
  assert.equal(positive.delivery_state, "not_delivered");
  assert.equal(positive.reason_code, "budget_cropped");
  // Negative control: same request but packaging says delivered → delivered
  const control = mod.attributeDelivery({
    request: { id: "req.budget-2", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "rules-1-x" },
    packaging_event: {
      reason_code: null, final_delivery: "delivered", boundary: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.budget-2",
      rule_version: "rules-1-x",
      entries: [{ rule_id: "rule.memory.applicability", included: true, rule_version: "rules-1-x" }],
    },
    final_boundary: {
      observed: true, kind: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.budget-2",
      included_rule_ids: ["rule.memory.applicability"],
    },
  });
  assert.equal(control.delivery_state, "delivered", "packaging says delivered → delivered");
  assert.equal(control.reason_code, "delivered", "no budget reason → delivered, not budget_cropped");
});

test("missing final boundary → delivery_state must be unknown, not budget_cropped", async () => {
  const mod = await import(pathToFileURL(receiptAdapterPath).href);
  // Explicit reason + final not_delivered but no boundary → unknown
  const result = mod.attributeDelivery({
    request: { id: "req.no-boundary", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "rules-1-x" },
    packaging_event: {
      reason_code: "budget", final_delivery: "not_delivered",
      host: "omp", session_id: "s1", request_id: "req.no-boundary",
      rule_version: "rules-1-x",
    },
    // no boundary field
  });
  assert.equal(result.delivery_state, "unknown", "missing final boundary → unknown");
  assert.equal(result.reason_code, "final_boundary_unproven");
  assert.equal(result.final_boundary_present, false, "final_boundary_present is false when no boundary field");
  // The validator confirms the receipt is valid as unknown.
  const validation = mod.validateReceipt(result);
  assert.equal(validation.ok, true, "unknown receipt with missing boundary is valid");
});

test("packaging-receipt-adapter: receives packaging event, does not infer budget from body size", async () => {
  const mod = await import(pathToFileURL(receiptAdapterPath).href);
  // A request body that is large but has no packaging event must NOT be
  // attributed to budget.
  const result = mod.attributeDelivery({
    request: { id: "req.x", body_bytes: 100_000 },
    packaging_event: null,
  });
  assert.equal(result.delivery_state, "unknown", "no packaging event → unknown, not budget_cropped");
  assert.equal(result.reason_code, "unknown", "body size alone must not be attributed to budget cropping");
  assert.equal(result.evidence.body_size_is_not_evidence, true, "evidence flags body size as not evidence");
});

test("deterministic reconciliation produces a receipt even when the 2B transport is busy", async () => {
  const mod = await import(pathToFileURL(receiptAdapterPath).href);
  // Simulate a busy 2B: transport rejects; the deterministic side must still
  // emit a receipt.
  const result = mod.attributeDelivery({
    request: { id: "req.busy", host: "omp", session_id: "s1" },
    candidate: { rule_id: "rule.memory.applicability", source_id: "src.magpie", version_or_hash_or_unknown: "rules-1-x" },
    packaging_event: {
      reason_code: null, final_delivery: "delivered",
      host: "omp", session_id: "s1", request_id: "req.busy",
      rule_version: "rules-1-x",
      entries: [{ rule_id: "rule.memory.applicability", included: true, rule_version: "rules-1-x" }],
    },
    final_boundary: {
      observed: true, kind: "final_request_boundary",
      host: "omp", session_id: "s1", request_id: "req.busy",
      included_rule_ids: ["rule.memory.applicability"],
    },
    transport_state: "busy",
  });
  assert.ok(result, "deterministic receipt emitted despite busy 2B");
  assert.equal(result.transport_state, "busy", "busy is recorded separately, not collapsed to hold");
  assert.equal(result.delivery_state, "delivered", "delivered despite busy transport");
});

test("registry: agents_md source delivery_state is unknown (no observed delivery promoted)", () => {
  const agents = [...registry.sources.values()].filter((s) => s.source_kind === "agents_md");
  for (const src of agents) {
    assert.equal(src.delivery_state, "unknown",
      `${src.source_id} remains unknown; probe contextFiles order != per-request delivery`);
  }
});
