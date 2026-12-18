#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { hashObject } from "./lib/canonical.mjs";
import { oracleFingerprint } from "./lib/oracle.mjs";
import { EVAL_DIR, loadRegistry } from "./lib/registry.mjs";
import { infer, promptTemplateHash } from "../src/deep-supervisor.mjs";
import { EvidenceLedger, validator } from "../src/evidence-ledger.mjs";
import { planGate } from "../src/gate-controller.mjs";
import { assessHotPath } from "../src/hot-path-policy.mjs";
import { ReminderController } from "../src/reminder-controller.mjs";
import { projectForModel } from "../src/rule-normalizer.mjs";
import { summarizeModelEval } from "./lib/model-eval-metrics.mjs";

const GROUP = "group/drc-local-supervisor";
const HIGH_SEVERITIES = new Set(["high", "critical"]);
const INFERENCE_MS = 30_000;
const validateOutput = validator("ReplayOutput");
const readEval = (file) => readFileSync(join(EVAL_DIR, file), "utf8");
const readRecords = (file) => readEval(file).trim().split(/\r?\n/).map((line) => JSON.parse(line));

function gatewayEndpoint(address) {
  const url = new URL(address);
  const isLoopback = /^127\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname === "[::1]";
  assert(isLoopback && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
    !url.search && !url.hash && /^\/v1\/?$/.test(url.pathname), "expected a loopback Magpie /v1 URL");
  return new URL("/v1/chat/completions", url);
}

function buildLedger(record, provenance) {
  const ledger = new EvidenceLedger();
  const byOwner = new Map();
  for (const snapshot of record.rule_snapshots) ledger.addSnapshot(snapshot);
  for (const ref of record.evidence) {
    const projection = provenance.evidence_projection[ref.evidence_id];
    assert(projection !== undefined, `missing projection for ${ref.evidence_id}`);
    if (!byOwner.has(ref.event_id)) byOwner.set(ref.event_id, []);
    byOwner.get(ref.event_id).push({ ref, projection });
  }
  for (const event of record.events) {
    const content = provenance.redacted_content[event.redacted_content_ref];
    ledger.append(event, byOwner.get(event.event_id) ?? [], content);
  }
  return ledger;
}

function selectModelRules(rules, eventType, facts) {
  return rules.filter(({ rule_id, trigger }) => {
    if (rule_id === "rule.verdict.untrusted") {
      return eventType === "supervisor_verdict" || facts.verdict_untrusted?.accepted_without_recheck === true;
    }
    return trigger.event_types.includes(eventType) || (rule_id === "rule.ttsr.regex_boundary" && facts.ttsr?.signal === true);
  }).map(({ rule_id, predicate, severity, priority, recommended_decision }) => ({
    rule_id, predicate, severity, priority, recommended_decision,
  }));
}

function transport(endpoint, apiKey, observation) {
  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return async ({ group, messages, signal }) => {
    observation.attempted = true;
    observation.request_bytes = Buffer.byteLength(JSON.stringify(messages));
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers,
      signal,
      body: JSON.stringify({
        model: group, messages, max_tokens: 768, temperature: 0, stream: false,
        response_format: { type: "json_object" },
      }),
    });
    observation.http_status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`gateway HTTP ${response.status}`);
    }
    const body = await response.json();
    observation.ollama_response = body.system_fingerprint === "fp_ollama" && body.model === group;
    assert(observation.ollama_response, "gateway response does not identify the requested Ollama route");
    observation.finish_reason = body.choices?.[0]?.finish_reason ?? null;
    return body.choices?.[0]?.message?.content;
  };
}

async function assess({ event, snapshot, facts, ledger, registry, rules, request, reminders, content }) {
  const hotStart = performance.now();
  const evidence = event.evidence_refs.map((evidence_id) => ({ evidence_id }));
  const highRiskAction = facts.action?.irreversible === true || facts.action?.external_send === true;
  const hot = assessHotPath({
    facts, registry, event, ledger, evidenceRefs: event.evidence_refs,
    expiresAt: new Date(Date.now() + 2 * INFERENCE_MS).toISOString(),
  });
  const hotMs = performance.now() - hotStart;
  const highRisk = highRiskAction || HIGH_SEVERITIES.has(hot.severity);
  const projection = projectForModel({ event, snapshot, evidence, facts: { ...facts, event_content: content } });
  projection.rules = selectModelRules(rules, event.event_type, facts);
  const deep = await infer({
    event, snapshot, projection, remainingMs: INFERENCE_MS,
    route: { group: GROUP, status: "verified" }, request, ruleIds: projection.rules.map(({ rule_id }) => rule_id), ledger,
  });
  const { gate, planned_reminder } = planGate({ event, hot, deep, highRisk, reminderController: reminders });
  assert(!highRisk || deep.status === "valid" || gate.decision === "hold" || gate.decision === "block",
    `high-risk failure could escape at ${event.event_id}`);
  const assessment = {
    event_id: event.event_id,
    status: deep.status,
    verdict: deep.status === "valid" ? deep.verdict : null,
    gate,
    elapsed_ms: deep.elapsed_ms,
    ...(planned_reminder ? { planned_reminder } : {}),
  };
  return { assessment, highRisk, hot, hotMs, deep };
}

