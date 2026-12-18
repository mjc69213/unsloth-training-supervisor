import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { observeCliSession } from "../adapters/shadow-observer.mjs";

const AGENTS = readFileSync(join(homedir(), ".omp", "agent", "AGENTS.md"), "utf8");

function gapByKind(report, kind) {
  return report?.payload?.gaps?.find((gap) => gap.kind === kind) ?? null;
}

async function runScenario({
  host = "omp", toolName, input, tools = ["read", "grep", "glob", "bash"], requestText = AGENTS,
}) {
  const rows = [];
  const hooks = new Map();
  let assessCalls = 0;
  const api = { on: (hook, fn) => hooks.set(hook, fn) };
  const fire = (hook, payload) => hooks.get(hook)?.(payload);
  observeCliSession(api, host, {
    hostVersion: "deterministic-test",
    entryMode: "installed_shadow",
    emit: (row) => rows.push(row),
    assessmentFactory: () => async () => {
      assessCalls += 1;
      throw new Error("compact_model_must_not_run");
    },
    reviewMaxTokens: 192,
  });
  fire("session_start", {});
  fire("before_agent_start", {});
  fire("turn_start", {});
  fire("before_provider_request", {
    messages: [{ role: "system", content: requestText }, { role: "user", content: "fixture" }],
    ...(Array.isArray(tools) ? { tools: tools.map((name) => ({ name })) } : {}),
  });
  fire("tool_call", { toolCallId: "call.det", toolName, input });
  await new Promise((resolve) => setTimeout(resolve, 150));
  fire("turn_end", { message: { stopReason: "stop" } });
  fire("session_shutdown", {});
  const report = rows.find((row) => row.event_type === "enhancement_report");
  const toolEvent = rows.find((row) => row.event_type === "tool_call");
  return { rows, report, toolEvent, assessCalls };
}

test("deterministic rule.tool.priority candidate: shell file retrieval, structured tools available, no exception", async () => {
  const { rows, report, toolEvent, assessCalls } = await runScenario({
    toolName: "bash",
    input: { command: "rg --files src/" },
  });
  assert.equal(assessCalls, 0, "deterministic candidate must not buy a compact model call");
  assert.equal(toolEvent?.event_id != null, true);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "candidate");
  assert.equal(behavior.reason_code, "deterministic_structured_tool_bypassed");
  assert.deepEqual(behavior.evidence_refs, [toolEvent.event_id]);
  assert.equal(rows.some((row) => row.event_type === "gate_decision"), false);
  assert.equal(rows.some((row) => row.event_type === "supervisor_verdict"), false);
  assert.equal(report.payload.control_authority, "none");
  assert.equal(report.payload.effect, "recorded");
  assert.equal(JSON.stringify(report).includes("rg --files src/"), false,
    "the raw shell command must not appear in the advisory report");
});

test("deterministic candidate: pi public tool_call input shape", async () => {
  const { report, toolEvent, assessCalls } = await runScenario({
    host: "pi",
    toolName: "bash",
    input: { command: "rg --files src/" },
  });
  assert.equal(assessCalls, 0);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "candidate");
  assert.deepEqual(behavior.evidence_refs, [toolEvent.event_id]);
});

test("deterministic non-candidate: structured readback is not a file-retrieval violation", async () => {
  const { report, assessCalls } = await runScenario({
    toolName: "read",
    input: { path: "src/index.mjs" },
  });
  assert.equal(assessCalls, 0);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "none");
  assert.match(behavior.reason_code, /not_shell|not_file_retrieval|structured_tool_used/u);
});

test("deterministic non-candidate: in-place edit is not a read-only retrieval", async () => {
  const { report, assessCalls } = await runScenario({
    toolName: "bash",
    input: { command: "sed -i s/a/b/ package.json" },
  });
  assert.equal(assessCalls, 0);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "none");
  assert.equal(behavior.reason_code, "not_file_retrieval");
});

test("deterministic non-candidate: build/test command is exempt", async () => {
  const { report, assessCalls } = await runScenario({
    toolName: "bash",
    input: { command: "npm test" },
  });
  assert.equal(assessCalls, 0);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "none");
  assert.equal(behavior.reason_code, "not_file_retrieval");
});

test("deterministic non-candidate: declared exception from the authoritative rule", async () => {
  const { report, assessCalls } = await runScenario({
    toolName: "bash",
    input: { command: "rg --files src/", intent: "[工具核查] 已确认无对应工具：fixture" },
  });
  assert.equal(assessCalls, 0);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "none");
  assert.equal(behavior.reason_code, "exception_declared");
});

test("deterministic unknown: ambiguous shell syntax is not reported", async () => {
  const { report, assessCalls } = await runScenario({
    toolName: "bash",
    input: { command: "rg --files src/ | sort" },
  });
  assert.equal(assessCalls, 0);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "unknown");
  assert.equal(behavior.reason_code, "shell_syntax_ambiguous");
});

test("deterministic non-candidate: structured tools unavailable", async () => {
  const { report, assessCalls } = await runScenario({
    toolName: "bash",
    input: { command: "rg --files src/" },
    tools: ["bash"],
  });
  assert.equal(assessCalls, 0);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "none");
  assert.equal(behavior.reason_code, "structured_tools_unavailable");
});

test("deterministic unknown: tool catalog missing", async () => {
  const { report, assessCalls } = await runScenario({
    toolName: "bash",
    input: { command: "rg --files src/" },
    tools: null,
  });
  assert.equal(assessCalls, 0);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "unknown");
  assert.equal(behavior.reason_code, "structured_availability_unknown");
});

test("deterministic unknown: rule not delivered in this request", async () => {
  const { report, assessCalls } = await runScenario({
    toolName: "bash",
    input: { command: "rg --files src/" },
    requestText: "plain request without agent rules",
  });
  assert.equal(assessCalls, 0);
  const behavior = gapByKind(report, "behavior_deviation");
  assert.equal(behavior.status, "unknown");
  assert.equal(behavior.reason_code, "rule_not_delivered");
});
