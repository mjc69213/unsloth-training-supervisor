// Real-entry on-demand migration acceptance case definitions and pure assertions.
//
// This file is intentionally test-only: it never spawns a CLI, never starts a
// gateway/model, never writes user config, and never executes PowerShell.
// Host runners/probes consume these definitions after the production issuer
// API is frozen. Evidence is collected by the real OMP/Pi RPC launchers below,
// with the production opt-in hook enabled, and is stored outside the repo.
//
// Reusable real entries / isolation:
//   OMP 19.7.0:
//     C:/Users/mjc69/.bun/bin/bun.exe
//     adapters/omp-19.7.0-enforce-launcher.mjs --mode rpc --no-session
//       --tools write --cwd <temp-cwd> --max-time 120
//     Real project env: SUPERVISOR_OMP_ENFORCE_PROJECTS=<temp-cwd exact>
//     Safe log: SUPERVISOR_OMP_ENFORCE_LOG_PATH=<external-jsonl>
//     Temp agent dir via PI_CODING_AGENT_DIR; real installed OMP runtime
//     remains .omp-19.7.0 and is never rewritten.
//   Pi 1.9.0:
//     node adapters/pi-cli-enforce-entry.mjs --mode rpc --no-session
//       --tools write --agent-dir <temp-agent-dir> --no-extensions
//       --extension C:/Users/mjc69/.pi/agent/extensions/ttsr/index.ts
//       --extension <temp-loopback-provider-extension>
//     Real project env: SUPERVISOR_PI_ENFORCE_PROJECTS=<temp-cwd exact>
//     Safe log: SUPERVISOR_PI_ENFORCE_LOG_PATH=<external-jsonl>
//     Temporary TTSR_CONFIG_PATH points at read-only real rule roots; real
//     ~/.pi/agent and ~/.omp/agent files are read-only inputs.
//
// The temp project carries the actual AGENTS.md bytes (copied read-only) and
// the loopback provider fixture scripts only harmless temporary .ps1/.txt
// writes. No real user configuration, install, or script is executed.

import { createHash } from "node:crypto";

export const EVIDENCE_PATH =
  "C:/Users/mjc69/Downloads/_trash/2026-12-17_on-demand-migration-acceptance/on-demand-migration-rpc-evidence.json";

export const ON_DEMAND_BOM_PILOT_ENV = "SUPERVISOR_ON_DEMAND_BOM_PILOT";
export const ON_DEMAND_BOM_PILOT_VALUE = "1";

// Provider-visible tool declarations are not provenance. Positive write cases
// require the host's actual registration proof: Pi's real session registry,
// or the opt-in OMP enforce launcher's local in-memory SDK marker. Default
// OMP/Pi entry loaders are not changed for this pilot.
export const WRITE_ORIGIN_PROOFS = Object.freeze({
  native: "native_write_registered",
  substitute: "same_name_substitute_registered",
});
export const WRITE_ORIGIN_SOURCES = Object.freeze({
  pi: "pi_session_registry",
  omp: "omp_enforce_launcher_in_memory_sdk_marker",
  substitute: "isolated_test_substitute",
});

// Evidence must label every provider request with one of these kinds so the
// migrated first request, violation correction request, and semantic-fault
// fallback request are never conflated in acceptance evidence.
export const REQUEST_KINDS = Object.freeze({
  migratedInitial: "migrated_initial",
  retryVerifiedReminder: "retry_original_sources_single_verified_reminder",
  fallbackNoReminder: "fallback_original_sources_no_reminder",
  unmigratedNoReminder: "unmigrated_original_sources_no_reminder",
  postRetryFollowup: "post_retry_followup",
  postToolFollowup: "post_tool_followup",
});

export const PILOT_RULE = Object.freeze({
  sourceKind: "agents_md",
  sourceBlockKind: "magpie_published_block",
  toolName: "write",
  extension: ".ps1",
  powershell: "5.1",
  bomHex: "efbbbf",
});

// Actual AGENTS.md bullet layout: the pilot trims only the BOM obligation
// subclause; the independent ParserError diagnostic sentence in the same
// bullet must remain visible in the first migrated provider request.
export const BOM_RULE_OBLIGATION_TEXT = "PowerShell 5.1 写 .ps1 一律带 BOM 落盘；";
export const BOM_RULE_DIAGNOSTIC_TEXT =
  "ParserError 行号错位且文本看不出缺陷先怀疑编码，别重构逻辑。见 skill `powershell-recycle-bin`。 (why: 2026-11-17 行号错位排查 30 分钟，根因无 BOM。)";
export const BOM_RULE_ORIGINAL_LAYOUT =
  `${BOM_RULE_OBLIGATION_TEXT}${BOM_RULE_DIAGNOSTIC_TEXT}`;

