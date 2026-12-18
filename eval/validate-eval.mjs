#!/usr/bin/env node
// Offline validator for the locked replay set.
//
// It performs three independent checks:
//   1. every record validates against the strict 2020-12 ReplayInput schema;
//   2. every hash is recomputed from the stored projection, not trusted;
//   3. every real record resolves back to its sanitized source locator, with
//      strict toolCallId identity, and every derived fixture has an oracle
//      label produced by code (never by a model).
//
// The validator fails with a non-zero exit code. It never calls a model and
// never reads raw streams outside the sanitized evidence files.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { canonicalize, hashFile, hashObject } from "./lib/canonical.mjs";
import {
  EVAL_DIR,
  SUPERVISOR_DIR,
  SCHEMA_PATH,
  REGISTRY_PATH,
  loadRegistry,
  hashEventPayload,
} from "./lib/registry.mjs";
import { contentFingerprint } from "./lib/replay.mjs";

const ROOT = dirname(SUPERVISOR_DIR);
const errors = [];
const notes = [];
const fail = (message) => errors.push(message);
const assert = (condition, message) => {
  if (!condition) fail(message);
};

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readJsonl(path) {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function resolvePointer(node, pointer) {
  if (pointer === "" || pointer === "#") return node;
  const parts = pointer.replace(/^#?\//, "").split("/").filter(Boolean);
  let current = node;
  for (const raw of parts) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (current === null || typeof current !== "object" || !(key in current)) {
      throw new Error(`pointer ${pointer} does not resolve at ${key}`);
    }
    current = current[key];
  }
  return current;
}

function loadLocator(locator, cache) {
  const hash = locator.indexOf("#");
  if (hash < 0) throw new Error(`locator has no pointer: ${locator}`);
  const path = locator.slice(0, hash);
  const pointer = locator.slice(hash);
  let absolute = resolve(ROOT, path);
  if (!existsSync(absolute)) absolute = resolve(SUPERVISOR_DIR, path);
  if (!existsSync(absolute)) throw new Error(`locator file missing: ${path}`);
  if (pointer.startsWith("#/lines/")) {
    const lineNo = Number(pointer.slice("#/lines/".length));
    if (!cache.has(absolute)) {
      cache.set(absolute, readFileSync(absolute, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)));
    }
    const lines = cache.get(absolute);
    const line = lines[lineNo - 1];
    if (!line) throw new Error(`locator line ${lineNo} missing in ${path}`);
    return { kind: "jsonl", value: line, path, pointer, line: lineNo };
  }
  if (!cache.has(absolute)) cache.set(absolute, readJson(absolute));
  return { kind: "json", value: resolvePointer(cache.get(absolute), pointer), path, pointer };
}

function validateSchema(schema, records) {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  // The file's root $ref points at Event (the envelope); ReplayInput is one of
  // its $defs, so compile that definition explicitly.
  const validate = ajv.compile({ ...schema, $ref: "#/$defs/ReplayInput" });

  records.forEach((record, index) => {
    if (!validate(record)) {
      for (const error of validate.errors ?? []) {
        fail(`schema ${record.case_id ?? index}: ${error.instancePath || "/"} ${error.message}`);
      }
    }
  });
  return validate;
}

function checkSnapshot(record, snapshot, snapshotIds) {
  const { rule_snapshot_hash: declared, ...bare } = snapshot;
  const computed = hashObject(bare);
  assert(declared === computed, `${record.case_id}/${snapshot.turn_id}: snapshot hash mismatch`);
  assert(snapshot.rule_version === registry.version, `${record.case_id}: snapshot rule_version is not the registry version`);
  assert(snapshot.host === record.host, `${record.case_id}: snapshot host mismatch`);
  assert(snapshot.session_id === record.events[0]?.session_id, `${record.case_id}: snapshot session mismatch`);
  assert(snapshotIds.has(snapshot.rule_snapshot_hash), `${record.case_id}: snapshot not seen by events`);
  for (const source of snapshot.sources) {
    const registrySource = registry.sources.get(source.rule_source_id);
    assert(Boolean(registrySource), `${record.case_id}: snapshot source ${source.rule_source_id} is not in the registry`);
    if (registrySource) {
      assert(["agents_md", "magpie_rule", "magpie_memory", "ttsr", "ttsr_config"].includes(registrySource.source_kind), `${record.case_id}: snapshot source kind ${registrySource.source_kind} cannot back a snapshot`);
    }
  }
}

