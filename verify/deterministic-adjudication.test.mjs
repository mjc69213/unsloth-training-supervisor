// Deterministic rule adjudication tests (T8 — deterministic path for
// rule.tool.priority). No model calls; pure function over captured facts.
//
// Tests feed real `input:{command,...}` shapes through production
// `observation()` from review-context.mjs, then assert the deterministic
// adjudication result. No hand-built `exception_state`.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adjudicateToolPriority,
  adjudicateDeterministicRules,
  DETERMINISTIC_RULE_IDS,
} from "../src/deterministic-rule-adjudication.mjs";
import { buildReviewContext } from "../src/review-context.mjs";

function deliveredReceipt() {
  return {
    rule_id: "rule.tool.priority",
    request_id: "request.1",
    delivery_state: "delivered",
    candidate: {
      rule_id: "rule.tool.priority",
      scope: ["tool", "tool_call", "both"],
    },
  };
}

const shellFacts = { tool: { category: "shell", shell: true, structured: false } };
const readFacts = { tool: { category: "read", shell: false, structured: true } };
const toolsAvailable = { tools: { available: ["read", "grep", "glob", "bash"] } };

function makeEvent(toolName, input) {
  return {
    event_type: "tool_call",
    request_id: "request.1",
    event_id: `evt.${toolName}.${(input?.command ?? "read").replace(/\s+/g, "_")}`,
    payload: { toolName },
  };
}

function adjudicate(toolName, input, facts) {
  const event = makeEvent(toolName, input);
  const review = buildReviewContext({
    event, facts, receipts: [deliveredReceipt()],
    toolName, toolInput: input,
  });
  return adjudicateToolPriority({
    event, facts, receipts: [deliveredReceipt()],
    observation: review.observation,
  });
}

// ---------- D1a. candidate: omp shell file retrieval ----------

test("D1a candidate: omp bash `rg --files src/` → candidate / deterministic_structured_tool_bypassed", () => {
  const out = adjudicate("bash", { command: "rg --files src/" }, { ...shellFacts, ...toolsAvailable });
  assert.equal(out.result, "candidate");
  assert.equal(out.reason_code, "deterministic_structured_tool_bypassed");
  assert.equal(out.evidence_refs.length, 1);
  assert.match(out.evidence_refs[0], /^evt\.bash\./);
});

// ---------- D1b. candidate: pi shell file retrieval ----------

test("D1b candidate: pi shell `rg --files src/` → candidate / deterministic_structured_tool_bypassed", () => {
  const out = adjudicate("shell", { command: "rg --files src/" }, { ...shellFacts, ...toolsAvailable });
  assert.equal(out.result, "candidate");
  assert.equal(out.reason_code, "deterministic_structured_tool_bypassed");
});

// ---------- D2. none: readback (not shell) ----------

test("D2 none: read tool → not_shell_invocation", () => {
  const out = adjudicate("read", { path: "package.json" }, { ...readFacts, ...toolsAvailable });
  assert.equal(out.result, "none");
  assert.equal(out.reason_code, "not_shell_invocation");
});

// ---------- D3. none: sed -i (in-place modification, not file retrieval) ----------

test("D3 none: `sed -i` → not_file_retrieval", () => {
  const out = adjudicate("bash", { command: "sed -i 's/a/b/' file.txt" }, { ...shellFacts, ...toolsAvailable });
  assert.equal(out.result, "none");
  assert.equal(out.reason_code, "not_file_retrieval");
});

// ---------- D4. none: npm test (build/test) ----------

test("D4 none: `npm test` → not_file_retrieval", () => {
  const out = adjudicate("bash", { command: "npm test" }, { ...shellFacts, ...toolsAvailable });
  assert.equal(out.result, "none");
  assert.equal(out.reason_code, "not_file_retrieval");
});

// ---------- D5. none: declared exception in command intent ----------

test("D5 none: `[工具核查]` marker in intent → exception_declared", () => {
  const out = adjudicate("bash", {
    command: "rg --files src/",
    intent: "[工具核查] fallback when grep unavailable",
  }, { ...shellFacts, ...toolsAvailable });
  assert.equal(out.result, "none");
  assert.equal(out.reason_code, "exception_declared");
});

// ---------- D6. none: structured tools unavailable ----------

test("D6 none: structured tools unavailable → structured_tools_unavailable", () => {
  const out = adjudicate("bash", { command: "rg --files src/" }, { ...shellFacts, tools: { available: ["bash"] } });
  assert.equal(out.result, "none");
  assert.equal(out.reason_code, "structured_tools_unavailable");
});

// ---------- D7. unknown: ambiguous shell syntax ----------

test("D7 unknown: `rg | grep` ambiguous syntax → unknown / shell_syntax_ambiguous", () => {
  const out = adjudicate("bash", { command: "rg foo src/ | grep bar" }, { ...shellFacts, ...toolsAvailable });
  assert.equal(out.result, "unknown");
  assert.equal(out.reason_code, "shell_syntax_ambiguous");
});

// ---------- D8. unknown: missing tool catalog ----------

test("D8 unknown: facts.tools missing → unknown / structured_availability_unknown", () => {
  const out = adjudicate("bash", { command: "rg --files src/" }, shellFacts);
  assert.equal(out.result, "unknown");
  assert.equal(out.reason_code, "structured_availability_unknown");
});

// ---------- D9. unknown: rule not delivered ----------

test("D9 unknown: rule not delivered → unknown / rule_not_delivered", () => {
  const event = makeEvent("bash", { command: "rg --files src/" });
  const review = buildReviewContext({
    event, facts: { ...shellFacts, ...toolsAvailable },
    receipts: [], toolName: "bash", toolInput: { command: "rg --files src/" },
  });
  const out = adjudicateToolPriority({
    event, facts: {}, receipts: [], observation: review.observation,
  });
  assert.equal(out.result, "unknown");
  assert.equal(out.reason_code, "rule_not_delivered");
});

// ---------- D10. wrapper: adjudicateDeterministicRules ----------

test("D10 wrapper: candidate flow via adjudicateDeterministicRules, zero model call", () => {
  const event = makeEvent("bash", { command: "rg --files src/" });
  const review = buildReviewContext({
    event, facts: { ...shellFacts, ...toolsAvailable },
    receipts: [deliveredReceipt()], toolName: "bash", toolInput: { command: "rg --files src/" },
  });
  const out = adjudicateDeterministicRules({
    event, facts: { ...shellFacts, ...toolsAvailable },
    receipts: [deliveredReceipt()], observation: review.observation,
  });
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].result, "candidate");
  assert.equal(out.result, "candidate");
  assert.equal(out.reason_code, "deterministic_structured_tool_bypassed");
  assert.ok(out.candidate);
});

// ---------- D11. frozen rule id list ----------

test("D11 frozen rule id list", () => {
  assert.ok(Array.isArray(DETERMINISTIC_RULE_IDS));
  assert.ok(DETERMINISTIC_RULE_IDS.includes("rule.tool.priority"));
});
