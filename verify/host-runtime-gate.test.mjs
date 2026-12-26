import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHostRuntimeGate,
  readHostRuntimeState,
  resolveHostRuntimeSelection,
} from "../adapters/host-runtime-state.mjs";
import { readHostPackageManifest, resolveHostPackageRoot } from "../adapters/host-runtime-contract.mjs";
import { createPiStreamFilter, stableInteractionTurnId } from "../adapters/pi-stream-filter.mjs";
import { createOmpStreamFilter } from "../adapters/omp-stream-filter.mjs";

const MODEL = Object.freeze({ id: "fixture-model", provider: "fixture", api: "fixture-api" });
const PI_ROOT = resolveHostPackageRoot("pi");
const OMP_ROOT = resolveHostPackageRoot("omp");
// The default Pi root follows the machine's current-version pointer, so the
// expected version comes from the installed manifest rather than a literal.
const PI_VERSION = readHostPackageManifest(PI_ROOT).version;
const OMP_VERSION = "19.7.0";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "host-runtime-gate-"));
}

function consume(stream) {
  return (async () => {
    const events = [];
    for await (const event of stream) events.push(event);
    const result = typeof stream.result === "function" ? await stream.result() : undefined;
    return { events, result };
  })();
}

function textEvents(text) {
  return [
    { type: "start" },
    { type: "text_start", contentIndex: 0 },
    { type: "text_delta", contentIndex: 0, delta: text },
    { type: "text_end", contentIndex: 0, content: text },
    { type: "done", reason: "stop" },
  ];
}