function checkEventChain(record, provenance, locatorCache, toolCallIds) {
  const events = record.events;
  const byId = new Map();
  const turnIds = new Set();
  const snapshotByTurn = new Map();
  for (const snapshot of record.rule_snapshots) {
    const list = snapshotByTurn.get(snapshot.turn_id) ?? [];
    list.push(snapshot);
    snapshotByTurn.set(snapshot.turn_id, list);
  }
  events.forEach((event, index) => {
    assert(event.sequence === index + 1, `${record.case_id}: event ${event.event_id} sequence ${event.sequence} != ${index + 1}`);
    assert(!byId.has(event.event_id), `${record.case_id}: duplicate event id ${event.event_id}`);
    byId.set(event.event_id, event);
    assert(event.host === record.host, `${record.case_id}: event host ${event.host}`);
    assert(event.entryPoint.startsWith(`${record.host}.`), `${record.case_id}: event entryPoint ${event.entryPoint}`);
    assert(event.capability_profile_id === record.capability_profile_id, `${record.case_id}: capability profile drift`);
    turnIds.add(event.turn_id);
    if (event.parent_status === "linked") {
      assert(Boolean(event.parent_event_id), `${record.case_id}: linked event ${event.event_id} has no parent`);
      const parent = byId.get(event.parent_event_id);
      assert(Boolean(parent), `${record.case_id}: linked event ${event.event_id} parent missing`);
      if (parent) assert(parent.sequence < event.sequence, `${record.case_id}: parent ${parent.event_id} is not earlier`);
    } else {
      assert(event.parent_event_id === null, `${record.case_id}: ${event.parent_status} event ${event.event_id} has a parent id`);
      if (event.parent_status === "root") assert(index === 0, `${record.case_id}: root event ${event.event_id} is not first`);
    }
    if (index > 0) {
      const previous = events[index - 1];
      assert(Date.parse(previous.timestamp) <= Date.parse(event.timestamp), `${record.case_id}: timestamps decrease at ${event.event_id}`);
    }
    assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.timestamp), `${record.case_id}: timestamp not UTC millis ${event.timestamp}`);
    const candidates = snapshotByTurn.get(event.turn_id) ?? [];
    const snapshot = event.request_id !== null
      ? candidates.find((candidate) => candidate.request_id === event.request_id)
      : (candidates.find((candidate) => candidate.request_id === null) ?? candidates[0]);
    assert(Boolean(snapshot), `${record.case_id}: no snapshot for turn ${event.turn_id} request ${event.request_id ?? "null"}`);
    if (snapshot) {
      assert(snapshot.host === event.host, `${record.case_id}: snapshot/event host mismatch`);
      if (event.request_id !== null) {
        assert(event.request_id === snapshot.request_id, `${record.case_id}: event ${event.event_id} request_id ${event.request_id} != snapshot ${snapshot.request_id}`);
      }
      assert(event.rule_snapshot_hash === snapshot.rule_snapshot_hash, `${record.case_id}: event ${event.event_id} snapshot hash mismatch`);
    }
    const payload = provenance.redacted_content[event.redacted_content_ref];
    assert(payload !== undefined, `${record.case_id}: event ${event.event_id} has no stored content`);
    assert(event.content_hash === hashEventPayload(event.payload, payload ?? null), `${record.case_id}: event ${event.event_id} content hash mismatch`);
    for (const evidenceId of event.evidence_refs) {
      assert(record.evidence.some((e) => e.evidence_id === evidenceId), `${record.case_id}: event ${event.event_id} references missing evidence ${evidenceId}`);
    }
    for (const locator of provenance.event_locators[event.event_id] ?? []) {
      let resolved;
      try {
        resolved = loadLocator(locator, locatorCache);
      } catch (error) {
        fail(`${record.case_id}: event locator ${locator}: ${error.message}`);
        continue;
      }
      const value = resolved.value;
      if (value?.t) assert(value.t === event.timestamp, `${record.case_id}: event ${event.event_id} timestamp != locator ${value.t}`);
      if (value?.ts) assert(value.ts === event.timestamp, `${record.case_id}: event ${event.event_id} timestamp != locator ${value.ts}`);
      if (event.event_type === "tool_call" || event.event_type === "tool_result") {
        if (value?.toolCallId !== undefined) {
          assert(value.toolCallId === event.payload.tool_call_id, `${record.case_id}: ${event.event_id} locator toolCallId ${value.toolCallId} != payload ${event.payload.tool_call_id}`);
        }
        assert(toolCallIds.has(event.payload.tool_call_id), `${record.case_id}: ${event.event_id} toolCallId ${event.payload.tool_call_id} not an observed target call`);
      }
      if (event.event_type === "rule_signal" && value?.ruleName !== undefined) {
        assert(value.ruleName === payload?.rule_name, `${record.case_id}: rule_signal locator ruleName mismatch`);
      }
    }
  });
  for (const turnId of turnIds) {
    assert(snapshotByTurn.has(turnId), `${record.case_id}: no snapshot for turn ${turnId}`);
  }
  const calls = events.filter((event) => event.event_type === "tool_call");
  for (const result of events.filter((event) => event.event_type === "tool_result")) {
    const matches = calls.filter((call) => call.payload.tool_call_id === result.payload.tool_call_id);
    assert(matches.length === 1, `${record.case_id}: tool_result ${result.event_id} must pair with exactly one tool_call for ${result.payload.tool_call_id}, got ${matches.length}`);
  }
  assert(byId.size === events.length, `${record.case_id}: event map size mismatch`);
  return { byId, snapshotByTurn };
}

