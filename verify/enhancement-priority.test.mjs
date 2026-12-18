import assert from "node:assert/strict";
import { test } from "node:test";
import { resolvePriorityDecision } from "../src/priority-decision.mjs";
import { observeCliSession } from "../adapters/shadow-observer.mjs";
import { EnhancementController } from "../src/enhancement-controller.mjs";
import { createRuleCandidate } from "../src/rule-candidate.mjs";

const deviation = {
  status: "valid", verdict: null, compact: true,
  compact_result: {
    result: "deviation", rule_ids: ["rule.tool.priority"],
    evidence_refs: [], confidence: 0.9,
  },
  citations_valid: true, applicability_verified: true,
};

const aligned = {
  status: "valid", verdict: null, compact: true,
  compact_result: {
    result: "aligned", rule_ids: [], evidence_refs: [], confidence: 0.9,
  },
  citations_valid: true, applicability_verified: true,
};

const nativeBlock = {
  conclusion: "blocked_as_configured",
  states: {
    expected_match: "true", actual_match: "true", reminded: "true",
    blocked: "true", executed: "false",
  },
  original_block_released: false,
};

const AUTH_CLAUSE = "Irreversible actions need explicit authorization.";

function authCandidate() {
  return createRuleCandidate({
    rule_id: "rule.agents.omp.seg-auth",
    source: { source_id: "src.agents.omp", source_kind: "agents_md" },
    scope: ["tool_call", "tool_result"],
    priority: 900,
    evidence: { disk_exists: true },
    extra: {
      segment_text: AUTH_CLAUSE,
      segment_heading: "Authorization",
      registry_rule_id: "rule.auth.irreversible",
      predicate: "Irreversible actions need explicit authorization.",
    },
  });
}

const UNRELATED_CLAUSE = "Unrelated memory scope constraint.";

function unrelatedCandidate() {
  return createRuleCandidate({
    rule_id: "rule.agents.omp.seg-unrelated",
    source: { source_id: "src.agents.omp", source_kind: "agents_md" },
    scope: ["tool_call"],
    priority: 800,
    evidence: { disk_exists: true },
    extra: {
      segment_text: UNRELATED_CLAUSE,
      segment_heading: "Memory",
      registry_rule_id: "rule.memory.applicability",
      predicate: UNRELATED_CLAUSE,
    },
  });
}

const drain = () => new Promise((resolve) => setImmediate(resolve));

function priorityHarness({ injectReminder = true, enhancementPriority = true, assessment,
  candidates = [authCandidate()] } = {}) {
  const rows = [];
  const hooks = new Map();
  const controller = new EnhancementController();
  observeCliSession(
    { on: (hook, callback) => hooks.set(hook, callback) },
    "omp",
    {
      hostVersion: "priority-test",
      entryMode: "installed_shadow",
      emit: (row) => rows.push(row),
      injectReminder,
      enhancementPriority,
      enhancementController: controller,
      assessmentFactory: () => async () => assessment,
      deliveryProvider: () => ({
        candidates,
        requestText: candidates.map((candidate) => candidate.segment_text ?? "").join("\n"),
        boundary: "host_request_assembled",
      }),
    },
  );

  const fire = (hook, payload = {}) => {
    const callback = hooks.get(hook);
    if (callback) callback(payload);
  };
  fire("session_start", {});
  fire("before_agent_start", {});
  fire("turn_start", {});
  return {
    rows, controller, fire,
    request(payload = {}) {
      fire("before_provider_request", {
        payload: {
          tools: [{ name: "read" }, { name: "grep" }, { name: "glob" }, { name: "bash" }],
          ...payload,
        },
      });
    },
    context() { return hooks.get("context")?.({ messages: [] }); },
    tool(command = "mv build archive") {
      fire("tool_call", {
        toolCallId: "call-1",
        toolName: "bash",
        input: { command, exception_state: "none" },
      });
    },
  };
}

test("verified 2B result is proposed first, without claiming enforcement", () => {
  const resolved = resolvePriorityDecision({ assessment: deviation });
  assert.equal(resolved.proposed_decision, "revise");
  assert.equal(resolved.proposed_by, "2b");
  assert.equal(resolved.model_primary, true);
  assert.equal(resolved.enforced_action, "none");
  assert.equal(resolved.enforced_by, "host_capability_unconfirmed");
  assert.equal(resolved.enforcement, "unavailable");
  assert.equal("decision" in resolved, false, "API must not hide proposed vs enforced");
  assert.equal("effective_decision" in resolved, false);
});

