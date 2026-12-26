// Plan A: full three-source semantic recall with contract-only blocking.
//
// Original AGENTS.md context, official Magpie memory catalog, and host-resolved
// native TTSR rules are assembled into the existing host snapshot contract.
// The matcher recalls candidates from both contracted and uncontracted rules,
// but only trusted executable contracts registered here may block. Every
// snapshot/matcher/tool-parse error is converted to an allow decision; abort
// remains the only cancellation path.

import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  check as matcherCheck,
  effectiveRuleScopesForEntry,
} from "../src/semantic-rule-matcher.mjs";
import {
  createTrustedRuleContractRegistry,
} from "../src/rule-contracts.mjs";
import {
  PRODUCTION_BYPASS_RULE,
  evaluateGitNoDestructive,
} from "../src/production-bypass-contracts.mjs";
import {
  BOM_WRITE_RULE_SCOPES,
  BOM_WRITE_RULE_TEXT_HASH,
  BOM_WRITE_RULE_VERSION,
  classifyOrdinaryLocalPath,
  evaluateBomWriteRule,
  isBomWriteRuleSnapshotEntry,
  markBomWriteNewFile,
} from "../src/production-pilot-rule.mjs";
import {
  evaluateEverythingSearchRule,
  isEverythingSearchRuleEntry,
} from "../src/production-everything-search-rule.mjs";
import {
  createSemanticStreamCoordinator,
  extractContextFilesFromSystemPrompt,
} from "./semantic-stream-coordinator.mjs";
import { buildPiSnapshotInput } from "./pi-semantic-coordinator.mjs";
import { createMagpieMemoryCatalogProvider } from "./magpie-memory-catalog.mjs";
import { loadOmpHostTtsrRules } from "../src/ttsr-rules-source.mjs";
import { buildRuleIndex } from "../src/output-review.mjs";
import { stableInteractionTurnId } from "./pi-stream-filter.mjs";

export const THREE_SOURCE_ENFORCE_ENV = "SUPERVISOR_THREE_SOURCE_SEMANTIC_ENFORCE";
export const THREE_SOURCE_OPT_IN_VALUE = "1";
export const THREE_SOURCE_MODE = "three_source_semantic";
export const THREE_SOURCE_TEST_EMPTY_ENV = "SUPERVISOR_THREE_SOURCE_TEST_EMPTY";
export const THREE_SOURCE_MEMORY_MODE_ENV = "SUPERVISOR_THREE_SOURCE_MEMORY_MODE";
export const THREE_SOURCE_MAX_PAGES = 512;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function snapshotLogMeta(context, host, sessionId) {
  const ctx = isPlainObject(context) ? context : {};
  const meta = {
    stage: "snapshot",
    kind: "snapshot",
    session_id: sessionId,
  };
  for (const [key, camel] of [
    ["prompt_id", "promptId"],
    ["interaction_id", "interactionId"],
    ["turn_id", "turnId"],
    ["request_id", "requestId"],
  ]) {
    const value = ctx[camel] ?? ctx[key];
    if (typeof value === "string" && value.trim()) meta[key] = value.trim();
  }
  if (typeof ctx.requestHash === "string" && ctx.requestHash) {
    meta.request_hash = ctx.requestHash;
  }
  const reviewTurnId = stableInteractionTurnId(ctx, host, { deterministicOnly: true });
  if (reviewTurnId) {
    meta.review_turn_id = reviewTurnId;
    meta.interaction_key = `turn:${reviewTurnId}`;
  }
  return meta;
}

function safeErrorCode(error) {
  const value = typeof error?.code === "string" && error.code
    ? error.code
    : (typeof error?.name === "string" && error.name ? error.name : "failed");
  return value.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 64) || "failed";
}

function emptyMemoryCatalog() {
  return {
    ok: true,
    status: "ok",
    records: [],
    counts: { global: 0, project: 0, total: 0, deduped: 0 },
    kinds: {},
    truncated: false,
    applied: true,
    scope: "empty",
    project_key_verified: true,
    errors: [],
    reason: "test_empty",
    preserve_published: true,
  };
}

function isGitContractEntry(entry) {
  return entry?.source === PRODUCTION_BYPASS_RULE.source &&
    entry?.rule_id === PRODUCTION_BYPASS_RULE.rule_id &&
    entry?.text_hash === PRODUCTION_BYPASS_RULE.text_hash &&
    (entry?.version ?? null) === (PRODUCTION_BYPASS_RULE.rule_version ?? null);
}

function isTrustedPublishedContractEntry(entry) {
  return Boolean(entry) && (
    isGitContractEntry(entry) ||
    isBomContractEntry(entry) ||
    isEverythingSearchRuleEntry(entry)
  );
}

function isBomContractEntry(entry) {
  return isBomWriteRuleSnapshotEntry(entry);
}

function contractDefinitionsForEntries(entries = []) {
  const definitions = [];
  const git = entries.find(isGitContractEntry);
  if (git) {
    definitions.push({
      source: PRODUCTION_BYPASS_RULE.source,
      rule_id: PRODUCTION_BYPASS_RULE.rule_id,
      text_hash: PRODUCTION_BYPASS_RULE.text_hash,
      rule_version: PRODUCTION_BYPASS_RULE.rule_version ?? null,
      scopes: [...PRODUCTION_BYPASS_RULE.scopes],
      evaluate: evaluateGitNoDestructive,
    });
  }
  const bom = entries.find(isBomContractEntry);
  if (bom) {
    definitions.push({
      source: bom.source,
      rule_id: bom.rule_id,
      text_hash: bom.text_hash,
      rule_version: bom.version ?? null,
      scopes: [...BOM_WRITE_RULE_SCOPES],
      evaluate: evaluateBomWriteRule,
    });
  }
  for (const entry of entries) {
    if (!isEverythingSearchRuleEntry(entry)) continue;
    const scopes = effectiveRuleScopesForEntry(entry);
    if (scopes.length === 0) continue;
    definitions.push({
      source: entry.source,
      rule_id: entry.rule_id,
      text_hash: entry.text_hash,
      rule_version: entry.version ?? null,
      scopes,
      evaluate: evaluateEverythingSearchRule,
    });
  }
  return definitions;
}