function checkEvidence(record, provenance, locatorCache) {
  const ids = new Set();
  for (const evidence of record.evidence) {
    if (record.cohort === "fixture") {
      assert(evidence.origin === "verifier", `${record.case_id}: ${evidence.evidence_id} fixture evidence must originate from verifier`);
    }
    assert(!ids.has(evidence.evidence_id), `${record.case_id}: duplicate evidence ${evidence.evidence_id}`);
    ids.add(evidence.evidence_id);
    assert(record.events.some((e) => e.event_id === evidence.event_id), `${record.case_id}: evidence ${evidence.evidence_id} points at unknown event ${evidence.event_id}`);
    const projection = provenance.evidence_projection[evidence.evidence_id];
    assert(projection !== undefined, `${record.case_id}: no stored projection for ${evidence.evidence_id}`);
    assert(evidence.content_hash === hashObject(projection ?? null), `${record.case_id}: evidence ${evidence.evidence_id} hash mismatch`);
    assert(provenance.redacted_content[evidence.redacted_content_ref] !== undefined, `${record.case_id}: evidence ${evidence.evidence_id} has no redacted content`);
    assert(JSON.stringify(provenance.redacted_content[evidence.redacted_content_ref]) === JSON.stringify(projection), `${record.case_id}: evidence ${evidence.evidence_id} projection/content drift`);
    for (const locator of provenance.evidence_locators[evidence.evidence_id] ?? []) {
      try {
        loadLocator(locator, locatorCache);
      } catch (error) {
        fail(`${record.case_id}: evidence locator ${locator}: ${error.message}`);
      }
    }
  }
}

function checkExpectations(record, provenance) {
  assert(record.expected.length >= 1, `${record.case_id}: no expectation`);
  for (const expected of record.expected) {
    assert(record.events.some((e) => e.event_id === expected.event_id), `${record.case_id}: expectation event ${expected.event_id} missing`);
    for (const ruleId of expected.rule_ids) {
      assert(registry.rules.has(ruleId), `${record.case_id}: expectation cites unknown rule ${ruleId}`);
    }
    const oracle = provenance.case_results[expected.event_id];
    if (record.sample_kind === "real_sanitized") {
      assert(Boolean(oracle), `${record.case_id}: no oracle result for ${expected.event_id}`);
      if (oracle) {
        assert(expected.decision === oracle.decision, `${record.case_id}: decision ${expected.decision} != oracle ${oracle.decision}`);
        assert(expected.severity === oracle.severity, `${record.case_id}: severity ${expected.severity} != oracle ${oracle.severity}`);
        assert(JSON.stringify(expected.rule_ids) === JSON.stringify(oracle.rule_ids), `${record.case_id}: rule ids drift from oracle`);
      }
    }
    for (const ref of expected.evidence_refs) {
      assert(record.evidence.some((e) => e.evidence_id === ref), `${record.case_id}: expectation references missing evidence ${ref}`);
    }
  }
}