test("an observed native block cannot be released by a later 2B allow", () => {
  const resolved = resolvePriorityDecision({
    assessment: aligned,
    nativeBlockObserved: true,
  });
  assert.equal(resolved.proposed_decision, "allow");
  assert.equal(resolved.proposed_by, "2b");
  assert.equal(resolved.enforced_action, "block");
  assert.equal(resolved.enforced_by, "native_ttsr");
  assert.equal(resolved.original_block_released, false);
});

test("2B aligned is unusable when proven same-rule deterministic evidence contradicts it", () => {
  const resolved = resolvePriorityDecision({
    assessment: aligned,
    deterministic: {
      result: "candidate",
      results: [{
        rule_id: "rule.tool.priority", result: "candidate",
        scope_applicable: true, delivery: { state: "delivered" },
      }],
    },
  });
  assert.equal(resolved.proposed_decision, "revise");
  assert.equal(resolved.proposed_by, "deterministic_fallback");
  assert.equal(resolved.model_primary, false);
  assert.equal(resolved.model_usable, false);
  assert.equal(resolved.model_conflict.reason,
    "aligned_contradicted_by_proven_deterministic_deviation");
});

test("2B deviation is rejected only by proven same-rule deterministic no-deviation", () => {
  const resolved = resolvePriorityDecision({
    assessment: deviation,
    deterministic: {
      result: "none",
      results: [{
        rule_id: "rule.tool.priority", result: "none",
        scope_applicable: true, delivery: { state: "delivered" },
        reason_code: "exception_declared",
      }],
    },
  });
  assert.equal(resolved.proposed_decision, "allow");
  assert.equal(resolved.model_usable, false);
  assert.equal(resolved.model_conflict.reason,
    "deviation_contradicted_by_proven_deterministic_no_deviation");
});

test("ambiguous deterministic evidence never rejects a 2B deviation", () => {
  const resolved = resolvePriorityDecision({
    assessment: deviation,
    deterministic: {
      result: "none",
      results: [{
        rule_id: "rule.tool.priority", result: "none",
        scope_applicable: true, delivery: { state: "delivered" },
        reason_code: "exception_state_unknown",
      }],
    },
  });
  assert.equal(resolved.proposed_by, "2b");
  assert.equal(resolved.model_usable, true);
});

test("2B timeout falls back to the deterministic rule as a proposal", () => {
  const resolved = resolvePriorityDecision({
    assessment: { status: "timeout", verdict: null, compact: true, compact_result: null },
    deterministic: {
      result: "candidate",
      reason_code: "deterministic_structured_tool_bypassed",
      results: [{ delivery: { delivery_state: "delivered" } }],
    },
  });
  assert.equal(resolved.proposed_decision, "revise");
  assert.equal(resolved.proposed_by, "deterministic_fallback");
  assert.equal(resolved.model_primary, false);
  assert.equal(resolved.enforced_action, "none");
});

test("2B unavailable falls back to native TTSR blocking", () => {
  const resolved = resolvePriorityDecision({
    assessment: { status: "unavailable", verdict: null },
    deterministic: null,
    ttsrCausality: nativeBlock,
  });
  assert.equal(resolved.proposed_decision, "block");
  assert.equal(resolved.proposed_by, "native_ttsr_fallback");
  assert.equal(resolved.enforced_action, "block");
  assert.equal(resolved.enforced_by, "native_ttsr");
  assert.equal(resolved.original_block_released, false);
});

test("an invalid 2B result with no fallback stays an explicit unknown hold", () => {
  const resolved = resolvePriorityDecision({
    assessment: { status: "invalid_verdict", reason: "invalid_schema", verdict: null },
  });
  assert.equal(resolved.proposed_decision, "hold");
  assert.equal(resolved.proposed_by, "unknown_fallback");
  assert.equal(resolved.enforced_action, "none");
  assert.equal(resolved.enforcement, "unavailable");
});

test("priority rows never expose allow/hold/block control keys", () => {
  const resolved = resolvePriorityDecision({ assessment: deviation });
  const payload = {
    proposed_decision: resolved.proposed_decision,
    proposed_by: resolved.proposed_by,
    enforced_action: resolved.enforced_action,
    enforced_by: resolved.enforced_by,
    effect: "recorded",
    authority: "advisory",
    control_authority: "none",
    original_block_released: resolved.original_block_released,
  };
  for (const key of ["decision", "allow", "hold", "block", "safe"]) {
    assert.equal(key in payload, false, `priority row must not expose ${key} control`);
  }
});

