// Debug script: find why event envelope fails Ajv validation
import { EvidenceLedger } from "../../../src/evidence-ledger.mjs";
import { buildRequestSnapshot } from "../../../adapters/shadow-assessment.mjs";
import { hashEventPayload } from "../../../eval/lib/registry.mjs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const { BUNDLED_ENVELOPE_SCHEMA } = await import("../../../eval/lib/registry.mjs");

const snapshot = buildRequestSnapshot({ host: "omp", session_id: "s1", turn_id: "t1", request_id: "r1" });
const NULL_HASH = hashEventPayload(null, null);

const reqEvent = {
  schema_version: "1.0",
  host: "omp",
  entryPoint: "omp.before_provider_request",
  capability_profile_id: "p1",
  capabilities: [{ observe: "confirmed", rewrite: "unknown", block: "unknown" }],
  session_id: "s1",
  interaction_id: "s1",
  turn_id: "t1",
  request_id: "r1",
  event_id: "r1",
  event_type: "request",
  parent_event_id: null,
  parent_status: "root",
  sequence: 1,
  timestamp: new Date().toISOString(),
  rule_source_ids: snapshot.sources.map((s) => s.rule_source_id),
  rule_version: snapshot.rule_version,
  rule_snapshot_hash: snapshot.rule_snapshot_hash,
  content_hash: NULL_HASH,
  redacted_content_ref: null,
  evidence_refs: [],
  payload: null,
};

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addSchema(BUNDLED_ENVELOPE_SCHEMA);
const validate = ajv.getSchema("urn:unsloth-training:supervisor:event-envelope:1.0#/$defs/Event");
const ok = validate(reqEvent);
if (!ok) {
  console.log("Ajv errors:", JSON.stringify(validate.errors, null, 2));
} else {
  console.log("Ajv says valid!");
}
