// Version-locked in-memory loader for the independent Pi enforcement entry.
// Instruments only Pi 1.9.0 dist/core/sdk.js and injects after the real
// extensionsResult is obtained, passing loaded extension identity into the
// default-off enforcement hook. Installed files are never modified.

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
      `Pi ${config.piRoot} capability check failed: ${validation.reason}; Pi enforce hook cannot apply`,
    );
  }
  const source = typeof result.source === "string"
    ? result.source
    : Buffer.from(result.source).toString("utf8");
  const marker = layout.sdkMarker;
  if (typeof marker !== "string" || !source.includes(marker)) {
    throw new Error(
      `Pi ${config.piRoot} sdk.js shape mismatch; Pi enforce hook cannot apply`,
    );
  }
  const injection = [
    `import { instrumentPiEnforceSession as __supervisorInstrumentPiEnforceSession } from ${JSON.stringify(config.hookUrl)};`,
    source.replace(marker, [
      marker,
      `    const __supervisorPiEnforceResult = await __supervisorInstrumentPiEnforceSession({ session, modelRuntime, options, extensionsResult, piRoot: ${JSON.stringify(config.piRoot)} });`,
      `    if (__supervisorPiEnforceResult?.required && !__supervisorPiEnforceResult?.installed) {`,
      `      throw new Error(\`supervisor_pi_hook_handshake_failed:\${__supervisorPiEnforceResult?.reason ?? "unknown"}\`);`,
      `    }`,
    ].join("\n")),
  ].join("\n");
  return { ...result, source: injection };
}
