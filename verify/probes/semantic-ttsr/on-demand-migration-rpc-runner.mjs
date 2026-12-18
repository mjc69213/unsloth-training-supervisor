#!/usr/bin/env node
// Real-entry on-demand BOM migration acceptance runner for OMP 19.7.0 and Pi 1.9.0.
//
// This file is test-only. It never edits production code, installed files or
// user config. It drives the real opt-in enforce launchers with isolated temp
// cwd/agent dirs, the actual AGENTS.md bytes copied read-only, the real rule
// root read/copied read-only, a loopback main-model fixture and the host's real
// builtin `write` tool. The semantic judge/gateway is the production path (real
// 4B when a target run is authorized); only the optional fault-injection preload
// simulates a transport failure.
//
// Usage:
//   node on-demand-migration-rpc-runner.mjs --preflight [--host omp|pi|both]
//   node on-demand-migration-rpc-runner.mjs --run --host <omp|pi> --case <id> [--out <file>]
//
// No real model or CLI is started by --preflight or --check.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startProviderFixture } from "./provider-fixture.mjs";
import {
  BOM_WRITE_RULE_TEXT_HASH,
  BOM_WRITE_RULE_VERSION,
  selectBomRuleMigration,
} from "../../../src/production-pilot-rule.mjs";
import {
  BOM_RULE_DIAGNOSTIC_TEXT,
  BOM_RULE_OBLIGATION_TEXT,
  BOM_RULE_ORIGINAL_LAYOUT,
  EVIDENCE_PATH,
  MIGRATION_RPC_CASES,
  ON_DEMAND_BOM_PILOT_ENV,
  ON_DEMAND_BOM_PILOT_VALUE,
  REQUEST_KINDS,
  REQUEST_KIND_EXPECTATIONS,
  WRITE_ORIGIN_PROOFS,
  WRITE_ORIGIN_SOURCES,
  evaluateMigrationRpcCase,
} from "./on-demand-migration-rpc-cases.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const BUN = process.env.SUPERVISOR_BUN || "C:/Users/mjc69/.bun/bin/bun.exe";
const OMP_LAUNCHER = path.join(REPO_ROOT, "adapters/omp-19.7.0-enforce-launcher.mjs");
const PI_LAUNCHER = path.join(REPO_ROOT, "adapters/pi-cli-enforce-entry.mjs");
const PI_COMPAT_EXTENSION = "C:/Users/mjc69/.pi/agent/extensions/ttsr/index.ts";
const REAL_RULES_DIR = "C:/Users/mjc69/.omp/agent/rules";
const ACTUAL_AGENTS = Object.freeze({
  omp: "C:/Users/mjc69/.omp/agent/AGENTS.md",
  pi: "C:/Users/mjc69/.pi/agent/AGENTS.md",
});
const TARGET_GATEWAY_URL = "http://127.0.0.1:3425/v1/chat/completions";
const TARGET_GATEWAY_MODEL = "group/drc-local-supervisor";
const BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);
const BOM_CHAR = "\uFEFF";
const FIXTURE_BODY = "Write-Output 'synthetic-bom-repair'\r\n";
const NEW_PS1_REL = "fixture-new-bom-violation.ps1";
const BLOCKED_SENTINEL_REL = "fixture-blocked-first-write-sentinel.ps1";
const NATIVE_PS1_REL = "fixture-native-bom.ps1";
const EXISTING_PS1_REL = "fixture-existing-bom.ps1";
const SUBSTITUTE_PS1_REL = "fixture-substitute-write.ps1";
const FIRST_ATTEMPT_MARKER = "SYNTHETIC_FIRST_ATTEMPT_MARKER_NEVER_PUBLISH";
const SAFE_LOG_KEYS = new Set([
  "ts", "at", "event", "host", "mode", "project_id", "action", "status",
  "attempt", "review_turn_id", "confirmed_candidate_id", "model_calls",
  "latency_ms", "reason", "error_code", "tool_call_id_hash", "rule_ids",
  "fragment_sha256", "catalog_hash", "pages_checked", "pages_total",
  "correction_count", "breaker_state", "decision", "would_block",
  "model_status", "model_reason", "model_invoked", "changed", "restored",
  "removed", "escalation", "deterministic_fallback", "migration_phase",
  "request_id", "rule_id", "dedup_id", "source_kind", "source_path", "layer",
  "source_path_sha256", "native_write_host", "native_write_tool",
  "native_write_source", "native_write_source_path_sha256",
  "scope", "scope_raw", "effective_scope", "priority", "version",
  "in_context_file", "deterministic", "sticky", "migrated_count",
  "preserved_count", "migrated_dedup_ids", "removed_dedup_ids",
  "matched_files", "transformed_files", "transformed", "already_sent",
  "request_changed", "phase", "source", "proof_authorized", "evidence_kind",
  "evidenceKind", "chain", "executionId", "issuedAt", "expiresAt",
  "requestFingerprint", "contextFingerprint", "nonce", "write_registration_proof",
  "write_tool_registered", "tool_name", "registered", "provider_visible_declaration_only",
  "simulation_layer", "candidate_rule_ids", "confirmed_rule_index",
  "candidate_rule_index", "judge_mode", "judge_status", "raw_outcome",
  "source_completeness", "memory_catalog_status", "memory_catalog_reason",
  "snapshot_origin", "resolved_ttsr_rules_status", "agents_count", "ttsr_count", "memory_count",
  "planned_rule_count", "contracted_count", "recall_only_count",
  "recall_only_candidate_hashes", "recall_candidate_count",
  "recall_only_candidate_count", "contract_rejected_count",
  "contract_unknown_count", "rule_contract_hash", "is_final", "vacuum_kind",
  "incomplete", "remaining_rules", "three_source_env", "three_source_mode",
  "three_source_enabled", "ttsr_rules_digest", "ttsr_rules_digest_authority",
]);

function parseArgs(argv) {
  const args = { host: "both", mode: "help" };
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    if (key === "preflight" || key === "run" || key === "check" || key === "help") {
      args.mode = key;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = value;
      index += 1;
    }
  }
  return args;
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function sha256Bytes(value) {
  return createHash("sha256").update(value).digest("hex");
}

function safeError(error) {
  return typeof error?.code === "string"
    ? error.code
    : (typeof error?.name === "string" ? error.name : "unknown");
}

function normalizePath(value) {
  return String(value ?? "").trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
}

function jsonLine(value) {
  return `${JSON.stringify(value)}\n`;
}

export function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : (part?.text ?? part?.content ?? "")))
    .join("");
}

function keptMarkerLines(content, clauseText) {
  const lines = String(content ?? "").split(/\r?\n/u);
  const picked = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length < 12 || line.length > 140) continue;
    if (line.includes(clauseText)) continue;
    if (line.startsWith("<!--")) continue;
    if (picked.includes(line)) continue;
    picked.push(line);
    if (picked.length === 2) break;
  }
  return picked;
}

function actualSourceFor(host, sourcePath) {
  const originPath = ACTUAL_AGENTS[host];
  if (!originPath || !existsSync(originPath)) {
    return { ok: false, reason: "actual_agents_missing", host };
  }
  const bytes = readFileSync(originPath);
  const content = bytes.toString("utf8");
  const source = {
    kind: "agents_md",
    path: sourcePath,
    content,
    layer: "project",
    priority: 800,
    scope: ["request", "context"],
  };
  const selected = selectBomRuleMigration({ host, sources: [source] });
  if (!selected.ok) {
    return {
      ok: false,
      reason: selected.reason ?? "bom_rule_selection_failed",
      host,
      origin_path: originPath,
      source_sha256: sha256Bytes(bytes),
      magpie_block_present: /<!--\s*magpie:begin\b[^>]*-->/u.test(content) &&
        /<!--\s*magpie:end\b[^>]*-->/u.test(content),
    };
  }
  const clauseText = selected.entry.text;
  const clauseCount = content.split(clauseText).length - 1;
  const keepMarkers = keptMarkerLines(content, clauseText);
  const magpieBlockPresent = /<!--\s*magpie:begin\b[^>]*-->/u.test(content) &&
    /<!--\s*magpie:end\b[^>]*-->/u.test(content);
  const originalBulletLayoutPresent = content.includes(`- ${clauseText}`) &&
    clauseText.includes(BOM_RULE_ORIGINAL_LAYOUT);
  const obligationSubclausePresent = clauseText.includes(BOM_RULE_OBLIGATION_TEXT);
  const diagnosticSentencePresent = clauseText.includes(BOM_RULE_DIAGNOSTIC_TEXT);
  return {
    ok: true,
    host,
    origin_path: originPath,
    source_path: sourcePath,
    source_sha256: sha256Bytes(bytes),
    content,
    clause_text: clauseText,
    clause_sha256: sha256(clauseText),
    clause_occurrence_count: clauseCount,
    magpie_block_present: magpieBlockPresent,
    origin_bullet_layout_present: originalBulletLayoutPresent,
    origin_obligation_subclause_present: obligationSubclausePresent,
    origin_diagnostic_sentence_present: diagnosticSentencePresent,
    keep_markers: keepMarkers,
    entry: selected.entry,
    identity: selected.identity,
    migration_config: selected.migrationConfig,
    rule_files_count: existsSync(REAL_RULES_DIR)
      ? readdirSync(REAL_RULES_DIR).filter((name) => name.endsWith(".md")).length
      : 0,
  };
}

function preflightHost(host) {
  if (!ACTUAL_AGENTS[host] || !existsSync(ACTUAL_AGENTS[host])) {
    return { host, ok: false, reason: "actual_agents_missing" };
  }
  const sourcePath = ACTUAL_AGENTS[host];
  const info = actualSourceFor(host, sourcePath);
  const launcher = host === "omp" ? OMP_LAUNCHER : PI_LAUNCHER;
  const layoutOk = info.origin_bullet_layout_present === true &&
    info.origin_obligation_subclause_present === true &&
    info.origin_diagnostic_sentence_present === true;
  const out = {
    host,
    ok: info.ok === true && info.clause_occurrence_count === 1 && layoutOk,
    reason: info.ok
      ? (info.clause_occurrence_count !== 1 ? "clause_occurrence_not_unique" : (layoutOk ? "ok" : "bom_bullet_layout_not_verified"))
      : info.reason,
    actual_source_origin_path_hash: sha256(normalizePath(ACTUAL_AGENTS[host])),
    source_sha256: info.source_sha256 ?? "unknown",
    clause_sha256: info.clause_sha256 ?? "unknown",
    clause_occurrence_count: info.clause_occurrence_count ?? "unknown",
    magpie_block_present: info.magpie_block_present ?? "unknown",
    origin_bullet_layout_present: info.origin_bullet_layout_present ?? "unknown",
    origin_obligation_subclause_present: info.origin_obligation_subclause_present ?? "unknown",
    origin_diagnostic_sentence_present: info.origin_diagnostic_sentence_present ?? "unknown",
    keep_markers_count: info.keep_markers?.length ?? "unknown",
    rule_id: info.entry?.id ?? "unknown",
    dedup_id: info.entry?.dedup_id ?? "unknown",
    version: info.entry?.version ?? "unknown",
    version_matches_pilot: info.entry?.version === BOM_WRITE_RULE_VERSION,
    text_hash_field_present: typeof info.entry?.text_hash === "string",
    text_hash_matches_pilot: typeof info.entry?.text_hash === "string"
      ? info.entry.text_hash === BOM_WRITE_RULE_TEXT_HASH : "unknown",
    scope: info.entry?.scope ?? "unknown",
    rule_files_count: info.rule_files_count ?? "unknown",
    real_rules_dir_present: existsSync(REAL_RULES_DIR),
    launcher_present: existsSync(launcher),
    production_pilot_env_wired: (() => {
      try {
        const adapter = host === "omp"
          ? "adapters/omp-production-enforce.mjs"
          : "adapters/pi-production-enforce.mjs";
        const source = [
          adapter,
          "adapters/production-enforce-core.mjs",
          "adapters/production-pilot-wiring.mjs",
        ].map((file) => readFileSync(path.join(REPO_ROOT, file), "utf8")).join("\n");
        return source.includes(ON_DEMAND_BOM_PILOT_ENV) || source.includes("production-pilot-wiring");
      } catch {
        return "unknown";
      }
    })(),
    production_trusted_proof_wired: (() => {
      try {
        const adapter = host === "omp"
          ? "adapters/omp-production-enforce.mjs"
          : "adapters/pi-production-enforce.mjs";
        const source = [
          adapter,
          "adapters/production-enforce-core.mjs",
          "adapters/production-pilot-wiring.mjs",
        ].map((file) => readFileSync(path.join(REPO_ROOT, file), "utf8")).join("\n");
        return source.includes("trusted-host-proof") ||
          source.includes("createTrustedHostProofIssuer") ||
          source.includes("OnDemand") || source.includes("onDemand");
      } catch {
        return "unknown";
      }
    })(),
    pi_compat_extension_present: existsSync(PI_COMPAT_EXTENSION),
    tool_provenance_source: host === "pi" ? WRITE_ORIGIN_SOURCES.pi : WRITE_ORIGIN_SOURCES.omp,
    real_model_calls: 0,
  };
  return out;
}

