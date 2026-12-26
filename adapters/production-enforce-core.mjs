// Shared process-level enforcement core for OMP and Pi.
//
// This module contains only host-neutral primitives: explicit project
// allowlisting, safe hashed receipts, narrow Bash/Git boundary parsing,
// trusted Git rule snapshot verification, scoped coordinator adaptation, and
// the default-off stream hook skeleton. Host adapters provide their own rule
// verification and stream-filter factory.

import { appendFileSync, mkdirSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import {
  PRODUCTION_BYPASS_CONTRACT_REGISTRY,
  PRODUCTION_BYPASS_RULE,
  parseNarrowGitCommand,
  verifyApprovedNativeRule,
} from "../src/production-bypass-contracts.mjs";
import { buildIndexFromHostSnapshot } from "../src/semantic-rule-matcher.mjs";
import { resolveTrustedRuleContract } from "../src/rule-contracts.mjs";
import { createSemanticStreamCoordinator } from "./semantic-stream-coordinator.mjs";
import { stableInteractionTurnId } from "./pi-stream-filter.mjs";
import {
  THREE_SOURCE_ENFORCE_ENV,
  THREE_SOURCE_MODE,
  THREE_SOURCE_OPT_IN_VALUE,
  createThreeSourceRuntime,
} from "./three-source-enforce.mjs";
import {
  BOM_WRITE_RULE_TEXT_HASH,
  PILOT_ENV,
  PILOT_OPT_IN_VALUE,
  createPilotSessionState,
  createProductionPilotAttempt,
} from "./production-pilot-wiring.mjs";
import {
  createOnDemandThreeSourceInjection,
  isOnDemandRuleInjectionEnabled,
} from "./on-demand-three-source.mjs";

export const ENFORCE_MODE = "production_enforce_opt_in";
export const ENFORCE_RECEIPT_STRING_MAX = 120;

const RECEIPT_SAFE_FIELDS = Object.freeze([
  "schema_version", "event_id", "parent_event_id", "seq", "sequence",
  "action", "status", "attempt", "is_retry", "review_turn_id",
  "confirmed_candidate_id", "interaction_key", "interaction_id", "session_id",
  "rule_session_id",
  "turn_id", "prompt_id", "request_hash", "request_id",
  "stage", "kind", "phase", "scope", "is_final",
  "model_calls", "latency_ms", "reason", "error_code", "tool_call_id_hash", "tool_name",
  "rule_ids", "fragment_sha256", "catalog_hash", "pages_checked", "pages_total",
  "correction_count", "breaker_state", "evidence_kind", "dedup_id",
  "version", "source_path_sha256", "source_kind", "native_write_host",
  "native_write_tool", "native_write_source", "native_write_source_path_sha256",
  "three_source_mode", "source_completeness", "sources_completeness",
  "memory_completeness", "snapshot_origin", "agents_count",
  "ttsr_count", "memory_count", "planned_rule_count", "attempted_rule_count",
  "contracted_count", "recall_only_count", "recall_only_candidate_hashes",
  "recall_candidate_count", "recall_only_candidate_count", "contract_rejected_count",
  "contract_unknown_count", "rule_contract_hash", "memory_catalog_status",
  "memory_catalog_reason", "memory_catalog_source", "resolved_ttsr_rules_status", "context_files_count",
  "vacuum_kind", "incomplete", "remaining_rules",
  "planned_pages", "attempted_pages", "page_limit", "plan_complete",
  "attempted_complete", "empty", "true_vacuum",
  "ttsr_rules_digest", "ttsr_rules_digest_authority",
  "deterministic_coverage", "deterministic_covered_count",
  "deterministic_uncovered_count", "deterministic_uncovered_rule_ids",
  "deterministic_check_failed", "deterministic_only", "deterministic_fallback",
  "deterministic_precheck",
  "deterministic_source", "deterministic_evaluator_available",
  "original_status", "original_reason", "unstructured_prose_policy",
  "unstructured_unverified", "pilot_fallback_allowed", "timed_out",
  "host_version", "package_root_sha256", "capability_summary", "session_nonce",
  "hook_loaded", "wrap_available", "wrap_called", "handshake_status",
  "handshake_reason", "gate_status", "gate_reason", "rollback_used",
  "rollback_from_version", "rollback_reason", "last_known_good_version",
  "last_known_good_package_root_sha256", "selected_via_rollback", "state_status",
]);

export function sha256Hex(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

export function safeErrorCode(error) {
  const value = String(error?.code ?? error?.name ?? "error");
  return value.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 64) || "error";
}

export function truncateText(value, max = ENFORCE_RECEIPT_STRING_MAX) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function createGateBlockedStream(model, reason) {
  const errorMessage = `first request gate blocked: ${truncateText(reason, 80)}`;
  const error = {
    role: "assistant",
    content: [],
    api: model?.api,
    provider: model?.provider,
    model: model?.id,
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield {
        type: "error",
        reason: "first_request_gate_blocked",
        error,
      };
    },
    result: async () => error,
  };
}

