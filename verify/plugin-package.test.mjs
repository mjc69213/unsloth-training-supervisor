import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSemanticStreamCoordinator } from "../adapters/semantic-stream-coordinator.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(REPO, relativePath), "utf8"));
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

test("package and plugin manifests declare a versioned dual-host plugin", () => {
  const pkg = readJson("package.json");
  const manifest = readJson("plugin-manifest.json");

  assert.equal(pkg.name, "supervisor-pi-omp-plugin");
  assert.equal(manifest.name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/u);

  assert.deepEqual(pkg.pi.extensions, ["./plugin/pi.mjs"]);
  assert.deepEqual(pkg.omp.extensions, ["./plugin/omp.mjs"]);
  assert.equal(pkg.bin["supervisor-pi"], "./bin/supervisor-pi.mjs");
  assert.equal(pkg.bin["supervisor-omp"], "./bin/supervisor-omp.mjs");
  assert.equal(pkg.exports["./pi"], "./plugin/pi.mjs");
  assert.equal(pkg.exports["./omp"], "./plugin/omp.mjs");
  assert.equal(pkg.exports["./enforce/omp"], "./adapters/omp-production-enforce.mjs");
  assert.ok(pkg.files.includes("adapters"));
  assert.ok(pkg.files.includes("src"));
  assert.ok(pkg.files.includes("plugin"));
  assert.ok(pkg.files.includes("bin"));

  assert.equal(manifest.hosts.pi.extension, "./plugin/pi.mjs");
  assert.equal(manifest.hosts.pi.enforceWrapper, "./bin/supervisor-pi.mjs");
  assert.equal(manifest.hosts.omp.extension, "./plugin/omp.mjs");
  assert.equal(manifest.hosts.omp.enforceHook, "./adapters/omp-production-enforce.mjs");
  assert.equal(manifest.hosts.pi.runtimeContract, "./adapters/host-runtime-contract.mjs");
  assert.equal(manifest.hosts.omp.runtimeContract, "./adapters/host-runtime-contract.mjs");
  assert.equal(manifest.runtimeValidation.mode, "runtime_probe_capability");
  assert.equal(manifest.runtimeValidation.compatibilityOverrides, "./adapters/host-runtime-contract.mjs");

  const priority = manifest.capabilities.priority;
  assert.equal(priority.normalPath, "4b_model_first");
  assert.deepEqual(priority.deterministicFallbackTriggers, [
    "timeout",
    "error",
    "deadline",
    "breaker",
  ]);

  assert.equal(manifest.hosts.dsh.extension, "./plugin/dsh.mjs");
  assert.equal(manifest.hosts.dsh.enforceHook, "./adapters/dsh-production-enforce.mjs");
  assert.equal(manifest.hosts.dsh.runtimeContract, "./adapters/host-runtime-contract.mjs");
  for (const host of Object.values(manifest.hosts)) {
    assert.ok(existsSync(join(REPO, host.extension)), `${host.extension} exists`);
    if (host.enforceWrapper) {
      assert.ok(existsSync(join(REPO, host.enforceWrapper)), `${host.enforceWrapper} exists`);
    } else {
      assert.ok(existsSync(join(REPO, host.enforceHook)), `${host.enforceHook} exists`);
    }
    assert.ok(existsSync(join(REPO, host.runtimeContract)), `${host.runtimeContract} exists`);
  }
  for (const capability of Object.values(manifest.capabilities)) {
    assert.ok(existsSync(join(REPO, capability.runtime)), `${capability.runtime} exists`);
  }
});

test("Pi and OMP extension wrappers load as official extension factories", async () => {
  const piModule = await import(pathToFileURL(join(REPO, "plugin/pi.mjs")).href);
  const ompModule = await import(pathToFileURL(join(REPO, "plugin/omp.mjs")).href);
  assert.equal(typeof piModule.default, "function");
  assert.equal(typeof ompModule.default, "function");
  assert.equal(typeof piModule.createPiPlugin, "function");
  assert.equal(typeof ompModule.createOmpPlugin, "function");

  const previousLog = process.env.SUPERVISOR_SHADOW_LOG;
  const previousVersion = process.env.SUPERVISOR_SHADOW_HOST_VERSION;
  try {
    delete process.env.SUPERVISOR_SHADOW_LOG;
    delete process.env.SUPERVISOR_SHADOW_HOST_VERSION;
    piModule.default({ on() {} });
    ompModule.default({ on() {} });
  } finally {
    if (previousLog !== undefined) process.env.SUPERVISOR_SHADOW_LOG = previousLog;
    if (previousVersion !== undefined) process.env.SUPERVISOR_SHADOW_HOST_VERSION = previousVersion;
  }
});

