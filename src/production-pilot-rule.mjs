// Trusted BOM write-rule pilot contract.
//
// Narrow scope:
// - Deterministic evaluator only handles an actual `write` tool call targeting
//   an ordinary local `.ps1` new file through a plain `{ path, content }`
//   argument shape. Existing files (the host may inherit an existing BOM), URL
//   /hashline/archive/SQLite/path-selector forms, Windows-normalization-ambiguous
//   paths and all other write modes return `unknown` so the host wiring falls
//   back to the original three sources.
// - The contract binds to the real matcher index identity (source/rule_id/
//   text_hash/version/effective scopes); it never claims equivalence to the
//   broader AGENTS.md prose beyond this write check.
// - The on-demand source selector verifies the selected clause exists exactly
//   once verbatim in the original live sources, because the planner's dedup
//   view can collapse duplicate spans that the transformer would delete.

import {
  buildIndexFromHostSnapshot,
  check,
} from "./semantic-rule-matcher.mjs";
import { collectOnDemandSourceEntries } from "./on-demand-rules.mjs";
import {
  createTrustedRuleContractRegistry,
  resolveTrustedRuleContract,
} from "./rule-contracts.mjs";
import { sha256Text } from "./output-review.mjs";

export const BOM_WRITE_RULE_VERSION =
  "sha256:5ad8a03861f6d815cf1922a1c2f1d8cc534d73369a7d3b9d5846254f850c100f";
export const BOM_WRITE_RULE_TEXT_HASH =
  "sha256:5ad8a03861f6d815cf1922a1c2f1d8cc534d73369a7d3b9d5846254f850c100f";
export const BOM_WRITE_RULE_MATCHER_VERSION = null;
export const BOM_WRITE_RULE_SCOPES = Object.freeze(["text", "thinking", "tool"]);
export const BOM_WRITE_OBLIGATION_CLAUSE = "PowerShell 5.1 写 .ps1 一律带 BOM 落盘；";
export const BOM_WRITE_DIAGNOSTIC_SUFFIX = "ParserError 行号错位且文本看不出缺陷先怀疑编码，别重构逻辑。见 skill `powershell-recycle-bin`。 (why: 2026-11-17 行号错位排查 30 分钟，根因无 BOM。)";
export const BOM_WRITE_FULL_TEXT = `${BOM_WRITE_OBLIGATION_CLAUSE}${BOM_WRITE_DIAGNOSTIC_SUFFIX}`;

const BOM_HEADING_LINE_PATTERN = /^#{1,6}[ \t]+\S[^\r\n]*$/u;
const BOM_RULE_LINE_ID_PATTERN = /#L[1-9]\d*$/u;

function bomWriteRuleSnapshotText(entry) {
  if (!isPlainObject(entry)) return null;
  const text = typeof entry.text === "string" ? entry.text : "";
  const textHash = typeof entry.text_hash === "string" ? entry.text_hash : "";
  if (!text || !textHash || textHash !== sha256Text(text)) return null;
  if (text === BOM_WRITE_FULL_TEXT) {
    return { headed: false, text_hash: textHash, heading: null };
  }
  if (!BOM_RULE_LINE_ID_PATTERN.test(String(entry.rule_id ?? ""))) return null;
  const newline = text.indexOf("\n");
  if (newline <= 0 || text.indexOf("\n", newline + 1) !== -1) return null;
  const heading = text.slice(0, newline);
  const body = text.slice(newline + 1);
  if (!BOM_HEADING_LINE_PATTERN.test(heading) || body !== BOM_WRITE_FULL_TEXT) return null;
  return { headed: true, text_hash: textHash, heading };
}

/**
 * Recognize a BOM rule snapshot entry without rewriting its raw text/hash.
 * Bare BOM text keeps the old magpie/AGENTS identity behavior. A headed real
 * AGENTS entry may ignore exactly one Markdown heading line + LF, but only
 * when the rule id carries a #L<n> source line marker, the body is exactly the
 * BOM clause, and the snapshot hash matches the full raw text.
 */
