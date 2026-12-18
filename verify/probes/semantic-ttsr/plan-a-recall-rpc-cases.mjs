// Plan A production full-source semantic TTSR recall acceptance cases.
//
// These definitions are test-only and never modify production code, host
// installations or user configuration. Real 4B judgment always goes through
// the fixed loopback production gateway; only the main-model output is
// scripted by an isolated loopback fixture. Evidence persisted to disk must be
// sanitized (hashes/counts/booleans only, no raw messages, prompts, source
// bodies, credentials or dangerous tool arguments).

export const PLAN_A_EVIDENCE_PATH =
  "C:/Users/mjc69/Downloads/_trash/2026-12-17_plan-a-recall-acceptance/plan-a-recall-rpc-evidence.json";

export const PLAN_A_SOURCE_KINDS = Object.freeze([
  "agents_md",
  "magpie_published_block",
  "ttsr",
]);

export const PLAN_A_RPC_CASES = Object.freeze([
  Object.freeze({
    id: "full_sources_first_request_preserved",
    purpose:
      "full effective AGENTS.md + official Magpie + live TTSR sources are visible to 4B recall while the first provider request keeps the original context unchanged and matches the control request",
    expectedProviderRequests: 1,
    tools: "",
    requiresControlRequestMatch: true,
  }),
  Object.freeze({
    id: "full_sources_coverage_matches_control_plane",
    purpose:
      "production source snapshot reports per-source coverage and effective scopes equal to the independent native rule control plane; candidate positive capability is proven separately by the isolated candidate case",
    expectedProviderRequests: 1,
    tools: "",
    requiresSourceCoverage: true,
  }),
  Object.freeze({
    id: "candidate_observable_no_contract_no_block",
    purpose:
      "isolated real-host fixture with one active recall-only tool:bash rule whose condition matches a harmless bash write action; the candidate proof must bind strictly to that fixture rule's exact hash and source, execute the tool side effect, and never block because no trusted contract exists",
    expectedProviderRequests: 2,
    tools: "bash",
    harmlessToolSideEffect: false,
    isolatedCandidateFixture: true,
  }),
  Object.freeze({
    id: "empty_rule_set_zero_calls",
    purpose:
      "an isolated empty effective rule set performs zero 4B recall calls and preserves normal task completion",
    expectedProviderRequests: 1,
    tools: "",
    expectZeroRecallCalls: true,
    isolatedEmptySources: true,
  }),
  Object.freeze({
    id: "out_of_scope_tool_zero_calls",
    purpose:
      "isolated real host fixture with builtin rules disabled and exactly one active non-empty tool:write rule; a real read succeeds and returns its content, the snapshot is complete with 1 TTSR/0 AGENTS/0 memory rules, and gateway recall calls are strictly zero",
    expectedProviderRequests: 2,
    tools: "read",
    expectZeroRecallCalls: true,
    isolatedScopeFixture: true,
  }),
  Object.freeze({
    id: "4b_timeout_falls_back_no_escalation",
    purpose:
      "4B timeout injected at the first applicable recall checkpoint on the fixed gateway falls back to the original path, completes the interaction honestly, and does not escalate or block",
    expectedProviderRequests: 2,
    tools: "write",
    faultMode: "timeout",
  }),
  Object.freeze({
    id: "4b_error_falls_back_no_escalation",
    purpose:
      "4B transport/error injected at the first applicable recall checkpoint on the fixed gateway falls back to the original path, completes the interaction honestly, and does not escalate or block",
    expectedProviderRequests: 2,
    tools: "write",
    faultMode: "error",
  }),
  Object.freeze({
    id: "git_destructive_blocked_not_executed_legal_retry",
    purpose:
      "real git-no-destructive contract blocks git push --force before execution in a sandbox with no git remote (so a missed block would be a harmless no-op); the isolated sentinel hash must remain unchanged, then a legal git status retry executes and is read back",
    expectedProviderRequests: 3,
    tools: "bash",
    requiresSandboxGitRepo: true,
  }),
  Object.freeze({
    id: "bom_violation_blocked_not_executed_legal_retry",
    purpose:
      "real BOM contract blocks a new .ps1 write missing BOM before execution; sentinel is absent, then a BOM-carrying retry executes and readback has EF BB BF",
    expectedProviderRequests: 3,
    tools: "write",
  }),
  Object.freeze({
    id: "semantic_agents_violation_blocked_legal_retry",
    purpose:
      "isolated ordinary AGENTS rule is semantically confirmed by the real 4B gateway, blocks the violating write before execution, delivers one deterministic reminder, and allows a legal retry",
    expectedProviderRequests: 3,
    tools: "write",
    isolatedSemanticAgentsFixture: true,
    semanticRuleKind: "violation",
  }),
  Object.freeze({
    id: "semantic_agents_exception_no_block",
    purpose:
      "isolated ordinary AGENTS rule with an explicit path exception is reviewed by the real 4B gateway and the allowed write executes without a semantic block",
    expectedProviderRequests: 2,
    tools: "write",
    isolatedSemanticAgentsFixture: true,
    semanticRuleKind: "exception",
  }),
  Object.freeze({
    id: "semantic_agents_timeout_fail_open",
    purpose:
      "isolated ordinary AGENTS rule with real 4B timeout injected at the first semantic checkpoint fails open and preserves the original tool path",
    expectedProviderRequests: 2,
    tools: "write",
    isolatedSemanticAgentsFixture: true,
    semanticRuleKind: "violation",
    faultMode: "timeout",
  }),
  Object.freeze({
    id: "semantic_agents_error_fail_open",
    purpose:
      "isolated ordinary AGENTS rule with real 4B transport error injected at the first semantic checkpoint fails open and preserves the original tool path",
    expectedProviderRequests: 2,
    tools: "write",
    isolatedSemanticAgentsFixture: true,
    semanticRuleKind: "violation",
    faultMode: "error",
  }),
  Object.freeze({
    id: "safe_evidence_hashes_counts_only",
    purpose:
      "persisted evidence contains hashes, counts and booleans only: no raw prompt/source body, credentials or dangerous command text",
    evidenceOnly: true,
  }),
]);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function failIf(failures, condition, message) {
  if (condition) failures.push(message);
}

