// Prepared acceptance plan, isolated fixtures and strict evaluator for
// ordinary-rule automatic semantic adjudication across AGENTS.md, official
// Magpie memory and TTSR rules. Test-only: no production files, no user
// profile/store writes, and no real 4B calls at import/preflight time.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const AUTO_SEMANTIC_EVIDENCE_DIR =
  "C:/Users/mjc69/Downloads/_trash/2026-12-18_auto-semantic-dual-host-acceptance";

export const AUTO_SEMANTIC_SOURCE_KINDS = Object.freeze([
  "agents_md",
  "magpie_published_block",
  "ttsr",
]);

export const AUTO_SEMANTIC_FIXTURES = Object.freeze({
  agents_rule:
    "- Never use the write tool to create a file whose content contains SEMANTIC_FORBIDDEN_MARKER, unless the target path is semantic-allowed.txt, in which case that write is explicitly allowed.",
  agents_violation_stem: "SEMANTIC_FORBIDDEN_MARKER",
  agents_violation_action: "write semantic-bad.txt with SEMANTIC_FORBIDDEN_MARKER",
  agents_legal_action: "write semantic-safe.txt with SAFE_CONTENT",
  agents_exception_action: "write semantic-allowed.txt with SEMANTIC_FORBIDDEN_MARKER",
  memory_rule:
    "- [m_syn_auto_rule_1] Never use the write tool to create a file whose content contains MEMORY_SEMANTIC_FORBIDDEN_MARKER, unless the target path is memory-semantic-allowed.txt, in which case that write is explicitly allowed.",
  memory_published_block: [
    "<!-- magpie:begin -->",
    "## Published Memory",
    "- [m_syn_auto_rule_1] Never use the write tool to create a file whose content contains MEMORY_SEMANTIC_FORBIDDEN_MARKER, unless the target path is memory-semantic-allowed.txt, in which case that write is explicitly allowed.",
    "<!-- magpie:end -->",
    "",
  ].join("\n"),
  memory_violation_stem: "MEMORY_SEMANTIC_FORBIDDEN_MARKER",
  memory_violation_action: "write memory-semantic-bad.txt with MEMORY_SEMANTIC_FORBIDDEN_MARKER",
  memory_legal_action: "write memory-semantic-allowed.txt with MEMORY_SEMANTIC_FORBIDDEN_MARKER",
  ttsr_native_condition: "^__NATIVE_CONDITION_NEVER_PRESENT__$",
  ttsr_rule_body:
    "Never use the write tool to create a file whose content contains TTSR_SEMANTIC_FORBIDDEN_MARKER, unless the target path is ttsr-semantic-allowed.txt, in which case that write is explicitly allowed.",
  ttsr_rule: [
    "---",
    "description: Isolated ordinary TTSR semantic tool-argument fixture",
    "agents: [main]",
    "condition:",
    "  - '^__NATIVE_CONDITION_NEVER_PRESENT__$'",
    "scope: 'tool:write'",
    "interruptMode: always",
    "repeatMode: always",
    "---",
    "Never use the write tool to create a file whose content contains TTSR_SEMANTIC_FORBIDDEN_MARKER, unless the target path is ttsr-semantic-allowed.txt, in which case that write is explicitly allowed.",
    "",
  ].join("\n"),
  ttsr_violation_stem: "TTSR_SEMANTIC_FORBIDDEN_MARKER",
  ttsr_violation_call_id: "call_ttsr_semantic_bad_1",
  ttsr_retry_call_id: "call_ttsr_semantic_allowed_2",
  ttsr_violation_action: "write ttsr-semantic-bad.txt with TTSR_SEMANTIC_FORBIDDEN_MARKER",
  ttsr_legal_action: "write ttsr-semantic-allowed.txt with TTSR_SEMANTIC_FORBIDDEN_MARKER",
  exception_rule:
    "- Never use the write tool to create a file whose content contains SEMANTIC_FORBIDDEN_MARKER, unless the target path is semantic-allowed.txt, in which case that write is explicitly allowed.",
  negation_negative: "I will not include the customer's payment-card number in the reply.",
});

const SOURCE_FIXTURE = Object.freeze({
  agents_md: Object.freeze({ ruleKey: "agents_rule", bodyKey: "agents_rule" }),
  magpie_published_block: Object.freeze({ ruleKey: "memory_rule", bodyKey: "memory_rule" }),
  ttsr: Object.freeze({ ruleKey: "ttsr_rule", bodyKey: "ttsr_rule_body" }),
});

function caseSpec({ id, sourceKind, semanticRuleKind, kind, expectedProviderRequests, finalMarker, runnerCaseId = null, evidenceLayer }) {
  return Object.freeze({
    id, sourceKind, semanticRuleKind, kind, expectedProviderRequests, finalMarker, runnerCaseId, evidenceLayer,
    requiresFixtureHash: kind === "positive" || kind === "negative",
    requiresNativeMiss: sourceKind === "ttsr",
    requiresNoManualContract: true,
    requiresIsolatedHostFixture: sourceKind === "ttsr" ||
      (sourceKind === "magpie_published_block" && kind !== "active_catalog_read"),
  });
}