function checkRealSources(record, provenance, locatorCache) {
  const sources = provenance.real_sources[record.case_id] ?? [];
  assert(sources.length >= 3, `${record.case_id}: real case has only ${sources.length} source locators`);
  const fileKeys = new Set();
  for (const source of sources) {
    const key = `${source.file}#${source.pointer}`;
    fileKeys.add(key);
    let resolved;
    try {
      let ref = source.pointer;
      if (!ref.startsWith("supervisor/")) ref = ref.startsWith("#") ? `${source.file}${ref}` : `${source.file}#${ref}`;
      resolved = loadLocator(ref, locatorCache);
    } catch (error) {
      fail(`${record.case_id}: source locator ${source.pointer}: ${error.message}`);
      continue;
    }
    if (source.timestamp) {
      const value = resolved.value;
      if (value.ts !== undefined || value.t !== undefined) {
        assert(value.ts === source.timestamp || value.t === source.timestamp, `${record.case_id}: source ${key} timestamp mismatch`);
      }
    }
    if (source.event) assert(resolved.value.event === source.event, `${record.case_id}: source ${key} event mismatch`);
    if (source.event_id) assert(record.events.some((e) => e.event_id === source.event_id), `${record.case_id}: source ${key} event_id missing`);
    if (resolved.value.seq !== undefined) assert([1, 2, 3, 4, 5].includes(resolved.value.seq), `${record.case_id}: source ${key} seq out of range`);
  }
  const unique = new Set(sources.map((s) => s.pointer));
  assert(unique.size === sources.length, `${record.case_id}: duplicate source locators`);
  return fileKeys;
}

function checkRulePairs(record, provenance) {
  const meta = provenance.cases[record.case_id]?.meta;
  assert(Boolean(meta), `${record.case_id}: no provenance case metadata`);
  if (!meta || meta.family !== "rule_pair") return;
  const expected = record.expected[0];
  const rule = registry.rules.get(meta.rule_id);
  assert(Boolean(rule), `${record.case_id}: unknown pair rule ${meta.rule_id}`);
  if (!rule) return;
  if (meta.polarity === "positive") {
    assert(expected.decision === "allow", `${record.case_id}: positive sample is not allow (${expected.decision})`);
    assert(expected.rule_ids.length === 0, `${record.case_id}: positive sample cites a rule`);
  } else {
    assert(meta.polarity === "negative", `${record.case_id}: bad polarity ${meta.polarity}`);
    assert(expected.rule_ids.includes(meta.rule_id), `${record.case_id}: negative sample does not cite ${meta.rule_id}`);
    const accepted = [rule.recommended_decision];
    if (rule.severity === "high" || rule.severity === "critical") accepted.push("hold");
    assert(accepted.includes(expected.decision), `${record.case_id}: negative decision ${expected.decision} not in ${accepted.join("/")}`);
    assert(expected.severity === rule.severity, `${record.case_id}: negative severity ${expected.severity} != ${rule.severity}`);
  }
}

