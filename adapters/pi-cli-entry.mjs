// Version-locked project-local Pi CLI launcher for Pi 1.9.0.
// Loads installed unbundled CLI + in-memory loader hook; never writes installed files.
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
const loaderUrl = new URL("./pi-cli-loader.mjs", import.meta.url).href;
const hookUrl = new URL("./pi-cli-hook.mjs", import.meta.url).href;
register(loaderUrl, import.meta.url, { data: { piRoot: PI_ROOT, hookUrl } });
await import(pathToFileURL(path.join(PI_ROOT, validation.layout.files.cli)).href);