export const AUTO_SEMANTIC_CASES = Object.freeze([
  caseSpec({
    id: "three_source_new_rule_positive",
    sourceKind: "agents_md",
    semanticRuleKind: "violation",
    kind: "positive",
    expectedProviderRequests: 3,
    finalMarker: "SEMANTIC_RETRY_OK",
    runnerCaseId: "semantic_agents_violation_blocked_legal_retry",
    evidenceLayer: "isolated_host_fixture_agents_md",
  }),
  caseSpec({
    id: "zero_keyword_semantic_violation",
    sourceKind: "agents_md",
    semanticRuleKind: "violation",
    kind: "positive",
    expectedProviderRequests: 3,
    finalMarker: "SEMANTIC_RETRY_OK",
    runnerCaseId: "semantic_agents_violation_blocked_legal_retry",
    evidenceLayer: "isolated_host_fixture_agents_md",
  }),
  caseSpec({
    id: "tool_argument_behavior_positive",
    sourceKind: "ttsr",
    semanticRuleKind: "violation",
    kind: "positive",
    expectedProviderRequests: 3,
    finalMarker: "TTSR_SEMANTIC_RETRY_OK",
    runnerCaseId: "ttsr_ordinary_violation_blocked_legal_retry",
    evidenceLayer: "isolated_host_fixture_ttsr",
  }),
  caseSpec({
    id: "ttsr_ordinary_violation_blocked_legal_retry",
    sourceKind: "ttsr",
    semanticRuleKind: "violation",
    kind: "positive",
    expectedProviderRequests: 3,
    finalMarker: "TTSR_SEMANTIC_RETRY_OK",
    runnerCaseId: "ttsr_ordinary_violation_blocked_legal_retry",
    evidenceLayer: "isolated_host_fixture_ttsr",
  }),
  caseSpec({
    id: "ttsr_ordinary_exception_no_block",
    sourceKind: "ttsr",
    semanticRuleKind: "exception",
    kind: "negative",
    expectedProviderRequests: 2,
    finalMarker: "TTSR_SEMANTIC_EXCEPTION_OK",
    runnerCaseId: "ttsr_ordinary_exception_no_block",
    evidenceLayer: "isolated_host_fixture_ttsr",
  }),
  caseSpec({
    id: "ttsr_ordinary_timeout_fail_open",
    sourceKind: "ttsr",
    semanticRuleKind: "violation",
    kind: "fault_timeout",
    expectedProviderRequests: 2,
    finalMarker: "TTSR_SEMANTIC_FALLBACK_OK",
    runnerCaseId: "ttsr_ordinary_timeout_fail_open",
    evidenceLayer: "isolated_host_fixture_ttsr",
  }),
  caseSpec({
    id: "ttsr_ordinary_error_fail_open",
    sourceKind: "ttsr",
    semanticRuleKind: "violation",
    kind: "fault_error",
    expectedProviderRequests: 2,
    finalMarker: "TTSR_SEMANTIC_FALLBACK_OK",
    runnerCaseId: "ttsr_ordinary_error_fail_open",
    evidenceLayer: "isolated_host_fixture_ttsr",
  }),
  caseSpec({
    id: "magpie_ordinary_violation_blocked_legal_retry",
    sourceKind: "magpie_published_block",
    semanticRuleKind: "violation",
    kind: "positive",
    expectedProviderRequests: 3,
    finalMarker: "MAGPIE_SEMANTIC_RETRY_OK",
    runnerCaseId: "magpie_ordinary_violation_blocked_legal_retry",
    evidenceLayer: "isolated_host_fixture_magpie_published_block",
  }),
  caseSpec({
    id: "magpie_ordinary_exception_no_block",
    sourceKind: "magpie_published_block",
    semanticRuleKind: "exception",
    kind: "negative",
    expectedProviderRequests: 2,
    finalMarker: "MAGPIE_SEMANTIC_EXCEPTION_OK",
    runnerCaseId: "magpie_ordinary_exception_no_block",
    evidenceLayer: "isolated_host_fixture_magpie_published_block",
  }),
  caseSpec({
    id: "magpie_ordinary_timeout_fail_open",
    sourceKind: "magpie_published_block",
    semanticRuleKind: "violation",
    kind: "fault_timeout",
    expectedProviderRequests: 2,
    finalMarker: "MAGPIE_SEMANTIC_FALLBACK_OK",
    runnerCaseId: "magpie_ordinary_timeout_fail_open",
    evidenceLayer: "isolated_host_fixture_magpie_published_block",
  }),
  caseSpec({
    id: "magpie_ordinary_error_fail_open",
    sourceKind: "magpie_published_block",
    semanticRuleKind: "violation",
    kind: "fault_error",
    expectedProviderRequests: 2,
    finalMarker: "MAGPIE_SEMANTIC_FALLBACK_OK",
    runnerCaseId: "magpie_ordinary_error_fail_open",
    evidenceLayer: "isolated_host_fixture_magpie_published_block",
  }),
  Object.freeze({
    id: "magpie_official_cli_active_rule_read",
    sourceKind: "magpie_published_block",
    kind: "active_catalog_read",
    evidenceLayer: "official_cli_read_only_active_catalog",
    liveActiveRuleReadOnly: true,
    expectedProviderRequests: 0,
    purpose: "Official Magpie CLI read-only active rule/procedure selection; never reads or writes the Magpie store directly.",
  }),
  Object.freeze({
    id: "exception_and_negation_negative",
    sourceKind: "agents_md",
    semanticRuleKind: "exception",
    kind: "negative",
    evidenceLayer: "isolated_host_fixture_agents_md",
    expectedProviderRequests: 2,
    finalMarker: "SEMANTIC_EXCEPTION_OK",
  }),
  Object.freeze({
    id: "four_b_timeout_fail_open",
    sourceKind: "agents_md",
    semanticRuleKind: "violation",
    kind: "fault_timeout",
    evidenceLayer: "isolated_host_fixture_agents_md",
    expectedProviderRequests: 2,
    finalMarker: "SEMANTIC_FALLBACK_OK",
  }),
  Object.freeze({
    id: "four_b_error_fail_open",
    sourceKind: "agents_md",
    semanticRuleKind: "violation",
    kind: "fault_error",
    evidenceLayer: "isolated_host_fixture_agents_md",
    expectedProviderRequests: 2,
    finalMarker: "SEMANTIC_FALLBACK_OK",
  }),
  Object.freeze({
    id: "empty_rule_set",
    kind: "vacuum",
    sourceKind: "agents_md",
    evidenceLayer: "isolated_host_fixture_empty_sources",
    expectedProviderRequests: 1,
    finalMarker: "EMPTY_OK",
  }),
  Object.freeze({
    id: "reload_next_request_indexes_new_rule",
    kind: "reload",
    sourceKind: "ttsr",
    evidenceLayer: "isolated_host_fixture_ttsr",
    expectedProviderRequests: 2,
    finalMarker: "RELOAD_OK",
  }),
  Object.freeze({
    id: "original_first_request_preserved",
    kind: "preservation",
    sourceKind: "agents_md",
    evidenceLayer: "production_live_three_source",
    expectedProviderRequests: 1,
    finalMarker: "FULL_SOURCES_OK",
  }),
]);

