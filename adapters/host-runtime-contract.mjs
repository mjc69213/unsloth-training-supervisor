// Central host runtime contract: runtime package probing, capability validation,
// and optional version-specific path/anchor compatibility overrides.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OMP_NATIVE_WRITE_SDK_ANCHOR } from "./omp-19.7.0-native-write.mjs";

export const HOST_VERSION_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

const PI_DEFAULT_LAYOUT = Object.freeze({
  files: Object.freeze({
    sdk: "dist/core/sdk.js",
    cli: "dist/cli.js",
    runtimeMarker: "dist/core/agent-session.js",
    writeDefinition: "dist/core/tools/write.js",
  }),
  sdkMarker: "    const extensionsResult = resourceLoader.getExtensions();",
  sdkAnchor: null,
});

const OMP_DEFAULT_LAYOUT = Object.freeze({
  files: Object.freeze({
    sdk: "src/sdk.ts",
    cli: "src/cli.ts",
    lspSettings: "src/lsp/settings.ts",
  }),
  sdkMarker: null,
  sdkAnchor: OMP_NATIVE_WRITE_SDK_ANCHOR,
});

// DSH is an installed desktop host: its runtime is validated through the
// injected host context rather than by assuming a Node package directory.
const DSH_DEFAULT_LAYOUT = Object.freeze({
  files: Object.freeze({}),
  sdkMarker: null,
  sdkAnchor: null,
});

const PI_MANAGED_INSTALL_PARTS = Object.freeze([".pi", "agent", "install"]);
const PI_MANAGED_PACKAGE_PARTS = Object.freeze([
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
]);
// Used only when Pi's own current-version pointer is absent or malformed; must
// stay the newest release the Pi layout in this contract was verified against.
export const PI_MANAGED_FALLBACK_VERSION = "1.10.0";
const PI_MANAGED_VERSION_PATTERN = /^[0-9A-Za-z._+-]+$/u;

// Mirrors ~/.pi/agent/bin/pi-launcher.js: the installed release that Pi itself
// runs is whatever <install>/current-version names, so the supervisor default
// follows that published value instead of pinning a release directory.
export function resolvePiManagedPackageRoot({ home = null } = {}) {
  const baseHome = typeof home === "string" && home.length > 0 ? home : homedir();
  const installRoot = join(baseHome, ...PI_MANAGED_INSTALL_PARTS);
  let release = PI_MANAGED_FALLBACK_VERSION;
  try {
    const current = readFileSync(join(installRoot, "current-version"), "utf8").trim();
    if (
      current &&
      current !== "." &&
      current !== ".." &&
      PI_MANAGED_VERSION_PATTERN.test(current)
    ) {
      release = current;
    }
  } catch {
    // Missing/unreadable pointer: keep the verified fallback release.
  }
  return join(installRoot, "releases", release, ...PI_MANAGED_PACKAGE_PARTS);
}

// Optional overrides keyed by actual package version for path/anchor differences.
// Unknown versions use the default layout; this table is never an allowlist.
export const HOST_VERSION_COMPATIBILITY = Object.freeze({
  pi: Object.freeze({
    "1.9.0": PI_DEFAULT_LAYOUT,
    "1.10.0": PI_DEFAULT_LAYOUT,
  }),
  omp: Object.freeze({
    "19.7.0": OMP_DEFAULT_LAYOUT,
  }),
});

const PI_WRITE_DEFINITION_SHA256 =
  "0e9daec15a5001cafe651db391aed63a463c346d29b60e6dc91ef09477fd22f5";

export const HOST_RUNTIME_CONTRACTS = Object.freeze({
  pi: Object.freeze({
    host: "pi",
    packageName: "@earendil-works/pi-coding-agent",
    packageRootEnv: "SUPERVISOR_PI_PACKAGE_ROOT",
    // Getter so the value tracks Pi's current-version pointer on each read.
    get defaultPackageRoot() {
      return resolvePiManagedPackageRoot();
    },
    defaultLayout: PI_DEFAULT_LAYOUT,
    writeDefinitionSha256: PI_WRITE_DEFINITION_SHA256,
  }),
  omp: Object.freeze({
    host: "omp",
    packageName: "@oh-my-pi/pi-coding-agent",
    packageRootEnv: "SUPERVISOR_OMP_PACKAGE_ROOT",
    defaultPackageRoot: fileURLToPath(
      new URL(
        "../.omp-19.7.0/node_modules/@oh-my-pi/pi-coding-agent",
        import.meta.url,
      ),
    ),
    defaultLayout: OMP_DEFAULT_LAYOUT,
    writeDefinitionSha256: null,
  }),
  dsh: Object.freeze({
    host: "dsh",
    packageName: "deepseek-harness",
    packageRootEnv: "SUPERVISOR_DSH_PACKAGE_ROOT",
    defaultPackageRoot: null,
    defaultLayout: DSH_DEFAULT_LAYOUT,
    writeDefinitionSha256: null,
    capabilityProbe: "host_context",
  }),
});

export function getHostRuntimeContract(host) {
  const contract = HOST_RUNTIME_CONTRACTS[host];
  if (!contract) {
    throw new Error(`Unknown host runtime contract: ${String(host)}`);
  }
  return contract;
}

