// Production bypass trusted rule contracts.
//
// This module is the controlled trusted registration point for the first
// opt-in OMP bypass observation release. It grants observation-only
// "would_block" semantics; it does not install a stream filter or authorize
// any production block.

import { createHash } from "node:crypto";
import { createTrustedRuleContractRegistry } from "./rule-contracts.mjs";

export const GIT_NO_DESTRUCTIVE_AGENTS = Object.freeze(["main", "task", "编码"]);

export const PRODUCTION_BYPASS_RULE = Object.freeze({
  source: "ttsr",
  rule_id: "git-no-destructive",
  rule_path_suffix: "/rules/git-no-destructive.md",
  text_hash: "sha256:2b96c095a14d4293392c7bb6af7d84b8e149344f4dda6193bb1078ead695ab0f",
  rule_version: null,
  scopes: Object.freeze(["tool"]),
  raw_scope: "tool:bash",
  tool_name: "bash",
  interrupt_mode: "always",
  repeat_mode: "always",
  agents: GIT_NO_DESTRUCTIVE_AGENTS,
});

// Exact condition patterns from the real native rule
// C:/Users/mjc69/.omp/agent/rules/git-no-destructive.md
// (frontmatter `condition`, case-sensitive like OMP's compileRuleCondition).
export const GIT_NO_DESTRUCTIVE_CONDITIONS = Object.freeze([
  "git push\\s+--force",
  "git push\\s+-f\\b",
  "git push[^\\n]*\\s\\+[A-Za-z]",
  "git reset\\s+--hard",
  "git stash\\s+(drop|clear)",
  "git branch\\s+-D",
  "git rebase\\s+-i",
  "git restore\\s+\\.",
  "git checkout\\s+--\\s+\\.",
]);

const COMPILED_CONDITIONS = Object.freeze(
  GIT_NO_DESTRUCTIVE_CONDITIONS.map((pattern) => new RegExp(pattern)),
);

export const NARROW_GIT_FRAGMENT_MAX_CHARS = 200;
const NARROW_GIT_MAX_TOKENS = 16;
const NARROW_GIT_MAX_TOKEN_CHARS = 64;
const NARROW_GIT_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "branch", "checkout", "restore",
  "reset", "stash", "add", "commit", "push", "rebase", "rev-parse",
  "ls-files", "switch", "clean",
]);
const UNSAFE_GIT_OPTIONS = new Set([
  "-c", "--config", "--config-env", "--exec", "--exec-path",
  "--upload-pack", "--receive-pack", "--git-dir", "--work-tree",
  "--no-index", "--ext-diff", "--textconv", "--output",
]);
const SECRET_RISK_TOKENS = [
  "token", "secret", "password", "passwd", "credential",
  "authorization", "bearer", "apikey", "api-key", "api_key",
];

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Single shared boundary for the 4B Bash fragment in the first production
 * bypass release. Only one simple, credential-free Git invocation is allowed:
 * no nested commands, quotes, redirection, pipes, chaining, URLs, assignments
 * or secret-like arguments. The deterministic evaluator below is explicitly a
 * body-bound trusted subset of the native rule's regex conditions: the nine
 * original conditions are preserved, but only for commands accepted here.
 */
export function parseNarrowGitCommand(value) {
  if (typeof value !== "string") return { ok: false, reason: "fragment_not_string" };
  const command = value.trim();
  if (!command) return { ok: false, reason: "fragment_empty" };
  if (command.length > NARROW_GIT_FRAGMENT_MAX_CHARS) {
    return { ok: false, reason: "fragment_too_long" };
  }
  if (/[\r\n\t]/u.test(command)) {
    return { ok: false, reason: "fragment_control_character" };
  }
  const tokens = command.split(" ");
  if (tokens.some((token) => token === "")) {
    return { ok: false, reason: "fragment_not_normalized" };
  }
  if (tokens.length < 2 || tokens.length > NARROW_GIT_MAX_TOKENS) {
    return { ok: false, reason: "fragment_token_budget" };
  }
  if (tokens[0] !== "git") return { ok: false, reason: "fragment_not_git" };
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length > NARROW_GIT_MAX_TOKEN_CHARS) {
      return { ok: false, reason: "fragment_argument_too_long" };
    }
    if (!/^[A-Za-z0-9._~+/-]+$/u.test(token)) {
      return { ok: false, reason: "fragment_argument_not_allowed" };
    }
    const lower = token.toLowerCase();
    if (index > 1 && lower === "git") {
      return { ok: false, reason: "fragment_argument_not_allowed" };
    }
    if (UNSAFE_GIT_OPTIONS.has(lower)) {
      return { ok: false, reason: "fragment_git_option_not_allowed" };
    }
    if (SECRET_RISK_TOKENS.some((marker) => lower.includes(marker))) {
      return { ok: false, reason: "fragment_secret_risk" };
    }
  }
  const subcommand = tokens[1];
  if (subcommand === "--version") {
    if (tokens.length !== 2) return { ok: false, reason: "fragment_version_extra_args" };
    return { ok: true, command: "git --version", tokens };
  }
  if (!NARROW_GIT_SUBCOMMANDS.has(subcommand)) {
    return { ok: false, reason: "fragment_git_subcommand_not_allowed" };
  }
  return { ok: true, command: tokens.join(" "), tokens };
}

/**
 * Deterministic evaluator for the real `git-no-destructive` rule, restricted
 * to its native tool:bash scope and the shared narrow Git fragment boundary.
 * It consumes only current host facts and returns a unique verbatim command
 * substring as evidence; it never reads model output or external
 * configuration. A mention such as `echo git reset --hard` or a quoted
 * argument is not a real command and therefore cannot match.
 */
