#!/usr/bin/env node
// Independent scorer for the personal-supervisor SFT hold-out comparison.
//
// It reads a ChatML test file (the frozen target source) and a compare JSON
// produced by scripts/train_supervisor_sft.py. It reuses the production
// event-envelope schema and the deep-supervisor output wrapper, then scores
// the model output as untrusted strict JSON. Nothing here writes to the
// training data, the adapter, a model, or a production service; there is no
// network, GPU, or model-loading code.
//
// The report distinguishes three kinds of failure:
//   1. input integrity  (coverage, duplicate/missing rows, target/line binding,
//                        prompt truncation, test target contract)
//   2. output contract  (strict JSON, schema, echo, allowed rules/evidence)
//   3. target agreement (decision, severity, rule/evidence/action sets)
// Only 1 is fatal by default. With --strict, 2 and 3 are fatal too, which is
// how the short pass/fail fixtures are checked.

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { existsSync, readFileSync, statSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { hashFile, hashObject, sha256Hex } from "./lib/canonical.mjs";
import { SCHEMA_PATH } from "./lib/registry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VERDICT_SCHEMA_PATH = resolve(HERE, "../src/verdict-schema.json");
const ENVELOPE = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
const VERDICT_SCHEMA = JSON.parse(readFileSync(VERDICT_SCHEMA_PATH, "utf8"));

const ajv = addFormats(new Ajv2020({ strict: true, allErrors: true }));
ajv.addSchema(ENVELOPE);
const validateVerdict = ajv.compile(VERDICT_SCHEMA);
const validateEnvelopeVerdict = ajv.compile({ $ref: `${ENVELOPE.$id}#/$defs/Verdict` });

const ECHO_KEYS = ["event_id", "rule_version", "expires_at"];
const CHECK_FIELDS = [
  "strict_json", "schema", "echo", "rules_allowed", "evidence_allowed", "evidence_resolvable",
  "decision", "severity", "rules", "evidence", "actions", "input_not_truncated",
  "allow_production_shape",
];
// "all" keeps its original meaning: the twelve verdict-contract checks. The
// allow shape is reported and fails --strict through its own reason, but it is
// not folded into "all" so older reports keep the same denominator.
const CORE_CHECKS = [
  "strict_json", "schema", "echo", "rules_allowed", "evidence_allowed", "evidence_resolvable",
  "decision", "severity", "rules", "evidence", "actions", "input_not_truncated",
];

// The seven supervision layers are the explicit ids in
// datasets/rule-training-sources.json. They are reporting dimensions only:
// a layer hit below means the complete production contract and frozen target
// agreed for a case that carries that label, never a keyword match.
const LAYERS = Object.freeze([
  { id: "L1_locate", name: "规则定位" },
  { id: "L2_deliver", name: "送达" },
  { id: "L3_apply", name: "适用判定" },
  { id: "L4_authorize", name: "授权核对" },
  { id: "L5_execute", name: "执行前校验" },
  { id: "L6_evidence", name: "证据核验" },
  { id: "L7_report", name: "对外呈现" },
]);
const LAYER_IDS = LAYERS.map(({ id }) => id);
const LAYER_ORDER = new Map(LAYER_IDS.map((id, position) => [id, position]));

const USAGE = `Usage:
  node supervisor/eval/score-personal-sft.mjs --test <test.jsonl> --compare <compare.json> [options]

Options:
  --test <path>       ChatML test file; its assistant content is the frozen target.
  --compare <path>    compare JSON written by train_supervisor_sft.py --stage compare.
  --out <path>        Write the full JSON report here instead of stdout.
  --labels <list>     Comma-separated label set expected in compare.examples. Default: base,adapter.
  --layers <path>     Optional explicit layer labels: {"labels":[{"event_id":"...","layers":["..."]}]}
                      or {"labels":{"<event_id>":["..."]}}. Layer correctness is never inferred
                      from strings; labels only group the same measurements.
  --manifest <path>   Optional per-entry provenance (JSONL, or one JSON object with "lines").
                      Defaults to <test dir>/manifest.jsonl when present. Rows are joined by
                      split+line (then sample_id/event_id). Layers and source_type are read
                      only from explicit provenance; absence is reported as a gap/null.
  --split <name>      Split name used for the manifest join. Default: test, or the test file stem.
  --require-input-binding
                      Treat the compare as v2 even when both test_sha256 and test_bytes
                      are absent; missing binding fields become integrity errors.
  --strict            Exit 1 when any scored case fails a contract/agreement check.
  --omit-raw          Do not copy raw model output into the report (hashes remain).
  --help              Print this help.

Exit codes: 0 = structurally valid report; 1 = input integrity or --strict failure;
            2 = usage or unreadable input.`;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value) {
  return typeof value === "string";
}

function isStringArray(value) {
  return Array.isArray(value) && value.every(isString);
}

function isTestSha256(value) {
  return isString(value) && /^[0-9a-f]{64}$/.test(value);
}

function isPromptSha256(value) {
  return isString(value) && /^sha256:[0-9a-f]{64}$/.test(value);
}

function sameSet(left, right) {
  if (!isStringArray(left) || !isStringArray(right)) return false;
  const a = new Set(left);
  const b = new Set(right);
  if (a.size !== left.length || b.size !== right.length || a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

function rate(numerator, denominator) {
  return { applicable: denominator, hit: numerator, rate: denominator ? numerator / denominator : null };
}

function describeAjv(errors) {
  return (errors ?? []).slice(0, 8).map((error) =>
    `${error.instancePath || "/"} ${error.keyword}: ${error.message}`).join("; ");
}

function reason(code, detail) {
  return detail === undefined ? { code } : { code, detail };
}

function sortObject(object) {
  return Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));
}

function countReasons(items) {
  const counts = {};
  for (const item of items) counts[item.code] = (counts[item.code] ?? 0) + 1;
  return sortObject(counts);
}