export function resolveHostPackageRoot(
  host,
  { root = null, env = process.env, home = null } = {},
) {
  const contract = getHostRuntimeContract(host);
  if (typeof root === "string" && root.length > 0) return root;
  const configured = env?.[contract.packageRootEnv];
  if (typeof configured === "string" && configured.length > 0) return configured;
  if (host === "pi") return resolvePiManagedPackageRoot({ home });
  return contract.defaultPackageRoot;
}

export function readHostPackageManifest(packageRoot) {
  return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
}

export function validateDshHostCapabilities({
  ctx = null,
  env = process.env,
  version = null,
} = {}) {
  const base = {
    host: "dsh",
    packageName: "deepseek-harness",
    packageRoot: "dsh-host-context",
  };
  const resolvedVersion = typeof version === "string" && version.trim()
    ? version.trim()
    : (typeof env?.SUPERVISOR_DSH_HOST_VERSION === "string" && env.SUPERVISOR_DSH_HOST_VERSION.trim()
      ? env.SUPERVISOR_DSH_HOST_VERSION.trim()
      : "unavailable");
  const capabilities = {
    events: typeof ctx?.on === "function",
    llm: Boolean(ctx?.llm || typeof ctx?.get === "function"),
    tools: Boolean(ctx?.tools || typeof ctx?.get === "function"),
    agents: Boolean(ctx?.agents || typeof ctx?.get === "function"),
  };
  if (!capabilities.events || !capabilities.llm || !capabilities.tools) {
    return {
      ok: false,
      ...base,
      version: resolvedVersion,
      layout: null,
      reason: "dsh_host_capability_missing",
      capabilities,
    };
  }
  return {
    ok: true,
    ...base,
    version: resolvedVersion,
    layout: null,
    reason: null,
    capabilities,
  };
}

export function resolveHostLayout(host, version) {
  const contract = getHostRuntimeContract(host);
  const override = HOST_VERSION_COMPATIBILITY[host]?.[version] ?? {};
  const base = contract.defaultLayout;
  return Object.freeze({
    files: Object.freeze({ ...base.files, ...(override.files ?? {}) }),
    sdkMarker: override.sdkMarker !== undefined ? override.sdkMarker : base.sdkMarker,
    sdkAnchor: override.sdkAnchor !== undefined ? override.sdkAnchor : base.sdkAnchor,
  });
}

function failure(base, reason, { version = null, layout = null, extra = {} } = {}) {
  return { ok: false, ...base, version, layout, reason, ...extra };
}

export function validateHostPackage(
  host,
  {
    root = null,
    packageRoot = null,
    env = process.env,
    verifyWriteDefinition = false,
  } = {},
) {
  const contract = getHostRuntimeContract(host);
  const resolvedRoot = typeof packageRoot === "string" && packageRoot.length > 0
    ? packageRoot
    : resolveHostPackageRoot(host, { root, env });
  const base = {
    host: contract.host,
    packageName: contract.packageName,
    packageRoot: resolvedRoot,
  };

  let manifest;
  try {
    manifest = readHostPackageManifest(resolvedRoot);
  } catch {
    return failure(base, "host_package_unavailable");
  }

  const version = typeof manifest?.version === "string" ? manifest.version : null;
  if (manifest?.name !== contract.packageName) {
    return failure(base, "package_name_mismatch", { version });
  }
  if (!version || !HOST_VERSION_PATTERN.test(version)) {
    return failure(base, "version_format_invalid", { version });
  }

  const layout = resolveHostLayout(host, version);
  const missing = [];
  for (const relativePath of Object.values(layout.files)) {
    try {
      if (!statSync(join(resolvedRoot, relativePath)).isFile()) missing.push(relativePath);
    } catch {
      missing.push(relativePath);
    }
  }
  if (missing.length > 0) {
    return failure(base, "required_file_missing", { version, layout, extra: { missing } });
  }

  let sdkSource;
  try {
    sdkSource = readFileSync(join(resolvedRoot, layout.files.sdk), "utf8");
  } catch {
    return failure(base, "host_package_unavailable", { version, layout });
  }
  if (typeof layout.sdkMarker === "string" && !sdkSource.includes(layout.sdkMarker)) {
    return failure(base, "sdk_marker_mismatch", { version, layout });
  }
  if (typeof layout.sdkAnchor === "string") {
    const first = sdkSource.indexOf(layout.sdkAnchor);
    const second = first === -1
      ? -1
      : sdkSource.indexOf(layout.sdkAnchor, first + layout.sdkAnchor.length);
    if (first === -1 || second !== -1) {
      return failure(base, "sdk_anchor_mismatch", { version, layout });
    }
  }

  if (verifyWriteDefinition && contract.writeDefinitionSha256) {
    let writeSource;
    try {
      writeSource = readFileSync(
        join(resolvedRoot, layout.files.writeDefinition),
      );
    } catch {
      return failure(base, "write_definition_unavailable", { version, layout });
    }
    const hash = createHash("sha256").update(writeSource).digest("hex");
    if (hash !== contract.writeDefinitionSha256) {
      return failure(base, "write_definition_hash_mismatch", { version, layout });
    }
  }

  return { ok: true, ...base, version, layout, reason: null };
}
