// Version-locked in-memory loader: instruments only Pi 1.9.0 dist/core/sdk.js.
// It does not modify installed package files; the transform lives for this process only.
import { pathToFileURL } from "node:url";
import path from "node:path";
import {
  getHostRuntimeContract,
  validateHostPackage,
} from "./host-runtime-contract.mjs";

let config = null;

export function initialize(data) {
  config = data
    ? { ...data, hostPackage: validateHostPackage("pi", { packageRoot: data.piRoot }) }
    : null;
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!config) return result;
  const validation = config.hostPackage;
  const layout = validation.ok
    ? validation.layout
    : getHostRuntimeContract("pi").defaultLayout;
  const sdkUrl = pathToFileURL(path.join(config.piRoot, layout.files.sdk)).href;
  if (url !== sdkUrl) return result;
  if (!validation.ok) {
    throw new Error(
      `Pi ${config.piRoot} capability check failed: ${validation.reason}; version-locked hook cannot apply`,
    );
  }
  const source = typeof result.source === "string"
    ? result.source
    : Buffer.from(result.source).toString("utf8");
  const marker = layout.sdkMarker;
  if (typeof marker !== "string" || !source.includes(marker)) {
    throw new Error(`Pi ${config.piRoot} sdk.js shape mismatch; version-locked hook cannot apply`);
  }
  const injection = [
    `import { instrumentPiCliSession as __supervisorInstrumentPiCliSession } from ${JSON.stringify(config.hookUrl)};`,
    source.replace(marker, [
      "    await __supervisorInstrumentPiCliSession({ session, modelRuntime, options });",
      marker,
    ].join("\n")),
  ].join("\n");
  return { ...result, source: injection };
}