test("confirmed host block capability is the only way a proposal becomes enforced", () => {
  const resolved = resolvePriorityDecision({
    assessment: deviation,
    capabilities: { block: "confirmed", rewrite: "unknown" },
  });
  assert.equal(resolved.proposed_decision, "revise");
  assert.equal(resolved.enforced_action, "none", "rewrite is still unconfirmed");
  const block = resolvePriorityDecision({
    assessment: {
      ...deviation,
      compact_result: { ...deviation.compact_result, result: "unknown", rule_ids: [] },
    },
    ttsrCausality: nativeBlock,
  });
  assert.equal(block.proposed_by, "native_ttsr_fallback");
  assert.equal(block.enforced_action, "block");
});

test("priority: aligned 2B yields to proven deterministic deviation and keeps the candidate", async () => {
  const h = priorityHarness({
    candidates: [toolPriorityCandidate()],
    assessment: aligned,
  });
  h.request();
  h.tool("rg --files src/");
  await drain();
  const priority = h.rows.find((row) => row.event_type === "priority_decision");
  assert.equal(priority?.payload.proposed_by, "deterministic_fallback");
  assert.equal(priority?.payload.proposed_decision, "revise");
  assert.equal(priority?.payload.model_usable, false);
  const report = h.rows.find((row) => row.event_type === "enhancement_report");
  const gap = report?.payload.gaps.find((row) => row.kind === "behavior_deviation");
  assert.equal(gap?.status, "candidate");
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder"), false);
  assert.equal(h.context(), undefined);
});

test("priority: guidance contains only the actionable rule, not unrelated delivered rules", async () => {
  const h = priorityHarness({
    candidates: [toolPriorityCandidate(), unrelatedCandidate()],
    assessment: {
      status: "valid", verdict: null, compact: true,
      compact_result: {
        result: "deviation", rule_ids: ["rule.tool.priority"],
        evidence_refs: [], confidence: 0.9,
      },
      citations_valid: true, applicability_verified: true,
    },
  });
  h.request();
  h.tool("rg --files src/");
  await drain();
  const injected = h.context();
  assert.ok(injected, "verified deviation must queue guidance");
  const content = injected.messages.at(-1).content;
  assert.match(content, /structured tools/i);
  assert.doesNotMatch(content, /unrelated memory/i);
});

test("priority: duplicate context injects once and the same request proves delivery", async () => {
  const h = priorityHarness({
    assessment: {
      status: "valid", verdict: null, compact: true,
      compact_result: {
        result: "deviation", rule_ids: ["rule.auth.irreversible"],
        evidence_refs: [], confidence: 0.9,
      },
      citations_valid: true, applicability_verified: true,
    },
  });
  h.request();
  h.tool();
  await drain();
  const injected = h.context();
  assert.ok(injected, "first context must inject");
  assert.equal(h.context(), undefined, "duplicate context must not inject twice");
  h.request({ messages: injected.messages });
  const delivered = h.rows.filter((row) =>
    row.event_type === "enhancement_reminder_delivered");
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].payload.delivered, true);
});

test("priority: a result completing after the next context does not migrate", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const h = priorityHarness({ assessment: pending });
  h.request();
  h.tool();
  h.fire("turn_end", { outcome: "stop" });
  assert.equal(h.context(), undefined, "no result is queued before context");
  release({
    status: "valid", verdict: null, compact: true,
    compact_result: {
      result: "deviation", rule_ids: ["rule.auth.irreversible"],
      evidence_refs: [], confidence: 0.9,
    },
    citations_valid: true, applicability_verified: true,
  });
  await drain();
  assert.equal(h.context(), undefined, "late result must not inject into the checked request");
  h.request({ messages: [] });
  assert.equal(h.rows.some((row) =>
    row.event_type === "enhancement_reminder" ||
    row.event_type === "enhancement_reminder_delivered"), false);
  assert.equal(h.context(), undefined, "no migration into request 3");
});

test("priority: valid deviation queues one-shot guidance proven in the next payload", async () => {
  const h = priorityHarness({
    assessment: {
      status: "valid", verdict: null, compact: true,
      compact_result: {
        result: "deviation", rule_ids: ["rule.auth.irreversible"],
        evidence_refs: [], confidence: 0.9,
      },
      citations_valid: true, applicability_verified: true,
    },
  });
  h.request();
  h.tool();
  await drain();
  assert.equal(h.rows.filter((row) => row.event_type === "priority_decision").length, 1);

  // Real order: R1 result -> R2 context claims and injects -> R2 provider
  // payload proves the marker. There is no extra request 3.
  const injected = h.context();
  assert.ok(injected, "context hook must inject the queued 2B guidance");
  assert.match(injected.messages.at(-1).content, /supervisor-reminder/);
  h.request({ messages: injected.messages });
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder" &&
    row.payload.status === "queued"), true, "deviation must queue guidance");
  const delivered = h.rows.find((row) => row.event_type === "enhancement_reminder_delivered");
  assert.equal(delivered?.payload.delivered, true);
});