test("build-plugin emits a versioned release with matching SHA-256 hashes", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "supervisor-plugin-package-"));
  const outDir = join(tempRoot, "release");
  let dependencyLink = null;
  try {
    const result = spawnSync(
      process.execPath,
      [join(REPO, "build-plugin.mjs"), "--out", outDir],
      { cwd: REPO, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.name, "supervisor-pi-omp-plugin");

    const releaseManifest = JSON.parse(
      readFileSync(join(outDir, "plugin-manifest.json"), "utf8"),
    );
    const releasePackage = JSON.parse(readFileSync(join(outDir, "package.json"), "utf8"));
    assert.ok(!releaseManifest.release.files.some((entry) => entry.path.startsWith("node_modules/")));
    assert.deepEqual(releasePackage.dependencies, readJson("package.json").dependencies);
    assert.equal(releaseManifest.name, releasePackage.name);
    assert.equal(releaseManifest.version, releasePackage.version);
    assert.equal(releaseManifest.release.file_count, releaseManifest.release.files.length);
    assert.match(releaseManifest.release.source_sha256, /^[0-9a-f]{64}$/u);
    assert.deepEqual(releasePackage.pi.extensions, ["./plugin/pi.mjs"]);
    assert.deepEqual(releasePackage.omp.extensions, ["./plugin/omp.mjs"]);

    for (const entry of releaseManifest.release.files) {
      const target = join(outDir, entry.path);
      assert.ok(existsSync(target), `built file exists: ${entry.path}`);
      const content = readFileSync(target);
      assert.equal(entry.bytes, content.length, `byte count: ${entry.path}`);
      assert.equal(entry.sha256, sha256(content), `sha256: ${entry.path}`);
    }

    dependencyLink = join(outDir, "node_modules");
    symlinkSync(join(REPO, "node_modules"), dependencyLink, "junction");
    const builtPi = await import(pathToFileURL(join(outDir, "plugin/pi.mjs")).href);
    const builtOmp = await import(pathToFileURL(join(outDir, "plugin/omp.mjs")).href);
    assert.equal(typeof builtPi.default, "function");
    assert.equal(typeof builtOmp.default, "function");
    assert.ok(existsSync(join(outDir, "bin/supervisor-pi.mjs")));
    assert.ok(existsSync(join(outDir, "bin/supervisor-omp.mjs")));
  } finally {
    if (dependencyLink) {
      try {
        unlinkSync(dependencyLink);
      } catch {
        rmSync(dependencyLink, { force: true });
      }
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

const SNAPSHOT_INPUT = {
  host: "pi",
  cwd: "C:/work",
  contextFiles: [{
    id: "AGENTS.md",
    rules: [{ id: "rule-a", text: "rule text", scope: "text" }],
  }],
  resolvedTtsrRules: [],
};

function cleanDeterministicOutcome() {
  return {
    status: "clean",
    reason: "no_deterministic_match",
    deterministic_uncovered_count: 0,
    deterministic_uncovered_rule_ids: [],
    model_calls: 0,
  };
}

async function runCheckpoint({ matcher, coordinatorOptions = {}, interactionId = "interaction-1" }) {
  const logs = [];
  const coordinator = createSemanticStreamCoordinator({
    host: "pi",
    sessionId: "plugin-package-test",
    cwd: "C:/work",
    memoryCatalogProvider: null,
    matcher,
    log: (type, payload) => logs.push({ type, payload }),
    ...coordinatorOptions,
  });
  await coordinator.prepareSnapshot(SNAPSHOT_INPUT);
  const decision = await coordinator.checkCheckpoint({
    host: "pi",
    phase: "text_end",
    text: "candidate fragment",
    scope: "text",
    context: {
      promptId: `prompt-${interactionId}`,
      interactionId,
      request: "request",
    },
  });
  return { decision, logs, coordinator };
}

test("normal checkpoints stay 4B model-first and never invoke deterministic fallback", async () => {
  let modelCalls = 0;
  let deterministicCalls = 0;
  const { decision } = await runCheckpoint({
    matcher: {
      async check() {
        modelCalls += 1;
        return { status: "clean", reason: "no_match_full_coverage", model_calls: 1 };
      },
      async checkDeterministic() {
        deterministicCalls += 1;
        return cleanDeterministicOutcome();
      },
    },
  });
  assert.equal(decision.action, "allow");
  assert.equal(modelCalls, 1);
  assert.equal(deterministicCalls, 0);
});

test("model timeout enters deterministic fallback once", async () => {
  let deterministicCalls = 0;
  const { decision, logs } = await runCheckpoint({
    matcher: {
      async check() {
        const error = new Error("semantic timeout");
        error.code = "timeout";
        throw error;
      },
      async checkDeterministic() {
        deterministicCalls += 1;
        return cleanDeterministicOutcome();
      },
    },
  });
  assert.equal(decision.action, "allow");
  assert.equal(decision.reason, "deterministic_fallback_clean");
  assert.equal(deterministicCalls, 1);
  const fallbackLog = logs.find((entry) =>
    entry.type === "semantic_stream" && entry.payload.deterministic_fallback === true);
  assert.ok(fallbackLog, "fallback telemetry is emitted");
});

test("model error enters deterministic fallback once", async () => {
  let deterministicCalls = 0;
  const { decision } = await runCheckpoint({
    matcher: {
      async check() {
        throw new Error("model error");
      },
      async checkDeterministic() {
        deterministicCalls += 1;
        return cleanDeterministicOutcome();
      },
    },
  });
  assert.equal(decision.reason, "deterministic_fallback_clean");
  assert.equal(deterministicCalls, 1);
});

test("deadline exhaustion after a model call enters deterministic fallback", async () => {
  let clock = 0;
  let modelCalls = 0;
  let deterministicCalls = 0;
  const { decision } = await runCheckpoint({
    coordinatorOptions: { budgetMs: 50, now: () => clock },
    matcher: {
      async check() {
        modelCalls += 1;
        clock = 100;
        return { status: "clean", reason: "no_match_full_coverage", model_calls: 1 };
      },
      async checkDeterministic() {
        deterministicCalls += 1;
        return cleanDeterministicOutcome();
      },
    },
  });
  assert.equal(modelCalls, 1);
  assert.equal(deterministicCalls, 1);
  assert.equal(decision.reason, "deterministic_fallback_clean");
});

test("open breaker skips the model and enters deterministic fallback", async () => {
  let modelCalls = 0;
  let deterministicCalls = 0;
  const matcher = {
    async check() {
      modelCalls += 1;
      throw new Error("model unavailable");
    },
    async checkDeterministic() {
      deterministicCalls += 1;
      return {
        ...cleanDeterministicOutcome(),
        deterministic_uncovered_count: 1,
        deterministic_uncovered_rule_ids: ["rule-a"],
      };
    },
  };
  const coordinator = createSemanticStreamCoordinator({
    host: "pi",
    sessionId: "plugin-breaker-test",
    cwd: "C:/work",
    memoryCatalogProvider: null,
    matcher,
    breakerThreshold: 1,
    breakerCooldownMs: 60_000,
    unstructuredProsePolicy: "degrade",
  });
  await coordinator.prepareSnapshot(SNAPSHOT_INPUT);
  const checkpoint = (interactionId) => coordinator.checkCheckpoint({
    host: "pi",
    phase: "text_end",
    text: "candidate fragment",
    scope: "text",
    context: { promptId: `prompt-${interactionId}`, interactionId, request: "request" },
  });

  const first = await checkpoint("interaction-a");
  assert.equal(first.action, "allow");
  assert.equal(modelCalls, 1);
  assert.equal(deterministicCalls, 1);

  const second = await checkpoint("interaction-b");
  assert.equal(second.action, "allow");
  assert.equal(second.reason, "circuit_open");
  assert.equal(modelCalls, 1, "open breaker does not call the model again");
  assert.equal(deterministicCalls, 2);
});
