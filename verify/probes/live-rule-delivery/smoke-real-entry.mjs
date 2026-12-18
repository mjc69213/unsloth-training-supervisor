// Real-entry smoke: feed the host's actual AGENTS.md text into the real
// observeCliSession entry and report per-segment delivery observations.
// usage: node verify/probes/live-rule-delivery/smoke-real-entry.mjs [omp|pi]

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { observeCliSession } from "../../../adapters/shadow-observer.mjs";

const host = process.argv[2] ?? "omp";
const hooks = new Map();
const rows = [];
observeCliSession({ on: (hook, callback) => hooks.set(hook, callback) }, host, {
  hostVersion: "smoke",
  entryMode: "installed_shadow",
  emit: (row) => rows.push(row),
});
const fire = (hook, payload = {}) => hooks.get(hook)?.(payload);
fire("session_start");
fire("before_agent_start");
fire("turn_start");
fire("before_provider_request", {
  messages: [{
    role: "system",
    content: readFileSync(join(homedir(), host === "omp" ? ".omp" : ".pi", "agent", "AGENTS.md"), "utf8"),
  }],
});
const receipts = rows.filter((row) => row.event_type === "delivery_receipt");
process.stdout.write(`${JSON.stringify({
  host,
  delivery_rows: receipts.length,
  receipts: receipts[0]?.payload.receipts.length ?? 0,
  states: receipts[0]?.payload.receipts.reduce((acc, row) => {
    acc[row.delivery_state] = (acc[row.delivery_state] ?? 0) + 1;
    return acc;
  }, {}) ?? null,
  sample: receipts[0]?.payload.receipts[0] ?? null,
  magpie_receipts: (receipts[0]?.payload.receipts ?? [])
    .filter((row) => row.candidate.source_type !== "agents_md")
    .map((row) => ({
      rule_id: row.candidate.rule_id,
      source_type: row.candidate.source_type,
      delivery_state: row.delivery_state,
      reason_code: row.reason_code,
      version_or_hash_or_unknown: row.candidate.version_or_hash_or_unknown,
      boundary: row.boundary,
    })),
  final_boundary_present: receipts[0]?.payload.final_boundary_present ?? null,
}, null, 2)}\n`);
fire("session_shutdown");