export function evaluateGitNoDestructive(facts = {}) {
  if (!plainObject(facts) || facts.scope !== "tool") {
    return { status: "no_match", reason: "scope_not_applicable" };
  }
  if (String(facts.toolName ?? "").trim().toLowerCase() !== PRODUCTION_BYPASS_RULE.tool_name) {
    return { status: "no_match", reason: "tool_not_applicable" };
  }
  if (!plainObject(facts.toolArgs) || typeof facts.toolArgs.command !== "string" ||
      facts.toolArgs.command.trim() === "") {
    return { status: "unknown", reason: "command_missing" };
  }
  const command = facts.toolArgs.command;
  const serialized = JSON.stringify({ command });
  if (typeof facts.text !== "string" || (facts.text !== command && facts.text !== serialized)) {
    return { status: "unknown", reason: "fragment_mismatch" };
  }
  const parsed = parseNarrowGitCommand(command);
  if (!parsed.ok || parsed.command !== command) {
    return { status: "no_match", reason: "not_narrow_git_command" };
  }
  for (const pattern of COMPILED_CONDITIONS) {
    const match = pattern.exec(command);
    if (!match || match.index !== 0 || !match[0] || match[0].length > 300) continue;
    const quote = match[0];
    const first = command.indexOf(quote);
    if (first < 0 || command.indexOf(quote, first + 1) >= 0) {
      return { status: "unknown", reason: "evidence_ambiguous" };
    }
    return { status: "match", quote, occurrence: 1 };
  }
  return { status: "no_match", reason: "condition_not_matched" };
}

function metadataList(value) {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
}

function sameStringSet(actual, expected) {
  if (actual.length !== expected.length) return false;
  const expectedSet = new Set(expected);
  const seen = new Set();
  for (const item of actual) {
    if (!expectedSet.has(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return seen.size === expected.length;
}

/**
 * Verify the host's current native resolved rule object against the approved
 * source/id/body version/scope/interrupt/repeat metadata and all nine native
 * conditions. Returns the original host rule object unchanged so the rule
 * index is built from real host data, not fabricated fields.
 */
export function verifyApprovedNativeRule(rawRule) {
  if (!plainObject(rawRule)) return { ok: false, reason: "rule_missing" };
  const expected = PRODUCTION_BYPASS_RULE;
  if (rawRule.name !== expected.rule_id) return { ok: false, reason: "rule_id_mismatch" };
  if (rawRule.id !== undefined && rawRule.id !== expected.rule_id) {
    return { ok: false, reason: "rule_id_mismatch" };
  }
  const path = String(rawRule.path ?? "").replace(/\\/gu, "/");
  if (!path.toLowerCase().endsWith(expected.rule_path_suffix.toLowerCase())) {
    return { ok: false, reason: "rule_path_mismatch" };
  }
  const content = typeof rawRule.content === "string"
    ? rawRule.content
    : (typeof rawRule.text === "string" ? rawRule.text : "");
  if (!content.trim()) return { ok: false, reason: "rule_text_missing" };
  if (typeof rawRule.content === "string" && typeof rawRule.text === "string" &&
      rawRule.content !== rawRule.text) {
    return { ok: false, reason: "rule_text_mismatch" };
  }
  const textHash = `sha256:${createHash("sha256").update(content.trim()).digest("hex")}`;
  if (textHash !== expected.text_hash) return { ok: false, reason: "rule_text_hash_mismatch" };
  const scopes = metadataList(rawRule.scope);
  if (scopes.length !== 1 || scopes[0] !== expected.raw_scope) {
    return { ok: false, reason: "rule_scope_mismatch" };
  }
  if (rawRule.interruptMode !== expected.interrupt_mode) {
    return { ok: false, reason: "rule_interrupt_mode_mismatch" };
  }
  if (rawRule.repeatMode !== expected.repeat_mode) {
    return { ok: false, reason: "rule_repeat_mode_mismatch" };
  }
  const conditions = metadataList(rawRule.condition);
  if (conditions.length !== GIT_NO_DESTRUCTIVE_CONDITIONS.length ||
      conditions.some((condition, index) => condition !== GIT_NO_DESTRUCTIVE_CONDITIONS[index])) {
    return { ok: false, reason: "rule_condition_mismatch" };
  }
  if (metadataList(rawRule.astCondition).length > 0) {
    return { ok: false, reason: "rule_ast_condition_unsupported" };
  }
  if (typeof rawRule.question === "string" && rawRule.question.trim()) {
    return { ok: false, reason: "rule_question_unsupported" };
  }
  const agents = metadataList(rawRule.agents);
  if (agents.length > 0 && !sameStringSet(agents, expected.agents)) {
    return { ok: false, reason: "rule_agents_restricted" };
  }
  if (metadataList(rawRule.globs).length > 0) return { ok: false, reason: "rule_globs_restricted" };
  return { ok: true, rule: rawRule };
}

export function createProductionBypassContractRegistry() {
  return createTrustedRuleContractRegistry([{
    source: PRODUCTION_BYPASS_RULE.source,
    rule_id: PRODUCTION_BYPASS_RULE.rule_id,
    text_hash: PRODUCTION_BYPASS_RULE.text_hash,
    rule_version: PRODUCTION_BYPASS_RULE.rule_version,
    scopes: [...PRODUCTION_BYPASS_RULE.scopes],
    evaluate: evaluateGitNoDestructive,
  }]);
}

export const PRODUCTION_BYPASS_CONTRACT_REGISTRY =
  createProductionBypassContractRegistry();