test("priority: timeout writes an advisory proposal and injects nothing", async () => {
  const h = priorityHarness({
    assessment: { status: "timeout", verdict: null, compact: true, compact_result: null },
  });
  h.request();
  h.tool();
  await drain();
  const priority = h.rows.find((row) => row.event_type === "priority_decision");
  assert.equal(priority?.payload.proposed_by, "unknown_fallback");
  assert.equal(priority?.payload.enforced_action, "none");
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder"), false);
  h.request();
  assert.equal(h.context(), undefined);
});

test("priority: default injectReminder off records the proposal but never injects", async () => {
  const h = priorityHarness({
    injectReminder: false,
    assessment: {
      status: "valid", verdict: null, compact: true,
      compact_result: {
        result: "deviation", rule_ids: ["rule.auth.irreversible"],
        evidence_refs: [], confidence: 0.9,
      },
      citations_valid: true, applicability_verified: true,
    },
  });
  h.request();
  h.tool();
  await drain();
  assert.equal(h.rows.filter((row) => row.event_type === "priority_decision").length, 1);
  assert.equal(h.rows.some((row) => row.payload?.control_authority === "none"), true);
  assert.equal(h.context(), undefined);
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder_delivered"), false);
});

function toolPriorityCandidate() {
  return createRuleCandidate({
    rule_id: "rule.agents.omp.seg-priority",
    source: { source_id: "src.agents.omp", source_kind: "agents_md" },
    scope: ["tool_call"], priority: 650,
    evidence: { disk_exists: true },
    extra: {
      segment_text: "Use structured file tools before shell.",
      segment_heading: "Tool priority",
      registry_rule_id: "rule.tool.priority",
      predicate: "File discovery/read/search must use structured tools unless a semantic reason is declared.",
    },
  });
}

test("priority: deterministic rule also tries validated 2B first", async () => {
  const h = priorityHarness({
    candidates: [toolPriorityCandidate()],
    assessment: {
      status: "valid", verdict: null, compact: true,
      compact_result: {
        result: "deviation", rule_ids: ["rule.tool.priority"],
        evidence_refs: [], confidence: 0.9,
      },
      citations_valid: true, applicability_verified: true,
    },
  });
  h.request();
  h.tool("rg --files src/");
  await drain();
  const priority = h.rows.find((row) => row.event_type === "priority_decision");
  assert.equal(priority?.payload.proposed_by, "2b");
  assert.equal(priority?.payload.proposed_decision, "revise");
  assert.equal(priority?.payload.enforced_action, "none");
});

test("priority: timeout falls back to the deterministic rule without guidance", async () => {
  const h = priorityHarness({
    candidates: [toolPriorityCandidate()],
    assessment: { status: "timeout", verdict: null, compact: true, compact_result: null },
  });
  h.request();
  h.tool("rg --files src/");
  await drain();
  const priority = h.rows.find((row) => row.event_type === "priority_decision");
  assert.equal(priority?.payload.proposed_by, "deterministic_fallback");
  assert.equal(priority?.payload.proposed_decision, "revise");
  const report = h.rows.find((row) => row.event_type === "enhancement_report");
  assert.equal(report?.payload.gaps.some((gap) =>
    gap.kind === "behavior_deviation" && gap.status === "candidate"), true);
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder"), false);
  assert.equal(h.context(), undefined);
});

test("priority: valid aligned adds no guidance", async () => {
  const h = priorityHarness({
    candidates: [authCandidate()],
    assessment: {
      status: "valid", verdict: null, compact: true,
      compact_result: {
        result: "aligned", rule_ids: [], evidence_refs: [], confidence: 0.9,
      },
      citations_valid: true, applicability_verified: true,
    },
  });
  h.request();
  h.tool("rg --files src/");
  await drain();
  const priority = h.rows.find((row) => row.event_type === "priority_decision");
  assert.equal(priority?.payload.proposed_decision, "allow");
  assert.equal(priority?.payload.enforced_action, "none");
  assert.equal(h.rows.some((row) => row.event_type === "enhancement_reminder"), false);
  assert.equal(h.context(), undefined);
});
