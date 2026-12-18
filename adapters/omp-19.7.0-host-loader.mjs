// Exact-file Bun plugin loader for the version-locked OMP 19.7.0 SDK.
// The SDK source is transformed in memory only; installed files and user
// configuration are never written. Called by the opt-in enforce launcher
// before the CLI is dynamically imported.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OMP_VERIFY_NATIVE_WRITE_SYMBOL,
  createOmpVerifyNativeWrite,
  injectOmpVerifyNativeWrite,
} from "./omp-19.7.0-native-write.mjs";

export const DEFAULT_OMP_SDK_PATH = fileURLToPath(
  new URL(
    "../.omp-19.7.0/node_modules/@oh-my-pi/pi-coding-agent/src/sdk.ts",
    import.meta.url,
  ),
);

const OMP_LSP_SETTINGS_URL = new URL(
  "../.omp-19.7.0/node_modules/@oh-my-pi/pi-coding-agent/src/lsp/settings.ts",
  import.meta.url,
).href;

let installed = false;

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export async function installOmpHostLoader({ sdkPath = DEFAULT_OMP_SDK_PATH } = {}) {
  if (installed) return { installed: true, sdkPath: path.resolve(sdkPath) };
  if (typeof Bun === "undefined" || typeof Bun.plugin !== "function") {
    throw new Error("Bun.plugin is unavailable");
  }

  const { cfgLspEnabled, cfgLspFormatOnWrite } = await import(OMP_LSP_SETTINGS_URL);
  const expectedSdkPath = path.resolve(sdkPath);
  const previousFactory = globalThis[OMP_VERIFY_NATIVE_WRITE_SYMBOL];
  globalThis[OMP_VERIFY_NATIVE_WRITE_SYMBOL] = (session) =>
    createOmpVerifyNativeWrite(session, {
      isLspEnabled: (current) => cfgLspEnabled.get(current.settings) === true,
      isLspFormatOnWrite: (current) => cfgLspFormatOnWrite.get(current.settings) === true,
    });

  try {
    Bun.plugin({
      name: "supervisor-omp-native-write-loader",
      setup(build) {
        build.onLoad({ filter: /[\\/]src[\\/]sdk\.ts$/ }, (args) => {
          if (!samePath(args.path, expectedSdkPath)) return undefined;
          const source = readFileSync(args.path, "utf8");
          const injected = injectOmpVerifyNativeWrite(source);
          return {
            contents: injected ?? source,
            loader: "ts",
          };
        });
      },
    });
  } catch (error) {
    if (previousFactory === undefined) {
      delete globalThis[OMP_VERIFY_NATIVE_WRITE_SYMBOL];
    } else {
      globalThis[OMP_VERIFY_NATIVE_WRITE_SYMBOL] = previousFactory;
    }
    throw error;
  }

  installed = true;
  return { installed: true, sdkPath: expectedSdkPath };
}
