// Version-locked project-local Pi CLI launcher for opt-in production
// enforcement. Independent from the normal Pi entry; default-off unless the
// project allowlist env matches exactly. Never writes installed files or
// changes pi.cmd / the normal Pi launcher.

import { register } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

const LOCKED_VERSION = "1.9.0";
const PI_ROOT = process.env.SUPERVISOR_PI_PACKAGE_ROOT ||
  "C:/Users/mjc69/.pi/agent/install/releases/1.9.0/node_modules/@earendil-works/pi-coding-agent";
const pkg = JSON.parse(readFileSync(path.join(PI_ROOT, "package.json"), "utf8"));
if (pkg.version !== LOCKED_VERSION) {
  throw new Error(`Pi CLI entry locked to ${LOCKED_VERSION}, found ${pkg.version}`);
}
const loaderUrl = new URL("./pi-cli-enforce-loader.mjs", import.meta.url).href;
const hookUrl = new URL("./pi-production-enforce.mjs", import.meta.url).href;
register(loaderUrl, import.meta.url, { data: { piRoot: PI_ROOT, hookUrl } });
await import(pathToFileURL(path.join(PI_ROOT, "dist/cli.js")).href);