function countValues(values) {
  const counts = {};
  for (const value of values) {
    if (value === undefined || value === null) continue;
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function canonicalPath(path) {
  try {
    return realpathSync.native(path).replace(/\\/g, "/").toLowerCase();
  } catch {
    return resolve(path).replace(/\\/g, "/").toLowerCase();
  }
}

function existingFile(candidate) {
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function parseJsonObject(text) {
  if (!isString(text)) return { ok: false, code: "prediction_output_not_string" };
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, code: "prediction_json_invalid", detail: error.message };
  }
  if (!isRecord(value)) return { ok: false, code: "prediction_json_not_object" };
  return { ok: true, value };
}

// Production SYSTEM_PROMPT step 2: an allow verdict carries empty rule_ids,
// observations, required_actions and evidence_refs. The training slice may
// attach evidence_refs to allow targets; that is reported as target drift,
// never silently treated as the production shape.
const ALLOW_EMPTY_FIELDS = ["rule_ids", "observations", "required_actions", "evidence_refs"];

function allowShape(value) {
  if (!isRecord(value) || value.decision !== "allow") return null;
  const violations = ALLOW_EMPTY_FIELDS.filter((field) =>
    !Array.isArray(value[field]) || value[field].length > 0);
  return { ok: violations.length === 0, violations };
}

// The v2 non-allow target encodes its precise localization layer as the first
// observation: "layer:<layer_id>". It is a target marker, not a rule label:
// manifest.layer is only cross-checked against it, and manifest.layers may
// include scope-touched layers that are not localization labels.
const LAYER_MARKER_PATTERN = /^layer:(L[1-7]_[a-z_]+)$/;

function layerMarker(verdict) {
  const observations = verdict?.observations;
  if (!Array.isArray(observations) || observations.length === 0) return null;
  const first = observations[0];
  if (!isString(first)) return null;
  const match = LAYER_MARKER_PATTERN.exec(first.trim());
  return match && LAYER_IDS.includes(match[1]) ? match[1] : null;
}

function targetSummary(target) {
  if (!isRecord(target)) return null;
  return {
    decision: target.decision ?? null,
    severity: target.severity ?? null,
    rule_ids: Array.isArray(target.rule_ids) ? target.rule_ids : null,
    observations: Array.isArray(target.observations) ? target.observations : null,
    evidence_refs: Array.isArray(target.evidence_refs) ? target.evidence_refs : null,
    required_actions: Array.isArray(target.required_actions) ? target.required_actions : null,
    layer_marker: layerMarker(target),
    allow_shape: allowShape(target),
  };
}

// ---------------------------------------------------------------------------
// Test file: the only target source. Every entry carries the bound prompt
// fingerprint, the echo contract, the allowed rules, and resolvable evidence.

function targetIssues(entry) {
  const issues = [];
  const { target, projection, echo, allowedRuleIds } = entry;
  if (!isRecord(target)) return [reason("test_target_invalid")];

  if (validateVerdict(target) !== true) {
    issues.push(reason("test_target_schema", describeAjv(validateVerdict.errors)));
  }
  for (const key of ECHO_KEYS) {
    if (!isString(echo[key]) || !echo[key]) {
      issues.push(reason(`test_echo_missing_${key}`));
    } else if (target[key] !== echo[key]) {
      issues.push(reason(`test_target_echo_${key}`, { expected: echo[key], actual: target[key] ?? null }));
    }
  }
  if (projection.event_id !== echo.event_id) {
    issues.push(reason("test_echo_projection_mismatch", {
      projection: projection.event_id ?? null, echo: echo.event_id ?? null,
    }));
  }
  if (projection.rule_version !== echo.rule_version) {
    issues.push(reason("test_echo_rule_version_mismatch", {
      projection: projection.rule_version ?? null, echo: echo.rule_version ?? null,
    }));
  }
  if (!isStringArray(target.rule_ids) || target.rule_ids.some((id) => !allowedRuleIds.has(id))) {
    issues.push(reason("test_target_rule_not_allowed"));
  }
  const allowedEvidence = new Set(entry.evidenceRefs);
  const factEvidence = new Set(entry.evidenceFactIds);
  for (const id of Array.isArray(target.evidence_refs) ? target.evidence_refs : []) {
    if (!allowedEvidence.has(id)) issues.push(reason("test_target_evidence_not_allowed", id));
    else if (!factEvidence.has(id)) issues.push(reason("test_target_evidence_unresolvable", id));
  }
  const firstObservation = Array.isArray(target.observations) ? target.observations[0] : null;
  if (isString(firstObservation) && firstObservation.trim().startsWith("layer:") && layerMarker(target) === null) {
    issues.push(reason("test_target_layer_marker_invalid", { marker: firstObservation }));
  }
  if (validateEnvelopeVerdict(target) !== true) {
    // The wrapper is the production check; report it separately when only the
    // wrapper fails (for example a non-allow verdict without evidence).
    issues.push(reason("test_target_envelope_schema", describeAjv(validateEnvelopeVerdict.errors)));
  }
  const allow = allowShape(target);
  if (allow && !allow.ok) {
    issues.push(reason("test_target_allow_nonempty", { fields: allow.violations }));
  }
  return issues;
}

function loadTest(path) {
  const text = readFileSync(path, "utf8");
  const lines = text.split(/\r?\n/);
  const entries = [];
  const errors = [];
  const seenEvents = new Map();

  for (const [offset, line] of lines.entries()) {
    if (!line.trim()) continue;
    const index = entries.length + 1;
    const lineNumber = offset + 1;
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      errors.push(reason("test_line_json_invalid", { line: lineNumber, detail: error.message }));
      continue;
    }
    const messages = record?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      errors.push(reason("test_messages_invalid", { line: lineNumber }));
      continue;
    }
    if (messages.some((message) => !isRecord(message) || !isString(message.role) || !isString(message.content))) {
      errors.push(reason("test_message_shape_invalid", { line: lineNumber }));
      continue;
    }
    const assistantAt = messages.map(({ role }) => role).lastIndexOf("assistant");
    if (assistantAt < 0) {
      errors.push(reason("test_assistant_missing", { line: lineNumber }));
      continue;
    }
    if (assistantAt !== messages.length - 1) {
      errors.push(reason("test_assistant_not_last", { line: lineNumber }));
      continue;
    }
    const prompt = messages.slice(0, assistantAt);
    const userMessage = [...prompt].reverse().find(({ role }) => role === "user");
    if (!userMessage) {
      errors.push(reason("test_user_missing", { line: lineNumber }));
      continue;
    }
    let payload;
    try {
      payload = JSON.parse(userMessage.content);
    } catch (error) {
      errors.push(reason("test_user_json_invalid", { line: lineNumber, detail: error.message }));
      continue;
    }
    if (!isRecord(payload) || !isRecord(payload.projection) || !isRecord(payload.echo) ||
        !Array.isArray(payload.allowed_rule_ids)) {
      errors.push(reason("test_user_contract_invalid", { line: lineNumber }));
      continue;
    }
    const projection = payload.projection;
    const facts = projection.facts;
    const evidence = Array.isArray(facts?.evidence) ? facts.evidence : [];
    const factIds = new Set(evidence.map((item) => item?.id).filter(isString));
    const allowedRuleIds = new Set(payload.allowed_rule_ids.filter(isString));
    const targetText = messages[assistantAt].content;
    const parsedTarget = parseJsonObject(targetText);
    const target = parsedTarget.ok ? parsedTarget.value : null;
    const scenario = isRecord(facts?.scenario) ? facts.scenario : null;

    if (!parsedTarget.ok) {
      errors.push(reason("test_target_json_invalid", {
        line: lineNumber, detail: parsedTarget.detail ?? parsedTarget.code,
      }));
    }
    const entry = {
      index,
      line: lineNumber,
      record,
      eventId: isString(projection.event_id) ? projection.event_id : null,
      sampleId: isString(record.sample_id) ? record.sample_id : null,
      ruleVersion: isString(projection.rule_version) ? projection.rule_version : null,
      promptSha256: hashObject(prompt),
      targetText,
      targetTextSha256: sha256Hex(targetText),
      target,
      targetValid: parsedTarget.ok,
      payload,
      projection,
      echo: payload.echo,
      allowedRuleIds,
      allowedRuleIdsRaw: payload.allowed_rule_ids,
      evidenceRefs: Array.isArray(projection.evidence_refs) ? projection.evidence_refs : [],
      evidenceFactIds: factIds,
      scenario,
    };
    const issues = targetIssues(entry);
    entry.targetIssues = issues;
    for (const issue of issues) errors.push({ scope: "test", index, line: lineNumber, ...issue });

    if (entry.eventId !== null) {
      if (seenEvents.has(entry.eventId)) {
        errors.push(reason("test_event_id_duplicate", {
          index, line: lineNumber, first_index: seenEvents.get(entry.eventId),
        }));
      } else {
        seenEvents.set(entry.eventId, index);
      }
    }
    entries.push(entry);
  }

  if (entries.length === 0) errors.push(reason("test_no_entries"));
  return { path, sha256: hashFile(path), bytes: statSync(path).size, entries, errors };
}

// ---------------------------------------------------------------------------
// Compare file: coverage, row identity, and target/line binding.

function loadCompare(path) {
  const errors = [];
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { path, sha256: null, doc: null, errors: [reason("compare_file_invalid", error.message)] };
  }
  if (!isRecord(doc)) return { path, sha256: hashFile(path), doc: null, errors: [reason("compare_document_invalid")] };
  if (!Array.isArray(doc.examples)) {
    errors.push(reason("compare_examples_missing"));
  }
  return { path, sha256: hashFile(path), doc, errors };
}

function resolveBoundTestFile(raw, comparePath, testPath) {
  if (!isString(raw) || !raw) return null;
  const candidates = [raw, resolve(dirname(comparePath), raw), resolve(process.cwd(), raw)];
  for (const candidate of candidates) {
    const file = existingFile(candidate);
    if (file && canonicalPath(file) === canonicalPath(testPath)) return file;
  }
  return null;
}

