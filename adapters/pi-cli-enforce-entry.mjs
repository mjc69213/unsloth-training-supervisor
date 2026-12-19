// Version-locked project-local Pi CLI launcher for opt-in production
// enforcement. Independent from the normal Pi entry; default-off unless the
// project allowlist env matches exactly. Never writes installed files or
// changes pi.cmd / the normal Pi launcher.

import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { validateHostPackage } from "./host-runtime-contract.mjs";

const validation = validateHostPackage("pi");
if (!validation.ok) {
  throw new Error(
    `Pi CLI entry capability check failed: ${validation.reason} (found ${validation.version ?? "unavailable"})`,
  );
}
const PI_ROOT = validation.packageRoot;
const loaderUrl = new URL("./pi-cli-enforce-loader.mjs", import.meta.url).href;
const hookUrl = new URL("./pi-production-enforce.mjs", import.meta.url).href;
register(loaderUrl, import.meta.url, { data: { piRoot: PI_ROOT, hookUrl } });
await import(pathToFileURL(path.join(PI_ROOT, validation.layout.files.cli)).href);
