// Trusted deterministic contract for rules that require file lookup to go
// through the Everything MCP discovery chain.
//
// The registry binds this evaluator to the exact discovered rule identity
// (source/rule_id/text_hash/version/effective scopes). It never hardcodes a
// memory hash, filename, or user path.

export const EVERYTHING_SEARCH_RULE_NAME = "everything_file_search";

const MAX_QUOTE_CHARS = 300;
const SEARCH_TOOL_NAMES = new Set(["dir", "glob", "grep"]);
const SHELL_TOOL_NAMES = new Set(["pwsh", "powershell", "mcp__magpie__run_code"]);
const SEARCH_COMMAND_PATTERN = /(?:^|[;&|(\s])(?:Get-ChildItem|Get-Item|gci|gi|dir|ls|find|where(?:\.exe)?|Select-String|sls|grep|rg|fd|Everything(?:\.exe)?|es\.exe|Resolve-Path|Test-Path)\b/iu;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function textOf(value) {
  return typeof value === "string" ? value : "";
}

function lowerToolName(value) {
  return textOf(value).trim().toLowerCase();
}

/**
 * Match only plain source prose that explicitly requires file retrieval via
 * Everything MCP; TTSR/structured rules keep their existing behavior.
 */
export function isEverythingSearchRuleEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.source !== "agents_md" && entry.source !== "magpie_memory") return false;
  const text = textOf(entry.text);
  if (!text) return false;
  const mentionsEverything = /\bEverything(?:\.exe)?\b/iu.test(text);
  if (!mentionsEverything) return false;
  const fileSearch = /(?:文件检索|文件搜索|文件查找|文件查询|search\s+files?|find\s+files?|file\s+search|locat(?:e|ing)\s+files?)/iu.test(text);
  const negated = /(?:不要|不用|禁止|不得|never|do\s+not|must\s+not)[^。；\n]{0,40}Everything/iu.test(text);
  return fileSearch && !negated;
}

function argsText(args) {
  if (typeof args === "string") return args;
  if (!isPlainObject(args)) return "";
  for (const key of ["command", "cmd", "script", "code", "source", "query", "pattern"]) {
    if (typeof args[key] === "string" && args[key].trim()) return args[key];
  }
  return "";
}

function callToolTarget(args) {
  if (!isPlainObject(args)) return "";
  for (const key of ["name", "tool_name", "toolName", "tool", "toolId", "tool_id"]) {
    if (typeof args[key] === "string" && args[key].trim()) return args[key].trim();
  }
  return "";
}

function isEverythingTarget(target) {
  const value = textOf(target);
  if (!value) return false;
  return /everything/iu.test(value) &&
    /(?:search|find|query)/iu.test(value);
}

function requestIsFileSearch(requestText) {
  const raw = textOf(requestText).trim();
  if (!raw) return false;
  const hasSearchVerb = /(?:查找|寻找|搜寻|找一下|找一找|找到|搜索|搜一下|检索|定位|find|search|locate|look\s+for|where\s+is)/iu.test(raw);
  if (!hasSearchVerb) return false;
  const hasFileCue = /(?:文件|文档|资料|简历|报告|图片|照片|表格|目录|文件夹|路径|file|document|folder|directory|path|resume|image|photo|report)/iu.test(raw);
  if (!hasFileCue) return false;
  const hasConcretePath = /(?:[A-Za-z]:[\\/]|(?:^|\s)[~/]?[A-Za-z0-9_.-]+[\\/][A-Za-z0-9_.-]+)/u.test(raw);
  return !hasConcretePath;
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, cursor);
    if (index < 0) break;
    count += 1;
    cursor = index + 1;
  }
  return count;
}

function chooseEvidenceQuote(facts, { patterns = [], substrings = [] } = {}) {
  const text = textOf(facts.text);
  const prefixTail = textOf(facts.prefixTail);
  if (!text) return null;
  const combined = `${prefixTail}${text}`;
  const candidates = [];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match && match[0]) candidates.push(match[0]);
  }
  for (const value of substrings) {
    if (textOf(value) && text.includes(value)) candidates.push(value);
  }
  if (text.length <= MAX_QUOTE_CHARS) candidates.push(text);
  const tail = text.slice(0, Math.min(text.length, MAX_QUOTE_CHARS));
  if (tail) candidates.push(tail);
  for (const raw of candidates) {
    const quote = raw.trim();
    if (!quote || quote.length > MAX_QUOTE_CHARS) continue;
    if (!text.includes(quote)) continue;
    if (countOccurrences(combined, quote) !== 1) continue;
    return quote;
  }
  return null;
}

function violationQuote(facts, patterns = [], substrings = []) {
  const quote = chooseEvidenceQuote(facts, { patterns, substrings });
  if (!quote) return { status: "unknown", reason: "evidence_unavailable" };
  return { status: "match", quote, occurrence: 1 };
}

/**
 * Deterministic evaluator for Everything-required file search rules.
 * - Discovery/execution through the Magpie hub is allowed.
 * - Known-path read is allowed.
 * - File-search substitutes (shell enumeration, dir/glob/grep, non-Everything
 *   hub calls) are blocked when the current user request is a file lookup.
 */
export function evaluateEverythingSearchRule(facts = {}) {
  if (!facts || typeof facts !== "object") {
    return { status: "unknown", reason: "facts_missing" };
  }
  if (facts.scope !== "tool") {
    return { status: "unknown", reason: "scope_not_tool" };
  }
  const toolName = lowerToolName(facts.toolName);
  if (!toolName) return { status: "unknown", reason: "tool_name_missing" };

  if (toolName === "mcp__magpie__find_tools") {
    return { status: "no_match", reason: "mcp_discovery_allowed" };
  }
  if (toolName === "mcp__magpie__call_tool") {
    const target = callToolTarget(facts.toolArgs);
    if (isEverythingTarget(target)) {
      return { status: "no_match", reason: "mcp_everything_allowed" };
    }
  }
  if (toolName === "read") {
    return { status: "no_match", reason: "known_path_read_allowed" };
  }
  if (!requestIsFileSearch(facts.requestText)) {
    return { status: "no_match", reason: "request_not_file_search" };
  }

  if (toolName === "mcp__magpie__call_tool") {
    return violationQuote(facts, [], [callToolTarget(facts.toolArgs)]);
  }
  if (SEARCH_TOOL_NAMES.has(toolName)) {
    return violationQuote(facts);
  }
  if (SHELL_TOOL_NAMES.has(toolName)) {
    const command = argsText(facts.toolArgs);
    if (!SEARCH_COMMAND_PATTERN.test(command)) {
      return { status: "no_match", reason: "command_not_file_search" };
    }
    return violationQuote(facts, [SEARCH_COMMAND_PATTERN]);
  }
  if (toolName.startsWith("mcp__")) {
    return { status: "no_match", reason: "mcp_tool_not_file_search" };
  }
  return { status: "no_match", reason: "tool_not_file_search" };
}
