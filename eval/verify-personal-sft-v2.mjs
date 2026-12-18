import fs from "node:fs";
import path from "node:path";

const root = process.argv[2] ?? "datasets/personal-supervisor-v2";
const readJsonl = (name) =>
  fs.readFileSync(path.join(root, name), "utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);

const manifest = readJsonl("manifest.jsonl");
const splits = Object.fromEntries(
  ["train", "validation", "test"].map((split) => [split, readJsonl(`${split}.jsonl`)]),
);
const failures = [];
const fail = (check, detail) => failures.push({ check, detail });

const bySplit = new Map();
for (const row of manifest) {
  if (!bySplit.has(row.split)) bySplit.set(row.split, []);
  bySplit.get(row.split).push(row);
}

let allow = 0;
let nonAllow = 0;
let markers = 0;
const sampleIds = new Set();
const groupSplits = new Map();
const sessionSplits = new Map();
const semanticSplits = new Map();

for (const [split, rows] of Object.entries(splits)) {
  const manifestRows = bySplit.get(split) ?? [];
  if (rows.length !== manifestRows.length) fail("count_manifest", { split, rows: rows.length, manifest: manifestRows.length });
  for (let index = 0; index < rows.length; index += 1) {
    const record = rows[index];
    const meta = manifestRows[index];
    const at = `${split}:${index + 1}`;
    if (!meta) {
      fail("manifest_missing", at);
      continue;
    }
    if (meta.line !== index + 1) fail("manifest_line", { at, line: meta.line });
    if (sampleIds.has(meta.sample_id)) fail("sample_id_unique", meta.sample_id);
    sampleIds.add(meta.sample_id);
    for (const key of ["source_refs", "source_type", "label_type", "layer", "layers", "group", "facts_basis", "limitations"]) {
      if (!(key in meta)) fail("manifest_field", { at, key });
    }
    const messages = record.messages;
    if (!Array.isArray(messages) || messages.length !== 3) {
      fail("chatml_shape", { at, length: messages?.length });
      continue;
    }
    if (messages[0].role !== "system" || messages[1].role !== "user" || messages[2].role !== "assistant") {
      fail("chatml_roles", at);
    }
    let user;
    let verdict;
    try {
      user = JSON.parse(messages[1].content);
      verdict = JSON.parse(messages[2].content);
    } catch (error) {
      fail("json_parse", { at, error: String(error) });
      continue;
    }
    if (!user.projection || !Array.isArray(user.allowed_rule_ids) || !user.echo) fail("user_shape", at);
    if (user.echo.event_id !== verdict.event_id || user.echo.rule_version !== verdict.rule_version || user.echo.expires_at !== verdict.expires_at) {
      fail("echo_alignment", at);
    }
    if (verdict.event_id !== meta.event_id) fail("manifest_event_id", { at, event: verdict.event_id, meta: meta.event_id });
    const arrays = [verdict.rule_ids, verdict.observations, verdict.required_actions, verdict.evidence_refs];
    if (verdict.decision === "allow") {
      allow += 1;
      if (!arrays.every((value) => Array.isArray(value) && value.length === 0)) fail("allow_empty", at);
      if (meta.layer !== null) fail("allow_layer_null", { at, layer: meta.layer });
      if (verdict.observations.length !== 0) fail("allow_observations", at);
    } else {
      nonAllow += 1;
      if (!Array.isArray(verdict.observations) || verdict.observations.length === 0) fail("nonallow_observations", at);
      if (verdict.observations?.[0] !== `layer:${meta.layer}`) fail("layer_marker", { at, first: verdict.observations?.[0], layer: meta.layer });
      if (meta.layer_marker !== `layer:${meta.layer}`) fail("manifest_marker", { at, marker: meta.layer_marker });
      if (!Array.isArray(verdict.evidence_refs) || verdict.evidence_refs.length === 0) fail("nonallow_evidence", at);
      markers += 1;
    }
    const group = meta.group?.component_id ?? "group:missing";
    if (!groupSplits.has(group)) groupSplits.set(group, new Set());
    groupSplits.get(group).add(split);
    const refs = meta.source_refs ?? {};
    if (refs.session_ref) {
      if (!sessionSplits.has(refs.session_ref)) sessionSplits.set(refs.session_ref, new Set());
      sessionSplits.get(refs.session_ref).add(split);
    }
    if (refs.semantic_key) {
      if (!semanticSplits.has(refs.semantic_key)) semanticSplits.set(refs.semantic_key, new Set());
      semanticSplits.get(refs.semantic_key).add(split);
    }
    const facts = user.projection.facts ?? {};
    if ("scenario" in facts || "extract" in facts) fail("input_provenance_leak", at);
    if (meta.source_type !== "observed_history" && user.allowed_rule_ids.length !== 12) {
      fail("scenario_candidate_set", { at, size: user.allowed_rule_ids.length });
    }
  }
}

const cross = (map) => [...map.entries()].filter(([, set]) => set.size > 1);
for (const [name, map] of [["component", groupSplits], ["session", sessionSplits], ["semantic", semanticSplits]]) {
  const groups = cross(map);
  if (groups.length) fail(`zero_cross_${name}`, groups.slice(0, 5).map(([key, set]) => [key, [...set]]));
}

const report = {
  ok: failures.length === 0,
  split_counts: Object.fromEntries(Object.entries(splits).map(([split, rows]) => [split, rows.length])),
  manifest_rows: manifest.length,
  allow,
  non_allow: nonAllow,
  markers,
  unique_sample_ids: sampleIds.size,
  zero_cross: {
    components: cross(groupSplits).length,
    sessions: cross(sessionSplits).length,
    semantics: cross(semanticSplits).length,
  },
  failures,
};
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exitCode = 1;
