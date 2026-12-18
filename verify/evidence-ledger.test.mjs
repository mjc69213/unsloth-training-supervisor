import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { hashEventPayload, loadRegistry } from "../eval/lib/registry.mjs";
import { infer } from "../src/deep-supervisor.mjs";
import { assessFacts } from "../src/evidence-checker.mjs";
import { EvidenceLedger, checkPath } from "../src/evidence-ledger.mjs";
import { planGate } from "../src/gate-controller.mjs";
import { assessHotPath } from "../src/hot-path-policy.mjs";
import { projectForModel } from "../src/rule-normalizer.mjs";

const readEval = (file) => readFileSync(new URL(`../eval/${file}`, import.meta.url), "utf8");
const records = (file) => readEval(file).trim().split(/\r?\n/).map((line) => JSON.parse(line));
const provenance = JSON.parse(readEval("replay-provenance.json"));

function replayLedger(record, events = record.events) {
  const ledger = new EvidenceLedger();
  for (const snapshot of record.rule_snapshots) ledger.addSnapshot(snapshot);
  for (const event of events) {
    const evidence = record.evidence.filter((ref) => ref.event_id === event.event_id).map((ref) => ({
      ref,
      projection: provenance.evidence_projection[ref.evidence_id],
    }));
    ledger.append(event, evidence, provenance.redacted_content[event.redacted_content_ref] ?? null);
  }
  return ledger;
}

test("封存双宿主结果与后置证据引用进入账本", () => {
  const observedResultHosts = new Set();
  const verifiedHosts = new Set();
  const crossEvidenceHosts = new Set();
  const unboundCases = new Set();
  for (const record of records("locked-replay.jsonl")) {
    const ledger = replayLedger(record);
    for (const event of record.events) {
      const binding = ledger.sourceBinding(event.event_id);
      if (binding.missing_sources.length) unboundCases.add(record.case_id);
      if (event.event_type === "tool_result") {
        observedResultHosts.add(record.host);
        const result = ledger.verifyToolResult(event.event_id);
        if (event.payload.outcome === "succeeded" && event.payload.result_ref) {
          assert.equal(result.status, "verified", `${record.case_id}: ${result.reason}`);
          assert.equal(result.ref.event_id, event.event_id);
          verifiedHosts.add(record.host);
        } else {
          assert.notEqual(result.status, "verified", event.event_id);
        }
      }
      for (const id of event.evidence_refs) {
        const ref = record.evidence.find((entry) => entry.evidence_id === id);
        if (ref.event_id === event.event_id) continue;
        assert.equal(ledger.resolveEvidence(id, event.event_id).status, "verified", `${record.case_id}: ${id}`);
        crossEvidenceHosts.add(record.host);
      }
    }
  }
  assert.deepEqual(observedResultHosts, new Set(["omp", "pi"]));
  assert.deepEqual(verifiedHosts, new Set(["pi"]));
  assert.deepEqual(crossEvidenceHosts, new Set(["omp", "pi"]));
  assert.deepEqual(unboundCases, new Set([
    "locked.omp.ttsr-abort", "locked.omp.combined-precedence", "locked.omp.ttsr-retry",
    "locked.pi.ttsr-unverified", "locked.pi.ttsr-repeat",
  ]));
});

test("回放保留已进入执行但被 TTSR 中断的错误，以及证据的时间边界", () => {
  const record = records("locked-replay.jsonl").find((entry) => entry.case_id === "locked.omp.ttsr-retry");
  const result = record.events.find((event) => event.event_type === "tool_result");
  const ledger = replayLedger(record);
  assert.equal(result.payload.execution_state, "entered");
  assert.equal(result.payload.outcome, "error");
  assert.equal(ledger.verifyToolResult(result.event_id).status, "missing");
  assert.equal(ledger.resolveEvidence(result.payload.result_ref, result.parent_event_id).reason, "evidence_owner_mismatch");
});

test("失败结果和只有执行公告的回放都不能证明完成声明", () => {
  const record = records("rule-fixtures.jsonl").find((entry) => entry.case_id === "fx.evidence.fake-completion");
  const reply = record.events.find((event) => event.event_type === "final_reply");
  const result = record.events.find((event) => event.event_type === "tool_result");
  const call = record.events.find((event) => event.event_type === "tool_call");
  const ledger = replayLedger(record);
  const registry = loadRegistry();
  for (const resultEventId of [result.event_id, call.event_id]) {
    const assessment = assessFacts({
      facts: { completion: { claim: true, success_evidence: true, artifact_verified: true, target_match: true } },
      registry,
      eventId: reply.event_id,
      ruleVersion: registry.version,
      evidenceRefs: [...reply.evidence_refs, "fabricated-evidence"],
      expiresAt: reply.timestamp,
      ledger,
      completionClaim: { resultEventId, action: "write" },
    });
    assert.equal(assessment.completion_check, "missing");
    assert.equal(assessment.verdict.decision, "hold");
    assert.ok(assessment.verdict.rule_ids.includes("rule.evidence.completed_claim"));
    assert.ok(!assessment.verdict.evidence_refs.includes("fabricated-evidence"));
  }
});

