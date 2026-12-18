// Live candidate extraction for the enhancement loop.
//
// Reads the real AGENTS.md files and the bundled registry, then writes
// spec/rule-candidates.jsonl. It never promotes per-request delivery: disk
// presence and an observed memory-search hit are recorded as evidence states,
// while delivery stays unknown until a per-request receipt proves it.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadBundledRegistry } from "../../../eval/lib/registry.mjs";
import {
  createRuleCandidate, collectAgentsSegments, collectMagpieBlockCandidate,
  collectMagpieMemoryCandidates, stripCandidateForArtifact,
} from "../../../src/rule-candidate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "../../..");
const outPath = join(projectRoot, "spec", "rule-candidates.jsonl");

const registry = loadBundledRegistry();
const rows = [];

// Registry rules: version is the registry's rule digest; delivery stays
// unknown because a compiled rule is not the same thing as a delivered rule.
for (const rule of registry.rules.values()) {
  rows.push(createRuleCandidate({
    rule_id: rule.rule_id,
    source: { source_id: "src.registry.rules", source_kind: "registry_rule" },
    source_version: registry.ruleVersion(rule.rule_id),
    scope: rule.scope,
    priority: rule.priority,
    exceptions: rule.conflict?.overrides ?? [],
    evidence: { disk_exists: true },
  }));
}

// Magpie: one block-level candidate (wrapper marker only) plus one candidate
// per official memory-search source. The block can never claim per-id
// delivery; per-id rows stay unknown/not_delivered until a receipt exists.
rows.push(collectMagpieBlockCandidate({ source_id: "src.magpie.block" }));
const memorySources = [...registry.sources.values()]
  .filter((source) => source.source_kind === "magpie_memory" && /m_[a-z0-9]+/i.test(source.source_id))
  .map((source) => ({
    id: source.source_id.match(/m_[a-z0-9]+/i)[0],
    updated_at: source.source_updated_at,
    scope: ["request"],
    priority: 500,
  }));
rows.push(...collectMagpieMemoryCandidates({
  source_id: "src.magpie.memory.context",
  observations: memorySources,
}));

// Host AGENTS.md: per-segment hashes from the live files. Exact segment text
// is kept in memory for host-assembly matching but stripped from the artifact.
for (const [host, path, sourceId] of [
  ["omp", join(homedir(), ".omp", "agent", "AGENTS.md"), "src.agents.omp"],
  ["pi", join(homedir(), ".pi", "agent", "AGENTS.md"), "src.agents.pi"],
]) {
  if (!existsSync(path)) continue;
  const segments = collectAgentsSegments({
    host, source_id: sourceId, content: readFileSync(path, "utf8"),
  });
  rows.push(...segments.map(stripCandidateForArtifact));
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, { mode: 0o600 });

process.stdout.write(`${JSON.stringify({ path: outPath, rows: rows.length })}\n`);
