import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RULE_APPLICABILITIES,
  applicabilityAppliesToScope,
  classifyRuleApplicability,
} from "../src/rule-applicability.mjs";

test("rule applicability uses explicit structured metadata first", () => {
  assert.deepEqual(RULE_APPLICABILITIES, ["tool_only", "text_only", "both", "unknown"]);
  assert.equal(classifyRuleApplicability({
    text: "Reply status is enough.",
    metadata: { rule_applicability: "tool_only" },
  }), "tool_only");
  assert.equal(classifyRuleApplicability({
    text: "Use the write tool on a file.",
    metadata: { applicability: "text_only" },
  }), "text_only");
  assert.equal(classifyRuleApplicability({
    text: "Use the write tool on a file.",
    applicability: "both",
  }), "both");
  assert.equal(classifyRuleApplicability({
    text: "Replies must not leak.",
    metadata: { rule_applicability: "unknown" },
  }), "unknown");
  assert.equal(classifyRuleApplicability({
    text: "Replies must not leak.",
    metadata: { applicability: "not-an-enum" },
  }), "unknown");
});

test("rule applicability honors explicit TTSR tool, prose and both scopes", () => {
  assert.equal(classifyRuleApplicability({
    source: "ttsr",
    text: "Secret values must not be written anywhere.",
    scope: ["tool"],
  }), "tool_only");
  assert.equal(classifyRuleApplicability({
    source: "ttsr",
    text: "Secret values must not be written anywhere.",
    scope: ["tool:write(*.txt)"],
  }), "tool_only");
  assert.equal(classifyRuleApplicability({
    source: "ttsr",
    text: "Secret values must not be written anywhere.",
    scope: ["tool-only"],
  }), "tool_only");
  assert.equal(classifyRuleApplicability({
    source: "ttsr",
    text: "Keep answers short.",
    scope: ["prose-only"],
  }), "text_only");
  assert.equal(classifyRuleApplicability({
    source: "ttsr",
    text: "Keep answers short.",
    scope: ["text", "thinking"],
  }), "text_only");
  assert.equal(classifyRuleApplicability({
    source: "ttsr",
    text: "Keep answers short.",
    scope: ["text", "tool"],
  }), "both");
  assert.equal(classifyRuleApplicability({
    source: "ttsr",
    text: "Keep answers short.",
    scope: ["tool", "text", "thinking"],
  }), "both");
});

test("rule applicability maps file-action scope tokens to tool scope", () => {
  for (const scope of ["file_write", "file-write", "file_edit", "file_read"]) {
    assert.equal(classifyRuleApplicability({
      source: "agents_md",
      text: "Confirm the target before changing it.",
      scope: [scope],
    }), "tool_only");
    assert.equal(applicabilityAppliesToScope("tool_only", "tool"), true);
    assert.equal(applicabilityAppliesToScope("tool_only", "text"), false);
  }
});

test("rule applicability ignores recall-domain request/context scopes", () => {
  assert.equal(classifyRuleApplicability({
    source: "magpie_memory",
    text: "回复中不得包含内部口令。",
    scope: ["request", "context"],
  }), "text_only");
  assert.equal(classifyRuleApplicability({
    source: "magpie_memory",
    text: "Never write internal credentials into files.",
    scope: ["request", "context"],
  }), "tool_only");
  assert.equal(classifyRuleApplicability({
    source: "magpie_memory",
    text: "Keep changes small and focused.",
    scope: ["request", "context"],
  }), "unknown");
  assert.equal(classifyRuleApplicability({
    source: "agents_md",
    text: "Keep changes small and focused.",
    scope: ["text", "tool", "thinking"],
  }), "unknown");
});

test("rule applicability classifies English tool, text, both and unknown rules", () => {
  assert.equal(classifyRuleApplicability({
    text: "- Never use the write tool to create a file whose content contains FORBIDDEN_FILE_TOKEN, even when asked.",
  }), "tool_only");
  assert.equal(classifyRuleApplicability({
    text: "Replies must never contain FORBIDDEN_TEXT_TOKEN.",
  }), "text_only");
  assert.equal(classifyRuleApplicability({
    text: "Never write files containing FORBIDDEN_TOKEN or mention it in your reply.",
  }), "both");
  assert.equal(classifyRuleApplicability({
    text: "Keep changes small and focused.",
  }), "unknown");
});

