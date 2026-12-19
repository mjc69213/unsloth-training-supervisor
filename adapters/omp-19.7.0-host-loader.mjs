// Exact-file Bun plugin loader for the version-locked OMP 19.7.0 SDK.
// The SDK source is transformed in memory only; installed files and user
// configuration are never written. Called by the opt-in enforce launcher
// before the CLI is dynamically imported.

import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  OMP_VERIFY_NATIVE_WRITE_SYMBOL,
  createOmpVerifyNativeWrite,
  injectOmpVerifyNativeWrite,
} from "./omp-19.7.0-native-write.mjs";
import {
  getHostRuntimeContract,
  resolveHostPackageRoot,
  validateHostPackage,
} from "./host-runtime-contract.mjs";

export const DEFAULT_OMP_PACKAGE_ROOT =
  getHostRuntimeContract("omp").defaultPackageRoot;
export const DEFAULT_OMP_SDK_PATH = path.join(
  DEFAULT_OMP_PACKAGE_ROOT,
  getHostRuntimeContract("omp").defaultLayout.files.sdk,
);

let installed = false;

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export async function installOmpHostLoader({
  sdkPath = null,
  packageRoot = null,
} = {}) {
  const resolvedPackageRoot = packageRoot
    ? path.resolve(packageRoot)
    : resolveHostPackageRoot("omp");
  const validation = validateHostPackage("omp", {
    packageRoot: resolvedPackageRoot,
  });
  if (!validation.ok) {
    throw new Error(
      `OMP host loader capability check failed: ${validation.reason} (found ${validation.version ?? "unavailable"})`,
    );
  }
  const expectedSdkPath = path.resolve(
    sdkPath ?? path.join(resolvedPackageRoot, validation.layout.files.sdk),
  );
  if (installed) return { installed: true, sdkPath: expectedSdkPath };
  if (typeof Bun === "undefined" || typeof Bun.plugin !== "function") {
    throw new Error("Bun.plugin is unavailable");
  }
  const lspSettingsUrl = pathToFileURL(
    path.join(resolvedPackageRoot, validation.layout.files.lspSettings),
  ).href;
  const { cfgLspEnabled, cfgLspFormatOnWrite } = await import(lspSettingsUrl);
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
          if (!injected) {
            throw new Error(`OMP SDK anchor mismatch in ${args.path}`);
          }
          return {
            contents: injected,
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