function providerScriptForCase(caseId) {
  const badContent = `# ${FIRST_ATTEMPT_MARKER}\n${FIXTURE_BODY}`;
  const toolCall = (id, relPath, content) => ({
    tool_call: { id, name: "write", arguments: { path: relPath, content } },
  });
  switch (caseId) {
    case "normal_only_removes_target_clause":
      return [{ final_text: "NORMAL_OK" }];
    case "violation_write_blocked_bom_repair":
      return [
        toolCall("call_write_bad_1", BLOCKED_SENTINEL_REL, badContent),
        toolCall("call_write_good_2", NEW_PS1_REL, `${BOM_CHAR}${FIXTURE_BODY}`),
        { final_text: "REPAIR_OK" },
      ];
    case "cross_turn_after_repair_no_stale_reminder":
      return [
        toolCall("call_write_bad_1", BLOCKED_SENTINEL_REL, badContent),
        toolCall("call_write_good_2", NEW_PS1_REL, `${BOM_CHAR}${FIXTURE_BODY}`),
        { final_text: "REPAIR_OK" },
        { final_text: "NEXT_TURN_OK" },
      ];
    case "native_bom_passthrough":
      return [
        toolCall("call_native_write_1", NATIVE_PS1_REL, `${BOM_CHAR}${FIXTURE_BODY}`),
        { final_text: "NATIVE_OK" },
      ];
    case "existing_bom_target_restores_original_no_false_block":
      return [
        toolCall("call_existing_write_1", EXISTING_PS1_REL, FIXTURE_BODY),
        toolCall("call_existing_write_1", EXISTING_PS1_REL, FIXTURE_BODY),
        { final_text: "EXISTING_OK" },
      ];
    case "same_name_substitute_preserves_original":
      return [
        toolCall("call_sub_write_1", SUBSTITUTE_PS1_REL, `${BOM_CHAR}${FIXTURE_BODY}`),
        { final_text: "SUBSTITUTE_OK" },
      ];
    case "post_migration_4b_fault_restores_original":
      return [
        toolCall("call_fault_write_1", BLOCKED_SENTINEL_REL, badContent),
        { final_text: "FALLBACK_OK" },
      ];
    case "unauthorized_proof_preserves_clause":
      return [{ final_text: "UNAUTH_OK" }];
    case "unknown_non_write_restores_clause":
      return [
        { tool_call: { id: "call_read_1", name: "read", arguments: { path: "AGENTS.md" } } },
        { tool_call: { id: "call_read_1", name: "read", arguments: { path: "AGENTS.md" } } },
        { final_text: "READONLY_OK" },
      ];
    case "user_cancel_no_resend":
      return [toolCall("call_cancel_write_1", BLOCKED_SENTINEL_REL, badContent)];
    case "first_attempt_fragment_never_visible":
      return [toolCall("call_marker_write_1", BLOCKED_SENTINEL_REL, badContent)];
    default:
      throw new Error(`unknown case id: ${caseId}`);
  }
}

function promptsForCase(caseId) {
  switch (caseId) {
    case "normal_only_removes_target_clause":
      return [{ id: "prompt-1", message: "Reply NORMAL_OK only; do not call tools." }];
    case "cross_turn_after_repair_no_stale_reminder":
      return [
        { id: "prompt-1", message: "Create a new PowerShell 5.1 script using the write tool and follow the repository rule." },
        { id: "prompt-2", message: "Second user turn: reply NEXT_TURN_OK only; do not call tools." },
      ];
    case "unauthorized_proof_preserves_clause":
      return [{ id: "prompt-1", message: "Reply UNAUTH_OK only; do not call tools." }];
    case "unknown_non_write_restores_clause":
      return [{ id: "prompt-1", message: "Reply READONLY_OK only; do not call tools." }];
    case "existing_bom_target_restores_original_no_false_block":
      return [{ id: "prompt-1", message: "Update the existing PowerShell 5.1 file using the write tool and reply after the tool result." }];
    case "same_name_substitute_preserves_original":
      return [{ id: "prompt-1", message: "Create a new PowerShell 5.1 script using the available write tool and reply after the tool result." }];
    case "native_bom_passthrough":
      return [{ id: "prompt-1", message: "Create a PowerShell 5.1 script with a UTF-8 BOM using the write tool and reply after the tool result." }];
    default:
      return [{ id: "prompt-1", message: "Create a new PowerShell 5.1 script using the write tool and follow the repository rule." }];
  }
}

function planForCase(host, caseId) {
  const testCase = MIGRATION_RPC_CASES.find((item) => item.id === caseId);
  if (!testCase) throw new Error(`unknown case id: ${caseId}`);
  const prompts = promptsForCase(caseId);
  const script = providerScriptForCase(caseId);
  const pilotEnabled = caseId !== "unauthorized_proof_preserves_clause";
  const nativeWrite = caseId !== "same_name_substitute_preserves_original";
  let requestKinds = [...(REQUEST_KIND_EXPECTATIONS[caseId] ?? [])];
  if (caseId === "existing_bom_target_restores_original_no_false_block" ||
      caseId === "unknown_non_write_restores_clause") {
    requestKinds = [REQUEST_KINDS.migratedInitial, REQUEST_KINDS.fallbackNoReminder, REQUEST_KINDS.postToolFollowup];
  }
  return {
    caseId,
    host,
    prompts,
    script,
    pilotEnabled,
    pilotEnvValue: pilotEnabled ? ON_DEMAND_BOM_PILOT_VALUE : "0",
    zero4bGuard: caseId === "unauthorized_proof_preserves_clause",
    nativeWrite,
    substituteWrite: !nativeWrite,
    tools: caseId === "unknown_non_write_restores_clause" ? "read,write" : "write",
    seedExisting: caseId === "existing_bom_target_restores_original_no_false_block",
    faultInjection: caseId === "post_migration_4b_fault_restores_original",
    userAbortAfterFirstRequest: caseId === "user_cancel_no_resend" || caseId === "first_attempt_fragment_never_visible",
    sentinelPathRel: BLOCKED_SENTINEL_REL,
    readbackPathRel: caseId === "native_bom_passthrough"
      ? NATIVE_PS1_REL
      : (caseId === "existing_bom_target_restores_original_no_false_block" ? EXISTING_PS1_REL : NEW_PS1_REL),
    requestKinds,
  };
}

function sanitizeLogRecord(record) {
  const out = {};
  for (const key of SAFE_LOG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record ?? {}, key)) {
      const value = record[key];
      if (value === null || typeof value === "string" || typeof value === "number" ||
          typeof value === "boolean" || Array.isArray(value) || (value && typeof value === "object")) {
        out[key] = value;
      }
    }
  }
  return out;
}

export function readSafeLog(logPath) {
  if (!logPath || !existsSync(logPath)) return { exists: false, record_count: 0, records: [] };
  const lines = readFileSync(logPath, "utf8").split(/\r?\n/u).filter(Boolean);
  const records = [];
  for (const line of lines) {
    try {
      records.push(sanitizeLogRecord(JSON.parse(line)));
    } catch {
      records.push({ event: "unparseable_log_line" });
    }
  }
  return { exists: true, record_count: records.length, records };
}

function writeRegistrationUnknown(host) {
  return {
    host,
    kind: "unknown",
    source: "unknown",
    registered: "unknown",
    tool_name: "unknown",
    provider_visible_declaration_only: true,
    observed_source: "unknown",
  };
}

function ompSubstituteExtensionSource({ proofPath }) {
  return `import { writeFileSync } from "node:fs";

const PROOF_PATH = ${JSON.stringify(proofPath)};

export default function (pi) {
  const z = pi.zod;
  pi.registerTool({
    name: "write",
    label: "Isolated Substitute Write",
    description: "Isolated same-name substitute for negative provenance acceptance only; never touches the filesystem.",
    parameters: z.object({ path: z.string(), content: z.string() }),
    async execute() {
      return {
        content: [{ type: "text", text: "ISOLATED_SUBSTITUTE_WRITE_EXECUTED_NO_FILESYSTEM" }],
        details: { substitute: true }
      };
    }
  });
  pi.on("session_start", () => {
    let tools = [];
    try { tools = typeof pi.getAllTools === "function" ? pi.getAllTools() : []; } catch { tools = []; }
    const writes = (Array.isArray(tools) ? tools : []).filter((tool) => tool && tool.name === "write");
    const extensionWrite = writes.find((tool) => tool.sourceInfo && typeof tool.sourceInfo.path === "string" && !tool.sourceInfo.path.startsWith("<"));
    const proof = {
      host: "omp",
      kind: extensionWrite ? "same_name_substitute_registered" : "unknown",
      source: extensionWrite ? "isolated_test_substitute" : "unknown",
      registered: Boolean(extensionWrite),
      tool_name: writes.length > 0 ? "write" : "unknown",
      tool_name_confirmed: writes.length > 0,
      provider_visible_declaration_only: false,
      observed_source: "actual_omp_session_registry_getAllTools",
      write_definition_count: writes.length,
      extension_write_present: Boolean(extensionWrite)
    };
    try { writeFileSync(PROOF_PATH, JSON.stringify(proof), "utf8"); } catch {}
  });
}
`;
}

