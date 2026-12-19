#!/usr/bin/env bun
import path from "node:path";
import { fileURLToPath } from "node:url";

// Process-level opt-in enforcement launcher. Default OMP entry and the older
// observe-only bypass launcher remain untouched. Enablement requires
// SUPERVISOR_OMP_ENFORCE_PROJECTS to contain the current project, or the
// complete value "*" while three-source enforcement is opted in and the BOM
// pilot is not active.
process.env.SUPERVISOR_OMP_STREAM_HOOK = fileURLToPath(
  new URL("./omp-production-enforce.mjs", import.meta.url),
);

const PROJECTS_ENV = "SUPERVISOR_OMP_ENFORCE_PROJECTS";

function effectiveCwd(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--cwd") {
      const value = argv[index + 1];
      if (typeof value === "string" && value.length > 0) return path.resolve(value);
      break;
    }
    if (arg.startsWith("--cwd=")) {
      const value = arg.slice("--cwd=".length);
      if (value.length > 0) return path.resolve(value);
      break;
    }
  }
  return path.resolve(process.cwd());
}

async function installHostLoaderIfAllowed() {
  const cwd = effectiveCwd(process.argv.slice(2));
  const { isProjectAllowed } = await import("./production-enforce-core.mjs");
  if (!isProjectAllowed(cwd, process.env, PROJECTS_ENV)) return;
  const {
    HOST_ROLLBACK_FROM_VERSION_ENV,
    HOST_ROLLBACK_REASON_ENV,
    HOST_ROLLBACK_USED_ENV,
    resolveHostRuntimeSelection,
  } = await import("./host-runtime-state.mjs");
  const selection = resolveHostRuntimeSelection({
    host: "omp",
    env: process.env,
    now: Date.now(),
    defaultLogPath: fileURLToPath(
      new URL("../logs/omp-production-enforce.jsonl", import.meta.url),
    ),
    cwd,
  });
  if (!selection.ok) {
    throw new Error(
      `OMP host package selection failed: ${selection.reason} (found ${selection.validation?.version ?? "unavailable"})`,
    );
  }
  process.env.SUPERVISOR_OMP_PACKAGE_ROOT = selection.packageRoot;
  if (selection.selectedViaRollback) {
    process.env[HOST_ROLLBACK_USED_ENV] = "1";
    process.env[HOST_ROLLBACK_FROM_VERSION_ENV] = selection.rollbackFromVersion ?? "unavailable";
    process.env[HOST_ROLLBACK_REASON_ENV] = selection.rollbackReason ?? "candidate_invalid";
  } else {
    delete process.env[HOST_ROLLBACK_USED_ENV];
    delete process.env[HOST_ROLLBACK_FROM_VERSION_ENV];
    delete process.env[HOST_ROLLBACK_REASON_ENV];
  }
  const { installOmpHostLoader } = await import("./omp-19.7.0-host-loader.mjs");
  await installOmpHostLoader({ packageRoot: selection.packageRoot });
}

await installHostLoaderIfAllowed();
await import("./omp-19.7.0-launcher.mjs");
