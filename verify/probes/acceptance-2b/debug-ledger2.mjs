// Debug: isolate exact ledger rejection
import { EvidenceLedger } from "../../../src/evidence-ledger.mjs";
import { buildRequestSnapshot } from "../../../adapters/shadow-assessment.mjs";
import { hashEventPayload } from "../../../eval/lib/registry.mjs";
import { hashObject } from "../../../eval/lib/canonical.mjs";

const snapshot = buildRequestSnapshot({ host: "omp", session_id: "s1", turn_id: "t1", request_id: "r1" });

const payloadReq = { phase: "provider" };
const contentHashReq = hashEventPayload(payloadReq, null);

const reqEvent = {
  schema_version: "1.0",
  host: "omp",
  entryPoint: "omp.before_provider_request",
  capability_profile_id: "p1",
  capabilities: { observe: "confirmed", rewrite: "unknown", block: "unknown" },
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
  content_hash: contentHashReq,
  redacted_content_ref: null,
  evidence_refs: [],
  payload: payloadReq,
};

const payloadTool = { phase: "proposed", tool_name: "read", tool_call_id: "call.ev1", arguments_hash: null };
const contentHashTool = hashEventPayload(payloadTool, null);

const toolEvent = {
  ...reqEvent,
  event_id: "ev1",
  event_type: "tool_call",
  entryPoint: "omp.tool_call",
  parent_event_id: "r1",
  parent_status: "linked",
  sequence: 2,
  content_hash: contentHashTool,
  payload: payloadTool,
};

const ledger = new EvidenceLedger();
try {
  ledger.addSnapshot(snapshot);
  console.log("1. addSnapshot OK");
  ledger.append(reqEvent);
  console.log("2. append requestEvent OK");
} catch (e) {
  console.log("FAILED at step:", e.message);
}

// Now simulate the evidence append
const evidenceId = "ev.t.test1";
const projection = {
  surface_event_type: "tool_call",
  tool_category: "read",
  source_visibility: { agents_md: "present" },
  marker_basis: { agents: "host_agents_header", magpie: "present", ttsr: "unknown" },
  missing_facts: ["magpie_delivery"],
};
const evidenceRef = {
  evidence_id: evidenceId,
  event_id: "ev1",
  kind: "tool_intent",
  origin: "host",
  timestamp: new Date().toISOString(),
  content_hash: hashObject(projection),
  redacted_content_ref: "rc.t.test1",
};

const view = {
  ...toolEvent,
  evidence_refs: [evidenceId],
};

try {
  ledger.append(view, [{ ref: evidenceRef, projection }]);
  console.log("3. append toolEvent with evidence OK");
} catch (e) {
  console.log("FAILED at step 3:", e.message);
}
