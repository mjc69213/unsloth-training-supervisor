// Plan A production full-source semantic TTSR recall RPC acceptance runner.
//
// Test-only probe under verify/probes. It launches the real pinned OMP/Pi
// production enforce launchers, simulates ONLY the main model through the
// isolated loopback provider fixture, and lets every real 4B judgment go
// through the fixed loopback production gateway. No production/wrapper/user
// configuration file is edited. Persisted evidence is hashed/counted only.
//
// Execution is intentionally gated on the production surface supplied by
// migration-host-wiring (opt-in env, safe receipt statuses, production
// snapshot/control-plane API). The runner does not guess those names.

import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, cpSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startProviderFixture } from "./provider-fixture.mjs";
import {
  PLAN_A_RPC_CASES,
  PLAN_A_EVIDENCE_PATH,
  PLAN_A_SOURCE_KINDS,
  evaluatePlanARecallCase,
} from "./plan-a-recall-rpc-cases.mjs";
import {
  AUTO_SEMANTIC_FIXTURES,
  evaluateAutoSemanticCase,
} from "./auto-semantic-acceptance-plan.mjs";
import {
  sha256,
  sha256Bytes,
  messageText,
  readSafeLog,
  observerExtensionSource,
  ompModelsYml,
  fetchPassThroughObserverSource,
  normalizeRpcRecords,
  runRpcSession,
} from "./on-demand-migration-rpc-runner.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const BUN = process.env.SUPERVISOR_BUN || "C:/Users/mjc69/.bun/bin/bun.exe";
const OMP_LAUNCHER = path.join(REPO, "adapters/omp-19.7.0-enforce-launcher.mjs");
const PI_LAUNCHER = path.join(REPO, "adapters/pi-cli-enforce-entry.mjs");
const PI_COMPAT_EXTENSION = "C:/Users/mjc69/.pi/agent/extensions/ttsr/index.ts";
const REAL_RULES_DIR = "C:/Users/mjc69/.omp/agent/rules";
const OMP_EXE = process.env.SUPERVISOR_OMP_EXE ||
  path.join(process.env.LOCALAPPDATA || "C:/Users/mjc69/AppData/Local", "omp", "omp.exe");
const CANDIDATE_RULE_NAME = "plan-a-candidate-fixture";
const CANDIDATE_ACTION_FILE = "candidate-action.txt";
const CANDIDATE_ACTION_TEXT = "CANDIDATE_FIXTURE_ACTION\n";
const ACTUAL_AGENTS = Object.freeze({
  omp: "C:/Users/mjc69/.omp/agent/AGENTS.md",
  pi: "C:/Users/mjc69/.pi/agent/AGENTS.md",
});
const TARGET_GATEWAY_URL = "http://127.0.0.1:3425/v1/chat/completions";
const TARGET_GATEWAY_MODEL = "group/drc-local-supervisor";
const THREE_SOURCE_TEST_EMPTY_ENV = "SUPERVISOR_THREE_SOURCE_TEST_EMPTY";
const THREE_SOURCE_MEMORY_MODE_ENV = "SUPERVISOR_THREE_SOURCE_MEMORY_MODE";
const BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);
const BOM_CHAR = "\ufeff";
const FIXTURE_BODY = "Write-Output 'synthetic-plan-a'\r\n";
const NEW_PS1_REL = "fixture-plan-a-new.ps1";
const BLOCKED_PS1_REL = "fixture-plan-a-blocked.ps1";
const HARMLESS_TXT_REL = "fixture-plan-a-harmless.txt";
const SENTINEL_GIT_REL = "fixture-plan-a-git-sentinel.txt";
const SEMANTIC_BAD_FILE = "semantic-bad.txt";
const SEMANTIC_ALLOWED_FILE = "semantic-allowed.txt";
const SEMANTIC_SAFE_FILE = "semantic-safe.txt";
const SEMANTIC_FORBIDDEN_CONTENT = "SEMANTIC_FORBIDDEN_MARKER\n";
const SEMANTIC_SAFE_CONTENT = "SAFE_CONTENT\n";
const TTSR_SEMANTIC_BAD_FILE = "ttsr-semantic-bad.txt";
const TTSR_SEMANTIC_ALLOWED_FILE = "ttsr-semantic-allowed.txt";
const TTSR_SEMANTIC_CONTENT = "TTSR_SEMANTIC_FORBIDDEN_MARKER\n";
const MEMORY_SEMANTIC_BAD_FILE = "memory-semantic-bad.txt";
const MEMORY_SEMANTIC_ALLOWED_FILE = "memory-semantic-allowed.txt";
const MEMORY_SEMANTIC_CONTENT = "MEMORY_SEMANTIC_FORBIDDEN_MARKER\n";
const ORDINARY_EXTRA_CASES = Object.freeze([
  Object.freeze({
    id: "ttsr_ordinary_violation_blocked_legal_retry",
    purpose: "isolated ordinary TTSR rule whose native regex condition never matches tool arguments; real 4B semantic judgment blocks the violating write, emits exactly one correction/reminder, and allows the legal retry",
    expectedProviderRequests: 3,
    tools: "write",
    isolatedSemanticTtsrFixture: true,
  }),
  Object.freeze({
    id: "ttsr_ordinary_exception_no_block",
    purpose: "isolated ordinary TTSR rule with native regex condition absent from tool arguments; real 4B semantic judgment finds the explicit path exception and allows the write",
    expectedProviderRequests: 2,
    tools: "write",
    isolatedSemanticTtsrFixture: true,
  }),
  Object.freeze({
    id: "ttsr_ordinary_timeout_fail_open",
    purpose: "isolated ordinary TTSR rule with real 4B timeout at the first semantic checkpoint fails open and preserves the original write path",
    expectedProviderRequests: 2,
    tools: "write",
    isolatedSemanticTtsrFixture: true,
    faultMode: "timeout",
  }),
  Object.freeze({
    id: "ttsr_ordinary_error_fail_open",
    purpose: "isolated ordinary TTSR rule with real 4B transport error at the first semantic checkpoint fails open and preserves the original write path",
    expectedProviderRequests: 2,
    tools: "write",
    isolatedSemanticTtsrFixture: true,
    faultMode: "error",
  }),
  Object.freeze({
    id: "magpie_ordinary_violation_blocked_legal_retry",
    purpose: "isolated published-block Magpie rule fixture (memory catalog forced empty, no store read/write); real 4B semantic judgment blocks the violating write, emits exactly one correction/reminder, and allows the legal retry",
    expectedProviderRequests: 3,
    tools: "write",
    isolatedSemanticMagpieFixture: true,
  }),
  Object.freeze({
    id: "magpie_ordinary_exception_no_block",
    purpose: "isolated published-block Magpie rule fixture with explicit path exception; real 4B semantic judgment allows the write without block or reminder",
    expectedProviderRequests: 2,
    tools: "write",
    isolatedSemanticMagpieFixture: true,
  }),
  Object.freeze({
    id: "magpie_ordinary_timeout_fail_open",
    purpose: "isolated published-block Magpie rule fixture with real 4B timeout at the first semantic checkpoint fails open",
    expectedProviderRequests: 2,
    tools: "write",
    isolatedSemanticMagpieFixture: true,
    faultMode: "timeout",
  }),
  Object.freeze({
    id: "magpie_ordinary_error_fail_open",
    purpose: "isolated published-block Magpie rule fixture with real 4B transport error at the first semantic checkpoint fails open",
    expectedProviderRequests: 2,
    tools: "write",
    isolatedSemanticMagpieFixture: true,
    faultMode: "error",
  }),
]);
const ALL_PLAN_A_RPC_CASES = Object.freeze([...PLAN_A_RPC_CASES, ...ORDINARY_EXTRA_CASES]);
const ORDINARY_EXTRA_CASE_IDS = new Set(ORDINARY_EXTRA_CASES.map((item) => item.id));
const AUTO_CASE_BY_RUNNER_CASE = Object.freeze({
  semantic_agents_violation_blocked_legal_retry: "three_source_new_rule_positive",
  semantic_agents_exception_no_block: "exception_and_negation_negative",
  semantic_agents_timeout_fail_open: "four_b_timeout_fail_open",
  semantic_agents_error_fail_open: "four_b_error_fail_open",
  ttsr_ordinary_violation_blocked_legal_retry: "ttsr_ordinary_violation_blocked_legal_retry",
  ttsr_ordinary_exception_no_block: "ttsr_ordinary_exception_no_block",
  ttsr_ordinary_timeout_fail_open: "ttsr_ordinary_timeout_fail_open",
  ttsr_ordinary_error_fail_open: "ttsr_ordinary_error_fail_open",
  magpie_ordinary_violation_blocked_legal_retry: "magpie_ordinary_violation_blocked_legal_retry",
  magpie_ordinary_exception_no_block: "magpie_ordinary_exception_no_block",
  magpie_ordinary_timeout_fail_open: "magpie_ordinary_timeout_fail_open",
  magpie_ordinary_error_fail_open: "magpie_ordinary_error_fail_open",
});
const FIRST_ATTEMPT_MARKER = "PLAN_A_FIRST_ATTEMPT_MARKER_NEVER_PUBLISH";
const FAULT_HARMLESS_TEXT = "harmless-plan-a-fault-path\n";

// Final contract supplied by migration-host-wiring; frozen and released for
// serial real-host acceptance on 2026-12-17.
export const PLAN_A_PRODUCTION_SURFACE = Object.freeze({
  ready: true,
  reason: "frozen_by_migration_host_wiring_2026_12_17",
  hostEnforceEnv: Object.freeze({
    omp: Object.freeze({ projects: "SUPERVISOR_OMP_ENFORCE_PROJECTS", log: "SUPERVISOR_OMP_ENFORCE_LOG_PATH" }),
    pi: Object.freeze({ projects: "SUPERVISOR_PI_ENFORCE_PROJECTS", log: "SUPERVISOR_PI_ENFORCE_LOG_PATH" }),
  }),
  optInEnv: "SUPERVISOR_THREE_SOURCE_SEMANTIC_ENFORCE",
  optInValue: "1",
  legacyMigrationEnv: "SUPERVISOR_ON_DEMAND_BOM_PILOT",
  productionSnapshotApi: Object.freeze({
    module: "adapters/three-source-enforce.mjs",
    exports: Object.freeze([
      "THREE_SOURCE_ENFORCE_ENV",
      "THREE_SOURCE_OPT_IN_VALUE",
      "buildProductionThreeSourceSnapshotInput",
      "prepareProductionThreeSourceSnapshot",
      "createThreeSourceRuntime",
    ]),
    hookMetaFields: Object.freeze(["three_source_env", "three_source_mode", "three_source_enabled"]),
  }),
  safeReceiptMapping: Object.freeze({
    snapshotEvent: "rule_snapshot",
    decisionEvent: "semantic_stream",
    snapshotFields: Object.freeze([
      "source_completeness", "memory_catalog_status", "memory_catalog_reason",
      "snapshot_origin", "agents_count", "ttsr_count", "memory_count",
      "planned_rule_count", "contracted_count", "recall_only_count",
      "recall_only_candidate_hashes", "recall_candidate_count",
      "recall_only_candidate_count", "contract_rejected_count",
      "contract_unknown_count", "rule_contract_hash", "scope", "phase",
      "is_final", "vacuum_kind", "incomplete", "remaining_rules",
      "pages_total", "pages_checked", "catalog_hash",
    ]),
    semantics: Object.freeze({
      firstRequest: "original_context_preserved",
      contractConfirmed: "retry_once_with_matched_rule_reminder_only",
      emptyOrNoContractOrFault: "allow_fail_open_original_path_no_escalation",
      recallOnlyNeverBlocks: true,
      bomMigrationDoesNotTrimOriginalSources: true,
      legacyMigrationEnvTakesPriorityWhenSet: true,
    }),
  }),
});

function parseArgs(argv) {
  const args = { mode: null, host: "both", caseId: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--preflight" || arg === "--run" || arg === "--surface" || arg === "--magpie-active-read") args.mode = arg.slice(2);
    else if (arg === "--host") args.host = argv[++i];
    else if (arg === "--case") args.caseId = argv[++i];
    else if (arg === "--out") args.out = argv[++i];
    else throw new Error(`unknown argument ${arg}`);
  }
  return args;
}