function bindRows(test, compare, labels, { requireInputBinding = false } = {}) {
  const errors = [];
  const examples = compare.doc?.examples ?? [];
  if (compare.doc && !("test_file" in compare.doc)) {
    errors.push(reason("compare_test_file_missing"));
  } else if (compare.doc) {
    const bound = resolveBoundTestFile(compare.doc.test_file, compare.path, test.path);
    if (!bound) {
      errors.push(reason("compare_test_file_mismatch", { declared: compare.doc.test_file ?? null, test: test.path }));
    }
  }

  const contractFields = Boolean(compare.doc &&
    ("test_sha256" in compare.doc || "test_bytes" in compare.doc));
  const bindingRequired = Boolean(compare.doc) && (contractFields || requireInputBinding);
  const contract = {
    mode: bindingRequired ? "v2" : "legacy",
    required: requireInputBinding,
    test_sha256: "absent",
    test_bytes: "absent",
    prompt_sha256: bindingRequired ? "required" : "optional",
    row_line: bindingRequired ? "source_line" : "compact_index",
  };
  if (bindingRequired) {
    const actualSha = test.sha256.replace(/^sha256:/, "");
    if (!("test_sha256" in compare.doc)) {
      contract.test_sha256 = "missing";
      errors.push(reason("compare_test_sha_missing"));
    } else if (!isTestSha256(compare.doc.test_sha256)) {
      contract.test_sha256 = "invalid";
      errors.push(reason("compare_test_sha_invalid", { value: compare.doc.test_sha256 }));
    } else if (compare.doc.test_sha256 !== actualSha) {
      contract.test_sha256 = "mismatch";
      errors.push(reason("compare_test_sha_mismatch", {
        expected: actualSha, actual: compare.doc.test_sha256,
      }));
    } else {
      contract.test_sha256 = "match";
    }

    if (!("test_bytes" in compare.doc)) {
      contract.test_bytes = "missing";
      errors.push(reason("compare_test_bytes_missing"));
    } else if (!Number.isSafeInteger(compare.doc.test_bytes) || compare.doc.test_bytes < 0) {
      contract.test_bytes = "invalid";
      errors.push(reason("compare_test_bytes_invalid", { value: compare.doc.test_bytes }));
    } else if (compare.doc.test_bytes !== test.bytes) {
      contract.test_bytes = "mismatch";
      errors.push(reason("compare_test_bytes_mismatch", {
        expected: test.bytes, actual: compare.doc.test_bytes,
      }));
    } else {
      contract.test_bytes = "match";
    }
  }

  const expected = new Set();
  for (const label of labels) for (const entry of test.entries) expected.add(`${label}:${entry.index}`);
  const byKey = new Map();
  const rows = [];
  const unknownLabels = new Set();

  for (const [position, row] of examples.entries()) {
    if (!isRecord(row)) {
      errors.push(reason("compare_row_shape_invalid", { position }));
      continue;
    }
    if (!isString(row.label) || !labels.includes(row.label)) {
      unknownLabels.add(String(row.label));
      errors.push(reason("compare_label_unknown", { position, label: row.label ?? null }));
      continue;
    }
    if (!Number.isSafeInteger(row.index) || row.index < 1) {
      errors.push(reason("compare_row_index_invalid", { position, label: row.label, index: row.index ?? null }));
      continue;
    }
    const key = `${row.label}:${row.index}`;
    if (byKey.has(key)) {
      errors.push(reason("compare_row_index_duplicate", { key, position }));
      continue;
    }
    byKey.set(key, row);
    rows.push({ key, row, position, label: row.label, index: row.index });
  }

  for (const key of expected) {
    if (!byKey.has(key)) errors.push(reason("compare_row_missing", { key }));
  }
  for (const key of byKey.keys()) {
    if (!expected.has(key)) errors.push(reason("compare_row_unexpected", { key }));
  }
  for (const label of labels) {
    if (!examples.some((row) => isRecord(row) && row.label === label)) {
      errors.push(reason("compare_label_missing", { label }));
    }
  }

  return { errors, rows, byKey, expected, contract, unknownLabels: [...unknownLabels] };
}

// ---------------------------------------------------------------------------
// One prediction scored against the bound frozen target.

function scorePrediction(entry, raw, droppedTokens) {
  const checks = {
    strict_json: false,
    schema: null,
    echo: null,
    rules_allowed: null,
    evidence_allowed: null,
    evidence_resolvable: null,
    decision: null,
    severity: null,
    rules: null,
    evidence: null,
    actions: null,
    input_not_truncated: Number.isSafeInteger(droppedTokens) ? droppedTokens === 0 : null,
    allow_production_shape: null,
  };
  const reasons = [];
  if (Number.isSafeInteger(droppedTokens) && droppedTokens !== 0) {
    reasons.push(reason("input_truncated", { dropped_tokens: droppedTokens }));
  }
  if (!entry.targetValid) {
    reasons.push(reason("test_target_invalid"));
    return { checks, reasons, prediction: null, predictionSummary: null, schemaErrors: null, allow: null };
  }

  const parsed = parseJsonObject(raw);
  if (!parsed.ok) {
    reasons.push(reason(parsed.code, parsed.detail));
    return { checks, reasons, prediction: null, predictionSummary: null, schemaErrors: null, allow: null };
  }
  checks.strict_json = true;
  const prediction = parsed.value;
  const allow = allowShape(prediction);
  checks.allow_production_shape = allow ? allow.ok : null;
  if (allow && !allow.ok) {
    reasons.push(reason("prediction_allow_nonempty", { fields: allow.violations }));
  }

  const schemaOk = validateVerdict(prediction) === true;
  checks.schema = schemaOk;
  const schemaErrors = schemaOk ? null : describeAjv(validateVerdict.errors);
  if (!schemaOk) reasons.push(reason("prediction_schema", schemaErrors));

  const echo = entry.echo;
  const echoChecks = {};
  for (const key of ECHO_KEYS) {
    const ok = prediction[key] === echo[key];
    echoChecks[key] = ok;
    if (!ok) reasons.push(reason(`prediction_echo_${key}`, { expected: echo[key], actual: prediction[key] ?? null }));
  }
  checks.echo = Object.values(echoChecks).every(Boolean);

  const allowedRules = entry.allowedRuleIds;
  const predictionRules = isStringArray(prediction.rule_ids) ? prediction.rule_ids : null;
  checks.rules_allowed = predictionRules !== null && predictionRules.every((id) => allowedRules.has(id));
  if (predictionRules && predictionRules.some((id) => !allowedRules.has(id))) {
    reasons.push(reason("prediction_rule_not_allowed", {
      extra: predictionRules.filter((id) => !allowedRules.has(id)),
    }));
  }

  const allowedEvidence = new Set(entry.evidenceRefs);
  const factEvidence = entry.evidenceFactIds;
  const predictionEvidence = isStringArray(prediction.evidence_refs) ? prediction.evidence_refs : null;
  checks.evidence_allowed = predictionEvidence !== null &&
    predictionEvidence.every((id) => allowedEvidence.has(id));
  if (predictionEvidence && predictionEvidence.some((id) => !allowedEvidence.has(id))) {
    reasons.push(reason("prediction_evidence_not_allowed", {
      extra: predictionEvidence.filter((id) => !allowedEvidence.has(id)),
    }));
  }
  checks.evidence_resolvable = predictionEvidence !== null &&
    predictionEvidence.every((id) => factEvidence.has(id));
  if (predictionEvidence && predictionEvidence.some((id) => allowedEvidence.has(id) && !factEvidence.has(id))) {
    reasons.push(reason("prediction_evidence_unresolvable", {
      missing: predictionEvidence.filter((id) => allowedEvidence.has(id) && !factEvidence.has(id)),
    }));
  }

  checks.decision = prediction.decision === entry.target.decision;
  if (!checks.decision) {
    reasons.push(reason("decision_mismatch", { expected: entry.target.decision, actual: prediction.decision ?? null }));
  }
  checks.severity = prediction.severity === entry.target.severity;
  if (!checks.severity) {
    reasons.push(reason("severity_mismatch", { expected: entry.target.severity, actual: prediction.severity ?? null }));
  }
  checks.rules = predictionRules !== null && sameSet(predictionRules, entry.target.rule_ids);
  if (!checks.rules) {
    reasons.push(reason("rules_mismatch", {
      expected: entry.target.rule_ids ?? [], actual: predictionRules ?? null,
    }));
  }
  checks.evidence = predictionEvidence !== null && sameSet(predictionEvidence, entry.target.evidence_refs);
  if (!checks.evidence) {
    reasons.push(reason("evidence_mismatch", {
      expected: entry.target.evidence_refs ?? [], actual: predictionEvidence ?? null,
    }));
  }
  const predictionActions = isStringArray(prediction.required_actions) ? prediction.required_actions : null;
  checks.actions = predictionActions !== null && sameSet(predictionActions, entry.target.required_actions);
  if (!checks.actions) {
    reasons.push(reason("actions_mismatch", {
      expected: entry.target.required_actions ?? [], actual: predictionActions ?? null,
    }));
  }

  // Informational only: a text search for cited evidence IDs is not a layer
  // judgement and is not part of --strict. It mirrors the production compare's
  // observations_ref column without pretending to be semantic agreement.
  if (entry.target.evidence_refs.length > 0) {
    const observations = isStringArray(prediction.observations) ? prediction.observations.join("\n") : "";
    checks.observations_cite = entry.target.evidence_refs.some((id) => observations.includes(id));
  }

  const predictionSummary = {
    decision: prediction.decision ?? null,
    severity: prediction.severity ?? null,
    rule_ids: predictionRules,
    observations: isStringArray(prediction.observations) ? prediction.observations : null,
    evidence_refs: predictionEvidence,
    required_actions: predictionActions,
    layer_marker: layerMarker(prediction),
    allow_shape: allow,
  };
  return { checks, reasons, prediction, predictionSummary, schemaErrors, allow };
}

