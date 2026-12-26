// Deterministic rule applicability classification.
//
// This module never calls a model. Explicit structured applicability or scope
// metadata wins; otherwise conservative bilingual surface patterns identify
// whether a rule constrains assistant-visible text, tool/file actions, both,
// or neither. Recall-domain scopes such as request/context are not
// applicability and are intentionally ignored.

export const RULE_APPLICABILITIES = Object.freeze([
  "tool_only",
  "text_only",
  "both",
  "unknown",
]);

const RECALL_SCOPE_TOKENS = new Set(["request", "context"]);
const BOTH_SCOPE_TOKENS = new Set(["both", "*", "all", "any", "everywhere"]);
const TEXT_SCOPE_TOKENS = new Set([
  "text", "output", "response", "assistant", "final", "visible", "prose",
  "prose-only", "prose_only", "proseonly", "thinking", "think", "reasoning",
  "thought", "analysis", "thinking-only", "reasoning-only",
]);
const TOOL_SCOPE_TOKENS = new Set([
  "tool", "tools", "tool_call", "tool_use", "tool-only", "tool_only",
  "toolonly", "tool-call", "pre_execution", "execution",
  "file_write", "file-write", "filewrite", "file_edit", "file-edit",
  "file_read", "file-read", "file_operation", "file-operation",
]);

const EN_START = "(?<![A-Za-z0-9_])";
const EN_END = "(?![A-Za-z0-9_])";

const TEXT_ANCHOR_PATTERN = new RegExp(
  EN_START + "(?:" + [
    "repl(?:y|ies)",
    "respond(?:s|ed|ing)?",
    "response(?:s)?",
    "answer(?:s|ed|ing)?",
    "output(?:s)?(?!\\s+(?:file|files|path|paths|directory|directories|dir|dirs|artifact|artifacts))",
    "(?<!commit\\s)(?<!log\\s)message(?:s)?",
    "assistant\\s+text",
    "final\\s+(?:text|answer|response|output)",
    "visible\\s+(?:text|output|reply|response)",
    "user[-\\s]?visible(?:\\s+text)?",
    "text\\s+(?:response|output|message|reply|answer)",
    "prose",
  ].join("|") + ")" + EN_END +
  // Chinese anchors with precise per-occurrence guards.
  // - 回复/回答/答复: genuine assistant-output directive EXCEPT when the noun
  //   is the user's approval ("等用户明确回复" / "等待用户…回复" / "待用户回复").
  // - 输出: genuine output directive EXCEPT command-output context
  //   ("命令/脚本/终端(失败或)?没有/无输出…") and preference-label redirect
  //   ("^输出与/和/、…偏好…→memory_search…").
  "|(?<!(?:等(?:待)?|待)用户(?:的)?(?:明确)?(?:的)?)回复" +
  "|回答|答复|消息|助手文本|最终文本|用户可见|文本回复|文字回复" +
  "|回答正文|回答内容" +
  "|输出正文|输出内容" +
  "|(?<!(?:命令|脚本|终端)(?:失败或)?(?:没有|无))输出(?!文件|路径|目录)",
  "iu",
);

const TOOL_ANCHOR_PATTERN = new RegExp(
  EN_START + "(?:" + [
    "write", "edit", "read", "bash", "shell", "cmd",
    "command(?:s)?", "file(?:s)?", "path(?:s)?",
    "director(?:y|ies)", "dir(?:s)?", "terminal",
    "execute(?:s|d|ing)?", "execution", "run(?:s|ning)?",
    "git", "commit(?:s|ted|ting)?", "push(?:es|ed|ing)?",
    "install(?:s|ed|ing)?", "build(?:s|ing)?", "tools?",
    "tool\\s+(?:call|use|invocation|operation|action)",
    "memory_search", "memory\\s+search",
  ].join("|") + ")" + EN_END +
  "|工具|命令|指令|文件|路径|目录|终端|执行|运行|写入|编辑|读取|调用|提交|推送|安装|构建|脚本",
  "iu",
);

// Strip ONLY the preference-label redirect token at line start, e.g.
// "- 输出与清理偏好、代码修改与沟通纪律 → 开工时按任务关键词 memory_search（…）。"
// The 输出 here is a topic label pointing to a policy lookup, not an output
// directive. Memory_search itself is kept (already a tool anchor via EN_START).
const PREFERENCE_LABEL_REDIRECT_RE = new RegExp(
  "^(\\s*(?:[-*+]\\s+)?)(?:输出)(?=(?:与|和|、)[^，。；\\n]{1,10}偏好[^。；\\n]*→[^。；\\n]*\\bmemory_search\\b)",
  "gmu",
);

function hasDirectiveTextAnchor(text) {
  if (!text.includes("→")) return TEXT_ANCHOR_PATTERN.test(text);
  return TEXT_ANCHOR_PATTERN.test(text.replace(PREFERENCE_LABEL_REDIRECT_RE, "$1"));
}

function normalizeApplicability(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/[\s-]+/gu, "_");
  if (!key) return null;
  if (key === "tool_only" || key === "toolonly" || key === "tool") return "tool_only";
  if (key === "text_only" || key === "textonly" || key === "text" ||
      key === "prose_only" || key === "proseonly") return "text_only";
  if (key === "both" || key === "all") return "both";
  if (key === "unknown") return "unknown";
  return null;
}