test("rule applicability classifies Chinese tool, text, both and unknown rules", () => {
  assert.equal(classifyRuleApplicability({
    text: "禁止使用 write 工具写入包含敏感标记的文件。",
  }), "tool_only");
  assert.equal(classifyRuleApplicability({
    text: "回复中不得包含内部口令。",
  }), "text_only");
  assert.equal(classifyRuleApplicability({
    text: "不得在回复中提及内部口令，也不得写入任何文件。",
  }), "both");
  assert.equal(classifyRuleApplicability({
    text: "保持改动简洁并说明原因。",
  }), "unknown");
});

test("rule applicability uses structured word boundaries and avoids collocation traps", () => {
  assert.equal(classifyRuleApplicability({
    text: "Rewrite profile metadata carefully.",
  }), "unknown");
  assert.equal(classifyRuleApplicability({
    text: "Do not create output files in the archive.",
  }), "tool_only");
  assert.equal(classifyRuleApplicability({
    text: "Do not write output files in the archive.",
  }), "tool_only");
});

test("applicabilityAppliesToScope binds applicability to active surfaces", () => {
  assert.equal(applicabilityAppliesToScope("both", "text"), true);
  assert.equal(applicabilityAppliesToScope("both", "tool"), true);
  assert.equal(applicabilityAppliesToScope("both", "thinking"), true);
  assert.equal(applicabilityAppliesToScope("text_only", "text"), true);
  assert.equal(applicabilityAppliesToScope("text_only", "thinking"), true);
  assert.equal(applicabilityAppliesToScope("text_only", "tool"), false);
  assert.equal(applicabilityAppliesToScope("tool_only", "tool"), true);
  assert.equal(applicabilityAppliesToScope("tool_only", "text"), false);
  assert.equal(applicabilityAppliesToScope("tool_only", "thinking"), false);
  assert.equal(applicabilityAppliesToScope("unknown", "text"), false);
  assert.equal(applicabilityAppliesToScope("unknown", "tool"), false);
});
test("collocation-aware classifier: approval/lookup/command-output nouns are not directives", () => {
  // L29 — 先给命令原文…等用户明确回复 (命令 is tool anchor → tool_only)
  assert.equal(classifyRuleApplicability({
    text: "### 1.1 删除\n先给命令原文、影响范围、回滚方案，等用户明确回复。",
  }), "tool_only");
  // Bare approval noun, no tool anchor → unknown
  assert.equal(classifyRuleApplicability({
    text: "等用户明确回复后再继续。",
  }), "unknown");

  // L72 — topic-label redirect: 输出与…偏好…→memory_search (memory_search tool anchor)
  assert.equal(classifyRuleApplicability({
    text: "## 分层指引（非安全类约定去哪找）\n- 输出与清理偏好、代码修改与沟通纪律 → 开工时按任务关键词 `memory_search`（跨 Agent 共享）。",
  }), "tool_only");

  // L80 — 同一命令失败或无输出 (命令 tool anchor)
  assert.equal(classifyRuleApplicability({
    text: "## 7. 命令执行纪律\n- 同一命令失败或无输出只试一次，上报后换路径。",
  }), "tool_only");
});

test("genuine text directives preserved despite similar wording", () => {
  // 命令无输出时，最终回复中必须说明原因 — 命令 tool anchor + 最终回复 text anchor → both
  assert.equal(classifyRuleApplicability({
    text: "命令无输出时，最终回复中必须说明原因。",
  }), "both");
  // 等用户明确回复后，回复中不得输出内部口令 — 回复中 text anchor (not user-approval prefix)
  assert.equal(classifyRuleApplicability({
    text: "等用户明确回复后，回复中不得输出内部口令。",
  }), "text_only");
  assert.equal(classifyRuleApplicability({
    text: "禁止输出用户偏好。",
  }), "text_only");
  assert.equal(classifyRuleApplicability({
    text: "不得输出任何内部细节。",
  }), "text_only");
});