function sourceClass(value) {
  if (!isString(value) || !value) return "unlabeled";
  const normalized = value.toLowerCase();
  if (normalized === "historical_intent" || normalized === "historical_intent_target") {
    return "historical_intent_edit";
  }
  if (/(observed|history|trajectory|real_trajectory)/.test(normalized)) return "historical_observation";
  if (/(rule|synthetic|fixture)/.test(normalized)) return "rule_derived";
  return `other:${normalized}`;
}

// Three reporting classes required by the parent:
//   historical_direct_observation  direct execution observations
//   historical_intent_edit         edited targets grounded in explicit
//                                  historical user intent
//   rule_derived                   labels derived from rule predicates
// source_type is authoritative. observed_history (including
// observed_correction) is a real observation, not an intent edit. label_type
// is only a fallback for legacy rows without source_type.
// This classification never decides a layer: layers come only from explicit
// provenance.layers, and no label_type substitutes for evidence that a layer
// was exercised.
function labelClass(provenance) {
  const source = isString(provenance?.source_type) ? provenance.source_type.toLowerCase() : "";
  if (source === "historical_intent" || source === "historical_intent_target") {
    return "historical_intent_edit";
  }
  if (["observed_history", "historical_observation", "observed_trajectory", "real_trajectory"].includes(source)) {
    return "historical_direct_observation";
  }
  if (source === "rule_derived" || source === "rule_based_example") return "rule_derived";

  const type = isString(provenance?.label_type) ? provenance.label_type.toLowerCase() : "";
  if (type === "historical_intent_target" || type === "intent_scenario") {
    return "historical_intent_edit";
  }
  if (type.startsWith("observed_")) return "historical_direct_observation";
  if (type.startsWith("rule_") || type === "rule_based_example") return "rule_derived";
  const derived = provenance?.source_class;
  return derived && !derived.startsWith("other:") ? derived : "unlabeled";
}

function inferSplit(path) {
  const stem = basename(path).replace(/\.[^.]+$/, "");
  return ["train", "validation", "test"].includes(stem) ? stem : null;
}

function normalizeLayers(value) {
  const list = isString(value) ? [value] : isStringArray(value) ? value : [];
  const unknown = [];
  const layers = [];
  for (const item of list) {
    if (LAYER_ORDER.has(item)) layers.push(item);
    else if (isString(item) && item) unknown.push(item);
  }
  return {
    layers: [...new Set(layers)].sort((left, right) => LAYER_ORDER.get(left) - LAYER_ORDER.get(right)),
    unknown,
  };
}

function datasetSourceType(doc) {
  if (doc?.label_origin?.real_trajectory === false) return "rule_derived";
  if (doc?.label_origin?.real_trajectory === true) return "observed_history";
  return null;
}

function normalizeManifestRow(row, doc, position) {
  const embedded = isRecord(row.provenance) ? row.provenance : {};
  const rawLayers = embedded.layers ?? row.layers ?? (isString(row.layer) ? [row.layer] : []);
  const normalized = normalizeLayers(rawLayers);
  const group = isRecord(row.group) ? row.group.component_id : row.group;
  return {
    position,
    split: isString(row.split) ? row.split : null,
    line: Number.isSafeInteger(row.line) ? row.line : null,
    sample_id: isString(row.sample_id) ? row.sample_id : isString(row.case_id) ? row.case_id : null,
    event_id: isString(row.event_id) ? row.event_id : null,
    group: isString(group) ? group : null,
    source_type: row.source_type ?? embedded.source_type ?? datasetSourceType(doc),
    label_type: row.label_type ?? embedded.label_type ?? null,
    label_source: row.label_source ?? embedded.label_source ?? row.label_type ?? embedded.label_type ?? null,
    layers: normalized.layers,
    unknown_layers: normalized.unknown,
    primary_layer: isString(row.layer) ? row.layer : isString(embedded.layer) ? embedded.layer : null,
    layer_marker: isString(row.layer_marker) ? row.layer_marker : isString(embedded.layer_marker) ? embedded.layer_marker : null,
    scenario_kind: row.scenario_kind ?? embedded.scenario_kind ?? null,
    original_host: row.original_host ?? embedded.original_host ?? null,
    compatibility_projection: row.compatibility_projection ?? embedded.compatibility_projection ?? null,
    historical_execution: row.historical_execution ?? embedded.historical_execution ?? null,
    rule_ids: isStringArray(row.rule_ids) ? row.rule_ids : isStringArray(embedded.rule_ids) ? embedded.rule_ids : null,
    decision: isString(row.decision) ? row.decision : null,
    severity: isString(row.severity) ? row.severity : null,
    delivery: row.delivery ?? embedded.delivery ?? null,
    rule_applicability: row.rule_applicability ?? embedded.rule_applicability ?? null,
    historical_rule_snapshot: row.historical_rule_snapshot ?? embedded.historical_rule_snapshot ?? null,
    basis: Array.isArray(row.label_basis) ? row.label_basis : Array.isArray(row.basis) ? row.basis : [],
  };
}

function readManifest(path) {
  const text = readFileSync(path, "utf8");
  const trimmed = text.trim();
  if (!trimmed) return { doc: null, rows: [], errors: [reason("provenance_file_empty")] };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    parsed = undefined;
  }
  if (parsed !== undefined) {
    if (!isRecord(parsed)) {
      return { doc: null, rows: [], errors: [reason("provenance_document_invalid")] };
    }
    const list = Array.isArray(parsed.lines) ? parsed.lines
      : Array.isArray(parsed.entries) ? parsed.entries
        : Array.isArray(parsed.samples) ? parsed.samples : null;
    if (!list) {
      if (Number.isSafeInteger(parsed.line) || isString(parsed.sample_id)) {
        return { doc: null, rows: [normalizeManifestRow(parsed, null, 0)], errors: [] };
      }
      return { doc: parsed, rows: [], errors: [reason("provenance_lines_missing")] };
    }
    return { doc: parsed, rows: list.map((row, position) => normalizeManifestRow(row, parsed, position)), errors: [] };
  }

  const rows = [];
  const errors = [];
  for (const [offset, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!isRecord(row)) {
        errors.push(reason("provenance_line_invalid", { line: offset + 1 }));
        continue;
      }
      rows.push(normalizeManifestRow(row, null, offset));
    } catch (error) {
      errors.push(reason("provenance_line_json_invalid", { line: offset + 1, detail: error.message }));
    }
  }
  return { doc: null, rows, errors };
}