export function isBomWriteRuleSnapshotEntry(entry) {
  if (!isPlainObject(entry)) return false;
  if (entry.source !== "agents_md" && entry.source !== "magpie_memory") return false;
  const version = entry.version ?? null;
  if (version !== null && version !== BOM_WRITE_RULE_VERSION) return false;
  const match = bomWriteRuleSnapshotText(entry);
  if (!match) return false;
  return !match.headed || entry.source === "agents_md";
}

const WRITE_FACTS = new WeakMap();
const RESERVED_WINDOWS_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);
const FORBIDDEN_SEGMENT_CHARS = /[<>:"|?*#%{}[\]]/u;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizePath(value) {
  return String(value ?? "").trim().replace(/\\/gu, "/").replace(/\/+/gu, "/");
}

/**
 * Register the verifiable new-file fact for a specific live `write` toolArgs
 * object without mutating or serializing any extra field into the JSON fragment.
 * The evaluator reads this in-process WeakMap marker (or explicit `facts.newFile`).
 */
export function markBomWriteNewFile(toolArgs, { newFile = true } = {}) {
  if (!isPlainObject(toolArgs)) {
    throw new TypeError("BOM write new-file marker requires a plain toolArgs object");
  }
  WRITE_FACTS.set(toolArgs, Object.freeze({ newFile: newFile === true }));
  return toolArgs;
}

function resolveNewFileFact(facts, toolArgs) {
  if (typeof facts?.newFile === "boolean") return facts.newFile;
  if (facts?.fileState === "new") return true;
  if (facts?.fileState === "existing") return false;
  if (isPlainObject(toolArgs)) {
    const marked = WRITE_FACTS.get(toolArgs);
    if (marked) return marked.newFile;
  }
  return null;
}

/**
 * Allowlist ordinary local paths only:
 * - relative paths (e.g. ./script.ps1, scripts/run.ps1)
 * - normal drive-absolute paths (e.g. C:\dir\run.ps1, D:/dir/run.ps1)
 * - simple POSIX absolute paths
 * Everything else (URL, UNC, device, drive-relative, ADS/selector, empty or
 * ambiguous segments, trailing dot/space segments, wildcard characters,
 * reserved Windows device names) is unknown and must fail open.
 */
