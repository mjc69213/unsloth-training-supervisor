#!/usr/bin/env bun
// Project-local, version-pinned OMP launcher (19.7.0). It runs the isolated
// package source with the normal CLI path and enables the semantic stream hook
// only for this process; it never modifies global OMP config or omp.exe.
// SUPERVISOR_OMP_PACKAGE_ROOT can point at an alternate 19.7.0 package root.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateHostPackage } from "./host-runtime-contract.mjs";

const validation = validateHostPackage("omp");
if (!validation.ok) {
  throw new Error(
    `OMP launcher capability check failed: ${validation.reason} (found ${validation.version ?? "unavailable"})`,
  );
}
const PACKAGE_ROOT = validation.packageRoot;

process.env.SUPERVISOR_OMP_STREAM_HOOK ||= fileURLToPath(
  new URL("./omp-session-stream.mjs", import.meta.url),
);

const { runCli } = await import(
  pathToFileURL(path.join(PACKAGE_ROOT, validation.layout.files.cli)).href
);
await runCli(process.argv.slice(2));
