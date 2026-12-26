// Version-locked project-local Pi CLI launcher for opt-in production
// enforcement. Independent from the normal Pi entry; default-off unless the
// project allowlist env matches exactly. Never writes installed files or
// changes pi.cmd / the normal Pi launcher.

import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import {
  HOST_HOOK_SESSION_NONCE_ENV,
  HOST_ROLLBACK_FROM_VERSION_ENV,
  HOST_ROLLBACK_REASON_ENV,
  HOST_ROLLBACK_USED_ENV,
  resolveHostRuntimeSelection,
} from "./host-runtime-state.mjs";

const selection = resolveHostRuntimeSelection({
  host: "pi",
  env: process.env,
  now: Date.now(),
  defaultLogPath: fileURLToPath(
    new URL("../logs/pi-production-enforce.jsonl", import.meta.url),
  ),
  cwd: process.cwd(),
});
if (!selection.ok) {
  throw new Error(
    `Pi CLI entry capability check failed: ${selection.reason} (found ${selection.validation?.version ?? "unavailable"})`,
  );
}
const PI_ROOT = selection.packageRoot;
// pi-subagents resolves the child CLI during module initialization.
if (!process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT?.trim()) {
  process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT = PI_ROOT;
}
if (selection.selectedViaRollback) {
  process.env[HOST_ROLLBACK_USED_ENV] = "1";
  process.env[HOST_ROLLBACK_FROM_VERSION_ENV] = selection.rollbackFromVersion ?? "unavailable";
  process.env[HOST_ROLLBACK_REASON_ENV] = selection.rollbackReason ?? "candidate_invalid";
} else {
  delete process.env[HOST_ROLLBACK_USED_ENV];
  delete process.env[HOST_ROLLBACK_FROM_VERSION_ENV];
  delete process.env[HOST_ROLLBACK_REASON_ENV];
}
process.env[HOST_HOOK_SESSION_NONCE_ENV] = randomUUID();
const loaderUrl = new URL("./pi-cli-enforce-loader.mjs", import.meta.url).href;
const hookUrl = new URL("./pi-production-enforce.mjs", import.meta.url).href;
register(loaderUrl, import.meta.url, { data: { piRoot: PI_ROOT, hookUrl } });
await import(pathToFileURL(path.join(PI_ROOT, selection.validation.layout.files.cli)).href);
