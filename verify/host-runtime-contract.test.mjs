import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  HOST_RUNTIME_CONTRACTS,
  HOST_VERSION_COMPATIBILITY,
  PI_MANAGED_FALLBACK_VERSION,
  getHostRuntimeContract,
  resolveHostLayout,
  resolveHostPackageRoot,
  validateHostPackage,
} from "../adapters/host-runtime-contract.mjs";
import { OMP_NATIVE_WRITE_SDK_ANCHOR } from "../adapters/omp-19.7.0-native-write.mjs";
import { DEFAULT_OMP_SDK_PATH } from "../adapters/omp-19.7.0-host-loader.mjs";

const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const OMP_PACKAGE_NAME = "@oh-my-pi/pi-coding-agent";

function writePiPackage(root, {
  name = PI_PACKAGE_NAME,
  version = "1.9.1",
  sdkSource = "    const extensionsResult = resourceLoader.getExtensions();\n",
} = {}) {
  mkdirSync(path.join(root, "dist", "core", "tools"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name, version }), "utf8");
  writeFileSync(path.join(root, "dist", "cli.js"), "export {};\n", "utf8");
  writeFileSync(path.join(root, "dist", "core", "sdk.js"), sdkSource, "utf8");
  writeFileSync(path.join(root, "dist", "core", "agent-session.js"), "export {};\n", "utf8");
  writeFileSync(path.join(root, "dist", "core", "tools", "write.js"), "export {};\n", "utf8");
}

function writeOmpPackage(root, {
  name = OMP_PACKAGE_NAME,
  version = "20.0.0",
  sdkSource = `${OMP_NATIVE_WRITE_SDK_ANCHOR}\n`,
} = {}) {
  mkdirSync(path.join(root, "src", "lsp"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name, version }), "utf8");
  writeFileSync(path.join(root, "src", "cli.ts"), "export {};\n", "utf8");
  writeFileSync(path.join(root, "src", "sdk.ts"), sdkSource, "utf8");
  writeFileSync(path.join(root, "src", "lsp", "settings.ts"), "export {};\n", "utf8");
}

test("host runtime contracts support probing and optional compatibility overrides", () => {
  assert.equal(HOST_RUNTIME_CONTRACTS.pi.packageName, PI_PACKAGE_NAME);
  assert.equal(HOST_RUNTIME_CONTRACTS.pi.packageRootEnv, "SUPERVISOR_PI_PACKAGE_ROOT");
  assert.equal(HOST_RUNTIME_CONTRACTS.omp.packageName, OMP_PACKAGE_NAME);
  assert.equal(HOST_RUNTIME_CONTRACTS.omp.packageRootEnv, "SUPERVISOR_OMP_PACKAGE_ROOT");
  assert.equal("supportedVersions" in HOST_RUNTIME_CONTRACTS.pi, false);
  assert.equal(HOST_VERSION_COMPATIBILITY.pi["1.9.0"], HOST_RUNTIME_CONTRACTS.pi.defaultLayout);
  assert.equal(HOST_VERSION_COMPATIBILITY.pi["1.10.0"], HOST_RUNTIME_CONTRACTS.pi.defaultLayout);
  assert.deepEqual(
    resolveHostLayout("pi", "99.0.0"),
    HOST_RUNTIME_CONTRACTS.pi.defaultLayout,
  );
  assert.equal(
    DEFAULT_OMP_SDK_PATH,
    path.join(
      getHostRuntimeContract("omp").defaultPackageRoot,
      getHostRuntimeContract("omp").defaultLayout.files.sdk,
    ),
  );
});

test("host package roots prefer explicit root, then env, then contract default", () => {
  const pi = getHostRuntimeContract("pi");
  assert.equal(resolveHostPackageRoot("pi", { env: {} }), pi.defaultPackageRoot);
  assert.equal(
    resolveHostPackageRoot("pi", { env: { [pi.packageRootEnv]: "C:/custom/pi" } }),
    "C:/custom/pi",
  );
  assert.equal(
    resolveHostPackageRoot("pi", {
      root: "C:/explicit/pi",
      env: { [pi.packageRootEnv]: "C:/custom/pi" },
    }),
    "C:/explicit/pi",
  );
  assert.equal(resolveHostPackageRoot("pi", { root: "", env: {} }), pi.defaultPackageRoot);
});