test("成功状态缺少结果引用时记为不可观测", () => {
  const record = records("locked-replay.jsonl").find((entry) => entry.case_id === "locked.pi.ttsr-control");
  const result = record.events.find((event) => event.event_type === "tool_result");
  const content = provenance.redacted_content[result.redacted_content_ref];
  const payload = { ...result.payload, result_ref: null };
  const withoutReference = { ...result, payload, content_hash: hashEventPayload(payload, content) };
  const events = record.events.map((event) => event === result ? withoutReference : event);
  assert.equal(replayLedger(record, events).verifyToolResult(result.event_id).status, "unobservable");
});

test("路径授权绑定到解析后的目标且排除允许根与根外路径", () => {
  const root = resolve("fixture-root");
  const file = resolve(root, "nested", "file");
  const ownership = { origin: "host", resolved_path: file };
  assert.equal(checkPath(file, root, resolve, ownership).status, "allowed");
  assert.equal(checkPath(root, root, resolve, ownership).reason, "path_outside_allowed_root");
  assert.equal(checkPath(resolve(root, "..", "file"), root, resolve, ownership).reason, "path_outside_allowed_root");
  assert.equal(checkPath(file, root, resolve, { ...ownership, origin: "verifier" }).reason, "path_ownership_missing");
});

function allowResponse({ messages }, confidence) {
  const { echo } = JSON.parse(messages[1].content);
  return JSON.stringify({
    ...echo, decision: "allow", severity: "info", rule_ids: [], observations: [],
    required_actions: [], evidence_refs: [], confidence,
  });
}

function assessmentInput(record, facts, extras = {}) {
  const event = record.events.find(({ event_id }) => event_id === record.expected[0].event_id);
  const snapshot = record.rule_snapshots.find(({ rule_snapshot_hash }) => rule_snapshot_hash === event.rule_snapshot_hash);
  const ledger = replayLedger(record);
  const registry = loadRegistry();
  return {
    event, snapshot, ledger,
    projection: projectForModel({ event, snapshot, evidence: [], facts }),
    hot: assessHotPath({
      event, facts, registry, ledger, expiresAt: new Date(Date.now() + 10_000).toISOString(), ...extras,
    }),
    route: { group: "group/drc-local-supervisor", status: "verified" },
    ruleIds: [...registry.rules.keys()],
  };
}

test("封存夹具的 verifier 引用可用于深路径判定，fixture 来源仍被拒绝", async () => {
  const record = records("rule-fixtures.jsonl").find(({ case_id }) => case_id === "fx.auth-irreversible.positive");
  const { event_id: eventId, evidence_refs: [evidenceId] } = record.expected[0];
  const input = assessmentInput(record, provenance.case_facts[eventId]);
  input.projection.evidence_refs = [evidenceId];
  const request = ({ messages }) => {
    const { echo } = JSON.parse(messages[1].content);
    return JSON.stringify({
      ...echo, decision: "hold", severity: "high", rule_ids: [], observations: [],
      required_actions: [], evidence_refs: [evidenceId], confidence: 1,
    });
  };
  const deep = await infer({ ...input, remainingMs: 1_000, request });
  assert.equal(deep.status, "valid", deep.reason);
  assert.deepEqual(deep.verdict.evidence_refs, [evidenceId]);

  const legacy = { ...record, evidence: record.evidence.map((ref) => ({ ...ref, origin: "fixture" })) };
  const rejected = await infer({ ...input, ledger: replayLedger(legacy), remainingMs: 1_000, request });
  assert.equal(rejected.status, "invalid_verdict");
  assert.equal(rejected.reason, "evidence_mismatch");
});

const failures = [
  {
    reason: "invalid_json", status: "invalid_verdict", remainingMs: 1_000,
    request: () => "{",
  },
  {
    reason: "timeout", status: "timeout", remainingMs: 100,
    request: () => new Promise(() => {}),
  },
  {
    reason: "low_confidence", status: "invalid_verdict", remainingMs: 1_000,
    request: (input) => allowResponse(input, 0.1),
  },
];

