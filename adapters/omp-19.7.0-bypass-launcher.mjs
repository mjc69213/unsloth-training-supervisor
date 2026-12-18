#!/usr/bin/env bun
// Opt-in project-local bypass launcher for OMP 19.7.0.
// Reuses the existing version-pinned launcher and native hook seam, but
// selects the observation-only bypass hook. The bypass hook is default-off
// unless SUPERVISOR_OMP_BYPASS_PROJECTS explicitly includes this project.

import { fileURLToPath } from "node:url";

process.env.SUPERVISOR_OMP_STREAM_HOOK = fileURLToPath(
  new URL("./omp-production-bypass.mjs", import.meta.url),
);

await import("./omp-19.7.0-launcher.mjs");