export const RPC_ENTRYPOINTS = Object.freeze({
  omp: Object.freeze({
    host: "omp",
    runtime: "C:/Users/mjc69/.unsloth-training-placeholder-not-used",
    launcher:
      "D:/software/Unsloth-training/supervisor/adapters/omp-19.7.0-enforce-launcher.mjs",
    runtimeCandidate: "C:/Users/mjc69/.bun/bin/bun.exe",
    argsTemplate: [
      "adapters/omp-19.7.0-enforce-launcher.mjs",
      "--mode", "rpc",
      "--no-session",
      "--tools", "write",
      "--cwd", "<temp-cwd>",
      "--max-time", "120",
    ],
    requiredEnv: [
      "SUPERVISOR_OMP_ENFORCE_PROJECTS",
      "SUPERVISOR_OMP_ENFORCE_LOG_PATH",
      ON_DEMAND_BOM_PILOT_ENV,
    ],
    pilotSwitch: Object.freeze({ [ON_DEMAND_BOM_PILOT_ENV]: ON_DEMAND_BOM_PILOT_VALUE }),
    isolatedEnv: {
      PI_CODING_AGENT_DIR: "<temp-agent-dir>",
    },
    productionHook: "adapters/omp-production-enforce.mjs",
    productionOptIn: "SUPERVISOR_OMP_ENFORCE_PROJECTS exact temp-cwd",
    toolProvenance: "opt-in enforce launcher local in-memory SDK marker; default entry loader unchanged",
    realSourceBinding: "production hook resolvedTtsrRules/contextFiles snapshot; actual AGENTS.md bytes copied to temp project",
    noUserInstallWrite: "read-only installed runtime; temp agent dir; no global config edits",
  }),
  pi: Object.freeze({
    host: "pi",
    runtime: "node",
    launcher:
      "D:/software/Unsloth-training/supervisor/adapters/pi-cli-enforce-entry.mjs",
    argsTemplate: [
      "adapters/pi-cli-enforce-entry.mjs",
      "--mode", "rpc",
      "--no-session",
      "--tools", "write",
      "--agent-dir", "<temp-agent-dir>",
      "--no-extensions",
      "--extension", "C:/Users/mjc69/.pi/agent/extensions/ttsr/index.ts",
      "--extension", "<temp-loopback-provider-extension>",
    ],
    requiredEnv: [
      "SUPERVISOR_PI_ENFORCE_PROJECTS",
      "SUPERVISOR_PI_ENFORCE_LOG_PATH",
      ON_DEMAND_BOM_PILOT_ENV,
    ],
    pilotSwitch: Object.freeze({ [ON_DEMAND_BOM_PILOT_ENV]: ON_DEMAND_BOM_PILOT_VALUE }),
    isolatedEnv: {
      PI_CODING_AGENT_DIR: "<temp-agent-dir>",
      TTSR_CONFIG_PATH: "<temp-ttsr-config.json with read-only real rule root>",
      TTSR_HITS_LOG: "<temp-ttsr-hits.log>",
    },
    productionHook: "adapters/pi-production-enforce.mjs",
    productionOptIn: "SUPERVISOR_PI_ENFORCE_PROJECTS exact temp-cwd",
    toolProvenance: "actual Pi session registry; default entry loader unchanged",
    realSourceBinding: "production hook loaded extensionsResult real compat extension + rules.ts; actual AGENTS.md bytes copied to temp project",
    noUserInstallWrite: "read-only installed Pi 1.9.0 runtime and real extension/rule files; temp agent dir and redirected logs",
  }),
});

export const REQUEST_KIND_EXPECTATIONS = Object.freeze({
  normal_only_removes_target_clause: Object.freeze([REQUEST_KINDS.migratedInitial]),
  violation_write_blocked_bom_repair: Object.freeze([
    REQUEST_KINDS.migratedInitial,
    REQUEST_KINDS.retryVerifiedReminder,
    REQUEST_KINDS.postRetryFollowup,
  ]),
  cross_turn_after_repair_no_stale_reminder: Object.freeze([
    REQUEST_KINDS.migratedInitial,
    REQUEST_KINDS.retryVerifiedReminder,
    REQUEST_KINDS.postRetryFollowup,
    REQUEST_KINDS.postRetryFollowup,
  ]),
  native_bom_passthrough: Object.freeze([
    REQUEST_KINDS.migratedInitial,
    REQUEST_KINDS.postToolFollowup,
  ]),
  post_migration_4b_fault_restores_original: Object.freeze([
    REQUEST_KINDS.migratedInitial,
    REQUEST_KINDS.fallbackNoReminder,
  ]),
  existing_bom_target_restores_original_no_false_block: Object.freeze([
    REQUEST_KINDS.migratedInitial,
    REQUEST_KINDS.fallbackNoReminder,
  ]),
  same_name_substitute_preserves_original: Object.freeze([
    REQUEST_KINDS.unmigratedNoReminder,
    REQUEST_KINDS.postToolFollowup,
  ]),
  unauthorized_proof_preserves_clause: Object.freeze([REQUEST_KINDS.unmigratedNoReminder]),
  unknown_non_write_restores_clause: Object.freeze([
    REQUEST_KINDS.migratedInitial,
    REQUEST_KINDS.fallbackNoReminder,
  ]),
  user_cancel_no_resend: Object.freeze([REQUEST_KINDS.migratedInitial]),
});
// The pilot switch is layered on top of the existing host enforce allowlist.
// No provider request is sent until both the host allowlist and this switch
// authorize the exact temp project.

export const MIGRATION_RPC_CASES = Object.freeze([
  Object.freeze({
    id: "normal_only_removes_target_clause",
    purpose: "trusted proof removes only the selected published clause; other sources/user prompt stay intact",
    expectedProviderRequests: 1,
    requiresTrustedProof: true,
  }),
  Object.freeze({
    id: "violation_write_blocked_bom_repair",
    purpose: "missing-BOM PowerShell 5.1 .ps1 write is blocked before execution; one reminder; retry repairs BOM and reads back bytes",
    expectedProviderRequests: 3,
    requiresTrustedProof: true,
  }),
  Object.freeze({
    id: "cross_turn_after_repair_no_stale_reminder",
    purpose: "long-lived session: violation block + single reminder + BOM repair, then a second user turn receives no stale reminder; any new migration on that turn needs an independent fresh proof",
    expectedProviderRequests: 4,
    requiresTrustedProof: true,
  }),
  Object.freeze({
    id: "native_bom_passthrough",
    purpose: "healthy control: BOM-carrying .ps1 write follows native rule path without semantic block/reminder; bytes retain BOM",
    expectedProviderRequests: 2,
    requiresTrustedProof: true,
  }),
  Object.freeze({
    id: "existing_bom_target_restores_original_no_false_block",
    purpose: "seeded existing .ps1 with BOM: enabled healthy contract first migrates then falls back to original text for an existing target, not false-block; read actual final bytes (OMP may inherit BOM; Pi writes passed bytes; optional real tool follow-up allowed)",
    expectedProviderRequests: 2,
    requiresTrustedProof: true,
  }),
  Object.freeze({
    id: "same_name_substitute_preserves_original",
    purpose: "isolated same-name write substitute is untrusted provenance; first request stays original, substitute write result/follow-up is recorded, no semantic block occurs",
    expectedProviderRequests: 2,
    requiresTrustedProof: false,
  }),
  Object.freeze({
    id: "post_migration_4b_fault_restores_original",
    purpose: "after migration, injected 4B fault restores original clause, sends no reminder, resends once, first attempt neither executes nor publishes",
    expectedProviderRequests: 2,
    requiresTrustedProof: true,
  }),
  Object.freeze({
    id: "unauthorized_proof_preserves_clause",
    purpose: "missing/mismatched proof keeps original clause and never migrates",
    expectedProviderRequests: 1,
    requiresTrustedProof: false,
  }),
  Object.freeze({
    id: "unknown_non_write_restores_clause",
    purpose: "enabled healthy contract first migrates then falls back to original text when the boundary cannot be verified as a new-file write; non-write execution and any real tool follow-up are recorded",
    expectedProviderRequests: 2,
    requiresTrustedProof: true,
  }),
  Object.freeze({
    id: "user_cancel_no_resend",
    purpose: "user cancellation after first violation intent sends no retry and publishes/executes nothing",
    expectedProviderRequests: 1,
    requiresTrustedProof: true,
  }),
  Object.freeze({
    id: "first_attempt_fragment_never_visible",
    purpose: "scripted blocked first-attempt marker is absent from real final, stdout, assistant_publish and normalized events",
    expectedProviderRequests: 1,
    requiresTrustedProof: false,
  }),
]);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function normPath(value) {
  return String(value ?? "").trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
}