export function createThreeSourceContractRegistry(entries = []) {
  return createTrustedRuleContractRegistry(contractDefinitionsForEntries(entries));
}

// Native OMP/Pi TTSR treat an empty or omitted scope as text+tool (never
// thinking), and native globs constrain path applicability for every stream
// scope (no path candidates means no match). Only proven active host rules
// may receive this normalization; advisory directory scans and untrusted
// lists keep their original scope and path fields untouched.
function scopeNeedsHostDefault(rawScope) {
  if (rawScope === undefined || rawScope === null) return true;
  if (typeof rawScope === "string") return rawScope.trim() === "";
  if (Array.isArray(rawScope)) {
    return rawScope.length === 0 ||
      rawScope.every((item) => typeof item === "string" && item.trim() === "");
  }
  return false;
}

function normalizeNativeGlobs(rawGlobs) {
  if (typeof rawGlobs === "string") {
    const value = rawGlobs.trim();
    return value === "" ? [] : [value];
  }
  if (!Array.isArray(rawGlobs)) return [];
  return rawGlobs
    .filter((item) => typeof item === "string" && item.trim() !== "")
    .map((item) => item.trim());
}

function hasUsableStringCondition(rule) {
  const raw = rule.condition;
  if (typeof raw === "string") return raw.trim() !== "";
  if (Array.isArray(raw)) {
    return raw.length > 0 &&
      raw.every((item) => typeof item === "string" && item.trim() !== "");
  }
  return false;
}

const NATIVE_CONDITION_INLINE_FLAGS = Object.freeze(["i", "m", "s"]);
const NATIVE_CONDITION_PASSTHROUGH_FLAGS = Object.freeze(["g", "u"]);

// Installed Pi TTSR resolvers return compiled RegExp objects in
// conditions: RegExp[] while the supervisor matcher consumes string
// patterns (condition/conditions). Normalize that authoritative shape to
// string patterns once, at the host-rule normalization boundary, keeping the
// regex flags that carry matching semantics. i/m/s become the leading inline
// flag group the matcher already supports; g/u are supplied by the matcher
// itself. Any other flag or unknown shape is left untouched so the matcher
// keeps the rule uncovered (fail-closed) instead of dropping semantics.
function nativeConditionPattern(regex, host) {
  if (!regex || typeof regex !== "object" || typeof regex.source !== "string") return null;
  if (regex.source.trim() === "") return null;
  if (typeof regex.flags !== "string") return null;
  const knownFlags = new Set([
    ...NATIVE_CONDITION_INLINE_FLAGS,
    ...NATIVE_CONDITION_PASSTHROUGH_FLAGS,
  ]);
  if ([...regex.flags].some((flag) => !knownFlags.has(flag))) return null;
  const inlineFlags = NATIVE_CONDITION_INLINE_FLAGS.filter((flag) => regex.flags.includes(flag));
  if (inlineFlags.length > 0 && host !== "pi" && host !== "omp") return null;
  const prefix = inlineFlags.length > 0 ? `(?${inlineFlags.join("")})` : "";
  return `${prefix}${regex.source}`;
}

function normalizeNativeConditions(rule, host) {
  if (hasUsableStringCondition(rule)) return rule;
  const raw = rule.conditions;
  if (!Array.isArray(raw) || raw.length === 0) return rule;
  const patterns = [];
  for (const item of raw) {
    if (typeof item === "string") {
      if (item.trim() === "") return rule;
      patterns.push(item);
    } else if (item && typeof item === "object" && typeof item.source === "string") {
      const pattern = nativeConditionPattern(item, host);
      if (pattern === null) return rule;
      patterns.push(pattern);
    } else {
      return rule;
    }
  }
  return patterns.length > 0 ? { ...rule, condition: patterns } : rule;
}

function normalizeHostActiveTtsrRuleScopes(rules, host = "unknown") {
  if (!Array.isArray(rules)) return rules;
  return rules.map((rule) => {
    if (!rule || typeof rule !== "object") return rule;
    const rawScope = rule.scope !== undefined ? rule.scope : rule.scopes;
    let normalized = scopeNeedsHostDefault(rawScope)
      ? { ...rule, scope: ["text", "tool"] }
      : rule;
    const globs = normalizeNativeGlobs(rule.globs);
    if (globs.length > 0) {
      // Keep native globs as a separate AND constraint. Existing
      // path_patterns stay untouched (matcher checks both independently),
      // so globs can never be widened into an OR with legacy patterns.
      normalized = { ...normalized, host_path_globs: globs };
    }
    normalized = normalizeNativeConditions(normalized, host);
    return normalized;
  });
}