function makeFilter(host, { upstreamFactory, coordinator, gate }) {
  if (host === "pi") {
    return createPiStreamFilter({ upstreamFactory, coordinator, gate });
  }
  return createOmpStreamFilter({
    createStreamFilter: (options) => createPiStreamFilter(options),
    upstreamFactory,
    coordinator,
    gate,
  });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

test("handshake missing blocks Pi and OMP first requests before upstream", async () => {
  for (const [host, packageRoot, version] of [
    ["pi", PI_ROOT, PI_VERSION],
    ["omp", OMP_ROOT, OMP_VERSION],
  ]) {
    const dir = tempDir();
    try {
      const statePath = join(dir, "runtime.state.json");
      const logPath = join(dir, "enforce.jsonl");
      const gate = createHostRuntimeGate({
        host,
        env: {},
        packageRoot,
        statePath,
        logPath,
        cwd: dir,
        now: () => Date.now(),
      });
      const context = { messages: [{ role: "user", content: "SECRET_USER_REQUEST" }] };
      let upstreamCalls = 0;
      const filter = makeFilter(host, {
        upstreamFactory: () => {
          upstreamCalls += 1;
          return (async function* generate() {
            for (const event of textEvents("unsafe release")) yield event;
          })();
        },
        coordinator: { checkCheckpoint: async () => ({ action: "allow" }) },
        gate,
      });
      const out = await consume(filter(MODEL, context, {}));
      assert.equal(upstreamCalls, 0);
      assert.equal(out.events.some((event) => event?.type === "error"), true);
      assert.equal(gate.hookLoaded, false);
      assert.equal(gate.wrapCalled, false);
      assert.equal(gate.handshakeStatus, "pending");
      const state = readJson(statePath);
      const rejection = Object.values(state.rejected_candidates)
        .find((entry) => entry.reason === "hook_handshake_missing");
      assert.ok(rejection);
      assert.equal(state.last_known_good, null);
      const logText = readFileSync(logPath, "utf8");
      assert.equal(logText.includes("SECRET_USER_REQUEST"), false);
      assert.equal(logText.includes("unsafe release"), false);
      assert.equal(logText.includes(packageRoot), false);
      assert.equal(version.length > 0, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("handshake plus snapshot and semantic decision releases first output and confirms LKG", async () => {
  for (const [host, packageRoot, version] of [
    ["pi", PI_ROOT, PI_VERSION],
    ["omp", OMP_ROOT, OMP_VERSION],
  ]) {
    const dir = tempDir();
    try {
      const statePath = join(dir, "runtime.state.json");
      const logPath = join(dir, "enforce.jsonl");
      const gate = createHostRuntimeGate({
        host,
        env: {},
        packageRoot,
        statePath,
        logPath,
        cwd: dir,
        now: () => Date.now(),
      });
      gate.markHookLoaded({ wrapAvailable: true });
      gate.markWrapCalled();
      assert.equal(gate.handshakeStatus, "confirmed");
      assert.equal(readJson(statePath).last_known_good, null);
      const context = { messages: [{ role: "user", content: "SECRET_USER_REQUEST" }] };
      const reviewTurnId = stableInteractionTurnId(context, host, { deterministicOnly: true });
      assert.ok(reviewTurnId);
      gate.observeEvent("rule_snapshot", {
        status: "ready",
        catalog_hash: "catalog-hash",
      }, { review_turn_id: reviewTurnId });
      assert.equal(gate.beforeRelease({ reviewTurnId }).allow, false);
      assert.equal(readJson(statePath).last_known_good, null);
      gate.observeEvent("semantic_stream", {
        action: "allow",
        status: "clean",
        reason: "no_match_full_coverage",
      }, { review_turn_id: reviewTurnId });
      let upstreamCalls = 0;
      const filter = makeFilter(host, {
        upstreamFactory: () => {
          upstreamCalls += 1;
          return (async function* generate() {
            for (const event of textEvents("safe-original")) yield event;
          })();
        },
        coordinator: { checkCheckpoint: async () => ({ action: "allow" }) },
        gate,
      });
      const out = await consume(filter(MODEL, context, {}));
      assert.equal(upstreamCalls, 1);
      assert.equal(JSON.stringify(out.events).includes("safe-original"), true);
      const state = readJson(statePath);
      assert.equal(state.last_known_good.version, version);
      assert.equal(state.last_known_good.package_root_sha256.length, 64);
      const logText = readFileSync(logPath, "utf8");
      assert.equal(logText.includes("SECRET_USER_REQUEST"), false);
      assert.equal(logText.includes(packageRoot), false);
      assert.equal(JSON.parse(logText.trim().split(/\r?\n/u)[0]).status, "hook_loaded");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("deterministic fallback and retry/stop decisions satisfy the first-request gate", async () => {
  const dir = tempDir();
  try {
    const statePath = join(dir, "runtime.state.json");
    const logPath = join(dir, "enforce.jsonl");
    const gate = createHostRuntimeGate({
      host: "pi",
      env: {},
      packageRoot: PI_ROOT,
      statePath,
      logPath,
      cwd: dir,
      now: () => Date.now(),
    });
    gate.markHookLoaded({ wrapAvailable: true });
    gate.markWrapCalled();

    const timeoutTurn = "interaction-timeout";
    gate.observeEvent("rule_snapshot", { status: "ready" }, { review_turn_id: timeoutTurn });
    gate.observeEvent("semantic_stream", {
      action: "allow",
      status: "failed",
      reason: "interaction_budget_exhausted",
      deterministic_fallback: true,
    }, { review_turn_id: timeoutTurn });
    assert.equal(gate.beforeRelease({ reviewTurnId: timeoutTurn }).allow, true);
    assert.equal(readJson(statePath).last_known_good.version, PI_VERSION);

    const retryTurn = "interaction-retry";
    gate.observeEvent("rule_snapshot", { status: "ready" }, { review_turn_id: retryTurn });
    gate.observeEvent("semantic_stream", {
      action: "retry",
      status: "violation",
      reason: "violation_detected",
    }, { review_turn_id: retryTurn });
    assert.equal(gate.beforeRelease({ reviewTurnId: retryTurn }).allow, true);

    const stopTurn = "interaction-stop";
    gate.observeEvent("rule_snapshot", { status: "ready" }, { review_turn_id: stopTurn });
    gate.observeEvent("semantic_stream", {
      action: "stop",
      status: "violation",
      reason: "correction_limit_exceeded",
    }, { review_turn_id: stopTurn });
    assert.equal(gate.beforeRelease({ reviewTurnId: stopTurn }).allow, true);

    const invalidTurn = "interaction-invalid";
    gate.observeEvent("rule_snapshot", { status: "ready" }, { review_turn_id: invalidTurn });
    gate.observeEvent("semantic_stream", {
      action: "allow",
      status: "failed",
      reason: "matcher_failed",
      deterministic_fallback: false,
    }, { review_turn_id: invalidTurn });
    const invalid = gate.beforeRelease({ reviewTurnId: invalidTurn });
    assert.equal(invalid.allow, false);
    assert.equal(invalid.reason, "first_decision_missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("candidate failure rolls back to last-known-good and expired state recovers", () => {
  const dir = tempDir();
  try {
    const statePath = join(dir, "runtime.state.json");
    const logPath = join(dir, "enforce.jsonl");
    const now = Date.now();
    const old = new Date(now - 3600_000).toISOString();
    const future = new Date(now + 3600_000).toISOString();
    const baseState = {
      schema_version: 1,
      host: "pi",
      updated_at: old,
      last_known_good: {
        package_name: "@earendil-works/pi-coding-agent",
        version: PI_VERSION,
        package_root: PI_ROOT,
        package_root_sha256: sha256(PI_ROOT),
        layout_fingerprint: "a".repeat(64),
        validated_at: old,
        confirmed_at: old,
      },
      rejected_candidates: {},
      active_sessions: {},
    };
    writeFileSync(statePath, JSON.stringify(baseState, null, 2), "utf8");
    const invalidRoot = join(dir, "missing-package-root");
    const rollback = resolveHostRuntimeSelection({
      host: "pi",
      root: invalidRoot,
      env: {},
      statePath,
      logPath,
      cwd: dir,
      now,
    });
    assert.equal(rollback.ok, true);
    assert.equal(rollback.selectedViaRollback, true);
    assert.equal(rollback.packageRoot, PI_ROOT);
    assert.equal(rollback.rollbackFromVersion, null);
    assert.equal(readJson(statePath).last_known_good.version, PI_VERSION);
    const logText = readFileSync(logPath, "utf8");
    assert.equal(logText.includes(invalidRoot), false);
    assert.equal(logText.includes(PI_ROOT), false);
    const rollbackReceipt = JSON.parse(logText.trim().split(/\r?\n/u)[0]);
    assert.equal(rollbackReceipt.rollback_used, true);
    assert.equal(rollbackReceipt.rollback_from_version, "unavailable");
    assert.equal(rollbackReceipt.last_known_good_version, PI_VERSION);

    const candidateKey = `${sha256(PI_ROOT)}:${PI_VERSION}`;
    const expiredState = {
      ...baseState,
      updated_at: new Date(now).toISOString(),
      rejected_candidates: {
        [candidateKey]: {
          reason: "first_decision_missing",
          failed_at: old,
          expires_at: old,
        },
      },
      active_sessions: {
        stale: { pid: 0, expires_at: old, first_request: "pending" },
      },
    };
    writeFileSync(statePath, JSON.stringify(expiredState, null, 2), "utf8");
    const loaded = readHostRuntimeState({ host: "pi", env: {}, statePath, now });
    assert.equal(Object.keys(loaded.state.rejected_candidates).length, 0);
    assert.equal(Object.keys(loaded.state.active_sessions).length, 0);
    const recovered = resolveHostRuntimeSelection({
      host: "pi",
      root: PI_ROOT,
      env: {},
      statePath,
      logPath: join(dir, "recovered.jsonl"),
      cwd: dir,
      now,
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.selectedViaRollback, false);
    assert.equal(recovered.packageRoot, PI_ROOT);

    const activeRejectedState = {
      ...baseState,
      rejected_candidates: {
        [candidateKey]: {
          reason: "first_decision_missing",
          failed_at: new Date(now).toISOString(),
          expires_at: future,
        },
      },
    };
    writeFileSync(statePath, JSON.stringify(activeRejectedState, null, 2), "utf8");
    const rejectedFallback = resolveHostRuntimeSelection({
      host: "pi",
      root: PI_ROOT,
      env: {},
      statePath,
      logPath: join(dir, "rejected-fallback.jsonl"),
      cwd: dir,
      now,
    });
    assert.equal(rejectedFallback.ok, true);
    assert.equal(rejectedFallback.selectedViaRollback, true);

    writeFileSync(statePath, JSON.stringify({
      ...baseState,
      last_known_good: null,
    }, null, 2), "utf8");
    const noLkg = resolveHostRuntimeSelection({
      host: "pi",
      root: invalidRoot,
      env: {},
      statePath,
      logPath: join(dir, "no-lkg.jsonl"),
      cwd: dir,
      now,
    });
    assert.equal(noLkg.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state write failure preserves same-process handshake but never bypasses missing first decision", () => {
  const dir = tempDir();
  try {
    const statePath = join(dir, "state-is-directory");
    mkdirSync(statePath, { recursive: true });
    const logPath = join(dir, "enforce.jsonl");
    const gate = createHostRuntimeGate({
      host: "pi",
      env: {},
      packageRoot: PI_ROOT,
      statePath,
      logPath,
      cwd: dir,
      now: () => Date.now(),
    });
    gate.markHookLoaded({ wrapAvailable: true });
    gate.markWrapCalled();
    assert.equal(gate.handshakeStatus, "confirmed");
    assert.equal(gate.stateStatus, "failed");
    assert.equal(gate.beforeAttempt({ reviewTurnId: "turn-1" }).allow, true);
    const missing = gate.beforeRelease({ reviewTurnId: "turn-1" });
    assert.equal(missing.allow, false);
    assert.equal(missing.reason, "rule_snapshot_missing");
    gate.observeEvent("rule_snapshot", { status: "ready" }, { review_turn_id: "turn-1" });
    const missingDecision = gate.beforeRelease({ reviewTurnId: "turn-1" });
    assert.equal(missingDecision.allow, false);
    assert.equal(missingDecision.reason, "first_decision_missing");
    gate.observeEvent("semantic_stream", {
      action: "stop",
      status: "violation",
    }, { review_turn_id: "turn-1" });
    assert.equal(gate.beforeRelease({ reviewTurnId: "turn-1" }).allow, true);
    assert.equal(gate.stateStatus, "failed");
    assert.equal(existsSync(statePath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
