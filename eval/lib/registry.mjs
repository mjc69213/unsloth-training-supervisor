// Loads the immutable rule registry shared with the rules slice and verifies
// its self-describing digest before any replay record is built or read.
//
// Static JSON imports keep this module bundle-safe: Bun inlines the JSON at
// build time, so the installed omp/pi extension no longer needs a copy of
// spec/ next to the bundle. `loadRegistry(path)` remains available for
// offline callers that want to verify a freshly-built registry file.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { hashObject, sha256Hex, canonicalize } from "./canonical.mjs";
// @ts-ignore - Bun/Node JSON modules
import envelopeSchema from "../../spec/event-envelope.schema.json" with { type: "json" };
// @ts-ignore - Bun/Node JSON modules
import bundledRegistry from "../../spec/rules.registry.json" with { type: "json" };

const here = dirname(fileURLToPath(import.meta.url));
export const EVAL_DIR = resolve(here, "..");
export const SUPERVISOR_DIR = resolve(EVAL_DIR, "..");
export const REGISTRY_PATH = resolve(SUPERVISOR_DIR, "spec/rules.registry.json");
export const SCHEMA_PATH = resolve(SUPERVISOR_DIR, "spec/event-envelope.schema.json");
export const BUNDLED_REGISTRY = bundledRegistry;
export const BUNDLED_ENVELOPE_SCHEMA = envelopeSchema;

export function loadRegistry(path = REGISTRY_PATH) {
  const registry = typeof path === "string"
    ? JSON.parse(readFileSync(path, "utf8"))
    : bundledRegistry;
  const bare = { ...registry };
  delete bare.registry_version;
  delete bare.content_hash;
  const digest = sha256Hex(canonicalize(bare));
  const expectedVersion = `rules-1-${digest}`;
  const expectedHash = `sha256:${digest}`;
  if (registry.registry_version !== expectedVersion) {
    throw new Error(
      `registry_version mismatch: file=${registry.registry_version} recomputed=${expectedVersion}`,
    );
  }
  if (registry.content_hash !== expectedHash) {
    throw new Error(`content_hash mismatch: file=${registry.content_hash} recomputed=${expectedHash}`);
  }
  const rules = new Map(registry.rules.map((rule) => [rule.rule_id, rule]));
  const sources = new Map(registry.sources.map((source) => [source.source_id, source]));
  return {
    raw: registry,
    version: registry.registry_version,
    contentHash: registry.content_hash,
    createdAt: registry.created_at,
    rules,
    sources,
    ruleVersion(ruleId) {
      const rule = rules.get(ruleId);
      if (!rule) throw new Error(`unknown rule_id ${ruleId}`);
      return rule.version;
    },
  };
}

// Convenience: load the bundled registry without filesystem access. Used by
// the installed omp/pi extension where spec/ is not shipped alongside.
export function loadBundledRegistry() {
  return loadRegistry(bundledRegistry);
}

export const SNAPSHOT_SOURCE_KINDS = new Set(["agents_md", "magpie_rule", "magpie_memory", "ttsr"]);

export function registrySourceKindForSnapshot(source) {
  if (source.source_kind === "ttsr_config") return "ttsr";
  return SNAPSHOT_SOURCE_KINDS.has(source.source_kind) ? source.source_kind : null;
}

export function ruleDigest(rule) {
  const bare = { ...rule };
  delete bare.version;
  return `r1-${sha256Hex(canonicalize(bare))}`;
}

export function assertRegistryRuleDigests(registry) {
  for (const rule of registry.rules.values()) {
    const recomputed = ruleDigest(rule);
    if (recomputed !== rule.version) {
      throw new Error(`rule version mismatch for ${rule.rule_id}: ${rule.version} != ${recomputed}`);
    }
  }
}

export function hashEventPayload(payload, content) {
  return hashObject({ payload, content: content ?? null });
}