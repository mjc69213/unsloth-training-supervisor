// Version-locked in-memory loader for the independent Pi enforcement entry.
// Instruments only Pi 1.9.0 dist/core/sdk.js and injects after the real
// extensionsResult is obtained, passing loaded extension identity into the
// default-off enforcement hook. Installed files are never modified.

import { pathToFileURL } from "node:url";
import path from "node:path";

let config = null;

export function initialize(data) {
  config = data;
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!config) return result;
  const sdkUrl = pathToFileURL(path.join(config.piRoot, "dist/core/sdk.js")).href;
  if (url !== sdkUrl) return result;
  const source = typeof result.source === "string"
    ? result.source
    : Buffer.from(result.source).toString("utf8");
  const marker = "    const extensionsResult = resourceLoader.getExtensions();";
  if (!source.includes(marker)) {
    throw new Error(
      `Pi ${config.piRoot} sdk.js shape mismatch; Pi enforce hook cannot apply`,
    );
  }
  const injection = [
    `import { instrumentPiEnforceSession as __supervisorInstrumentPiEnforceSession } from ${JSON.stringify(config.hookUrl)};`,
    source.replace(marker, [
      marker,
      `    await __supervisorInstrumentPiEnforceSession({ session, modelRuntime, options, extensionsResult, piRoot: ${JSON.stringify(config.piRoot)} });`,
    ].join("\n")),
  ].join("\n");
  return { ...result, source: injection };
}