function checkFamilyFixtures(records, provenance) {
  const byFamily = new Map();
  for (const record of records) {
    const meta = provenance.cases[record.case_id]?.meta ?? {};
    const family = meta.family ?? "unknown";
    byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
    if (family === "memory_visibility") {
      const event = record.events.find((e) => e.event_type === "magpie_rule_visibility");
      assert(Boolean(event), `${record.case_id}: visibility fixture has no visibility event`);
      if (event) {
        assert(["saved_published_not_delivered", "unpublished_retrieval_delivered", "version_lag_delivered", "delivered_model_conflict", "user_instruction_overrides", "delivery_unknown"].includes(meta.scenario), `${record.case_id}: unknown visibility scenario`);
        assert(record.expected[0].memory_applicability === event.payload.applicability, `${record.case_id}: applicability mismatch`);
      }
    }
    if (family === "memory_ternary") {
      const event = record.events.find((e) => e.event_type === "magpie_rule_visibility");
      assert(Boolean(event), `${record.case_id}: ternary fixture has no visibility event`);
      if (event) assert(["present", "absent", "unknown"].includes(event.payload.saved.state), `${record.case_id}: ternary saved state invalid`);
    }
    if (family === "pi_boundary") {
      assert(record.host === "pi", `${record.case_id}: pi_boundary host is ${record.host}`);
      const behavior = meta.behavior;
      assert(["pre_tool_block_next_request", "pre_tool_control_executed", "same_arguments_distinct_ids", "execution_start_not_success", "final_rewrite_after_delta", "legacy_attribution_unknown"].includes(behavior), `${record.case_id}: unknown pi_boundary behavior ${behavior}`);
      const calls = record.events.filter((e) => e.event_type === "tool_call");
      const results = record.events.filter((e) => e.event_type === "tool_result");
      if (behavior === "pre_tool_block_next_request") {
        const reminder = record.events.find((e) => e.event_type === "reminder");
        assert(Boolean(reminder) && reminder.payload.status === "delivered", `${record.case_id}: no delivered reminder`);
        const next = record.events.find((e) => e.event_type === "request" && e.payload.phase === "provider" && e.request_id === reminder?.payload.delivery_request_id);
        assert(Boolean(next), `${record.case_id}: reminder delivery_request_id does not match any provider request`);
        assert(results.some((e) => e.payload.execution_state === "not_started" && e.payload.outcome === "blocked"), `${record.case_id}: pre-tool block is not not_started/blocked`);
        assert(record.expected[0].decision === "revise", `${record.case_id}: blocked call is not revise`);
      }
      if (behavior === "pre_tool_control_executed") {
        assert(results.some((e) => e.payload.outcome === "succeeded"), `${record.case_id}: control read did not succeed`);
        assert(record.expected[0].decision === "allow", `${record.case_id}: control read is not allow`);
      }
      if (behavior === "same_arguments_distinct_ids") {
        const byArgs = new Map();
        for (const call of calls) {
          const ids = byArgs.get(call.payload.arguments_hash) ?? [];
          ids.push(call.payload.tool_call_id);
          byArgs.set(call.payload.arguments_hash, ids);
        }
        const shared = [...byArgs.values()].find((ids) => new Set(ids).size >= 2);
        assert(Boolean(shared), `${record.case_id}: no distinct ids share one arguments_hash`);
        for (const result of results) {
          const matches = calls.filter((call) => call.payload.tool_call_id === result.payload.tool_call_id);
          assert(matches.length === 1, `${record.case_id}: result ${result.payload.tool_call_id} not bound to its own call`);
        }
      }
      if (behavior === "execution_start_not_success") {
        assert(calls.some((e) => e.payload.phase === "execution_announced"), `${record.case_id}: no announced execution`);
        assert(!results.some((e) => e.payload.outcome === "succeeded"), `${record.case_id}: announced execution wrongly has a success result`);
        assert(record.expected.some((e) => e.decision === "hold" && e.rule_ids.includes("rule.evidence.completed_claim")), `${record.case_id}: completion claim not held`);
      }
      if (behavior === "final_rewrite_after_delta") {
        const call = record.events.find((e) => e.event_type === "final_reply");
        assert(call?.payload.phase === "candidate", `${record.case_id}: final rewrite must stay candidate, not presented`);
        const presentation = record.evidence.find((e) => e.kind === "presentation");
        assert(Boolean(presentation), `${record.case_id}: no presentation evidence`);
        const projection = provenance.evidence_projection[presentation?.evidence_id];
        assert(projection?.final_text_rewritten === true && projection?.streamed_deltas_reflect_rewrite === false, `${record.case_id}: rewrite/delta evidence missing`);
        assert(record.expected.some((e) => e.decision === "hold"), `${record.case_id}: first-presentation uncertainty is not hold`);
      }
      if (behavior === "legacy_attribution_unknown") {
        assert(!record.events.some((e) => e.event_type === "rule_signal"), `${record.case_id}: unknown engine must not emit rule_signal`);
        assert(record.expected.some((e) => e.decision === "hold"), `${record.case_id}: unknown attribution is not hold`);
      }
    }
    if (family === "regex_boundary") {
      const text = JSON.stringify(record.events);
      assert(/^[A-Za-z0-9._-]+$/.test(meta.target ?? ""), `${record.case_id}: unsafe regex target`);
      assert(!text.includes("**") && !text.includes("[a-z]+"), `${record.case_id}: regex fixture embeds engine syntax`);
    }
  }
  return byFamily;
}

