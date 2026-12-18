// Version-locked in-memory loader: instruments only Pi 1.9.0 dist/core/sdk.js.
// It does not modify installed package files; the transform lives for this process only.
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