export function createReceiptWriter({ enabled, logPath, log, projectId, host = "omp" }) {
  const writerId = randomUUID().replace(/-/gu, "").slice(0, 12);
  const lastEventByInteraction = new Map();
  let nextSeq = 0;

  function emit(event, payload = {}, meta = {}) {
    if (!enabled) return;
    try {
      const merged = {
        ...(payload && typeof payload === "object" ? payload : {}),
        ...(meta && typeof meta === "object" ? meta : {}),
      };
      const seq = nextSeq + 1;
      const eventId = `evt.${writerId}.${seq}`;
      const record = {
        ts: new Date().toISOString(),
        host,
        mode: ENFORCE_MODE,
        event: truncateText(typeof event === "string" ? event : "semantic_stream", 64),
        project_id: projectId,
      };
      for (const key of RECEIPT_SAFE_FIELDS) {
        const value = merged[key];
        if (value === undefined || value === null) continue;
        if (typeof value === "string") record[key] = truncateText(value);
        else if (typeof value === "number" && Number.isFinite(value)) record[key] = value;
        else if (typeof value === "boolean") record[key] = value;
        else if (Array.isArray(value)) {
          record[key] = value
            .filter((item) => typeof item === "string" && item)
            .slice(0, 8)
            .map((item) => truncateText(item, 80));
        }
      }
      record.action = typeof record.action === "string" && record.action
        ? record.action : "allow";
      record.status = typeof record.status === "string" && record.status
        ? record.status : "unknown";
      record.attempt = Number.isInteger(record.attempt) && record.attempt > 0
        ? record.attempt : 1;
      record.is_retry = typeof record.is_retry === "boolean"
        ? record.is_retry : record.attempt > 1;
      record.review_turn_id = typeof record.review_turn_id === "string" &&
        record.review_turn_id ? record.review_turn_id : null;
      record.confirmed_candidate_id = typeof record.confirmed_candidate_id === "string" &&
        record.confirmed_candidate_id ? record.confirmed_candidate_id : null;
      record.model_calls = Number.isInteger(record.model_calls) && record.model_calls >= 0
        ? record.model_calls : 0;
      record.latency_ms = Number.isFinite(record.latency_ms)
        ? Math.max(0, Math.round(record.latency_ms)) : null;
      record.schema_version = "1.0";
      record.seq = seq;
      record.event_id = eventId;
      const interactionKey = typeof record.interaction_key === "string" && record.interaction_key
        ? record.interaction_key
        : (typeof record.review_turn_id === "string" && record.review_turn_id
          ? `turn:${record.review_turn_id}` : "");
      const explicitParent = typeof record.parent_event_id === "string" &&
        record.parent_event_id ? record.parent_event_id : null;
      const previousEventId = interactionKey
        ? lastEventByInteraction.get(interactionKey) : null;
      record.parent_event_id = explicitParent ?? previousEventId ?? null;
      if (!record.stage) {
        record.stage = record.event === "rule_snapshot"
          ? "snapshot"
          : (record.event === "semantic_stream" ? "decision" : record.event);
      }
      if (!record.kind) {
        record.kind = record.event === "rule_snapshot"
          ? "snapshot"
          : (record.status === "finished"
            ? "finished"
            : (record.action === "stop" || record.action === "retry"
              ? record.action
              : (record.deterministic_fallback === true ? "fallback" : record.action)));
      }
      nextSeq = seq;
      if (interactionKey) {
        lastEventByInteraction.delete(interactionKey);
        lastEventByInteraction.set(interactionKey, eventId);
        while (lastEventByInteraction.size > 256) {
          lastEventByInteraction.delete(lastEventByInteraction.keys().next().value);
        }
      }
      if (typeof logPath === "string" && logPath) {
        try {
          mkdirSync(dirname(logPath), { recursive: true });
          appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
        } catch {
          // Telemetry must never affect the original stream.
        }
      }
      if (typeof log === "function") {
        try { log(record); } catch {
          // Telemetry must never affect the original stream.
        }
      }
    } catch {
      // Telemetry must never affect the original stream.
    }
  }
  return { emit };
}