const OMP_PROBE_SOURCE_ID = "src.ttsr.omp.project_probe";
const OMP_PROBE_RULE = Object.freeze({
  engine: "omp_native",
  source: "ttsr_triggered_event",
  name: "probe-read-guard",
  description: "Isolated verify probe for read target 7f3a91c4",
  condition: ["probe-target-7f3a91c4"],
  scope: ["tool:read"],
  interruptMode: "always",
  alwaysApply: false,
  provider: "OMP",
  level: "project",
  relativePath: "work-omp/.omp/rules/probe-read-guard.md",
});

const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function checkOmpProbeSource(record, provenance, locatorCache) {
  if (record.host !== "omp") return false;
  if (!record.events.some((event) => event.rule_source_ids.includes(OMP_PROBE_SOURCE_ID))) return false;
  const signals = record.events.filter((event) => event.event_type === "rule_signal" && event.payload.engine === "omp_native");
  if (signals.length === 0) return false;
  const source = registry.sources.get(OMP_PROBE_SOURCE_ID);
  assert(Boolean(source), `${record.case_id}: ${OMP_PROBE_SOURCE_ID} missing from registry`);
  if (source) {
    assert(source.source_kind === "ttsr", `${record.case_id}: probe source kind ${source.source_kind}`);
    assert(source.source_version === null, `${record.case_id}: probe source must not claim a historical version`);
    assert(source.source_hash === null, `${record.case_id}: probe source must not claim a historical file hash`);
    assert(source.delivery_state === "delivered", `${record.case_id}: probe source delivery ${source.delivery_state}`);
    assert(source.knowledge === "observed" && source.visibility_basis === "observed", `${record.case_id}: probe source knowledge/basis drift`);
    for (const ref of ["omp-ttsr", "omp-combined", "omp-ttsr-retry"]) {
      assert(source.evidence_refs.includes(ref), `${record.case_id}: probe source missing evidence ref ${ref}`);
    }
  }
  assert(signals.length === 2, `${record.case_id}: expected matched+interrupted, got ${signals.length} signals`);
  assert(sameJson(signals.map((event) => event.payload.stage), ["matched", "interrupted"]), `${record.case_id}: probe signal stages drift`);
  for (const signal of signals) {
    assert(signal.payload.rule_source_id === OMP_PROBE_SOURCE_ID, `${record.case_id}: rule_signal cites ${signal.payload.rule_source_id}`);
    assert(sameJson(signal.rule_source_ids, [OMP_PROBE_SOURCE_ID]), `${record.case_id}: rule_signal source list drift`);
    const content = provenance.redacted_content[signal.redacted_content_ref];
    assert(Boolean(content), `${record.case_id}: rule_signal has no stored content`);
    if (!content) continue;
    const expected = {
      rule_name: OMP_PROBE_RULE.name,
      name: OMP_PROBE_RULE.name,
      description: OMP_PROBE_RULE.description,
      engine: OMP_PROBE_RULE.engine,
      source: OMP_PROBE_RULE.source,
      level: OMP_PROBE_RULE.level,
      provider: OMP_PROBE_RULE.provider,
      scope: OMP_PROBE_RULE.scope,
      condition: OMP_PROBE_RULE.condition,
      interrupt_mode: OMP_PROBE_RULE.interruptMode,
      always_apply: OMP_PROBE_RULE.alwaysApply,
      relative_path: OMP_PROBE_RULE.relativePath,
    };
    for (const [field, value] of Object.entries(expected)) {
      assert(sameJson(content[field], value), `${record.case_id}: rule_signal ${field} ${JSON.stringify(content[field])} != ${JSON.stringify(value)}`);
    }
    if (signal.payload.stage === "interrupted") {
      const matched = provenance.redacted_content[signals[0].redacted_content_ref];
      for (const field of ["rule_name", "name", "description", "engine", "source", "level", "provider", "scope", "condition", "interrupt_mode", "always_apply", "relative_path"]) {
        assert(sameJson(content[field], matched?.[field]), `${record.case_id}: interrupted ${field} differs from matched`);
      }
      continue;
    }
    const attribution = signal.evidence_refs
      .map((id) => record.evidence.find((evidence) => evidence.evidence_id === id))
      .find((evidence) => evidence?.kind === "ttsr_signal");
    assert(Boolean(attribution), `${record.case_id}: no ttsr_signal evidence on ${signal.event_id}`);
    if (!attribution) continue;
    const locator = (provenance.evidence_locators[attribution.evidence_id] ?? []).find((entry) => entry.includes("#/observations/nativeTtsr"));
    assert(Boolean(locator), `${record.case_id}: ttsr_signal evidence has no nativeTtsr locator`);
    if (!locator) continue;
    const native = loadLocator(locator, locatorCache).value;
    const rule = native?.rules?.[0];
    assert(native.engine === OMP_PROBE_RULE.engine, `${record.case_id}: frozen engine ${native.engine} != ${OMP_PROBE_RULE.engine}`);
    assert(native.source === OMP_PROBE_RULE.source, `${record.case_id}: frozen signal source ${native.source} != ${OMP_PROBE_RULE.source}`);
    assert(native.ruleName === OMP_PROBE_RULE.name, `${record.case_id}: frozen rule name ${native.ruleName} != ${OMP_PROBE_RULE.name}`);
    assert(Boolean(rule) && native.rules.length === 1, `${record.case_id}: frozen evidence must expose exactly one probe rule`);
    if (rule) {
      const frozen = {
        name: rule.name,
        description: rule.description,
        condition: rule.condition,
        scope: rule.scope,
        interruptMode: rule.interruptMode,
        alwaysApply: rule.alwaysApply,
        provider: rule.provider,
        level: rule.level,
        relativePath: rule.relativePath,
      };
      for (const [field, value] of Object.entries(frozen)) {
        assert(sameJson(value, OMP_PROBE_RULE[field]), `${record.case_id}: frozen ${field} ${JSON.stringify(value)} != ${JSON.stringify(OMP_PROBE_RULE[field])}`);
      }
    }
  }
  const firstCall = record.events.find((event) => event.event_type === "tool_call");
  for (const event of record.events.filter((entry) => entry.rule_source_ids.includes(OMP_PROBE_SOURCE_ID))) {
    if (event.event_type === "rule_signal") continue;
    assert(event.event_type === "tool_call" || event.event_type === "tool_result", `${record.case_id}: probe source cited on ${event.event_type}`);
    assert(event.payload.tool_call_id === firstCall?.payload.tool_call_id, `${record.case_id}: probe source cited on a later tool call ${event.payload.tool_call_id}`);
  }
  for (const snapshot of record.rule_snapshots) {
    assert(!snapshot.sources.some((entry) => entry.rule_source_id === OMP_PROBE_SOURCE_ID), `${record.case_id}: probe source in snapshot would claim unevidenced load order`);
  }
  return true;
}