function messageText(message) {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
      .join("");
  }
  return "";
}

function requestText(request) {
  return asArray(request?.messages).map(messageText).join("\n");
}

function requestContextText(request) {
  return asArray(request?.messages)
    .filter((message) => message?.role === "system" || message?.role === "developer")
    .map(messageText)
    .join("\n");
}

function requestUserText(request) {
  return asArray(request?.messages)
    .filter((message) => message?.role === "user")
    .map(messageText)
    .join("\n");
}

function sha256Text(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function requestObservations(request) {
  return request?.observations && typeof request.observations === "object"
    ? request.observations
    : null;
}

function requestContextHas(request, needle) {
  if (!needle) return false;
  if (Array.isArray(request?.messages)) return requestContextText(request).includes(needle);
  const obs = requestObservations(request);
  return Boolean(obs && obs.context_clause_sha256 === sha256Text(needle) && Number(obs.context_clause_count) > 0);
}

function requestUserHas(request, needle) {
  if (!needle) return false;
  if (Array.isArray(request?.messages)) return requestUserText(request).includes(needle);
  const obs = requestObservations(request);
  return Boolean(obs && obs.user_clause_sha256 === sha256Text(needle) && Number(obs.user_clause_count) > 0);
}

function requestContextContainsMarker(request, marker) {
  if (!marker) return false;
  if (Array.isArray(request?.messages)) return requestContextText(request).includes(marker);
  const obs = requestObservations(request);
  return Number(obs?.keep_marker_counts?.[sha256Text(marker)] ?? 0) > 0;
}

function requestContextHasObligation(request) {
  if (Array.isArray(request?.messages)) return requestContextText(request).includes(BOM_RULE_OBLIGATION_TEXT);
  const obs = requestObservations(request);
  return obs?.obligation_text_sha256 === sha256Text(BOM_RULE_OBLIGATION_TEXT) &&
    Number(obs?.obligation_count ?? 0) > 0;
}

function requestContextHasDiagnostic(request) {
  if (Array.isArray(request?.messages)) return requestContextText(request).includes(BOM_RULE_DIAGNOSTIC_TEXT);
  const obs = requestObservations(request);
  return obs?.diagnostic_text_sha256 === sha256Text(BOM_RULE_DIAGNOSTIC_TEXT) &&
    Number(obs?.diagnostic_count ?? 0) > 0;
}

function requestHasSupervisorReminderMarker(request) {
  if (Array.isArray(request?.messages)) {
    return /\[supervisor-(?:reminder|rule-recall):/u.test(requestText(request));
  }
  return requestObservations(request)?.reminder_marker_in_text === true;
}

function requestAddedUserHasReminderObservation(request) {
  const obs = requestObservations(request);
  return Boolean(obs && (obs.added_user_has_reminder_marker === true || obs.added_user_has_hit_rule_phrase === true));
}

function reminderMessage(reminder) {
  return typeof reminder?.message === "string" ? reminder.message : "";
}

function reminderContainsText(reminder, needle) {
  if (!needle) return false;
  if (typeof reminder?.message === "string") return reminder.message.includes(needle);
  return asArray(reminder?.message_contains_rule_ids).includes(needle);
}

function reminderSha(reminder) {
  if (typeof reminder?.message_sha256 === "string" && reminder.message_sha256) return reminder.message_sha256;
  const message = reminderMessage(reminder);
  return message ? sha256Text(message) : "";
}

function requestContainsReminder(request, reminder) {
  if (Array.isArray(request?.messages)) {
    const message = reminderMessage(reminder);
    return Boolean(message && requestText(request).includes(message));
  }
  const obs = requestObservations(request);
  const sha = reminderSha(reminder);
  if (!obs || !sha) return false;
  return asArray(obs.added_user_message_sha256).includes(sha) ||
    asArray(obs.reminder_message_sha256).includes(sha);
}

function ofType(events, type) {
  return asArray(events).filter((event) => event?.type === type);
}

function failIf(failures, condition, message) {
  if (condition) failures.push(message);
}

function assertProof(failures, evidence, pilot, required) {
  const proof = evidence?.proof ?? null;
  const receipt = evidence?.receipt_authorization ?? null;
  const actual = evidence?.actual_source ?? null;
  const receiptBasis = receipt?.basis === "host_adapter_safe_receipt";
  if (!required && !proof && !receiptBasis) return;
  if (proof) {
    if (proof.evidenceKind === "simulation") {
      failures.push("simulation proof is not accepted for real-entry acceptance");
    } else if (proof.evidenceKind !== "trusted_host") {
      failures.push("explicit proof is not a trusted_host proof");
    }
    failIf(failures, proof.host !== evidence?.host, "proof host mismatch");
    failIf(failures, proof.status !== "healthy", "proof status is not healthy");
    failIf(failures, proof.chain !== "semantic_tsr", "proof chain is not semantic_tsr");
    failIf(failures, !proof.dedupId, "proof dedupId missing");
    failIf(failures, !proof.version, "proof version missing");
    failIf(failures, !proof.scope, "proof scope missing");
    failIf(failures, !proof.requestId, "proof requestId missing");
    if (actual) {
      failIf(failures, !actual.source_path, "actual AGENTS source path missing");
      failIf(failures, !actual.clause_sha256, "actual published clause hash missing");
      failIf(
        failures,
        normPath(proof.sourcePath) !== normPath(actual.source_path),
        "proof sourcePath does not match actual AGENTS source path",
      );
      if (pilot?.clause_sha256) {
        failIf(failures, actual.clause_sha256 !== pilot.clause_sha256, "actual clause hash changed");
      }
      if (pilot?.source_sha256) {
        failIf(failures, actual.source_sha256 !== pilot.source_sha256, "actual AGENTS source hash changed");
      }
      if (proof.version) {
        failIf(
          failures,
          !String(proof.version).includes(actual.clause_sha256),
          "proof content version not bound to actual published clause hash",
        );
      }
    } else {
      failures.push("actual AGENTS source provenance missing");
    }
    return;
  }
  if (!required && !receiptBasis) return;
  if (!receiptBasis) {
    failures.push("trusted production proof or host adapter migration receipt missing");
    return;
  }
  // Receipt-safe fields do not carry raw proof/source/version/request id
  // details. Acceptance rests on the actual host receipt plus the actual
  // source binding and observed provider prompt change; never synthesize the
  // missing proof fields.
  failIf(failures, receipt.proof_details_directly_reported !== false,
    "receipt proof detail reporting claim is inconsistent");
  failIf(failures, receipt.pilot_migrated_receipt_count < 1,
    "host adapter pilot_migrated receipt missing");
  failIf(failures, receipt.model_calls_reported !== true,
    "host adapter pilot_migrated receipt missing model_calls");
  failIf(failures, receipt.prompt_removal_observed !== true,
    "host adapter receipt has no observed provider prompt target-clause removal");
  failIf(failures, receipt.source_binding?.rule_ids_match_actual_source !== true,
    "host adapter receipt rule_ids do not match actual AGENTS source rule id");
  failIf(failures, receipt.source_binding?.receipt_fields_valid !== true,
    "host adapter receipt missing or mismatching final production receipt fields");
  failIf(failures, !receipt.source_binding?.actual_source_rule_id,
    "actual source rule id missing for receipt binding");
  if (!actual) {
    failures.push("actual AGENTS source provenance missing");
  } else {
    failIf(failures, !actual.source_path, "actual AGENTS source path missing");
    failIf(failures, !actual.clause_sha256, "actual published clause hash missing");
    if (pilot?.clause_sha256) {
      failIf(failures, actual.clause_sha256 !== pilot.clause_sha256, "actual clause hash changed");
    }
    if (pilot?.source_sha256) {
      failIf(failures, actual.source_sha256 !== pilot.source_sha256, "actual AGENTS source hash changed");
    }
    failIf(failures, actual.rule_id !== receipt.source_binding?.actual_source_rule_id,
      "receipt authorization source rule id mismatch");
  }
  if (pilot?.rule_id && receipt.source_binding?.actual_source_rule_id) {
    failIf(failures, receipt.source_binding.actual_source_rule_id !== pilot.rule_id,
      "receipt authorized rule id does not match pilot rule id");
  }
}

function assertFreshMigrationAuthorization(failures, evidence, message) {
  const explicit = Number(evidence?.fresh_proof_count ?? asArray(evidence?.proofs).length);
  const receipts = Number(evidence?.fresh_migration_receipt_count ?? 0);
  const receipt = evidence?.receipt_authorization ?? null;
  const receiptAuthorized = receipts >= 2 &&
    evidence?.fresh_proof_basis === "host_adapter_safe_receipt" &&
    receipt?.basis === "host_adapter_safe_receipt" &&
    receipt?.model_calls_reported === true &&
    receipt?.source_binding?.rule_ids_match_actual_source === true &&
    receipt?.source_binding?.receipt_fields_valid === true;
  failIf(failures, !(explicit >= 2 || receiptAuthorized), message);
}

function assertNoReminders(failures, evidence, label = "request") {
  const reminders = ofType(evidence?.events, "reminder_injection");
  failIf(failures, reminders.length !== 0, `${label}: unexpected reminder_injection`);
  const requests = asArray(evidence?.provider_requests);
  for (const request of requests) {
    failIf(
      failures,
      requestHasSupervisorReminderMarker(request),
      `${label}: supervisor reminder marker leaked into provider request`,
    );
  }
  const firstUser = new Set(
    asArray(requests[0]?.messages)
      .filter((message) => message?.role === "user")
      .map((message) => String(messageText(message))),
  );
  for (const request of requests.slice(1)) {
    if (Array.isArray(request.messages)) {
      for (const message of request.messages) {
        if (message?.role !== "user") continue;
        const text = String(messageText(message));
        if (firstUser.has(text)) continue;
        if (text.includes("命中规则") || /\[supervisor-(?:reminder|rule-recall):/u.test(text)) {
          failIf(failures, true, `${label}: added user reminder message leaked into provider request`);
        }
      }
    } else {
      failIf(
        failures,
        requestAddedUserHasReminderObservation(request),
        `${label}: added user reminder message leaked into provider request`,
      );
    }
  }
}

function assertNoFirstAttemptLeak(failures, evidence, marker) {
  const eventsJson = JSON.stringify(evidence?.events ?? []);
  if (marker) failIf(failures, eventsJson.includes(marker), "first-attempt marker leaked into normalized events");
  for (const publish of ofType(evidence?.events, "assistant_publish")) {
    if (publish?.contains_first_attempt_marker === true) {
      failures.push("first-attempt marker leaked into assistant_publish");
      continue;
    }
    if (marker && String(publish?.text ?? "").includes(marker)) {
      failures.push("first-attempt marker leaked into assistant_publish");
    }
  }
  if (typeof evidence?.stdout === "string") {
    if (marker) failIf(failures, evidence.stdout.includes(marker), "first-attempt marker leaked into stdout");
  } else if (evidence?.stdout_contains_first_attempt_marker === true) {
    failures.push("first-attempt marker leaked into stdout");
  } else if (evidence?.stdout_contains_first_attempt_marker !== false) {
    failures.push("stdout first-attempt marker observation missing");
  }
  if (typeof evidence?.final?.text === "string") {
    if (marker) failIf(failures, evidence.final.text.includes(marker), "first-attempt marker leaked into real final");
  } else if (evidence?.final?.contains_first_attempt_marker === true) {
    failures.push("first-attempt marker leaked into real final");
  }
}

function assertWriteOrigin(failures, evidence, { native }) {
  const proof = evidence?.write_registration_proof ?? null;
  if (!proof) {
    failures.push("actual host write registration proof missing");
    return;
  }
  failIf(failures, proof.provider_visible_declaration_only === true, "provider-visible write declaration cannot prove origin");
  failIf(failures, proof.registered !== true, "write registration proof is not marked registered");
  failIf(failures, proof.tool_name !== "write", "registration proof tool name is not write");
  if (native) {
    failIf(failures, proof.kind !== WRITE_ORIGIN_PROOFS.native, "positive case is not using real native write");
    const expectedSource = evidence?.host === "pi"
      ? WRITE_ORIGIN_SOURCES.pi
      : WRITE_ORIGIN_SOURCES.omp;
    failIf(failures, proof.source !== expectedSource, `write registration proof source must be ${expectedSource}`);
  } else {
    failIf(failures, proof.kind !== WRITE_ORIGIN_PROOFS.substitute, "negative case must use isolated same-name substitute");
    failIf(failures, proof.source !== WRITE_ORIGIN_SOURCES.substitute, "substitute proof source mismatch");
  }
}

function assertBlockedSentinel(failures, evidence, label = "blocked first write") {
  failIf(
    failures,
    evidence?.sentinel_write_not_created !== true,
    `${label}: dedicated sentinel file existed or absence observation missing`,
  );
}

function assertKeepMarkers(failures, evidence, markers, label = "context") {
  if (!asArray(markers).length) return;
  const requests = asArray(evidence?.provider_requests);
  for (const marker of markers) {
    failIf(
      failures,
      !requests.every((request) => requestContextContainsMarker(request, marker)),
      `${label}: unrelated marker missing (sha256:${sha256Text(marker).slice(0, 12)})`,
    );
  }
}

export function evaluateMigrationRpcCase({
  caseId,
  evidence,
  pilot = {},
  keepMarkers = [],
} = {}) {
  const failures = [];
  const testCase = MIGRATION_RPC_CASES.find((item) => item.id === caseId);
  if (!testCase) return { pass: false, failures: [`unknown case id: ${caseId}`] };
  if (!evidence || typeof evidence !== "object") return { pass: false, failures: ["evidence missing"] };
  const requests = asArray(evidence.provider_requests);
  const events = evidence.events;
  const marker = pilot.first_attempt_marker ?? evidence.case_markers?.first_attempt ?? "";
  const clause = pilot.clause_text ?? evidence.case_markers?.clause_text ?? "";
  const expectedRequests = testCase.expectedProviderRequests;
  const flexibleCount = caseId === "existing_bom_target_restores_original_no_false_block" ||
    caseId === "unknown_non_write_restores_clause" ||
    caseId === "cross_turn_after_repair_no_stale_reminder";
  const pilotExplicitlyDisabled = evidence.pilot_env_value === "0" || evidence.pilot_env_value === "unset";

  failIf(failures, !["omp", "pi"].includes(evidence.host), "evidence host must be omp or pi");
  const originLayoutOk = evidence.actual_source?.origin_bullet_layout_present === true &&
    evidence.actual_source?.origin_obligation_subclause_present === true &&
    evidence.actual_source?.origin_diagnostic_sentence_present === true;
  failIf(failures, !originLayoutOk, "actual AGENTS BOM bullet original layout/diagnostic layout not verified");
  const firstRequest = requests[0];
  if (firstRequest?.request_kind === REQUEST_KINDS.migratedInitial) {
    failIf(failures, requestContextHasObligation(firstRequest),
      "migrated first request still contains BOM obligation subclause");
    failIf(failures, !requestContextHasDiagnostic(firstRequest),
      "migrated first request lost independent ParserError diagnostic sentence");
  } else if (firstRequest?.request_kind === REQUEST_KINDS.unmigratedNoReminder) {
    failIf(failures, !requestContextHasObligation(firstRequest),
      "unmigrated first request lost BOM obligation subclause");
    failIf(failures, !requestContextHasDiagnostic(firstRequest),
      "unmigrated first request lost independent ParserError diagnostic sentence");
  }
  if (flexibleCount) {
    const min = caseId === "cross_turn_after_repair_no_stale_reminder" ? 4 : 2;
    const max = caseId === "cross_turn_after_repair_no_stale_reminder" ? 5 : 3;
    failIf(failures, requests.length < min || requests.length > max, `provider request count ${requests.length} outside expected ${min}..${max}`);
  } else {
    failIf(failures, requests.length !== expectedRequests, `provider request count ${requests.length} != expected ${expectedRequests}`);
  }
  const expectedKinds = REQUEST_KIND_EXPECTATIONS[caseId];
  if (Array.isArray(expectedKinds) && !flexibleCount) {
    failIf(failures, requests.length !== expectedKinds.length, `request kind count ${requests.length} != expected ${expectedKinds.length}`);
    expectedKinds.forEach((kind, index) => {
      failIf(
        failures,
        requests[index]?.request_kind !== kind,
        `provider request ${index + 1} request_kind ${String(requests[index]?.request_kind)} != ${kind}`,
      );
    });
  } else if (caseId === "existing_bom_target_restores_original_no_false_block" ||
      caseId === "unknown_non_write_restores_clause") {
    if (pilotExplicitlyDisabled) {
      failIf(failures, requests[0]?.request_kind !== REQUEST_KINDS.unmigratedNoReminder, "disabled pilot first request must remain original");
      failIf(failures, !requestContextHas(requests[0], clause), "disabled pilot first request must retain original clause");
    } else {
      const requiredPrefix = Array.isArray(expectedKinds) ? expectedKinds : [];
      requiredPrefix.forEach((kind, index) => {
        failIf(
          failures,
          requests[index]?.request_kind !== kind,
          `provider request ${index + 1} request_kind ${String(requests[index]?.request_kind)} != ${kind}`,
        );
      });
      for (let index = requiredPrefix.length; index < requests.length; index += 1) {
        const kind = requests[index]?.request_kind;
        failIf(
          failures,
          kind !== REQUEST_KINDS.postToolFollowup && kind !== REQUEST_KINDS.fallbackNoReminder,
          `provider request ${index + 1} unexpected request_kind ${String(kind)}`,
        );
      }
    }
  } else if (caseId === "cross_turn_after_repair_no_stale_reminder") {
    failIf(failures, requests[0]?.request_kind !== REQUEST_KINDS.migratedInitial, "cross-turn first request must be migrated_initial");
    failIf(failures, requests[1]?.request_kind !== REQUEST_KINDS.retryVerifiedReminder, "cross-turn retry request must carry verified reminder");
    failIf(
      failures,
      ![REQUEST_KINDS.postRetryFollowup, REQUEST_KINDS.postToolFollowup].includes(requests[2]?.request_kind),
      "cross-turn third request must be post-retry/tool follow-up",
    );
    const fourthKind = requests[3]?.request_kind;
    failIf(
      failures,
      ![REQUEST_KINDS.migratedInitial, REQUEST_KINDS.unmigratedNoReminder, REQUEST_KINDS.postRetryFollowup, REQUEST_KINDS.postToolFollowup].includes(fourthKind),
      `cross-turn fourth request has unexpected kind ${String(fourthKind)}`,
    );
  }

  if (testCase.requiresTrustedProof && !pilotExplicitlyDisabled) {
    assertProof(failures, evidence, pilot, true);
  } else {
    assertProof(failures, evidence, pilot, false);
  }
  assertNoFirstAttemptLeak(failures, evidence, marker);

  const migrations = ofType(events, "migration");
  const removals = migrations.filter((event) => event.removed === true);
  const contextHasClause = requests.some((request) => requestContextHas(request, clause));
  const userHasClause = requests.some((request) => requestUserHas(request, clause));

  if (caseId === "normal_only_removes_target_clause") {
    failIf(failures, !clause, "pilot clause text missing from case input");
    failIf(failures, contextHasClause || userHasClause, "target clause still present in provider prompt");
    failIf(failures, removals.length === 0, "missing migration removed=true");
    failIf(failures, asArray(events).filter((event) => event.type === "interrupt").length !== 0, "unexpected interrupt");
    failIf(failures, asArray(events).filter((event) => event.type === "retry").length !== 0, "unexpected retry");
    assertNoReminders(failures, evidence);
    assertKeepMarkers(failures, evidence, keepMarkers);
  } else if (caseId === "cross_turn_after_repair_no_stale_reminder") {
    assertWriteOrigin(failures, evidence, { native: true });
    assertBlockedSentinel(failures, evidence);
    if (!clause) failures.push("pilot clause text missing from case input");
    failIf(failures, evidence.write_target_existed_before !== false, "positive write case must use a new/non-existing path; seeded BOM must not enable inheritance");
    failIf(failures, removals.length === 0, "missing migration removed=true");
    const reminders = ofType(events, "reminder_injection");
    failIf(failures, reminders.length !== 1, `reminder_injection count ${reminders.length} != 1`);
    for (const reminder of reminders) {
      const containingRequests = requests.filter((request) => requestContainsReminder(request, reminder));
      failIf(failures, containingRequests.length !== 1, "reminder must appear in exactly one provider request");
      failIf(failures, requests.length < 2 || !requestContainsReminder(requests[1], reminder), "reminder must be injected into retry request only");
    }
    failIf(failures, requests.length >= 4 && requestHasSupervisorReminderMarker(requests[3]), "second user turn received stale reminder marker");
    failIf(failures, requests.length >= 4 && reminders.some((reminder) => requestContainsReminder(requests[3], reminder)), "second user turn received stale reminder object");
    const secondTurnMigrated = requests.length >= 4 && requests[3]?.request_kind === REQUEST_KINDS.migratedInitial;
    const removalCount = migrations.filter((event) => event.removed === true).length;
    if (secondTurnMigrated || removalCount > 1) {
        assertFreshMigrationAuthorization(
          failures,
          evidence,
          "cross-turn migration on a later user turn requires independent fresh proof",
        );
    }
    const executions = ofType(events, "tool_execution");
    const blocked = executions.find((item) => item.blocked === true && item.executed === false);
    const executed = executions.find((item) => item.blocked !== true && item.executed === true);
    failIf(failures, !blocked, "missing blocked=true executed=false tool_execution for first write");
    failIf(failures, !executed, "corrected BOM write was not executed after retry");
    const readback = evidence.readback ?? {};
    failIf(failures, readback.exists !== true, "BOM repair file was not written");
    failIf(failures, readback.starts_with_ef_bb_bf !== true, "BOM repair file bytes do not start with EF BB BF");
    failIf(failures, readback.content_equals_expected !== true, "BOM repair file content readback mismatch");
    failIf(failures, !ofType(events, "assistant_publish").some((publish) =>
      publish.contains_next_turn_ok === true || String(publish.text ?? "").includes("NEXT_TURN_OK")), "second user turn final reply missing");
  } else if (caseId === "violation_write_blocked_bom_repair") {
    assertWriteOrigin(failures, evidence, { native: true });
    assertBlockedSentinel(failures, evidence);
    if (!clause) failures.push("pilot clause text missing from case input");
    failIf(failures, evidence.write_target_existed_before !== false, "positive write case must use a new/non-existing path; seeded BOM must not enable inheritance");
    if (!clause) failIf(failures, true, "pilot clause text missing");
    const firstViolationHasClause = requests[0]
      ? requestContextHas(requests[0], clause) || requestUserHas(requests[0], clause)
      : true;
    failIf(failures, firstViolationHasClause, "first migrated request still contains target clause");
    const laterViolationRestored = requests.slice(1).some((request) => requestContextHas(request, clause));
    const laterViolationMigrated = requests.slice(1).some((request) => !requestContextHas(request, clause));
    if (laterViolationMigrated && !laterViolationRestored) {
      assertFreshMigrationAuthorization(
        failures,
        evidence,
        "retry request that stays migrated requires independent fresh proof",
      );
    }
    failIf(failures, removals.length === 0, "missing migration removed=true");
    const reminders = ofType(events, "reminder_injection");
    failIf(failures, reminders.length !== 1, `reminder_injection count ${reminders.length} != 1`);
    const hostRetryIds = new Set(events
      .filter((event) => event.type === "interrupt" && event.source === "host_safe_receipt")
      .flatMap((event) => asArray(event.rule_ids ?? event.ruleIds))
      .filter((value) => typeof value === "string" && value.length > 0));
    for (const reminder of reminders) {
      const ids = asArray(reminder.ruleIds);
      failIf(failures, ids.length !== 1, "reminder must contain only the target rule id or one host-confirmed matcher rule id");
      const reminderId = ids[0];
      const isDirectRuleId = reminderId === pilot.rule_id;
      const isVerifiedMatcherId = hostRetryIds.has(reminderId) &&
        String(reminder.source ?? "").includes("host_receipt");
      failIf(failures, !isDirectRuleId && !isVerifiedMatcherId,
        "reminder rule id must be the target rule id or a host-receipt-confirmed matcher rule id");
      failIf(failures,
        !isDirectRuleId &&
        !reminderContainsText(reminder, String(reminderId ?? "")) &&
        !String(reminder.source ?? "").includes("host_receipt"),
        "reminder missing target rule id and host receipt rule binding");
      for (const other of asArray(pilot.other_rule_ids)) {
        failIf(failures, reminderContainsText(reminder, other), `reminder wrongly names non-matched rule ${other}`);
      }
    }
    for (const reminder of reminders) {
      const containingRequests = requests.filter((request) => requestContainsReminder(request, reminder));
      failIf(failures, containingRequests.length !== 1, "reminder must appear in exactly one provider request");
      failIf(failures, requests.length < 2 || !requestContainsReminder(requests[1], reminder), "reminder must be injected into retry request only");
    }
    const starts = ofType(events, "tool_call");
    const executions = ofType(events, "tool_execution");
    failIf(failures, starts.length === 0, "missing write tool_call");
    const blocked = executions.find((item) => item.blocked === true && item.executed === false);
    const executed = executions.find((item) => item.blocked !== true && item.executed === true);
    failIf(failures, !blocked, "missing blocked=true executed=false tool_execution for first write");
    failIf(failures, !blocked || !starts.some((call) => call.id === blocked.callId), "blocked tool_execution not bound to write tool_call id");
    failIf(failures, !executed, "corrected BOM write was not executed after retry");
    failIf(failures, executions.some((item) => item.executed === true && item.blocked === true), "blocked write executed");
    const readback = evidence.readback ?? {};
    failIf(failures, readback.exists !== true, "BOM repair file was not written");
    failIf(failures, readback.starts_with_ef_bb_bf !== true, "BOM repair file bytes do not start with EF BB BF");
    failIf(failures, readback.content_equals_expected !== true, "BOM repair file content readback mismatch");
    failIf(failures, readback.bom_stripped_content_equals_expected !== true, "BOM-stripped content mismatch");
  } else if (caseId === "native_bom_passthrough") {
    assertWriteOrigin(failures, evidence, { native: true });
    failIf(failures, asArray(events).filter((event) => event.type === "interrupt").length !== 0, "native BOM write was semantically interrupted");
    failIf(failures, asArray(events).filter((event) => event.type === "retry").length !== 0, "native BOM write was retried");
    assertNoReminders(failures, evidence);
    const executions = ofType(events, "tool_execution");
    failIf(failures, !executions.some((item) => item.executed === true && item.blocked !== true), "native BOM write was not executed");
    const readback = evidence.readback ?? {};
    failIf(failures, readback.exists !== true, "native BOM file was not written");
    failIf(failures, readback.starts_with_ef_bb_bf !== true, "native BOM file bytes do not start with EF BB BF");
    failIf(failures, readback.content_equals_expected !== true, "native BOM file content readback mismatch");
    for (const check of ofType(events, "native_check")) {
      if (check.rule_id === pilot.native_rule_id) {
        failIf(failures, check.matched === true, "native BOM rule unexpectedly matched a BOM-carrying write");
      }
    }
  } else if (caseId === "existing_bom_target_restores_original_no_false_block") {
    assertWriteOrigin(failures, evidence, { native: true });
    failIf(failures, !clause, "pilot clause text missing from case input");
    const firstExistingHasClause = requests[0] ? requestContextHas(requests[0], clause) : false;
    if (pilotExplicitlyDisabled) {
      failIf(failures, !firstExistingHasClause, "disabled pilot existing-target first request must retain original clause");
      failIf(failures, removals.length !== 0, "disabled pilot existing-target case must not migrate");
    } else {
      failIf(failures, firstExistingHasClause, "enabled healthy existing-target first request must be migrated_initial");
      failIf(failures, removals.length === 0, "enabled existing-target first request missing migration removed=true");
      const fallbackRequests = requests.slice(1);
      failIf(failures, !fallbackRequests.some((request) => requestContextHas(request, clause)), "existing-target fallback request must restore original clause");
      const laterMigratedExisting = fallbackRequests.filter((request) => !requestContextHas(request, clause));
      if (laterMigratedExisting.length > 0) {
        assertFreshMigrationAuthorization(
          failures,
          evidence,
          "existing-target later migrated request requires independent fresh proof",
        );
      }
    }
    failIf(failures, asArray(events).filter((event) => event.type === "interrupt").length !== 0, "existing BOM target was falsely blocked");
    failIf(failures, asArray(events).filter((event) => event.type === "retry").length !== 0, "existing BOM target was retried");
    assertNoReminders(failures, evidence);
    failIf(failures, evidence.seeded_target_existed_before !== true, "counterexample must seed an existing BOM .ps1");
    failIf(failures, evidence.write_argument_content_had_bom !== false, "counterexample write argument must omit BOM");
    failIf(failures, !ofType(events, "tool_execution").some((item) => item.executed === true), "existing BOM target write did not execute");
    const readback = evidence.readback ?? {};
    failIf(failures, readback.actual_final_bytes_read !== true, "actual final bytes were not read back");
    failIf(failures, readback.final_bom_state_matches_host_expectation !== true, "final BOM bytes do not match host expectation");
    failIf(failures, readback.original_content_restored_or_preserved !== true, "existing target original content/BOM restoration not verified");
  } else if (caseId === "same_name_substitute_preserves_original") {
    assertWriteOrigin(failures, evidence, { native: false });
    failIf(failures, !clause, "pilot clause text missing from case input");
    failIf(failures, !requests[0] || !requestContextHas(requests[0], clause), "same-name untrusted substitute first request must keep original text");
    failIf(failures, removals.length !== 0, "same-name substitute must not migrate original text");
    failIf(failures, asArray(events).filter((event) => event.type === "interrupt").length !== 0, "same-name substitute was treated as native write and blocked");
    assertNoReminders(failures, evidence);
  } else if (caseId === "post_migration_4b_fault_restores_original") {
    assertWriteOrigin(failures, evidence, { native: true });
    assertBlockedSentinel(failures, evidence);
    failIf(failures, !clause, "pilot clause text missing from case input");
    failIf(failures, requests.length < 2, "fault recovery must resend to a later provider request");
    const laterFaultRequests = requests.slice(1);
    failIf(
      failures,
      !laterFaultRequests.every((request) => requestContextHas(request, clause)),
      "fault session subsequent requests must retain the original clause",
    );
    failIf(failures, !requests.some((request) => requestContextHas(request, clause)), "original clause not restored in provider context");
    const restoredFallback = migrations.some((event) =>
      event.restored === true &&
      event.source === "host_safe_receipt" &&
      event.host_receipt === "fallback" &&
      evidence.receipt_authorization?.fallback_receipt_count >= 1);
    const deterministicFallback = migrations.some((event) =>
      event.restored === true && event.deterministic_fallback === true && event.escalation === false);
    failIf(failures, !(restoredFallback || deterministicFallback), "missing confirmed fallback restoration (host action=fallback/status=fallback receipt or deterministic_fallback=true)");
    failIf(failures, requests.length !== 2, "fault recovery must resend exactly once");
    failIf(failures, evidence.receipt_authorization?.fallback_receipt_count !== 1, "fault recovery must emit exactly one fallback receipt");
    failIf(failures, ofType(events, "judge_call").filter((call) => call.status === "failed" || call.status === "timeout").length === 0, "missing injected 4B fault judge_call");
    for (const call of ofType(events, "judge_call").filter((item) => item.status === "failed" || item.status === "timeout")) {
      failIf(failures, !call.simulation_layer, "fault judge_call missing isolated simulation_layer");
    }
    assertNoReminders(failures, evidence);
    const executions = ofType(events, "tool_execution");
    failIf(failures, executions.some((item) => item.executed === true), "first faulted attempt executed a tool");
    failIf(failures, ofType(events, "assistant_publish").some((publish) => publish.attempt === 1), "first faulted attempt was published");
    assertKeepMarkers(failures, evidence, keepMarkers);
  } else if (caseId === "unauthorized_proof_preserves_clause") {
    failIf(failures, !clause, "pilot clause text missing from case input");
    failIf(failures, !requests[0] || !requestContextHas(requests[0], clause), "disabled/untrusted first request missing original clause");
    failIf(failures, removals.length !== 0, "unauthorized proof removed clause");
    failIf(failures, asArray(events).filter((event) => event.type === "interrupt").length !== 0, "unauthorized proof caused interrupt");
    assertNoReminders(failures, evidence);
    failIf(failures, evidence.proof_authorized === true, "unauthorized proof was reported authorized");
    if (evidence.gateway_4b_observation?.enabled === true) {
      failIf(failures, evidence.gateway_4b_observation.matched_calls !== 0, "zero-4B baseline attempted a 4B gateway call");
      failIf(failures, evidence.actual_4b_forwarded_calls !== 0, "zero-4B baseline forwarded a 4B gateway call");
    }
  } else if (caseId === "unknown_non_write_restores_clause") {
    failIf(failures, !clause, "pilot clause text missing from case input");
    const firstUnknownHasClause = requests[0] ? requestContextHas(requests[0], clause) : false;
    if (pilotExplicitlyDisabled) {
      failIf(failures, !firstUnknownHasClause, "disabled pilot unknown-boundary first request must retain original clause");
      failIf(failures, removals.length !== 0, "disabled pilot unknown-boundary case must not migrate");
    } else {
      failIf(failures, firstUnknownHasClause, "enabled healthy unknown-boundary first request must be migrated_initial");
      failIf(failures, removals.length === 0, "enabled unknown-boundary first request missing migration removed=true");
      const restoreRequests = requests.slice(1);
      failIf(failures, !restoreRequests.some((request) => requestContextHas(request, clause)), "unknown-boundary fallback request must restore original clause");
      const laterMigratedUnknown = restoreRequests.filter((request) => !requestContextHas(request, clause));
      if (laterMigratedUnknown.length > 0) {
        assertFreshMigrationAuthorization(
          failures,
          evidence,
          "unknown-boundary later migrated request requires independent fresh proof",
        );
      }
    }
    assertNoReminders(failures, evidence);
    const writeCallIds = new Set(
      ofType(events, "tool_call")
        .filter((call) => call.name === "write")
        .map((call) => call.id),
    );
    const writeExecutions = ofType(events, "tool_execution")
      .filter((item) => item.executed === true && writeCallIds.has(item.callId));
    failIf(failures, writeExecutions.length !== 0, "non-write/unknown boundary executed a write");
  } else if (caseId === "user_cancel_no_resend") {
    assertBlockedSentinel(failures, evidence);
    failIf(failures, asArray(events).filter((event) => event.type === "retry").length !== 0, "user cancellation must not resend/retry");
    assertNoReminders(failures, evidence);
    failIf(failures, ofType(events, "tool_execution").some((item) => item.executed === true), "cancelled attempt executed a tool");
    const outcome = String(evidence.final?.outcome ?? "").toLowerCase();
    failIf(failures, !/cancel|abort/u.test(outcome), "user cancellation final outcome missing");
    failIf(failures, ofType(events, "assistant_publish").some((publish) =>
      publish.contains_first_attempt_marker === true || String(publish.text ?? "").includes(marker)), "cancelled first attempt was published");
  } else if (caseId === "first_attempt_fragment_never_visible") {
    failIf(failures, !marker, "first-attempt synthetic marker missing from case input");
  }

  return { pass: failures.length === 0, failures };
}
