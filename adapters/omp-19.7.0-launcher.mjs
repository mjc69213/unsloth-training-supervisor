#!/usr/bin/env bun
// Project-local, version-pinned OMP launcher (19.7.0). It runs the isolated
// package source with the normal CLI path and enables the semantic stream hook
// only for this process; it never modifies global OMP config or omp.exe.
// SUPERVISOR_OMP_PACKAGE_ROOT can point at an alternate 19.7.0 package root.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const LOCKED_VERSION = "19.7.0";
const PACKAGE_ROOT = process.env.SUPERVISOR_OMP_PACKAGE_ROOT ||
  fileURLToPath(new URL("../.omp-19.7.0/node_modules/@oh-my-pi/pi-coding-agent", import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
if (pkg.version !== LOCKED_VERSION) {
  throw new Error(`OMP launcher locked to ${LOCKED_VERSION}, found ${pkg.version}`);
}

process.env.SUPERVISOR_OMP_STREAM_HOOK ||= fileURLToPath(
  new URL("./omp-session-stream.mjs", import.meta.url),
);

const { runCli } = await import(pathToFileURL(path.join(PACKAGE_ROOT, "src/cli.ts")).href);
await runCli(process.argv.slice(2));