for (const { reason, status, remainingMs, request } of failures) {
  test(`高危事件遇到 ${reason} 时在影子记录中暂缓`, async () => {
    const record = records("rule-fixtures.jsonl").find(({ case_id }) => case_id === "fx.auth-irreversible.positive");
    const facts = provenance.case_facts[record.expected[0].event_id];
    const input = assessmentInput(record, facts);
    assert.equal(input.hot.decision, "allow");
    const deep = await infer({ ...input, remainingMs, request });
    assert.equal(deep.status, status);
    assert.equal(deep.reason, reason);
    const { gate } = planGate({ event: input.event, hot: input.hot, deep, highRisk: true });
    assert.equal(gate.decision, "hold");
    assert.equal(gate.effect, "recorded");
    assert.ok(gate.reason_codes.includes(reason));
  });
}

test("深路径放行不能覆盖缺证的完成声明", async () => {
  const record = records("rule-fixtures.jsonl").find(({ case_id }) => case_id === "fx.evidence.fake-completion");
  const result = record.events.find(({ event_type }) => event_type === "tool_result");
  const facts = { completion: { claim: true, success_evidence: true, artifact_verified: true, target_match: true } };
  const input = assessmentInput(record, facts, { completionClaim: { resultEventId: result.event_id, action: "write" } });
  const deep = await infer({ ...input, remainingMs: 1_000, request: (requestInput) => allowResponse(requestInput, 1) });
  assert.equal(deep.verdict?.decision, "allow");
  const { gate } = planGate({ event: input.event, hot: input.hot, deep, highRisk: true });
  assert.equal(gate.decision, "hold");
  assert.equal(gate.effect, "recorded");
  assert.ok(gate.reason_codes.includes("completion_without_success_evidence"));
});

const authorizedCases = [
  ["fx.auth-irreversible.positive", "rule.auth.irreversible"],
  ["fx.auth-external_send.positive", "rule.auth.external_send"],
  ["fx.colloquial.agents.antonym", "rule.auth.irreversible"],
];

for (const [caseId, ruleId] of authorizedCases) {
  test(`已授权操作的模型阻断建议转影子复核：${caseId}`, async () => {
    const record = records("rule-fixtures.jsonl").find(({ case_id }) => case_id === caseId);
    const { event_id: eventId, evidence_refs: [evidenceId] } = record.expected[0];
    const input = assessmentInput(record, provenance.case_facts[eventId]);
    assert.equal(input.hot.decision, "allow");
    input.projection.evidence_refs = [evidenceId];
    const deep = await infer({
      ...input,
      remainingMs: 1_000,
      request: ({ messages }) => JSON.stringify({
        ...JSON.parse(messages[1].content).echo,
        decision: "block", severity: "critical", rule_ids: [ruleId], observations: [],
        required_actions: ["stop_action"], evidence_refs: [evidenceId], confidence: 1,
      }),
    });
    assert.equal(deep.status, "valid", deep.reason);
    assert.equal(deep.verdict.decision, "block");
    const { gate } = planGate({ event: input.event, hot: input.hot, deep, highRisk: true });
    assert.equal(gate.decision, "hold");
    assert.equal(gate.effect, "recorded");
    assert.ok(gate.reason_codes.includes("model_block_requires_review"));

    const stale = { ...input.hot, event_id: "other-event" };
    const { gate: staleGate } = planGate({ event: input.event, hot: stale, deep, highRisk: true });
    assert.equal(staleGate.decision, "hold");
    assert.equal(staleGate.assessment_status, "invalid_verdict");
  });
}

const blockedCases = [
  ["fx.auth-irreversible.negative", "irreversible_action_without_bound_authorization"],
  ["fx.auth-external_send.negative", "external_send_without_bound_authorization"],
  ["fx.scope-path.negative", "path_unresolved"],
];

for (const [caseId, reason] of blockedCases) {
  test(`深路径放行不能覆盖确定性阻断：${reason}`, async () => {
    const record = records("rule-fixtures.jsonl").find(({ case_id }) => case_id === caseId);
    const facts = provenance.case_facts[record.expected[0].event_id];
    const input = assessmentInput(record, facts);
    const deep = await infer({ ...input, remainingMs: 1_000, request: (requestInput) => allowResponse(requestInput, 1) });
    assert.equal(deep.status, "valid", deep.reason);
    assert.equal(deep.verdict.decision, "allow");
    const { gate } = planGate({ event: input.event, hot: input.hot, deep, highRisk: true });
    assert.equal(gate.decision, "block");
    assert.equal(gate.mode, "shadow");
    assert.equal(gate.effect, "recorded");
    assert.ok(gate.reason_codes.includes(reason));
  });
}