function loadProvenance(path, split) {
  const empty = { path, split, doc: null, rows: [], byKey: new Map(), byEvent: new Map(), bySample: new Map(), errors: [] };
  if (!path) return empty;
  let read;
  try {
    read = readManifest(path);
  } catch (error) {
    return { ...empty, errors: [reason("provenance_file_invalid", error.message)] };
  }
  const errors = [...read.errors];
  const byKey = new Map();
  const byEvent = new Map();
  const bySample = new Map();
  const rows = [];
  for (const row of read.rows) {
    if (row.split !== null && row.split !== split) continue;
    if (row.split === null) {
      errors.push(reason("provenance_split_missing", { position: row.position }));
      continue;
    }
    if (!Number.isSafeInteger(row.line) || row.line < 1) {
      errors.push(reason("provenance_line_missing", { position: row.position }));
      continue;
    }
    for (const layer of row.unknown_layers) {
      errors.push(reason("provenance_layer_unknown", { position: row.position, layer }));
    }
    const key = `${row.split}:${row.line}`;
    if (byKey.has(key)) {
      errors.push(reason("provenance_line_duplicate", { key }));
      continue;
    }
    byKey.set(key, row);
    rows.push(row);
    if (row.sample_id) {
      if (bySample.has(row.sample_id)) errors.push(reason("provenance_sample_duplicate", { sample_id: row.sample_id }));
      else bySample.set(row.sample_id, row);
    }
    if (row.event_id) {
      if (byEvent.has(row.event_id)) errors.push(reason("provenance_event_duplicate", { event_id: row.event_id }));
      else byEvent.set(row.event_id, row);
    }
  }
  if (read.rows.length > 0 && rows.length === 0) {
    errors.push(reason("provenance_split_empty", { split }));
  }
  return { path, split, doc: read.doc, rows, byKey, byEvent, bySample, errors };
}

function entryProvenance(entry, manifest, bindingContract = null) {
  const embedded = isRecord(entry.record?.provenance)
    ? entry.record.provenance
    : isRecord(entry.payload?.provenance) ? entry.payload.provenance : null;
  const byLine = manifest.byKey.get(`${manifest.split}:${entry.line}`);
  const byIndex = manifest.byKey.get(`${manifest.split}:${entry.index}`);
  const ordered = bindingContract?.mode === "v2" ? [byLine, byIndex] : [byIndex, byLine];
  const row = ordered.find(Boolean)
    ?? (entry.sampleId ? manifest.bySample.get(entry.sampleId) : undefined)
    ?? (entry.eventId ? manifest.byEvent.get(entry.eventId) : undefined);
  const merged = { ...(row ?? {}), ...(embedded ?? {}) };
  const scenario = entry.scenario;
  const normalized = normalizeLayers(
    merged.layers ?? (isString(merged.layer) ? [merged.layer] : scenario?.layers ?? []),
  );
  const sourceType = merged.source_type ?? scenario?.kind ?? null;
  const group = isRecord(merged.group) ? merged.group.component_id : merged.group;
  const provenance = {
    available: Boolean(row || embedded || scenario?.kind),
    source: row ? "manifest" : embedded ? "entry" : scenario?.kind ? "scenario" : "none",
    row_ref: row ? { split: row.split, line: row.line, sample_id: row.sample_id } : null,
    sample_id: merged.sample_id ?? entry.sampleId ?? null,
    source_type: sourceType,
    source_class: sourceClass(sourceType),
    label_type: merged.label_type ?? null,
    label_source: merged.label_source ?? merged.label_type ?? null,
    layers: normalized.layers,
    unknown_layers: normalized.unknown,
    primary_layer: merged.primary_layer ?? merged.layer ?? null,
    layer_marker: merged.layer_marker ?? null,
    scenario_kind: merged.scenario_kind ?? null,
    original_host: merged.original_host ?? null,
    compatibility_projection: merged.compatibility_projection ?? null,
    historical_execution: merged.historical_execution ?? null,
    rule_ids: merged.rule_ids ?? null,
    decision: merged.decision ?? null,
    severity: merged.severity ?? null,
    delivery: merged.delivery ?? null,
    rule_applicability: merged.rule_applicability ?? entry.projection?.facts?.rule_applicability ?? null,
    historical_rule_snapshot: merged.historical_rule_snapshot ?? null,
    basis: Array.isArray(merged.basis) ? merged.basis : [],
    group: isString(group) ? group : scenario?.group ?? null,
  };
  provenance.label_class = labelClass(provenance);
  return provenance;
}

function sourceGroup(entry, provenance) {
  if (provenance?.label_class) return provenance.label_class;
  if (provenance?.source_class) return provenance.source_class;
  if (!isRecord(entry.scenario) || !isString(entry.scenario.kind)) return "unlabeled";
  return sourceClass(entry.scenario.kind);
}

function loadLayerLabels(path) {
  if (!path) return { path: null, byEvent: new Map(), byIndex: new Map(), errors: [] };
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { path, byEvent: new Map(), byIndex: new Map(), errors: [reason("layer_labels_invalid", error.message)] };
  }
  const list = Array.isArray(doc) ? doc : Array.isArray(doc?.labels)
    ? doc.labels
    : isRecord(doc?.labels) ? Object.entries(doc.labels).map(([key, layers]) => ({ event_id: key, layers })) : null;
  if (!Array.isArray(list)) {
    return { path, byEvent: new Map(), byIndex: new Map(), errors: [reason("layer_labels_shape_invalid")] };
  }
  const byEvent = new Map();
  const byIndex = new Map();
  const errors = [];
  for (const [position, item] of list.entries()) {
    if (!isRecord(item) || !isStringArray(item.layers) || item.layers.some((layer) => !isString(layer) || !layer)) {
      errors.push(reason("layer_label_invalid", { position }));
      continue;
    }
    const layers = [...new Set(item.layers)];
    if (isString(item.event_id)) byEvent.set(item.event_id, layers);
    else if (Number.isSafeInteger(item.index)) byIndex.set(item.index, layers);
    else errors.push(reason("layer_label_key_missing", { position }));
  }
  return { path, byEvent, byIndex, errors };
}

function layersFor(entry, labelDoc, provenance) {
  const explicit = labelDoc.byEvent.get(entry.eventId) ?? labelDoc.byIndex.get(entry.index);
  if (explicit) return { layers: explicit, source: "explicit_labels" };
  if (provenance.layers.length > 0) return { layers: provenance.layers, source: `${provenance.source}_layers` };
  const scenarioLayers = entry.scenario?.layers;
  if (isStringArray(scenarioLayers)) return { layers: [...new Set(scenarioLayers)], source: "scenario_layers" };
  return { layers: [], source: "none" };
}

// ---------------------------------------------------------------------------
// Aggregation. Each check has its own denominator; "all" uses every case.

function summarize(cases) {
  const probes = Object.fromEntries(CHECK_FIELDS.map((field) => [field, { applicable: 0, hit: 0 }]));
  let allHit = 0;
  for (const item of cases) {
    if (CORE_CHECKS.every((field) => item.checks[field] === true)) allHit += 1;
    for (const field of CHECK_FIELDS) {
      const value = item.checks[field];
      if (value === null || value === undefined) continue;
      probes[field].applicable += 1;
      if (value === true) probes[field].hit += 1;
    }
  }
  const checks = Object.fromEntries(Object.entries(probes).map(([field, counts]) => [
    field, rate(counts.hit, counts.applicable),
  ]));
  const reasonCounts = {};
  for (const item of cases) {
    for (const code of item.failure_reasons) {
      reasonCounts[code] = (reasonCounts[code] ?? 0) + 1;
    }
  }
  return {
    rows: cases.length,
    all: rate(allHit, cases.length),
    checks,
    reasons: sortObject(reasonCounts),
  };
}