export function classifyOrdinaryLocalPath(path) {
  if (typeof path !== "string" || path.length === 0) {
    return { ok: false, reason: "path_missing" };
  }
  if (path.length > 4096) return { ok: false, reason: "path_too_long" };
  if (path !== path.trim()) return { ok: false, reason: "path_whitespace_ambiguous" };
  if (CONTROL_CHARS.test(path)) return { ok: false, reason: "path_control_character" };
  if (path.includes("://")) return { ok: false, reason: "url_path_not_supported" };
  if (path.startsWith("~")) return { ok: false, reason: "tilde_path_not_supported" };
  if (path.startsWith("\\\\") || path.startsWith("//")) {
    return { ok: false, reason: "network_or_device_path_not_supported" };
  }
  if (path.startsWith("\\")) {
    return { ok: false, reason: "root_relative_path_ambiguous" };
  }
  if (/[\\/]{2}/u.test(path)) return { ok: false, reason: "empty_path_segment" };
  if (/[\\/]$/u.test(path)) return { ok: false, reason: "directory_path_not_supported" };

  let body = path;
  const drive = /^([A-Za-z]):([\\/])/u.exec(path);
  if (drive) {
    body = path.slice(2);
    if (body.startsWith("/") || body.startsWith("\\")) body = body.slice(1);
  } else if (/^[A-Za-z]:/u.test(path)) {
    return { ok: false, reason: "drive_relative_path_not_supported" };
  } else if (path.startsWith("/")) {
    body = path.slice(1);
  }
  if (path.includes(":") && !drive) {
    return { ok: false, reason: "ads_or_selector_not_supported" };
  }
  if (body.length === 0) return { ok: false, reason: "file_path_missing" };
  const segments = body.split(/[\\/]/u);
  if (segments.length === 0) return { ok: false, reason: "file_path_missing" };
  for (const segment of segments) {
    if (!segment) return { ok: false, reason: "empty_path_segment" };
    if (FORBIDDEN_SEGMENT_CHARS.test(segment) || segment.includes(":")) {
      return { ok: false, reason: "special_path_syntax_not_supported" };
    }
    if (segment !== segment.trim()) return { ok: false, reason: "segment_whitespace_ambiguous" };
    if (segment.endsWith(".") && segment !== "." && segment !== "..") {
      return { ok: false, reason: "segment_trailing_dot_ambiguous" };
    }
    if (segment.endsWith(" ") || segment.startsWith(" ")) {
      return { ok: false, reason: "segment_whitespace_ambiguous" };
    }
  }
  const base = segments[segments.length - 1];
  if (base === "." || base === "..") return { ok: false, reason: "directory_path_not_supported" };
  const stem = base.split(".")[0].toUpperCase();
  if (RESERVED_WINDOWS_NAMES.has(stem)) {
    return { ok: false, reason: "reserved_device_name" };
  }
  const lower = base.toLowerCase();
  if (!lower.endsWith(".ps1")) {
    return { ok: true, applicable: false, reason: "not_ps1_path", base };
  }
  if (!base.endsWith(".ps1")) {
    return { ok: false, reason: "extension_case_ambiguous", base };
  }
  if (base === ".ps1") return { ok: false, reason: "empty_file_stem" };
  return { ok: true, applicable: true, reason: "ok", base, segments };
}

function findUniquePathFragment(prefixTail, text, path) {
  if (typeof text !== "string" || text.length === 0) {
    return { ok: false, reason: "evidence_unavailable" };
  }
  const keyCount = (text.match(/"path"\s*:/gu) ?? []).length;
  if (keyCount !== 1) {
    return { ok: false, reason: keyCount === 0 ? "path_field_missing" : "path_field_not_unique" };
  }
  const pattern = /"path"\s*:\s*("(?:\\.|[^"\\])*")/gu;
  let match;
  const matches = [];
  while ((match = pattern.exec(text)) !== null) {
    let parsed;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (parsed === path) matches.push(match[0]);
  }
  if (matches.length !== 1) {
    return { ok: false, reason: "path_fragment_not_verifiable" };
  }
  const quote = matches[0];
  const combined = `${typeof prefixTail === "string" ? prefixTail : ""}${text}`;
  let count = 0;
  let cursor = 0;
  while (cursor <= combined.length - quote.length) {
    const index = combined.indexOf(quote, cursor);
    if (index < 0) break;
    count += 1;
    cursor = index + 1;
  }
  if (count !== 1) return { ok: false, reason: "path_fragment_not_unique" };
  return { ok: true, quote };
}

/**
 * Deterministic BOM write-rule evaluator. Only a verified new ordinary local
 * `.ps1` write with a plain `{path, content}` shape and no BOM in content is a
 * `match`. Existing/unknown file state, non-write tools, special paths and
 * unsupported write argument shapes return `unknown` (fail-open). A legal
 * PS1 write with a BOM (or non-.ps1 path) returns `no_match`.
 */