function sha256HexText(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function splitCanonicalScopeTokens(value) {
  const pieces = [];
  let part = "";
  let depth = 0;
  let quote = "";
  for (const char of String(value ?? "")) {
    if (quote) {
      if (char === quote) quote = "";
      part += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      part += char;
      continue;
    }
    if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth = Math.max(0, depth - 1);
    if (char === "," && depth === 0) {
      if (part.trim()) pieces.push(part);
      part = "";
    } else {
      part += char;
    }
  }
  if (part.trim()) pieces.push(part);
  return pieces;
}

function canonicalDigestTokens(scope) {
  let rawTokens;
  if (Array.isArray(scope)) rawTokens = scope;
  else if (typeof scope === "string") rawTokens = [scope];
  else if (scope === undefined || scope === null) rawTokens = [];
  else rawTokens = [scope];
  const tokens = [...new Set(rawTokens
    .flatMap((item) => splitCanonicalScopeTokens(item))
    .map((item) => item.replace(/^['"]|['"]$/gu, "").trim().toLowerCase())
    .filter((item) => item !== ""))].sort();
  return tokens.length > 0 ? tokens : ["text", "tool"];
}

function canonicalDigestGlobs(entry) {
  const raw = entry?.host_path_globs !== undefined
    ? entry.host_path_globs
    : entry?.globs;
  const list = Array.isArray(raw) ? raw : (typeof raw === "string" ? [raw] : []);
  return [...new Set(list
    .map((item) => String(item ?? "").trim().replace(/\\/g, "/").toLowerCase())
    .filter((item) => item !== ""))].sort();
}

function canonicalTtsrDigestRecords(entries) {
  return entries
    .filter((entry) => entry?.source === "ttsr")
    .map((entry) => {
      const tokens = canonicalDigestTokens(Array.isArray(entry.scope_tokens)
        ? entry.scope_tokens
        : entry.scope);
      const globs = canonicalDigestGlobs(entry);
      const bodyHash = String(entry.text_hash ?? "").replace(/^sha256:/u, "");
      return {
        id_sha256: sha256HexText(String(entry.rule_id ?? "")),
        body_sha256: bodyHash,
        scope_sha256: sha256HexText(JSON.stringify({ v: 1, tokens, globs })),
        scope_count: tokens.length,
        globs_count: globs.length,
      };
    })
    .sort((a, b) =>
      (a.id_sha256 < b.id_sha256 ? -1 : (a.id_sha256 > b.id_sha256 ? 1 : 0)) ||
      (a.body_sha256 < b.body_sha256 ? -1 : (a.body_sha256 > b.body_sha256 ? 1 : 0)) ||
      (a.scope_sha256 < b.scope_sha256 ? -1 : (a.scope_sha256 > b.scope_sha256 ? 1 : 0)));
}

function ttsrDigestAuthorityFor(meta) {
  if (meta?.resolved_ttsr_rules_status !== "provided") return null;
  if (meta?.resolved_ttsr_rules_source === "wrap.resolvedTtsrRules") {
    return "wrap.resolvedTtsrRules";
  }
  if (meta?.resolved_ttsr_rules_source === "installed_pi_resolver") {
    return "installed_pi_resolver";
  }
  if (meta?.resolved_ttsr_rules_source === "dsh_host_rules_dir") {
    return "dsh_host_rules_dir";
  }
  return null;
}

function ttsrDigestFieldsFor(entries, meta) {
  const authority = ttsrDigestAuthorityFor(meta);
  if (!authority) return {};
  const records = canonicalTtsrDigestRecords(entries);
  return {
    ttsr_rules_digest: sha256HexText(JSON.stringify(records)),
    ttsr_rules_digest_authority: authority,
  };
}

function dshMessageText(message) {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function dshHeadingPath(value) {
  return String(value ?? "")
    .replace(/\s+on host\s+"[^"]+"\s*$/u, "")
    .trim();
}

function extractDshAgentInstructionFiles(messages) {
  const files = new Map();
  if (!Array.isArray(messages)) return [];
  for (const message of messages) {
    // Only DSH's trusted instruction injection may define rules. A plain user
    // message that copies the same prose must never become a rule source.
    if (!message || message.role !== "user") continue;
    if (message.source?.kind !== "agent-instructions" ||
        message.source?.form !== "instructions") continue;
    const text = dshMessageText(message)
      .trim()
      .replace(/^\s*<system-reminder>\s*/u, "")
      .replace(/\s*<\/system-reminder>\s*$/u, "");
    if (!text) continue;
    const heading = /(?:^|\n)((?:(?:Updated |Additional )?[Ii]nstructions from: ))([^\n]+)\n/gu;
    const events = [];
    let match;
    while ((match = heading.exec(text)) !== null) {
      events.push({
        type: "section",
        kind: match[1].trim(),
        path: dshHeadingPath(match[2]),
        index: match.index,
        bodyStart: heading.lastIndex,
      });
    }
    const removed = /(?:^|\n)Instructions removed:\s*([^\n]+)/gu;
    while ((match = removed.exec(text)) !== null) {
      events.push({ type: "remove", path: dshHeadingPath(match[1]), index: match.index });
    }
    events.sort((a, b) => a.index - b.index);
    for (let index = 0; index < events.length; index += 1) {
      const head = events[index];
      if (head.type === "remove") {
        if (head.path) files.delete(head.path);
        continue;
      }
      if (!head.path) continue;
      const next = events.slice(index + 1).find((event) => event.type === "section");
      const nextIndex = next ? next.index : text.length;
      let body = text.slice(head.bodyStart, nextIndex)
        .replace(/^\r?\n+/u, "")
        .replace(/\r?\n+$/u, "");
      const kind = head.kind.toLowerCase();
      if (kind === "additional instructions from:") {
        const separator = body.indexOf("\n\n");
        if (separator > 0 && body.slice(0, separator).includes("Use them as guidance")) {
          body = body.slice(separator + 2);
        }
      } else if (kind === "updated instructions from:") {
        const separator = body.indexOf("\n\n");
        if (separator > 0 && body.slice(0, separator).includes("This file changed after it was loaded")) {
          body = body.slice(separator + 2);
        }
      }
      body = body.trim();
      if (!body) {
        files.delete(head.path);
        continue;
      }
      const contentHash = sha256HexText(body);
      files.set(head.path, {
        path: head.path,
        content: body,
        scope: ["text", "tool", "thinking"],
        text_hash: `sha256:${contentHash}`,
        metadata: {
          dsh_agent_instructions: {
            kind: head.kind.replace(/:$/u, ""),
            source_kind: "agent-instructions",
            source_form: "instructions",
            content_sha256: contentHash,
            path: head.path,
            scope_default: true,
          },
        },
      });
    }
  }
  return [...files.values()];
}

function countSources(entries) {
  const counts = { agents_md: 0, magpie_memory: 0, ttsr: 0, other: 0 };
  for (const entry of entries) {
    if (entry?.source === "agents_md") counts.agents_md += 1;
    else if (entry?.source === "magpie_memory") counts.magpie_memory += 1;
    else if (entry?.source === "ttsr") counts.ttsr += 1;
    else counts.other += 1;
  }
  return counts;
}

export function buildProductionThreeSourceSnapshotInput({
  host = "omp",
  context = {},
  resolvedTtsrRules = undefined,
  resolvedTtsrRulesStatus = undefined,
  resolvedTtsrRulesReason = undefined,
  cwd = process.cwd(),
  env = process.env,
  home = undefined,
  signal = undefined,
  ttsrRulesLoader = null,
} = {}) {
  const ctx = isPlainObject(context) ? context : {};
  const snapshotCwd = typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : cwd;

  if (env?.[THREE_SOURCE_TEST_EMPTY_ENV] === "1") {
    return {
      host,
      cwd: snapshotCwd,
      contextFiles: [],
      resolvedTtsrRules: [],
      publishedMemoryEntries: [],
      extraEntries: [],
      includeMemoryCatalog: true,
      memoryCatalog: emptyMemoryCatalog(),
      signal,
      snapshotMeta: {
        origin: "three_source_test_empty",
        context_files_source: "test_empty",
        context_files_count: 0,
        resolved_ttsr_rules_status: "provided",
        resolved_ttsr_rules_source: "test_empty",
        memory_catalog_source: "test_empty",
        source_completeness: "complete",
        test_empty: true,
      },
    };
  }

  if (host === "pi") {
    const piContext = Array.isArray(resolvedTtsrRules) &&
      !Array.isArray(ctx.resolvedTtsrRules)
      ? { ...ctx, resolvedTtsrRules }
      : ctx;
    const usesCallerLoader = typeof ttsrRulesLoader === "function" &&
      !Array.isArray(piContext.resolvedTtsrRules);
    const input = buildPiSnapshotInput(piContext, {
      cwd: snapshotCwd,
      signal,
      home,
      env,
      ...(usesCallerLoader ? { ttsrRulesLoader } : {}),
    });
    const meta = input.snapshotMeta ?? {};
    if (usesCallerLoader && meta.resolved_ttsr_rules_status === "provided") {
      input.resolvedTtsrRules = normalizeHostActiveTtsrRuleScopes(input.resolvedTtsrRules, host);
      meta.resolved_ttsr_rules_source = "installed_pi_resolver";
    }
    const contextReadable = meta.context_files_count > 0 ||
      typeof ctx.systemPrompt === "string" ||
      Array.isArray(ctx.systemPrompt) ||
      Array.isArray(ctx.messages);
    const ttsrComplete = meta.resolved_ttsr_rules_status === "provided";
    meta.source_completeness = contextReadable
      ? (ttsrComplete ? "complete" : "incomplete")
      : (ttsrComplete ? "incomplete" : "unavailable");
    if (env?.[THREE_SOURCE_MEMORY_MODE_ENV] === "empty") {
      input.memoryCatalog = emptyMemoryCatalog();
      meta.memory_catalog_source = "test_empty";
    }
    input.snapshotMeta = meta;
    return input;
  }

  if (host === "dsh") {
    const dshPrompt = typeof ctx.systemPrompt === "string"
      ? ctx.systemPrompt
      : (Array.isArray(ctx.messages)
        ? ctx.messages
          .filter((message) => message && message.role === "system")
          .map((message) => {
            if (typeof message.content === "string") return message.content;
            if (!Array.isArray(message.content)) return "";
            return message.content
              .filter((block) => block && block.type === "text" && typeof block.text === "string")
              .map((block) => block.text)
              .join("");
          })
          .join("\n")
        : "");
    const explicitFiles = Array.isArray(ctx.contextFiles) ? ctx.contextFiles : null;
    const dshInstructionFiles = explicitFiles
      ? []
      : extractDshAgentInstructionFiles(ctx.messages);
    const promptFiles = explicitFiles ?? extractContextFilesFromSystemPrompt(dshPrompt);
    const contextFiles = explicitFiles ?? [...dshInstructionFiles, ...promptFiles];
    const contextFilesSource = explicitFiles
      ? "context.contextFiles"
      : (dshInstructionFiles.length > 0
        ? "dsh_agent_instructions"
        : "context.systemPrompt");
    let ttsrRules = [];
    let ttsrStatus = "unavailable";
    let ttsrReason = resolvedTtsrRulesReason ?? "dsh_ttsr_rules_unavailable";
    let ttsrSource = "dsh_wrap_resolvedTtsrRules";
    let ttsrWarnings = [];
    let ttsrConfigured = false;
    if (Array.isArray(resolvedTtsrRules) && resolvedTtsrRules.length > 0) {
      ttsrRules = resolvedTtsrRules;
      ttsrStatus = resolvedTtsrRulesStatus ?? "provided";
      ttsrReason = ttsrReason === "dsh_ttsr_rules_unavailable" ? null : ttsrReason;
      if (ttsrStatus === "provided") ttsrRules = normalizeHostActiveTtsrRuleScopes(ttsrRules, host);
    } else if (typeof ttsrRulesLoader === "function") {
      ttsrSource = "injected_ttsr_loader";
      try {
        const loaded = ttsrRulesLoader({ cwd: snapshotCwd, home, env });
        ttsrSource = loaded?.source === "dsh_host_rules_dir"
          ? "dsh_host_rules_dir" : "injected_ttsr_loader";
        ttsrWarnings = Array.isArray(loaded?.warnings) ? loaded.warnings : [];
        ttsrConfigured = loaded?.configured === true;
        if (loaded?.status === "ok" && Array.isArray(loaded.rules)) {
          ttsrRules = loaded.rules;
          ttsrStatus = "provided";
          ttsrReason = null;
        } else {
          ttsrReason = loaded?.reason ?? "dsh_ttsr_rules_unavailable";
        }
      } catch (error) {
        ttsrReason = safeErrorCode(error);
      }
    }
    const contextReadable = contextFiles.length > 0 || dshPrompt.trim().length > 0;
    const sourceCompleteness = contextReadable
      ? (ttsrStatus === "provided" ? "complete" : "incomplete")
      : (ttsrRules.length > 0 ? "incomplete" : "unavailable");
    const memoryMode = env?.[THREE_SOURCE_MEMORY_MODE_ENV] === "empty" ? "empty" : "coordinator_default";
    const input = {
      host: "dsh",
      cwd: snapshotCwd,
      contextFiles,
      resolvedTtsrRules: ttsrRules,
      publishedMemoryEntries: [],
      extraEntries: [],
      includeMemoryCatalog: true,
      signal,
      preservePublishedEntry: isTrustedPublishedContractEntry,
      snapshotMeta: {
        origin: "dsh_context_messages",
        context_files_source: contextFilesSource,
        context_files_count: contextFiles.length,
        resolved_ttsr_rules_status: ttsrStatus,
        resolved_ttsr_rules_source: ttsrSource,
        ...(ttsrReason ? { resolved_ttsr_rules_reason: ttsrReason } : {}),
        ...(ttsrWarnings.length > 0 ? { resolved_ttsr_rules_warnings: ttsrWarnings } : {}),
        resolved_ttsr_rules_configured: ttsrConfigured,
        memory_catalog_source: memoryMode,
        source_completeness: sourceCompleteness,
      },
    };
    if (memoryMode === "empty") {
      input.memoryCatalog = { ...emptyMemoryCatalog(), preserve_published: false };
    }
    return input;
  }

  const prompt = ctx.systemPrompt;
  const explicitFiles = Array.isArray(ctx.contextFiles) ? ctx.contextFiles : null;
  const contextFiles = explicitFiles ?? extractContextFilesFromSystemPrompt(prompt);
  let ttsrRules = [];
  let ttsrStatus = "unavailable";
  let ttsrReason = resolvedTtsrRulesReason ?? null;
  let ttsrSource = "loadOmpHostTtsrRules";
  if (Array.isArray(resolvedTtsrRules)) {
    ttsrRules = resolvedTtsrRules;
    ttsrStatus = resolvedTtsrRulesStatus ??
      (resolvedTtsrRules.length > 0 ? "provided" : "unavailable");
    if (ttsrStatus === "unavailable" && ttsrRules.length === 0) {
      ttsrReason = ttsrReason ?? "explicit_empty";
    }
    ttsrSource = "wrap.resolvedTtsrRules";
  } else if (typeof ttsrRulesLoader === "function") {
    try {
      const loaded = ttsrRulesLoader({ cwd: snapshotCwd, home, env });
      if (loaded?.status === "ok" && Array.isArray(loaded.rules)) {
        ttsrRules = loaded.rules;
        ttsrStatus = "provided";
      } else {
        ttsrReason = loaded?.reason ?? "unavailable";
      }
    } catch (error) {
      ttsrReason = safeErrorCode(error);
    }
    ttsrSource = "injected_ttsr_loader";
  } else {
    ttsrSource = "host_rules_dir_advisory";
    ttsrReason = "host_manager_list_unavailable";
    try {
      const loaded = loadOmpHostTtsrRules({ cwd: snapshotCwd, home, env });
      if (loaded?.status === "ok" && Array.isArray(loaded.rules)) {
        ttsrRules = loaded.rules;
        ttsrStatus = "advisory";
        ttsrReason = "host_manager_list_unavailable";
      } else {
        ttsrStatus = "unavailable";
        ttsrReason = loaded?.reason ?? "unavailable";
      }
    } catch (error) {
      ttsrStatus = "unavailable";
      ttsrReason = safeErrorCode(error);
    }
  }
  if (ttsrSource === "wrap.resolvedTtsrRules" && resolvedTtsrRulesStatus === "provided") {
    ttsrRules = normalizeHostActiveTtsrRuleScopes(ttsrRules, host);
  }
  const hasPromptSource = typeof prompt === "string" || Array.isArray(prompt);
  const contextSource = explicitFiles ? "context.contextFiles" : "context.systemPrompt:<repo-rules>";
  const sourceCompleteness = (contextFiles.length > 0 || hasPromptSource)
    ? (ttsrStatus === "provided" ? "complete" : "incomplete")
    : (ttsrRules.length > 0 || ttsrStatus === "advisory" ? "incomplete" : "unavailable");
  const memoryMode = env?.[THREE_SOURCE_MEMORY_MODE_ENV] === "empty" ? "empty" : "coordinator_default";
  const input = {
    host: "omp",
    cwd: snapshotCwd,
    contextFiles,
    resolvedTtsrRules: ttsrRules,
    publishedMemoryEntries: [],
    extraEntries: [],
    includeMemoryCatalog: true,
    signal,
    snapshotMeta: {
      origin: "omp_context_system_prompt",
      context_files_source: contextSource,
      context_files_count: contextFiles.length,
      resolved_ttsr_rules_status: ttsrStatus,
      resolved_ttsr_rules_source: ttsrSource,
      ...(ttsrReason ? { resolved_ttsr_rules_reason: ttsrReason } : {}),
      memory_catalog_source: memoryMode,
      source_completeness: sourceCompleteness,
    },
  };
  if (memoryMode === "empty") input.memoryCatalog = emptyMemoryCatalog();
  return input;
}

function adaptMemoryToolAdvisory(snapshot, host) {
  const catalog = snapshot?.catalog;
  if (!catalog || !Array.isArray(catalog.entries)) return snapshot;
  let changed = false;
  const entries = catalog.entries.map((entry) => {
    if (!entry || entry.source !== "magpie_memory" || entry.reviewable === false) return entry;
    const kind = String(entry.kind ?? "").toLowerCase();
    if (kind !== "rule" && kind !== "procedure") return entry;
    const tokens = Array.isArray(entry.scope)
      ? entry.scope.map((item) => String(item ?? "").trim().toLowerCase()).filter(Boolean)
      : String(entry.scope ?? entry.scope_raw ?? "")
        .split(/[,\s;]+/u).map((item) => item.trim().toLowerCase()).filter(Boolean);
    if (tokens.includes("tool") || tokens.includes("*")) return entry;
    if (!tokens.includes("request") && !tokens.includes("context")) return entry;
    changed = true;
    const scope = [...new Set([...tokens, "tool"])];
    return { ...entry, scope, scope_raw: scope.join(",") };
  });
  if (!changed) return snapshot;
  const adaptedCatalog = { ...catalog, entries };
  return {
    ...snapshot,
    catalog: adaptedCatalog,
    index: buildRuleIndex(adaptedCatalog, { host: snapshot.host ?? host }),
  };
}

export async function prepareProductionThreeSourceSnapshot(coordinator, input, {
  log = () => {},
  meta = {},
} = {}) {
  const logMeta = isPlainObject(meta) ? meta : {};
  try {
    if (!coordinator || typeof coordinator.prepareSnapshot !== "function") {
      const metrics = {
        ok: false,
        reason: "prepare_snapshot_unavailable",
        rule_count: 0,
        source_counts: { agents_md: 0, magpie_memory: 0, ttsr: 0, other: 0 },
        source_completeness: "unavailable",
        memory_catalog_status: "unavailable",
        memory_catalog_reason: "prepare_snapshot_unavailable",
        contracted_count: 0,
        recall_only_count: 0,
        empty: false,
      };
      log("rule_snapshot", {
        action: "allow",
        status: "unavailable",
        reason: "prepare_snapshot_unavailable",
        ...metrics,
      }, logMeta);
      return metrics;
    }
    const snapshotInput = input?.host === "dsh" &&
      typeof input?.preservePublishedEntry !== "function"
      ? { ...input, preservePublishedEntry: isTrustedPublishedContractEntry }
      : input;
    const snapshot = adaptMemoryToolAdvisory(
      await coordinator.prepareSnapshot(snapshotInput),
      input?.host,
    );
    const entries = Array.isArray(snapshot?.index?.entries) ? snapshot.index.entries : [];
    const meta = {
      ...(input?.snapshotMeta ?? {}),
      ...(snapshot?.catalog?.snapshot_meta ?? {}),
    };
    const ttsrDigestFields = ttsrDigestFieldsFor(entries, meta);
    const memoryCatalog = snapshot?.catalog?.memory_catalog ?? null;
    const memoryStatus = String(
      memoryCatalog?.status ??
      snapshot?.catalog?.snapshot_meta?.memory_catalog_status ??
      "unavailable",
    ).toLowerCase();
    const memoryReason = memoryCatalog?.reason ??
      snapshot?.catalog?.snapshot_meta?.memory_catalog_reason ?? null;
    const sourceCounts = countSources(entries);
    const contractedCount = entries.filter((entry) =>
      isGitContractEntry(entry) || isBomContractEntry(entry) ||
      isEverythingSearchRuleEntry(entry)).length;
    const recallOnlyCount = Math.max(0, entries.length - contractedCount);
    const rawSourceCompleteness = String(meta.source_completeness ?? "unknown").toLowerCase();
    const unavailableStatuses = new Set(["unavailable", "missing", "failed", "error", "not_provided"]);
    const sourceComplete = rawSourceCompleteness === "complete" || rawSourceCompleteness === "full";
    const memoryComplete = memoryStatus === "ok" &&
      memoryCatalog?.truncated !== true &&
      memoryCatalog?.applied !== false;
    const sourceCompleteness = sourceComplete && memoryComplete
      ? "complete"
      : (unavailableStatuses.has(rawSourceCompleteness) ||
        unavailableStatuses.has(memoryStatus) ? "unavailable" : "incomplete");
    const memoryCompleteness = memoryComplete
      ? "complete"
      : (unavailableStatuses.has(memoryStatus) ? "unavailable" : "incomplete");
    const ok = Boolean(snapshot?.index);
    const empty = entries.length === 0;
    const trueVacuum = ok && empty && sourceCompleteness === "complete";
    const metrics = {
      ok,
      reason: ok
        ? (empty && sourceCompleteness !== "complete" ? "incomplete_rule_snapshot" : "ok")
        : "missing_rule_snapshot",
      rule_count: entries.length,
      catalog_hash: snapshot?.index?.catalog_hash ?? null,
      source_counts: sourceCounts,
      agents_count: sourceCounts.agents_md,
      ttsr_count: sourceCounts.ttsr,
      memory_count: sourceCounts.magpie_memory,
      source_completeness: sourceCompleteness,
      sources_completeness: rawSourceCompleteness,
      memory_completeness: memoryCompleteness,
      snapshot_origin: meta.origin ?? input?.snapshotMeta?.origin ?? "host_injected",
      context_files_count: meta.context_file_count ?? input?.contextFiles?.length ?? 0,
      resolved_ttsr_rules_status: meta.resolved_ttsr_rules_status ??
        input?.snapshotMeta?.resolved_ttsr_rules_status ?? "unknown",
      memory_catalog_status: memoryStatus,
      memory_catalog_reason: memoryReason,
      memory_catalog_source: meta.memory_catalog_source ?? null,
      contracted_count: contractedCount,
      recall_only_count: recallOnlyCount,
      planned_rule_count: entries.length,
      empty,
      true_vacuum: trueVacuum,
      ...ttsrDigestFields,
    };
    log("rule_snapshot", {
      action: "allow",
      status: !ok ? "unavailable"
        : (!empty ? "ready"
          : (trueVacuum ? "empty"
            : (sourceCompleteness === "unavailable" ? "unavailable" : "incomplete"))),
      ...metrics,
    }, logMeta);
    return { ...metrics, snapshot };
  } catch (error) {
    const metrics = {
      ok: false,
      reason: "snapshot_prepare_failed",
      error_code: safeErrorCode(error),
      rule_count: 0,
      source_counts: { agents_md: 0, magpie_memory: 0, ttsr: 0, other: 0 },
      source_completeness: "unavailable",
      memory_catalog_status: "unavailable",
      memory_catalog_reason: "snapshot_prepare_failed",
      contracted_count: 0,
      recall_only_count: 0,
      empty: false,
    };
    log("rule_snapshot", {
      action: "allow",
      status: "failed",
      ...metrics,
    }, logMeta);
    return metrics;
  }
}

async function markBomPreflightFact({
  input,
  cwd,
  verifyNativeWrite,
  signal = undefined,
}) {
  try {
    if (signal?.aborted) return;
    const toolNameRaw = input?.toolName ??
      input?.toolCall?.name ??
      input?.toolCall?.toolName ??
      (Array.isArray(input?.toolCalls) && input.toolCalls.length > 0
        ? input.toolCalls[input.toolCalls.length - 1]?.name : null);
    const toolName = typeof toolNameRaw === "string" ? toolNameRaw.trim().toLowerCase() : "";
    if (toolName !== "write") return;
    if (typeof verifyNativeWrite !== "function") return;
    const native = await verifyNativeWrite({ input, cwd, toolName });
    if (signal?.aborted) return;
    if (!native?.ok) return;
    const args = input?.toolArgs ??
      input?.toolCall?.arguments ??
      (Array.isArray(input?.toolCalls) && input.toolCalls.length > 0
        ? input.toolCalls[input.toolCalls.length - 1]?.arguments : null);
    if (!isPlainObject(args) || typeof args.path !== "string" ||
        typeof args.content !== "string") return;
    const keys = Object.keys(args);
    if (keys.some((key) => key !== "path" && key !== "content")) return;
    const pathInfo = classifyOrdinaryLocalPath(args.path);
    if (!pathInfo.ok || !pathInfo.applicable) return;
    let newFile = null;
    try {
      lstatSync(resolve(cwd, args.path));
      newFile = false;
    } catch (error) {
      if (error?.code === "ENOENT") newFile = true;
    }
    if (newFile === null) return;
    markBomWriteNewFile(args, { newFile });
  } catch {
    // Unknown file/native state leaves the BOM contract unknown (fail-open).
  }
}

export function createThreeSourceRuntime({
  host,
  cwd = process.cwd(),
  env = process.env,
  now = Date.now,
  log = () => {},
  gatewayFactory = undefined,
  budgetMs = undefined,
  ttsrRulesLoader = null,
  memoryCatalogProvider = undefined,
  sessionId = undefined,
  unstructuredProsePolicy = undefined,
  pilotFallback = false,
} = {}) {
  const logSafe = (event, payload = {}, meta = {}) => {
    try {
      log(event, isPlainObject(payload) ? payload : {}, isPlainObject(meta) ? meta : {});
    } catch {
      // Never affect stream.
    }
  };
  const runMatcherCheck = async (matcherOptions, deterministicOnly) => {
    try {
      const entries = Array.isArray(matcherOptions?.index?.entries)
        ? matcherOptions.index.entries : [];
      const registry = createThreeSourceContractRegistry(entries);
      return await matcherCheck({
        ...matcherOptions,
        ...(typeof gatewayFactory === "function" && matcherOptions.gatewayFactory === undefined
          ? { gatewayFactory } : {}),
        ruleContracts: registry,
        recallOnly: true,
        semanticAdjudication: true,
        maxPages: THREE_SOURCE_MAX_PAGES,
        ...(deterministicOnly ? { deterministicOnly: true } : {}),
      });
    } catch (error) {
      if (matcherOptions?.signal?.aborted) {
        return { status: "cancelled", reason: "aborted", model_calls: 0 };
      }
      return {
        status: "unavailable",
        reason: "matcher_exception",
        error_code: safeErrorCode(error),
        model_calls: 0,
      };
    }
  };
  const matcher = {
    async check(options = {}) {
      return runMatcherCheck(options, false);
    },
    async checkDeterministic(options = {}) {
      return runMatcherCheck(options, true);
    },
  };
  const memoryCatalogProviderResolved = typeof memoryCatalogProvider === "function"
    ? memoryCatalogProvider
    : (env?.[THREE_SOURCE_MEMORY_MODE_ENV] === "empty"
      ? async () => emptyMemoryCatalog()
      : createMagpieMemoryCatalogProvider({ host, cwd, env }));
  const resolvedSessionId = sessionId ?? `${host}-three-source-semantic`;
  const coordinator = createSemanticStreamCoordinator({
    host,
    cwd,
    sessionId: resolvedSessionId,
    matcher,
    memoryCatalogProvider: memoryCatalogProviderResolved,
    ruleContracts: undefined,
    maxCorrections: 1,
    unstructuredProsePolicy: unstructuredProsePolicy ?? env?.SUPERVISOR_UNSTRUCTURED_PROSE_POLICY,
    pilotFallback,
    ...(Number.isFinite(budgetMs) && budgetMs > 0 ? { budgetMs } : {}),
    ...(typeof gatewayFactory === "function" ? { gatewayFactory } : {}),
    now,
    log: logSafe,
  });

  function prepareRequest({
    context = {},
    resolvedTtsrRules = undefined,
    resolvedTtsrRulesStatus = undefined,
    resolvedTtsrRulesReason = undefined,
    signal = undefined,
  } = {}) {
    const logMeta = snapshotLogMeta(context, host, resolvedSessionId);
    let input;
    try {
      input = buildProductionThreeSourceSnapshotInput({
        host,
        context,
        resolvedTtsrRules,
        resolvedTtsrRulesStatus,
        resolvedTtsrRulesReason,
        cwd,
        env,
        signal,
        ttsrRulesLoader,
      });
    } catch (error) {
      logSafe("rule_snapshot", {
        action: "allow",
        status: "failed",
        reason: "snapshot_input_failed",
        error_code: safeErrorCode(error),
        rule_count: 0,
        source_completeness: "unavailable",
        memory_catalog_status: "unavailable",
        memory_catalog_reason: "snapshot_input_failed",
      }, logMeta);
      return Promise.resolve({
        ok: false,
        reason: "snapshot_input_failed",
        rule_count: 0,
        empty: false,
      });
    }
    return prepareProductionThreeSourceSnapshot(coordinator, input, {
      log: logSafe,
      meta: logMeta,
    });
  }

  function allowDecision(reason, extra = {}) {
    return {
      action: "allow",
      status: "unavailable",
      reason,
      ...extra,
    };
  }

  function emptyIncompleteDecision(snapshotInfo = {}) {
    const unavailable = snapshotInfo.source_completeness === "unavailable";
    return {
      action: "allow",
      status: unavailable ? "unavailable" : "incomplete",
      reason: unavailable ? "rule_snapshot_unavailable" : "incomplete_rule_snapshot",
      incomplete: !unavailable,
      vacuum_kind: null,
      planned_rule_count: 0,
      attempted_rule_count: 0,
      source_completeness: snapshotInfo.source_completeness ?? "unknown",
      memory_catalog_status: snapshotInfo.memory_catalog_status ?? "unknown",
      memory_catalog_reason: snapshotInfo.memory_catalog_reason ?? null,
    };
  }

  function requestCoordinator(snapshotPromise, {
    verifyNativeWrite = null,
  } = {}) {
    async function resolveSnapshot() {
      try {
        const snapshotInfo = await snapshotPromise;
        if (!snapshotInfo?.ok || !snapshotInfo?.snapshot) {
          return { ok: false, snapshotInfo };
        }
        return { ok: true, snapshotInfo, snapshot: snapshotInfo.snapshot };
      } catch {
        return { ok: false, snapshotInfo: null };
      }
    }
    const pendingTurns = new Set();
    function ensureInteraction(reviewTurnId) {
      const raw = typeof reviewTurnId === "string" ? reviewTurnId.trim() : "";
      if (!raw) return;
      pendingTurns.add(raw);
      try {
        if (typeof coordinator.beginInteraction === "function") {
          coordinator.beginInteraction(raw);
        }
      } catch {
        /* fail open in check/preflight wrapping below */
      }
    }
    return {
      beginInteraction(reviewTurnId) {
        const raw = typeof reviewTurnId === "string" ? reviewTurnId.trim() : "";
        if (!raw) return false;
        pendingTurns.add(raw);
        return true;
      },
      async finishInteraction(reviewTurnId, reason) {
        const raw = typeof reviewTurnId === "string" ? reviewTurnId.trim() : "";
        if (raw) pendingTurns.delete(raw);
        try {
          return typeof coordinator.finishInteraction === "function"
            ? coordinator.finishInteraction(reviewTurnId, reason) : false;
        } catch {
          return false;
        }
      },
      async checkCheckpoint(input = {}) {
        if (input?.signal?.aborted) {
          return { action: "allow", status: "cancelled", reason: "aborted" };
        }
        const resolved = await resolveSnapshot();
        if (!resolved.ok) {
          return allowDecision(resolved.snapshotInfo?.reason ?? "rule_snapshot_unavailable");
        }
        if (resolved.snapshotInfo?.empty) {
          if (resolved.snapshotInfo?.true_vacuum === true) {
            return {
              action: "allow",
              status: "clean",
              reason: "true_vacuum_empty_catalog",
              vacuum_kind: "true_vacuum",
              planned_rule_count: 0,
              attempted_rule_count: 0,
            };
          }
          return emptyIncompleteDecision(resolved.snapshotInfo);
        }
        try {
          ensureInteraction(input.reviewTurnId);
          return await coordinator.checkCheckpoint({
            ...input,
            snapshot: input.snapshot ?? resolved.snapshot,
          });
        } catch (error) {
          if (input?.signal?.aborted) {
            return { action: "allow", status: "cancelled", reason: "aborted" };
          }
          return allowDecision("checkpoint_exception", {
            status: "failed",
            error_code: safeErrorCode(error),
          });
        }
      },
      async preflightToolCall(input = {}) {
        if (input?.signal?.aborted) {
          return { action: "allow", status: "cancelled", reason: "aborted" };
        }
        const resolved = await resolveSnapshot();
        if (!resolved.ok) {
          return allowDecision(resolved.snapshotInfo?.reason ?? "rule_snapshot_unavailable");
        }
        if (resolved.snapshotInfo?.empty) {
          if (resolved.snapshotInfo?.true_vacuum === true) {
            return {
              action: "allow",
              status: "clean",
              reason: "true_vacuum_empty_catalog",
              vacuum_kind: "true_vacuum",
              planned_rule_count: 0,
              attempted_rule_count: 0,
            };
          }
          return emptyIncompleteDecision(resolved.snapshotInfo);
        }
        await markBomPreflightFact({
          input,
          cwd,
          verifyNativeWrite,
          signal: input?.signal,
        });
        if (input?.signal?.aborted) {
          return { action: "allow", status: "cancelled", reason: "aborted" };
        }
        try {
          ensureInteraction(input.reviewTurnId);
          return await coordinator.preflightToolCall({
            ...input,
            snapshot: input.snapshot ?? resolved.snapshot,
          });
        } catch (error) {
          if (input?.signal?.aborted) {
            return { action: "allow", status: "cancelled", reason: "aborted" };
          }
          return allowDecision("preflight_exception", {
            status: "failed",
            error_code: safeErrorCode(error),
          });
        }
      },
    };
  }

  return {
    host,
    coordinator,
    prepareRequest,
    requestCoordinator,
    close() {
      try {
        if (typeof coordinator.close === "function") coordinator.close();
      } catch {
        // best effort
      }
      return { closed: true };
    },
  };
}