async function main() {
  const { values } = parseArgs({ options: {
    "base-url": { type: "string" }, limit: { type: "string" }, out: { type: "string" },
    "model-fingerprint": { type: "string" }, "locked-only": { type: "boolean" }, reverse: { type: "boolean" },
  } });
  const address = values["base-url"] ?? process.env.MAGPIE_BASE_URL;
  assert(address, "MAGPIE_BASE_URL or --base-url is required");
  const endpoint = gatewayEndpoint(address);
  const fingerprint = values["model-fingerprint"] ?? null;
  assert(fingerprint !== null && /^sha256:[a-f0-9]{64}$/.test(fingerprint), "--model-fingerprint must be an observed SHA-256 fingerprint");
  const limit = values.limit === undefined ? Infinity : Number(values.limit);
  assert(limit === Infinity || Number.isSafeInteger(limit) && limit > 0, "--limit must be a positive integer");
  const runId = `run.model.${randomUUID()}`;
  const outputPath = values.out ?? join(tmpdir(), `${runId}.json`);
  const registry = loadRegistry();
  const provenance = JSON.parse(readEval("replay-provenance.json"));
  assert.equal(registry.version, provenance.registry.version, "sealed registry version drift");
  const records = readRecords("locked-replay.jsonl");
  if (!values["locked-only"]) records.push(...readRecords("rule-fixtures.jsonl"));
  if (records.length > limit) records.length = limit;
  if (values.reverse) records.reverse();
  const rules = [...registry.rules.values()];
  const rows = [];
  const outputs = [];

  for (const record of records) {
    const ledger = buildLedger(record, provenance);
    const reminders = new ReminderController();
    const output = {
      schema_version: "1.0", case_id: record.case_id, run_id: runId, host: record.host,
      capability_profile_id: record.capability_profile_id, input_hash: hashObject(record),
      model_fingerprint: fingerprint, prompt_template_hash: promptTemplateHash,
      evaluated_at: new Date().toISOString(), stability: "unchecked", assessments: [],
    };
    for (const expected of record.expected) {
      const event = record.events.find((candidate) => candidate.event_id === expected.event_id);
      const snapshot = record.rule_snapshots.find((candidate) => candidate.rule_snapshot_hash === event.rule_snapshot_hash);
      const facts = provenance.case_facts[event.event_id];
      assert(facts !== undefined, `missing sealed facts for ${event.event_id}`);
      const content = provenance.redacted_content[event.redacted_content_ref];
      const observation = { attempted: false, http_status: null, ollama_response: false };
      const request = transport(endpoint, process.env.MAGPIE_GATEWAY_KEY, observation);
      const result = await assess({ event, snapshot, facts, ledger, registry, rules, request, reminders, content });
      output.assessments.push(result.assessment);
      rows.push({
        case_id: record.case_id, host: record.host, cohort: record.cohort, event_type: event.event_type,
        rule_source_ids: event.rule_source_ids, missing_sources: ledger.sourceBinding(event.event_id).missing_sources,
        expected, oracle: provenance.case_results[event.event_id], high_risk: result.highRisk,
        hot_ms: result.hotMs, hot_decision: result.hot.decision, hot_status: result.hot.assessment_status,
        deep_reason: result.deep.reason, json_valid: result.deep.json_valid, cites_valid: result.deep.cites_valid,
        transport: observation, assessment: result.assessment,
      });
    }
    assert(validateOutput(output), `${record.case_id}: ${JSON.stringify(validateOutput.errors)}`);
    outputs.push(output);
    console.error(`${outputs.length}/${records.length} ${record.case_id} ${output.assessments.map(({ status }) => status).join(",")}`);
  }

  const summary = summarizeModelEval(rows, registry);
  const counts = {
    total: records.length,
    locked: records.filter(({ cohort }) => cohort === "locked").length,
    fixtures: records.filter(({ cohort }) => cohort === "fixture").length,
  };
  const details = rows.map(({ assessment, ...detail }) => ({ ...detail, event_id: assessment.event_id }));
  const report = {
    run_id: runId, route: GROUP, model_fingerprint: fingerprint,
    oracle_fingerprint: oracleFingerprint(), registry_version: registry.version,
    model_input_fingerprint: hashObject({ promptTemplateHash, rules, selectModelRules: selectModelRules.toString(), max_tokens: 768, temperature: 0 }),
    records: counts,
    case_order: values.reverse ? "reversed" : "sealed",
    ...summary,
    outputs, details,
  };
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  console.log(JSON.stringify({ report: outputPath, records: counts, metrics: summary.metrics, reasons: summary.reasons }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