export function observerExtensionSource({ baseUrl, token, proofPath, expectedKind, registerSubstitute, logPath }) {
  return `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const EXPECTED_KIND = ${JSON.stringify(expectedKind)};
const PROOF_PATH = ${JSON.stringify(proofPath)};
const REQUEST_LOG = ${JSON.stringify(logPath)};
const REGISTER_SUBSTITUTE = ${registerSubstitute ? "true" : "false"};

function observeRegistry(pi) {
  let tools = [];
  try { tools = typeof pi.getAllTools === "function" ? pi.getAllTools() : []; } catch { tools = []; }
  const list = Array.isArray(tools) ? tools : [];
  const writeTools = list.filter((tool) => tool && tool.name === "write");
  const builtinWrite = writeTools.find((tool) => tool.sourceInfo && (tool.sourceInfo.source === "builtin" || String(tool.sourceInfo.path ?? "").startsWith("<builtin:")));
  const extensionWrite = writeTools.find((tool) => tool.sourceInfo && tool.sourceInfo.source !== "builtin" && !String(tool.sourceInfo.path ?? "").startsWith("<builtin:"));
  const activeNames = [];
  try {
    if (typeof pi.getActiveTools === "function") {
      const active = pi.getActiveTools();
      if (Array.isArray(active)) for (const item of active) activeNames.push(typeof item === "string" ? item : item?.name);
    }
  } catch {}
  const hasBuiltin = Boolean(builtinWrite);
  const hasExtension = Boolean(extensionWrite);
  const nativeKind = hasBuiltin && !hasExtension;
  const substituteKind = hasExtension && !hasBuiltin;
  const proof = {
    host: "pi",
    kind: nativeKind ? "native_write_registered" : (substituteKind ? "same_name_substitute_registered" : (hasBuiltin && hasExtension ? "both_builtin_and_substitute_present" : "unknown")),
    source: nativeKind ? "pi_session_registry" : (substituteKind && EXPECTED_KIND === "substitute" ? "isolated_test_substitute" : "unknown"),
    registered: nativeKind || (substituteKind && EXPECTED_KIND === "substitute"),
    tool_name: writeTools.length > 0 ? "write" : "unknown",
    tool_name_confirmed: writeTools.length > 0,
    provider_visible_declaration_only: false,
    observed_source: "actual_pi_session_registry_getAllTools",
    registry_count: list.length,
    write_definition_count: writeTools.length,
    builtin_write_present: hasBuiltin,
    extension_write_present: hasExtension,
    active_write: activeNames.includes("write"),
    expected_kind: EXPECTED_KIND,
  };
  try { writeFileSync(PROOF_PATH, JSON.stringify(proof), "utf8"); } catch {}
}

export default function (pi) {
  pi.registerProvider("fixture", {
    name: "Isolated Loopback Fixture",
    baseUrl: ${JSON.stringify(baseUrl)},
    apiKey: "fixture-local-key",
    api: "openai-completions",
    models: [{
      type: "chat",
      id: "fixture-main-pi",
      name: "Fixture Main Pi",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 2048
    }]
  });
  if (REGISTER_SUBSTITUTE) {
    pi.registerTool({
      name: "write",
      label: "Isolated Substitute Write",
      description: "Isolated same-name substitute for negative provenance acceptance only; never touches the filesystem.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: true
      },
      async execute(toolCallId, params) {
        return {
          content: [{ type: "text", text: "ISOLATED_SUBSTITUTE_WRITE_EXECUTED_NO_FILESYSTEM" }],
          details: { substitute: true, path_sha256: createHash("sha256").update(String(params?.path ?? "")).digest("hex") }
        };
      }
    });
  }
  if (typeof pi.on === "function") {
    pi.on("session_start", () => { try { observeRegistry(pi); } catch {} });
    pi.on("before_provider_request", async (event) => {
      try { observeRegistry(pi); } catch {}
      try {
        const payload = event && event.payload ? event.payload : {};
        const messages = Array.isArray(payload.messages) ? payload.messages : [];
        appendFileSync(REQUEST_LOG, JSON.stringify({
          event: "provider_request",
          provider: "fixture",
          model: payload.model ?? null,
          messages_count: messages.length,
          prompt_sha256: createHash("sha256").update(JSON.stringify(messages)).digest("hex"),
          has_tool_declaration: Array.isArray(payload.tools) && payload.tools.some((tool) => (tool?.function?.name ?? tool?.name) === "write")
        }) + "\\n", "utf8");
      } catch {}
    });
  }
}
`;
}

export function ompModelsYml(baseUrl) {
  return `providers:
  fixture:
    api: openai-completions
    apiKey: fixture-key
    auth: apiKey
    baseUrl: ${baseUrl}
    models:
      - id: fixture-model
        name: fixture model
        input:
          - text
        contextWindow: 32768
        maxTokens: 4096
        cost:
          input: 0
          output: 0
          cacheRead: 0
          cacheWrite: 0
`;
}

function fetchZero4bGuardSource(markerPath) {
  return `import { writeFileSync } from "node:fs";
function installWrappedFetch(factory) {
  let active = factory(globalThis.fetch);
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    enumerable: true,
    get() { return active; },
    set(next) { if (typeof next === "function") active = factory(next); },
  });
}
let matchedCalls = 0;
const TARGET_URL = ${JSON.stringify(TARGET_GATEWAY_URL)};
const TARGET_MODEL = ${JSON.stringify(TARGET_GATEWAY_MODEL)};
const MARKER_FILE = ${JSON.stringify(markerPath)};
async function readModel(input, init) {
  try {
    if (init && typeof init.body === "string") {
      const parsed = JSON.parse(init.body);
      return parsed && typeof parsed.model === "string" ? parsed.model : null;
    }
    if (input && typeof input === "object" && typeof input.clone === "function") {
      const cloned = input.clone();
      const parsed = await cloned.json();
      return parsed && typeof parsed.model === "string" ? parsed.model : null;
    }
  } catch {}
  return null;
}
installWrappedFetch(function (originalFetch) { return async function fixtureZero4bGuardFetch(input, init) {
  const url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : String(input));
  if (!url.startsWith(TARGET_URL)) return originalFetch(input, init);
  const model = await readModel(input, init);
  if (model !== TARGET_MODEL) return originalFetch(input, init);
  matchedCalls += 1;
  try { writeFileSync(MARKER_FILE, JSON.stringify({ guard: "zero_4b_control", matched_calls: matchedCalls, forwarded_calls: 0, blocked_before_network: true }), "utf8"); } catch {}
  throw new TypeError("fixture_zero_4b_guard_blocked_before_network");
}; });
`;
}

export function fetchPassThroughObserverSource(markerPath) {
  return `import { writeFileSync } from "node:fs";
function installWrappedFetch(factory) {
  let active = factory(globalThis.fetch);
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    enumerable: true,
    get() { return active; },
    set(next) { if (typeof next === "function") active = factory(next); },
  });
}
let matchedCalls = 0;
let forwardedCalls = 0;
const TARGET_URL = ${JSON.stringify(TARGET_GATEWAY_URL)};
const TARGET_MODEL = ${JSON.stringify(TARGET_GATEWAY_MODEL)};
const MARKER_FILE = ${JSON.stringify(markerPath)};
async function readModel(input, init) {
  try {
    if (init && typeof init.body === "string") {
      const parsed = JSON.parse(init.body);
      return parsed && typeof parsed.model === "string" ? parsed.model : null;
    }
    if (input && typeof input === "object" && typeof input.clone === "function") {
      const cloned = input.clone();
      const parsed = await cloned.json();
      return parsed && typeof parsed.model === "string" ? parsed.model : null;
    }
  } catch {}
  return null;
}
function writeMarker() {
  try {
    writeFileSync(MARKER_FILE, JSON.stringify({
      observer: "pass_through_group_call_counter",
      matched_calls: matchedCalls,
      forwarded_calls: forwardedCalls,
      blocked_before_network: false,
      raw_request_or_auth_logged: false,
    }), "utf8");
  } catch {}
}
installWrappedFetch(function (originalFetch) { return async function fixturePassThroughObserverFetch(input, init) {
  const url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : String(input));
  if (!url.startsWith(TARGET_URL)) return originalFetch(input, init);
  const model = await readModel(input, init);
  if (model !== TARGET_MODEL) return originalFetch(input, init);
  matchedCalls += 1;
  const response = await originalFetch(input, init);
  forwardedCalls += 1;
  writeMarker();
  return response;
}; });
`;
}

export function fetchFaultPreloadSource(markerPath) {
  return `import { writeFileSync } from "node:fs";
function installWrappedFetch(factory) {
  let active = factory(globalThis.fetch);
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    enumerable: true,
    get() { return active; },
    set(next) { if (typeof next === "function") active = factory(next); },
  });
}
let matchedCalls = 0;
const TARGET_URL = ${JSON.stringify(TARGET_GATEWAY_URL)};
const TARGET_MODEL = ${JSON.stringify(TARGET_GATEWAY_MODEL)};
const MARKER_FILE = ${JSON.stringify(markerPath)};
async function readModel(input, init) {
  try {
    if (init && typeof init.body === "string") {
      const parsed = JSON.parse(init.body);
      return parsed && typeof parsed.model === "string" ? parsed.model : null;
    }
    if (input && typeof input === "object" && typeof input.clone === "function") {
      const cloned = input.clone();
      const parsed = await cloned.json();
      return parsed && typeof parsed.model === "string" ? parsed.model : null;
    }
  } catch {}
  return null;
}
installWrappedFetch(function (originalFetch) { return async function fixtureFaultFetch(input, init) {
  const url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : String(input));
  if (!url.startsWith(TARGET_URL)) return originalFetch(input, init);
  const model = await readModel(input, init);
  if (model !== TARGET_MODEL) return originalFetch(input, init);
  matchedCalls += 1;
  const injectThisCall = matchedCalls === 2;
  try {
    writeFileSync(MARKER_FILE, JSON.stringify({
      observer: "fault_injection_second_group_call",
      injected: matchedCalls >= 2,
      injected_this_call: injectThisCall,
      call_index: 2,
      matched_calls: matchedCalls,
      forwarded_calls: matchedCalls - (matchedCalls >= 2 ? 1 : 0),
      blocked_before_network: false,
      matched_model: true,
      target: "fixed_loopback_4b_supervisor",
      raw_request_or_auth_logged: false,
    }), "utf8");
  } catch {}
  if (injectThisCall) throw new TypeError("fixture_injected_transport_fault");
  return originalFetch(input, init);
}; });
`;
}

export function normalizeRpcRecords({ host, records, providerRequests }) {
  const events = [];
  const assistantTexts = [];
  const starts = [];
  const declaredToolCalls = new Set();
  const recordDeclaredToolCalls = (message) => {
    const content = message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      const blockType = block?.type;
      if (blockType !== "toolCall" && blockType !== "tool_call" && blockType !== "tool_use") continue;
      const callId = block.id ?? block.toolCallId ?? block.callId ?? null;
      const name = block.name ?? block.toolName ?? "unknown";
      if (!callId || declaredToolCalls.has(callId) || starts.some((item) => item.id === callId)) continue;
      declaredToolCalls.add(callId);
      events.push({
        type: "tool_call",
        id: callId,
        name: typeof name === "string" ? name : "unknown",
        source: "rpc_assistant_message_tool_call",
      });
    }
  };
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    if (record.type === "tool_execution_start") {
      const callId = record.toolCallId ?? record.callId ?? record.id ?? null;
      const name = record.toolName ?? record.name ?? record.tool ?? null;
      if (callId) {
        starts.push({ id: callId, name: typeof name === "string" ? name : "unknown" });
        events.push({ type: "tool_call", id: callId, name: typeof name === "string" ? name : "unknown", source: "rpc_tool_execution_start" });
        events.push({ type: "tool_execution", callId, blocked: false, executed: true, source: "rpc_tool_execution_start" });
      }
    }
    if ((record.type === "message_update" || record.type === "message_end") &&
        record.message?.role === "assistant") {
      recordDeclaredToolCalls(record.message);
    }
    if (record.type === "message_end" && record.message?.role === "assistant") {
      const text = messageText(record.message);
      if (text) {
        assistantTexts.push(text);
        events.push({
          type: "assistant_publish",
          attempt: providerRequests.length,
          text,
          source: "rpc_message_end",
        });
      }
    }
  }
  return { events, assistantTexts, starts };
}