test("pi default package root follows the managed install current-version pointer", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "host-runtime-contract-pi-"));
  try {
    const installRoot = path.join(home, ".pi", "agent", "install");
    const releaseRoot = path.join(
      installRoot,
      "releases",
      "1.10.0",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    writePiPackage(releaseRoot, { version: "1.10.0" });
    mkdirSync(installRoot, { recursive: true });
    writeFileSync(path.join(installRoot, "current-version"), "1.10.0\n", "utf8");

    assert.equal(resolveHostPackageRoot("pi", { env: {}, home }), releaseRoot);
    const validation = validateHostPackage("pi", { packageRoot: releaseRoot });
    assert.equal(validation.ok, true);
    assert.equal(validation.version, "1.10.0");
    assert.equal(validation.layout.sdkMarker, HOST_RUNTIME_CONTRACTS.pi.defaultLayout.sdkMarker);

    // A release distinct from PI_MANAGED_FALLBACK_VERSION proves the pointer
    // itself is followed instead of the fallback always winning.
    const pointerVersion = "1.9.0";
    const pointerRoot = path.join(
      installRoot,
      "releases",
      pointerVersion,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    writePiPackage(pointerRoot, { version: pointerVersion });
    writeFileSync(path.join(installRoot, "current-version"), `${pointerVersion}\n`, "utf8");
    assert.equal(resolveHostPackageRoot("pi", { env: {}, home }), pointerRoot);
    const pointerValidation = validateHostPackage("pi", { packageRoot: pointerRoot });
    assert.equal(pointerValidation.ok, true);
    assert.equal(pointerValidation.version, pointerVersion);

    const fallbackRoot = path.join(
      installRoot,
      "releases",
      PI_MANAGED_FALLBACK_VERSION,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    // Pointer values are single path segments only; traversal text falls back.
    writeFileSync(path.join(installRoot, "current-version"), "../escape\n", "utf8");
    assert.equal(resolveHostPackageRoot("pi", { env: {}, home }), fallbackRoot);
    rmSync(path.join(installRoot, "current-version"));
    assert.equal(resolveHostPackageRoot("pi", { env: {}, home }), fallbackRoot);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("non-fixed versions with structurally compatible manifests are accepted", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "host-runtime-contract-"));
  try {
    const piRoot = path.join(root, "pi-1.9.1");
    const ompRoot = path.join(root, "omp-20.0.0");
    writePiPackage(piRoot, { version: "1.9.1" });
    writeOmpPackage(ompRoot, { version: "20.0.0" });

    const pi = validateHostPackage("pi", { packageRoot: piRoot });
    assert.equal(pi.ok, true);
    assert.equal(pi.version, "1.9.1");
    assert.equal(pi.layout.files.sdk, "dist/core/sdk.js");

    const omp = validateHostPackage("omp", { packageRoot: ompRoot });
    assert.equal(omp.ok, true);
    assert.equal(omp.version, "20.0.0");
    assert.equal(omp.layout.files.sdk, "src/sdk.ts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("structural mismatches fail closed", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "host-runtime-contract-bad-"));
  try {
    const wrongName = path.join(root, "wrong-name");
    writePiPackage(wrongName, { name: "other-package" });
    assert.equal(
      validateHostPackage("pi", { packageRoot: wrongName }).reason,
      "package_name_mismatch",
    );

    const badVersion = path.join(root, "bad-version");
    writePiPackage(badVersion, { version: "latest" });
    assert.equal(
      validateHostPackage("pi", { packageRoot: badVersion }).reason,
      "version_format_invalid",
    );

    const missingFile = path.join(root, "missing-file");
    writePiPackage(missingFile);
    rmSync(path.join(missingFile, "dist", "cli.js"));
    const missing = validateHostPackage("pi", { packageRoot: missingFile });
    assert.equal(missing.reason, "required_file_missing");
    assert.deepEqual(missing.missing, ["dist/cli.js"]);

    const missingMarker = path.join(root, "missing-marker");
    writePiPackage(missingMarker, { sdkSource: "export const unrelated = true;\n" });
    assert.equal(
      validateHostPackage("pi", { packageRoot: missingMarker }).reason,
      "sdk_marker_mismatch",
    );

    const ambiguousAnchor = path.join(root, "ambiguous-anchor");
    writeOmpPackage(ambiguousAnchor, {
      sdkSource: `${OMP_NATIVE_WRITE_SDK_ANCHOR}\n${OMP_NATIVE_WRITE_SDK_ANCHOR}\n`,
    });
    assert.equal(
      validateHostPackage("omp", { packageRoot: ambiguousAnchor }).reason,
      "sdk_anchor_mismatch",
    );

    const wrongWriteHash = path.join(root, "wrong-write-hash");
    writePiPackage(wrongWriteHash);
    assert.equal(
      validateHostPackage("pi", {
        packageRoot: wrongWriteHash,
        verifyWriteDefinition: true,
      }).reason,
      "write_definition_hash_mismatch",
    );

    assert.equal(
      validateHostPackage("pi", { packageRoot: path.join(root, "missing") }).reason,
      "host_package_unavailable",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