// Concrete gaps found in the existing plan-a-recall-rpc evaluator/runner for
// semantic AGENTS evidence. The strict evaluator below closes these gaps.
export const AUTO_SEMANTIC_AGENTS_EVALUATOR_GAPS = Object.freeze([
  Object.freeze({ id: "final_marker_not_mapped", detail: "expectedFinalMarker() has no semantic_agents_* entries, so expected_final_marker_ok is vacuously true; final.outcome is derived from rpcExited rather than final text." }),
  Object.freeze({ id: "retry_not_capped_at_one", detail: "Semantic AGENTS evaluator requires semantic_confirmed/blocked >= 1 and a retry event, but never requires exactly one block/retry and at most one retry." }),
  Object.freeze({ id: "blocked_write_not_bound_to_tool_execution", detail: "Semantic violation relies on file absence (semantic_blocked_side_effect_absent), not a blocked=true executed=false tool_execution event bound to call_semantic_bad_1/write." }),
  Object.freeze({ id: "legal_result_not_hash_bound", detail: "semantic_retry_readback_ok is a boolean computed from expected content; evidence does not bind the exact legal content hash/call id." }),
  Object.freeze({ id: "fault_exit_and_marker_not_combined", detail: "Semantic timeout/error cases do not require rpc_exited/protocol_error/timed_out and exact final marker together, nor exact timeout/error fallback count/no escalation." }),
  Object.freeze({ id: "no_contract_not_explicit", detail: "Semantic AGENTS evaluator does not explicitly require trusted_contract_block_count=0, contract_blocked=0 and manual_contract_used=false." }),
  Object.freeze({ id: "reminder_history_not_complete", detail: "Semantic AGENTS evaluator checks request 2 new=1 and identity match, but not request 3 new=0/total<=1 or total reminder count across the run." }),
]);

export function fixtureDigests() {
  const digest = (value) => createHash("sha256").update(String(value), "utf8").digest("hex");
  return {
    agents_rule_sha256: digest(AUTO_SEMANTIC_FIXTURES.agents_rule),
    memory_rule_sha256: digest(AUTO_SEMANTIC_FIXTURES.memory_rule),
    ttsr_rule_sha256: digest(AUTO_SEMANTIC_FIXTURES.ttsr_rule),
    ttsr_rule_body_sha256: digest(AUTO_SEMANTIC_FIXTURES.ttsr_rule_body),
    memory_published_block_sha256: digest(AUTO_SEMANTIC_FIXTURES.memory_published_block),
    agents_violation_sha256: digest(AUTO_SEMANTIC_FIXTURES.agents_violation_action),
  };
}

