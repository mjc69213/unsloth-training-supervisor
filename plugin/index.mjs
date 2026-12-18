import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));

export function loadPluginManifest() {
  return JSON.parse(readFileSync(path.join(pluginRoot, "..", "plugin-manifest.json"), "utf8"));
}

export const PLUGIN_MANIFEST = loadPluginManifest();
