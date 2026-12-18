import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

async function loadEsbuild() {
  if (process.env.ESBUILD_MODULE) {
    return import(pathToFileURL(resolve(process.env.ESBUILD_MODULE)).href);
  }
  try {
    return await import("esbuild");
  } catch {
    throw new Error("esbuild is not installed; run with ESBUILD_MODULE=<path to esbuild/lib/main.js>");
  }
}

const esbuild = await loadEsbuild();

const scriptDir = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const install = args.includes("--install");
const positional = args.filter((arg) => !arg.startsWith("--"));
const outfile = resolve(positional[0] || join(scriptDir, "shadow-observer.bundle.mjs"));
const tempfile = `${outfile}.tmp-${process.pid}`;

try {
  await esbuild.build({
    entryPoints: [join(scriptDir, "adapters/shadow-observer.mjs")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: tempfile,
    external: [],
    minify: false,
    sourcemap: false,
    legalComments: "none",
    define: {
      "import.meta.url": "import.meta.url",
    },
    loader: {
      ".json": "json",
    },
  });
  renameSync(tempfile, outfile);
} catch (error) {
  rmSync(tempfile, { force: true });
  throw error;
}

const content = readFileSync(outfile, "utf-8");
const hash = createHash("sha256").update(content).digest("hex");
console.log(`Bundle built: ${outfile}`);
console.log(`SHA-256: ${hash}`);
console.log(`Size: ${content.length} bytes`);

if (install) {
  const home = process.env.USERPROFILE || process.env.HOME;
  if (!home) throw new Error("Cannot resolve home directory for --install");
  const targets = [
    join(home, ".omp", "agent", "extensions", "supervisor-shadow.mjs"),
    join(home, ".pi", "agent", "extensions", "supervisor-shadow.mjs"),
  ];
  for (const target of targets) {
    if (!existsSync(dirname(target))) {
      throw new Error(`Install directory not found: ${dirname(target)}`);
    }
    const staged = `${target}.tmp-${process.pid}`;
    try {
      copyFileSync(outfile, staged);
      renameSync(staged, target);
    } catch (error) {
      rmSync(staged, { force: true });
      throw error;
    }
    console.log(`Installed: ${target}`);
  }
}
