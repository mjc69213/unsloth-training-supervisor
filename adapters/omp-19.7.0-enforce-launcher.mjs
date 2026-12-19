#!/usr/bin/env bun
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  THREE_SOURCE_ENFORCE_ENV,
  THREE_SOURCE_OPT_IN_VALUE,
} from "./three-source-enforce.mjs";
import { resolveHostPackageRoot } from "./host-runtime-contract.mjs";

// Process-level opt-in enforcement launcher. Default OMP entry and the older
// observe-only bypass launcher remain untouched. Enablement requires
// SUPERVISOR_OMP_ENFORCE_PROJECTS to contain the current project, or the
// complete value "*" while three-source enforcement is opted in and the BOM
// pilot is not active.
process.env.SUPERVISOR_OMP_STREAM_HOOK = fileURLToPath(
  new URL("./omp-production-enforce.mjs", import.meta.url),
);

const PILOT_ENV = "SUPERVISOR_ON_DEMAND_BOM_PILOT";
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

function hostLoaderEnabled(env = process.env) {
  return env[PILOT_ENV] === "1" ||
    env[THREE_SOURCE_ENFORCE_ENV] === THREE_SOURCE_OPT_IN_VALUE;
}

async function installPilotLoaderIfAllowed() {
  if (!hostLoaderEnabled()) return;
  try {
    const { isProjectAllowed } = await import("./production-enforce-core.mjs");
    if (!isProjectAllowed(effectiveCwd(process.argv.slice(2)), process.env, PROJECTS_ENV)) {
      return;
    }
    const { installOmpHostLoader } = await import("./omp-19.7.0-host-loader.mjs");
    await installOmpHostLoader({ packageRoot: resolveHostPackageRoot("omp") });
  } catch {
    // Fail open: on any loader/plugin error keep the normal SDK load path.
  }
}

await installPilotLoaderIfAllowed();
await import("./omp-19.7.0-launcher.mjs");