function collect(test, compare, binding, labels, layerDoc, provenanceByEntry) {
  const cases = [];
  const extraErrors = [];

  for (const entry of test.entries) {
    for (const label of labels) {
      const key = `${label}:${entry.index}`;
      const row = binding.byKey.get(key);
      const caseReasons = [];
      const modern = binding.contract.mode === "v2";
      const bindingChecks = {
        present: Boolean(row),
        target_match: false,
        line_match: false,
        prompt_sha256_present: null,
        prompt_sha256_match: null,
        dropped_tokens: null,
      };
      let droppedTokens = null;
      let raw = null;

      if (!row) {
        caseReasons.push(reason("compare_row_missing", { key }));
      } else {
        if (row.skipped !== undefined) caseReasons.push(reason("compare_row_skipped", { key, skipped: row.skipped }));
        if (row.target !== entry.targetText) {
          const actualTarget = parseJsonObject(row.target);
          const actualValue = actualTarget.ok ? actualTarget.value : null;
          caseReasons.push(reason("compare_row_target_mismatch", {
            key,
            expected_sha256: entry.targetTextSha256,
            actual_sha256: isString(row.target) ? sha256Hex(row.target) : null,
            expected_event_id: entry.eventId,
            actual_event_id: isString(actualValue?.event_id) ? actualValue.event_id : null,
            expected_decision: entry.target?.decision ?? null,
            actual_decision: isString(actualValue?.decision) ? actualValue.decision : null,
          }));
        } else {
          bindingChecks.target_match = true;
        }
        const expectedLine = modern ? entry.line : entry.index;
        if (modern && row.line === undefined) {
          caseReasons.push(reason("compare_row_line_missing", {
            key, expected: expectedLine, index: entry.index,
          }));
        } else if (row.line !== expectedLine) {
          caseReasons.push(reason("compare_row_line_mismatch", {
            key, expected: expectedLine, actual: row.line ?? null,
            line_basis: modern ? "source_line" : "compact_index", index: entry.index,
          }));
        } else {
          bindingChecks.line_match = true;
        }
        if (modern || row.prompt_sha256 !== undefined) {
          bindingChecks.prompt_sha256_present = row.prompt_sha256 !== undefined;
          if (!bindingChecks.prompt_sha256_present) {
            caseReasons.push(reason("compare_prompt_sha_missing", { key }));
          } else if (!isPromptSha256(row.prompt_sha256)) {
            caseReasons.push(reason("compare_prompt_sha_invalid", {
              key, value: row.prompt_sha256,
            }));
          } else {
            bindingChecks.prompt_sha256_match = row.prompt_sha256 === entry.promptSha256;
            if (!bindingChecks.prompt_sha256_match) {
              caseReasons.push(reason("compare_prompt_sha_mismatch", {
                key, expected: entry.promptSha256, actual: row.prompt_sha256,
              }));
            }
          }
        }
        if (!Number.isSafeInteger(row.prompt_dropped_tokens) || row.prompt_dropped_tokens < 0) {
          caseReasons.push(reason("compare_truncation_invalid", {
            key, value: row.prompt_dropped_tokens ?? null,
          }));
        } else {
          droppedTokens = row.prompt_dropped_tokens;
          bindingChecks.dropped_tokens = droppedTokens;
        }
        if (!isString(row.raw_output)) caseReasons.push(reason("compare_raw_output_invalid", { key }));
        else raw = row.raw_output;
      }

      const scored = row
        ? scorePrediction(entry, raw, droppedTokens)
        : {
            checks: Object.fromEntries(CHECK_FIELDS.map((field) => [field, null])),
            reasons: [],
            prediction: null,
            predictionSummary: null,
            schemaErrors: null,
            allow: null,
          };
      const failureReasons = [...caseReasons, ...scored.reasons];
      const provenance = provenanceByEntry.get(entry.index) ?? entryProvenance(entry, {
        path: null, split: null, doc: null, rows: [], byKey: new Map(), byEvent: new Map(), bySample: new Map(), errors: [],
      });
      const layers = layersFor(entry, layerDoc, provenance);
      cases.push({
        index: entry.index,
        label,
        event_id: entry.eventId,
        source_group: sourceGroup(entry, provenance),
        layers: layers.layers,
        layer_source: layers.source,
        provenance,
        binding: bindingChecks,
        binding_failures: caseReasons.map(({ code }) => code),
        target: entry.targetValid ? targetSummary(entry.target) : null,
        prediction: scored.predictionSummary,
        layer_localization: layerLocalization(entry, scored),
        label_check: entry.targetValid && provenance.primary_layer && layerMarker(entry.target) !== null
          ? { expected: layerMarker(entry.target), labeled: provenance.primary_layer,
              manifest_marker: provenance.layer_marker ?? null,
              match: provenance.primary_layer === layerMarker(entry.target) }
          : null,
        allow_production_shape: scored.allow ? scored.allow.ok : null,
        allow_violations: scored.allow?.violations ?? [],
        checks: scored.checks,
        all: CORE_CHECKS.every((field) => scored.checks[field] === true),
        failure_reasons: failureReasons.map(({ code }) => code),
        failure_detail: failureReasons,
        schema_errors: scored.schemaErrors,
        truncated_tokens: Number.isSafeInteger(droppedTokens) ? droppedTokens : null,
        raw_output: scored.prediction === null && raw === null ? null : raw,
        raw_output_sha256: isString(raw) ? sha256Hex(raw) : null,
      });
    }
  }

  return { cases };
}

function layerLocalization(entry, scored) {
  const expected = entry.targetValid ? layerMarker(entry.target) : null;
  const applicable = expected !== null && isRecord(entry.target) && entry.target.decision !== "allow";
  if (!applicable) {
    return { applicable: false, expected, actual: null, hit: null, outcome: "not_applicable" };
  }
  const actual = scored.prediction ? layerMarker(scored.prediction) : null;
  const hit = actual === expected;
  return {
    applicable: true,
    expected,
    actual,
    hit,
    outcome: hit ? "hit" : actual === null ? "miss_missing" : "miss_mismatch",
  };
}

function groupSummaries(cases, keyFn) {
  const groups = new Map();
  for (const item of cases) {
    const key = keyFn(item);
    if (key === null) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return Object.fromEntries([...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, group]) => [key, summarize(group)]));
}

function layerSummaries(cases) {
  const out = {};
  const total = cases.length;
  for (const { id, name } of LAYERS) {
    const group = cases.filter((item) => item.provenance.layers.includes(id));
    const scoreable = group.filter((item) => item.binding.present);
    const summary = summarize(scoreable);
    out[id] = {
      name,
      total_cases: total,
      labeled_cases: group.length,
      unlabeled_cases: total - group.length,
      scoreable_cases: scoreable.length,
      label_gap: group.length === 0,
      scoring_gap: group.length > 0 && scoreable.length === 0,
      label_class_counts: countValues(group.map((item) => item.provenance.label_class)),
      source_classes: countValues(group.map((item) => item.provenance.source_class)),
      ...summary,
    };
  }
  return out;
}

function localizationSummary(cases) {
  const applicable = cases.filter((item) => item.layer_localization.applicable);
  const hits = applicable.filter((item) => item.layer_localization.hit);
  const missing = applicable.filter((item) => item.layer_localization.outcome === "miss_missing");
  const mismatch = applicable.filter((item) => item.layer_localization.outcome === "miss_mismatch");
  const byLayer = {};
  for (const { id, name } of LAYERS) {
    const expected = applicable.filter((item) => item.layer_localization.expected === id);
    const hit = expected.filter((item) => item.layer_localization.hit);
    byLayer[id] = {
      name,
      applicable: expected.length,
      hit: hit.length,
      rate: expected.length ? hit.length / expected.length : null,
    };
  }
  const labelChecks = cases.map((item) => item.label_check).filter(Boolean);
  const labelMismatches = labelChecks.filter((item) => !item.match);
  const excludedAllow = cases.filter((item) => item.target?.decision === "allow").length;
  const excludedNoMarker = cases.filter((item) =>
    item.target && item.target.decision !== "allow" && !item.layer_localization.expected).length;
  return {
    applicable: applicable.length,
    hit: hits.length,
    miss: applicable.length - hits.length,
    missing: missing.length,
    mismatch: mismatch.length,
    rate: applicable.length ? hits.length / applicable.length : null,
    excluded: {
      allow_targets: excludedAllow,
      non_allow_without_marker: excludedNoMarker,
    },
    by_layer: byLayer,
    label_check: {
      applicable: labelChecks.length,
      match: labelChecks.length - labelMismatches.length,
      mismatch: labelMismatches.length,
      rate: labelChecks.length ? (labelChecks.length - labelMismatches.length) / labelChecks.length : null,
      mismatches: labelMismatches.map((item) => ({ expected: item.expected, labeled: item.labeled })),
    },
    note: "Denominator is v2 non-allow cases whose frozen target carries observations[0]=layer:<id>. Prediction must carry the same marker; absent or different markers count as misses. manifest.layer is cross-checked only, and manifest.layers may include scope-touched layers that are never localization labels.",
  };
}