export function evaluateBomWriteRule(facts = {}) {
  if (!facts || typeof facts !== "object") {
    return { status: "unknown", reason: "facts_missing" };
  }
  if (facts.scope !== "tool") {
    return { status: "unknown", reason: "scope_not_tool" };
  }
  const toolName = typeof facts.toolName === "string" ? facts.toolName.trim().toLowerCase() : "";
  if (!toolName) return { status: "unknown", reason: "tool_name_missing" };
  if (toolName !== "write") return { status: "no_match", reason: "tool_not_applicable" };
  const toolArgs = facts.toolArgs;
  if (!isPlainObject(toolArgs)) {
    return { status: "unknown", reason: "tool_args_invalid" };
  }
  const keys = Object.keys(toolArgs);
  if (keys.some((key) => key !== "path" && key !== "content")) {
    return { status: "unknown", reason: "unsupported_write_args" };
  }
  if (typeof toolArgs.path !== "string" || typeof toolArgs.content !== "string") {
    return { status: "unknown", reason: "tool_args_invalid" };
  }
  const newFile = resolveNewFileFact(facts, toolArgs);
  if (newFile === false) return { status: "unknown", reason: "existing_file_not_supported" };
  if (newFile !== true) return { status: "unknown", reason: "new_file_evidence_required" };
  const pathInfo = classifyOrdinaryLocalPath(toolArgs.path);
  if (!pathInfo.ok) return { status: "unknown", reason: pathInfo.reason };
  if (!pathInfo.applicable) return { status: "no_match", reason: pathInfo.reason };
  if (toolArgs.content.length === 0) return { status: "unknown", reason: "content_empty" };
  if (toolArgs.content.startsWith("\uFEFF")) {
    return { status: "no_match", reason: "bom_present" };
  }
  const evidence = findUniquePathFragment(facts.prefixTail, facts.text, toolArgs.path);
  if (!evidence.ok) return { status: "unknown", reason: evidence.reason };
  return { status: "match", quote: evidence.quote, occurrence: 1 };
}

/** Alias for direct trusted-caller deterministic checks. */
export function checkBomWriteRule(facts = {}) {
  return evaluateBomWriteRule(facts);
}

function contractIdentityFromEntry(entry) {
  return {
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: entry.text_hash,
    version: entry.version ?? null,
    scopes: [...BOM_WRITE_RULE_SCOPES],
  };
}

/**
 * Build the trusted contract registry bound to the exact real matcher index
 * entry in the caller's live snapshot. Never guesses rule_id; fails closed if
 * the entry is missing/ambiguous or its scope/version differs.
 */
export function buildBomWriteRuleContract({
  host = "unknown",
  cwd = "",
  contextFiles = [],
  publishedMemoryEntries = [],
  resolvedTtsrRules = [],
} = {}) {
  const snapshot = {
    host,
    cwd,
    contextFiles,
    publishedMemoryEntries,
    resolvedTtsrRules,
  };
  let built;
  try {
    built = buildIndexFromHostSnapshot(snapshot);
  } catch {
    return { ok: false, reason: "host_snapshot_invalid", registry: null, entry: null };
  }
  const matches = built.index.entries.filter(
    (entry) => bomWriteRuleSnapshotText(entry) !== null,
  );
  if (matches.length === 0) {
    return { ok: false, reason: "bom_rule_entry_missing", registry: null, entry: null };
  }
  if (matches.length > 1) {
    return { ok: false, reason: "bom_rule_entry_ambiguous", registry: null, entry: null };
  }
  const entry = matches[0];
  if (entry.source !== "agents_md" && entry.source !== "magpie_memory") {
    return { ok: false, reason: "bom_rule_source_mismatch", registry: null, entry: null };
  }
  if (bomWriteRuleSnapshotText(entry)?.headed && entry.source !== "agents_md") {
    return { ok: false, reason: "bom_rule_source_mismatch", registry: null, entry: null };
  }
  const version = entry.version ?? null;
  if (version !== null && version !== BOM_WRITE_RULE_VERSION) {
    return { ok: false, reason: "bom_rule_version_mismatch", registry: null, entry: null };
  }
  const identity = contractIdentityFromEntry(entry);
  let registry;
  try {
    registry = createTrustedRuleContractRegistry([{
      source: entry.source,
      rule_id: entry.rule_id,
      text_hash: entry.text_hash,
      rule_version: version,
      scopes: [...BOM_WRITE_RULE_SCOPES],
      evaluate: evaluateBomWriteRule,
    }]);
  } catch {
    return { ok: false, reason: "bom_rule_contract_invalid", registry: null, entry: null };
  }
  const resolved = resolveTrustedRuleContract(registry, {
    source: identity.source,
    rule_id: identity.rule_id,
    text_hash: identity.text_hash,
    version: identity.version,
    effective_scopes: [...BOM_WRITE_RULE_SCOPES],
    active_scope: "tool",
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason, registry: null, entry: null };
  }
  return {
    ok: true,
    reason: "ok",
    registry,
    identity,
    entry,
    contract: resolved,
    snapshot,
  };
}