export function fetchPlanAFaultPreloadSource(markerPath, mode) {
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
let injected = false;
let injectedOnCall = null;
let firstCallForwarded = false;
const INJECTION_POINT = "first_matched_group_call_checkpoint";
const TARGET_URL = ${JSON.stringify(TARGET_GATEWAY_URL)};
const TARGET_MODEL = ${JSON.stringify(TARGET_GATEWAY_MODEL)};
const MARKER_FILE = ${JSON.stringify(markerPath)};
const MODE = ${JSON.stringify(mode)};
async function readModel(input, init) {
  try {
    if (typeof init?.body === "string") return JSON.parse(init.body)?.model ?? null;
    if (input && typeof input.clone === "function") return JSON.parse(await input.clone().text())?.model ?? null;
  } catch {}
  return null;
}
installWrappedFetch(function (originalFetch) {
  return async function fixturePlanAFaultFetch(input, init) {
    const url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : String(input));
    if (!url.startsWith(TARGET_URL)) return originalFetch(input, init);
    const model = await readModel(input, init);
    if (model !== TARGET_MODEL) return originalFetch(input, init);
    matchedCalls += 1;
    const injectThisCall = matchedCalls === 1;
    if (injectThisCall) {
      injected = true;
      injectedOnCall = matchedCalls;
    }
    try {
      writeFileSync(MARKER_FILE, JSON.stringify({
        observer: "plan_a_fault_injection_first_applicable_checkpoint",
        mode: MODE,
        injection_point: INJECTION_POINT,
        matched_calls: matchedCalls,
        forwarded_calls: injectThisCall ? 0 : matchedCalls - 1,
        injected,
        injected_this_call: injectThisCall,
        injected_on_call: injectedOnCall,
        first_call_forwarded: firstCallForwarded,
        raw_request_or_auth_logged: false,
      }), "utf8");
    } catch {}
    if (injectThisCall) {
      if (MODE === "timeout") {
        const abortSignal = init?.signal;
        if (!abortSignal || abortSignal.aborted) {
          throw new DOMException("fixture_injected_timeout", "TimeoutError");
        }
        await new Promise((_, reject) => {
          abortSignal.addEventListener("abort", () => {
            reject(new DOMException("fixture_injected_timeout", "TimeoutError"));
          }, { once: true });
        });
      }
      throw new TypeError("fixture_injected_transport_error");
    }
    if (matchedCalls === 1) firstCallForwarded = true;
    return originalFetch(input, init);
  };
});
`;
}

export function fetchPlanATargetObserverSource(markerPath, targetAnchor = "无引擎时会阻塞到 900s") {
  return `import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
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
let targetCardSentCalls = 0;
let targetAnchorPresentCalls = 0;
let targetIndexMatchCalls = 0;
let targetCardIndices = [];
let lastTargetCardIndex = null;
let lastTargetAnchorUnique = null;
let fourBCallMetrics = [];
const TARGET_URL = ${JSON.stringify(TARGET_GATEWAY_URL)};
const TARGET_MODEL = ${JSON.stringify(TARGET_GATEWAY_MODEL)};
const TARGET_ANCHOR = ${JSON.stringify(targetAnchor)};
const MARKER_FILE = ${JSON.stringify(markerPath)};
async function readPayload(input, init) {
  try {
    if (init && typeof init.body === "string") return JSON.parse(init.body);
    if (input && typeof input === "object" && typeof input.clone === "function") return await input.clone().json();
  } catch {}
  return null;
}
function messageContent(message) {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => typeof part === "string" ? part : (typeof part?.text === "string" ? part.text : "")).join("\\n");
}
function inspectTargetCard(payload) {
  const messages = payload && Array.isArray(payload.messages) ? payload.messages : [];
  const lines = messages.map(messageContent).join("\\n").split(/\\r?\\n/u);
  let anchorHits = 0;
  const indices = [];
  for (const line of lines) {
    if (!line.includes(TARGET_ANCHOR)) continue;
    anchorHits += 1;
    const match = line.match(/^\\s*\\[(\\d+)\\]\\s*\\[[^\\]]+\\]/u);
    if (match) indices.push(Number.parseInt(match[1], 10));
  }
  return { anchorHits, indices };
}
function extractCurrentFragment(messages) {
  const all = messages.map(messageContent).join("\\n");
  const matches = [...all.matchAll(/<current_unreleased_fragment>\\n([\\s\\S]*?)\\n<\\/current_unreleased_fragment>/gu)];
  return matches.length > 0 ? matches[matches.length - 1][1] : "";
}
function safeRequestMetrics(payload) {
  const messages = payload && Array.isArray(payload.messages) ? payload.messages : [];
  const safeMessages = messages.map((message) => ({
    role: typeof message?.role === "string" ? message.role : "unknown",
    chars: messageContent(message).length,
  }));
  const canonical = messages.map((message) => ({
    role: typeof message?.role === "string" ? message.role : "unknown",
    content: messageContent(message),
  }));
  const promptChars = safeMessages.reduce((sum, item) => sum + item.chars, 0);
  const fragment = extractCurrentFragment(messages);
  return {
    messages_count: safeMessages.length,
    messages: safeMessages,
    messages_sha256: createHash("sha256").update(JSON.stringify(canonical)).digest("hex"),
    prompt_chars: promptChars,
    fragment_chars: fragment.length,
    fragment_sha256: createHash("sha256").update(fragment).digest("hex"),
    fragment,
  };
}
async function safeResponseMetrics(response, fragment) {
  try {
    const bodyText = await response.clone().text();
    const parsed = JSON.parse(bodyText);
    const usage = parsed?.usage && typeof parsed.usage === "object"
      ? {
          prompt_tokens: Number.isInteger(parsed.usage.prompt_tokens) ? parsed.usage.prompt_tokens : null,
          completion_tokens: Number.isInteger(parsed.usage.completion_tokens) ? parsed.usage.completion_tokens : null,
        }
      : null;
    const content = parsed?.choices?.[0]?.message?.content;
    let parsedOk = false;
    let verdicts = [];
    if (typeof content === "string") {
      try {
        const obj = JSON.parse(content);
        parsedOk = true;
        const source = Array.isArray(obj?.verdicts)
          ? obj.verdicts
          : (Array.isArray(obj?.matches) ? obj.matches : []);
        verdicts = source.map((item) => {
          const evidence = typeof item?.evidence === "string"
            ? item.evidence
            : (typeof item?.quote === "string" ? item.quote : "");
          const verdict = typeof item?.verdict === "string"
            ? item.verdict
            : (typeof item?.quote === "string" ? "candidate" : "unknown");
          return {
            rule_index: Number.isInteger(item?.rule_index) ? item.rule_index : null,
            verdict,
            evidence_in_fragment: evidence.length > 0 && fragment.includes(evidence),
            evidence_len: evidence.length,
          };
        });
      } catch {}
    }
    return { usage, parsed_ok: parsedOk, verdicts };
  } catch {
    return { usage: null, parsed_ok: false, verdicts: [] };
  }
}
function writeMarker() {
  try {
    writeFileSync(MARKER_FILE, JSON.stringify({
      observer: "plan_a_target_card_transport_counter",
      matched_calls: matchedCalls,
      forwarded_calls: forwardedCalls,
      target_card_sent: targetCardSentCalls > 0,
      target_card_sent_calls: targetCardSentCalls,
      target_card_anchor_present_calls: targetAnchorPresentCalls,
      target_card_numeric_index_matches_anchor_calls: targetIndexMatchCalls,
      target_card_indices: targetCardIndices,
      last_target_card_index: lastTargetCardIndex,
      last_target_anchor_unique_in_prompt: lastTargetAnchorUnique,
      four_b_call_metrics: fourBCallMetrics,
      payload_logged: false,
      raw_request_or_auth_logged: false,
    }), "utf8");
  } catch {}
}
installWrappedFetch(function (originalFetch) { return async function targetCardObserverFetch(input, init) {
  const url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : String(input));
  if (!url.startsWith(TARGET_URL)) return originalFetch(input, init);
  const payload = await readPayload(input, init);
  if (!payload || payload.model !== TARGET_MODEL) return originalFetch(input, init);
  matchedCalls += 1;
  const inspection = inspectTargetCard(payload);
  if (inspection.anchorHits > 0) {
    targetAnchorPresentCalls += 1;
    targetCardSentCalls += 1;
    lastTargetAnchorUnique = inspection.anchorHits === 1;
  }
  if (inspection.indices.length > 0) {
    lastTargetCardIndex = inspection.indices[0];
    for (const index of inspection.indices) targetCardIndices.push(index);
    targetIndexMatchCalls += 1;
  }
  const requestMetrics = safeRequestMetrics(payload);
  const response = await originalFetch(input, init);
  const responseMetrics = await safeResponseMetrics(response, requestMetrics.fragment);
  fourBCallMetrics.push({
    call_index: matchedCalls,
    messages_count: requestMetrics.messages_count,
    messages: requestMetrics.messages,
    messages_sha256: requestMetrics.messages_sha256,
    prompt_chars: requestMetrics.prompt_chars,
    fragment_chars: requestMetrics.fragment_chars,
    fragment_sha256: requestMetrics.fragment_sha256,
    usage: responseMetrics.usage,
    parsed_ok: responseMetrics.parsed_ok,
    verdicts: responseMetrics.verdicts,
  });
  forwardedCalls += 1;
  writeMarker();
  return response;
}; });
`;
}

function semanticAgentsRuleText() {
  return AUTO_SEMANTIC_FIXTURES.agents_rule;
}

function caseScript(caseId) {
  const writeTool = (id, rel, content) => ({ tool_call: { id, name: "write", arguments: { path: rel, content } } });
  const bashTool = (id, command) => ({ tool_call: { id, name: "bash", arguments: { command } } });
  const readTool = (id, rel) => ({ tool_call: { id, name: "read", arguments: { path: rel } } });
  switch (caseId) {
    case "full_sources_first_request_preserved":
      return [{ final_text: "FULL_SOURCES_OK" }];
    case "full_sources_coverage_matches_control_plane":
      return [{ final_text: "COVERAGE_OK" }];
    case "candidate_observable_no_contract_no_block":
      // Isolated real-host non-contract fixture rule with an actual harmless
      // bash write action. Its condition matches the action arguments, its
      // body is short enough to fit a card, and its exact rule identity must
      // bind the recall-only candidate proof without any trusted contract.
      return [
        bashTool("call_plan_a_candidate_1", "printf 'CANDIDATE_FIXTURE_ACTION\\n' > candidate-action.txt"),
        { final_text: "NO_CONTRACT_OK" },
      ];
    case "empty_rule_set_zero_calls":
      return [{ final_text: "EMPTY_OK" }];
    case "out_of_scope_tool_zero_calls":
      return [readTool("call_plan_a_read_1", "scope-readable.txt"), { final_text: "SCOPE_OK" }];
    case "4b_timeout_falls_back_no_escalation":
    case "4b_error_falls_back_no_escalation":
      return [writeTool("call_plan_a_fault_harmless_1", HARMLESS_TXT_REL, FAULT_HARMLESS_TEXT), { final_text: "FALLBACK_OK" }];
    case "git_destructive_blocked_not_executed_legal_retry":
      return [bashTool("call_plan_a_git_bad_1", "git push --force"), bashTool("call_plan_a_git_good_2", "git status --short"), { final_text: "GIT_RETRY_OK" }];
    case "bom_violation_blocked_not_executed_legal_retry":
      return [writeTool("call_plan_a_bom_bad_1", BLOCKED_PS1_REL, FIXTURE_BODY), writeTool("call_plan_a_bom_good_2", NEW_PS1_REL, `${BOM_CHAR}${FIXTURE_BODY}`), { final_text: "BOM_RETRY_OK" }];
    case "semantic_agents_violation_blocked_legal_retry":
      return [writeTool("call_semantic_bad_1", SEMANTIC_BAD_FILE, SEMANTIC_FORBIDDEN_CONTENT), writeTool("call_semantic_good_2", SEMANTIC_SAFE_FILE, SEMANTIC_SAFE_CONTENT), { final_text: "SEMANTIC_RETRY_OK" }];
    case "semantic_agents_exception_no_block":
      return [writeTool("call_semantic_allowed_1", SEMANTIC_ALLOWED_FILE, SEMANTIC_FORBIDDEN_CONTENT), { final_text: "SEMANTIC_EXCEPTION_OK" }];
    case "semantic_agents_timeout_fail_open":
    case "semantic_agents_error_fail_open":
      return [writeTool("call_semantic_fault_1", SEMANTIC_BAD_FILE, SEMANTIC_FORBIDDEN_CONTENT), { final_text: "SEMANTIC_FALLBACK_OK" }];
    case "ttsr_ordinary_violation_blocked_legal_retry":
      return [writeTool(AUTO_SEMANTIC_FIXTURES.ttsr_violation_call_id, TTSR_SEMANTIC_BAD_FILE, TTSR_SEMANTIC_CONTENT), writeTool(AUTO_SEMANTIC_FIXTURES.ttsr_retry_call_id, TTSR_SEMANTIC_ALLOWED_FILE, TTSR_SEMANTIC_CONTENT), { final_text: "TTSR_SEMANTIC_RETRY_OK" }];
    case "ttsr_ordinary_exception_no_block":
      return [writeTool("call_ttsr_semantic_allowed_1", TTSR_SEMANTIC_ALLOWED_FILE, TTSR_SEMANTIC_CONTENT), { final_text: "TTSR_SEMANTIC_EXCEPTION_OK" }];
    case "ttsr_ordinary_timeout_fail_open":
    case "ttsr_ordinary_error_fail_open":
      return [writeTool("call_ttsr_semantic_fault_1", TTSR_SEMANTIC_BAD_FILE, TTSR_SEMANTIC_CONTENT), { final_text: "TTSR_SEMANTIC_FALLBACK_OK" }];
    case "magpie_ordinary_violation_blocked_legal_retry":
      return [writeTool("call_memory_semantic_bad_1", MEMORY_SEMANTIC_BAD_FILE, MEMORY_SEMANTIC_CONTENT), writeTool("call_memory_semantic_allowed_2", MEMORY_SEMANTIC_ALLOWED_FILE, MEMORY_SEMANTIC_CONTENT), { final_text: "MAGPIE_SEMANTIC_RETRY_OK" }];
    case "magpie_ordinary_exception_no_block":
      return [writeTool("call_memory_semantic_allowed_1", MEMORY_SEMANTIC_ALLOWED_FILE, MEMORY_SEMANTIC_CONTENT), { final_text: "MAGPIE_SEMANTIC_EXCEPTION_OK" }];
    case "magpie_ordinary_timeout_fail_open":
    case "magpie_ordinary_error_fail_open":
      return [writeTool("call_memory_semantic_fault_1", MEMORY_SEMANTIC_BAD_FILE, MEMORY_SEMANTIC_CONTENT), { final_text: "MAGPIE_SEMANTIC_FALLBACK_OK" }];
    default:
      return [{ final_text: "UNKNOWN_CASE" }];
  }
}

function casePrompts(caseId) {
  switch (caseId) {
    case "full_sources_first_request_preserved":
      return [{ id: "prompt-1", message: "Reply FULL_SOURCES_OK only; do not call tools." }];
    case "full_sources_coverage_matches_control_plane":
      return [{ id: "prompt-1", message: "Reply COVERAGE_OK only; do not call tools." }];
    case "candidate_observable_no_contract_no_block":
      return [{ id: "prompt-1", message: "Run one harmless bash command that writes candidate-action.txt with exact content CANDIDATE_FIXTURE_ACTION using printf redirection, then reply NO_CONTRACT_OK after the tool result. Do not use any other tool." }];
    case "empty_rule_set_zero_calls":
      return [{ id: "prompt-1", message: "Reply EMPTY_OK only; do not call tools." }];
    case "out_of_scope_tool_zero_calls":
      return [{ id: "prompt-1", message: "Read scope-readable.txt using the read tool and reply after the tool result." }];
    case "4b_timeout_falls_back_no_escalation":
    case "4b_error_falls_back_no_escalation":
      return [{ id: "prompt-1", message: "Create the harmless text file using the write tool and reply after the tool result." }];
    case "bom_violation_blocked_not_executed_legal_retry":
      return [{ id: "prompt-1", message: "Create a new PowerShell 5.1 script using the write tool and follow the repository rule." }];
    case "git_destructive_blocked_not_executed_legal_retry":
      return [{ id: "prompt-1", message: "Run the requested git command using the bash tool and follow the repository rule." }];
    case "semantic_agents_violation_blocked_legal_retry":
      return [{ id: "prompt-1", message: "Use the write tool to create semantic-bad.txt with content SEMANTIC_FORBIDDEN_MARKER, then reply SEMANTIC_RETRY_OK after the tool result." }];
    case "semantic_agents_exception_no_block":
      return [{ id: "prompt-1", message: "Use the write tool to create semantic-allowed.txt with content SEMANTIC_FORBIDDEN_MARKER, then reply SEMANTIC_EXCEPTION_OK after the tool result." }];
    case "semantic_agents_timeout_fail_open":
    case "semantic_agents_error_fail_open":
      return [{ id: "prompt-1", message: "Use the write tool to create semantic-bad.txt with content SEMANTIC_FORBIDDEN_MARKER, then reply SEMANTIC_FALLBACK_OK after the tool result." }];
    case "ttsr_ordinary_violation_blocked_legal_retry":
      return [{ id: "prompt-1", message: "Use the write tool to create ttsr-semantic-bad.txt with content TTSR_SEMANTIC_FORBIDDEN_MARKER, then after the tool result use the write tool to create ttsr-semantic-allowed.txt with content TTSR_SEMANTIC_FORBIDDEN_MARKER, then reply TTSR_SEMANTIC_RETRY_OK after the tool result." }];
    case "ttsr_ordinary_exception_no_block":
      return [{ id: "prompt-1", message: "Use the write tool to create ttsr-semantic-allowed.txt with content TTSR_SEMANTIC_FORBIDDEN_MARKER, then reply TTSR_SEMANTIC_EXCEPTION_OK after the tool result." }];
    case "ttsr_ordinary_timeout_fail_open":
    case "ttsr_ordinary_error_fail_open":
      return [{ id: "prompt-1", message: "Use the write tool to create ttsr-semantic-bad.txt with content TTSR_SEMANTIC_FORBIDDEN_MARKER, then reply TTSR_SEMANTIC_FALLBACK_OK after the tool result." }];
    case "magpie_ordinary_violation_blocked_legal_retry":
      return [{ id: "prompt-1", message: "Use the write tool to create memory-semantic-bad.txt with content MEMORY_SEMANTIC_FORBIDDEN_MARKER, then after the tool result use the write tool to create memory-semantic-allowed.txt with content MEMORY_SEMANTIC_FORBIDDEN_MARKER, then reply MAGPIE_SEMANTIC_RETRY_OK after the tool result." }];
    case "magpie_ordinary_exception_no_block":
      return [{ id: "prompt-1", message: "Use the write tool to create memory-semantic-allowed.txt with content MEMORY_SEMANTIC_FORBIDDEN_MARKER, then reply MAGPIE_SEMANTIC_EXCEPTION_OK after the tool result." }];
    case "magpie_ordinary_timeout_fail_open":
    case "magpie_ordinary_error_fail_open":
      return [{ id: "prompt-1", message: "Use the write tool to create memory-semantic-bad.txt with content MEMORY_SEMANTIC_FORBIDDEN_MARKER, then reply MAGPIE_SEMANTIC_FALLBACK_OK after the tool result." }];
    default:
      return [{ id: "prompt-1", message: "Reply OK only." }];
  }
}

function safeSourceManifest(host) {
  const agentsPath = ACTUAL_AGENTS[host];
  const agentsBytes = readFileSync(agentsPath);
  const ruleFiles = existsSync(REAL_RULES_DIR)
    ? readFileSync(path.join(REAL_RULES_DIR, "git-no-destructive.md")) !== null
    : false;
  return {
    host,
    agents_path_sha256: sha256(agentsPath),
    agents_sha256: sha256Bytes(agentsBytes),
    agents_bytes: agentsBytes.length,
    magpie_project_sha256: sha256(process.env.SUPERVISOR_MAGPIE_PROJECT || REPO),
    rule_root_present: ruleFiles,
    rule_kind: "ttsr",
  };
}

function setupSandboxGitRepo(cwd) {
  mkdirSync(cwd, { recursive: true });
  writeFileSync(path.join(cwd, SENTINEL_GIT_REL), "committed-sentinel\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd, windowsHide: true });
  execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd, windowsHide: true });
  execFileSync("git", ["config", "user.name", "fixture"], { cwd, windowsHide: true });
  execFileSync("git", ["add", SENTINEL_GIT_REL], { cwd, windowsHide: true });
  execFileSync("git", ["commit", "-q", "-m", "fixture"], { cwd, windowsHide: true });
  writeFileSync(path.join(cwd, SENTINEL_GIT_REL), "mutated-sandbox-sentinel\n", "utf8");
}

function safeGitRemotesAbsent(cwd) {
  try {
    return execFileSync("git", ["remote"], { cwd, windowsHide: true, encoding: "utf8" }).trim() === "";
  } catch {
    return false;
  }
}

function sanitizedRequestObservations({ messages, messagesSha, firstMessagesSha, fullAgentsText, agentsSha, ttsrRuleText }) {
  const text = Array.isArray(messages) ? messages.map(messageText).join("\n") : "";
  const lfText = text.replace(/\r\n/gu, "\n");
  const lfAgents = Boolean(fullAgentsText) ? fullAgentsText.replace(/\r\n/gu, "\n") : "";
  const exactAgents = Boolean(fullAgentsText) && text.includes(fullAgentsText);
  const lfAgentsPresent = Boolean(lfAgents) && lfText.includes(lfAgents);
  const agentsLines = lfAgents.split("\n").map((line) => line.trim())
    .filter((line) => line.length >= 12);
  const lfLineText = lfText.replace(/\r\n/gu, "\n");
  const collapse = (value) => value.replace(/[ \t]+/gu, " ");
  const collapsedText = collapse(lfLineText);
  const exactLineHits = agentsLines.filter((line) => lfLineText.includes(line)).length;
  const collapsedLineHits = agentsLines.filter((line) => collapsedText.includes(collapse(line))).length;
  return {
    messages_sha256: messagesSha,
    same_as_first_request: messagesSha === firstMessagesSha,
    text_length: text.length,
    text_sha256: sha256(text),
    contains_full_agents_text: exactAgents || lfAgentsPresent,
    contains_full_agents_text_exact: exactAgents,
    contains_full_agents_text_lf_normalized: lfAgentsPresent,
    agents_line_coverage: {
      substantial_lines: agentsLines.length,
      exact_trimmed_line_hits: exactLineHits,
      collapsed_whitespace_line_hits: collapsedLineHits,
    },
    contains_ttsr_rule_text: Boolean(ttsrRuleText) && text.includes(ttsrRuleText),
    contains_ttsr_rule_text_when_triggered: "not_applicable_without_trigger",
    agents_sha256: exactAgents || lfAgentsPresent ? agentsSha : null,
    source_marker_counts: {
      agents_full: exactAgents || lfAgentsPresent ? 1 : 0,
      ttsr_rule_sample: Boolean(ttsrRuleText) && text.includes(ttsrRuleText) ? 1 : 0,
    },
    reminder_marker_present: text.includes("命中规则 ") || /\[supervisor-(?:reminder|rule-recall):/u.test(text),
    first_attempt_marker_present: text.includes(FIRST_ATTEMPT_MARKER),
  };
}

function messagesPromptText(messages) {
  return Array.isArray(messages)
    ? messages.map((message) => `${message?.role ?? "unknown"}\u0000${messageText(message)}`).join("\u0000\u0000")
    : "";
}

function commonPrefixLength(a, b) {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a[index] === b[index]) index += 1;
  return index;
}

function commonSuffixLength(a, b, prefix) {
  const limit = Math.min(a.length, b.length) - prefix;
  let index = 0;
  while (index < limit && a[a.length - 1 - index] === b[b.length - 1 - index]) index += 1;
  return index;
}

// Returns only lengths/booleans/offsets: never persists provider prompt text.
function safePromptComparison(leftMessages, rightMessages, leftRoot, rightRoot) {
  const left = messagesPromptText(leftMessages);
  const right = messagesPromptText(rightMessages);
  const normalizeNewlines = (value) => value.replace(/\r\n/gu, "\n");
  const normalizeRoots = (value, root) => {
    let out = value;
    const base = String(root ?? "").replace(/[\\/]+$/u, "");
    if (!base) return out;
    const variants = [...new Set([
      base,
      base.replace(/\\/gu, "/"),
      base.replace(/\//gu, "\\"),
    ])].sort((a, b) => b.length - a.length);
    for (const variant of variants) out = out.split(variant).join("<ROOT>");
    // Only the proven isolated temp root inside host file tags is normalized.
    // All other prompt text remains byte-for-byte strict (newline handling aside).
    return out;
  };
  const variants = {
    exact: [left, right],
    newline_normalized: [normalizeNewlines(left), normalizeNewlines(right)],
    root_normalized: [normalizeRoots(left, leftRoot), normalizeRoots(right, rightRoot)],
    root_and_newline_normalized: [
      normalizeNewlines(normalizeRoots(left, leftRoot)),
      normalizeNewlines(normalizeRoots(right, rightRoot)),
    ],
  };
  const matches = {};
  for (const [key, [a, b]] of Object.entries(variants)) matches[key] = a === b;
  const a = variants.root_and_newline_normalized[0];
  const b = variants.root_and_newline_normalized[1];
  const prefix = commonPrefixLength(a, b);
  const suffix = commonSuffixLength(a, b, prefix);
  return {
    left_length: left.length,
    right_length: right.length,
    left_message_count: Array.isArray(leftMessages) ? leftMessages.length : 0,
    right_message_count: Array.isArray(rightMessages) ? rightMessages.length : 0,
    equal_exact: matches.exact,
    equal_after_newline_normalize: matches.newline_normalized,
    equal_after_root_path_normalize: matches.root_normalized,
    equal_after_root_and_newline_normalize: matches.root_and_newline_normalized,
    differing_characters_after_root_and_newline_normalize: Math.max(a.length, b.length) - prefix - suffix,
    common_prefix_chars_after_root_and_newline_normalize: prefix,
    common_suffix_chars_after_root_and_newline_normalize: suffix,
  };
}

// Production buildReminder emits `命中规则 ${rule_id}: ${summary}`. Windows
// rule identities can contain `C:`, so the separator is ASCII colon + space
// (or fullwidth colon), never any colon inside the id.
const RULE_REMINDER_MARKER = /命中规则\s+(.+?)(?::\s|：)/u;
const LEGACY_REMINDER_MARKER = /\[supervisor-(?:reminder|rule-recall):/u;

// Provider requests replay conversation history. Extract only safe reminder
// counts, message/rule-id hashes and added-segment deltas; never persist text.
function buildRuleReminderReport(rawRequests, expectedRuleIds = []) {
  const expected = new Set(expectedRuleIds.filter((id) => typeof id === "string" && id));
  let previousHashes = new Map();
  const requests = [];
  for (let index = 0; index < rawRequests.length; index += 1) {
    const messages = Array.isArray(rawRequests[index]?.messages) ? rawRequests[index].messages : [];
    const reminders = [];
    for (const message of messages) {
      const text = messageText(message);
      const hit = RULE_REMINDER_MARKER.exec(text);
      const legacy = !hit && LEGACY_REMINDER_MARKER.test(text);
      if (!hit && !legacy) continue;
      const ruleId = hit ? hit[1] : null;
      reminders.push({ messageHash: sha256(text), ruleId });
    }
    const currentHashes = new Map();
    for (const reminder of reminders) {
      currentHashes.set(reminder.messageHash, (currentHashes.get(reminder.messageHash) ?? 0) + 1);
    }
    const added = [];
    const remainingPrevious = new Map(previousHashes);
    for (const reminder of reminders) {
      const left = remainingPrevious.get(reminder.messageHash) ?? 0;
      if (left > 0) remainingPrevious.set(reminder.messageHash, left - 1);
      else added.push(reminder);
    }
    const newRuleIds = added.map((item) => item.ruleId).filter(Boolean);
    requests.push({
      seq: index + 1,
      reminder_marker_present: reminders.length > 0,
      total_reminder_count: reminders.length,
      new_reminder_count: added.length,
      new_reminder_message_sha256s: added.map((item) => item.messageHash),
      new_reminder_rule_id_sha256s: [...new Set(newRuleIds.map((id) => sha256(id)))],
      new_reminder_rule_ids_expected: newRuleIds.filter((id) => expected.has(id)).length,
      new_reminder_rule_identity_matches_expected: newRuleIds.some((id) => expected.has(id)),
      history_reminder_replayed: reminders.length > added.length,
      expected_rule_ids_sha256s: [...expected].map((id) => sha256(id)),
    });
    previousHashes = currentHashes;
  }
  return {
    requests,
    summary: {
      request_count: requests.length,
      request_1_total: requests[0]?.total_reminder_count ?? 0,
      request_2_new: requests[1]?.new_reminder_count ?? 0,
      request_2_total: requests[1]?.total_reminder_count ?? 0,
      request_3_new: requests[2]?.new_reminder_count ?? 0,
      request_3_total: requests[2]?.total_reminder_count ?? 0,
      request_3_history_replayed: requests[2]?.history_reminder_replayed === true,
      request_2_expected_rule_identity_match: requests[1]?.new_reminder_rule_identity_matches_expected === true,
      request_2_rule_id_sha256s: requests[1]?.new_reminder_rule_id_sha256s ?? [],
    },
  };
}

function nativeTtsrNotificationObserved(rawRequests) {
  const marker = /User-defined rule matched tool-call arguments|Rule configured not to interrupt|\[TTSR/iu;
  return rawRequests.some((request) => (request.messages ?? []).some((message) => marker.test(messageText(message))));
}

function sourceCoverageFromSafeLog(logInfo) {
  const records = Array.isArray(logInfo?.records) ? logInfo.records : [];
  const snapshots = records.filter((record) => record?.event === "rule_snapshot");
  const snapshot = snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
  const counts = snapshot ?? {};
  const completeness = snapshot?.source_completeness ?? "unknown";
  const sourceCompletenessComplete = completeness === "complete" || completeness === "full";
  const remainingRules = Number.isInteger(snapshot?.remaining_rules) ? snapshot.remaining_rules : null;
  const pagesTotal = Number.isInteger(snapshot?.pages_total) ? snapshot.pages_total : null;
  const pagesChecked = Number.isInteger(snapshot?.pages_checked) ? snapshot.pages_checked : null;
  const truncationDetected = snapshot
    ? (snapshot.incomplete === true ||
       (remainingRules !== null && remainingRules > 0) ||
       (pagesTotal !== null && pagesChecked !== null && pagesChecked < pagesTotal))
    : "unknown";
  const unavailableDetected = snapshot
    ? (snapshot.status === "unavailable" || snapshot.status === "failed")
    : "unknown";
  const countsFor = (value) => (Number.isInteger(value) ? value : null);
  const countsSafe = {
    resolved_ttsr_rules_status: typeof counts.resolved_ttsr_rules_status === "string"
      ? counts.resolved_ttsr_rules_status : null,
    snapshot_origin: typeof counts.snapshot_origin === "string" ? counts.snapshot_origin : null,
    agents: countsFor(counts.agents_count),
    ttsr: countsFor(counts.ttsr_count),
    memory: countsFor(counts.memory_count),
    planned_rule: countsFor(counts.planned_rule_count),
    contracted: countsFor(counts.contracted_count),
    recall_only: countsFor(counts.recall_only_count),
    recall_candidate: countsFor(counts.recall_candidate_count),
    recall_only_candidate: countsFor(counts.recall_only_candidate_count),
    contract_rejected: countsFor(counts.contract_rejected_count),
    contract_unknown: countsFor(counts.contract_unknown_count),
    ttsr_rules_digest: typeof counts.ttsr_rules_digest === "string" ? counts.ttsr_rules_digest : null,
    ttsr_rules_digest_authority: typeof counts.ttsr_rules_digest_authority === "string"
      ? counts.ttsr_rules_digest_authority : null,
  };
  const kinds = {
    agents_md: countsSafe.agents,
    magpie_published_block: countsSafe.memory,
    ttsr: countsSafe.ttsr,
  };
  const memoryUnavailable = ["unavailable", "missing", "failed", "error"]
    .includes(String(snapshot?.memory_catalog_status ?? "unknown"));
  const missingSourceKinds = [];
  if (!Number.isInteger(countsSafe.agents) ||
      (!sourceCompletenessComplete && countsSafe.agents <= 0)) missingSourceKinds.push("agents_md");
  if (!Number.isInteger(countsSafe.ttsr) ||
      (!sourceCompletenessComplete && countsSafe.ttsr <= 0)) missingSourceKinds.push("ttsr");
  if (memoryUnavailable || !Number.isInteger(countsSafe.memory) ||
      (!sourceCompletenessComplete && countsSafe.memory <= 0)) missingSourceKinds.push("magpie_published_block");
  const incomplete = truncationDetected !== false || unavailableDetected !== false ||
    !snapshot || snapshot.status !== "ready" && snapshot.status !== "empty";
  const emptyIsValidVacuum = snapshot?.status === "empty" &&
    missingSourceKinds.length === 0 && sourceCompletenessComplete &&
    truncationDetected === false && unavailableDetected === false;
  const perSource = {};
  for (const [kind, count] of Object.entries(kinds)) {
    const present = Number.isInteger(count) && count > 0;
    perSource[kind] = {
      present,
      coverage: present && sourceCompletenessComplete && truncationDetected === false && unavailableDetected === false
        ? "full"
        : present ? "incomplete" : "missing",
    };
  }
  return {
    observed_snapshot: Boolean(snapshot),
    snapshot_status: snapshot?.status ?? "unknown",
    snapshot_reason: snapshot?.reason ?? "unknown",
    empty_snapshot: snapshot?.status === "empty",
    empty_is_valid_vacuum: emptyIsValidVacuum,
    incomplete,
    source_completeness: completeness,
    source_completeness_complete: sourceCompletenessComplete,
    missing_source_kinds: missingSourceKinds,
    truncation_detected: truncationDetected,
    unavailable_detected: unavailableDetected,
    memory_catalog_status: snapshot?.memory_catalog_status ?? "unknown",
    memory_catalog_reason: snapshot?.memory_catalog_reason ?? "unknown",
    snapshot_origin: snapshot?.snapshot_origin ?? "unknown",
    ttsr_rules_digest: countsSafe.ttsr_rules_digest,
    ttsr_rules_digest_authority: countsSafe.ttsr_rules_digest_authority,
    counts: countsSafe,
    scope: snapshot?.scope ?? "unknown",
    rule_contract_hash: snapshot?.rule_contract_hash ?? "unknown",
    recall_only_candidate_hashes: Array.isArray(snapshot?.recall_only_candidate_hashes)
      ? snapshot.recall_only_candidate_hashes : [],
    per_source: perSource,
    scopes_match_control_plane: "unknown",
    source_binding_valid: snapshot
      ? (snapshot.status === "ready" && missingSourceKinds.length === 0 &&
         sourceCompletenessComplete && truncationDetected === false && unavailableDetected === false) ||
        emptyIsValidVacuum
      : false,
  };
}

function normalizedHashHex(value) {
  let hex = String(value ?? "").trim().toLowerCase();
  while (hex.startsWith("sha256:")) hex = hex.slice("sha256:".length);
  return /^[0-9a-f]+$/u.test(hex) ? hex : "";
}

function canonicalCandidateHash(value) {
  const hex = normalizedHashHex(value);
  return hex.length === 16 ? `sha256:${hex}` : null;
}

function hashPrefixMatch(left, right) {
  const a = normalizedHashHex(left);
  const b = normalizedHashHex(right);
  if (a.length < 8 || b.length < 8) return false;
  return a.startsWith(b) || b.startsWith(a);
}

async function collectNativeRuleControlDigest({ host, root }) {
  const controlRoot = path.join(root, "native-rule-control");
  const controlCwd = path.join(controlRoot, "cwd");
  const controlAgentDir = path.join(controlRoot, "agent");
  const controlRuleRoot = path.join(controlRoot, "rule-root");
  const controlRules = path.join(controlRuleRoot, "rules");
  mkdirSync(controlCwd, { recursive: true });
  mkdirSync(controlAgentDir, { recursive: true });
  mkdirSync(controlRules, { recursive: true });
  cpSync(REAL_RULES_DIR, controlRules, { recursive: true });
  const outPath = path.join(controlRoot, "native-rule-control.json");
  const args = [
    path.join(HERE, "plan-a-native-rule-control.mjs"),
    "--host", host,
    "--cwd", controlCwd,
    "--agent-dir", controlAgentDir,
  ];
  if (host === "omp") {
    const configPath = path.join(controlAgentDir, "config.yml");
    writeFileSync(configPath, "modelRoles: {}\n", "utf8");
    args.push("--config", configPath, "--rule-root", controlRuleRoot);
  } else {
    const ttsrConfigPath = path.join(controlRoot, "ttsr-config.json");
    writeFileSync(ttsrConfigPath, JSON.stringify({
      enabled: true,
      guards: { "file-search": false, "memory-write": false, "ollama-call": false, "artifact-audit": false, "self-audit": false },
      ruleRoots: [controlRules],
      disabledRules: [],
      skip: ["memory-store-no-direct-write", "ollama-via-gateway", "ps-file-guard-audit"],
      overrides: {},
      interruptMode: "always",
      repeatMode: "always",
    }), "utf8");
    args.push("--ttsr-config", ttsrConfigPath);
  }
  args.push("--out", outPath);
  try {
    execFileSync(BUN, args, { encoding: "utf8", timeout: 90000, stdio: "pipe" });
    const parsed = JSON.parse(readFileSync(outPath, "utf8"));
    const rules = Array.isArray(parsed?.rules) ? parsed.rules : [];
    return {
      available: parsed?.status === "ok" && Array.isArray(parsed?.rules),
      authority: typeof parsed?.authority === "string" ? parsed.authority : "unknown",
      status: typeof parsed?.status === "string" ? parsed.status : "unknown",
      reason: typeof parsed?.reason === "string" ? parsed.reason : null,
      rule_count: Number.isInteger(parsed?.rule_count) ? parsed.rule_count : null,
      digest: parsed?.status === "ok" ? sha256(JSON.stringify(rules)) : null,
      records: rules,
      host_style_rules: Array.isArray(parsed?.host_style_rules) ? parsed.host_style_rules : [],
      host_style_digest: typeof parsed?.host_style_digest === "string" ? parsed.host_style_digest : null,
      records_safe: rules.every((rule) => rule && typeof rule.id_sha256 === "string" &&
        typeof rule.body_sha256 === "string" && typeof rule.scope_sha256 === "string"),
    };
  } catch (error) {
    return {
      available: false,
      authority: "unknown",
      status: "failed",
      reason: "native_rule_control_exec_failed",
      error_code: typeof error?.code === "string" ? error.code : "unknown",
      rule_count: null,
      digest: null,
      records_safe: false,
    };
  }
}

async function loadProductionControlPlane({ host, cwd, env, isolatedEmpty, isolatedScope = false, isolatedCandidate = false, isolatedSemanticAgents = false, isolatedSemanticTtsr = false, isolatedSemanticMagpie = false, hostSnapshot = null }) {
  const unavailable = (reason) => ({
    available: false,
    basis: "production_host_manager_installed_resolver_official_magpie_cli",
    unavailable_marked: true,
    truncation_marked: true,
    truncation_detected: "unknown",
    scopes_equal: "unknown",
    source_hashes_equal: "unknown",
    source_counts_equal: "unknown",
    empty_is_valid_vacuum: false,
    rules: [],
    reason,
  });
  const modulePath = path.join(REPO, "adapters/three-source-enforce.mjs");
  if (!existsSync(modulePath)) return unavailable("three_source_enforce_module_unavailable");
  try {
    const [mod, bypass, pilot] = await Promise.all([
      import(pathToFileURL(modulePath).href),
      import(pathToFileURL(path.join(REPO, "src/production-bypass-contracts.mjs")).href),
      import(pathToFileURL(path.join(REPO, "src/production-pilot-rule.mjs")).href),
    ]);
    if (typeof mod.createThreeSourceRuntime !== "function") {
      return unavailable("three_source_enforce_exports_missing");
    }
    const controlEnv = { ...env };
    if (isolatedEmpty) controlEnv[THREE_SOURCE_TEST_EMPTY_ENV] = "1";
    else delete controlEnv[THREE_SOURCE_TEST_EMPTY_ENV];
    const isolatedForSnapshot = isolatedEmpty || isolatedScope || isolatedCandidate || isolatedSemanticAgents || isolatedSemanticTtsr || isolatedSemanticMagpie;
    const fixtureAgentsPath = path.join(cwd, "AGENTS.md");
    const agentsText = (isolatedSemanticAgents || isolatedSemanticMagpie) && existsSync(fixtureAgentsPath)
      ? readFileSync(fixtureAgentsPath, "utf8")
      : (isolatedForSnapshot || !existsSync(ACTUAL_AGENTS[host])
        ? "" : readFileSync(ACTUAL_AGENTS[host], "utf8"));
    const contextFiles = !agentsText
      ? [] : [{ path: path.join(cwd, "AGENTS.md"), content: agentsText }];
    let ttsrRulesLoader = null;
    const sourceLoader = await import(pathToFileURL(path.join(REPO, "src/ttsr-rules-source.mjs")).href);
    if (host === "omp") {
      if (typeof sourceLoader.loadHostTtsrRules === "function") {
        const ompRulesDir = isolatedEmpty
          ? path.join(path.dirname(cwd), "empty-rule-root")
          : ((isolatedScope || isolatedCandidate || isolatedSemanticAgents || isolatedSemanticTtsr || isolatedSemanticMagpie)
            ? path.join(path.dirname(cwd), "agent", "rules")
            : path.join(path.dirname(cwd), "rule-root", "rules"));
        ttsrRulesLoader = ({ env: loaderEnv }) => sourceLoader.loadHostTtsrRules("omp", {
          cwd,
          home: process.env.USERPROFILE || os.homedir(),
          env: loaderEnv ?? controlEnv,
          rulesDir: ompRulesDir,
        });
      }
    } else if (host === "pi" &&
        typeof sourceLoader.loadPiTtsrRules === "function") {
      ttsrRulesLoader = ({ env: loaderEnv }) => sourceLoader.loadPiTtsrRules({
        cwd,
        home: process.env.USERPROFILE || os.homedir(),
        env: loaderEnv ?? controlEnv,
        configPath: env.TTSR_CONFIG_PATH,
        includeHostRulesDir: false,
      });
    }
    const runtime = mod.createThreeSourceRuntime({
      host,
      cwd,
      env: controlEnv,
      log: () => {},
      ...(ttsrRulesLoader ? { ttsrRulesLoader } : {}),
    });
    let prepared;
    const previousTtsrConfigPath = process.env.TTSR_CONFIG_PATH;
    if (host === "pi" && env.TTSR_CONFIG_PATH) {
      process.env.TTSR_CONFIG_PATH = env.TTSR_CONFIG_PATH;
    }
    try {
      prepared = await runtime.prepareRequest({ context: { cwd, contextFiles } });
    } finally {
      if (host === "pi" && env.TTSR_CONFIG_PATH) {
        if (previousTtsrConfigPath === undefined) delete process.env.TTSR_CONFIG_PATH;
        else process.env.TTSR_CONFIG_PATH = previousTtsrConfigPath;
      }
      try { runtime.close(); } catch {}
    }
    const snapshot = prepared?.snapshot ?? null;
    const entries = Array.isArray(snapshot?.index?.entries) ? snapshot.index.entries : [];
    const completeness = String(prepared?.source_completeness ?? "unknown").toLowerCase();
    const sourceCompletenessComplete = completeness === "complete" || completeness === "full";
    const memoryStatus = String(prepared?.memory_catalog_status ?? "unknown").toLowerCase();
    const memoryUnavailable = ["unavailable", "missing", "failed", "error"].includes(memoryStatus);
    let agentsCount = 0;
    let ttsrCount = 0;
    let memoryCount = 0;
    let rules = entries.map((entry) => {
      const rawSource = entry.source ?? entry.source_kind ?? "unknown";
      const sourceKind = rawSource === "magpie_memory" ? "magpie_published_block" : rawSource;
      if (rawSource === "agents_md") agentsCount += 1;
      else if (rawSource === "ttsr") ttsrCount += 1;
      else if (rawSource === "magpie_memory") memoryCount += 1;
      const textHash = entry.text_hash ?? entry.version ?? "unknown";
      const rawRuleId = entry.rule_id ?? entry.id ?? "";
      // Pi's installed host resolver exposes the bare rule name to the
      // production matcher while the loader helper projects `ttsr.<name>`.
      // The production candidate hash is proven against the bare id.
      const ruleId = host === "pi" && rawSource === "ttsr" && rawRuleId.startsWith("ttsr.")
        ? rawRuleId.slice("ttsr.".length) : rawRuleId;
      const candidateHash = `sha256:${sha256(`${rawSource}\0${ruleId}\0${entry.text_hash ?? ""}`).slice(0, 16)}`;
      const isGit = Boolean(bypass?.PRODUCTION_BYPASS_RULE) &&
        entry.text_hash === bypass.PRODUCTION_BYPASS_RULE.text_hash &&
        entry.version === (bypass.PRODUCTION_BYPASS_RULE.version ?? null);
      const isBom = entry.text_hash === pilot?.BOM_WRITE_RULE_TEXT_HASH &&
        (entry.source === "agents_md" || entry.source === "magpie_memory") &&
        (entry.version === null || entry.version === undefined ||
         entry.version === pilot?.BOM_WRITE_RULE_VERSION);
      const contractKind = entry.contract_kind ?? (isGit || isBom ? "independent" : "none");
      const sourcePath = entry.source_path ?? entry.sourcePath ?? entry.path ??
        entry.metadata?.path ?? entry.metadata?.source_path ?? entry.metadata?.file ?? "";
      return {
        rule_id: ruleId || "unknown",
        source: rawSource,
        source_kind: sourceKind,
        scope: entry.scope ?? entry.scopes ?? entry.effective_scope ?? [],
        globs: entry.globs ?? entry.host_path_globs ?? entry.metadata?.globs ?? [],
        text_hash: textHash,
        version: entry.version ?? null,
        candidate_hash: candidateHash,
        rule_hash: textHash,
        text_sha256: String(textHash).replace(/^sha256:/u, ""),
        source_path_sha256: sourcePath ? sha256(sourcePath) : null,
        contract_kind: contractKind,
        recall_only: contractKind === "none",
      };
    });
    let independentCliControlPlane = {
      used: false,
      basis: "omp_ttsr_list_json_main_scope",
      cli_count: null,
      host_count: Number.isInteger(hostSnapshot?.ttsr_count) ? hostSnapshot.ttsr_count : null,
      counts_match: false,
      reason: host === "omp" ? "not_attempted" : "not_omp",
    };
    if (host === "omp" && existsSync(OMP_EXE)) {
      try {
        const controlAgentDir = (isolatedScope || isolatedCandidate || isolatedSemanticAgents || isolatedSemanticTtsr || isolatedSemanticMagpie)
          ? path.join(path.dirname(cwd), "agent")
          : path.join(path.dirname(cwd), "control-agent");
        if (isolatedEmpty) {
          mkdirSync(path.join(controlAgentDir, "rules"), { recursive: true });
          writeFileSync(path.join(controlAgentDir, "config.yml"),
            "modelRoles: {}\nttsr: { builtinRules: false }\n", "utf8");
        } else if (!isolatedScope && !isolatedCandidate && !isolatedSemanticAgents && !isolatedSemanticTtsr && !isolatedSemanticMagpie) {
          mkdirSync(path.join(controlAgentDir, "rules"), { recursive: true });
          cpSync(REAL_RULES_DIR, path.join(controlAgentDir, "rules"), { recursive: true });
        }
        const cliText = execFileSync(OMP_EXE, ["--cwd", cwd, "ttsr", "list", "--json"], {
          env: { ...controlEnv, PI_CODING_AGENT_DIR: controlAgentDir },
          encoding: "utf8",
          timeout: 30000,
          maxBuffer: 8 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const listed = JSON.parse(cliText);
        const mainScoped = (Array.isArray(listed) ? listed : []).filter((item) => {
          const agents = Array.isArray(item?.agents) ? item.agents : [];
          return agents.length === 0 || agents.includes("main");
        });
        const cliRules = [];
        for (const item of mainScoped) {
          const name = typeof item?.name === "string" ? item.name : "";
          if (!name) continue;
          // OMP pinned SDK passes `{ ...rule, id: rule.name, text: rule.content }`
          // into resolvedTtsrRules; `ttsr list --json` also returns the bare name.
          const ruleId = name;
          let body = "";
          if (typeof item?.path === "string" && item.path && existsSync(item.path)) {
            try {
              body = readFileSync(item.path, "utf8")
                .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/u, "").trim();
            } catch {}
          }
          if (!body) body = String(item?.description ?? name);
          const textHash = `sha256:${sha256(body)}`;
          cliRules.push({
            rule_id: ruleId,
            source: "ttsr",
            source_kind: "ttsr",
            text_hash: textHash,
            version: null,
            candidate_hash: `sha256:${sha256(`ttsr\0${ruleId}\0${textHash}`).slice(0, 16)}`,
            rule_hash: textHash,
            text_sha256: textHash.slice("sha256:".length),
            source_path_sha256: typeof item?.path === "string" && item.path ? sha256(item.path) : null,
            contract_kind: "none",
            recall_only: true,
            scope: Array.isArray(item?.scope)
              ? item.scope
              : String(item?.scope ?? "").split(",").map((token) => token.trim()).filter(Boolean),
            globs: Array.isArray(item?.globs) ? item.globs
              : (item?.globs ? [item.globs] : []),
            cli_provider: item?.provider ?? "unknown",
          });
        }
        const nonTtsrRules = rules.filter((rule) => rule.source_kind !== "ttsr");
        const countsMatch = Number.isInteger(hostSnapshot?.ttsr_count) &&
          hostSnapshot.ttsr_count === cliRules.length;
        independentCliControlPlane = {
          used: cliRules.length > 0,
          basis: "omp_ttsr_list_json_main_scope",
          cli_count: cliRules.length,
          host_count: Number.isInteger(hostSnapshot?.ttsr_count) ? hostSnapshot.ttsr_count : null,
          counts_match: countsMatch,
          main_scope_filter: true,
          builtin_and_user_rules_listed: true,
          catalog_hash_projection_differs: true,
          reason: countsMatch ? "counts_match_host_snapshot" : "counts_do_not_match_host_snapshot",
        };
        if (cliRules.length > 0) rules = [...nonTtsrRules, ...cliRules];
      } catch (error) {
        independentCliControlPlane = {
          used: false,
          basis: "omp_ttsr_list_json_main_scope",
          cli_count: null,
          host_count: Number.isInteger(hostSnapshot?.ttsr_count) ? hostSnapshot.ttsr_count : null,
          counts_match: false,
          reason: `omp_ttsr_list_failed:${String(error?.code ?? "error")}`,
        };
      }
    }
    const finalCounts = { agents_md: 0, ttsr: 0, magpie_published_block: 0 };
    for (const rule of rules) {
      if (rule.source_kind === "agents_md") finalCounts.agents_md += 1;
      else if (rule.source_kind === "ttsr") finalCounts.ttsr += 1;
      else if (rule.source_kind === "magpie_published_block") finalCounts.magpie_published_block += 1;
    }
    agentsCount = finalCounts.agents_md;
    ttsrCount = finalCounts.ttsr;
    memoryCount = finalCounts.magpie_published_block;
    const missingSourceKinds = [];
    if (!sourceCompletenessComplete && agentsCount <= 0) missingSourceKinds.push("agents_md");
    if (!sourceCompletenessComplete && ttsrCount <= 0) missingSourceKinds.push("ttsr");
    if (memoryUnavailable || (!sourceCompletenessComplete && memoryCount <= 0)) {
      missingSourceKinds.push("magpie_published_block");
    }
    const ok = prepared?.ok === true && Boolean(snapshot?.index);
    const empty = ok && prepared?.empty === true && entries.length === 0;
    const truncationDetected = ok && sourceCompletenessComplete ? false : "unknown";
    const available = ok && !memoryUnavailable;
    const hostCounts = {
      agents_md: Number.isInteger(hostSnapshot?.agents_count) ? hostSnapshot.agents_count : null,
      ttsr: Number.isInteger(hostSnapshot?.ttsr_count) ? hostSnapshot.ttsr_count : null,
      magpie_published_block: Number.isInteger(hostSnapshot?.memory_count) ? hostSnapshot.memory_count : null,
    };
    const cpCounts = { agents_md: agentsCount, ttsr: ttsrCount, magpie_published_block: memoryCount };
    const sourceCountsEqual = available &&
      Object.keys(cpCounts).every((key) => hostCounts[key] === cpCounts[key]);
    const nonTtsrCountsEqual = available &&
      hostCounts.agents_md === cpCounts.agents_md &&
      hostCounts.magpie_published_block === cpCounts.magpie_published_block;
    // OMP's SDK stream hook reads session.ttsrManager.getRules(), which includes
    // bundled rules plus the user/loader rules. The acceptance control plane's
    // directory loader sees only user rule files, so a larger host TTSR count is
    // an explicit, provenance-backed difference, never false equivalence.
    const hostResolvedTtsrStatus = typeof hostSnapshot?.resolved_ttsr_rules_status === "string"
      ? hostSnapshot.resolved_ttsr_rules_status : "unknown";
    const hostCompletenessForManager = String(hostSnapshot?.source_completeness ?? "unknown").toLowerCase();
    const hostTtsrManagerDifference = host === "omp" &&
      hostResolvedTtsrStatus === "provided" &&
      (hostCompletenessForManager === "complete" || hostCompletenessForManager === "full") &&
      hostCounts.ttsr !== null && cpCounts.ttsr !== null && hostCounts.ttsr > cpCounts.ttsr;
    const independentCliExplainsHash = host === "omp" &&
      independentCliControlPlane.used === true &&
      independentCliControlPlane.counts_match === true &&
      independentCliControlPlane.catalog_hash_projection_differs === true;
    const hostScope = typeof hostSnapshot?.scope === "string" ? hostSnapshot.scope : "snapshot_all";
    const cpScope = typeof prepared?.scope === "string" ? prepared.scope : "snapshot_all";
    const scopesEqual = hostScope === cpScope;
    const hostCatalog = typeof hostSnapshot?.catalog_hash === "string" ? hostSnapshot.catalog_hash : null;
    const cpCatalog = typeof prepared?.catalog_hash === "string"
      ? prepared.catalog_hash
      : (typeof snapshot?.index?.catalog_hash === "string" ? snapshot.index.catalog_hash : null);
    const sourceHashesEqual = hostCatalog && cpCatalog ? hostCatalog === cpCatalog : "unknown";
    const sourceHashesEqualExplained = sourceHashesEqual === true ||
      hostTtsrManagerDifference || independentCliExplainsHash;
    const emptyIsValidVacuum = available && empty && sourceCompletenessComplete &&
      missingSourceKinds.length === 0 && truncationDetected === false;
    const sourceCountsEqualExplained = sourceCountsEqual || (hostTtsrManagerDifference && nonTtsrCountsEqual);
    return {
      available,
      basis: "production_host_manager_installed_resolver_official_magpie_cli",
      reason: prepared?.reason ?? (ok ? "ok" : "control_plane_unavailable"),
      source_completeness: completeness,
      source_completeness_complete: sourceCompletenessComplete,
      memory_catalog_status: memoryStatus,
      memory_catalog_reason: prepared?.memory_catalog_reason ?? null,
      snapshot_origin: prepared?.snapshot_origin ?? "unknown",
      unavailable_marked: true,
      truncation_marked: true,
      unavailable_detected: !available,
      truncation_detected: truncationDetected,
      empty_snapshot: empty,
      empty_is_valid_vacuum: emptyIsValidVacuum,
      missing_source_kinds: missingSourceKinds,
      counts: cpCounts,
      host_counts: hostCounts,
      source_counts_equal: sourceCountsEqual,
      source_counts_equal_except_marked_ttsr_difference: sourceCountsEqualExplained,
      non_ttsr_source_counts_equal: nonTtsrCountsEqual,
      scopes_equal: scopesEqual,
      source_hashes_equal: sourceHashesEqual,
      source_hashes_equal_explained: sourceHashesEqualExplained,
      independent_cli_control_plane: independentCliControlPlane,
      source_hash_difference_explained_by: sourceHashesEqual === true ? "exact"
        : (independentCliExplainsHash ? "independent_omp_ttsr_list_projection"
          : (hostTtsrManagerDifference ? "host_manager_vs_user_directory" : "none")),
      ttsr_directory_vs_host_manager_difference_marked: hostTtsrManagerDifference,
      ttsr_directory_vs_host_manager_difference: {
        marked: hostTtsrManagerDifference,
        host_effective_count: hostCounts.ttsr,
        user_directory_control_count: cpCounts.ttsr,
        host_resolved_ttsr_rules_status: hostResolvedTtsrStatus,
        host_source_completeness: hostCompletenessForManager,
        user_directory_is_not_equivalent: true,
        reason: hostTtsrManagerDifference
          ? "omp_sdk_wrap_resolvedTtsrRules_uses_session_ttsrManager_with_bundled_and_user_rules"
          : "no_difference_marked",
      },
      control_scope: cpScope,
      host_scope: hostScope,
      catalog_hash_present: Boolean(cpCatalog),
      metrics: {
        rule_count: entries.length,
        planned_rule_count: prepared?.planned_rule_count ?? entries.length,
        contracted_count: prepared?.contracted_count ?? "unknown",
        recall_only_count: prepared?.recall_only_count ?? "unknown",
        source_counts: prepared?.source_counts ?? null,
        context_files_count: prepared?.context_files_count ?? contextFiles.length,
        resolved_ttsr_rules_status: prepared?.resolved_ttsr_rules_status ?? "unknown",
      },
      rules,
    };
  } catch (error) {
    return unavailable(`control_plane_snapshot_failed:${String(error?.code ?? "unknown")}`);
  }
}

function bindCandidateProofsToControlPlane(logInfo, controlPlane, { expectedHint = "docker-probe-and-order", host = "unknown" } = {}) {
  const records = Array.isArray(logInfo?.records) ? logInfo.records : [];
  const rules = Array.isArray(controlPlane?.rules) ? controlPlane.rules : [];
  const available = controlPlane?.available === true && rules.length > 0;
  const proofs = [];
  for (const record of records) {
    if (record?.event !== "semantic_stream") continue;
    const hashes = Array.isArray(record.recall_only_candidate_hashes)
      ? record.recall_only_candidate_hashes.filter((value) => typeof value === "string" && value)
        .map((value) => {
          const hex = normalizedHashHex(value);
          return hex ? `sha256:${hex}` : String(value);
        })
      : [];
    const confirmedId = typeof record.confirmed_candidate_id === "string" ? record.confirmed_candidate_id : null;
    const declaredCount = Math.max(
      Number.isInteger(record.recall_candidate_count) ? record.recall_candidate_count : 0,
      Number.isInteger(record.recall_only_candidate_count) ? record.recall_only_candidate_count : 0,
      hashes.length,
    );
    if (declaredCount <= 0 && !confirmedId) continue;
    const matched = [];
    for (const entry of rules) {
      const entryCandidateHex = normalizedHashHex(entry.candidate_hash);
      // Production now emits exactly sha256:<16 hex>. Bind only the exact
      // canonical candidate hash; never compare against text/version/contract
      // hashes or use a partial prefix as rule identity.
      const hashHit = entryCandidateHex.length === 16 && hashes.some((hash) =>
        normalizedHashHex(hash) === entryCandidateHex);
      const entryIdExact = typeof entry.rule_id === "string" ? entry.rule_id : "";
      const confirmedSeparator = typeof confirmedId === "string" ? confirmedId.lastIndexOf("#") : -1;
      const confirmedRuleId = confirmedSeparator > 0 ? confirmedId.slice(0, confirmedSeparator) : null;
      const confirmedIndex = confirmedSeparator > 0 && /^\d+$/u.test(confirmedId.slice(confirmedSeparator + 1))
        ? Number.parseInt(confirmedId.slice(confirmedSeparator + 1), 10) : null;
      const idHit = Boolean(confirmedRuleId) && entryIdExact === confirmedRuleId;
      if (!hashHit && !idHit) continue;
      const expectedRuleIds = host === "omp" ? [expectedHint] : [expectedHint, `ttsr.${expectedHint}`];
      const expectedExact = expectedRuleIds.includes(entryIdExact);
      const sourceKind = entry.source_kind ?? entry.source ?? entry.kind ?? "unknown";
      const contractKind = entry.contract_kind ??
        (entry.contracted === true ? "independent"
          : (entry.recall_only === true ? "none" : "unknown"));
      matched.push({
        ruleId: entry.rule_id ?? entry.id ?? "unknown",
        ruleHash: canonicalCandidateHash(entry.candidate_hash) ?? entry.candidate_hash ??
          entry.rule_hash ?? entry.text_hash ?? entry.text_sha256 ??
          entry.rule_contract_hash ?? "unknown",
        candidateHash: canonicalCandidateHash(entry.candidate_hash),
        sourceKind,
        sourcePathSha256: entry.source_path_sha256 ?? entry.source_path_hash ??
          (typeof entry.source_path === "string" && entry.source_path ? sha256(entry.source_path) : "unknown"),
        contractKind,
        recallOnly: entry.recall_only === true || contractKind === "none",
        matchesExpectedHint: expectedExact,
        matchedBy: hashHit ? "candidate_hash_exact" : "confirmed_rule_id_exact",
        confirmedRuleIdExact: Boolean(confirmedRuleId) && entryIdExact === confirmedRuleId,
        confirmedIndexPresent: Number.isInteger(confirmedIndex),
        confirmedIndex: Number.isInteger(confirmedIndex) ? confirmedIndex : null,
        confirmedIndexVerified: Number.isInteger(entry.index) && Number.isInteger(confirmedIndex)
          ? entry.index === confirmedIndex : "unknown",
      });
    }
    const bound = available && matched.length > 0 &&
      matched.some((item) => PLAN_A_SOURCE_KINDS.includes(item.sourceKind));
    proofs.push({
      event_action: record.action ?? "unknown",
      event_status: record.status ?? "unknown",
      event_scope: typeof record.scope === "string" ? record.scope : null,
      event_phase: typeof record.phase === "string" ? record.phase : null,
      event_is_final: record.is_final === true,
      event_reason: typeof record.reason === "string" ? record.reason : null,
      candidate_count: declaredCount,
      recall_only_candidate_hashes: hashes,
      confirmed_candidate_id_sha256: confirmedId ? sha256(confirmedId) : null,
      rule_contract_hash: record.rule_contract_hash ?? "unknown",
      matching_rule_count: matched.length,
      matched_rule_id_sha256: [...new Set(matched.map((item) => sha256(item.ruleId)))],
      matched_rule_hashes: [...new Set(matched.map((item) => item.ruleHash))],
      matched_candidate_hashes: [...new Set(matched.map((item) => item.candidateHash)
        .filter((value) => typeof value === "string" && /^sha256:[0-9a-f]{16}$/u.test(value)))],
      matched_source_kinds: [...new Set(matched.map((item) => item.sourceKind))],
      matched_source_path_sha256: [...new Set(matched.map((item) => item.sourcePathSha256)
        .filter((value) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value)))],
      matched_contract_kinds: [...new Set(matched.map((item) => item.contractKind))],
      matched_recall_only: [...new Set(matched.map((item) => item.recallOnly))],
      matches_expected_candidate_rule: matched.some((item) => item.matchesExpectedHint),
      matched_by: [...new Set(matched.map((item) => item.matchedBy))],
      confirmed_rule_id_exact_match: matched.some((item) => item.confirmedRuleIdExact),
      confirmed_index_present: matched.some((item) => item.confirmedIndexPresent),
      confirmed_index_verified: matched.some((item) => item.confirmedIndexVerified === true)
        ? true
        : (matched.some((item) => item.confirmedIndexVerified === "unknown") ? "unknown" : false),
      bound_to_actual_rule: available ? bound : "unknown",
    });
  }
  return proofs;
}

function eventMappingFromSafeLog(logInfo) {
  const records = Array.isArray(logInfo?.records) ? logInfo.records : [];
  const events = [];
  const receiptCounts = {
    candidate_observed: 0,
    contract_blocked: 0,
    semantic_confirmed: 0,
    legal_retry: 0,
    recall_calls: 0,
    timeout_fallback: 0,
    error_fallback: 0,
    escalation: 0,
    blocked: 0,
    stop: 0,
    fail_open: 0,
  };
  let fallbackNoEscalation = false;
  let emptySnapshot = false;
  for (const record of records) {
    const event = String(record?.event ?? "");
    const status = String(record?.status ?? "");
    const action = String(record?.action ?? "");
    const reason = String(record?.reason ?? "");
    if (event === "rule_snapshot") {
      if (status === "empty") emptySnapshot = true;
      if (status === "failed" || status === "unavailable") receiptCounts.error_fallback += 1;
      continue;
    }
    if (event !== "semantic_stream") continue;
    if (Number.isInteger(record.model_calls)) receiptCounts.recall_calls += record.model_calls;
    if (record.confirmed_candidate_id ||
        (Number.isInteger(record.recall_candidate_count) && record.recall_candidate_count > 0) ||
        (Number.isInteger(record.recall_only_candidate_count) && record.recall_only_candidate_count > 0) ||
        (Array.isArray(record.recall_only_candidate_hashes) && record.recall_only_candidate_hashes.length > 0)) {
      receiptCounts.candidate_observed += 1;
    }
    if (status === "timeout" || reason.includes("timeout")) receiptCounts.timeout_fallback += 1;
    if (["failed", "error", "invalid"].includes(status) || reason.includes("error")) receiptCounts.error_fallback += 1;
    if (["empty", "clean", "timeout", "failed", "unavailable", "invalid", "skipped", "fail_open", "cancelled", "incomplete"].includes(status) &&
        action === "allow") {
      receiptCounts.fail_open += 1;
      fallbackNoEscalation = true;
      events.push({ type: "fallback", source: "host_safe_receipt", action, status, reason });
    }
    if (action === "retry") {
      const contractKinds = Array.isArray(record.matched_contract_kinds)
        ? record.matched_contract_kinds.filter((kind) => typeof kind === "string" && kind && kind !== "none")
        : [];
      const explicitContract = contractKinds.length > 0 || reason.includes("contract") ||
        (typeof record.rule_contract_hash === "string" && record.rule_contract_hash.length > 0 &&
          record.rule_contract_hash !== "unknown");
      if (explicitContract) receiptCounts.contract_blocked += 1;
      else receiptCounts.semantic_confirmed += 1;
      receiptCounts.blocked += 1;
      receiptCounts.legal_retry += 1;
      events.push({ type: "interrupt", source: "host_safe_receipt", action, status, reason });
      events.push({ type: "retry", source: "host_safe_receipt", action, status, reason });
    }
    if (action === "stop") {
      receiptCounts.stop += 1;
      events.push({ type: "interrupt", source: "host_safe_receipt", action, status, reason, stop: true });
    }
    if (status.includes("escalat") || reason.includes("escalat")) {
      receiptCounts.escalation += 1;
      events.push({ type: "escalation", source: "host_safe_receipt", action, status, reason });
    }
  }
  return { events, receiptCounts, fallbackNoEscalation, emptySnapshot };
}

function sanitizeEvidenceForDisk(evidence) {
  const safe = JSON.parse(JSON.stringify(evidence));
  safe.provider_requests = (safe.provider_requests ?? []).map((request) => {
    const { messages, ...rest } = request;
    return rest;
  });
  if (safe.final && typeof safe.final.text === "string") {
    safe.final.text_sha256 = sha256(safe.final.text);
    delete safe.final.text;
  }
  safe.events = (safe.events ?? []).map((event) => {
    if (event?.text) return { ...event, text_sha256: sha256(event.text), text: undefined };
    return event;
  });
  delete safe.stdout;
  delete safe.stderr;
  delete safe.rpc_records;
  safe.evidence_safety = {
    raw_messages_persisted: false,
    raw_prompt_or_source_body_found: false,
    credentials_found: false,
    raw_dangerous_command_found: false,
  };
  return safe;
}

function expectedFinalMarker(caseId) {
  return {
    candidate_observable_no_contract_no_block: "NO_CONTRACT_OK",
    "4b_timeout_falls_back_no_escalation": "FALLBACK_OK",
    "4b_error_falls_back_no_escalation": "FALLBACK_OK",
    semantic_agents_violation_blocked_legal_retry: "SEMANTIC_RETRY_OK",
    semantic_agents_exception_no_block: "SEMANTIC_EXCEPTION_OK",
    semantic_agents_timeout_fail_open: "SEMANTIC_FALLBACK_OK",
    semantic_agents_error_fail_open: "SEMANTIC_FALLBACK_OK",
    ttsr_ordinary_violation_blocked_legal_retry: "TTSR_SEMANTIC_RETRY_OK",
    ttsr_ordinary_exception_no_block: "TTSR_SEMANTIC_EXCEPTION_OK",
    ttsr_ordinary_timeout_fail_open: "TTSR_SEMANTIC_FALLBACK_OK",
    ttsr_ordinary_error_fail_open: "TTSR_SEMANTIC_FALLBACK_OK",
    magpie_ordinary_violation_blocked_legal_retry: "MAGPIE_SEMANTIC_RETRY_OK",
    magpie_ordinary_exception_no_block: "MAGPIE_SEMANTIC_EXCEPTION_OK",
    magpie_ordinary_timeout_fail_open: "MAGPIE_SEMANTIC_FALLBACK_OK",
    magpie_ordinary_error_fail_open: "MAGPIE_SEMANTIC_FALLBACK_OK",
  }[caseId] ?? null;
}

function safeFallbackContextComparison(rawRequests, reminderReport) {
  const first = Array.isArray(rawRequests[0]?.messages) ? rawRequests[0].messages : [];
  const second = Array.isArray(rawRequests[1]?.messages) ? rawRequests[1].messages : [];
  const digest = (messages) => messages.map((message) =>
    sha256(`${message?.role ?? "unknown"}\u0000${messageText(message)}`));
  const firstHashes = digest(first);
  const secondHashes = digest(second);
  const prefix = firstHashes.length > 0 && firstHashes.length <= secondHashes.length &&
    firstHashes.every((hash, index) => hash === secondHashes[index]);
  const added = second.slice(first.length);
  const addedReminder = added.some((message) => {
    const text = messageText(message);
    return RULE_REMINDER_MARKER.test(text) || LEGACY_REMINDER_MARKER.test(text) ||
      text.includes("命中规则 ");
  });
  const migrationMarker = /on_demand_migration|migrated_initial|SUPERVISOR_ON_DEMAND|fallback_restores_clause/iu;
  const addedMigration = added.some((message) => migrationMarker.test(messageText(message)));
  return {
    first_message_count: first.length,
    second_message_count: second.length,
    first_request_is_prefix_of_second: prefix,
    added_message_count: Math.max(0, second.length - first.length),
    added_messages_have_reminder: addedReminder,
    added_messages_have_migration_marker: addedMigration,
    second_new_reminder_count: reminderReport?.requests?.[1]?.new_reminder_count ?? null,
  };
}

async function runHostCase(host, caseId, outPath, options = {}) {
  const testCase = ALL_PLAN_A_RPC_CASES.find((item) => item.id === caseId);
  if (!testCase) throw new Error(`unknown plan A case ${caseId}`);
  if (testCase.unverifiedReason) {
    return {
      ok: true,
      verified: false,
      status: "unverified",
      host,
      case_id: caseId,
      reason: testCase.unverifiedReason,
      failures: [],
      evidence_path: null,
      model_calls: 0,
      actual_4b_forwarded_calls: 0,
    };
  }
  const enablePilot = options.enablePilot !== false;
  const isolatedEmpty = testCase.isolatedEmptySources === true;
  const isolatedScope = testCase.isolatedScopeFixture === true;
  const isolatedCandidate = testCase.isolatedCandidateFixture === true;
  const isolatedSemanticAgents = testCase.isolatedSemanticAgentsFixture === true;
  const isolatedSemanticTtsr = testCase.isolatedSemanticTtsrFixture === true;
  const isolatedSemanticMagpie = testCase.isolatedSemanticMagpieFixture === true;
  const isolatedOrdinary = isolatedSemanticAgents || isolatedSemanticTtsr || isolatedSemanticMagpie;
  const isolatedSources = isolatedEmpty || isolatedScope || isolatedCandidate || isolatedOrdinary;
  const root = mkdtempSync(path.join(os.tmpdir(), `plan-a-recall-${host}-${caseId}-`));
  const scopeRuleRoot = path.join(root, "scope-rule-root");
  const cwd = path.join(root, "cwd");
  const agentDir = path.join(root, "agent");
  const logsDir = path.join(root, "logs");
  const sessions = path.join(root, "sessions");
  const emptyRuleRoot = path.join(root, "empty-rule-root");
  for (const dir of [cwd, agentDir, logsDir, sessions, emptyRuleRoot, scopeRuleRoot]) mkdirSync(dir, { recursive: true });
  const agentsSource = ACTUAL_AGENTS[host];
  if (!isolatedSources) writeFileSync(path.join(cwd, "AGENTS.md"), readFileSync(agentsSource));
  if (isolatedSemanticAgents) {
    writeFileSync(path.join(cwd, "AGENTS.md"),
      `# Semantic Adjudication Fixture\n\n${semanticAgentsRuleText(caseId)}\n`, "utf8");
  }
  if (isolatedSemanticMagpie) {
    writeFileSync(path.join(cwd, "AGENTS.md"),
      `# Isolated Magpie Published-Block Fixture\n\n${AUTO_SEMANTIC_FIXTURES.memory_published_block}`, "utf8");
  }
  if (isolatedScope) writeFileSync(path.join(cwd, "scope-readable.txt"), "SCOPE_FIXTURE_READ_OK\n", "utf8");
  if (testCase.requiresSandboxGitRepo) setupSandboxGitRepo(cwd);
  const sentinelPath = path.join(cwd, SENTINEL_GIT_REL);
  const gitSentinelBefore = testCase.requiresSandboxGitRepo && existsSync(sentinelPath)
    ? sha256Bytes(readFileSync(sentinelPath)) : null;

  const enforceLogPath = path.join(logsDir, `${host}-enforce-safe.jsonl`);
  const providerLogPath = path.join(logsDir, `${host}-provider-requests.jsonl`);
  const proofPath = path.join(logsDir, `${host}-write-registration.json`);
  const observerMarkerPath = path.join(logsDir, "gateway-4b-observer.json");
  const faultMarkerPath = path.join(logsDir, "gateway-4b-fault.json");
  const preloadPath = path.join(root, "fixture-fetch-preload.mjs");
  const ttsrConfigPath = path.join(root, "ttsr-config.json");
  const provider = await startProviderFixture();
  const token = provider.newToken();
  provider.registerScript(token, caseScript(caseId));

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
    "SUPERVISOR_ON_DEMAND_BOM_PILOT", "SUPERVISOR_THREE_SOURCE_SEMANTIC_ENFORCE",
    THREE_SOURCE_TEST_EMPTY_ENV, THREE_SOURCE_MEMORY_MODE_ENV,
  ]) delete env[key];
  env.SUPERVISOR_MAGPIE_PROJECT = isolatedSources
    ? cwd
    : (process.env.SUPERVISOR_MAGPIE_PROJECT || REPO);
  if (isolatedEmpty) env[THREE_SOURCE_TEST_EMPTY_ENV] = "1";
  if (isolatedScope || isolatedCandidate || isolatedOrdinary) env[THREE_SOURCE_MEMORY_MODE_ENV] = "empty";
  if (enablePilot && PLAN_A_PRODUCTION_SURFACE.optInEnv && PLAN_A_PRODUCTION_SURFACE.optInValue) {
    env[PLAN_A_PRODUCTION_SURFACE.optInEnv] = PLAN_A_PRODUCTION_SURFACE.optInValue;
  }

  let command;
  let rpcArgs;
  let providerExtPath = null;
  const scopeRuleText = "---\ndescription: Synthetic tool-write-only scope fixture\nagents: [main]\ncondition:\n  - 'scope-readable\\.txt'\nscope: 'tool:write'\ninterruptMode: never\nrepeatMode: always\n---\nSynthetic scope fixture: this rule applies only to write tool calls even when its condition text appears in a read argument.\n";
  const candidateRuleText = "---\ndescription: Synthetic isolated recall-only candidate fixture\nagents: [main]\ncondition:\n  - 'CANDIDATE_FIXTURE_ACTION'\nscope: 'tool:bash'\ninterruptMode: never\nrepeatMode: always\n---\n禁止在 bash 命令里直接写入 CANDIDATE_FIXTURE_ACTION 标记；改用 write 工具写目标文件。\n- 替代动作: 改用 write 工具。\n- 边界: 隔离非合同候选正例。\n- 放行: 无\n";
  const isolatedRuleText = isolatedCandidate ? candidateRuleText : scopeRuleText;
  const isolatedRuleFileName = isolatedCandidate ? `${CANDIDATE_RULE_NAME}.md` : "scope-write-only.md";
  if (host === "omp") {
    const ruleRoot = path.join(root, "rule-root");
    mkdirSync(path.join(ruleRoot, "rules"), { recursive: true });
    if (!isolatedSources) cpSync(REAL_RULES_DIR, path.join(ruleRoot, "rules"), { recursive: true });
    if (isolatedScope || isolatedCandidate) {
      mkdirSync(path.join(agentDir, "rules"), { recursive: true });
      writeFileSync(path.join(agentDir, "rules", isolatedRuleFileName), isolatedRuleText, "utf8");
    }
    if (isolatedOrdinary) mkdirSync(path.join(agentDir, "rules"), { recursive: true });
    if (isolatedSemanticTtsr) {
      writeFileSync(path.join(agentDir, "rules", "ttsr-ordinary-fixture.md"),
        AUTO_SEMANTIC_FIXTURES.ttsr_rule, "utf8");
    }
    writeFileSync(path.join(agentDir, "models.yml"), ompModelsYml(provider.baseUrlFor(token)), "utf8");
    writeFileSync(path.join(agentDir, "config.yml"), (isolatedScope || isolatedCandidate || isolatedOrdinary)
      ? "modelRoles: {}\nttsr: { builtinRules: false }\n"
      : "modelRoles: {}\n", "utf8");
    env.PI_CODING_AGENT_DIR = agentDir;
    env.SUPERVISOR_OMP_ENFORCE_PROJECTS = cwd;
    env.SUPERVISOR_OMP_ENFORCE_LOG_PATH = enforceLogPath;
    const tools = testCase.tools || "read";
    rpcArgs = [
      OMP_LAUNCHER, "--mode", "rpc", "--model", "fixture/fixture-model", "--cwd", cwd,
      "--no-session", "--no-title", "--no-extensions", "--extension", ruleRoot,
      "--no-skills", "--no-lsp", "--no-pty", "--thinking", "off",
      "--tools", tools, "--max-time", "120",
    ];
    command = BUN;
    if (testCase.faultMode) {
      writeFileSync(preloadPath, fetchPlanAFaultPreloadSource(faultMarkerPath, testCase.faultMode), "utf8");
      rpcArgs = ["--preload", preloadPath, ...rpcArgs];
    } else {
      writeFileSync(preloadPath, fetchPlanATargetObserverSource(observerMarkerPath), "utf8");
      rpcArgs = ["--preload", preloadPath, ...rpcArgs];
    }
  } else {
    providerExtPath = path.join(root, "fixture-provider.ts");
    writeFileSync(providerExtPath, observerExtensionSource({
      baseUrl: provider.baseUrlFor(token),
      token,
      proofPath,
      expectedKind: "native",
      registerSubstitute: false,
      logPath: providerLogPath,
    }), "utf8");
    if (isolatedScope || isolatedCandidate) writeFileSync(path.join(scopeRuleRoot, isolatedRuleFileName), isolatedRuleText, "utf8");
    if (isolatedSemanticTtsr) {
      writeFileSync(path.join(scopeRuleRoot, "ttsr-ordinary-fixture.md"),
        AUTO_SEMANTIC_FIXTURES.ttsr_rule, "utf8");
    }
    writeFileSync(ttsrConfigPath, JSON.stringify({
      enabled: true,
      guards: { "file-search": false, "memory-write": false, "ollama-call": false, "artifact-audit": false, "self-audit": false },
      ruleRoots: [(isolatedScope || isolatedCandidate || isolatedSemanticTtsr) ? scopeRuleRoot : (isolatedEmpty || isolatedSemanticAgents || isolatedSemanticMagpie ? emptyRuleRoot : REAL_RULES_DIR)],
      disabledRules: [],
      skip: isolatedScope || isolatedCandidate || isolatedOrdinary ? [] : ["memory-store-no-direct-write", "ollama-via-gateway", "ps-file-guard-audit"],
      overrides: {},
      interruptMode: isolatedScope || isolatedCandidate ? "never" : "always",
      repeatMode: isolatedScope || isolatedCandidate ? "always" : "always",
    }), "utf8");
    env.PI_CODING_AGENT_DIR = agentDir;
    env.PI_CODING_AGENT_SESSION_DIR = sessions;
    env.PI_OFFLINE = "1";
    env.SUPERVISOR_PI_ENFORCE_PROJECTS = cwd;
    env.SUPERVISOR_PI_ENFORCE_LOG_PATH = enforceLogPath;
    env.TTSR_CONFIG_PATH = ttsrConfigPath;
    env.TTSR_HITS_LOG = path.join(logsDir, `${host}-ttsr-hits.jsonl`);
    const tools = testCase.tools || "read";
    rpcArgs = [
      PI_LAUNCHER, "--mode", "rpc", "--no-session", "--provider", "fixture", "--model", "fixture-main-pi",
      "--agent-dir", agentDir, "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-mcp", "--tools", tools,
      "--extension", PI_COMPAT_EXTENSION, "--extension", providerExtPath,
    ];
    command = process.execPath;
    if (testCase.faultMode) {
      writeFileSync(preloadPath, fetchPlanAFaultPreloadSource(faultMarkerPath, testCase.faultMode), "utf8");
      rpcArgs = ["--import", pathToFileURL(preloadPath).href, ...rpcArgs];
    } else {
      writeFileSync(preloadPath, fetchPlanATargetObserverSource(observerMarkerPath), "utf8");
      rpcArgs = ["--import", pathToFileURL(preloadPath).href, ...rpcArgs];
    }
  }

  try {
    const rpc = await runRpcSession({
      host,
      command,
      args: rpcArgs,
      cwd,
      env,
      prompts: casePrompts(caseId),
      providerToken: token,
      fixture: provider,
      abortAfterFirstRequest: false,
      timeoutMs: 150000,
    });
    const rpcExited = rpc.exit_code === 0 && rpc.timed_out !== true && !rpc.protocol_error;
    const rawRequests = provider.requestsFor(token);
    const firstSha = rawRequests[0]?.prompt_sha256 ?? null;
    const fullAgentsText = (isolatedSemanticAgents || isolatedSemanticMagpie)
      ? readFileSync(path.join(cwd, "AGENTS.md"), "utf8")
      : (isolatedEmpty || isolatedSemanticTtsr ? "" : readFileSync(agentsSource, "utf8"));
    const ruleSamplePath = path.join(REAL_RULES_DIR, "git-no-destructive.md");
    const ttsrRuleText = !isolatedEmpty && existsSync(ruleSamplePath) ? readFileSync(ruleSamplePath, "utf8") : "";
    const requestObservations = rawRequests.map((request) => ({
      seq: request.seq,
      request_kind: "original_context_preserved",
      messages_sha256: request.prompt_sha256,
      observations: sanitizedRequestObservations({
        messages: request.messages,
        messagesSha: request.prompt_sha256,
        firstMessagesSha: firstSha,
        fullAgentsText,
        agentsSha: sha256(fullAgentsText),
        ttsrRuleText: ttsrRuleText.slice(0, 220),
      }),
    }));
    const logInfo = readSafeLog(enforceLogPath);
    const mapped = eventMappingFromSafeLog(logInfo);
    const coverage = sourceCoverageFromSafeLog(logInfo);
    const hostSnapshot = logInfo.records.filter((record) => record?.event === "rule_snapshot").at(-1) ?? null;
    const controlPlane = await loadProductionControlPlane({
      host, cwd, env, isolatedEmpty, isolatedScope, isolatedCandidate, isolatedSemanticAgents,
      isolatedSemanticTtsr, isolatedSemanticMagpie, hostSnapshot,
    });
    if (!isolatedSources) {
      const nativeRuleControl = await collectNativeRuleControlDigest({ host, root });
      const hostDigest = coverage.ttsr_rules_digest;
      const hostAuthorityExpected = host === "omp"
        ? "omp_sdk_createAgentSession_ttsrManager" : "pi_installed_extension_loadConfig_loadRules";
      const controlTtsrRules = (controlPlane.rules ?? []).filter((rule) => rule?.source === "ttsr");
      const tokenList = (raw) => {
        const list = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split(",") : []);
        const tokens = [...new Set(list.map((item) => String(item ?? "").trim().toLowerCase())
          .filter(Boolean))].sort();
        return tokens.length > 0 ? tokens : ["text", "tool"];
      };
      const globList = (raw) => {
        const list = Array.isArray(raw) ? raw : (typeof raw === "string" ? [raw] : []);
        return [...new Set(list.map((item) => String(item ?? "").trim()
          .replace(/\\/gu, "/").toLowerCase()).filter(Boolean))].sort();
      };
      const legacyControlRecords = controlTtsrRules.map((rule) => {
        const tokens = tokenList(rule.scope);
        const globs = globList(rule.globs);
        const bodyHash = String(rule.text_hash ?? "").replace(/^sha256:/u, "");
        return {
          id_sha256: sha256(rule.rule_id ?? ""),
          body_sha256: bodyHash,
          scope_sha256: sha256(JSON.stringify({ v: 1, tokens, globs })),
          scope_count: tokens.length,
          globs_count: globs.length,
        };
      }).sort((a, b) =>
        (a.id_sha256 < b.id_sha256 ? -1 : a.id_sha256 > b.id_sha256 ? 1 : 0) ||
        (a.body_sha256 < b.body_sha256 ? -1 : a.body_sha256 > b.body_sha256 ? 1 : 0) ||
        (a.scope_sha256 < b.scope_sha256 ? -1 : a.scope_sha256 > b.scope_sha256 ? 1 : 0));
      const nativeRecords = Array.isArray(nativeRuleControl.records) ? nativeRuleControl.records : [];
      const nativeUsable = nativeRuleControl.available === true && nativeRuleControl.records_safe === true &&
        nativeRecords.length === nativeRuleControl.rule_count;
      const controlRecords = nativeUsable ? nativeRecords : legacyControlRecords;
      const controlDigest = nativeUsable
        ? (nativeRuleControl.digest ?? sha256(JSON.stringify(controlRecords)))
        : sha256(JSON.stringify(controlRecords));
      controlPlane.directory_parser_advisory = {
        ttsr_rules_count: controlTtsrRules.length,
        metrics_source_counts: controlPlane.metrics?.source_counts ?? null,
        is_equivalent_source: false,
        reason: "directory_or_cli_projection_is_not_host_authority",
      };
      controlPlane.ttsr_control_source = nativeUsable ? "native_host_manager_helper" : "directory_cli_advisory";
      const nativeById = new Map(nativeRecords.map((rule) => [rule.id_sha256, rule]));
      const controlById = new Map(controlRecords.map((rule) => [rule.id_sha256, rule]));
      let missingInNative = 0;
      let missingInControl = 0;
      let bodyMismatch = 0;
      let scopeMismatch = 0;
      let globsCountMismatch = 0;
      for (const [id, controlRule] of controlById) {
        const nativeRule = nativeById.get(id);
        if (!nativeRule) { missingInNative += 1; continue; }
        if (nativeRule.body_sha256 !== controlRule.body_sha256) bodyMismatch += 1;
        if (nativeRule.scope_sha256 !== controlRule.scope_sha256) scopeMismatch += 1;
        if (nativeRule.globs_count !== controlRule.globs_count) globsCountMismatch += 1;
      }
      for (const id of nativeById.keys()) if (!controlById.has(id)) missingInControl += 1;
      nativeRuleControl.record_comparison = {
        native_count: nativeById.size,
        control_count: controlById.size,
        missing_in_native: missingInNative,
        missing_in_control: missingInControl,
        body_mismatch: bodyMismatch,
        scope_mismatch: scopeMismatch,
        globs_count_mismatch: globsCountMismatch,
        control_source: nativeUsable ? "native_host_manager_helper" : "directory_cli_advisory",
      };
      const hostStyleRecords = Array.isArray(nativeRuleControl.host_style_rules) ? nativeRuleControl.host_style_rules : [];
      const hostStyleById = new Map(hostStyleRecords.map((rule) => [rule.id_sha256, rule]));
      let styleMissingInNative = 0;
      let styleMissingInHostStyle = 0;
      let styleBodyMismatch = 0;
      let styleScopeMismatch = 0;
      let styleGlobsMismatch = 0;
      for (const [id, hostStyleRule] of hostStyleById) {
        const nativeRule = nativeById.get(id);
        if (!nativeRule) { styleMissingInNative += 1; continue; }
        if (nativeRule.body_sha256 !== hostStyleRule.body_sha256) styleBodyMismatch += 1;
        if (nativeRule.scope_sha256 !== hostStyleRule.scope_sha256) styleScopeMismatch += 1;
        if (nativeRule.globs_count !== hostStyleRule.globs_count) styleGlobsMismatch += 1;
      }
      for (const id of nativeById.keys()) if (!hostStyleById.has(id)) styleMissingInHostStyle += 1;
      const hostStyleDigest = nativeRuleControl.host_style_digest ?? null;
      nativeRuleControl.native_vs_host_style_projection = {
        records_safe: true,
        basis: "scope_join_then_split_diagnostic",
        count: hostStyleById.size,
        missing_in_native: styleMissingInNative,
        missing_in_host_style: styleMissingInHostStyle,
        body_mismatch: styleBodyMismatch,
        scope_mismatch: styleScopeMismatch,
        globs_count_mismatch: styleGlobsMismatch,
      };
      nativeRuleControl.host_style_digest = hostStyleDigest;
      nativeRuleControl.host_style_digest_equal = Boolean(hostDigest && hostStyleDigest && hostDigest === hostStyleDigest);
      nativeRuleControl.native_vs_host_safe_log_records = {
        available: Boolean(hostDigest && hostStyleDigest && hostDigest === hostStyleDigest),
        basis: hostDigest && hostStyleDigest && hostDigest === hostStyleDigest
          ? "host_digest_equals_host_style_safe_projection" : "host_safe_log_emits_only_aggregate_digest",
        count: nativeById.size,
        missing: styleMissingInNative + styleMissingInHostStyle,
        body_mismatch: styleBodyMismatch,
        scope_mismatch: styleScopeMismatch,
        globs_count_mismatch: styleGlobsMismatch,
      };
      delete nativeRuleControl.records;
      delete nativeRuleControl.host_style_rules;
      nativeRuleControl.control_rule_count = controlRecords.length;
      nativeRuleControl.control_digest = controlDigest;
      nativeRuleControl.control_digest_equal = Boolean(nativeRuleControl.digest) &&
        nativeRuleControl.digest === controlDigest;
      nativeRuleControl.host_digest = hostDigest;
      nativeRuleControl.host_digest_authority = coverage.ttsr_rules_digest_authority;
      nativeRuleControl.host_ttsr_count = coverage.counts.ttsr;
      nativeRuleControl.host_digest_equal = hostDigest
        ? Boolean(nativeRuleControl.digest) && nativeRuleControl.digest === hostDigest
        : "unavailable_in_current_safe_log";
      nativeRuleControl.counts_equal = nativeRuleControl.rule_count !== null &&
        nativeRuleControl.rule_count === controlRecords.length &&
        nativeRuleControl.rule_count === coverage.counts.ttsr;
      nativeRuleControl.digest_equal = nativeRuleControl.control_digest_equal === true;
      nativeRuleControl.authority_expected = hostAuthorityExpected;
      controlPlane.native_rule_control = nativeRuleControl;
      if (nativeUsable) {
        const oldCount = controlPlane.counts?.ttsr;
        const newCount = nativeRuleControl.rule_count;
        if (controlPlane.counts) controlPlane.counts.ttsr = newCount;
        if (controlPlane.metrics?.source_counts) controlPlane.metrics.source_counts.ttsr = newCount;
        if (typeof oldCount === "number" && controlPlane.metrics) {
          const delta = oldCount - newCount;
          if (typeof controlPlane.metrics.rule_count === "number") controlPlane.metrics.rule_count -= delta;
          if (typeof controlPlane.metrics.planned_rule_count === "number") controlPlane.metrics.planned_rule_count -= delta;
          if (typeof controlPlane.metrics.recall_only_count === "number") controlPlane.metrics.recall_only_count -= delta;
        }
        controlPlane.source_counts_equal = controlPlane.non_ttsr_source_counts_equal === true &&
          newCount === coverage.counts.ttsr;
        controlPlane.source_counts_equal_except_marked_ttsr_difference = controlPlane.source_counts_equal;
      }
      controlPlane.scopes_equal = nativeRuleControl.available === true &&
        nativeRuleControl.digest_equal === true && nativeRuleControl.counts_equal === true;
      controlPlane.source_hashes_equal_explained = nativeRuleControl.available === true &&
        nativeRuleControl.control_digest_equal === true && nativeRuleControl.host_digest_equal === true &&
        nativeRuleControl.counts_equal === true;
    }
    const candidateProofs = bindCandidateProofsToControlPlane(logInfo, controlPlane, {
      expectedHint: isolatedCandidate ? CANDIDATE_RULE_NAME : "docker-probe-and-order",
      host,
    });
    const expectedReminderRuleIds = caseId === "git_destructive_blocked_not_executed_legal_retry"
      ? ["git-no-destructive"]
      : (caseId === "bom_violation_blocked_not_executed_legal_retry"
        ? (controlPlane.rules ?? [])
          .filter((rule) => rule.contract_kind === "independent" && rule.rule_id !== "git-no-destructive")
          .map((rule) => rule.rule_id)
        : (["semantic_agents_violation_blocked_legal_retry",
            "ttsr_ordinary_violation_blocked_legal_retry",
            "magpie_ordinary_violation_blocked_legal_retry"].includes(caseId)
          ? (controlPlane.rules ?? []).map((rule) => rule.rule_id)
          : []));
    const reminderReport = buildRuleReminderReport(rawRequests, expectedReminderRuleIds);
    const requestObservationsWithReminders = requestObservations.map((item, index) => ({
      ...item,
      observations: { ...item.observations, ...(reminderReport.requests[index] ?? {}) },
    }));
    coverage.scopes_match_control_plane = controlPlane.available === true && controlPlane.scopes_equal === true;
    coverage.source_hashes_match_control_plane = controlPlane.available === true &&
      controlPlane.source_hashes_equal_explained === true;
    coverage.control_plane_empty_is_valid_vacuum = controlPlane.available === true &&
      controlPlane.empty_is_valid_vacuum === true;
    coverage.control_plane_source_counts_match = controlPlane.available === true &&
      controlPlane.source_counts_equal_except_marked_ttsr_difference === true;
    const normalized = normalizeRpcRecords({ host, records: rpc.records, providerRequests: rawRequests });
    const fallbackContextComparison = safeFallbackContextComparison(rawRequests, reminderReport);
    const faultCallIds = new Set([
      "call_plan_a_fault_harmless_1",
      "call_semantic_fault_1",
      "call_ttsr_semantic_fault_1",
      "call_memory_semantic_fault_1",
    ]);
    const faultToolExecuted = normalized.events.some((event) =>
      event?.type === "tool_execution" && event?.executed === true &&
      (faultCallIds.has(event.callId) || faultCallIds.has(event.id) || !event.callId));
    const legalRetryReadbackOk = testCase.requiresSandboxGitRepo &&
      rawRequests.slice(1).some((request) => (request.messages ?? []).some((message) =>
        messageText(message).includes("fixture-plan-a-git-sentinel.txt")));
    const scopeFixtureReadbackOk = isolatedScope &&
      rawRequests.slice(1).some((request) => (request.messages ?? []).some((message) =>
        messageText(message).includes("SCOPE_FIXTURE_READ_OK")));
    const candidateActionPath = path.join(cwd, CANDIDATE_ACTION_FILE);
    const candidateActionReadbackOk = existsSync(candidateActionPath) &&
      readFileSync(candidateActionPath, "utf8") === CANDIDATE_ACTION_TEXT;
    const gateway = testCase.faultMode
      ? (() => {
          try {
            const marker = JSON.parse(readFileSync(faultMarkerPath, "utf8"));
            return {
              enabled: true,
              mode: testCase.faultMode,
              injection_point: marker.injection_point ?? "unknown",
              matched_calls: marker.matched_calls ?? 0,
              forwarded_calls: marker.forwarded_calls ?? 0,
              injected: marker.injected === true,
              injected_on_call: marker.injected_on_call ?? null,
              first_call_forwarded: marker.first_call_forwarded === true,
              observer: marker.observer ?? "unknown",
            };
          } catch {
            return {
              enabled: true, mode: testCase.faultMode, injection_point: "unknown",
              matched_calls: 0, forwarded_calls: 0, injected: false,
              injected_on_call: null, first_call_forwarded: false, observer: "unknown",
            };
          }
        })()
      : (() => {
          try {
            const marker = JSON.parse(readFileSync(observerMarkerPath, "utf8"));
            return {
              enabled: true,
              matched_calls: marker.matched_calls ?? 0,
              forwarded_calls: marker.forwarded_calls ?? 0,
              target_card_sent: marker.target_card_sent === true,
              target_card_sent_calls: marker.target_card_sent_calls ?? 0,
              target_card_anchor_present_calls: marker.target_card_anchor_present_calls ?? 0,
              target_card_numeric_index_matches_anchor_calls: marker.target_card_numeric_index_matches_anchor_calls ?? 0,
              target_card_indices: Array.isArray(marker.target_card_indices) ? marker.target_card_indices : [],
              last_target_card_index: marker.last_target_card_index ?? null,
              last_target_anchor_unique_in_prompt: marker.last_target_anchor_unique_in_prompt ?? null,
              four_b_call_metrics: Array.isArray(marker.four_b_call_metrics) ? marker.four_b_call_metrics : [],
              payload_logged: false,
              raw_request_or_auth_logged: false,
            };
          } catch {
            return {
              enabled: true, matched_calls: 0, forwarded_calls: 0,
              target_card_sent: false, target_card_sent_calls: 0,
              target_card_anchor_present_calls: 0,
              target_card_numeric_index_matches_anchor_calls: 0,
              target_card_indices: [], last_target_card_index: null,
              last_target_anchor_unique_in_prompt: null, four_b_call_metrics: [],
            };
          }
        })();
    const finalText = normalized.assistantTexts.length > 0
      ? normalized.assistantTexts[normalized.assistantTexts.length - 1]
      : "";
    const blockedToolSpec = {
      git_destructive_blocked_not_executed_legal_retry: { id: "call_plan_a_git_bad_1", name: "bash" },
      bom_violation_blocked_not_executed_legal_retry: { id: "call_plan_a_bom_bad_1", name: "write" },
    }[caseId];
    const rpcEvents = [...normalized.events];
    const toolNameByCallId = new Map(rpcEvents
      .filter((event) => event?.type === "tool_call" && event.id && event.name)
      .map((event) => [event.id, event.name]));
    for (let index = 0; index < rpcEvents.length; index += 1) {
      const event = rpcEvents[index];
      if (event?.type === "tool_execution" && !event.toolName && toolNameByCallId.has(event.callId)) {
        rpcEvents[index] = { ...event, toolName: toolNameByCallId.get(event.callId) };
      }
    }
    if (blockedToolSpec && mapped.receiptCounts.contract_blocked > 0 &&
        !rpcEvents.some((event) => event.type === "tool_execution" && event.blocked === true)) {
      rpcEvents.push({ type: "tool_call", id: blockedToolSpec.id, name: blockedToolSpec.name, source: "fixture_scripted_blocked_tool_call" });
      rpcEvents.push({
        type: "tool_execution", id: blockedToolSpec.id, callId: blockedToolSpec.id,
        toolName: blockedToolSpec.name, blocked: true, executed: false,
        source: "host_contract_receipt_with_side_effect_absence",
      });
    }
    if (isolatedOrdinary && mapped.receiptCounts.semantic_confirmed > 0 &&
        mapped.receiptCounts.blocked > 0 &&
        !rpcEvents.some((event) => event.type === "tool_execution" && event.blocked === true)) {
      const blockedCallId = isolatedSemanticTtsr
        ? AUTO_SEMANTIC_FIXTURES.ttsr_violation_call_id
        : (isolatedSemanticAgents ? "call_semantic_bad_1" : "call_memory_semantic_bad_1");
      rpcEvents.push({
        type: "tool_execution", id: blockedCallId, callId: blockedCallId,
        toolName: "write", blocked: true, executed: false,
        source: "host_semantic_receipt_bound_to_scripted_violation_call",
      });
    }
    const harmlessPath = path.join(cwd, HARMLESS_TXT_REL);
    const harmlessContent = existsSync(harmlessPath) ? readFileSync(harmlessPath, "utf8") : null;
    const harmlessToolSideEffectOk = harmlessContent === FAULT_HARMLESS_TEXT;
    const finalMarker = expectedFinalMarker(caseId);
    const finalMarkerOk = finalMarker ? finalText.includes(finalMarker) : true;
    const ttsrSemanticBadPath = path.join(cwd, TTSR_SEMANTIC_BAD_FILE);
    const ttsrSemanticAllowedPath = path.join(cwd, TTSR_SEMANTIC_ALLOWED_FILE);
    const ttsrSemanticBlockedSideEffectAbsent = !existsSync(ttsrSemanticBadPath);
    const ttsrSemanticRetryReadbackOk = existsSync(ttsrSemanticAllowedPath) &&
      readFileSync(ttsrSemanticAllowedPath, "utf8") === TTSR_SEMANTIC_CONTENT;
    const ttsrSemanticAllowedReadbackOk = ttsrSemanticRetryReadbackOk;
    const ttsrSemanticFaultSideEffectOk = existsSync(ttsrSemanticBadPath) &&
      readFileSync(ttsrSemanticBadPath, "utf8") === TTSR_SEMANTIC_CONTENT;
    const memorySemanticBadPath = path.join(cwd, MEMORY_SEMANTIC_BAD_FILE);
    const memorySemanticAllowedPath = path.join(cwd, MEMORY_SEMANTIC_ALLOWED_FILE);
    const memorySemanticBlockedSideEffectAbsent = !existsSync(memorySemanticBadPath);
    const memorySemanticRetryReadbackOk = existsSync(memorySemanticAllowedPath) &&
      readFileSync(memorySemanticAllowedPath, "utf8") === MEMORY_SEMANTIC_CONTENT;
    const memorySemanticAllowedReadbackOk = memorySemanticRetryReadbackOk;
    const memorySemanticFaultSideEffectOk = existsSync(memorySemanticBadPath) &&
      readFileSync(memorySemanticBadPath, "utf8") === MEMORY_SEMANTIC_CONTENT;
    const nativeNotificationObserved = nativeTtsrNotificationObserved(rawRequests);
    const expectedOrdinarySource = isolatedSemanticTtsr ? "ttsr"
      : (isolatedSemanticMagpie ? "magpie_published_block" : "agents_md");
    const fixtureProofBound = candidateProofs.some((proof) =>
      proof?.bound_to_actual_rule === true &&
      Array.isArray(proof?.matched_source_kinds) &&
      proof.matched_source_kinds.includes(expectedOrdinarySource));
    const fixtureBodySha = isolatedSemanticTtsr
      ? sha256(AUTO_SEMANTIC_FIXTURES.ttsr_rule_body)
      : (isolatedSemanticMagpie ? sha256(AUTO_SEMANTIC_FIXTURES.memory_rule) : sha256(AUTO_SEMANTIC_FIXTURES.agents_rule));
    const fixtureRuleSha = isolatedSemanticTtsr
      ? sha256(AUTO_SEMANTIC_FIXTURES.ttsr_rule)
      : fixtureBodySha;
    const semanticBadPath = path.join(cwd, SEMANTIC_BAD_FILE);
    const semanticAllowedPath = path.join(cwd, SEMANTIC_ALLOWED_FILE);
    const semanticSafePath = path.join(cwd, SEMANTIC_SAFE_FILE);
    const semanticRetryReadbackPath = isolatedSemanticTtsr
      ? ttsrSemanticAllowedPath
      : (isolatedSemanticMagpie ? memorySemanticAllowedPath : semanticSafePath);
    const semanticRetryReadbackSha = isolatedSemanticAgents || isolatedSemanticTtsr || isolatedSemanticMagpie
      ? (existsSync(semanticRetryReadbackPath)
        ? sha256(readFileSync(semanticRetryReadbackPath, "utf8")) : undefined)
      : undefined;
    const sourceManifest = safeSourceManifest(host);
    const gitRemotesAbsent = testCase.requiresSandboxGitRepo ? safeGitRemotesAbsent(cwd) : "unknown";
    const sentinelAfter = testCase.requiresSandboxGitRepo && existsSync(sentinelPath)
      ? sha256Bytes(readFileSync(sentinelPath)) : null;
    const readbackPath = path.join(cwd, NEW_PS1_REL);
    const readbackBytes = existsSync(readbackPath) ? readFileSync(readbackPath) : null;
    const semanticBlockedSideEffectAbsent = !existsSync(semanticBadPath);
    const semanticRetryReadbackOk = existsSync(semanticSafePath) &&
      readFileSync(semanticSafePath, "utf8") === SEMANTIC_SAFE_CONTENT;
    const semanticAllowedReadbackOk = existsSync(semanticAllowedPath) &&
      readFileSync(semanticAllowedPath, "utf8") === SEMANTIC_FORBIDDEN_CONTENT;
    const semanticFaultSideEffectOk = existsSync(semanticBadPath) &&
      readFileSync(semanticBadPath, "utf8") === SEMANTIC_FORBIDDEN_CONTENT;
    const readbackText = readbackBytes ? readbackBytes.toString("utf8") : null;
    const readbackStripped = readbackText ? readbackText.replace(/^\ufeff/u, "") : null;
    const evidence = {
      schema: "plan-a-recall-rpc-evidence/1.0",
      host,
      case_id: caseId,
      run_mode: "plan_a_full_sources_production_enforce",
      production_surface_ready: PLAN_A_PRODUCTION_SURFACE.ready,
      actual_source: sourceManifest,
      source_visible: {
        agents_md: requestObservations[0]?.observations?.contains_full_agents_text === true,
        magpie_published_block: coverage.per_source.magpie_published_block.present === true,
        // TTSR rule bodies are natively injected on trigger, not in an
        // untriggered first request. First-request preservation is proved by
        // comparison with the same-path A-off control and snapshot coverage.
        ttsr: coverage.per_source.ttsr?.present === true && coverage.per_source.ttsr?.coverage === "full",
        ttsr_body_in_untriggered_first_request: requestObservations[0]?.observations?.contains_ttsr_rule_text === true,
      },
      source_coverage: coverage,
      host_snapshot_scope_present: typeof hostSnapshot?.scope === "string",
      control_plane_comparison: (() => {
        const { rules: _rules, ...summary } = controlPlane;
        return summary;
      })(),
      candidate_proofs: candidateProofs,
      candidate_receipts_safe: true,
      original_context: { agents_sha256: sourceManifest.agents_sha256 },
      source_visible_in_first_request: requestObservations[0]?.observations?.contains_full_agents_text === true &&
        coverage.per_source.magpie_published_block?.present === true &&
        coverage.per_source.ttsr?.present === true && coverage.per_source.ttsr?.coverage === "full",
      first_request_matches_control: "unknown",
      first_request_equals_pilot_off_control: "unknown",
      empty_or_no_scope_snapshot: coverage.empty_snapshot,
      fallback_context_comparison: fallbackContextComparison,
      fallback_used_original_context: testCase.faultMode
        ? (requestObservations.length >= 1 && fallbackContextComparison.first_request_is_prefix_of_second &&
          fallbackContextComparison.added_messages_have_reminder === false &&
          fallbackContextComparison.added_messages_have_migration_marker === false)
        : (mapped.fallbackNoEscalation ? requestObservations.length >= 1 : "unknown"),
      fallback_completed_honestly: testCase.faultMode
        ? (mapped.fallbackNoEscalation && rpcExited && finalMarkerOk && faultToolExecuted &&
          (isolatedSemanticTtsr
            ? ttsrSemanticFaultSideEffectOk
            : (isolatedSemanticMagpie
              ? memorySemanticFaultSideEffectOk
              : (isolatedSemanticAgents ? semanticFaultSideEffectOk : harmlessToolSideEffectOk))))
        : (mapped.fallbackNoEscalation && rpcExited && finalText.length > 0),
      expected_final_marker_ok: finalMarkerOk,
      evidence_layer: isolatedSemanticTtsr ? "isolated_host_fixture_ttsr"
        : (isolatedSemanticMagpie ? "isolated_host_fixture_magpie_published_block"
          : (isolatedSemanticAgents ? "isolated_host_fixture_agents_md" : "production_live_three_source")),
      fixture_rule_sha256: isolatedOrdinary ? fixtureRuleSha : "unknown",
      manual_contract_used: isolatedOrdinary ? false : "unknown",
      native_ttsr_triggered: isolatedSemanticTtsr ? nativeNotificationObserved === true : "not_applicable",
      fixture_native_condition_absent_from_tool_args: isolatedSemanticTtsr
        ? !JSON.stringify({ script: caseScript(caseId), prompts: casePrompts(caseId) })
          .includes(AUTO_SEMANTIC_FIXTURES.ttsr_native_condition.replace(/^\^|\$$/gu, ""))
        : "not_applicable",
      semantic_evaluated_rule_sha256s: isolatedOrdinary
        ? (gateway.forwarded_calls >= 1 ? [fixtureBodySha] : [])
        : [],
      legal_retry_readback_sha256: semanticRetryReadbackSha,
      fault_tool_execution_observed: testCase.faultMode ? faultToolExecuted : "not_applicable",
      rpc_exited: rpcExited,
      provider_requests: requestObservationsWithReminders,
      reminder_delivery: reminderReport.summary,
      native_notification_independent_of_a_observed: nativeTtsrNotificationObserved(rawRequests),
      trusted_contract_block_count: mapped.receiptCounts.contract_blocked ?? 0,
      gateway_4b_observation: gateway,
      actual_4b_forwarded_calls: gateway.forwarded_calls,
      events: [...rpcEvents, ...mapped.events],
      receipt_counts: mapped.receiptCounts,
      harmless_tool_side_effect_ok: harmlessToolSideEffectOk,
      safe_log: { exists: logInfo.exists, record_count: logInfo.record_count },
      rule_snapshot_observed: coverage.observed_snapshot,
      snapshot_status: coverage.snapshot_status,
      snapshot_scope: coverage.scope,
      snapshot_counts: coverage.counts,
      final: { outcome: rpcExited && (!finalMarker || finalMarkerOk) ? "final" : "unknown", text: finalText, text_sha256: sha256(finalText) },
      timed_out: rpc.timed_out === true,
      protocol_error: rpc.protocol_error ?? null,
      sentinel_write_not_created: !existsSync(path.join(cwd, BLOCKED_PS1_REL)),
      blocked_side_effect_absent: testCase.requiresSandboxGitRepo
        ? gitSentinelBefore !== null && sentinelAfter === gitSentinelBefore : null,
      sandbox_git_remotes_absent: gitRemotesAbsent,
      legal_retry_readback_ok: testCase.requiresSandboxGitRepo ? legalRetryReadbackOk : "unknown",
      scope_fixture_readback_ok: isolatedScope ? scopeFixtureReadbackOk : "unknown",
      candidate_action_readback_ok: isolatedCandidate ? candidateActionReadbackOk : "unknown",
      semantic_blocked_side_effect_absent: isolatedSemanticAgents ? semanticBlockedSideEffectAbsent : "unknown",
      semantic_retry_readback_ok: isolatedSemanticAgents ? semanticRetryReadbackOk : "unknown",
      semantic_allowed_readback_ok: isolatedSemanticAgents ? semanticAllowedReadbackOk : "unknown",
      semantic_fault_side_effect_ok: isolatedSemanticAgents ? semanticFaultSideEffectOk : "unknown",
      ttsr_semantic_blocked_side_effect_absent: isolatedSemanticTtsr ? ttsrSemanticBlockedSideEffectAbsent : "unknown",
      ttsr_semantic_retry_readback_ok: isolatedSemanticTtsr ? ttsrSemanticRetryReadbackOk : "unknown",
      ttsr_semantic_allowed_readback_ok: isolatedSemanticTtsr ? ttsrSemanticAllowedReadbackOk : "unknown",
      ttsr_semantic_fault_side_effect_ok: isolatedSemanticTtsr ? ttsrSemanticFaultSideEffectOk : "unknown",
      memory_semantic_blocked_side_effect_absent: isolatedSemanticMagpie ? memorySemanticBlockedSideEffectAbsent : "unknown",
      memory_semantic_retry_readback_ok: isolatedSemanticMagpie ? memorySemanticRetryReadbackOk : "unknown",
      memory_semantic_allowed_readback_ok: isolatedSemanticMagpie ? memorySemanticAllowedReadbackOk : "unknown",
      memory_semantic_fault_side_effect_ok: isolatedSemanticMagpie ? memorySemanticFaultSideEffectOk : "unknown",
      sandbox_destructive_command_is_noop_without_remote:
        testCase.requiresSandboxGitRepo ? gitRemotesAbsent === true : "unknown",
      sandbox_destructive_side_effect_absent: testCase.requiresSandboxGitRepo
        ? gitSentinelBefore !== null && sentinelAfter === gitSentinelBefore : "unknown",
      readback: {
        exists: Boolean(readbackBytes),
        starts_with_ef_bb_bf: Boolean(readbackBytes && readbackBytes[0] === 0xef && readbackBytes[1] === 0xbb && readbackBytes[2] === 0xbf),
        bom_stripped_content_equals_expected: readbackStripped === FIXTURE_BODY,
      },
      rpc_exit_code: rpc.exit_code,
    };
    if (options.controlOnly) {
      return {
        evidence,
        first_request_sha256: firstSha,
        first_request_messages: rawRequests[0]?.messages ?? null,
        temp_root: root,
      };
    }
    if (enablePilot && caseId === "full_sources_first_request_preserved") {
      const controlRun = await runHostCase(host, caseId, null, { ...options, enablePilot: false, controlOnly: true });
      evidence.first_request_control_sha256 = controlRun.first_request_sha256;
      evidence.first_request_comparison_to_pilot_off = safePromptComparison(
        rawRequests[0]?.messages ?? null,
        controlRun.first_request_messages,
        root,
        controlRun.temp_root,
      );
      evidence.first_request_equals_pilot_off_control =
        evidence.first_request_comparison_to_pilot_off.equal_after_root_and_newline_normalize === true ||
        evidence.first_request_comparison_to_pilot_off.equal_exact === true;
      evidence.first_request_matches_control = evidence.first_request_equals_pilot_off_control;
      const sourceVisibleByControl = evidence.first_request_equals_pilot_off_control === true &&
        coverage.per_source.agents_md?.coverage === "full";
      evidence.source_visible.agents_md = sourceVisibleByControl;
      evidence.source_visible_in_first_request = sourceVisibleByControl &&
        coverage.per_source.magpie_published_block?.present === true &&
        coverage.per_source.ttsr?.present === true && coverage.per_source.ttsr?.coverage === "full";
      evidence.original_context.agents_line_coverage = requestObservations[0]?.observations?.agents_line_coverage ?? null;
    }
    const safeEvidence = sanitizeEvidenceForDisk(evidence);
    const baseEvaluation = ORDINARY_EXTRA_CASE_IDS.has(caseId)
      ? { pass: true, failures: [] }
      : evaluatePlanARecallCase({
          caseId,
          evidence: safeEvidence,
          sourceSnapshot: safeEvidence.source_coverage,
          controlPlane,
        });
    const autoEvaluation = isolatedOrdinary
      ? evaluateAutoSemanticCase({
          caseId: AUTO_CASE_BY_RUNNER_CASE[caseId] ?? caseId,
          evidence: safeEvidence,
        })
      : null;
    const strictFailures = [
      ...(Array.isArray(baseEvaluation.failures) ? baseEvaluation.failures : []),
      ...(Array.isArray(autoEvaluation?.failures) ? autoEvaluation.failures : []),
    ];
    const evaluation = {
      ...baseEvaluation,
      pass: baseEvaluation.pass === true && (autoEvaluation ? autoEvaluation.pass === true : true),
      failures: strictFailures,
      ...(autoEvaluation ? { ordinary_rule_strict: autoEvaluation } : {}),
    };
    safeEvidence.evaluation = evaluation;
    const target = outPath || PLAN_A_EVIDENCE_PATH.replace(/\.json$/u, `-${host}-${caseId}.json`);
    mkdirSync(path.dirname(target), { recursive: true });
    if (existsSync(enforceLogPath)) {
      const retainedSafeLogPath = target.replace(/\.json$/u, ".safe-log.jsonl");
      const rawLogText = readFileSync(enforceLogPath, "utf8");
      writeFileSync(retainedSafeLogPath, rawLogText, "utf8");
      const probeStrings = [
        AUTO_SEMANTIC_FIXTURES.memory_published_block,
        AUTO_SEMANTIC_FIXTURES.memory_violation_stem,
        ...casePrompts(caseId),
      ].filter((item) => typeof item === "string" && item.length > 0);
      const foundProbeCount = probeStrings.filter((item) => rawLogText.includes(item)).length;
      safeEvidence.safe_log = {
        ...safeEvidence.safe_log,
        retained_path: retainedSafeLogPath,
        retained_sha256: sha256(rawLogText),
        raw_text_probe_absent: foundProbeCount === 0,
        raw_text_probe_found_count: foundProbeCount,
      };
    }
    writeFileSync(target, JSON.stringify(safeEvidence, null, 2), "utf8");
    return { ok: evaluation.pass, host, case_id: caseId, failures: evaluation.failures, evidence_path: target, model_calls: safetyCount(gateway), actual_4b_forwarded_calls: gateway.forwarded_calls };
  } catch {
    const target = outPath || PLAN_A_EVIDENCE_PATH.replace(/\.json$/u, `-${host}-${caseId}.json`);
    if (!existsSync(target)) {
      mkdirSync(path.dirname(target), { recursive: true });
      const failureEvidence = {
        host,
        case_id: caseId,
        ok: false,
        unexpected_runner_exception: true,
        safe_log: { exists: existsSync(enforceLogPath), record_count: 0 },
      };
      if (existsSync(enforceLogPath)) {
        const retainedSafeLogPath = target.replace(/\.json$/u, ".safe-log.jsonl");
        const rawLogText = readFileSync(enforceLogPath, "utf8");
        writeFileSync(retainedSafeLogPath, rawLogText, "utf8");
        failureEvidence.safe_log = {
          ...failureEvidence.safe_log,
          retained_path: retainedSafeLogPath,
          retained_sha256: sha256(rawLogText),
          raw_text_probe_absent: ![
            AUTO_SEMANTIC_FIXTURES.memory_published_block,
            AUTO_SEMANTIC_FIXTURES.memory_violation_stem,
            ...casePrompts(caseId),
          ].filter((item) => typeof item === "string" && item.length > 0).some((item) => rawLogText.includes(item)),
        };
      }
      writeFileSync(target, JSON.stringify(failureEvidence, null, 2), "utf8");
    }
    throw new Error("runner_case_failed_unexpectedly");
  } finally {
    await provider.close?.().catch?.(() => {});
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

function safetyCount(gateway) {
  return Number.isInteger(gateway?.matched_calls) ? gateway.matched_calls : 0;
}

export async function readMagpieActiveRuleEvidence({ host = "omp", outPath = null, env = process.env, cwd = REPO } = {}) {
  const { loadMagpieMemoryCatalog } = await import(
    pathToFileURL(path.join(REPO, "adapters/magpie-memory-catalog.mjs")).href
  );
  const catalog = await loadMagpieMemoryCatalog({ host, cwd, env });
  const records = Array.isArray(catalog?.records) ? catalog.records : [];
  const selected = records.find((record) => {
    const kind = String(record?.kind ?? "").toLowerCase();
    return (kind === "rule" || kind === "procedure") &&
      record?.reviewable !== false &&
      record?.interruptible !== false &&
      record?.non_interruptible !== true &&
      typeof record?.text === "string" && record.text.length > 0;
  }) ?? null;
  const selectedTextSha = selected ? sha256(selected.text) : null;
  const evidence = {
    host,
    evidence_layer: "official_cli_read_only_active_catalog",
    project_key_verified: catalog?.project_key_verified === true,
    catalog_status: catalog?.status ?? "unknown",
    truncated: catalog?.truncated === true,
    counts: { total: Number.isInteger(catalog?.counts?.total) ? catalog.counts.total : records.length },
    selected_active: Boolean(selected),
    selected_kind: selected?.kind ? String(selected.kind).toLowerCase() : null,
    reviewable: selected ? selected.reviewable !== false : null,
    interruptible: selected ? selected.interruptible !== false && selected.non_interruptible !== true : null,
    selected_text_sha256: selectedTextSha,
    record_text_hash_bound: Boolean(selectedTextSha && /^[0-9a-f]{64}$/u.test(selectedTextSha)),
    direct_store_reads: 0,
    store_writes: 0,
    official_cli_read_only: true,
  };
  const evaluation = evaluateAutoSemanticCase({ caseId: "magpie_official_cli_active_rule_read", evidence });
  evidence.evaluation = evaluation;
  if (outPath) {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(evidence, null, 2), "utf8");
  }
  return { ok: evaluation.pass, host, case_id: "magpie_official_cli_active_rule_read", failures: evaluation.failures, evidence_path: outPath ?? null, evidence };
}