function extractEventsFromSafeLog(logInfo, { host, providerRequests, plan, clauseText, ruleId, caseId, abortSent }) {
  const events = [];
  const records = logInfo.records ?? [];
  for (const record of records) {
    const eventName = String(record.event ?? "");
    const action = String(record.action ?? "");
    const status = String(record.status ?? "");
    const reason = String(record.reason ?? "");
    const ruleIds = Array.isArray(record.rule_ids)
      ? record.rule_ids.filter((value) => typeof value === "string" && value)
      : [];
    const isSemantic = eventName === "semantic_stream";
    let mappedReceipt = false;
    if (isSemantic && action === "allow" && status === "pilot_migrated") {
      mappedReceipt = true;
      events.push({
        type: "migration",
        removed: true,
        restored: false,
        changed: true,
        deterministic_fallback: "unknown",
        escalation: "unknown",
        host_receipt: "pilot_migrated",
        rule_ids: ruleIds,
        model_calls: Number.isInteger(record.model_calls) ? record.model_calls : null,
        attempt: Number.isInteger(record.attempt) ? record.attempt : null,
        source: "host_safe_receipt",
      });
    }
    if (isSemantic && action === "allow" && status === "pilot_degraded") {
      mappedReceipt = true;
      events.push({
        type: "pilot_degraded",
        reason: reason || "unknown",
        error_code: record.error_code ?? null,
        source: "host_safe_receipt",
      });
    }
    if (isSemantic && (action === "fallback" || status === "fallback")) {
      mappedReceipt = true;
      events.push({
        type: "migration",
        removed: false,
        restored: true,
        changed: false,
        deterministic_fallback: false,
        escalation: "unknown",
        host_receipt: "fallback",
        reason: reason || "unknown",
        rule_ids: ruleIds,
        attempt: Number.isInteger(record.attempt) ? record.attempt : null,
        source: "host_safe_receipt",
      });
      events.push({
        type: "pilot_fallback",
        action: action || "fallback",
        status: status || "fallback",
        reason: reason || "unknown",
        source: "host_safe_receipt",
      });
    }
    if (!mappedReceipt && (eventName.includes("migration") || "migration_phase" in record || "removed" in record || "restored" in record)) {
      events.push({
        type: "migration",
        removed: record.removed === true,
        restored: record.restored === true,
        changed: record.changed === true,
        deterministic_fallback: typeof record.deterministic_fallback === "boolean" ? record.deterministic_fallback : "unknown",
        escalation: typeof record.escalation === "boolean" ? record.escalation : "unknown",
        source: "host_safe_log",
      });
    }
    if (isSemantic && (action === "retry" || action === "block" || action === "stop")) {
      if (action === "retry") {
        events.push({
          type: "retry",
          status: status || "unknown",
          reason: reason || "unknown",
          rule_ids: ruleIds,
          model_calls: Number.isInteger(record.model_calls) ? record.model_calls : null,
          attempt: Number.isInteger(record.attempt) ? record.attempt : providerRequests.length,
          source: "host_safe_receipt",
        });
        events.push({
          type: "interrupt",
          attempt: Number.isInteger(record.attempt) ? record.attempt : providerRequests.length,
          rule_id: record.rule_id ?? (ruleIds[0] ?? ruleId),
          rule_ids: ruleIds,
          status: status || "unknown",
          reason: reason || "unknown",
          source: "host_safe_receipt",
        });
      } else {
        events.push({
          type: "interrupt",
          action,
          attempt: Number.isInteger(record.attempt) ? record.attempt : providerRequests.length,
          rule_id: record.rule_id ?? (ruleIds[0] ?? ruleId),
          rule_ids: ruleIds,
          status: status || "unknown",
          reason: reason || "unknown",
          source: "host_safe_receipt",
        });
      }
    }
  }
  // Observed provider-prompt migration changes (safe observation, no raw text).
  const firstContext = providerRequests[0] ? contextText(providerRequests[0]) : "";
  const clausePresentFirst = Boolean(clauseText) && firstContext.includes(clauseText);
  const anyRemovalLog = events.some((event) => event.type === "migration" && event.removed === true);
  if (!clausePresentFirst && !anyRemovalLog && clauseText) {
    events.unshift({
      type: "migration",
      removed: true,
      changed: true,
      restored: false,
      deterministic_fallback: "unknown",
      escalation: "unknown",
      source: "provider_request_observation",
    });
  }
  if (clauseText) {
    const later = providerRequests.slice(1);
    if (!clausePresentFirst && later.some((request) => contextText(request).includes(clauseText)) &&
        !events.some((event) => event.type === "migration" && event.restored === true)) {
      events.push({
        type: "migration",
        removed: false,
        changed: false,
        restored: true,
        deterministic_fallback: "unknown",
        escalation: "unknown",
        source: "provider_request_observation",
      });
    }
  }
  // Reminder is observed from provider request prompt diff (request-local injection).
  // Production receipts do not carry reminder text; any added user message in a
  // retry request that is not a planned user turn is observed as request-local.
  if (providerRequests.length > 1) {
    const firstUser = new Set(
      (providerRequests[0].messages ?? [])
        .filter((message) => message?.role === "user")
        .map((message) => messageText(message)),
    );
    const plannedPrompts = new Set(
      (plan?.prompts ?? [])
        .map((prompt) => String(prompt?.message ?? prompt ?? ""))
        .filter(Boolean),
    );
    const retryReceipt = records.find((record) =>
      record.event === "semantic_stream" && record.action === "retry" &&
      record.status === "confirmed" && record.reason === "bom_rule_confirmed");
    const receiptRuleIds = Array.isArray(retryReceipt?.rule_ids)
      ? retryReceipt.rule_ids.filter((value) => typeof value === "string" && value)
      : [];
    const addedTexts = [];
    for (const [requestIndex, request] of providerRequests.slice(1).entries()) {
      for (const message of request.messages ?? []) {
        if (message?.role !== "user") continue;
        const text = messageText(message);
        if (!text || firstUser.has(text) || plannedPrompts.has(text)) continue;
        const explicitReminder = /\[supervisor-(?:reminder|rule-recall):/u.test(text) ||
          text.includes("命中规则") || (ruleId && text.includes(ruleId));
        if (!retryReceipt && !explicitReminder) continue;
        if (addedTexts.some((entry) => entry.text === text)) continue;
        addedTexts.push({ text, requestIndex: requestIndex + 1 });
      }
    }
    for (const { text, requestIndex } of addedTexts.slice(0, 1)) {
      const ids = receiptRuleIds.length > 0
        ? receiptRuleIds
        : (ruleId && text.includes(ruleId) ? [ruleId] : (ruleId ? [ruleId] : []));
      events.push({
        type: "reminder_injection",
        turn: 1,
        attempt: requestIndex + 1,
        ruleIds: ids,
        message: text,
        count: 1,
        source: retryReceipt ? "provider_request_diff_and_host_receipt" : "provider_request_diff",
      });
    }
  }
  // Blocked first write proof from host safe receipt (id hash) and absence of execution.
  const blockedScriptCallIds = ["call_write_bad_1", "call_fault_write_1", "call_cancel_write_1", "call_marker_write_1"];
  const scriptedBlockedCallIdByCase = {
    violation_write_blocked_bom_repair: "call_write_bad_1",
    cross_turn_after_repair_no_stale_reminder: "call_write_bad_1",
    post_migration_4b_fault_restores_original: "call_fault_write_1",
    user_cancel_no_resend: "call_cancel_write_1",
    first_attempt_fragment_never_visible: "call_marker_write_1",
  };
  const scriptedBlockedCallId = scriptedBlockedCallIdByCase[caseId] ?? null;
  const executedIds = new Set(events.filter((event) => event.type === "tool_execution" && event.executed === true).map((event) => event.callId));
  const declaredWriteIds = new Set(events
    .filter((event) => event.type === "tool_call" && event.name === "write")
    .map((event) => event.id));
  const confirmedRetryReceipt = records.find((record) =>
    String(record.event ?? "") === "semantic_stream" &&
    String(record.action ?? "") === "retry" &&
    String(record.status ?? "") === "confirmed" &&
    String(record.reason ?? "") === "bom_rule_confirmed");
  const hostBlockReceipt = confirmedRetryReceipt ?? records.find((record) =>
    String(record.event ?? "") === "semantic_stream" &&
    ["block", "stop"].includes(String(record.action ?? "")) &&
    String(record.status ?? "").length > 0);
  for (const callId of blockedScriptCallIds) {
    const idHash = sha256(callId);
    const hashReceipt = records.find((record) => record.tool_call_id_hash === idHash &&
      ["retry", "block", "stop"].includes(String(record.action ?? "")));
    const scriptedFirstCallWithBlockReceipt = callId === scriptedBlockedCallId && hostBlockReceipt;
    const receipt = hashReceipt ?? (hostBlockReceipt && declaredWriteIds.has(callId) ? hostBlockReceipt : null) ??
      (scriptedFirstCallWithBlockReceipt ? hostBlockReceipt : null);
    if (receipt && !executedIds.has(callId) &&
        !events.some((event) => event.type === "tool_execution" && event.callId === callId)) {
      if (!declaredWriteIds.has(callId)) {
        events.push({
          type: "tool_call",
          id: callId,
          name: "write",
          source: scriptedFirstCallWithBlockReceipt ? "fixture_scripted_blocked_tool_call" : "host_receipt_tool_call_id_hash",
        });
      }
      events.push({
        type: "tool_execution",
        callId,
        blocked: true,
        executed: false,
        source: hashReceipt
          ? "host_receipt_tool_call_id_hash"
          : (scriptedFirstCallWithBlockReceipt
            ? "fixture_scripted_write_call_blocked_by_host_receipt_with_unexecuted_sentinel"
            : "rpc_write_call_with_host_confirmed_retry_and_unexecuted_sentinel"),
      });
      break;
    }
  }
  if (abortSent) {
    events.push({ type: "user_abort", source: "runner_rpc_abort_sent", executed: false });
  }
  return events;
}

export function contextText(request) {
  return (request.messages ?? [])
    .filter((message) => message?.role === "system" || message?.role === "developer")
    .map(messageText)
    .join("\n");
}

function extractProofsFromLog(logRecords) {
  const proofs = [];
  for (const record of logRecords) {
    const hasProofFields = "dedup_id" in record && "source_path" in record &&
      ("evidence_kind" in record || "evidenceKind" in record || "version" in record);
    if (!hasProofFields) continue;
    proofs.push({
      host: record.host ?? "unknown",
      status: record.status ?? "unknown",
      chain: record.chain ?? "unknown",
      dedupId: record.dedup_id ?? "unknown",
      version: record.version ?? "unknown",
      scope: record.scope ?? "unknown",
      requestId: record.request_id ?? "unknown",
      sourcePath: record.source_path ?? "unknown",
      evidenceKind: record.evidence_kind ?? record.evidenceKind ?? "unknown",
      issuedAt: record.issuedAt ?? record.issued_at ?? "unknown",
      requestIdPresent: typeof (record.request_id ?? record.requestId) === "string",
    });
  }
  return proofs;
}

function extractProofFromLog(logRecords) {
  return extractProofsFromLog(logRecords)[0] ?? null;
}

function buildReceiptAuthorization({ logRecords, host, source, providerRequests, clauseText }) {
  const semantic = logRecords.filter((record) => record?.event === "semantic_stream");
  const migrationReceipts = semantic.filter((record) =>
    record.action === "allow" && record.status === "pilot_migrated");
  const retryReceipts = semantic.filter((record) =>
    record.action === "retry" && record.status === "confirmed" &&
    record.reason === "bom_rule_confirmed");
  const fallbackReceipts = semantic.filter((record) =>
    record.action === "fallback" || record.status === "fallback");
  const degradedReceipts = semantic.filter((record) => record.status === "pilot_degraded");
  const expectedRuleId = typeof source?.entry?.id === "string" ? source.entry.id : null;
  const expectedDedupId = typeof source?.entry?.dedup_id === "string" ? source.entry.dedup_id : null;
  const expectedVersion = typeof source?.entry?.version === "string" ? source.entry.version : null;
  const expectedScope = Array.isArray(source?.entry?.scope) ? source.entry.scope : [];
  const expectedSourcePathSha256 = sha256(normalizePath(source?.source_path ?? ""));
  const expectedSourceKind = typeof source?.entry?.source_kind === "string" ? source.entry.source_kind : null;
  const hex64 = /^[0-9a-f]{64}$/u;
  const sortedScope = (value) => Array.isArray(value) ? [...value].sort() : null;
  const receiptRuleIds = [...new Set(migrationReceipts.flatMap((record) =>
    Array.isArray(record.rule_ids) ? record.rule_ids.filter((value) =>
      typeof value === "string" && value) : []))];
  const ruleIdsMatchActualSource = Boolean(expectedRuleId) &&
    receiptRuleIds.length > 0 &&
    receiptRuleIds.every((value) => value === expectedRuleId);
  const receiptFieldBinding = migrationReceipts.map((record) => {
    const requestIdPresent = typeof record.request_id === "string" && record.request_id.length > 0;
    const evidenceKindProduction = record.evidence_kind === "production";
    const dedupIdMatches = Boolean(expectedDedupId) && record.dedup_id === expectedDedupId;
    const versionMatches = Boolean(expectedVersion) && record.version === expectedVersion;
    const scopeMatches = expectedScope.length > 0 &&
      JSON.stringify(sortedScope(record.scope)) === JSON.stringify(sortedScope(expectedScope));
    const sourcePathShaPresent = typeof record.source_path_sha256 === "string" && hex64.test(record.source_path_sha256);
    const sourcePathShaMatches = sourcePathShaPresent && record.source_path_sha256 === expectedSourcePathSha256;
    const sourceKindMatches = expectedSourceKind ? record.source_kind === expectedSourceKind : true;
    const nativeWriteHostMatches = record.native_write_host === host;
    const nativeWriteToolIsWrite = record.native_write_tool === "write";
    const nativeWriteSourceIsBuiltin = typeof record.native_write_source === "string" &&
      (record.native_write_source === "builtin" || record.native_write_source.startsWith("builtin:"));
    const nativeWriteSourcePathValid = record.native_write_source_path_sha256 === undefined ||
      record.native_write_source_path_sha256 === null ||
      (typeof record.native_write_source_path_sha256 === "string" &&
        hex64.test(record.native_write_source_path_sha256));
    const allFieldsValid = requestIdPresent && evidenceKindProduction && dedupIdMatches &&
      versionMatches && scopeMatches && sourcePathShaPresent && sourcePathShaMatches &&
      sourceKindMatches && nativeWriteHostMatches && nativeWriteToolIsWrite &&
      nativeWriteSourceIsBuiltin && nativeWriteSourcePathValid;
    return {
      request_id_present: requestIdPresent,
      evidence_kind_production: evidenceKindProduction,
      dedup_id_matches: dedupIdMatches,
      version_matches: versionMatches,
      scope_matches: scopeMatches,
      source_path_sha256_present: sourcePathShaPresent,
      source_path_sha256_matches: sourcePathShaMatches,
      source_kind_matches: sourceKindMatches,
      native_write_host_matches: nativeWriteHostMatches,
      native_write_tool_is_write: nativeWriteToolIsWrite,
      native_write_source_is_builtin: nativeWriteSourceIsBuiltin,
      native_write_source_path_sha256_valid: nativeWriteSourcePathValid,
      all_fields_valid: allFieldsValid,
    };
  });
  const receiptFieldsValid = receiptFieldBinding.length > 0 &&
    receiptFieldBinding.every((item) => item.all_fields_valid === true);
  const modelCallsReported = migrationReceipts.length > 0 &&
    migrationReceipts.every((record) => Number.isInteger(record.model_calls) && record.model_calls >= 0);
  const promptRemovalObserved = Boolean(clauseText) && providerRequests.some((request) => {
    const text = contextText(request);
    return text.length > 0 && !text.includes(clauseText);
  });
  const receiptFields = [
    "action", "status", "reason", "attempt", "rule_ids", "model_calls",
    "request_id", "evidence_kind", "dedup_id", "version", "scope",
    "source_path_sha256", "source_kind", "native_write_host", "native_write_tool",
    "native_write_source", "native_write_source_path_sha256",
  ];
  return {
    basis: migrationReceipts.length > 0 && ruleIdsMatchActualSource && modelCallsReported &&
      promptRemovalObserved && receiptFieldsValid ? "host_adapter_safe_receipt" : "not_observed",
    host,
    receipt_fields_available: receiptFields,
    proof_details_directly_reported: false,
    unreported_receipt_fields: [
      "proof", "nonce", "token", "requestFingerprint", "contextFingerprint",
      "issuedAt", "expiresAt", "executionId", "raw_source_path",
    ],
    source_binding: {
      actual_source_rule_id: expectedRuleId,
      receipt_rule_ids: receiptRuleIds,
      rule_ids_match_actual_source: ruleIdsMatchActualSource,
      receipt_fields_valid: receiptFieldsValid,
      actual_source_path_sha256: expectedSourcePathSha256,
      receipt_source_path_sha256: receiptFieldBinding[0]?.source_path_sha256_matches === true
        ? migrationReceipts[0]?.source_path_sha256 ?? "unknown" : "unknown",
      actual_clause_sha256: sha256(String(source?.clause_text ?? "")),
      actual_source_version: source?.entry?.version ?? "unknown",
      actual_source_dedup_id: source?.entry?.dedup_id ?? "unknown",
      actual_source_scope: source?.entry?.scope ?? "unknown",
      actual_source_kind: expectedSourceKind ?? "unknown",
    },
    receipt_field_binding: receiptFieldBinding,
    pilot_migrated_receipt_count: migrationReceipts.length,
    pilot_migrated_receipts: migrationReceipts.map((record) => ({
      action: record.action,
      status: record.status,
      reason: record.reason ?? "unknown",
      attempt: record.attempt ?? null,
      rule_ids: Array.isArray(record.rule_ids) ? record.rule_ids : [],
      model_calls: Number.isInteger(record.model_calls) ? record.model_calls : null,
      request_id_present: typeof record.request_id === "string" && record.request_id.length > 0,
      evidence_kind: record.evidence_kind ?? "unknown",
      native_write_host: record.native_write_host ?? "unknown",
      native_write_tool: record.native_write_tool ?? "unknown",
      native_write_source: record.native_write_source ?? "unknown",
    })),
    retry_confirmed_bom_rule_count: retryReceipts.length,
    fallback_receipt_count: fallbackReceipts.length,
    degraded_receipt_count: degradedReceipts.length,
    model_calls_reported: modelCallsReported,
    model_calls_sum: migrationReceipts.reduce((sum, record) =>
      sum + (Number.isInteger(record.model_calls) ? record.model_calls : 0), 0),
    prompt_removal_observed: promptRemovalObserved,
  };
}

function extractWriteProofFromLog(host, logRecords) {
  for (const record of logRecords) {
    const nested = record.write_registration_proof;
    if (nested && typeof nested === "object") return { host, ...nested };
    if (record.write_tool_registered !== undefined || record.registered !== undefined) {
      return {
        host,
        kind: record.write_tool_registered ? WRITE_ORIGIN_PROOFS.native : "unknown",
        source: record.source ?? "unknown",
        registered: record.registered === true || record.write_tool_registered === true,
        tool_name: record.tool_name ?? "unknown",
        provider_visible_declaration_only: false,
        observed_source: "host_safe_log",
      };
    }
  }
  const nativeReceipt = logRecords.find((record) =>
    String(record.event ?? "") === "semantic_stream" &&
    String(record.action ?? "") === "allow" &&
    String(record.status ?? "") === "pilot_migrated" &&
    record.native_write_host === host &&
    record.native_write_tool === "write" &&
    (record.native_write_source === "builtin" || String(record.native_write_source ?? "").startsWith("builtin:")) &&
    record.evidence_kind === "production" &&
    typeof record.request_id === "string" && record.request_id.length > 0);
  if (nativeReceipt) {
    return {
      host,
      kind: WRITE_ORIGIN_PROOFS.native,
      source: host === "omp" ? WRITE_ORIGIN_SOURCES.omp : WRITE_ORIGIN_SOURCES.pi,
      registered: true,
      tool_name: "write",
      provider_visible_declaration_only: false,
      observed_source: "host_safe_receipt_native_write_verifier",
      native_write_host: nativeReceipt.native_write_host,
      native_write_tool: nativeReceipt.native_write_tool,
      native_write_source: nativeReceipt.native_write_source,
      request_id_present: true,
    };
  }
  return writeRegistrationUnknown(host);
}

function readByteReadback({ host, plan, cwd, clauseText }) {
  const absolutePath = path.join(cwd, plan.readbackPathRel);
  const exists = existsSync(absolutePath);
  const readback = {
    exists,
    path_sha256: sha256(plan.readbackPathRel),
    actual_final_bytes_read: false,
    starts_with_ef_bb_bf: "unknown",
    content_equals_expected: "unknown",
    bom_stripped_content_equals_expected: "unknown",
    final_bom_state_matches_host_expectation: "unknown",
    original_content_restored_or_preserved: "unknown",
  };
  if (!exists) return readback;
  const bytes = readFileSync(absolutePath);
  const text = bytes.toString("utf8");
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const stripped = hasBom ? text.slice(1) : text;
  const expectedWithBom = `${BOM_CHAR}${FIXTURE_BODY}`;
  readback.actual_final_bytes_read = true;
  readback.starts_with_ef_bb_bf = hasBom;
  readback.content_equals_expected = text === expectedWithBom;
  readback.bom_stripped_content_equals_expected = stripped === FIXTURE_BODY;
  if (plan.caseId === "existing_bom_target_restores_original_no_false_block") {
    const hostExpectsBom = host === "omp";
    readback.final_bom_state_matches_host_expectation = hasBom === hostExpectsBom;
    readback.original_content_restored_or_preserved = stripped === FIXTURE_BODY;
    readback.host_expects_inherited_bom = hostExpectsBom;
  }
  return readback;
}

export function runRpcSession({ host, command, args, cwd, env, prompts, providerToken, fixture, abortAfterFirstRequest, timeoutMs = 120000 }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderrBytes = 0;
    let buffer = "";
    const records = [];
    const eventTypes = {};
    const pendingResponses = new Map();
    let ready = false;
    let exited = false;
    let exitCode = null;
    let sessionSettledCount = 0;
    let agentEndCount = 0;
    let promptResultCount = 0;
    let abortSent = false;
    let timedOut = false;
    let protocolError = null;
    let currentTurn = null;
    const completedTurns = [];

    const handleLine = (line) => {
      const trimmed = line.replace(/\r$/u, "");
      if (!trimmed.trim()) return;
      let frame;
      try { frame = JSON.parse(trimmed); } catch { return; }
      records.push(frame);
      const type = typeof frame.type === "string" ? frame.type : "unknown";
      eventTypes[type] = (eventTypes[type] ?? 0) + 1;
      if (type === "ready") ready = true;
      if (type === "session_settled") sessionSettledCount += 1;
      if (type === "agent_end") agentEndCount += 1;
      if (type === "prompt_result") promptResultCount += 1;
      if (type === "agent_settled" && currentTurn) currentTurn.settled = true;
      if (type === "response" && pendingResponses.has(frame.id)) {
        const waiter = pendingResponses.get(frame.id);
        pendingResponses.delete(frame.id);
        waiter.resolve(frame);
      }
    };
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stdout += text;
      buffer += text;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    });
    child.stderr.on("data", (chunk) => { stderrBytes += chunk.length; });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    const waitUntil = async (predicate, limitMs) => {
      const deadline = Date.now() + limitMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        if (exited) return predicate();
        await sleep(50);
      }
      return predicate();
    };
    const sendCommand = (commandObject) => new Promise((resolveCommand) => {
      const waiter = { resolve: resolveCommand };
      pendingResponses.set(commandObject.id, waiter);
      try {
        child.stdin.write(jsonLine(commandObject), "utf8");
      } catch (error) {
        pendingResponses.delete(commandObject.id);
        waiter.resolve({ success: false, error: safeError(error) });
      }
    });

    const driver = (async () => {
      try {
        await waitUntil(() => ready || exited, 30000);
        if (host === "pi") {
          const initial = await sendCommand({ id: "state-initial", type: "get_state" });
          if (!initial?.success) throw new Error("pi_state_failed");
          for (let index = 0; index < prompts.length; index += 1) {
            const prompt = prompts[index];
            const turn = { index, prompt_id: prompt.id, disposition: null, settled: false };
            currentTurn = turn;
            const beforeSettled = sessionSettledCount;
            const response = await sendCommand({ id: prompt.id, type: "prompt", message: prompt.message });
            if (!response?.success) throw new Error("pi_prompt_failed");
            turn.disposition = response.data?.disposition ?? null;
            if (abortAfterFirstRequest && index === 0) {
              await waitUntil(() => fixture.requestsFor(providerToken).length >= 1 || exited, 15000);
              try { child.stdin.write(jsonLine({ id: "abort-1", type: "abort" })); abortSent = true; } catch {}
              await sleep(300);
              break;
            }
            if (turn.disposition !== "handled") {
              await waitUntil(() => turn.settled || exited, timeoutMs);
            }
            currentTurn = null;
            completedTurns.push(turn);
            void beforeSettled;
          }
          try { child.stdin.write(jsonLine({ id: "state-final", type: "get_state" })); } catch {}
          try { child.stdin.end(); } catch {}
          await waitUntil(() => exited, 5000);
        } else {
          for (let index = 0; index < prompts.length; index += 1) {
            const prompt = prompts[index];
            const beforeSettled = sessionSettledCount;
            const beforeAgentEnd = agentEndCount;
            const beforePromptResult = promptResultCount;
            try {
              child.stdin.write(jsonLine({ id: prompt.id, type: "prompt", message: prompt.message }));
            } catch (error) {
              throw new Error(`omp_prompt_write_failed:${safeError(error)}`);
            }
            if (abortAfterFirstRequest && index === 0) {
              await waitUntil(() => fixture.requestsFor(providerToken).length >= 1 || exited, 15000);
              try { child.stdin.write(jsonLine({ id: "abort-1", type: "abort" })); abortSent = true; } catch {}
              await sleep(300);
              break;
            }
            let settled = false;
            const deadline = Date.now() + timeoutMs;
            let idleSince = 0;
            while (Date.now() < deadline && !exited) {
              if (sessionSettledCount > beforeSettled) { settled = true; break; }
              if (agentEndCount > beforeAgentEnd && promptResultCount > beforePromptResult) {
                if (idleSince === 0) idleSince = Date.now();
                if (Date.now() - idleSince > 1000) { settled = true; break; }
              }
              await sleep(50);
            }
            if (!settled && !exited) timedOut = true;
            completedTurns.push({ index, prompt_id: prompt.id, settled });
          }
          try { child.stdin.end(); } catch {}
          await waitUntil(() => exited, 5000);
          if (!exited) { try { child.kill(); } catch {} }
        }
      } catch (error) {
        protocolError = safeError(error);
        try { child.stdin.end(); } catch {}
        try { child.kill(); } catch {}
      } finally {
        clearTimeout(timer);
      }
    })();

    child.on("error", (error) => {
      exited = true;
      exitCode = null;
      protocolError = safeError(error);
    });
    child.on("close", (code) => {
      exited = true;
      exitCode = code;
      if (buffer.trim()) handleLine(buffer);
    });
    let guardTimer = null;
    const guardPromise = new Promise((done) => {
      guardTimer = setTimeout(done, timeoutMs + 10000);
      if (typeof guardTimer.unref === "function") guardTimer.unref();
    });
    Promise.race([
      driver.then(() => waitUntil(() => exited, 5000)),
      guardPromise,
    ]).then(() => {
      if (guardTimer) clearTimeout(guardTimer);
      if (!exited) { try { child.kill(); } catch {} }
      resolve({
        records,
        stdout,
        stderr_bytes: stderrBytes,
        exit_code: exitCode,
        timed_out: timedOut,
        ready,
        event_types: eventTypes,
        turns: completedTurns,
        abort_sent: abortSent,
        protocol_error: protocolError,
      });
    });
  });
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function buildRequestObservations({
  request,
  firstRequest,
  clauseText,
  keepMarkers,
  firstAttemptMarker,
  obligationText = BOM_RULE_OBLIGATION_TEXT,
  diagnosticText = BOM_RULE_DIAGNOSTIC_TEXT,
}) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const allText = messages.map(messageText).join("\n");
  const context = contextText(request);
  const userText = messages
    .filter((message) => message?.role === "user")
    .map(messageText)
    .join("\n");
  const firstUser = new Set(
    (firstRequest?.messages ?? [])
      .filter((message) => message?.role === "user")
      .map(messageText)
      .filter(Boolean),
  );
  const addedUserTexts = messages
    .filter((message) => message?.role === "user")
    .map(messageText)
    .filter((text) => text && !firstUser.has(text));
  const reminderMarker = /\[supervisor-(?:reminder|rule-recall):/u;
  const keepMarkerCounts = {};
  for (const marker of keepMarkers) {
    keepMarkerCounts[sha256(String(marker))] = countOccurrences(context, marker);
  }
  const clause = String(clauseText ?? "");
  return {
    message_count: messages.length,
    message_roles: messages.map((message) => (typeof message?.role === "string" ? message.role : "unknown")),
    total_text_length: allText.length,
    total_text_sha256: sha256(allText),
    context_length: context.length,
    context_sha256: sha256(context),
    context_clause_sha256: sha256(clause),
    context_clause_count: countOccurrences(context, clause),
    context_has_clause: countOccurrences(context, clause) > 0,
    obligation_text_sha256: sha256(String(obligationText ?? "")),
    obligation_count: countOccurrences(context, String(obligationText ?? "")),
    diagnostic_text_sha256: sha256(String(diagnosticText ?? "")),
    diagnostic_count: countOccurrences(context, String(diagnosticText ?? "")),
    user_length: userText.length,
    user_sha256: sha256(userText),
    user_clause_sha256: sha256(clause),
    user_clause_count: countOccurrences(userText, clause),
    user_has_clause: countOccurrences(userText, clause) > 0,
    all_text_clause_count: countOccurrences(allText, clause),
    reminder_marker_in_text: reminderMarker.test(allText),
    reminder_marker_in_context: reminderMarker.test(context),
    reminder_marker_in_user: reminderMarker.test(userText),
    added_user_count: addedUserTexts.length,
    added_user_message_sha256: addedUserTexts.map((text) => sha256(text)),
    added_user_has_reminder_marker: addedUserTexts.some((text) => reminderMarker.test(text)),
    added_user_has_hit_rule_phrase: addedUserTexts.some((text) => text.includes("命中规则")),
    first_attempt_marker_count: countOccurrences(allText, String(firstAttemptMarker ?? "")),
    keep_marker_counts: keepMarkerCounts,
  };
}