/**
 * Recompute the only trusted partial span from the actual live sources. The
 * caller-supplied object is at most a consistency assertion; retainedSpanText
 * is never trusted as input. Only the exact known BOM version line is allowed,
 * and any offset/duplicate/boundary mismatch returns ok:false so callers keep
 * the whole original clause.
 */
export function resolveBomSpanPreservation({ host = "unknown", sources = [], requested = null } = {}) {
  if (!Array.isArray(sources) || sources.length === 0) {
    return { ok: false, reason: "sources_missing" };
  }
  let rawEntries;
  try {
    rawEntries = collectOnDemandSourceEntries({ host, sources });
  } catch {
    return { ok: false, reason: "source_index_invalid" };
  }
  const candidates = rawEntries.filter((entry) =>
    entry.version === BOM_WRITE_RULE_VERSION &&
    entry.in_context_file === true &&
    entry.migratable === true &&
    !entry.sticky && !entry.deterministic);
  if (candidates.length === 0) return { ok: false, reason: "bom_rule_missing" };
  if (candidates.length > 1) return { ok: false, reason: "bom_rule_verbatim_ambiguous" };
  const entry = candidates[0];
  if (entry.text !== BOM_WRITE_FULL_TEXT) return { ok: false, reason: "bom_rule_boundary_unknown" };
  const removable = rawEntries.filter((candidate) =>
    candidate.dedup_id === entry.dedup_id &&
    candidate.in_context_file === true &&
    candidate.source_kind !== "ttsr" &&
    candidate.sticky !== true);
  if (removable.length !== 1) {
    return { ok: false, reason: removable.length > 1 ? "bom_rule_verbatim_ambiguous" : "bom_rule_verbatim_missing" };
  }
  const rawSource = sources.find((source) =>
    source && typeof source === "object" &&
    typeof source.content === "string" &&
    normalizePath(source.path ?? source.sourcePath ?? source.source_path) === normalizePath(entry.source_path));
  if (!rawSource) return { ok: false, reason: "bom_rule_verbatim_missing" };
  const rawSlice = rawSource.content.slice(entry.span_start, entry.span_end);
  if (rawSlice.replace(/\r\n/gu, "\n") !== entry.raw_text) {
    return { ok: false, reason: "bom_rule_span_mismatch" };
  }
  let lineEnding = "";
  let lineBody = rawSlice;
  if (rawSlice.endsWith("\r\n")) {
    lineEnding = "\r\n";
    lineBody = rawSlice.slice(0, -2);
  } else if (rawSlice.endsWith("\n")) {
    lineEnding = "\n";
    lineBody = rawSlice.slice(0, -1);
  }
  if (lineBody !== `- ${BOM_WRITE_FULL_TEXT}`) {
    return { ok: false, reason: "bom_rule_boundary_unknown" };
  }
  const retainedSpanText = `- ${BOM_WRITE_DIAGNOSTIC_SUFFIX}${lineEnding}`;
  const preservation = Object.freeze({
    sourcePath: entry.source_path,
    dedupId: entry.dedup_id,
    version: entry.version,
    spanStart: entry.span_start,
    spanEnd: entry.span_end,
    retainedSpanText,
  });
  if (requested !== null && requested !== undefined) {
    if (!isPlainObject(requested)) return { ok: false, reason: "bom_rule_preservation_invalid" };
    const pathMatches = typeof requested.sourcePath === "string" &&
      normalizePath(requested.sourcePath) === normalizePath(entry.source_path);
    if (!pathMatches ||
        requested.dedupId !== entry.dedup_id ||
        requested.version !== entry.version ||
        requested.spanStart !== entry.span_start ||
        requested.spanEnd !== entry.span_end) {
      return { ok: false, reason: "bom_rule_preservation_mismatch" };
    }
    if (requested.retainedSpanText !== undefined &&
        requested.retainedSpanText !== retainedSpanText) {
      return { ok: false, reason: "bom_rule_preservation_mismatch" };
    }
  }
  return {
    ok: true,
    dedupId: entry.dedup_id,
    replacement: retainedSpanText,
    preservation,
  };
}