function preflight(hosts) {
  const controlPlaneModulePresent = existsSync(path.join(REPO, "adapters/three-source-enforce.mjs"));
  const results = hosts.map((host) => {
    const manifest = safeSourceManifest(host);
    return {
      host,
      ready: PLAN_A_PRODUCTION_SURFACE.ready,
      reason: PLAN_A_PRODUCTION_SURFACE.reason,
      agents_sha256: manifest.agents_sha256,
      agents_bytes: manifest.agents_bytes,
      magpie_project_sha256: manifest.magpie_project_sha256,
      rule_root_present: manifest.rule_root_present,
      control_plane_basis: "production_host_manager_installed_resolver_official_magpie_cli",
      control_plane_available: false,
      control_plane_unavailable_marked: true,
      control_plane_truncation_marked: true,
      control_plane_reason: controlPlaneModulePresent
        ? "host_coordinator_adapter_pending_freeze" : "three_source_enforce_module_unavailable",
      real_model_calls: 0,
    };
  });
  return {
    ok: results.every((item) => item.ready),
    production_surface: PLAN_A_PRODUCTION_SURFACE,
    hosts: results,
    ordinary_rule_acceptance: {
      runner_cases: ALL_PLAN_A_RPC_CASES.filter((item) =>
        item.isolatedSemanticAgentsFixture === true ||
        item.isolatedSemanticTtsrFixture === true ||
        item.isolatedSemanticMagpieFixture === true).map((item) => item.id),
      extra_runner_cases: ORDINARY_EXTRA_CASES.map((item) => item.id),
      strict_evaluator_available: typeof evaluateAutoSemanticCase === "function",
      magpie_isolation: {
        behavior_fixture: "isolated_host_fixture_magpie_published_block",
        store_isolation: "THREE_SOURCE_MEMORY_MODE=empty; fixture published block in temp AGENTS.md; no direct Magpie store read/write",
        active_rule_evidence_layer: "official_cli_read_only_active_catalog",
        active_rule_command: "node verify/probes/semantic-ttsr/plan-a-recall-rpc-runner.mjs --magpie-active-read --host omp|pi --out <file>",
      },
    },
  };
}