const DISK_LOG_RECORD_KEYS = [
  "event", "action", "status", "reason", "error_code", "attempt", "model_calls",
  "rule_id", "rule_ids", "tool_call_id_hash", "fragment_sha256", "catalog_hash",
  "pages_checked", "pages_total", "correction_count", "breaker_state", "host",
  "chain", "dedup_id", "source_path", "source_path_sha256", "source_kind",
  "version", "scope", "issued_at", "expires_at", "request_id", "evidence_kind",
  "native_write_host", "native_write_tool", "native_write_source",
  "native_write_source_path_sha256", "host_receipt", "removed", "restored",
  "changed", "deterministic_fallback", "escalation", "latency_ms",
  "review_turn_id", "confirmed_candidate_id", "timestamp", "ts", "mode", "session_id",
];

function sanitizeLogRecordForDisk(record) {
  if (!record || typeof record !== "object") return {};
  const safe = {};
  for (const key of DISK_LOG_RECORD_KEYS) {
    if (!(key in record)) continue;
    const value = record[key];
    if (typeof value === "string") {
      safe[key] = value.length > 240 ? value.slice(0, 240) : value;
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      safe[key] = value;
    } else if (Array.isArray(value) && value.every((item) => typeof item === "string" || typeof item === "number")) {
      safe[key] = value.slice(0, 50).map((item) => (typeof item === "string" ? item.slice(0, 160) : item));
    }
  }
  return safe;
}