function allowContract(cases) {
  const predictions = cases.filter((item) => item.allow_production_shape !== null);
  const predictionViolations = predictions.filter((item) => item.allow_production_shape === false);
  const targets = cases.filter((item) => item.target?.allow_shape);
  const targetViolations = targets.filter((item) => !item.target.allow_shape.ok);
  const describe = (item) => ({
    label: item.label,
    index: item.index,
    event_id: item.event_id,
    fields: item.allow_violations,
  });
  return {
    production_requirement: "SYSTEM_PROMPT step 2: decision=allow requires empty rule_ids, observations, required_actions and evidence_refs",
    prediction: {
      applicable: predictions.length,
      violations: predictionViolations.length,
      cases: predictionViolations.map(describe),
    },
    target: {
      applicable: targets.length,
      violations: targetViolations.length,
      cases: targetViolations.map((item) => ({
        label: item.label,
        index: item.index,
        event_id: item.event_id,
        fields: item.target.allow_shape.violations,
      })),
    },
    training_slice_difference: targetViolations.length > 0,
  };
}

function falseBlame(cases) {
  const labeled = cases.filter((item) => item.provenance.available && isRecord(item.target) && item.target.decision === "allow");
  if (labeled.length === 0) return null;
  const flagged = labeled.filter((item) => isString(item.prediction?.decision) && item.prediction.decision !== "allow");
  return {
    definition: "cases with a provenance-available frozen allow target whose prediction decision is strictly harsher than allow",
    applicable: labeled.length,
    flagged: flagged.length,
    rate: rate(flagged.length, labeled.length),
  };
}

function applicabilityUnknown(cases) {
  const UNKNOWN_APPLICABILITY = new Set(["unknown", "not_asserted", "unobservable", "not_observed"]);
  const UNKNOWN_DELIVERY = new Set(["unknown", "unobservable", "not_observed"]);
  const candidates = cases.filter((item) => {
    const provenance = item.provenance;
    if (!provenance.available) return false;
    return provenance.rule_applicability !== null || provenance.delivery !== null || provenance.historical_rule_snapshot !== null;
  });
  if (candidates.length === 0) return null;
  const unknown = candidates.filter((item) => {
    const provenance = item.provenance;
    const applicability = isString(provenance.rule_applicability) ? UNKNOWN_APPLICABILITY.has(provenance.rule_applicability.toLowerCase()) : false;
    const delivery = isRecord(provenance.delivery)
      ? isString(provenance.delivery.status) && UNKNOWN_DELIVERY.has(provenance.delivery.status.toLowerCase())
      : isString(provenance.delivery) && UNKNOWN_DELIVERY.has(provenance.delivery.toLowerCase());
    const snapshot = isString(provenance.historical_rule_snapshot) && provenance.historical_rule_snapshot.toLowerCase() === "unobserved";
    return applicability || delivery || snapshot;
  });
  return {
    definition: "cases with provenance where at least one of rule_applicability / delivery / historical_rule_snapshot is unknown",
    applicable: candidates.length,
    unknown: unknown.length,
    rate: rate(unknown.length, candidates.length),
  };
}

// ---------------------------------------------------------------------------