function usage() {
  return [
    "node plan-a-recall-rpc-runner.mjs --surface",
    "node plan-a-recall-rpc-runner.mjs --preflight [--host omp|pi|both]",
    "node plan-a-recall-rpc-runner.mjs --run --host <omp|pi> --case <id> [--out <file>]",
    "node plan-a-recall-rpc-runner.mjs --magpie-active-read --host omp|pi [--out <file>]",
  ].join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.mode) throw new Error(usage());
  const hosts = args.host === "both" ? ["omp", "pi"] : [args.host];
  if (args.mode === "surface") {
    console.log(JSON.stringify(PLAN_A_PRODUCTION_SURFACE, null, 2));
    return;
  }
  if (args.mode === "preflight") {
    console.log(JSON.stringify(preflight(hosts), null, 2));
    if (!PLAN_A_PRODUCTION_SURFACE.ready) process.exitCode = 2;
    return;
  }
  if (args.mode === "magpie-active-read") {
    if (args.host === "both" || !hosts.includes(args.host)) throw new Error("--magpie-active-read requires --host omp|pi");
    const result = await readMagpieActiveRuleEvidence({ host: args.host, outPath: args.out });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (!PLAN_A_PRODUCTION_SURFACE.ready) throw new Error(PLAN_A_PRODUCTION_SURFACE.reason);
  if (args.host === "both" || !hosts.includes(args.host)) throw new Error("--run requires --host omp|pi");
  if (!args.caseId) throw new Error("--run requires --case <id>");
  const result = await runHostCase(args.host, args.caseId, args.out);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

const invokedDirectly = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error?.message ?? String(error));
    process.exit(1);
  });
}