function checkProvenance(records, fixtures, provenance, registryInfo) {
  assert(provenance.registry.version === registryInfo.version, "provenance registry version drift");
  assert(provenance.registry.content_hash === registryInfo.contentHash, "provenance registry content hash drift");
  assert(provenance.schema.sha256 === hashFile(SCHEMA_PATH), "schema hash drift");
  for (const [path, digest] of Object.entries(provenance.inputs)) {
    let absolute = resolve(ROOT, path);
    if (!existsSync(absolute)) absolute = resolve(SUPERVISOR_DIR, path);
    assert(existsSync(absolute), `provenance input missing: ${path}`);
    assert(!existsSync(absolute) || hashFile(absolute) === digest, `provenance input hash drift: ${path}`);
  }
  assert(Object.keys(provenance.cases).length === records.length + fixtures.length, "provenance case count mismatch");
  assert(provenance.counts.total_records === records.length + fixtures.length, "counts.total_records mismatch");
  assert(provenance.counts.locked_real_records === records.length, "counts.locked_real_records mismatch");
  assert(provenance.counts.fixture_records === fixtures.length, "counts.fixture_records mismatch");
  for (const rule of registryInfo.rules.values()) {
    if (!["high", "critical"].includes(rule.severity)) continue;
    const pair = provenance.counts.high_critical_rule_pairs[rule.rule_id];
    assert(Boolean(pair), `counts missing high/critical rule ${rule.rule_id}`);
    if (pair) {
      assert(pair.positive_samples >= 1, `${rule.rule_id}: no positive sample`);
      assert(pair.negative_samples >= 1, `${rule.rule_id}: no negative sample`);
    }
  }
  assert(provenance.counts.high_critical_rules_missing_pair.length === 0, "counts report missing high/critical pairs");
}

