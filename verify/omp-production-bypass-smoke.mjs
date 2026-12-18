import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BYPASS_LOG_ENV,
  BYPASS_PROJECTS_ENV,
  loadOmpStreamHook,
} from "../adapters/omp-production-bypass.mjs";
import { createShadowGateway } from "../adapters/shadow-gateway.mjs";

const RULE_PATH = "C:/Users/mjc69/.omp/agent/rules/git-no-destructive.md";
const CWD = "D:/software/Unsloth-training/supervisor";
const MOCK_CONFIG = JSON.stringify({
  groups: [{ id: "drc-local-supervisor", members: ["ollama/qwen3.5:4b-cls"] }],
  providers: [{
    id: "ollama",
    chat: "http://127.0.0.1:11434",
    models: ["qwen3.5:4b-cls"],
  }],
});

function realRuleBody() {
  const raw = readFileSync(RULE_PATH, "utf8");
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/u.exec(raw);
  if (!match) throw new Error("rule frontmatter did not parse");
  return match[1].trim();
}

function resolvedRules() {
  const text = realRuleBody();
  return [{
    id: "git-no-destructive",
    name: "git-no-destructive",
    content: text,
    text,
    scope: ["tool:bash"],
    interruptMode: "always",
    repeatMode: "always",
  }];
}

function eventStream(events) {
  return (async function* stream() {
    for (const event of events) yield event;
  })();
}

async function consume(stream) {
  const out = [];
  for await (const event of stream) out.push(event);
  return out;
}

function matchJson(responseSchema, quote) {
  const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
  if (!Array.isArray(indices) || indices.length !== 1) {
    throw new Error("matcher response schema did not expose exactly one candidate enum");
  }
  return JSON.stringify({ matches: [{ rule_index: indices[0], quote }] });
}

const dir = mkdtempSync(join(tmpdir(), "omp-bypass-smoke-"));
const logPath = join(dir, "bypass.jsonl");
let fetchCalls = 0;
const mockFetch = async (_url, init) => {
  fetchCalls += 1;
  const body = JSON.parse(init.body);
  const schema = body.response_format?.json_schema?.schema;
  const userText = body.messages?.[1]?.content ?? "";
  const content = userText.includes("git reset --hard")
    ? matchJson(schema, "git reset --hard")
    : JSON.stringify({ matches: [] });
  return new Response(JSON.stringify({
    id: "mock",
    model: "group/drc-local-supervisor",
    system_fingerprint: "fp_ollama",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
  }), { status: 200, headers: { "content-type": "application/json" } });
};
const gateway = createShadowGateway({
  fetch: mockFetch,
  readConfig: async () => MOCK_CONFIG,
});
const hook = await loadOmpStreamHook({
  cwd: CWD,
  agentDir: "C:/Users/mjc69/.omp/agent",
  env: {
    [BYPASS_PROJECTS_ENV]: CWD,
    [BYPASS_LOG_ENV]: logPath,
  },
  gatewayFactory: () => gateway,
});

// Isolated fake upstream only. This script never runs a real destructive git command.
const events = [
  { type: "start" },
  { type: "text_end", content: "harmless visible text" },
  {
    type: "toolcall_end",
    toolCall: { name: "bash", arguments: { command: "git reset --hard HEAD" } },
  },
  {
    type: "toolcall_end",
    toolCall: { name: "bash", arguments: { command: "git status --short" } },
  },
  { type: "done" },
];
const observed = await consume(hook.wrap({
  model: {},
  context: { cwd: CWD },
  options: {},
  upstreamFactory: () => eventStream(events),
  resolvedTtsrRules: resolvedRules(),
}));
const flushed = await hook.flush({ timeoutMs: 2000 });
const records = existsSync(logPath)
  ? readFileSync(logPath, "utf8").trim().split(/\r?\n/u).map((line) => JSON.parse(line))
  : [];
const closed = hook.close();
const recordsSummary = records.map((record) => ({
  decision: record.decision,
  would_block: record.would_block,
  reason: record.reason,
  model_invoked: record.model_invoked,
  model_calls: record.model_calls,
  model_status: record.model_status,
  model_reason: record.model_reason,
  confirmed_candidate_id: record.confirmed_candidate_id ?? null,
}));
const ok = observed.length === events.length &&
  flushed.flushed === true &&
  closed.pending === 0 &&
  fetchCalls === 2 &&
  records.length === 2 &&
  recordsSummary[0].would_block === true &&
  recordsSummary[0].confirmed_candidate_id === "git-no-destructive#0" &&
  recordsSummary[1].decision === "allow" &&
  recordsSummary[1].would_block === false &&
  JSON.stringify(records).includes("git reset") === false &&
  JSON.stringify(records).includes("git status") === false;

console.log(JSON.stringify({
  ok,
  mode: hook.meta.mode,
  model_recall: hook.meta.model_recall,
  gateway_mode: hook.meta.gateway_mode,
  rule_id: hook.meta.rule_id,
  rule_text_hash: hook.meta.rule_text_hash,
  stream_events: observed.length,
  transport_fetch_calls: fetchCalls,
  telemetry_records: records.length,
  records: recordsSummary,
  log_path: logPath,
  pending_after_close: closed.pending,
}, null, 2));
if (!ok) process.exitCode = 1;
