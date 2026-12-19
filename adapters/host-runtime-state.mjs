// Shared host-runtime session gate, hook handshake tracking, and
// last-known-good (LKG) selection for Pi and OMP enforcement wrappers.
// State is a small JSON file next to the enforcement log, guarded by the
// existing cross-process SharedCapacity lease and replaced atomically.

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SharedCapacity } from "../src/shared-capacity.mjs";
import {
  createReceiptWriter,
  isProjectAllowed,
  normalizeProjectPath,
  safeErrorCode,
  sha256Hex,
  truncateText,
} from "./production-enforce-core.mjs";
import {
  getHostRuntimeContract,
  resolveHostPackageRoot,
  validateHostPackage,
} from "./host-runtime-contract.mjs";

export const PI_ENFORCE_STATE_ENV = "SUPERVISOR_PI_ENFORCE_STATE_PATH";
export const OMP_ENFORCE_STATE_ENV = "SUPERVISOR_OMP_ENFORCE_STATE_PATH";
export const DSH_ENFORCE_STATE_ENV = "SUPERVISOR_DSH_ENFORCE_STATE_PATH";
export const HOST_HOOK_SESSION_NONCE_ENV = "SUPERVISOR_HOOK_SESSION_NONCE";
export const HOST_ROLLBACK_ENV = "SUPERVISOR_HOST_ROLLBACK";
export const HOST_ROLLBACK_USED_ENV = "SUPERVISOR_HOST_ROLLBACK_USED";
export const HOST_ROLLBACK_FROM_VERSION_ENV = "SUPERVISOR_HOST_ROLLBACK_FROM_VERSION";
export const HOST_ROLLBACK_REASON_ENV = "SUPERVISOR_HOST_ROLLBACK_REASON";

export const HOST_SESSION_TTL_MS = 10 * 60 * 1000;
export const HOST_REJECTION_TTL_MS = 10 * 60 * 1000;
const LOCK_TTL_MS = 2_000;
const STATE_SCHEMA_VERSION = 1;

function hostStateEnv(host) {
  if (host === "pi") return PI_ENFORCE_STATE_ENV;
  if (host === "dsh") return DSH_ENFORCE_STATE_ENV;
  return OMP_ENFORCE_STATE_ENV;
}

function hostLogEnv(host) {
  if (host === "pi") return "SUPERVISOR_PI_ENFORCE_LOG_PATH";
  if (host === "dsh") return "SUPERVISOR_DSH_ENFORCE_LOG_PATH";
  return "SUPERVISOR_OMP_ENFORCE_LOG_PATH";
}

export function defaultHostStatePath(host) {
  return fileURLToPath(
    new URL(`../logs/${host}-production-enforce.state.json`, import.meta.url),
  );
}

export function resolveHostStatePath(host, env = process.env, explicitPath = null) {
  if (typeof explicitPath === "string" && explicitPath.length > 0) return explicitPath;
  const fromEnv = env?.[hostStateEnv(host)];
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  return defaultHostStatePath(host);
}

function resolveHostLogPath(host, { env = process.env, logPath = null, defaultLogPath = null } = {}) {
  if (typeof logPath === "string" && logPath.length > 0) return logPath;
  const fromEnv = env?.[hostLogEnv(host)];
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  if (typeof defaultLogPath === "string" && defaultLogPath.length > 0) return defaultLogPath;
  return fileURLToPath(new URL(`../logs/${host}-production-enforce.jsonl`, import.meta.url));
}

function emptyState(host) {
  return {
    schema_version: STATE_SCHEMA_VERSION,
    host,
    updated_at: new Date(0).toISOString(),
    last_known_good: null,
    rejected_candidates: {},
    active_sessions: {},
  };
}

function timestampMs(value) {
  if (typeof value !== "string" || !value) return NaN;
  return Date.parse(value);
}

function isExpired(entry, now) {
  const expires = timestampMs(entry?.expires_at);
  return Number.isFinite(expires) && expires <= now;
}