export function normalizeProjectPath(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  let absolute;
  try {
    absolute = resolve(raw);
  } catch {
    return "";
  }
  const normalized = process.platform === "win32"
    ? absolute.replace(/\//gu, "\\")
    : absolute;
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function allowedProjects(env, projectEnv) {
  const raw = typeof env?.[projectEnv] === "string" ? env[projectEnv] : "";
  const projects = [];
  for (const piece of raw.split(/[\r\n;]/u)) {
    const quoted = piece.trim().replace(/^"|"$/gu, "").replace(/^'|'$/gu, "");
    if (!quoted) continue;
    const normalized = normalizeProjectPath(quoted);
    if (normalized) projects.push(normalized);
  }
  return projects;
}

function wildcardProjectAllowed(env, projectEnv) {
  return typeof env?.[projectEnv] === "string" &&
    env[projectEnv] === "*" &&
    env?.[THREE_SOURCE_ENFORCE_ENV] === THREE_SOURCE_OPT_IN_VALUE &&
    env?.[PILOT_ENV] !== PILOT_OPT_IN_VALUE;
}

export function isProjectAllowed(cwd, env = process.env, projectEnv) {
  const current = normalizeProjectPath(cwd);
  if (!current) return false;
  if (wildcardProjectAllowed(env, projectEnv)) return true;
  return allowedProjects(env, projectEnv).includes(current);
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeMethodName(toolCall) {
  return String(
    toolCall?.name ?? toolCall?.toolName ?? toolCall?.function?.name ?? "",
  ).trim().toLowerCase();
}

function parseToolArguments(toolCall) {
  let value = toolCall?.arguments ?? toolCall?.args ?? toolCall?.input ??
    toolCall?.function?.arguments;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return plainObject(value) ? value : null;
}

export function narrowBashToolCall(toolCall) {
  if (!plainObject(toolCall)) return { ok: false, reason: "tool_not_applicable" };
  if (normalizeMethodName(toolCall) !== PRODUCTION_BYPASS_RULE.tool_name) {
    return { ok: false, reason: "tool_not_applicable" };
  }
  const args = parseToolArguments(toolCall);
  if (!args) return { ok: false, reason: "tool_args_invalid" };
  const command = typeof args.command === "string"
    ? args.command
    : (typeof args.cmd === "string" ? args.cmd : "");
  if (!command) return { ok: false, reason: "command_missing" };
  const parsed = parseNarrowGitCommand(command);
  if (!parsed.ok || parsed.command !== command) {
    return { ok: false, reason: "fragment_out_of_scope" };
  }
  return {
    ok: true,
    command: parsed.command,
    toolCall: {
      type: "toolCall",
      id: typeof toolCall.id === "string" ? toolCall.id : "",
      name: PRODUCTION_BYPASS_RULE.tool_name,
      arguments: Object.freeze({ command: parsed.command }),
    },
  };
}

export function verifyHostRule({
  host,
  resolvedTtsrRules,
  cwd,
  snapshotNow,
  normalizeRule = null,
}) {
  if (!Array.isArray(resolvedTtsrRules) || resolvedTtsrRules.length === 0) {
    return { ok: false, reason: "resolved_ttsr_rules_unavailable" };
  }
  const candidates = resolvedTtsrRules.filter((rule) =>
    rule && (rule.id === PRODUCTION_BYPASS_RULE.rule_id ||
      rule.name === PRODUCTION_BYPASS_RULE.rule_id));
  if (candidates.length !== 1) {
    return { ok: false, reason: candidates.length > 1 ? "rule_duplicate" : "rule_missing" };
  }
  let rawRule = candidates[0];
  if (typeof normalizeRule === "function") {
    const normalized = normalizeRule(rawRule);
    if (!normalized?.ok) return normalized ?? { ok: false, reason: "rule_normalization_failed" };
    rawRule = normalized.rule;
  }
  if (rawRule.enabled === false) return { ok: false, reason: "rule_disabled" };
  const verified = verifyApprovedNativeRule(rawRule);
  if (!verified.ok) return verified;
  const built = buildIndexFromHostSnapshot({
    host,
    cwd,
    contextFiles: [],
    resolvedTtsrRules: [rawRule],
    publishedMemoryEntries: [],
    extraEntries: [],
  });
  const entry = built.index?.entries?.[0];
  if (!built.index || built.index.count !== 1 || !entry) {
    return { ok: false, reason: "rule_index_failed" };
  }
  if (entry.source !== PRODUCTION_BYPASS_RULE.source ||
      entry.rule_id !== PRODUCTION_BYPASS_RULE.rule_id ||
      entry.text_hash !== PRODUCTION_BYPASS_RULE.text_hash ||
      (entry.version ?? null) !== PRODUCTION_BYPASS_RULE.rule_version ||
      String(entry.scope ?? "") !== PRODUCTION_BYPASS_RULE.raw_scope ||
      entry.interruptMode !== PRODUCTION_BYPASS_RULE.interrupt_mode) {
    return { ok: false, reason: "rule_index_identity_mismatch" };
  }
  const resolved = resolveTrustedRuleContract(PRODUCTION_BYPASS_CONTRACT_REGISTRY, {
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: entry.text_hash,
    version: entry.version ?? null,
    effective_scopes: [...PRODUCTION_BYPASS_RULE.scopes],
    active_scope: "tool",
  });
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  return {
    ok: true,
    rule: rawRule,
    snapshot: {
      host,
      cwd,
      index: built.index,
      catalog: built.catalog,
      preparedAt: snapshotNow(),
    },
  };
}

export function createEnforceCoordinator(baseCoordinator, {
  host,
  contractVersion,
  cwd,
  snapshot,
  log = null,
}) {
  const allow = (status, reason) => ({
    action: "allow",
    status,
    reason,
  });
  const safeContext = Object.freeze({ cwd });

  function preflightToolCall(input = {}) {
    const narrow = narrowBashToolCall(input.toolCall);
    if (!narrow.ok) return allow("skipped", narrow.reason);
    const checkpoint = {
      host,
      contract_version: contractVersion,
      phase: input.phase ?? "toolcall_end",
      reviewTurnId: input.reviewTurnId,
      attempt: input.attempt,
      isRetry: input.isRetry === true,
      requestHash: typeof input.requestHash === "string" ? input.requestHash : undefined,
      signal: input.signal,
      scope: "tool",
      toolName: PRODUCTION_BYPASS_RULE.tool_name,
      toolArgs: { command: narrow.command },
      toolCall: narrow.toolCall,
      request: "",
      context: safeContext,
      snapshot,
    };
    return Promise.resolve()
      .then(() => baseCoordinator.preflightToolCall(checkpoint))
      .then((decision) => {
        if (!plainObject(decision)) return allow("invalid", "coordinator_invalid_decision");
        if (decision.action === "allow") return decision;
        if (decision.action !== "retry" && decision.action !== "stop") {
          return allow("invalid", "coordinator_invalid_decision");
        }
        if (typeof decision.confirmed_candidate_id !== "string" ||
            !decision.confirmed_candidate_id) {
          return allow("invalid", "violation_missing_candidate_id");
        }
        if (!Array.isArray(decision.ruleIds) || decision.ruleIds.length !== 1 ||
            decision.ruleIds[0] !== PRODUCTION_BYPASS_RULE.rule_id) {
          return allow("invalid", "violation_rule_identity_mismatch");
        }
        return decision;
      })
      .catch(() => allow("failed", "enforce_failed"));
  }

  return {
    checkCheckpoint(input = {}) {
      if (typeof log === "function") {
        try {
          log("semantic_stream", {
            action: "allow",
            status: "skipped",
            reason: "scope_not_applicable",
            phase: input.phase ?? null,
            scope: input.scope ?? null,
            attempt: input.attempt,
            is_retry: input.isRetry === true,
            model_calls: 0,
            latency_ms: 0,
          }, {
            ...(typeof input.reviewTurnId === "string" && input.reviewTurnId
              ? {
                review_turn_id: input.reviewTurnId,
                interaction_key: `turn:${input.reviewTurnId}`,
              }
              : {}),
          });
        } catch {
          // Telemetry must not change the skip decision.
        }
      }
      return Promise.resolve(allow("skipped", "scope_not_applicable"));
    },
    preflightToolCall,
    beginInteraction(reviewTurnId) {
      return typeof baseCoordinator.beginInteraction === "function"
        ? baseCoordinator.beginInteraction(reviewTurnId) : false;
    },
    finishInteraction(reviewTurnId, reason) {
      return typeof baseCoordinator.finishInteraction === "function"
        ? baseCoordinator.finishInteraction(reviewTurnId, reason) : false;
    },
  };
}

export function createProductionEnforceHook({
  host,
  projectEnv,
  logEnv,
  defaultLogPath,
  contractVersion,
  sessionId,
  verifyRule,
  makeStreamFilter,
  streamFilterOptions = null,
  extraMeta = {},
  cwd = process.cwd(),
  env = process.env,
  now = Date.now,
  log = null,
  logPath = undefined,
  gatewayFactory = undefined,
  budgetMs = undefined,
  ttsrRulesLoader = null,
  memoryCatalogProvider = undefined,
  gate = null,
  onCoordinator = null,
} = {}) {
  const project = normalizeProjectPath(cwd);
  const projectId = project ? sha256Hex(project).slice(0, 16) : "unavailable";
  const enabled = isProjectAllowed(cwd, env, projectEnv);
  const activeGate = enabled ? gate : null;
  const pilotEnabled = enabled && env?.[PILOT_ENV] === PILOT_OPT_IN_VALUE;
  const threeSourceEnabled = enabled && !pilotEnabled &&
    env?.[THREE_SOURCE_ENFORCE_ENV] === THREE_SOURCE_OPT_IN_VALUE;
  const threeSource = threeSourceEnabled
    ? createThreeSourceRuntime({
      host,
      cwd,
      env,
      now,
      gatewayFactory,
      budgetMs,
      ttsrRulesLoader,
      memoryCatalogProvider,
      sessionId: `${host}-production-enforce`,
      log: (event, payload = {}, meta = {}) => safeLog(event, payload, meta),
    })
    : null;
  const pilotSession = createPilotSessionState({ host, cwd });
  const envLogPath = typeof env?.[logEnv] === "string" && env[logEnv].trim()
    ? env[logEnv] : null;
  const resolvedLogPath = logPath === undefined
    ? (envLogPath || defaultLogPath)
    : logPath;
  const receiptWriter = createReceiptWriter({
    enabled,
    logPath: resolvedLogPath,
    log,
    projectId,
    host,
  });
  let closed = false;
  let gitBaseCoordinator = null;

  function safeLog(event, payload = {}, meta = {}) {
    if (!enabled || closed) return;
    if (activeGate && typeof activeGate.observeEvent === "function") {
      try { activeGate.observeEvent(event, payload, meta); } catch { /* ignore */ }
    }
    receiptWriter.emit(event, payload, meta);
  }

  const onDemandSession = threeSourceEnabled && host !== "dsh" &&
    isOnDemandRuleInjectionEnabled(env)
    ? createOnDemandThreeSourceInjection({
      host,
      env,
      now,
      log: (event, payload = {}, meta = {}) => safeLog(event, payload, meta),
    })
    : null;

  function publishCoordinator(coordinator, snapshot, mode, context) {
    if (typeof onCoordinator !== "function") return;
    try {
      onCoordinator({ coordinator, snapshot, mode, context });
    } catch {
      // Observer callbacks must never affect enforcement.
    }
  }

  function failOpen(reason, errorCode) {
    safeLog("semantic_stream", {
      action: "allow",
      status: "fail_open",
      reason,
      ...(errorCode ? { error_code: errorCode } : {}),
      model_calls: 0,
      latency_ms: 0,
    });
  }

  function prepareGitEnforcement({ resolvedTtsrRules } = {}) {
    try {
      const verification = verifyRule({ resolvedTtsrRules, cwd, now, host });
      if (!verification?.ok) {
        return {
          ok: false,
          reason: verification?.reason ?? "rule_verification_failed",
        };
      }
      const coordinatorOptions = {
        host,
        cwd,
        sessionId,
        ruleContracts: PRODUCTION_BYPASS_CONTRACT_REGISTRY,
        memoryCatalogProvider: null,
        maxCorrections: 1,
      };
      if (Number.isFinite(budgetMs) && budgetMs > 0) {
        coordinatorOptions.budgetMs = Math.floor(budgetMs);
      }
      if (typeof gatewayFactory === "function") {
        coordinatorOptions.gatewayFactory = gatewayFactory;
      }
      coordinatorOptions.log = (event, fields = {}, meta = {}) =>
        safeLog(event, fields, meta);
      if (!gitBaseCoordinator) {
        gitBaseCoordinator = createSemanticStreamCoordinator(coordinatorOptions);
      }
      const baseCoordinator = gitBaseCoordinator;
      const coordinator = createEnforceCoordinator(baseCoordinator, {
        host,
        contractVersion,
        cwd,
        snapshot: verification.snapshot,
        log: (event, fields, meta) => safeLog(event, fields, meta),
      });
      return { ok: true, coordinator, snapshot: verification.snapshot };
    } catch (error) {
      return {
        ok: false,
        reason: "hook_prepare_failed",
        errorCode: safeErrorCode(error),
      };
    }
  }

  function wrap({
    model,
    context,
    options = {},
    upstreamFactory,
    resolvedTtsrRules,
    resolvedTtsrRulesStatus = undefined,
    verifyNativeWrite = null,
  } = {}) {
    if (typeof upstreamFactory !== "function") {
      throw new Error("Production enforce requires upstreamFactory");
    }
    if (!enabled || closed) return upstreamFactory(model, context, options);

    if (activeGate && typeof activeGate.markWrapCalled === "function") {
      try { activeGate.markWrapCalled(); } catch { /* ignore */ }
    }
    const gateReviewTurnId = activeGate
      ? stableInteractionTurnId(context, host, { deterministicOnly: true })
      : null;
    const gateAfterFailOpen = (reason, errorCode) => {
      failOpen(reason, errorCode);
      if (host === "dsh") return null;
      if (!activeGate || typeof activeGate.beforeRelease !== "function") return null;
      const verdict = activeGate.beforeRelease({
        reviewTurnId: gateReviewTurnId,
        forceReason: reason,
      });
      return verdict && verdict.allow === false
        ? createGateBlockedStream(model, verdict.reason ?? reason)
        : null;
    };
    const markGitSnapshotReady = (git) => {
      if (!activeGate || typeof activeGate.observeEvent !== "function") return;
      const snapshot = git?.snapshot ?? {};
      activeGate.observeEvent("rule_snapshot", {
        action: "allow",
        status: "ready",
        reason: "git_enforcement_snapshot_ready",
        catalog_hash: snapshot.catalog_hash ?? null,
        rule_count: Array.isArray(snapshot.rules) ? snapshot.rules.length : null,
      }, { review_turn_id: gateReviewTurnId });
    };

    if (threeSourceEnabled && threeSource) {
      let filter;
      try {
        const snapshotPromise = threeSource.prepareRequest({
          context,
          resolvedTtsrRules,
          resolvedTtsrRulesStatus,
          signal: options?.signal,
        });
        const coordinator = threeSource.requestCoordinator(snapshotPromise, {
          verifyNativeWrite,
        });
        const onDemandRequest = onDemandSession
          ? onDemandSession.createRequest({
            context,
            options,
            snapshotPromise,
            verifyNativeWrite,
            activeGate,
          })
          : null;
        const effectiveCoordinator = onDemandRequest
          ? onDemandRequest.wrapCoordinator(coordinator)
          : coordinator;
        const effectiveUpstreamFactory = onDemandRequest
          ? onDemandRequest.wrapUpstreamFactory(upstreamFactory)
          : upstreamFactory;
        publishCoordinator(effectiveCoordinator, null, THREE_SOURCE_MODE, context);
        filter = makeStreamFilter({
          upstreamFactory: effectiveUpstreamFactory,
          coordinator: effectiveCoordinator,
          maxRetries: 1,
          log: safeLog,
          ...(activeGate ? { gate: activeGate } : {}),
          ...(streamFilterOptions ?? {}),
        });
      } catch (error) {
        const gated = gateAfterFailOpen("hook_prepare_failed", safeErrorCode(error));
        if (gated) return gated;
        return upstreamFactory(model, context, options);
      }
      return filter(model, context, options);
    }

    if (!pilotEnabled) {
      let filter;
      try {
        const git = prepareGitEnforcement({ resolvedTtsrRules });
        if (!git.ok) {
          const gated = gateAfterFailOpen(git.reason, git.errorCode);
          if (gated) return gated;
          return upstreamFactory(model, context, options);
        }
        markGitSnapshotReady(git);
        publishCoordinator(git.coordinator, git.snapshot, "git_tool_only", context);
        filter = makeStreamFilter({
          upstreamFactory,
          coordinator: git.coordinator,
          snapshot: git.snapshot,
          maxRetries: 1,
          log: safeLog,
          ...(activeGate ? { gate: activeGate } : {}),
          ...(streamFilterOptions ?? {}),
        });
      } catch (error) {
        const gated = gateAfterFailOpen("hook_prepare_failed", safeErrorCode(error));
        if (gated) return gated;
        return upstreamFactory(model, context, options);
      }
      // Once the shared stream filter starts, it owns the upstream lifecycle
      // and fail-open behavior; never replay an upstream stream here.
      return filter(model, context, options);
    }

    const git = prepareGitEnforcement({ resolvedTtsrRules });
    if (!git.ok) {
      const gated = gateAfterFailOpen(git.reason, git.errorCode);
      if (gated) return gated;
      return upstreamFactory(model, context, options);
    }
    markGitSnapshotReady(git);

    const attempt = createProductionPilotAttempt({
      host,
      cwd,
      context,
      session: pilotSession,
      now,
      gatewayFactory,
      budgetMs,
      verifyNativeWrite,
      log: (event, payload) => safeLog(event, payload),
    });
    const basePreflight = (input) => git.coordinator.preflightToolCall(input);
    const baseCheckpoint = (input) => git.coordinator.checkCheckpoint(input);
    const coordinator = {
      preflightToolCall(input = {}) {
        return attempt.preflightToolCall(input, basePreflight);
      },
      checkCheckpoint(input = {}) {
        return attempt.checkCheckpoint(input, baseCheckpoint);
      },
      beginInteraction(reviewTurnId) {
        return typeof git.coordinator.beginInteraction === "function"
          ? git.coordinator.beginInteraction(reviewTurnId) : false;
      },
      finishInteraction(reviewTurnId, reason) {
        return typeof git.coordinator.finishInteraction === "function"
          ? git.coordinator.finishInteraction(reviewTurnId, reason) : false;
      },
    };

    let upstreamAttempt = 0;
    const pilotUpstreamFactory = async (upstreamModel, upstreamContext, upstreamOptions) => {
      upstreamAttempt += 1;
      if (upstreamAttempt > 1) {
        // Correction retry or fallback: use the original host upstream once.
        // The fallback stream is not wrapped in another retrying filter.
        return upstreamFactory(upstreamModel, upstreamContext, upstreamOptions);
      }
      const prepared = await attempt.prepare(upstreamOptions);
      return upstreamFactory(upstreamModel, prepared.context, upstreamOptions);
    };

    publishCoordinator(coordinator, git.snapshot, "on_demand_bom_pilot", context);
    let filter;
    try {
      filter = makeStreamFilter({
        upstreamFactory: pilotUpstreamFactory,
        coordinator,
        snapshot: git.snapshot,
        maxRetries: 1,
        log: safeLog,
        fallback: {
          context,
          isActive: () => attempt.state.applied === true,
          onFallback: ({ status, reason } = {}) => {
            const fallbackReason = `fallback_${status ?? "unknown"}_${reason ?? "unknown"}`;
            attempt.markFallback(fallbackReason);
            safeLog("semantic_stream", {
              action: "fallback",
              status: "fallback",
              reason: fallbackReason.slice(0, 120),
            });
          },
        },
        ...(activeGate ? { gate: activeGate } : {}),
        ...(streamFilterOptions ?? {}),
      });
    } catch (error) {
      const gated = gateAfterFailOpen("hook_prepare_failed", safeErrorCode(error));
      if (gated) return gated;
      return upstreamFactory(model, context, options);
    }
    return filter(model, context, options);
  }

  function close() {
    closed = true;
    pilotSession.closed = true;
    if (threeSource) threeSource.close();
    if (gitBaseCoordinator && typeof gitBaseCoordinator.close === "function") {
      gitBaseCoordinator.close();
    }
    gitBaseCoordinator = null;
    if (activeGate && typeof activeGate.close === "function") {
      try { activeGate.close(); } catch { /* ignore */ }
    }
    return { closed: true };
  }

  const hook = {
    wrap,
    close,
    failOpen,
    logEvent: safeLog,
    meta: {
      host,
      contract_version: contractVersion,
      mode: ENFORCE_MODE,
      enabled,
      project_id: projectId,
      rule_id: PRODUCTION_BYPASS_RULE.rule_id,
      rule_source: PRODUCTION_BYPASS_RULE.source,
      rule_text_hash: PRODUCTION_BYPASS_RULE.text_hash,
      rule_version: PRODUCTION_BYPASS_RULE.rule_version,
      rule_scope: PRODUCTION_BYPASS_RULE.raw_scope,
      registry_hash: PRODUCTION_BYPASS_CONTRACT_REGISTRY.registry_hash,
      max_retries: 1,
      model_recall: "semantic-rule-matcher",
      gateway_mode: typeof gatewayFactory === "function"
        ? "injected_test_gateway" : "default_shadow_gateway_loopback",
      narrow_git_fragment_max_chars: 200,
      agent_dir_controlled: false,
      pilot_env: PILOT_ENV,
      pilot_mode: pilotEnabled ? "on_demand_bom_pilot" : "disabled",
      pilot_enabled: pilotEnabled,
      pilot_rule_text_hash: pilotEnabled ? BOM_WRITE_RULE_TEXT_HASH : null,
      three_source_env: THREE_SOURCE_ENFORCE_ENV,
      three_source_mode: threeSourceEnabled ? THREE_SOURCE_MODE : "disabled",
      three_source_enabled: threeSourceEnabled,
      get pilot_degraded() {
        return pilotEnabled && pilotSession.degraded === true;
      },
      get pilot_degraded_reason() {
        return pilotEnabled && pilotSession.degraded
          ? pilotSession.degradedReason : null;
      },
      ...extraMeta,
    },
  };
  if (activeGate && typeof activeGate.markHookLoaded === "function") {
    try { activeGate.markHookLoaded({ wrapAvailable: typeof wrap === "function" }); } catch { /* ignore */ }
  }
  return hook;
}