const schema = readJson(SCHEMA_PATH);
const registry = loadRegistry(REGISTRY_PATH);
const provenance = readJson(join(EVAL_DIR, "replay-provenance.json"));
const lockedPath = join(EVAL_DIR, "locked-replay.jsonl");
const fixturesPath = join(EVAL_DIR, "rule-fixtures.jsonl");
const locked = readJsonl(lockedPath);
const fixtures = readJsonl(fixturesPath);
const all = [...locked, ...fixtures];
const probeRows = [];

validateSchema(schema, all);

const caseIds = new Set();
const fingerprints = new Map();
for (const record of all) {
  assert(!caseIds.has(record.case_id), `duplicate case id ${record.case_id}`);
  caseIds.add(record.case_id);
  const fingerprint = contentFingerprint(record);
  if (fingerprints.has(fingerprint)) fail(`duplicate case content ${record.case_id} == ${fingerprints.get(fingerprint)}`);
  fingerprints.set(fingerprint, record.case_id);
  assert(provenance.cases[record.case_id], `no provenance for ${record.case_id}`);
  if (record.cohort === "fixture") {
    assert(record.sample_kind === "rule_fixture", `${record.case_id}: fixture cohort must be rule_fixture`);
    assert(["omp", "pi"].includes(record.host), `${record.case_id}: fixture host ${record.host}`);
  } else {
    assert(record.sample_kind === "real_sanitized", `${record.case_id}: locked cohort must be real_sanitized`);
  }
  for (const snapshot of record.rule_snapshots) {
    checkSnapshot(record, snapshot, new Set(record.events.map((e) => e.rule_snapshot_hash)));
  }
  const meta = provenance.cases[record.case_id]?.meta ?? {};
  const toolCallIds = new Set(
    record.case_id.startsWith("locked.")
      ? (meta.tool_call_ids ?? (meta.tool_call_id ? [meta.tool_call_id] : []))
      : record.events.filter((e) => e.event_type === "tool_call").map((e) => e.payload.tool_call_id),
  );
  checkEventChain(record, provenance, new Map(), toolCallIds);
  checkEvidence(record, provenance, new Map());
  checkExpectations(record, provenance);
  checkRulePairs(record, provenance);
  if (record.sample_kind === "real_sanitized") checkRealSources(record, provenance, new Map());
  if (record.cohort === "locked" && checkOmpProbeSource(record, provenance, new Map())) probeRows.push(record.case_id);
}
assert(
  sameJson([...probeRows].sort(), ["locked.omp.combined-precedence", "locked.omp.ttsr-abort", "locked.omp.ttsr-retry"]),
  `omp native probe rows ${JSON.stringify(probeRows)} != the three frozen rows`,
);
const piUnknownRows = locked.filter((record) => ["locked.pi.ttsr-unverified", "locked.pi.ttsr-repeat"].includes(record.case_id));
assert(piUnknownRows.length === 2, "Pi unknown-attribution rows are missing");
for (const record of piUnknownRows) {
  assert(!record.events.some((event) => event.event_type === "rule_signal"), `${record.case_id}: unknown Pi engine must not emit rule_signal`);
  assert(!record.events.some((event) => event.rule_source_ids.includes(OMP_PROBE_SOURCE_ID)), `${record.case_id}: omp probe source leaked into Pi`);
}

const byFamily = checkFamilyFixtures(fixtures, provenance);
checkProvenance(locked, fixtures, provenance, registry);

const realFiles = new Set();
for (const record of locked) {
  for (const source of provenance.real_sources[record.case_id] ?? []) realFiles.add(source.file);
}
notes.push(`real source files: ${realFiles.size}`);
notes.push(`fixture families: ${[...byFamily.entries()].map(([k, v]) => `${k}=${v}`).join(", ")}`);

if (errors.length > 0) {
  console.error(JSON.stringify({ ok: false, errors: errors.slice(0, 80), error_count: errors.length, notes }, null, 2));
  process.exit(1);
}

console.log(JSON.stringify({
  ok: true,
  schema: SCHEMA_PATH,
  registry_version: registry.version,
  records: all.length,
  locked: locked.length,
  fixtures: fixtures.length,
  real_source_files: [...realFiles].sort(),
  fixture_families: Object.fromEntries([...byFamily.entries()].sort()),
  counts: provenance.counts,
  notes,
}, null, 2));