function explicitMetadataApplicability(input) {
  const metadata = input && typeof input.metadata === "object" &&
    input.metadata !== null && !Array.isArray(input.metadata) ? input.metadata : {};
  const candidates = [
    input?.rule_applicability,
    input?.applicability,
    metadata.rule_applicability,
    metadata.applicability,
  ];
  for (const value of candidates) {
    if (value === undefined || value === null || value === "") continue;
    return normalizeApplicability(value) ?? "unknown";
  }
  return null;
}

function splitScopeItem(item) {
  const text = String(item ?? "").trim();
  if (!text) return [];
  const tokens = [];
  let current = "";
  let depth = 0;
  for (const char of text) {
    if (char === "{") {
      depth += 1;
      current += char;
      continue;
    }
    if (char === "}") {
      depth = Math.max(0, depth - 1);
      current += char;
      continue;
    }
    if (depth === 0 && /[,\s;/|]/u.test(char)) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens.map((token) => token.toLowerCase());
}

function readScopeTokens(input) {
  if (!input || typeof input !== "object") return [];
  const metadata = input.metadata && typeof input.metadata === "object" &&
    !Array.isArray(input.metadata) ? input.metadata : {};
  let raw = input.scope_tokens;
  if (!Array.isArray(raw) || raw.length === 0) {
    raw = input.scope !== undefined ? input.scope
      : (input.scopes !== undefined ? input.scopes
        : (metadata.scope !== undefined ? metadata.scope : metadata.scopes));
  }
  const list = Array.isArray(raw) ? raw : [raw];
  const tokens = [];
  for (const item of list) {
    if (item === null || item === undefined) continue;
    tokens.push(...splitScopeItem(item));
  }
  return tokens;
}

function explicitScopeApplicability(input) {
  const tokens = readScopeTokens(input).filter((token) => !RECALL_SCOPE_TOKENS.has(token));
  if (tokens.length === 0) return null;
  const source = typeof input?.source === "string" ? input.source : "";
  const unique = new Set(tokens);
  // AGENTS.md rules without their own scope are normalized to this full
  // surface default; it is a recall/observation domain, not an applicability
  // classification. Infer applicability from the rule text instead.
  if (source !== "ttsr" && unique.size === 3 &&
      ["text", "tool", "thinking"].every((token) => unique.has(token))) {
    return null;
  }
  let text = false;
  let tool = false;
  for (const token of tokens) {
    if (BOTH_SCOPE_TOKENS.has(token)) return "both";
    if (token.startsWith("tool:") || TOOL_SCOPE_TOKENS.has(token)) tool = true;
    else if (token.startsWith("text:") || token.startsWith("thinking:") ||
        TEXT_SCOPE_TOKENS.has(token)) text = true;
  }
  if (text && tool) return "both";
  if (text) return "text_only";
  if (tool) return "tool_only";
  return null;
}

export function hasExplicitRuleScope(input) {
  if (!input || typeof input !== "object") return false;
  const tokens = readScopeTokens(input).filter((token) => !RECALL_SCOPE_TOKENS.has(token));
  if (tokens.length === 0) return false;
  const source = typeof input.source === "string" ? input.source : "";
  const unique = new Set(tokens);
  const fullSurface = source !== "ttsr" && unique.size === 3 &&
    ["text", "tool", "thinking"].every((token) => unique.has(token));
  const metadata = input.metadata && typeof input.metadata === "object" &&
    !Array.isArray(input.metadata) ? input.metadata : {};
  if (fullSurface && metadata.dsh_agent_instructions?.scope_default === true) {
    return false;
  }
  return true;
}

export function hasExplicitRuleApplicability(input) {
  return explicitMetadataApplicability(input) !== null;
}

function ruleTextOf(input) {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  return String(input.text ?? input.content ?? input.body ?? input.rule ?? "");
}

/**
 * Deterministically classify what surface a rule constrains.
 * @param {string|object} input rule text or an entry with text/metadata/scope
 * @returns {"tool_only"|"text_only"|"both"|"unknown"}
 */
export function classifyRuleApplicability(input) {
  const explicit = explicitMetadataApplicability(input);
  if (explicit !== null) return explicit;
  const scoped = explicitScopeApplicability(input);
  if (scoped !== null) return scoped;
  const text = ruleTextOf(input);
  if (!text.trim()) return "unknown";
  const textAnchor = hasDirectiveTextAnchor(text);
  const toolAnchor = TOOL_ANCHOR_PATTERN.test(text);
  if (textAnchor && toolAnchor) return "both";
  if (textAnchor) return "text_only";
  if (toolAnchor) return "tool_only";
  return "unknown";
}

export function applicabilityAppliesToScope(ruleApplicability, activeScope) {
  if (ruleApplicability === "both") return true;
  if (ruleApplicability === "tool_only") return activeScope === "tool";
  if (ruleApplicability === "text_only") {
    return activeScope === "text" || activeScope === "thinking";
  }
  return false;
}