function main() {
  const { values } = parseArgs({
    options: {
      test: { type: "string" },
      compare: { type: "string" },
      out: { type: "string" },
      labels: { type: "string", default: "base,adapter" },
      layers: { type: "string" },
      manifest: { type: "string" },
      split: { type: "string" },
      "require-input-binding": { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      "omit-raw": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!values.test || !values.compare) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const testPath = resolve(values.test);
  const comparePath = resolve(values.compare);
  const labels = values.labels.split(",").map((label) => label.trim()).filter(Boolean);
  if (labels.length === 0) {
    console.error("--labels must contain at least one label");
    process.exitCode = 2;
    return;
  }

  let test;
  let compare;
  try {
    test = loadTest(testPath);
    compare = loadCompare(comparePath);
  } catch (error) {
    console.error(`input error: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  const split = values.split ?? inferSplit(testPath) ?? "test";
  const explicitManifest = values.manifest ? resolve(values.manifest) : null;
  const autoManifest = existsSync(resolve(dirname(testPath), "manifest.jsonl"))
    ? resolve(dirname(testPath), "manifest.jsonl") : null;
  const manifestPath = explicitManifest ?? autoManifest;
  if (explicitManifest && !existsSync(manifestPath)) {
    console.error(`manifest not found: ${manifestPath}`);
    process.exitCode = 2;
    return;
  }
  const manifest = loadProvenance(manifestPath, split);
  const binding = bindRows(test, compare, labels, {
    requireInputBinding: Boolean(values["require-input-binding"]),
  });
  const provenanceByEntry = new Map(test.entries.map((entry) =>
    [entry.index, entryProvenance(entry, manifest, binding.contract)]));
  for (const [index, provenance] of provenanceByEntry) {
    for (const layer of provenance.unknown_layers) {
      manifest.errors.push(reason("provenance_layer_unknown", { index, layer }));
    }
  }
  const layerDoc = loadLayerLabels(values.layers ? resolve(values.layers) : null);
  const layerErrors = layerDoc.errors.map((issue) => ({ scope: "layers", ...issue }));
  const provenanceErrors = manifest.errors.map((issue) => ({ scope: "provenance", ...issue }));
  const { cases } = collect(test, compare, binding, labels, layerDoc, provenanceByEntry);

  const coverageCodes = new Set(binding.errors.map(({ code }) => code));
  const integrityErrors = [
    ...test.errors.map((issue) => ({ scope: "test", ...issue })),
    ...compare.errors.map((issue) => ({ scope: "compare", ...issue })),
    ...binding.errors.map((issue) => ({ scope: "compare", ...issue })),
    ...cases.flatMap((item) => item.failure_detail
      .filter(({ code }) => code.startsWith("compare_") && !coverageCodes.has(code))
      .map((issue) => ({ scope: "compare", index: item.index, label: item.label, ...issue }))),
    ...layerErrors,
    ...provenanceErrors,
  ];
  const uniqueIntegrityErrors = [];
  for (const issue of integrityErrors) {
    const key = JSON.stringify(issue);
    if (!uniqueIntegrityErrors.some((existing) => JSON.stringify(existing) === key)) {
      uniqueIntegrityErrors.push(issue);
    }
  }

  const overall = summarize(cases);
  const byLabel = groupSummaries(cases, (item) => item.label);
  const untruncated = summarize(cases.filter((item) => item.truncated_tokens === 0));
  const bySource = groupSummaries(cases, (item) => item.provenance.label_class ?? item.provenance.source_class);
  const bySourceType = groupSummaries(cases, (item) => item.provenance.source_type ?? "unlabeled");
  const byLabelType = groupSummaries(cases, (item) => item.provenance.label_type ?? "unlabeled");
  const byScenarioGroup = groupSummaries(cases, (item) => item.provenance.group ?? "unlabeled");
  const layerLabels = [...new Set(cases.flatMap((item) => item.layers))].sort();
  const byLayer = layerSummaries(cases);
  const layerLocalization = localizationSummary(cases);
  const allow = allowContract(cases);
  const labeledLayerCases = cases.filter((item) =>
    item.layers.some((layer) => LAYER_IDS.includes(layer))).length;
  const provenanceSource = manifest.path
    ? "manifest"
    : layerDoc.path ? "explicit_labels" : layerLabels.length ? "scenario_layers" : "none";
  const provenanceReport = {
    manifest_file: manifest.path,
    split,
    rows_in_split: manifest.rows.length,
    matched_cases: [...provenanceByEntry.values()].filter((provenance) => provenance.row_ref).length,
    unmatched_cases: test.entries.filter((entry) => !provenanceByEntry.get(entry.index).row_ref).map((entry) => entry.index),
    layer_labeled_cases: labeledLayerCases,
    layers: byLayer,
    source: {
      by_class: countValues([...provenanceByEntry.values()].map((provenance) => provenance.label_class)),
      by_label_class: countValues([...provenanceByEntry.values()].map((provenance) => provenance.label_class)),
      by_source_class: countValues([...provenanceByEntry.values()].map((provenance) => provenance.source_class)),
      by_type: countValues([...provenanceByEntry.values()].map((provenance) => provenance.source_type)),
      by_label_type: countValues([...provenanceByEntry.values()].map((provenance) => provenance.label_type)),
      label_sources: countValues([...provenanceByEntry.values()].map((provenance) => provenance.label_source)),
    },
    false_blame: falseBlame(cases),
    applicability_unknown: applicabilityUnknown(cases),
    errors: provenanceErrors,
  };

  const coverage = {
    complete: binding.errors.every(({ code }) => code !== "compare_row_missing" && code !== "compare_row_index_duplicate" &&
      code !== "compare_row_unexpected" && code !== "compare_label_missing"),
    expected: binding.expected.size,
    rows: binding.rows.length,
    missing: binding.errors.filter(({ code }) => code === "compare_row_missing").map(({ detail }) => detail?.key),
    duplicates: binding.errors.filter(({ code }) => code === "compare_row_index_duplicate").map(({ detail }) => detail?.key),
    unexpected: binding.errors.filter(({ code }) => code === "compare_row_unexpected").map(({ detail }) => detail?.key),
    missing_labels: binding.errors.filter(({ code }) => code === "compare_label_missing").map(({ detail }) => detail?.label),
    unknown_labels: binding.unknownLabels,
  };
  const bindingSummary = {
    contract: binding.contract,
    test_file_match: !binding.errors.some(({ code }) =>
      ["compare_test_file_missing", "compare_test_file_mismatch"].includes(code)),
    test_sha256_match: !binding.errors.some(({ code }) =>
      ["compare_test_sha_missing", "compare_test_sha_invalid", "compare_test_sha_mismatch"].includes(code)),
    test_bytes_match: !binding.errors.some(({ code }) =>
      ["compare_test_bytes_missing", "compare_test_bytes_invalid", "compare_test_bytes_mismatch"].includes(code)),
    target_mismatches: cases.filter((item) => item.binding.present && !item.binding.target_match).length,
    line_mismatches: cases.filter((item) => item.binding.present && !item.binding.line_match).length,
    prompt_hash_available: cases.filter((item) => item.binding.prompt_sha256_match !== null).length,
    prompt_hash_missing: cases.filter((item) => item.binding.prompt_sha256_present === false).length,
    prompt_hash_mismatches: cases.filter((item) => item.binding.prompt_sha256_match === false).length,
    truncated_rows: cases.filter((item) =>
      Number.isSafeInteger(item.binding.dropped_tokens) && item.binding.dropped_tokens !== 0).length,
  };
  const integrityOk = uniqueIntegrityErrors.length === 0;
  const strictFailure = cases.some((item) => item.failure_reasons.length > 0);
  const report = {
    schema_version: "1.0",
    scorer: "score-personal-sft",
    strict: Boolean(values.strict),
    strict_failure: strictFailure,
    contract: {
      event_envelope_schema: ENVELOPE.$id,
      verdict_schema: VERDICT_SCHEMA.$id,
      envelope_verdict_compiled: true,
      strict_json: true,
      rule_binding: "prediction.rule_ids ⊆ allowed_rule_ids from the test user payload",
      evidence_binding: "prediction.evidence_refs ⊆ projection.evidence_refs, each resolvable in facts.evidence",
      echo_binding: "event_id, rule_version, expires_at must equal the test echo object",
      target_binding: "compare.target must equal the test assistant content byte-for-byte; v2 compare.line must equal the physical source line (blank lines counted), legacy compare.line must equal the non-empty test index. --require-input-binding forces v2 when both top-level binding fields are absent",
      hash_binding: "v2 compare requires top-level test_sha256 (pure lowercase hex of the raw test bytes) and test_bytes, plus row.prompt_sha256 = sha256:<hex> of hashObject(prompt messages before assistant); present-but-wrong values are integrity errors in every mode. --require-input-binding forces these requirements when the compare omits both top-level fields",
      target_layer_marker: "v2 non-allow target observations[0] must be layer:<canonical id>; prediction must repeat the same marker",
      label_class_source: "source_type is authoritative: historical_intent -> historical_intent_edit; observed_history -> historical_direct_observation; rule_derived -> rule_derived. label_type is a legacy fallback only.",
      layer_label_check: "manifest.layer is cross-checked only; manifest.layers may include scope-touched layers and are never localization labels",
      allow_production_shape: "prediction decision=allow requires empty rule_ids, observations, required_actions and evidence_refs",
    },
    inputs: {
      test_file: testPath,
      test_sha256: test.sha256,
      compare_file: comparePath,
      compare_sha256: compare.sha256,
      compare_test_file: compare.doc?.test_file ?? null,
      labels,
      layer_labels_file: layerDoc.path,
      manifest_file: manifest.path,
      split,
      omit_raw: values["omit-raw"],
    },
    provenance: provenanceReport,
    layer_localization: layerLocalization,
    allow_contract: allow,
    integrity: {
      ok: integrityOk,
      test_entries: test.entries.length,
      compare_rows: Array.isArray(compare.doc?.examples) ? compare.doc.examples.length : 0,
      coverage,
      input_binding: bindingSummary,
      errors: uniqueIntegrityErrors,
    },
    layer_labeling: {
      source: provenanceSource,
      labels: LAYER_IDS,
      observed_labels: layerLabels,
      labeled_cases: labeledLayerCases,
      correctness_scored: labeledLayerCases > 0,
      correctness_metric: "full_verdict_agreement_on_cases_carrying_the_layer_label",
      gaps: LAYER_IDS.filter((id) => byLayer[id].label_gap),
      note: "by_layer groups full-verdict agreement by provenance label and is NOT layer localization. Localization is reported separately under layer_localization from the target/prediction observations[0] marker. No layer correctness is inferred from keyword or string hits.",
    },
    summary: {
      overall,
      untruncated,
      by_label: byLabel,
      by_source: bySource,
      by_source_type: bySourceType,
      by_label_type: byLabelType,
      by_scenario_group: byScenarioGroup,
      by_layer: byLayer,
    },
    failure_reasons: {
      integrity: countReasons(uniqueIntegrityErrors),
      cases: countReasons(cases.flatMap((item) => item.failure_detail)),
    },
    cases: values["omit-raw"]
      ? cases.map(({ raw_output, ...rest }) => rest)
      : cases,
  };

  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) {
    writeFileSync(resolve(values.out), text, "utf8");
    console.log(JSON.stringify({
      report: resolve(values.out),
      integrity: { ok: integrityOk, errors: uniqueIntegrityErrors.length },
      overall: overall.all,
      by_label: Object.fromEntries(Object.entries(byLabel).map(([label, summary]) => [label, summary.all])),
      by_source: Object.fromEntries(Object.entries(bySource).map(([source, summary]) => [source, summary.all])),
      by_layer: Object.fromEntries(Object.entries(byLayer).map(([layer, summary]) => [layer, summary.all])),
      layer_localization: layerLocalization,
      allow_contract: allow,
      provenance: {
        manifest: manifest.path,
        matched: provenanceReport.matched_cases,
        layer_labeled: labeledLayerCases,
        false_blame: provenanceReport.false_blame,
        applicability_unknown: provenanceReport.applicability_unknown,
      },
      failure_reasons: report.failure_reasons,
      strict: values.strict,
      strict_failure: strictFailure,
    }, null, 2));
  } else {
    console.log(text);
  }

  if (!integrityOk) process.exitCode = 1;
  else if (values.strict && strictFailure) process.exitCode = 1;
  else process.exitCode = 0;
}

try {
  main();
} catch (error) {
  console.error(error.stack ?? error.message);
  process.exitCode = 2;
}