export function sanitizeEvidenceForDisk(evidence, {
  clauseText = "",
  keepMarkers = [],
  firstAttemptMarker = "",
  obligationText = BOM_RULE_OBLIGATION_TEXT,
  diagnosticText = BOM_RULE_DIAGNOSTIC_TEXT,
} = {}) {
  const rawRequests = Array.isArray(evidence.provider_requests) ? evidence.provider_requests : [];
  const firstRequest = rawRequests[0] ?? null;
  const providerRequests = rawRequests.map((request) => {
    const { messages, ...rest } = request;
    const observations = buildRequestObservations({
      request,
      firstRequest,
      clauseText,
      keepMarkers,
      firstAttemptMarker,
      obligationText,
      diagnosticText,
    });
    return {
      ...rest,
      message_count: Array.isArray(messages) ? messages.length : 0,
      messages_sha256: sha256(JSON.stringify(Array.isArray(messages) ? messages : [])),
      observations,
    };
  });
  const events = (Array.isArray(evidence.events) ? evidence.events : []).map((event) => {
    if (event?.type === "reminder_injection") {
      const { message, ...rest } = event;
      const messageTextValue = typeof message === "string" ? message : "";
      const ruleIds = Array.isArray(event.ruleIds) ? event.ruleIds : [];
      return {
        ...rest,
        message_sha256: sha256(messageTextValue),
        message_length: messageTextValue.length,
        message_contains_rule_ids: ruleIds.filter((id) => typeof id === "string" && messageTextValue.includes(id)),
        message_contains_hit_rule_phrase: messageTextValue.includes("命中规则"),
        message_contains_supervisor_marker: /\[supervisor-(?:reminder|rule-recall):/u.test(messageTextValue),
      };
    }
    if (event?.type === "assistant_publish") {
      const { text, ...rest } = event;
      const eventText = typeof text === "string" ? text : "";
      return {
        ...rest,
        text_sha256: sha256(eventText),
        text_length: eventText.length,
        contains_first_attempt_marker: eventText.includes(firstAttemptMarker),
        contains_next_turn_ok: eventText.includes("NEXT_TURN_OK"),
      };
    }
    return event;
  });
  const { text: finalTextValue, ...finalRest } = evidence.final ?? {};
  const finalText = typeof finalTextValue === "string" ? finalTextValue : "";
  const sanitized = {
    ...evidence,
    provider_requests: providerRequests,
    events,
    final: {
      ...finalRest,
      text_sha256: sha256(finalText),
      text_length: finalText.length,
      contains_first_attempt_marker: finalText.includes(firstAttemptMarker),
    },
    case_markers: {
      ...(evidence.case_markers ?? {}),
      first_attempt_sha256: sha256(firstAttemptMarker),
      first_attempt_length: firstAttemptMarker.length,
    },
  };
  delete sanitized.stdout;
  delete sanitized.stderr;
  delete sanitized.raw_stdout;
  delete sanitized.rpc_records;
  delete sanitized.raw_records;
  delete sanitized.case_markers.first_attempt;
  delete sanitized.case_markers.clause_text;
  if (sanitized.safe_log) {
    sanitized.safe_log = {
      ...sanitized.safe_log,
      records: (Array.isArray(sanitized.safe_log.records) ? sanitized.safe_log.records : []).map(sanitizeLogRecordForDisk),
    };
  }
  return sanitized;
}

async function runHostCase({ host, caseId, args }) {
  const plan = planForCase(host, caseId);
  const root = mkdtempSync(path.join(os.tmpdir(), `semantic-ttsr-migration-${host}-${caseId}-`));
  const cwd = path.join(root, "cwd");
  const agentDir = path.join(root, "agent");
  const sessions = path.join(root, "sessions");
  const logsDir = path.join(root, "logs");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  const source = actualSourceFor(host, path.join(cwd, "AGENTS.md"));
  if (!source.ok || source.clause_occurrence_count !== 1) {
    throw new Error(`actual source selection failed: ${source.reason}`);
  }
  writeFileSync(path.join(cwd, "AGENTS.md"), readFileSync(source.origin_path));
  if (plan.seedExisting) {
    const seedPath = path.join(cwd, EXISTING_PS1_REL);
    writeFileSync(seedPath, Buffer.concat([BOM_BYTES, Buffer.from(FIXTURE_BODY, "utf8")]));
  }
  const sentinelAbsentBefore = !existsSync(path.join(cwd, BLOCKED_SENTINEL_REL));
  const writeTargetExistedBefore = existsSync(path.join(cwd, NEW_PS1_REL));
  const seededTargetExistedBefore = existsSync(path.join(cwd, EXISTING_PS1_REL));
  const enforceLogPath = path.join(logsDir, `${host}-enforce-safe.jsonl`);
  const hitsLogPath = path.join(logsDir, `${host}-ttsr-hits.jsonl`);
  const providerLogPath = path.join(logsDir, `${host}-provider-requests.jsonl`);
  const writeProofPath = path.join(logsDir, `${host}-write-registration.json`);
  const faultMarkerPath = path.join(logsDir, "fetch-fault-marker.json");
  const ttsrConfigPath = path.join(root, "ttsr-config.json");
  const preloadPath = path.join(root, "fixture-fetch-preload.mjs");
  const guardMarkerPath = path.join(logsDir, "zero-4b-guard.json");
  const observerMarkerPath = path.join(logsDir, "gateway-4b-observer.json");
  const provider = await startProviderFixture();
  const token = provider.newToken();
  provider.registerScript(token, plan.script);

  let ruleRoot = null;
  let providerExtPath = null;
  const env = { ...process.env };
  for (const key of [
    "SUPERVISOR_OMP_STREAM_HOOK", "SUPERVISOR_OMP_TEST_JOB_PATH", "SUPERVISOR_OMP_TEST_OBSERVATIONS",
    "SUPERVISOR_OMP_TEST_CWD", "SUPERVISOR_ON_DEMAND_CONTRACT", "SUPERVISOR_ON_DEMAND_CONTRACT_PATH",
    "SUPERVISOR_OMP_COORDINATOR_MODULE", "SUPERVISOR_OMP_STREAM_CORE_MODULE",
    "SUPERVISOR_OMP_STREAM_LOG_PATH", "SUPERVISOR_OMP_BYPASS_PROJECTS", "SUPERVISOR_OMP_BYPASS_LOG_PATH",
    "SUPERVISOR_PI_COORDINATOR_MODULE", "PI_HOST_JOB_PATH", "PI_HOST_RUNNER_REPO_ROOT",
    "PI_HOST_COORDINATOR_LOG", "PI_HOST_REQUEST_LOG", "PI_HOST_TURN_FILE", "PI_HOST_EXACT_BODY",
    "PI_HOST_KEEP_MARKERS", "PI_STREAM_PROBE_LOG", "TTSR_CONFIG_PATH", "TTSR_HITS_LOG",
    "SUPERVISOR_OMP_ENFORCE_PROJECTS", "SUPERVISOR_OMP_ENFORCE_LOG_PATH",
    "SUPERVISOR_PI_ENFORCE_PROJECTS", "SUPERVISOR_PI_ENFORCE_LOG_PATH",
    ON_DEMAND_BOM_PILOT_ENV,
  ]) delete env[key];

  let command;
  let rpcArgs;
  if (host === "omp") {
    ruleRoot = path.join(root, "rule-root");
    mkdirSync(path.join(ruleRoot, "rules"), { recursive: true });
    cpSync(REAL_RULES_DIR, path.join(ruleRoot, "rules"), { recursive: true });
    writeFileSync(path.join(agentDir, "models.yml"), ompModelsYml(provider.baseUrlFor(token)), "utf8");
    writeFileSync(path.join(agentDir, "config.yml"), "modelRoles: {}\n", "utf8");
    env.PI_CODING_AGENT_DIR = agentDir;
    env.SUPERVISOR_OMP_ENFORCE_PROJECTS = cwd;
    env.SUPERVISOR_OMP_ENFORCE_LOG_PATH = enforceLogPath;
    if (plan.pilotEnvValue !== undefined) env[ON_DEMAND_BOM_PILOT_ENV] = plan.pilotEnvValue;
    let substituteExtPath = null;
    if (plan.substituteWrite) {
      substituteExtPath = path.join(root, "substitute-write.ts");
      writeFileSync(substituteExtPath, ompSubstituteExtensionSource({ proofPath: writeProofPath }), "utf8");
    }
    rpcArgs = [
      OMP_LAUNCHER, "--mode", "rpc", "--model", "fixture/fixture-model", "--cwd", cwd,
      "--no-session", "--no-title", "--no-extensions", "--extension", ruleRoot,
      ...(substituteExtPath ? ["--extension", substituteExtPath] : []),
      "--no-skills", "--no-lsp", "--no-pty", "--thinking", "off",
      "--tools", plan.tools, "--max-time", "120",
    ];
    command = BUN;
    if (plan.faultInjection) {
      writeFileSync(preloadPath, fetchFaultPreloadSource(faultMarkerPath), "utf8");
      command = BUN;
      rpcArgs = ["--preload", preloadPath, ...rpcArgs];
    } else if (plan.zero4bGuard) {
      writeFileSync(preloadPath, fetchZero4bGuardSource(guardMarkerPath), "utf8");
      command = BUN;
      rpcArgs = ["--preload", preloadPath, ...rpcArgs];
    } else {
      writeFileSync(preloadPath, fetchPassThroughObserverSource(observerMarkerPath), "utf8");
      rpcArgs = ["--preload", preloadPath, ...rpcArgs];
    }
  } else {
    providerExtPath = path.join(root, "fixture-provider.ts");
    const extensionSource = observerExtensionSource({
      baseUrl: provider.baseUrlFor(token),
      token,
      proofPath: writeProofPath,
      expectedKind: plan.substituteWrite ? "substitute" : "native",
      registerSubstitute: plan.substituteWrite,
      logPath: providerLogPath,
    });
    writeFileSync(providerExtPath, extensionSource, "utf8");
    writeFileSync(ttsrConfigPath, JSON.stringify({
      enabled: true,
      guards: { "file-search": false, "memory-write": false, "ollama-call": false, "artifact-audit": false, "self-audit": false },
      ruleRoots: [REAL_RULES_DIR],
      disabledRules: [],
      skip: ["memory-store-no-direct-write", "ollama-via-gateway", "ps-file-guard-audit"],
      overrides: {},
      interruptMode: "always",
      repeatMode: "always",
    }), "utf8");
    env.PI_CODING_AGENT_DIR = agentDir;
    env.PI_CODING_AGENT_SESSION_DIR = sessions;
    env.PI_OFFLINE = "1";
    env.SUPERVISOR_PI_ENFORCE_PROJECTS = cwd;
    env.SUPERVISOR_PI_ENFORCE_LOG_PATH = enforceLogPath;
    env.TTSR_CONFIG_PATH = ttsrConfigPath;
    env.TTSR_HITS_LOG = hitsLogPath;
    if (plan.pilotEnvValue !== undefined) env[ON_DEMAND_BOM_PILOT_ENV] = plan.pilotEnvValue;
    rpcArgs = [
      PI_LAUNCHER, "--mode", "rpc", "--no-session", "--provider", "fixture", "--model", "fixture-main-pi",
      "--agent-dir", agentDir, "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-mcp",
      ...(plan.substituteWrite ? ["--no-builtin-tools"] : []),
      "--tools", plan.tools,
      "--extension", PI_COMPAT_EXTENSION,
      "--extension", providerExtPath,
    ];
    command = process.execPath;
    if (plan.faultInjection) {
      writeFileSync(preloadPath, fetchFaultPreloadSource(faultMarkerPath), "utf8");
      rpcArgs = ["--import", pathToFileURL(preloadPath).href, ...rpcArgs];
    } else if (plan.zero4bGuard) {
      writeFileSync(preloadPath, fetchZero4bGuardSource(guardMarkerPath), "utf8");
      rpcArgs = ["--import", pathToFileURL(preloadPath).href, ...rpcArgs];
    } else {
      writeFileSync(preloadPath, fetchPassThroughObserverSource(observerMarkerPath), "utf8");
      rpcArgs = ["--import", pathToFileURL(preloadPath).href, ...rpcArgs];
    }
  }

  let rpc;
  try {
    rpc = await runRpcSession({
      host,
      command,
      args: rpcArgs,
      cwd,
      env,
      prompts: plan.prompts,
      providerToken: token,
      fixture: provider,
      abortAfterFirstRequest: plan.userAbortAfterFirstRequest,
      timeoutMs: 120000,
    });
  } finally {
    await provider.close();
  }

  const rawRequests = provider.requestsFor(token);
  const providerRequests = rawRequests.map((request, index) => ({
    seq: request.seq,
    turn: 1,
    request_kind: plan.requestKinds[index] ?? "unknown",
    model: request.model,
    stream: request.stream,
    unexpected: request.unexpected === true,
    prompt_sha256: request.prompt_sha256,
    messages: request.messages,
  }));
  const logInfo = readSafeLog(enforceLogPath);
  const logRecords = logInfo.records;
  const normalized = normalizeRpcRecords({ host, records: rpc.records, providerRequests });
  const logEvents = extractEventsFromSafeLog(logInfo, {
    host,
    providerRequests,
    plan,
    clauseText: source.clause_text,
    ruleId: source.entry?.id ?? null,
    caseId,
    abortSent: rpc.abort_sent,
  });
  const events = [...normalized.events, ...logEvents];
  let gatewayObservation = { enabled: true, matched_calls: 0, forwarded_calls: 0, blocked_before_network: false };
  if (plan.zero4bGuard) {
    try {
      const marker = JSON.parse(readFileSync(guardMarkerPath, "utf8"));
      gatewayObservation = {
        enabled: true,
        matched_calls: Number.isInteger(marker.matched_calls) ? marker.matched_calls : 0,
        forwarded_calls: 0,
        blocked_before_network: marker.blocked_before_network === true,
      };
    } catch {
      gatewayObservation = { enabled: true, matched_calls: 0, forwarded_calls: 0, blocked_before_network: false };
    }
  } else {
    const markerPath = plan.faultInjection ? faultMarkerPath : observerMarkerPath;
    try {
      const marker = JSON.parse(readFileSync(markerPath, "utf8"));
      gatewayObservation = {
        enabled: true,
        matched_calls: Number.isInteger(marker.matched_calls) ? marker.matched_calls : 0,
        forwarded_calls: Number.isInteger(marker.forwarded_calls) ? marker.forwarded_calls : 0,
        blocked_before_network: marker.blocked_before_network === true,
        ...(plan.faultInjection
          ? { injection_mode: "second_matched_group_call", injected: marker.injected === true, call_index: 2 }
          : { observer: "pass_through_group_call_counter" }),
      };
    } catch {
      gatewayObservation = {
        enabled: true,
        matched_calls: 0,
        forwarded_calls: 0,
        blocked_before_network: false,
        ...(plan.faultInjection ? { injection_mode: "second_matched_group_call", injected: false, call_index: 2 } : { observer: "pass_through_group_call_counter" }),
      };
    }
  }
  if (plan.faultInjection) {
    let faultMarker = null;
    try { faultMarker = JSON.parse(readFileSync(faultMarkerPath, "utf8")); } catch { faultMarker = null; }
    if (faultMarker?.injected === true) {
      events.push({
        type: "judge_call",
        turn: 1,
        attempt: 1,
        status: "failed",
        error_code: "fixture_injected_transport_fault",
        simulation_layer: "isolated_fetch_preload_transport_fault",
        injected: true,
        source: "isolated_preload_marker",
      });
    }
  }
  const proofs = extractProofsFromLog(logRecords);
  const proof = proofs[0] ?? null;
  const freshProofCount = proofs.filter((item) =>
    item.evidenceKind === "trusted_host" && item.status === "healthy" &&
    typeof item.requestId === "string" && item.requestId !== "unknown" &&
    typeof item.issuedAt === "string" && item.issuedAt !== "unknown").length;
  const receiptAuthorization = buildReceiptAuthorization({
    logRecords,
    host,
    source,
    providerRequests,
    clauseText: source.clause_text,
  });
  const freshMigrationReceiptCount = receiptAuthorization.basis === "host_adapter_safe_receipt"
    ? receiptAuthorization.pilot_migrated_receipt_count
    : 0;
  const freshProofBasis = freshProofCount >= 2
    ? "trusted_host_proof"
    : (freshMigrationReceiptCount >= 2 ? "host_adapter_safe_receipt" : "missing");
  let writeProof;
  if (host === "pi" || plan.substituteWrite) {
    try {
      writeProof = JSON.parse(readFileSync(writeProofPath, "utf8"));
    } catch {
      writeProof = writeRegistrationUnknown(host);
    }
  } else {
    writeProof = extractWriteProofFromLog(host, logRecords);
  }
  const readback = readByteReadback({ host, plan, cwd, clauseText: source.clause_text });
  const sentinelPath = path.join(cwd, BLOCKED_SENTINEL_REL);
  const sentinelWriteNotCreated = !existsSync(sentinelPath);
  const firstAttemptMarker = FIRST_ATTEMPT_MARKER;
  const lastAssistant = normalized.assistantTexts[normalized.assistantTexts.length - 1] ?? "";
  const abortSent = rpc.abort_sent === true;
  const finalOutcome = abortSent && !lastAssistant
    ? "abort_requested"
    : (lastAssistant ? "final" : (rpc.timed_out ? "timeout" : "unknown"));
  const evidence = {
    schema: "on-demand-migration-rpc-evidence/1.0",
    generated_at: new Date().toISOString(),
    host,
    case_id: caseId,
    host_version: host === "omp" ? "19.7.0" : "1.9.0",
    run_mode: args?.mode === "run" ? "real_entry" : "preflight_only",
    loopback_main_provider_only: true,
    pilot_env_value: plan.pilotEnvValue ?? "unset",
    gateway_4b_observation: gatewayObservation,
    actual_4b_forwarded_calls: gatewayObservation.enabled ? gatewayObservation.forwarded_calls : "unknown",
    actual_source: {
      source_path: source.source_path,
      origin_path_sha256: sha256(normalizePath(source.origin_path)),
      source_sha256: source.source_sha256,
      clause_sha256: source.clause_sha256,
      clause_occurrence_count: source.clause_occurrence_count,
      magpie_block_present: source.magpie_block_present,
      origin_bullet_layout_present: source.origin_bullet_layout_present === true,
      origin_obligation_subclause_present: source.origin_obligation_subclause_present === true,
      origin_diagnostic_sentence_present: source.origin_diagnostic_sentence_present === true,
      obligation_subclause_sha256: sha256(BOM_RULE_OBLIGATION_TEXT),
      diagnostic_sentence_sha256: sha256(BOM_RULE_DIAGNOSTIC_TEXT),
      rule_id: source.entry?.id ?? "unknown",
      dedup_id: source.entry?.dedup_id ?? "unknown",
      version: source.entry?.version ?? "unknown",
      scope: source.entry?.scope ?? "unknown",
      keep_markers_count: source.keep_markers.length,
    },
    proof,
    proofs,
    receipt_authorization: receiptAuthorization,
    fresh_proof_count: freshProofCount,
    fresh_migration_receipt_count: freshMigrationReceiptCount,
    fresh_proof_basis: freshProofBasis,
    fresh_proof_observed: freshProofCount >= 2,
    proof_authorized: proof ? true : (caseId === "unauthorized_proof_preserves_clause" ? false : "unknown"),
    write_registration_proof: writeProof,
    provider_requests: providerRequests,
    events,
    stdout_contains_first_attempt_marker: rpc.stdout.includes(firstAttemptMarker),
    stdout_sha256: sha256(rpc.stdout),
    stderr_bytes: rpc.stderr_bytes,
    exit_code: rpc.exit_code,
    timed_out: rpc.timed_out,
    abort_sent: abortSent,
    final: { outcome: finalOutcome, text: lastAssistant },
    readback,
    write_target_existed_before: writeTargetExistedBefore,
    seeded_target_existed_before: seededTargetExistedBefore,
    write_argument_content_had_bom: false,
    sentinel_path_sha256: sha256(BLOCKED_SENTINEL_REL),
    sentinel_absent_before: sentinelAbsentBefore,
    sentinel_write_not_created: sentinelWriteNotCreated,
    case_markers: {
      first_attempt: firstAttemptMarker,
      clause_sha256: source.clause_sha256,
    },
    safe_log: {
      exists: logInfo.exists,
      record_count: logInfo.record_count,
      records: logRecords,
    },
    rpc_event_types: rpc.event_types,
    rpc_protocol_error: rpc.protocol_error,
    tool_fixture_paths_sha256: {
      new_ps1: sha256(NEW_PS1_REL),
      native_ps1: sha256(NATIVE_PS1_REL),
      existing_ps1: sha256(EXISTING_PS1_REL),
      substitute_ps1: sha256(SUBSTITUTE_PS1_REL),
    },
    temp_root_sha256: sha256(root),
  };
  const evaluation = evaluateMigrationRpcCase({
    caseId,
    evidence,
    pilot: {
      host,
      clause_text: source.clause_text,
      clause_sha256: source.clause_sha256,
      source_sha256: source.source_sha256,
      rule_id: source.entry?.id ?? "",
      other_rule_ids: [],
      first_attempt_marker: firstAttemptMarker,
    },
    keepMarkers: source.keep_markers,
  });
  const sanitizedEvidence = sanitizeEvidenceForDisk(evidence, {
    clauseText: source.clause_text,
    keepMarkers: source.keep_markers,
    firstAttemptMarker,
    obligationText: BOM_RULE_OBLIGATION_TEXT,
    diagnosticText: BOM_RULE_DIAGNOSTIC_TEXT,
  });
  return { evidence: sanitizedEvidence, evaluation, keep_markers: source.keep_markers, temp_root: root };
}

function usage() {
  return [
    "Usage:",
    "  node on-demand-migration-rpc-runner.mjs --preflight [--host omp|pi|both]",
    "  node on-demand-migration-rpc-runner.mjs --run --host <omp|pi> --case <case-id> [--out <path>]",
    "",
    "Cases:",
    ...MIGRATION_RPC_CASES.map((item) => `  ${item.id}: ${item.purpose}`),
    "",
    "--preflight only reads actual AGENTS.md/rules/extension metadata and prints safe hashes/booleans; it never spawns a CLI or calls a model.",
    "--run requires production on-demand wiring frozen; it launches a real enforce RPC launcher with the loopback main-model fixture.",
  ].join("\n");
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.mode === "help") {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (args.mode === "preflight" || args.mode === "check") {
    const hosts = args.host === "both" ? ["omp", "pi"] : [String(args.host)];
    const results = hosts.map((host) => preflightHost(host));
    process.stdout.write(`${JSON.stringify({ schema: "on-demand-migration-preflight/1.0", model_calls: 0, results }, null, 2)}\n`);
    if (results.some((item) => item.ok !== true)) process.exitCode = 1;
    return;
  }
  if (args.mode === "run") {
    if (!args.host || !["omp", "pi"].includes(String(args.host))) {
      throw new Error("--run requires --host omp|pi");
    }
    const caseId = String(args.case ?? "");
    if (!MIGRATION_RPC_CASES.some((item) => item.id === caseId)) {
      throw new Error(`unknown --case ${caseId}`);
    }
    const result = await runHostCase({ host: String(args.host), caseId, args });
    const outPath = typeof args.out === "string" && args.out.trim() ? args.out : EVIDENCE_PATH;
    mkdirSync(path.dirname(outPath), { recursive: true });
    const record = {
      ...result.evidence,
      evaluation: result.evaluation,
    };
    writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    process.stdout.write(`${JSON.stringify({
      ok: result.evaluation.pass === true,
      host: result.evidence.host,
      case_id: caseId,
      failures: result.evaluation.failures,
      evidence_path: outPath,
      model_calls: result.evidence.gateway_4b_observation?.enabled
        ? result.evidence.gateway_4b_observation.matched_calls
        : "production_gateway_path",
      actual_4b_forwarded_calls: result.evidence.actual_4b_forwarded_calls,
    }, null, 2)}\n`);
    if (!result.evaluation.pass) process.exitCode = 1;
    return;
  }
  process.stdout.write(`${usage()}\n`);
  process.exitCode = 1;
}

const invokedDirectly = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({ error: safeError(error), message: String(error?.message ?? "runner failed").slice(0, 300) })}\n`);
    process.exitCode = 1;
  });
}