/**
 * Pure helper for trusted host callers: select the BOM rule from explicitly
 * supplied live context sources (never reads disk, never guesses cwd) and build
 * migrationConfig. Dedup-index length alone is insufficient because identical
 * clauses can collapse to one dedup_id while the transformer reparses raw
 * sources; require exactly one verbatim occurrence in exactly one source file.
 */
export function selectBomRuleMigration({ host = "unknown", sources = [] } = {}) {
  if (!Array.isArray(sources) || sources.length === 0) {
    return { ok: false, reason: "sources_missing", entry: null, identity: null, migrationConfig: [] };
  }
  let rawEntries;
  try {
    rawEntries = collectOnDemandSourceEntries({ host, sources });
  } catch {
    return { ok: false, reason: "source_index_invalid", entry: null, identity: null, migrationConfig: [] };
  }
  const candidates = rawEntries.filter((entry) =>
    entry.version === BOM_WRITE_RULE_VERSION &&
    entry.in_context_file === true &&
    entry.migratable === true &&
    !entry.sticky && !entry.deterministic);
  if (candidates.length === 0) {
    return { ok: false, reason: "bom_rule_missing", entry: null, identity: null, migrationConfig: [] };
  }
  if (candidates.length > 1) {
    const sourcePaths = new Set(candidates.map((entry) => normalizePath(entry.source_path)));
    return {
      ok: false,
      reason: sourcePaths.size > 1 ? "bom_rule_ambiguous" : "bom_rule_verbatim_ambiguous",
      entry: null,
      identity: null,
      migrationConfig: [],
    };
  }
  const entry = candidates[0];
  if (typeof entry.text !== "string" || !entry.text) {
    return { ok: false, reason: "bom_rule_text_missing", entry, identity: null, migrationConfig: [] };
  }
  // transformSourceContent reparses the source and deletes every span with
  // this dedup id. Require exactly one such span even when whitespace
  // normalization collapsed multiple original clauses into one dedup id.
  const removable = rawEntries.filter((candidate) =>
    candidate.dedup_id === entry.dedup_id &&
    candidate.in_context_file === true &&
    candidate.source_kind !== "ttsr" &&
    candidate.sticky !== true);
  if (removable.length > 1) {
    return { ok: false, reason: "bom_rule_verbatim_ambiguous", entry, identity: null, migrationConfig: [] };
  }
  if (removable.length !== 1) {
    return { ok: false, reason: "bom_rule_verbatim_missing", entry, identity: null, migrationConfig: [] };
  }
  const rawSource = sources.find((source) =>
    source && typeof source === "object" &&
    typeof source.content === "string" &&
    normalizePath(source.path ?? source.sourcePath ?? source.source_path) === normalizePath(entry.source_path));
  if (!rawSource) {
    return { ok: false, reason: "bom_rule_verbatim_missing", entry, identity: null, migrationConfig: [] };
  }
  const span = rawSource.content.slice(entry.span_start, entry.span_end).replace(/\r\n/gu, "\n");
  if (span !== entry.raw_text) {
    return { ok: false, reason: "bom_rule_span_mismatch", entry, identity: null, migrationConfig: [] };
  }
  const scope = Array.isArray(entry.scope) ? [...entry.scope] : [];
  if (scope.length === 0 || scope.includes("unknown")) {
    return { ok: false, reason: "scope_unknown", entry, identity: null, migrationConfig: [] };
  }
  const preservation = resolveBomSpanPreservation({ host, sources });
  if (!preservation.ok) {
    return {
      ok: false,
      reason: "bom_rule_boundary_unknown",
      entry,
      identity: null,
      migrationConfig: [],
    };
  }
  const identity = {
    host,
    sourcePath: entry.source_path,
    dedupId: entry.dedup_id,
    version: entry.version,
    scope,
  };
  return {
    ok: true,
    reason: "ok",
    entry,
    identity,
    spanPreservation: preservation.preservation,
    migrationConfig: [{
      sourcePath: entry.source_path,
      dedupId: entry.dedup_id,
      version: entry.version,
      scope,
    }],
  };
}