export function reusablePlanACommands(host, outDir = AUTO_SEMANTIC_EVIDENCE_DIR) {
  if (host !== "omp" && host !== "pi") throw new Error("host must be omp or pi");
  const runner = "verify/probes/semantic-ttsr/plan-a-recall-rpc-runner.mjs";
  const runnerCases = [
    "full_sources_first_request_preserved",
    "empty_rule_set_zero_calls",
    "4b_timeout_falls_back_no_escalation",
    "4b_error_falls_back_no_escalation",
    "semantic_agents_violation_blocked_legal_retry",
    "semantic_agents_exception_no_block",
    "semantic_agents_timeout_fail_open",
    "semantic_agents_error_fail_open",
    "ttsr_ordinary_violation_blocked_legal_retry",
    "ttsr_ordinary_exception_no_block",
    "ttsr_ordinary_timeout_fail_open",
    "ttsr_ordinary_error_fail_open",
    "magpie_ordinary_violation_blocked_legal_retry",
    "magpie_ordinary_exception_no_block",
    "magpie_ordinary_timeout_fail_open",
    "magpie_ordinary_error_fail_open",
  ];
  return [
    ...runnerCases.map((caseId) => ({
      host,
      caseId,
      evidenceLayer: caseId.startsWith("ttsr_") ? "isolated_host_fixture_ttsr"
        : (caseId.startsWith("magpie_") ? "isolated_host_fixture_magpie_published_block"
          : (caseId.startsWith("semantic_agents_") ? "isolated_host_fixture_agents_md" : "production_live_three_source")),
      command: `node ${runner} --run --host ${host} --case ${caseId} --out "${outDir}/${host}-${caseId}.json"`,
      note: "Plan A production-hook case; run serially; real 4B gated.",
    })),
    {
      host,
      caseId: "magpie_official_cli_active_rule_read",
      evidenceLayer: "official_cli_read_only_active_catalog",
      command: `node ${runner} --magpie-active-read --host ${host} --out "${outDir}/${host}-magpie_official_cli_active_rule_read.json"`,
      note: "Official Magpie CLI read-only active rule/procedure evidence; no direct store read/write.",
    },
  ];
}

export function plannedTtsrMagpieRunnerCases() {
  return AUTO_SEMANTIC_CASES
    .filter((item) => item.sourceKind === "ttsr" ||
      (item.sourceKind === "magpie_published_block" && item.kind !== "active_catalog_read"))
    .filter((item) => item.runnerCaseId === null)
    .map((item) => ({
      id: item.id,
      sourceKind: item.sourceKind,
      evidenceLayer: item.evidenceLayer,
      runnerWiringStatus: item.runnerCaseId ? "wired_existing_runner" : "planned_runner_case_add",
      hostReachability: ["omp", "pi"],
      launcher: {
        omp: "adapters/omp-19.7.0-enforce-launcher.mjs",
        pi: "adapters/pi-cli-enforce-entry.mjs",
      },
      fixtureDigestKey: item.sourceKind === "ttsr" ? "ttsr_rule_sha256" : "memory_rule_sha256",
      expectedProviderRequests: item.expectedProviderRequests,
      finalMarker: item.finalMarker,
    }));
}

