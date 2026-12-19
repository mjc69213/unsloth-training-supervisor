#!/usr/bin/env node
// Build a deterministic, versioned multi-host plugin release directory.
// The release copies the existing runtime sources as-is and records SHA-256
// hashes in plugin-manifest.json; it never duplicates rule logic or writes
// outside the requested output directory.

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(fileURLToPath(import.meta.url));
const COPY_ROOTS = [
  "adapters",
  "src",
  "plugin",
  "bin",
  "eval/lib",
  "spec/event-envelope.schema.json",
  "spec/rules.registry.json",
  "plugin-manifest.json",
  "README.md",
];
const COPY_EXTENSIONS = new Set([".mjs", ".js", ".json", ".md", ".yml"]);

function parseArgs(argv) {
  let out = "dist/supervisor-plugin";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") {
      const value = argv[index + 1];
      if (!value) throw new Error("--out requires a directory path");
      out = value;
      index += 1;
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { out };
}

function toPosix(value) {
  return value.split(sep).join("/");
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function collectFiles(rootRelative, acc) {
  const absolute = join(repoRoot, rootRelative);
  if (!existsSync(absolute)) return;
  const stat = statSync(absolute);
  if (stat.isFile()) {
    if (COPY_EXTENSIONS.has(extname(absolute).toLowerCase())) acc.push(toPosix(rootRelative));
    return;
  }
  if (!stat.isDirectory()) return;
  const entries = readdirSync(absolute, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    collectFiles(join(rootRelative, entry.name), acc);
  }
}

function validateReferences(manifest, paths, pkg = null) {
  const referenced = new Set();
  const add = (value) => {
    if (typeof value === "string" && value.startsWith("./")) referenced.add(toPosix(value.slice(2)));
  };
  for (const host of Object.values(manifest.hosts ?? {})) {
    add(host.extension);
    add(host.enforceWrapper);
    add(host.enforceLoader);
    add(host.enforceHook);
    add(host.runtimeContract);
  }
  for (const capability of Object.values(manifest.capabilities ?? {})) add(capability?.runtime);
  add(manifest.runtimeValidation?.compatibilityOverrides);
  if (typeof pkg?.dsh?.bundle?.patch === "string" && pkg.dsh.bundle.patch.startsWith("./")) {
    add(pkg.dsh.bundle.patch);
  }
  for (const path of referenced) {
    if (!paths.has(path)) throw new Error(`Manifest references missing file: ${path}`);
  }
}

const { out } = parseArgs(process.argv.slice(2));
const outDir = resolve(repoRoot, out);
if (outDir === repoRoot || repoRoot.startsWith(`${outDir}${sep}`)) {
  throw new Error(`Refusing unsafe output directory: ${outDir}`);
}

const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const sourceManifest = JSON.parse(readFileSync(join(repoRoot, "plugin-manifest.json"), "utf8"));
if (pkg.name !== sourceManifest.name || pkg.version !== sourceManifest.version) {
  throw new Error("package.json and plugin-manifest.json name/version must match");
}

const sourcePaths = [];
for (const root of COPY_ROOTS) collectFiles(root, sourcePaths);
sourcePaths.sort();
const sourcePathSet = new Set(sourcePaths);
validateReferences(sourceManifest, sourcePathSet, pkg);

const sourceHashes = [];
for (const relativePath of sourcePaths) {
  const content = readFileSync(join(repoRoot, relativePath));
  sourceHashes.push({ path: relativePath, sha256: sha256(content), bytes: content.length });
  const target = join(outDir, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, { mode: relativePath.startsWith("bin/") ? 0o755 : 0o644 });
}

const releasePackage = {
  name: pkg.name,
  version: pkg.version,
  private: pkg.private === true,
  type: pkg.type,
  description: pkg.description,
  bin: pkg.bin,
  exports: pkg.exports,
  pi: pkg.pi,
  omp: pkg.omp,
  dsh: pkg.dsh,
  supervisorPlugin: pkg.supervisorPlugin,
  dependencies: pkg.dependencies ?? {},
  files: [
    "adapters",
    "bin",
    "eval/lib",
    "plugin",
    "plugin-manifest.json",
    "spec/event-envelope.schema.json",
    "spec/rules.registry.json",
    "src",
    "README.md",
  ],
};
const releasePackageText = `${JSON.stringify(releasePackage, null, 2)}\n`;
writeFileSync(join(outDir, "package.json"), releasePackageText, { mode: 0o644 });
const sourceManifestHash = sourceHashes.find((entry) => entry.path === "plugin-manifest.json");
const releaseFiles = [
  ...sourceHashes.filter((entry) => entry.path !== "plugin-manifest.json"),
  {
    path: "package.json",
    sha256: sha256(Buffer.from(releasePackageText, "utf8")),
    bytes: Buffer.byteLength(releasePackageText),
  },
].sort((a, b) => a.path.localeCompare(b.path));
const sourceFingerprint = sha256(
  sourceHashes.map((entry) => `${entry.path}:${entry.sha256}`).join("\n"),
);
const releaseManifest = {
  ...sourceManifest,
  release: {
    source_sha256: sourceFingerprint,
    source_manifest_sha256: sourceManifestHash?.sha256 ?? null,
    file_count: releaseFiles.length,
    files: releaseFiles,
  },
};
writeFileSync(
  join(outDir, "plugin-manifest.json"),
  `${JSON.stringify(releaseManifest, null, 2)}\n`,
  { mode: 0o644 },
);

console.log(JSON.stringify({
  out: outDir,
  name: pkg.name,
  version: pkg.version,
  source_sha256: sourceFingerprint,
  files: releaseFiles.length,
}, null, 2));