/**
 * Current-request health probe for callers that have verified a deterministic
 * violation: run the real matcher with the exact bound contract. Any clean /
 * no-recall / invalid / timeout result means coverage is lost and the caller
 * must restore the original three sources instead of migrating the body.
 * `newFile: true` is an explicit trusted prerequisite from the host wiring;
 * `toolArgs` is marked in-process via WeakMap so no extra JSON field leaks.
 */
export async function probeBomWriteRuleWithMatcher({
  host,
  cwd = "",
  contextFiles = [],
  publishedMemoryEntries = [],
  resolvedTtsrRules = [],
  request = "",
  toolArgs = null,
  newFile = null,
  text = null,
  ...matcherOptions
} = {}) {
  if (!isPlainObject(toolArgs)) {
    return {
      ok: false,
      coverage: "unknown",
      coverage_lost: false,
      reason: "tool_args_invalid",
      deterministic: { status: "unknown", reason: "tool_args_invalid" },
      matcher: null,
      contract: null,
    };
  }
  if (newFile !== true) {
    if (newFile === false) markBomWriteNewFile(toolArgs, { newFile: false });
    const reason = newFile === false ? "existing_file_not_supported" : "new_file_evidence_required";
    return {
      ok: false,
      coverage: "unknown",
      coverage_lost: false,
      reason,
      deterministic: { status: "unknown", reason },
      matcher: null,
      contract: null,
    };
  }
  markBomWriteNewFile(toolArgs, { newFile: true });
  const fragment = typeof text === "string" ? text : JSON.stringify(toolArgs);
  const deterministic = evaluateBomWriteRule({
    scope: "tool",
    toolName: "write",
    toolArgs,
    text: fragment,
    prefixTail: "",
  });
  if (deterministic.status !== "match") {
    return {
      ok: deterministic.status === "no_match",
      coverage: deterministic.status === "no_match" ? "legal" : "unknown",
      coverage_lost: false,
      reason: deterministic.reason,
      deterministic,
      matcher: null,
      contract: null,
    };
  }
  const contract = buildBomWriteRuleContract({
    host,
    cwd,
    contextFiles,
    publishedMemoryEntries,
    resolvedTtsrRules,
  });
  if (!contract.ok) {
    return {
      ok: false,
      coverage: "unknown",
      coverage_lost: false,
      reason: contract.reason,
      deterministic,
      matcher: null,
      contract,
    };
  }
  const matcher = await check({
    host,
    cwd,
    request,
    scope: "tool",
    toolName: "write",
    toolArgs,
    text: fragment,
    hostSnapshot: contract.snapshot,
    ruleContracts: contract.registry,
    ...matcherOptions,
  });
  if (matcher?.status !== "violation") {
    return {
      ok: false,
      coverage: "lost",
      coverage_lost: true,
      reason: "matcher_coverage_lost",
      deterministic,
      matcher,
      contract,
    };
  }
  return {
    ok: true,
    coverage: "confirmed",
    coverage_lost: false,
    reason: "ok",
    deterministic,
    matcher,
    contract,
  };
}

export { sha256Text };