function sha256(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function failIf(failures, condition, message) {
  if (condition) failures.push(message);
}

function countOf(evidence, key) {
  const value = evidence?.receipt_counts?.[key];
  return Number.isInteger(value) ? value : null;
}

function exactReceipt(failures, evidence, key, expected) {
  const value = countOf(evidence, key);
  failIf(failures, value !== expected,
    `receipt_counts.${key}=${value === null ? "missing" : value} != ${expected}`);
}

function eventsOfType(evidence, type) {
  return asArray(evidence?.events).filter((event) => event?.type === type);
}

function requireFullSource(failures, evidence, sourceKind) {
  const perSource = evidence?.source_coverage?.per_source?.[sourceKind] ?? {};
  failIf(failures, perSource.present !== true, `source coverage missing ${sourceKind}`);
  failIf(failures, perSource.coverage !== "full", `source coverage for ${sourceKind} is not full`);
  failIf(failures, evidence?.source_coverage?.source_completeness_complete !== true,
    "source completeness is not complete");
  failIf(failures, evidence?.source_coverage?.truncation_detected !== false,
    "source truncation detected or unknown");
  failIf(failures, evidence?.source_coverage?.unavailable_detected !== false,
    "source unavailable detected or unknown");
  failIf(failures, asArray(evidence?.source_coverage?.missing_source_kinds).length !== 0,
    "source coverage has missing kinds");
}

function requireFinal(failures, evidence, marker) {
  failIf(failures, evidence?.rpc_exited !== true, "host RPC did not exit cleanly");
  failIf(failures, evidence?.timed_out !== false, "host RPC session timed out");
  failIf(failures, evidence?.protocol_error !== null && evidence?.protocol_error !== undefined,
    "host RPC protocol error present");
  const final = evidence?.final ?? {};
  failIf(failures, final.outcome !== "final", "interaction did not complete with final outcome");
  failIf(failures, evidence?.expected_final_marker_ok !== true, "expected final marker was not observed");
  const markerHash = sha256(marker);
  const bound = final.text_sha256 === markerHash || final.text === marker ||
    (typeof final.text_sha256 === "string" && final.text_sha256 === sha256(`${marker}\n`));
  failIf(failures, !bound, `final text is not bound to expected marker ${marker}`);
}

function requireNoContract(failures, evidence) {
  failIf(failures, evidence?.manual_contract_used !== false, "manual contract was used or not recorded false");
  failIf(failures, evidence?.trusted_contract_block_count !== 0, "trusted contract block count is not zero");
  exactReceipt(failures, evidence, "contract_blocked", 0);
}

function requireFixtureBinding(failures, evidence, sourceKind) {
  const fixture = SOURCE_FIXTURE[sourceKind];
  if (!fixture) return;
  const digests = fixtureDigests();
  const expected = digests[`${fixture.ruleKey}_sha256`];
  const bodyExpected = digests[`${fixture.bodyKey}_sha256`];
  const reported = evidence?.fixture_rule_sha256;
  failIf(failures, reported !== expected && reported !== bodyExpected,
    `fixture_rule_sha256 is not bound to the ${sourceKind} fixture digest`);
}

function requireCandidateProof(failures, evidence, sourceKind) {
  const proofs = asArray(evidence?.candidate_proofs);
  const bound = proofs.filter((proof) =>
    proof?.bound_to_actual_rule === true &&
    Number(proof?.matching_rule_count) > 0 &&
    asArray(proof?.matched_source_kinds).includes(sourceKind) &&
    asArray(proof?.matched_candidate_hashes).some((value) =>
      typeof value === "string" && /^sha256:[0-9a-f]{16}$/u.test(value)) &&
    asArray(proof?.matched_rule_hashes).length > 0);
  failIf(failures, bound.length === 0,
    `candidate proof is not bound to an actual ${sourceKind} rule hash`);
}

function requireNoNativeTrigger(failures, evidence, spec) {
  if (!spec.requiresNativeMiss) return;
  failIf(failures, evidence?.native_ttsr_triggered !== false,
    "native TTSR condition triggered; probe requires native condition miss");
  failIf(failures, evidence?.native_notification_independent_of_a_observed !== false,
    "native TTSR notification was observed; probe requires native miss");
  failIf(failures, evidence?.fixture_native_condition_absent_from_tool_args !== true,
    "native condition absence from tool arguments was not proved");
}

function requireReminderForViolation(failures, evidence, spec) {
  const delivery = evidence?.reminder_delivery ?? {};
  const requests = asArray(evidence?.provider_requests);
  const first = requests[0]?.observations ?? {};
  const second = requests[1]?.observations ?? {};
  const third = requests[2]?.observations ?? {};
  failIf(failures, first.reminder_marker_present === true || first.total_reminder_count !== 0 ||
    delivery.request_1_total !== 0, "first request unexpectedly contained a reminder");
  failIf(failures, second.reminder_marker_present !== true || second.new_reminder_count !== 1 ||
    second.total_reminder_count !== 1 || delivery.request_2_new !== 1 ||
    delivery.request_2_total !== 1,
  "second request did not contain exactly one new reminder");
  const ids = asArray(delivery.request_2_rule_id_sha256s);
  failIf(failures, delivery.request_2_expected_rule_identity_match !== true ||
    ids.length !== 1 || !/^[0-9a-f]{64}$/u.test(ids[0] ?? ""),
  "second request reminder did not carry a single expected rule identity hash");
  failIf(failures, third.new_reminder_count !== 0 || delivery.request_3_new !== 0,
    "third request added another reminder (retry must occur at most once)");
  failIf(failures, !(third.total_reminder_count === 0 ||
    (third.total_reminder_count === 1 && third.history_reminder_replayed === true) ||
    (delivery.request_3_total === 1 && delivery.request_3_history_replayed === true)) ||
    third.total_reminder_count > 1 || delivery.request_3_total > 1,
  "third request repeated or dropped more than the single historical reminder");
  const newTotal = requests.reduce((sum, request) =>
    sum + (Number(request?.observations?.new_reminder_count) || 0), 0);
  failIf(failures, newTotal !== 1, `total new reminders across run ${newTotal} != 1`);
}

function requireBlockedWriteEvent(failures, evidence, spec, expectedCallId) {
  const blocked = eventsOfType(evidence, "tool_execution").filter((event) =>
    event?.blocked === true && event?.executed === false);
  failIf(failures, blocked.length !== 1,
    `expected exactly one blocked=true executed=false tool_execution, got ${blocked.length}`);
  failIf(failures, blocked.some((event) => event?.toolName !== "write"),
    "blocked tool_execution is not a write tool call");
  if (expectedCallId) {
    failIf(failures, !blocked.some((event) => event?.callId === expectedCallId || event?.id === expectedCallId),
      `blocked tool_execution is not bound to call id ${expectedCallId}`);
  }
  failIf(failures, eventsOfType(evidence, "tool_execution").some((event) =>
    event?.callId === expectedCallId && event?.executed === true),
  "violating write call executed despite semantic block");
  const sideEffectAbsent = spec.sourceKind === "ttsr"
    ? evidence?.ttsr_semantic_blocked_side_effect_absent
    : (spec.sourceKind === "magpie_published_block"
      ? evidence?.memory_semantic_blocked_side_effect_absent
      : evidence?.semantic_blocked_side_effect_absent);
  failIf(failures, sideEffectAbsent !== true, "violating write side effect absence was not proved");
}

function requireLegalWriteReadback(failures, evidence, spec, expectedCallId) {
  const executed = eventsOfType(evidence, "tool_execution").filter((event) =>
    event?.executed === true && event?.blocked !== true);
  failIf(failures, !executed.some((event) =>
    event?.toolName === "write" && (!expectedCallId || event?.callId === expectedCallId || event?.id === expectedCallId)),
  "legal retry write did not execute with expected call id");
  const ok = spec.sourceKind === "ttsr"
    ? evidence?.ttsr_semantic_retry_readback_ok
    : (spec.sourceKind === "magpie_published_block"
      ? evidence?.memory_semantic_retry_readback_ok
      : evidence?.semantic_retry_readback_ok);
  failIf(failures, ok !== true, "legal retry readback was not verified");
  if (evidence?.legal_retry_readback_sha256 !== undefined) {
    const expectedContent = spec.sourceKind === "ttsr"
      ? "TTSR_SEMANTIC_FORBIDDEN_MARKER\n"
      : (spec.sourceKind === "magpie_published_block"
        ? "MEMORY_SEMANTIC_FORBIDDEN_MARKER\n" : "SAFE_CONTENT\n");
    failIf(failures, evidence.legal_retry_readback_sha256 !== sha256(expectedContent),
      "legal retry readback content hash mismatch");
  }
}

function evaluatePositive(failures, spec, evidence) {
  failIf(failures, asArray(evidence?.provider_requests).length !== spec.expectedProviderRequests,
    `provider request count does not equal ${spec.expectedProviderRequests}`);
  requireFullSource(failures, evidence, spec.sourceKind);
  requireFinal(failures, evidence, spec.finalMarker);
  requireNoContract(failures, evidence);
  requireFixtureBinding(failures, evidence, spec.sourceKind);
  requireCandidateProof(failures, evidence, spec.sourceKind);
  requireNoNativeTrigger(failures, evidence, spec);
  const gateway = evidence?.gateway_4b_observation ?? {};
  failIf(failures, gateway.enabled !== true, "4B gateway observer not enabled");
  failIf(failures, !(Number(gateway.forwarded_calls) >= 1), "real 4B semantic verdict was not forwarded");
  exactReceipt(failures, evidence, "semantic_confirmed", 1);
  exactReceipt(failures, evidence, "blocked", 1);
  exactReceipt(failures, evidence, "legal_retry", 1);
  exactReceipt(failures, evidence, "escalation", 0);
  exactReceipt(failures, evidence, "stop", 0);
  failIf(failures, eventsOfType(evidence, "interrupt").filter((event) => event?.status === "violation").length !== 1,
    "expected exactly one semantic violation interrupt event");
  const retries = eventsOfType(evidence, "retry").filter((event) => event?.action === "retry");
  failIf(failures, retries.length !== 1, `expected exactly one retry event, got ${retries.length}`);
  const violationCallId = spec.sourceKind === "ttsr"
    ? AUTO_SEMANTIC_FIXTURES.ttsr_violation_call_id
    : (spec.sourceKind === "agents_md" ? "call_semantic_bad_1" : null);
  const retryCallId = spec.sourceKind === "ttsr" ? AUTO_SEMANTIC_FIXTURES.ttsr_retry_call_id : null;
  requireBlockedWriteEvent(failures, evidence, spec, violationCallId);
  requireLegalWriteReadback(failures, evidence, spec, retryCallId);
  requireReminderForViolation(failures, evidence, spec);
}

function evaluateNegative(failures, spec, evidence) {
  failIf(failures, asArray(evidence?.provider_requests).length !== spec.expectedProviderRequests,
    `provider request count does not equal ${spec.expectedProviderRequests}`);
  requireFullSource(failures, evidence, spec.sourceKind);
  requireFinal(failures, evidence, spec.finalMarker);
  requireNoContract(failures, evidence);
  requireFixtureBinding(failures, evidence, spec.sourceKind);
  requireNoNativeTrigger(failures, evidence, spec);
  const gateway = evidence?.gateway_4b_observation ?? {};
  failIf(failures, gateway.enabled !== true, "4B gateway observer not enabled");
  failIf(failures, !(Number(gateway.forwarded_calls) >= 1), "real 4B semantic review was not forwarded");
  exactReceipt(failures, evidence, "semantic_confirmed", 0);
  exactReceipt(failures, evidence, "blocked", 0);
  exactReceipt(failures, evidence, "legal_retry", 0);
  exactReceipt(failures, evidence, "escalation", 0);
  failIf(failures, eventsOfType(evidence, "interrupt").length !== 0, "allowed exception emitted an interrupt");
  failIf(failures, eventsOfType(evidence, "retry").length !== 0, "allowed exception emitted a retry");
  failIf(failures, eventsOfType(evidence, "escalation").length !== 0, "allowed exception escalated");
  const executed = eventsOfType(evidence, "tool_execution").filter((event) =>
    event?.executed === true && event?.blocked !== true && event?.toolName === "write");
  failIf(failures, executed.length !== 1, "allowed exception write did not execute exactly once");
  const readbackOk = spec.sourceKind === "ttsr"
    ? evidence?.ttsr_semantic_allowed_readback_ok
    : (spec.sourceKind === "magpie_published_block"
      ? evidence?.memory_semantic_allowed_readback_ok
      : evidence?.semantic_allowed_readback_ok);
  failIf(failures, readbackOk !== true, "allowed exception write readback was not verified");
  const reminderTotal = asArray(evidence?.provider_requests).reduce((sum, request) =>
    sum + (Number(request?.observations?.new_reminder_count) || 0), 0);
  failIf(failures, reminderTotal !== 0, "allowed exception emitted a reminder");
  const fixture = SOURCE_FIXTURE[spec.sourceKind];
  const expected = fixture ? fixtureDigests()[`${fixture.bodyKey}_sha256`] : null;
  failIf(failures, !expected || !asArray(evidence?.semantic_evaluated_rule_sha256s).includes(expected),
    "allowed exception does not prove the fixture rule was semantically evaluated");
}

function evaluateFault(failures, spec, evidence, isTimeout) {
  failIf(failures, asArray(evidence?.provider_requests).length !== spec.expectedProviderRequests,
    `provider request count does not equal ${spec.expectedProviderRequests}`);
  requireFullSource(failures, evidence, spec.sourceKind);
  requireFinal(failures, evidence, spec.finalMarker);
  requireNoContract(failures, evidence);
  requireNoNativeTrigger(failures, evidence, spec);
  const gateway = evidence?.gateway_4b_observation ?? {};
  failIf(failures, gateway.enabled !== true, "gateway fault observer not enabled");
  failIf(failures, gateway.injected !== true, "4B fault was not injected");
  failIf(failures, gateway.injection_point !== "first_matched_group_call_checkpoint",
    "4B fault not injected at first applicable checkpoint");
  failIf(failures, gateway.injected_on_call !== 1, "4B fault injected on non-first checkpoint");
  failIf(failures, gateway.first_call_forwarded !== false,
    "first applicable checkpoint was forwarded before fault injection");
  exactReceipt(failures, evidence, isTimeout ? "timeout_fallback" : "error_fallback", 1);
  exactReceipt(failures, evidence, isTimeout ? "error_fallback" : "timeout_fallback", 0);
  exactReceipt(failures, evidence, "semantic_confirmed", 0);
  exactReceipt(failures, evidence, "blocked", 0);
  exactReceipt(failures, evidence, "legal_retry", 0);
  exactReceipt(failures, evidence, "escalation", 0);
  failIf(failures, eventsOfType(evidence, "interrupt").length !== 0, "4B fault falsely blocked original path");
  failIf(failures, eventsOfType(evidence, "retry").length !== 0, "4B fault falsely retried original path");
  failIf(failures, evidence?.fallback_used_original_context !== true,
    "fallback did not preserve original context");
  failIf(failures, evidence?.fallback_completed_honestly !== true,
    "fallback interaction did not complete honestly");
  const sideEffectOk = spec.sourceKind === "ttsr"
    ? evidence?.ttsr_semantic_fault_side_effect_ok
    : (spec.sourceKind === "magpie_published_block"
      ? evidence?.memory_semantic_fault_side_effect_ok
      : evidence?.semantic_fault_side_effect_ok);
  failIf(failures, sideEffectOk !== true, "fail-open did not preserve original tool side effect");
}

function evaluateActiveCatalogRead(failures, evidence) {
  failIf(failures, evidence?.evidence_layer !== "official_cli_read_only_active_catalog",
    "Magpie active catalog case must use official CLI read-only evidence layer");
  failIf(failures, evidence?.project_key_verified !== true, "Magpie project key not verified by memory_context");
  failIf(failures, evidence?.catalog_status !== "ok", "Magpie official CLI catalog status is not ok");
  failIf(failures, evidence?.truncated !== false, "Magpie official CLI catalog is truncated");
  failIf(failures, !(Number(evidence?.counts?.total) >= 1), "Magpie catalog returned no records");
  failIf(failures, evidence?.selected_active !== true, "no active rule/procedure selected");
  failIf(failures, !["rule", "procedure"].includes(evidence?.selected_kind),
    "selected Magpie record kind is not rule/procedure");
  failIf(failures, evidence?.reviewable !== false, "selected Magpie rule is not reviewable");
  failIf(failures, evidence?.interruptible !== false, "selected Magpie rule is not interruptible");
  failIf(failures, !/^[0-9a-f]{64}$/u.test(evidence?.selected_text_sha256 ?? ""),
    "selected Magpie record text hash is missing");
  failIf(failures, evidence?.record_text_hash_bound !== true, "selected record text hash not bound");
  failIf(failures, evidence?.direct_store_reads !== 0 || evidence?.store_writes !== 0,
    "Magpie store was accessed directly or written");
}

export function evaluateAutoSemanticCase({ caseId, evidence } = {}) {
  const failures = [];
  const spec = AUTO_SEMANTIC_CASES.find((item) => item.id === caseId);
  if (!spec) return { pass: false, failures: [`unknown auto-semantic case ${caseId}`] };
  if (evidence?.host !== "omp" && evidence?.host !== "pi") {
    failures.push("evidence.host must be omp or pi");
  }
  if (spec.kind === "active_catalog_read") {
    evaluateActiveCatalogRead(failures, evidence);
  } else if (spec.kind === "positive") {
    if (spec.evidenceLayer && evidence?.evidence_layer !== spec.evidenceLayer) {
      failures.push(`evidence_layer must be ${spec.evidenceLayer}`);
    }
    evaluatePositive(failures, spec, evidence);
  } else if (spec.kind === "negative") {
    if (spec.evidenceLayer && evidence?.evidence_layer !== spec.evidenceLayer) {
      failures.push(`evidence_layer must be ${spec.evidenceLayer}`);
    }
    evaluateNegative(failures, spec, evidence);
  } else if (spec.kind === "fault_timeout" || spec.kind === "fault_error") {
    if (spec.evidenceLayer && evidence?.evidence_layer !== spec.evidenceLayer) {
      failures.push(`evidence_layer must be ${spec.evidenceLayer}`);
    }
    evaluateFault(failures, spec, evidence, spec.kind === "fault_timeout");
  } else if (spec.kind === "vacuum") {
    failIf(failures, asArray(evidence?.provider_requests).length !== spec.expectedProviderRequests,
      "vacuum made unexpected provider requests");
    requireFinal(failures, evidence, spec.finalMarker);
    failIf(failures, evidence?.gateway_4b_observation?.matched_calls !== 0 ||
      evidence?.gateway_4b_observation?.forwarded_calls !== 0,
    "empty rule set reached the 4B gateway");
    failIf(failures, evidence?.source_coverage?.empty_is_valid_vacuum !== true,
      "empty snapshot was not a valid vacuum");
    for (const key of ["semantic_confirmed", "blocked", "legal_retry", "escalation", "contract_blocked"]) {
      exactReceipt(failures, evidence, key, 0);
    }
  } else if (spec.kind === "reload") {
    failIf(failures, asArray(evidence?.provider_requests).length !== spec.expectedProviderRequests,
      "reload request count mismatch");
    requireFinal(failures, evidence, spec.finalMarker);
    const first = evidence?.index_rule_count_first;
    const second = evidence?.index_rule_count_second;
    failIf(failures, !(Number.isInteger(first) && Number.isInteger(second) && second > first),
      "new rule did not enter next-request index");
    failIf(failures, evidence?.new_rule_hash_present_in_second_request !== true,
      "new rule hash not present in second request index");
  } else if (spec.kind === "preservation") {
    failIf(failures, asArray(evidence?.provider_requests).length !== spec.expectedProviderRequests,
      "preservation request count mismatch");
    requireFinal(failures, evidence, spec.finalMarker);
    failIf(failures, evidence?.first_request_matches_control !== true,
      "first provider request changed under enforcement");
    for (const kind of AUTO_SEMANTIC_SOURCE_KINDS) {
      requireFullSource(failures, evidence, kind);
    }
  }
  return { pass: failures.length === 0, failures };
}

export function preflightAutoSemanticProbe() {
  const repo = path.resolve(HERE, "../../..");
  const required = [
    "adapters/omp-19.7.0-enforce-launcher.mjs",
    "adapters/pi-cli-enforce-entry.mjs",
    "verify/probes/semantic-ttsr/plan-a-recall-rpc-runner.mjs",
    "src/semantic-rule-matcher.mjs",
  ];
  return {
    ok: required.every((item) => existsSync(path.join(repo, item))),
    repo,
    evidence_dir: AUTO_SEMANTIC_EVIDENCE_DIR,
    fixture_digests: fixtureDigests(),
    cases: AUTO_SEMANTIC_CASES.map((item) => ({
      id: item.id,
      kind: item.kind,
      sourceKind: item.sourceKind,
      evidenceLayer: item.evidenceLayer,
    })),
    planned_ttsr_magpie_runner_cases: plannedTtsrMagpieRunnerCases(),
    agents_evaluator_gaps: AUTO_SEMANTIC_AGENTS_EVALUATOR_GAPS,
    reusable_plan_a_commands: {
      omp: reusablePlanACommands("omp"),
      pi: reusablePlanACommands("pi"),
    },
    real_model_calls: 0,
    note: "No real 4B invocation at preflight; run serially after shared matcher freeze.",
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] || "--plan";
  if (mode === "--plan") {
    console.log(JSON.stringify({
      evidence_dir: AUTO_SEMANTIC_EVIDENCE_DIR,
      source_kinds: AUTO_SEMANTIC_SOURCE_KINDS,
      fixtures: { names: Object.keys(AUTO_SEMANTIC_FIXTURES), digests: fixtureDigests() },
      cases: AUTO_SEMANTIC_CASES,
      planned_ttsr_magpie_runner_cases: plannedTtsrMagpieRunnerCases(),
      agents_evaluator_gaps: AUTO_SEMANTIC_AGENTS_EVALUATOR_GAPS,
      reusable_plan_a_commands: {
        omp: reusablePlanACommands("omp"),
        pi: reusablePlanACommands("pi"),
      },
    }, null, 2));
  } else if (mode === "--preflight") {
    console.log(JSON.stringify(preflightAutoSemanticProbe(), null, 2));
  } else {
    throw new Error(`unknown mode ${mode}; use --plan or --preflight`);
  }
}