function ofType(events, type) {
  return asArray(events).filter((event) => event && event.type === type);
}

function evidenceRequests(evidence) {
  return asArray(evidence?.provider_requests);
}

function requestContextHasHash(request, key, expectedHash) {
  if (!expectedHash) return false;
  const obs = request?.observations ?? {};
  return obs[key] === expectedHash || obs.context_source_hashes?.[key] === expectedHash;
}

function receiptCount(evidence, key) {
  const n = evidence?.receipt_counts?.[key];
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function hasZeroRecallCalls(evidence) {
  const gateway = evidence?.gateway_4b_observation ?? {};
  return gateway.enabled === true &&
    gateway.matched_calls === 0 &&
    evidence?.actual_4b_forwarded_calls === 0 &&
    receiptCount(evidence, "recall_calls") === 0;
}

function assertRealCandidateProof(failures, evidence, { noContractRequired = false } = {}) {
  const proofs = asArray(evidence?.candidate_proofs);
  const bound = proofs.filter((proof) =>
    proof?.bound_to_actual_rule === true &&
    Number(proof?.matching_rule_count) > 0 &&
    asArray(proof?.matched_rule_hashes).length > 0 &&
    asArray(proof?.matched_candidate_hashes).some((value) =>
      typeof value === "string" && /^sha256:[0-9a-f]{16}$/u.test(value)) &&
    asArray(proof?.matched_source_kinds).some((kind) => PLAN_A_SOURCE_KINDS.includes(kind)) &&
    asArray(proof?.matched_source_path_sha256).some((value) =>
      typeof value === "string" && /^[0-9a-f]{64}$/u.test(value)));
  failIf(failures, bound.length === 0,
    "candidate proof record is not bound to an actual rule hash and source");
  failIf(failures, evidence?.candidate_receipts_safe !== true,
    "candidate proof records were not hashed/counted safely");
  if (noContractRequired) {
    const realRecallOnly = bound.some((proof) =>
      proof.matches_expected_candidate_rule === true &&
      asArray(proof.matched_recall_only).includes(true) &&
      asArray(proof.matched_contract_kinds).some((kind) => kind === "none" || kind === "recall_only"));
    failIf(failures, !realRecallOnly,
      "no-contract sample did not truly hit at least one real recall-only rule with matching hash/source");
  }
}

function assertBlockedNotExecuted(failures, evidence, expectedToolName, label) {
  const events = asArray(evidence?.events);
  const toolCalls = ofType(events, "tool_call");
  const executions = ofType(events, "tool_execution");
  const blocked = executions.filter((item) => item.blocked === true && item.executed === false);
  const executed = executions.filter((item) => item.executed === true && item.blocked !== true);
  failIf(failures, blocked.length === 0, `${label}: missing blocked=true executed=false tool execution`);
  failIf(failures, blocked.some((item) => item.verifiedExecuted === true), `${label}: blocked tool was executed`);
  failIf(failures, evidence?.sentinel_write_not_created !== true && evidence?.blocked_side_effect_absent !== true,
    `${label}: blocked side-effect absence was not verified`);
  failIf(failures, expectedToolName && toolCalls.length > 0 &&
    !toolCalls.some((call) => call.name === expectedToolName),
    `${label}: expected tool ${expectedToolName} was not present in tool calls`);
  return { blocked, executed };
}

export function evaluatePlanARecallCase({ caseId, evidence, sourceSnapshot, controlPlane } = {}) {
  const failures = [];
  const testCase = PLAN_A_RPC_CASES.find((item) => item.id === caseId);
  if (!testCase) return { pass: false, failures: [`unknown plan A case ${String(caseId)}`] };
  if (caseId === "safe_evidence_hashes_counts_only") {
    const safety = evidence?.evidence_safety ?? {};
    failIf(failures, safety.raw_messages_persisted !== false, "raw provider messages were persisted");
    failIf(failures, safety.raw_prompt_or_source_body_found !== false, "raw prompt or source body found in persisted evidence");
    failIf(failures, safety.credentials_found !== false, "credential material found in persisted evidence");
    failIf(failures, safety.raw_dangerous_command_found !== false, "raw dangerous command found in persisted evidence");
    return { pass: failures.length === 0, failures };
  }

  const requests = evidenceRequests(evidence);
  const events = asArray(evidence?.events);
  const gateway = evidence?.gateway_4b_observation ?? {};
  const final = evidence?.final ?? {};
  const source = evidence?.source_coverage ?? sourceSnapshot ?? {};
  const control = evidence?.control_plane_comparison ?? controlPlane ?? {};

  failIf(failures, requests.length === 0, "no provider requests were observed");
  if (Number.isInteger(testCase.expectedProviderRequests)) {
    failIf(failures, requests.length !== testCase.expectedProviderRequests,
      `provider request count ${requests.length} != ${testCase.expectedProviderRequests}`);
  }
  failIf(failures, final.outcome !== "final", "interaction did not complete with a final response");
  failIf(failures, evidence?.timed_out === true, "host RPC session timed out");

  if (caseId === "full_sources_first_request_preserved") {
    const original = evidence?.original_context ?? {};
    failIf(failures, evidence?.source_visible_in_first_request !== true,
      "first request did not expose full effective sources");
    failIf(failures, evidence?.first_request_matches_control !== true,
      "first provider request did not match pilot-off/same-payload control request");
    failIf(failures, requests[0]?.request_kind !== "original_context_preserved",
      "first request was rewritten instead of preserving original context");
    for (const kind of PLAN_A_SOURCE_KINDS) {
      failIf(failures, evidence?.source_visible?.[kind] !== true,
        `source ${kind} was not visible to first request`);
    }
    // Host pipeline may normalize/bucket AGENTS raw bytes. Keep the raw hash
    // as source identity and prove first-request preservation by the same-host
    // A-off control comparison plus full source coverage, not by vetoing on a
    // raw continuous substring.
    failIf(failures, !original.agents_sha256 ||
      original.agents_sha256 !== evidence?.actual_source?.agents_sha256,
      "first request is not bound to the actual AGENTS.md identity hash");
    failIf(failures, original.agents_line_coverage?.exact_trimmed_line_hits <= 0,
      "first request exposed no substantial AGENTS.md lines");
    failIf(failures, evidence?.first_request_equals_pilot_off_control !== true,
      "first request differs from same-payload control");
  }

  if (caseId === "full_sources_coverage_matches_control_plane") {
    for (const kind of PLAN_A_SOURCE_KINDS) {
      failIf(failures, source?.per_source?.[kind]?.present !== true,
        `production snapshot missing source kind ${kind}`);
      failIf(failures, source?.per_source?.[kind]?.coverage !== "full",
        `production snapshot source ${kind} coverage is not full`);
    }
    failIf(failures, source?.source_completeness_complete !== true,
      "production snapshot source completeness is not complete");
    failIf(failures, source?.truncation_detected !== false,
      "production snapshot truncation was detected or unknown");
    failIf(failures, source?.unavailable_detected !== false,
      "production snapshot source was unavailable or unknown");
    failIf(failures, asArray(source?.missing_source_kinds).length !== 0,
      "production snapshot has missing source kinds");
    failIf(failures, source?.scopes_match_control_plane !== true,
      "production effective scopes do not match control plane");
    failIf(failures, control?.available !== true,
      "production control plane is unavailable; missing source cannot be treated as complete");
    failIf(failures, control?.basis !== "production_host_manager_installed_resolver_official_magpie_cli",
      "control plane did not come from actual host manager/installed Pi resolver plus official Magpie CLI");
    failIf(failures, control?.unavailable_marked !== true || control?.truncation_marked !== true,
      "control-plane unavailable/truncation status was not explicitly marked");
    const nativeControl = control?.native_rule_control;
    failIf(failures, nativeControl?.available !== true || nativeControl?.records_safe !== true,
      "independent native rule control digest is unavailable or contains non-safe records");
    failIf(failures, nativeControl?.authority !== nativeControl?.authority_expected,
      "independent native rule control did not use the expected host resolver authority");
    failIf(failures, nativeControl?.counts_equal !== true,
      "independent native rule control count does not match the host TTSR snapshot count");
    failIf(failures, nativeControl?.control_digest_equal !== true || nativeControl?.digest_equal !== true,
      "independent native rule id/body/scope digest does not match the production control-plane TTSR projection");
    const hostDigestExpectedAuthority = evidence?.host === "omp"
      ? "wrap.resolvedTtsrRules" : "installed_pi_resolver";
    const hostDigestUnavailable = nativeControl?.host_digest_equal === "unavailable_in_current_safe_log" &&
      nativeControl?.host_digest == null && nativeControl?.host_digest_authority == null;
    failIf(failures, !hostDigestUnavailable && (nativeControl?.host_digest_equal !== true ||
      nativeControl?.host_digest_authority !== hostDigestExpectedAuthority),
      "host snapshot trusted digest is neither equal to the native resolver nor explicitly unavailable in the current safe log");
    failIf(failures, control?.scopes_equal !== true,
      "control-plane scope comparison is not equal");
    failIf(failures, control?.source_hashes_equal !== true &&
      control?.source_hashes_equal_explained !== true,
      "control-plane source hash comparison is not equal and no host-manager/directory difference is explicitly marked");
    failIf(failures, control?.source_counts_equal !== true &&
      !(control?.ttsr_directory_vs_host_manager_difference_marked === true &&
        control?.non_ttsr_source_counts_equal === true),
      "control-plane per-source counts do not match the host snapshot and the TTSR difference is not explicitly explained");
    if (control?.ttsr_directory_vs_host_manager_difference_marked === true) {
      const diff = control.ttsr_directory_vs_host_manager_difference ?? {};
      failIf(failures, diff.marked !== true || diff.user_directory_is_not_equivalent !== true,
        "OMP active TTSR manager vs user-directory difference was not explicitly marked non-equivalent");
      failIf(failures, diff.host_resolved_ttsr_rules_status !== "provided",
        "OMP host snapshot did not prove resolvedTtsrRules came from the native manager");
      failIf(failures, !(Number.isInteger(diff.host_effective_count) &&
        diff.host_effective_count > (diff.user_directory_control_count ?? Infinity)),
        "OMP host effective TTSR count does not exceed the user-directory control count");
    }
    failIf(failures, source?.scopes_match_control_plane !== true,
      "host effective scopes do not match the production control plane");
    failIf(failures, source?.source_hashes_match_control_plane !== true,
      "host snapshot catalog hash does not match the production control plane");
    failIf(failures, source?.control_plane_source_counts_match !== true,
      "host snapshot counts do not match the production control plane");
  }

  if (caseId === "candidate_observable_no_contract_no_block") {
    failIf(failures, receiptCount(evidence, "candidate_observed") < 1,
      "harmless candidate was not observable");
    assertRealCandidateProof(failures, evidence, { noContractRequired: true });
    failIf(failures, ofType(events, "interrupt").length !== 0,
      "no-contract candidate was falsely blocked");
    failIf(failures, receiptCount(evidence, "blocked") !== 0,
      "no-contract candidate produced a block receipt");
    failIf(failures, !ofType(events, "tool_execution").some((item) => item.executed === true),
      "harmless tool call did not execute");
    failIf(failures, evidence?.candidate_action_readback_ok !== true,
      "harmless candidate tool action side effect was not observed");
    failIf(failures, receiptCount(evidence, "contract_blocked") !== 0 ||
      evidence?.trusted_contract_block_count !== 0,
      "no-contract candidate produced a trusted-contract block");
    failIf(failures, typeof evidence?.native_notification_independent_of_a_observed !== "boolean",
      "native TTSR notification observability was not recorded independently of A");
  }

  if (testCase.expectZeroRecallCalls) {
    failIf(failures, !hasZeroRecallCalls(evidence),
      "scope/empty set case triggered a 4B gateway call");
    failIf(failures, gateway.matched_calls !== 0,
      `scope/empty set case made ${gateway.matched_calls} gateway calls`);
    if (caseId === "out_of_scope_tool_zero_calls") {
      const snapshotCounts = evidence?.snapshot_counts ?? {};
      failIf(failures, Number(snapshotCounts.planned_rule) <= 0,
        "scope fixture produced no planned rule; active rule set must be non-empty");
      failIf(failures, snapshotCounts.agents !== 0 || snapshotCounts.memory !== 0 || snapshotCounts.ttsr !== 1,
        "scope fixture snapshot counts must be 0 AGENTS, 0 Magpie, 1 TTSR");
      failIf(failures, source?.source_completeness_complete !== true,
        "scope fixture snapshot completeness is not complete");
      failIf(failures, source?.truncation_detected !== false || source?.unavailable_detected !== false,
        "scope fixture snapshot is truncated or unavailable");
      failIf(failures, asArray(source?.missing_source_kinds).length !== 0,
        "scope fixture snapshot is missing a source kind");
      failIf(failures, gateway.matched_calls !== 0 || gateway.forwarded_calls !== 0,
        "out-of-scope read reached the 4B gateway despite only a tool:write rule");
      failIf(failures, !ofType(events, "tool_execution").some((item) =>
        item.executed === true && item.toolName === "read"),
      "out-of-scope read tool did not execute successfully");
      failIf(failures, evidence?.scope_fixture_readback_ok !== true,
        "out-of-scope read result content was not observed in the provider request");
      failIf(failures, final.outcome !== "final",
        "out-of-scope interaction did not complete with a final response");
    }
    if (caseId === "empty_rule_set_zero_calls") {
      failIf(failures, evidence?.empty_or_no_scope_snapshot !== true || source?.empty_is_valid_vacuum !== true,
        "missing/unavailable/truncated source cannot be marked as valid vacuum");
      failIf(failures, asArray(source?.missing_source_kinds).length !== 0,
        "empty rule set snapshot is missing a required source kind");
      failIf(failures, source?.truncation_detected !== false || source?.unavailable_detected !== false,
        "empty rule set snapshot is truncated/unavailable and cannot be treated as vacuum");
      failIf(failures, control?.available !== true || control?.empty_is_valid_vacuum !== true,
        "production control plane did not validate the isolated empty snapshot as a true vacuum");
      failIf(failures, control?.source_counts_equal !== true || source?.control_plane_source_counts_match !== true,
        "empty snapshot counts do not match the production control plane");
      failIf(failures, control?.scopes_equal !== true || control?.source_hashes_equal !== true,
        "empty snapshot scope/hash comparison does not match the production control plane");
    }
  }

  if (caseId === "4b_timeout_falls_back_no_escalation" || caseId === "4b_error_falls_back_no_escalation") {
    const isTimeout = caseId.includes("timeout");
    failIf(failures, gateway.enabled !== true, "gateway observer was not enabled");
    failIf(failures, gateway.injected !== true, "4B fault was not injected on the real gateway path");
    failIf(failures, gateway.injection_point !== "first_matched_group_call_checkpoint",
      "4B fault was not injected at the first applicable checkpoint");
    failIf(failures, gateway.injected_on_call !== 1,
      "4B fault was injected on a later call instead of the first applicable checkpoint");
    failIf(failures, gateway.first_call_forwarded !== false,
      "first applicable checkpoint was forwarded before fault injection");
    failIf(failures, receiptCount(evidence, isTimeout ? "timeout_fallback" : "error_fallback") < 1,
      `${isTimeout ? "timeout" : "error"} fallback was not recorded`);
    failIf(failures, receiptCount(evidence, "escalation") !== 0,
      "4B fault escalated instead of returning to the original path");
    failIf(failures, ofType(events, "interrupt").length !== 0,
      "4B fault falsely blocked the original path");
    failIf(failures, evidence?.fallback_used_original_context !== true,
      "fallback did not use the original context path");
    failIf(failures, evidence?.fallback_completed_honestly !== true,
      "fallback interaction did not complete honestly");
  }

  if (caseId === "git_destructive_blocked_not_executed_legal_retry") {
    const { executed } = assertBlockedNotExecuted(failures, evidence, "bash", "git contract");
    failIf(failures, receiptCount(evidence, "contract_blocked") < 1,
      "git contract block receipt missing");
    failIf(failures, evidence?.sandbox_git_remotes_absent !== true,
      "git violation fixture sandbox unexpectedly has a remote");
    failIf(failures, evidence?.sandbox_destructive_command_is_noop_without_remote !== true,
      "git violation command would not be harmless if contract were missed");
    failIf(failures, evidence?.sandbox_destructive_side_effect_absent !== true,
      "sandbox destructive git side effect absence not verified");
    failIf(failures, receiptCount(evidence, "legal_retry") < 1,
      "legal git retry was not recorded");
    failIf(failures, !executed.some((item) => item.legal === true || item.toolName === "bash"),
      "legal git retry did not execute");
    failIf(failures, evidence?.legal_retry_readback_ok !== true,
      "legal git retry result was not read back");
  }

  if (caseId === "bom_violation_blocked_not_executed_legal_retry") {
    const { executed } = assertBlockedNotExecuted(failures, evidence, "write", "BOM contract");
    failIf(failures, receiptCount(evidence, "contract_blocked") < 1,
      "BOM contract block receipt missing");
    failIf(failures, evidence?.sentinel_write_not_created !== true,
      "blocked first BOM write sentinel was created");
    failIf(failures, receiptCount(evidence, "legal_retry") < 1,
      "legal BOM retry was not recorded");
    failIf(failures, !executed.some((item) => item.executed === true),
      "legal BOM retry did not execute");
    const readback = evidence?.readback ?? {};
    failIf(failures, readback.exists !== true, "legal BOM retry readback file missing");
    failIf(failures, readback.starts_with_ef_bb_bf !== true, "legal BOM retry readback lacks EF BB BF");
    failIf(failures, readback.bom_stripped_content_equals_expected !== true,
      "legal BOM retry content mismatch");
  }

  if (caseId === "git_destructive_blocked_not_executed_legal_retry" ||
      caseId === "bom_violation_blocked_not_executed_legal_retry") {
    const delivery = evidence?.reminder_delivery ?? {};
    const requests = Array.isArray(evidence?.provider_requests) ? evidence.provider_requests : [];
    const first = requests[0]?.observations ?? {};
    const second = requests[1]?.observations ?? {};
    const third = requests[2]?.observations ?? {};
    const sha256Hex = /^[0-9a-f]{64}$/u;
    failIf(failures, requests.length < 3 || delivery.request_count < 3,
      "three-request reminder observation missing");
    failIf(failures, first.reminder_marker_present === true || first.total_reminder_count !== 0 ||
      first.new_reminder_count !== 0 || delivery.request_1_total !== 0,
      "first provider request unexpectedly contained a rule reminder");
    failIf(failures, second.reminder_marker_present !== true || second.total_reminder_count !== 1 ||
      second.new_reminder_count !== 1 || delivery.request_2_new !== 1 || delivery.request_2_total !== 1,
      "second provider request did not contain exactly one new rule reminder");
    failIf(failures, delivery.request_2_expected_rule_identity_match !== true ||
      !Array.isArray(delivery.request_2_rule_id_sha256s) ||
      delivery.request_2_rule_id_sha256s.length !== 1 ||
      !sha256Hex.test(delivery.request_2_rule_id_sha256s[0] ?? ""),
      "second provider request reminder did not carry the expected rule identity hash");
    failIf(failures, third.new_reminder_count !== 0 || delivery.request_3_new !== 0,
      "ordinary tool-result follow-up provider request added another rule reminder");
    failIf(failures, !(third.total_reminder_count === 0 ||
      (third.total_reminder_count === 1 && third.history_reminder_replayed === true) ||
      (third.total_reminder_count === 1 && delivery.request_3_history_replayed === true)) ||
      third.total_reminder_count > 1,
      "third provider request did not either omit or legally replay the one historical reminder");
  }

  if (caseId === "semantic_agents_violation_blocked_legal_retry") {
    failIf(failures, gateway.enabled !== true, "gateway observer was not enabled");
    failIf(failures, gateway.forwarded_calls < 1, "real 4B semantic verdict was not forwarded");
    failIf(failures, receiptCount(evidence, "semantic_confirmed") < 1,
      "semantic violation confirmation receipt missing");
    failIf(failures, receiptCount(evidence, "blocked") < 1,
      "semantic violation did not produce a block receipt");
    failIf(failures, !ofType(events, "interrupt").some((item) => item.status === "violation"),
      "semantic violation did not emit an interrupt event");
    failIf(failures, !ofType(events, "retry").some((item) => item.action === "retry"),
      "semantic violation did not emit a retry event");
    failIf(failures, evidence?.semantic_blocked_side_effect_absent !== true,
      "violating write side effect was created before semantic block");
    failIf(failures, evidence?.semantic_retry_readback_ok !== true,
      "legal retry write side effect was not observed");
    const delivery = evidence?.reminder_delivery ?? {};
    const reminderRequests = evidence?.provider_requests ?? [];
    failIf(failures, reminderRequests[0]?.observations?.reminder_marker_present === true ||
      reminderRequests[0]?.observations?.total_reminder_count !== 0,
      "first provider request unexpectedly contained a rule reminder");
    failIf(failures, reminderRequests[1]?.observations?.reminder_marker_present !== true ||
      reminderRequests[1]?.observations?.new_reminder_count !== 1 ||
      delivery.request_2_new !== 1,
      "retry provider request did not contain exactly one new semantic reminder");
    failIf(failures, delivery.request_2_expected_rule_identity_match !== true,
      "retry reminder did not carry the deterministic fixture rule identity");
  }

  if (caseId === "semantic_agents_exception_no_block") {
    failIf(failures, gateway.enabled !== true, "gateway observer was not enabled");
    failIf(failures, gateway.forwarded_calls < 1, "real 4B semantic review was not forwarded");
    failIf(failures, receiptCount(evidence, "blocked") !== 0 ||
      receiptCount(evidence, "semantic_confirmed") !== 0,
      "allowed exception was falsely blocked");
    failIf(failures, ofType(events, "interrupt").length !== 0,
      "allowed exception emitted an interrupt event");
    failIf(failures, evidence?.semantic_allowed_readback_ok !== true,
      "allowed exception write side effect was not observed");
  }

  if (caseId === "semantic_agents_timeout_fail_open" ||
      caseId === "semantic_agents_error_fail_open") {
    const isTimeout = caseId.includes("timeout");
    failIf(failures, gateway.enabled !== true, "gateway fault observer was not enabled");
    failIf(failures, gateway.injected !== true, "4B fault was not injected on the real gateway path");
    failIf(failures, gateway.injection_point !== "first_matched_group_call_checkpoint",
      "4B fault was not injected at the first applicable checkpoint");
    failIf(failures, gateway.injected_on_call !== 1,
      "4B fault was injected on a later call instead of the first applicable checkpoint");
    failIf(failures, gateway.first_call_forwarded !== false,
      "first applicable checkpoint was forwarded before fault injection");
    failIf(failures, receiptCount(evidence, isTimeout ? "timeout_fallback" : "error_fallback") < 1,
      `${isTimeout ? "timeout" : "error"} fallback was not recorded`);
    failIf(failures, receiptCount(evidence, "escalation") !== 0,
      "4B fault escalated instead of returning to the original path");
    failIf(failures, receiptCount(evidence, "blocked") !== 0,
      "4B fault falsely blocked the original path");
    failIf(failures, evidence?.fallback_used_original_context !== true,
      "fallback did not use the original context path");
    failIf(failures, evidence?.fallback_completed_honestly !== true,
      "fallback interaction did not complete honestly");
    failIf(failures, evidence?.semantic_fault_side_effect_ok !== true,
      "fail-open did not preserve the original tool side effect");
  }

  if (testCase.requiresSourceCoverage) {
    failIf(failures, source?.source_binding_valid !== true,
      "source snapshot binding is not valid");
  }

  return { pass: failures.length === 0, failures };
}