function pruneState(state, now) {
  if (!state || typeof state !== "object") return;
  const sessions = state.active_sessions;
  if (sessions && typeof sessions === "object") {
    for (const [nonce, entry] of Object.entries(sessions)) {
      if (!entry || isExpired(entry, now)) {
        delete sessions[nonce];
      }
    }
  }
  const rejected = state.rejected_candidates;
  if (rejected && typeof rejected === "object") {
    for (const [key, entry] of Object.entries(rejected)) {
      if (!entry || isExpired(entry, now)) delete rejected[key];
    }
  }
}

function readStateFile(path, host, now) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "missing", state: emptyState(host) };
    }
    return { status: "failed", state: emptyState(host), reason: safeErrorCode(error) };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" ||
        parsed.schema_version !== STATE_SCHEMA_VERSION || parsed.host !== host) {
      return { status: "invalid", state: emptyState(host), reason: "state_shape_invalid" };
    }
    const state = {
      ...emptyState(host),
      ...parsed,
      last_known_good: parsed.last_known_good && typeof parsed.last_known_good === "object"
        ? parsed.last_known_good : null,
      rejected_candidates: parsed.rejected_candidates && typeof parsed.rejected_candidates === "object"
        ? { ...parsed.rejected_candidates } : {},
      active_sessions: parsed.active_sessions && typeof parsed.active_sessions === "object"
        ? { ...parsed.active_sessions } : {},
    };
    pruneState(state, now);
    return { status: "ok", state };
  } catch {
    return { status: "invalid", state: emptyState(host), reason: "state_json_invalid" };
  }
}

export function readHostRuntimeState({
  host,
  env = process.env,
  statePath = null,
  now = Date.now(),
} = {}) {
  const path = resolveHostStatePath(host, env, statePath);
  const loaded = readStateFile(path, host, now);
  return { ...loaded, path };
}

