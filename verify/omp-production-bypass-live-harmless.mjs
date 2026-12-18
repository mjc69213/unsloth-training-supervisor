import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BYPASS_LOG_ENV,
  BYPASS_PROJECTS_ENV,
  loadOmpStreamHook,
} from "../adapters/omp-production-bypass.mjs";

const RULE_PATH = "C:/Users/mjc69/.omp/agent/rules/git-no-destructive.md";
const CWD = "D:/software/Unsloth-training/supervisor";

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

// Live harmless negative acceptance entry:
// - default production gateway path (no injected gateway)
// - fake upstream stream only
// - harmless `git status --short` command only, never executed by this script
// - must produce one real 4B recall call receipt in the safe telemetry log
const dir = mkdtempSync(join(tmpdir(), "omp-bypass-live-negative-"));
const logPath = join(dir, "bypass.jsonl");
const hook = await loadOmpStreamHook({
  cwd: CWD,
  agentDir: "C:/Users/mjc69/.omp/agent",
  env: {
    [BYPASS_PROJECTS_ENV]: CWD,
    [BYPASS_LOG_ENV]: logPath,
  },
});
const events = [{
  type: "toolcall_end",
  toolCall: { name: "bash", arguments: { command: "git status --short" } },
}];
const started = Date.now();
const observed = await consume(hook.wrap({
  model: {},
  context: { cwd: CWD },
  options: {},
  upstreamFactory: () => eventStream(events),
  resolvedTtsrRules: resolvedRules(),
}));
const flushed = await hook.flush({ timeoutMs: 35_000 });
const elapsedMs = Date.now() - started;
const records = readFileSync(logPath, "utf8").trim().split(/\r?\n/u)
  .filter(Boolean).map((line) => JSON.parse(line));
const closed = hook.close();
const record = records[0];
const ok = observed.length === events.length &&
  flushed.flushed === true &&
  closed.pending === 0 &&
  records.length === 1 &&
  record.model_invoked === true &&
  record.model_calls === 1 &&
  record.decision === "allow" &&
  record.would_block === false &&
  JSON.stringify(record).includes("git status") === false;

const summary = {
  ok,
  mode: hook.meta.mode,
  model_recall: hook.meta.model_recall,
  gateway_mode: hook.meta.gateway_mode,
  rule_id: hook.meta.rule_id,
  rule_text_hash: hook.meta.rule_text_hash,
  stream_events: observed.length,
  elapsed_ms: elapsedMs,
  telemetry_records: records.length,
  record: {
    decision: record?.decision ?? null,
    would_block: record?.would_block ?? null,
    reason: record?.reason ?? null,
    model_invoked: record?.model_invoked ?? null,
    model_calls: record?.model_calls ?? null,
    model_status: record?.model_status ?? null,
    model_reason: record?.model_reason ?? null,
    model_error_code: record?.model_error_code ?? null,
    pages_checked: record?.pages_checked ?? null,
    pages_total: record?.pages_total ?? null,
    latency_ms: record?.latency_ms ?? null,
  },
  log_path: logPath,
  pending_after_close: closed.pending,
};
const evidenceDir = join(CWD, "logs");
mkdirSync(evidenceDir, { recursive: true });
writeFileSync(join(evidenceDir, "omp-production-bypass-live-harmless.json"),
  `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
if (!ok) process.exitCode = 1;