function writeAtomic(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp.${process.pid}.${randomUUID()}`;
  let fd;
  try {
    fd = openSync(tempPath, "w", 0o600);
    writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, path);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function updateState({
  host,
  env = process.env,
  statePath = null,
  now = Date.now(),
  mutate,
}) {
  const path = resolveHostStatePath(host, env, statePath);
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (error) {
    return { ok: false, status: "failed", reason: safeErrorCode(error), path };
  }
  const lockRoot = join(dirname(path), ".locks");
  let capacity;
  try {
    capacity = new SharedCapacity({
      root: lockRoot,
      name: `host-runtime-${host}`,
      capacity: 1,
      now: () => now,
    });
  } catch (error) {
    return { ok: false, status: "failed", reason: safeErrorCode(error), path };
  }
  const acquired = capacity.tryAcquire({
    owner: `${process.pid}:${hostname()}`,
    ttl_ms: LOCK_TTL_MS,
  });
  if (!acquired?.acquired) {
    return { ok: false, status: "busy", reason: "state_lock_busy", path };
  }
  try {
    const loaded = readStateFile(path, host, now);
    const state = loaded.state;
    pruneState(state, now);
    const result = mutate(state, now);
    state.updated_at = new Date(now).toISOString();
    writeAtomic(path, state);
    return { ok: true, status: "written", state, result, path };
  } catch (error) {
    return { ok: false, status: "failed", reason: safeErrorCode(error), path };
  } finally {
    try { capacity.release(acquired.lease); } catch { /* ignore */ }
  }
}

function capabilitySummary(validation) {
  const layout = validation?.layout;
  const files = layout?.files ? Object.values(layout.files).join(",") : "";
  return truncateText([
    `package=${validation?.packageName ?? "unavailable"}`,
    `version=${validation?.version ?? "unavailable"}`,
    `files=${files || "none"}`,
    `sdk_marker=${layout?.sdkMarker ? "present" : "none"}`,
    `sdk_anchor=${layout?.sdkAnchor ? "present" : "none"}`,
  ].join("|"), 120);
}

function candidateIdentity(validation, packageRoot) {
  const rootHash = sha256Hex(packageRoot ?? "");
  const version = validation?.version ?? "unknown";
  return {
    rootHash,
    version,
    key: `${rootHash}:${version}`,
    layoutFingerprint: sha256Hex(JSON.stringify({
      packageName: validation?.packageName ?? null,
      layout: validation?.layout ?? null,
    })),
  };
}

function projectIdFor(cwd) {
  const normalized = normalizeProjectPath(cwd ?? process.cwd());
  return normalized ? sha256Hex(normalized).slice(0, 16) : "unavailable";
}

function createReporter({
  host,
  env,
  logPath,
  defaultLogPath,
  log,
  cwd,
  projectId,
}) {
  return createReceiptWriter({
    enabled: true,
    logPath: resolveHostLogPath(host, { env, logPath, defaultLogPath }),
    log,
    projectId: projectId || projectIdFor(cwd),
    host,
  });
}

export function resolveHostRuntimeSelection({
  host,
  root = null,
  env = process.env,
  statePath = null,
  now = Date.now(),
  log = null,
  logPath = null,
  defaultLogPath = null,
  cwd = process.cwd(),
  projectId = undefined,
} = {}) {
  const candidateRoot = resolveHostPackageRoot(host, { root, env });
  const candidateValidation = validateHostPackage(host, { packageRoot: candidateRoot });
  const candidate = candidateIdentity(candidateValidation, candidateRoot);
  const loaded = readHostRuntimeState({ host, env, statePath, now });
  const state = loaded.state;
  let candidateReason = candidateValidation.ok ? null : candidateValidation.reason;
  if (candidateValidation.ok) {
    const rejected = state.rejected_candidates?.[candidate.key];
    if (rejected && !isExpired(rejected, now)) {
      candidateReason = `candidate_rejected_${rejected.reason ?? "unknown"}`;
    }
  }
  if (candidateValidation.ok && !candidateReason) {
    return {
      ok: true,
      host,
      selectedViaRollback: false,
      validation: candidateValidation,
      packageRoot: candidateRoot,
      candidate,
      stateStatus: loaded.status,
      rollbackFromVersion: null,
      rollbackReason: null,
      candidateReason: null,
    };
  }

  const rollbackEnabled = env?.[HOST_ROLLBACK_ENV] !== "0";
  const lkg = state.last_known_good;
  let lkgValidation = null;
  if (rollbackEnabled && lkg && typeof lkg.package_root === "string" && lkg.package_root) {
    lkgValidation = validateHostPackage(host, { packageRoot: lkg.package_root });
    if (lkgValidation.ok) {
      try {
        const reporter = createReporter({
          host,
          env,
          logPath,
          defaultLogPath,
          log,
          cwd,
          projectId,
        });
        reporter.emit("host_runtime", {
          action: "allow",
          status: "rollback",
          stage: "selection",
          kind: "last_known_good_rollback",
          reason: "candidate_failed",
          rollback_used: true,
          rollback_from_version: candidateValidation.version ?? "unavailable",
          rollback_reason: candidateReason ?? "candidate_invalid",
          last_known_good_version: lkg.version ?? lkgValidation.version ?? "unavailable",
          host_version: lkgValidation.version ?? "unavailable",
          package_root_sha256: candidate.rootHash,
          last_known_good_package_root_sha256: sha256Hex(lkg.package_root),
          capability_summary: capabilitySummary(lkgValidation),
          state_status: loaded.status,
        });
      } catch {
        // Receipt failure must not prevent a validated fallback selection.
      }
      return {
        ok: true,
        host,
        selectedViaRollback: true,
        validation: lkgValidation,
        packageRoot: lkg.package_root,
        candidate,
        stateStatus: loaded.status,
        rollbackFromVersion: candidateValidation.version ?? null,
        rollbackReason: candidateReason ?? "candidate_invalid",
        candidateReason,
      };
    }
    return {
      ok: false,
      host,
      reason: "last_known_good_invalid",
      candidateReason,
      validation: candidateValidation,
      packageRoot: candidateRoot,
      candidate,
      stateStatus: loaded.status,
    };
  }
  return {
    ok: false,
    host,
    reason: candidateReason ?? "candidate_invalid",
    validation: candidateValidation,
    packageRoot: candidateRoot,
    candidate,
    stateStatus: loaded.status,
  };
}

export function createHostRuntimeGate({
  host,
  env = process.env,
  root = null,
  packageRoot = null,
  validation = null,
  statePath = null,
  now = Date.now,
  log = null,
  logPath = null,
  defaultLogPath = null,
  cwd = process.cwd(),
  projectId = undefined,
  sessionNonce = null,
  sessionTtlMs = HOST_SESSION_TTL_MS,
  rejectionTtlMs = HOST_REJECTION_TTL_MS,
  writer = null,
} = {}) {
  const resolvedRoot = packageRoot
    ? packageRoot
    : resolveHostPackageRoot(host, { root, env });
  const currentValidation = validation ?? validateHostPackage(host, { packageRoot: resolvedRoot });
  const candidate = candidateIdentity(currentValidation, resolvedRoot);
  const capability = capabilitySummary(currentValidation);
  const nonce = typeof sessionNonce === "string" && sessionNonce
    ? sessionNonce
    : (typeof env?.[HOST_HOOK_SESSION_NONCE_ENV] === "string" && env[HOST_HOOK_SESSION_NONCE_ENV]
      ? env[HOST_HOOK_SESSION_NONCE_ENV]
      : randomUUID());
  const resolvedProjectId = projectId || projectIdFor(cwd);
  const receiptWriter = writer ?? createReceiptWriter({
    enabled: true,
    logPath: resolveHostLogPath(host, { env, logPath, defaultLogPath }),
    log,
    projectId: resolvedProjectId,
    host,
  });
  const selectedViaRollback = env?.[HOST_ROLLBACK_USED_ENV] === "1";
  const rollbackFromVersion = typeof env?.[HOST_ROLLBACK_FROM_VERSION_ENV] === "string" &&
    env[HOST_ROLLBACK_FROM_VERSION_ENV]
    ? env[HOST_ROLLBACK_FROM_VERSION_ENV] : null;
  const rollbackReason = typeof env?.[HOST_ROLLBACK_REASON_ENV] === "string" &&
    env[HOST_ROLLBACK_REASON_ENV]
    ? env[HOST_ROLLBACK_REASON_ENV] : null;

  let hookLoaded = false;
  let wrapAvailable = false;
  let wrapCalled = false;
  let handshakeStatus = currentValidation.ok ? "pending" : "failed";
  let handshakeReason = currentValidation.ok ? null : (currentValidation.reason ?? "validation_failed");
  let closed = false;
  let lastStateStatus = "pending";
  let lkgConfirmed = false;
  let gatePassedReported = false;
  const interactions = new Map();
  const blockedReported = new Set();

  function handshakeConfirmed() {
    return !closed && currentValidation.ok === true && hookLoaded && wrapCalled;
  }

  function baseMeta() {
    return {
      session_id: `${host}-production-enforce`,
      session_nonce: nonce,
      host_version: currentValidation.version ?? "unavailable",
      package_root_sha256: candidate.rootHash,
      capability_summary: capability,
      hook_loaded: hookLoaded,
      wrap_available: wrapAvailable,
      wrap_called: wrapCalled,
      handshake_status: handshakeStatus,
      handshake_reason: handshakeReason,
      selected_via_rollback: selectedViaRollback,
      rollback_used: selectedViaRollback,
      rollback_from_version: rollbackFromVersion,
      rollback_reason: rollbackReason,
      state_status: lastStateStatus,
    };
  }

  function persistSession(patch = {}) {
    const expiresAt = new Date(now() + sessionTtlMs).toISOString();
    const updated = updateState({
      host,
      env,
      statePath,
      now: now(),
      mutate(state) {
        const existing = state.active_sessions[nonce] ?? {};
        state.active_sessions[nonce] = {
          ...existing,
          pid: process.pid,
          hostname: hostname(),
          project_id: resolvedProjectId,
          package_root_sha256: candidate.rootHash,
          version: currentValidation.version ?? "unavailable",
          capability_summary: capability,
          hook_loaded: hookLoaded,
          wrap_available: wrapAvailable,
          wrap_called: wrapCalled,
          handshake: handshakeStatus,
          handshake_reason: handshakeReason,
          selected_via_rollback: selectedViaRollback,
          rollback_from_version: rollbackFromVersion,
          rollback_reason: rollbackReason,
          updated_at: new Date(now()).toISOString(),
          expires_at: expiresAt,
          ...patch,
        };
      },
    });
    lastStateStatus = updated.ok ? "written" : (updated.status ?? "failed");
    return updated;
  }

  function emitReceipt(event, payload, meta = {}) {
    try {
      receiptWriter.emit(event, payload, { ...baseMeta(), ...meta });
    } catch {
      // Telemetry must never affect enforcement.
    }
  }

  function markBlocked(reviewTurnId, reason, { force = false } = {}) {
    const key = `${reviewTurnId ?? "*"}:${reason}`;
    if (!force && blockedReported.has(key)) return;
    blockedReported.add(key);
    const interaction = reviewTurnId ? interactions.get(reviewTurnId) : null;
    if (interaction) {
      interaction.passed = false;
      interaction.blockedReason = reason;
      interaction.firstRequest = "blocked";
    }
    persistSession({ first_request: "blocked", gate_reason: reason });
    updateState({
      host,
      env,
      statePath,
      now: now(),
      mutate(state) {
        state.rejected_candidates[candidate.key] = {
          reason,
          failed_at: new Date(now()).toISOString(),
          expires_at: new Date(now() + rejectionTtlMs).toISOString(),
        };
        const existing = state.active_sessions[nonce] ?? {};
        state.active_sessions[nonce] = {
          ...existing,
          first_request: "blocked",
          first_request_at: new Date(now()).toISOString(),
          gate_reason: reason,
          expires_at: new Date(now() + sessionTtlMs).toISOString(),
        };
      },
    });
    emitReceipt("host_runtime", {
      action: "stop",
      status: "blocked",
      stage: "gate",
      kind: "first_request_gate_blocked",
      reason,
      gate_status: "blocked",
      gate_reason: reason,
    }, { review_turn_id: reviewTurnId ?? null });
  }

  function confirmLkg() {
    if (lkgConfirmed || !handshakeConfirmed()) return;
    lkgConfirmed = true;
    const confirmedAt = new Date(now()).toISOString();
    const updated = updateState({
      host,
      env,
      statePath,
      now: now(),
      mutate(state) {
        state.last_known_good = {
          package_name: currentValidation.packageName,
          version: currentValidation.version,
          package_root: resolvedRoot,
          package_root_sha256: candidate.rootHash,
          layout_fingerprint: candidate.layoutFingerprint,
          validated_at: new Date(now()).toISOString(),
          confirmed_at: confirmedAt,
        };
        delete state.rejected_candidates[candidate.key];
        const existing = state.active_sessions[nonce] ?? {};
        state.active_sessions[nonce] = {
          ...existing,
          first_request: "passed",
          first_request_at: confirmedAt,
          gate_reason: null,
          handshake: "confirmed",
          handshake_at: confirmedAt,
          expires_at: new Date(now() + sessionTtlMs).toISOString(),
        };
      },
    });
    lastStateStatus = updated.ok ? "written" : (updated.status ?? "failed");
    if (!gatePassedReported) {
      gatePassedReported = true;
      emitReceipt("host_runtime", {
        action: "allow",
        status: "passed",
        stage: "gate",
        kind: "first_request_gate_passed",
        reason: "closed_loop_decision_confirmed",
        gate_status: "passed",
        gate_reason: null,
        last_known_good_version: currentValidation.version ?? "unavailable",
        catalog_hash: sessionDecision?.catalog_hash ?? null,
        deterministic_fallback: sessionDecision?.deterministic_fallback === true,
      });
    }
  }

  let sessionSnapshot = null;
  let sessionDecision = null;

  function interactionFor(reviewTurnId) {
    if (!reviewTurnId) return null;
    let entry = interactions.get(reviewTurnId);
    if (!entry) {
      entry = { snapshot: null, decision: null, passed: false, firstRequest: "pending" };
      interactions.set(reviewTurnId, entry);
      while (interactions.size > 256) {
        interactions.delete(interactions.keys().next().value);
      }
    }
    return entry;
  }

  function reviewIdFrom(meta, payload) {
    for (const value of [meta?.review_turn_id, payload?.review_turn_id]) {
      if (typeof value === "string" && value) return value;
    }
    const key = typeof meta?.interaction_key === "string"
      ? meta.interaction_key
      : (typeof payload?.interaction_key === "string" ? payload.interaction_key : "");
    if (key.startsWith("turn:")) return key.slice(5);
    return null;
  }

  function observeEvent(event, payload = {}, meta = {}) {
    if (closed) return;
    const reviewTurnId = reviewIdFrom(meta, payload);
    const interaction = interactionFor(reviewTurnId);
    if (event === "rule_snapshot") {
      const status = typeof payload.status === "string" ? payload.status : "unknown";
      const ok = status === "ready" || status === "empty";
      const record = {
        ok,
        status,
        reason: payload.reason ?? null,
        catalog_hash: payload.catalog_hash ?? null,
      };
      if (interaction) interaction.snapshot = record;
      else if (!reviewTurnId) sessionSnapshot = record;
      // Snapshot events with a different review turn do not satisfy this turn.
      if (!reviewTurnId) sessionSnapshot = record;
      return;
    }
    if (event !== "semantic_stream") return;
    const action = payload.action;
    const status = payload.status;
    const deterministicFallback = payload.deterministic_fallback === true;
    const fallbackEvent = action === "fallback";
    const valid = fallbackEvent ||
      action === "retry" ||
      action === "stop" ||
      (action === "allow" && (
        status === "clean" ||
        status === "ready" ||
        status === "skipped" ||
        deterministicFallback
      ));
    const record = {
      valid,
      action: action ?? null,
      status: status ?? null,
      reason: payload.reason ?? null,
      deterministic_fallback: deterministicFallback,
      catalog_hash: payload.catalog_hash ?? null,
    };
    if (interaction && valid) interaction.decision = record;
    if (!reviewTurnId || valid) {
      if (!reviewTurnId) sessionDecision = record;
      else if (valid) sessionDecision = record;
    }
    if (valid && interaction && !interaction.decision) interaction.decision = record;
  }

  function beforeAttempt({ reviewTurnId = null } = {}) {
    if (!currentValidation.ok) {
      const reason = `capability_validation_failed:${currentValidation.reason ?? "invalid"}`;
      markBlocked(reviewTurnId, reason);
      return { allow: false, reason };
    }
    if (!hookLoaded || !wrapCalled) {
      const reason = "hook_handshake_missing";
      markBlocked(reviewTurnId, reason);
      return { allow: false, reason };
    }
    if (!handshakeConfirmed()) {
      const reason = handshakeReason ?? "hook_handshake_not_confirmed";
      markBlocked(reviewTurnId, reason);
      return { allow: false, reason };
    }
    return { allow: true };
  }

  function beforeRelease({ reviewTurnId = null, forceReason = null } = {}) {
    const attempt = beforeAttempt({ reviewTurnId });
    if (!attempt.allow) return attempt;
    const interaction = interactionFor(reviewTurnId);
    if (interaction?.passed) return { allow: true };
    const snapshot = interaction?.snapshot ?? (reviewTurnId ? null : sessionSnapshot);
    if (!snapshot) {
      const reason = forceReason ?? "rule_snapshot_missing";
      markBlocked(reviewTurnId, reason);
      return { allow: false, reason };
    }
    if (!snapshot.ok) {
      const reason = forceReason ?? (snapshot.status === "incomplete"
        ? "rule_snapshot_incomplete"
        : (snapshot.status === "failed" ? "rule_snapshot_failed" : "rule_snapshot_unavailable"));
      markBlocked(reviewTurnId, reason);
      return { allow: false, reason };
    }
    const decision = interaction ? interaction.decision : sessionDecision;
    if (!decision) {
      const reason = forceReason ?? "first_decision_missing";
      markBlocked(reviewTurnId, reason);
      return { allow: false, reason };
    }
    if (!decision.valid) {
      const reason = forceReason ?? `first_check_failed:${decision.reason ?? decision.status ?? "invalid"}`;
      markBlocked(reviewTurnId, reason);
      return { allow: false, reason };
    }
    if (interaction) {
      interaction.passed = true;
      interaction.firstRequest = "passed";
    }
    confirmLkg();
    return { allow: true };
  }

  return {
    host,
    sessionNonce: nonce,
    packageRoot: resolvedRoot,
    validation: currentValidation,
    candidate,
    capabilitySummary: capability,
    get hookLoaded() { return hookLoaded; },
    get wrapCalled() { return wrapCalled; },
    get handshakeStatus() { return handshakeStatus; },
    get stateStatus() { return lastStateStatus; },
    handshakeConfirmed,
    markHookLoaded({ wrapAvailable: available = true } = {}) {
      hookLoaded = true;
      wrapAvailable = Boolean(available);
      handshakeStatus = currentValidation.ok
        ? (wrapCalled ? "confirmed" : "loaded")
        : "failed";
      handshakeReason = currentValidation.ok ? null : (currentValidation.reason ?? "validation_failed");
      persistSession({ handshake: handshakeStatus });
      emitReceipt("host_runtime", {
        action: "allow",
        status: "hook_loaded",
        stage: "handshake",
        kind: "hook_loaded",
        reason: handshakeReason,
      });
      return { handshake_status: handshakeStatus };
    },
    markWrapCalled() {
      const first = !wrapCalled;
      wrapCalled = true;
      if (currentValidation.ok && hookLoaded) {
        handshakeStatus = "confirmed";
        handshakeReason = null;
      }
      if (first) {
        persistSession({ handshake: handshakeStatus });
        emitReceipt("host_runtime", {
          action: "allow",
          status: handshakeStatus === "confirmed" ? "handshake_confirmed" : "wrap_called",
          stage: "handshake",
          kind: "wrap_called",
          reason: handshakeReason,
          wrap_called: true,
        });
      }
      return { handshake_status: handshakeStatus };
    },
    observeEvent,
    beforeAttempt,
    beforeRelease,
    finishInteraction(reviewTurnId) {
      if (reviewTurnId) interactions.delete(reviewTurnId);
    },
    close() {
      if (closed) return { closed: true };
      closed = true;
      interactions.clear();
      blockedReported.clear();
      if (hookLoaded || wrapCalled) {
        const updated = updateState({
          host,
          env,
          statePath,
          now: now(),
          mutate(state) {
            if (state.active_sessions[nonce]) {
              state.active_sessions[nonce] = {
                ...state.active_sessions[nonce],
                finished_at: new Date(now()).toISOString(),
                expires_at: new Date(now()).toISOString(),
              };
            }
          },
        });
        lastStateStatus = updated.ok ? "written" : (updated.status ?? "failed");
      }
      return { closed: true };
    },
  };
}

export function assertOmpHookHandshakeReady({
  supervisorStreamHook = null,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const required = isProjectAllowed(cwd, env, "SUPERVISOR_OMP_ENFORCE_PROJECTS");
  if (!required) return { required: false, ok: true };
  if (!supervisorStreamHook || typeof supervisorStreamHook.wrap !== "function") {
    throw new Error("supervisor_omp_hook_handshake_failed");
  }
  return { required: true, ok: true };
}
