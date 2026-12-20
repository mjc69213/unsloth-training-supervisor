// Reusable per-clause on-demand rule-body migration for OMP/Pi context files.
//
// This module is pure with respect to the outside world: it never reads disk,
// never guesses scope from cwd, never calls a model, and never writes config.
// Callers pass the explicit source objects the host actually loaded, official
// Magpie memory records, per-item migration configuration, and semantic-chain
// health proofs.
//
// Lifecycle contract (pre-send vs mid-request):
// - Pre-send (`planOnDemandRules`, `transformOmpSystemPrompt`,
//   `transformPiSystemPromptOptions` with phase "pre_send"): a clause body is
//   removed only when it is an AGENTS/Magpie context-file clause, explicitly
//   configured by source path + stable digest/dedup identity, its applicable
//   scope is known, and the same content version has a healthy semantic-chain
//   proof. Otherwise the original body is retained (fail-open).
// - Mid-request (`noteMidRequestFailure`, or phase "mid_request"): the request
//   has already been sent and cannot be rewritten. Failures never touch the
//   already-sent text, never re-run an executed tool, and never retry or switch
//   to a stronger model. They mark the affected rule content version degraded
//   so later pre-send requests keep the original body until a real healthy
//   proof for the same dedup identity + content version + known scope arrives.
// - Deterministic TTSR rules and sticky `RULES.md` rules are never removable.
// - Reminder retry text is available only through `buildVerifiedReminder`,
//   which accepts verified hits carrying the exact content version.
//
// Host contracts:
// - OMP 19.7.0: context files are the `<repo-rules><file path="...">...</file>`
//   entries in the assembled system prompt. Transformation touches only exact
//   `<file>` payloads whose path AND content match an explicit source object;
//   everything outside those payloads (other files, user messages, wrappers)
//   is preserved. A content mismatch leaves that file unchanged.
// - Pi 1.9.0: `before_agent_start` exposes structured
//   `systemPromptOptions.contextFiles` entries (`{ path, content, ... }`).
//   Transformation returns a cloned options object with only matching entries'
//   content changed, preserving array order and every other field. Do not
//   transform when `forceSystemPrompt` is set (Pi ignores the structured build).

import { createHash } from "node:crypto";

export const ON_DEMAND_SCHEMA_VERSION = "1.0";

export const DEFAULT_PRIORITIES = Object.freeze({
  agents_md: 800,
  sticky_rules: 800,
  magpie_memory: 600,
  ttsr: 700,
});

export const DECISION_REASONS = Object.freeze({
  MIGRATED: "migrated",
  NOT_CONFIGURED: "not_configured",
  CONFIG_MISMATCH: "content_version_mismatch",
  DISABLED: "migration_disabled",
  DETERMINISTIC_TTSR: "deterministic_ttsr",
  STICKY_RULE: "sticky_rule",
  NOT_IN_CONTEXT_FILE: "not_in_context_file",
  SCOPE_UNKNOWN: "scope_unknown",
  SEMANTIC_UNHEALTHY: "semantic_unhealthy",
  HEALTHY_PROOF_MISSING: "healthy_proof_missing",
  HEALTHY_PROOF_MISMATCH: "healthy_proof_mismatch",
  MID_REQUEST_NO_REWRITE: "mid_request_cannot_modify_sent_request",
  SOURCE_CONTENT_MISMATCH: "source_content_mismatch",
  FORCE_SYSTEM_PROMPT: "force_system_prompt_present",
});

const RULE_ENFORCE_HINT =
  /(必须|不得|禁止|一律|只能|只走|先|勿|不要|立即|保持|保留|确认|避免|强制|铁律|红线|走|用|读|写|跑)|\b(?:must(?:\s+not)?|shall(?:\s+not)?|should\s+not|never|do\s+not|don['’]t|cannot|can['’]t|forbidden|prohibited)\b/iu;
// Only a comment that occupies the whole trimmed line is a block boundary;
// inline mentions of the marker syntax (e.g. prose or backticked examples)
// must never open or close a published block.
const MAGPIE_BEGIN_LINE = /^<!--\s*magpie:begin\b[^>]*-->$/u;
const MAGPIE_END_LINE = /^<!--\s*magpie:end\b[^>]*-->$/u;
const MAGPIE_MEMORY_ID = /(?:m_[a-z0-9_]+|mem:[a-z0-9_]+)/giu;
const REPO_RULES_BLOCK = /<repo-rules\b[^>]*>[\s\S]*?<\/repo-rules>/gu;
const REPO_FILE = /<file\s+path=(["'])(.*?)\1\s*>([\s\S]*?)<\/file>/gu;
const UTF8 = "utf8";

function sha256Hex(value) {
  return createHash("sha256").update(String(value ?? ""), UTF8).digest("hex");
}

function stableDigest(value) {
  return `sha256:${sha256Hex(value)}`;
}

function shortHash(value, length = 12) {
  return sha256Hex(value).slice(0, length);
}

function normalizeText(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim();
}

function normalizePath(value) {
  return String(value ?? "").trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
}

function basename(value) {
  const normalized = normalizePath(value);
  const at = normalized.lastIndexOf("/");
  return at === -1 ? normalized : normalized.slice(at + 1);
}

function normalizeScope(value) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  return [...new Set(raw.map((item) => String(item ?? "").trim().toLowerCase()).filter(Boolean))].sort();
}

function isKnownScope(scope) {
  return Array.isArray(scope) && scope.length > 0 && !scope.includes("unknown");
}

function sameScope(left, right) {
  const a = normalizeScope(left);
  const b = normalizeScope(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function stripFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(text);
  return match ? match[2].trim() : String(text ?? "").trim();
}

function normalizeSourceKind(kind) {
  const value = String(kind ?? "").trim().toLowerCase();
  if (value === "agents" || value === "agents_md" || value === "agents-md" || value === "agents.md") return "agents_md";
  if (value === "sticky" || value === "sticky_rules" || value === "sticky-rules") return "sticky_rules";
  if (value === "magpie" || value === "magpie_memory" || value === "magpie-memory" || value === "memory") return "magpie_memory";
  if (value === "ttsr") return "ttsr";
  return value || "unknown";
}

function splitLineRecords(content) {
  const lines = [];
  let pos = 0;
  while (pos < content.length) {
    const nl = content.indexOf("\n", pos);
    if (nl === -1) {
      lines.push({ text: content.slice(pos), start: pos, end: content.length, fullEnd: content.length });
      pos = content.length;
    } else {
      const cr = nl > pos && content[nl - 1] === "\r";
      const end = cr ? nl - 1 : nl;
      lines.push({ text: content.slice(pos, end), start: pos, end, fullEnd: nl + 1 });
      pos = nl + 1;
    }
  }
  if (content.length === 0) lines.push({ text: "", start: 0, end: 0, fullEnd: 0 });
  return lines;
}

// Line-accurate clause parser mirroring the observer's clause rules, plus the
// region (outside vs inside the published Magpie block) and exact byte spans
// needed to remove only the corresponding original body.
function parseSourceClauses(content, { enforceAgents = true, enforceMagpie = false } = {}) {
  const lines = splitLineRecords(content);
  const clauses = [];
  let section = "(preamble)";
  let current = null;
  let fenced = false;
  let inMagpie = false;

  const flush = () => {
    if (!current) return;
    const fullText = current.body.map((line) => line.trim()).join(" ").replace(/\s+/gu, " ").trim();
    const text = normalizeText(current.body[0] ?? "");
    const enforce = current.region === "magpie" ? enforceMagpie : enforceAgents;
    if (fullText.length >= 24 && (!enforce || RULE_ENFORCE_HINT.test(fullText))) {
      const first = lines[current.startLine];
      const last = lines[current.endLine];
      clauses.push({
        section: current.section,
        region: current.region,
        text,
        full_text: fullText,
        line: current.startLine + 1,
        end_line: current.endLine + 1,
        start: first.start,
        end: last.fullEnd,
        raw_text: content.slice(first.start, last.fullEnd).replace(/\r\n/gu, "\n"),
      });
    }
    current = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].text;
    const trimmed = line.trim();
    if (/^```/u.test(trimmed)) {
      flush();
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (MAGPIE_BEGIN_LINE.test(trimmed)) {
      flush();
      inMagpie = true;
      continue;
    }
    if (MAGPIE_END_LINE.test(trimmed)) {
      flush();
      inMagpie = false;
      continue;
    }
    const heading = /^#{2,4}\s+(.*)$/u.exec(line);
    if (heading) {
      flush();
      section = heading[1].trim();
      continue;
    }
    const bullet = /^\s*-\s+(.*)$/u.exec(line);
    if (bullet) {
      flush();
      current = {
        section,
        region: inMagpie ? "magpie" : "agents",
        startLine: index,
        endLine: index,
        body: [bullet[1].trim()],
      };
      continue;
    }
    if (!current) continue;
    if (trimmed === "" || !/^\s{2,}/u.test(line)) {
      flush();
      continue;
    }
    current.endLine = index;
    current.body.push(line.trim());
  }
  flush();
  return clauses;
}

function entryIdentity({ origin, sourceKind, sourcePath, layer, version }) {
  return `odr_${shortHash(`${origin}\n${sourceKind}\n${sourcePath}\n${layer}\n${version}`, 16)}`;
}

function makeEntry({
  id, origin, sourceKind, sourcePath, layer, scope, priority, version,
  text, rawText, line, endLine, start, end, inContextFile, deterministic = false,
  sticky = false, memoryIds = [], sourceDigest, memoryKind = null,
}) {
  const dedupId = entryIdentity({ origin, sourceKind, sourcePath, layer, version });
  return {
    id,
    dedup_id: dedupId,
    origin,
    source_kind: sourceKind,
    source_path: sourcePath,
    layer,
    scope,
    scope_raw: scope.join(","),
    priority,
    version,
    text,
    raw_text: rawText,
    line,
    end_line: endLine,
    span_start: start,
    span_end: end,
    in_context_file: inContextFile,
    deterministic,
    sticky,
    migratable: !deterministic && !sticky && inContextFile,
    memory_ids: memoryIds,
    kind: memoryKind,
    source_digest: sourceDigest,
  };
}

function sourceScope(source, fallback) {
  if (source.scope !== undefined) return normalizeScope(source.scope);
  if (source.scope_raw !== undefined) return normalizeScope(source.scope_raw);
  return normalizeScope(fallback);
}

function sourcePriority(source, kind) {
  const value = Number(source.priority);
  return Number.isFinite(value) ? value : (DEFAULT_PRIORITIES[kind] ?? 0);
}

function extractAgentsSourceEntries(source, host) {
  const sourceKindInput = normalizeSourceKind(source.kind ?? source.source_kind);
  if (sourceKindInput !== "agents_md" && sourceKindInput !== "sticky_rules") return [];
  const sourcePath = normalizePath(source.path ?? source.sourcePath ?? source.source_path);
  const content = typeof source.content === "string" ? source.content : null;
  if (!sourcePath || content === null) return [];
  const sticky = sourceKindInput === "sticky_rules" || source.sticky === true ||
    basename(sourcePath).toLowerCase() === "rules.md";
  const layer = typeof source.layer === "string" && source.layer ? source.layer : "unknown";
  const priority = sourcePriority(source, sticky ? "sticky_rules" : "agents_md");
  const scope = sourceScope(source, []);
  const sourceDigest = stableDigest(content);
  const pathKey = shortHash(`${sourcePath}|${layer}`, 8);
  const clauses = parseSourceClauses(content, { enforceAgents: true, enforceMagpie: false });
  const counts = { agents: 0, magpie: 0 };
  const entries = [];
  for (const clause of clauses) {
    const isMagpie = clause.region === "magpie";
    counts[isMagpie ? "magpie" : "agents"] += 1;
    const version = stableDigest(normalizeText(clause.full_text));
    const origin = isMagpie ? "magpie_published_block" : (sticky ? "sticky_rules" : "agents_file");
    const entryKind = isMagpie ? "magpie_memory" : (sticky ? "sticky_rules" : "agents_md");
    const ids = isMagpie
      ? [...clause.full_text.matchAll(MAGPIE_MEMORY_ID)].map((item) => item[0]).slice(0, 4)
      : [];
    const index = counts[isMagpie ? "magpie" : "agents"];
    const id = isMagpie
      ? `mem.pub.${pathKey}.r${index}`
      : sticky
        ? `sticky.${pathKey}.r${index}`
        : `agents.${layer}.${pathKey}.r${index}`;
    entries.push(makeEntry({
      id,
      origin,
      sourceKind: entryKind,
      sourcePath,
      layer,
      scope,
      priority: isMagpie ? DEFAULT_PRIORITIES.magpie_memory : priority,
      version,
      text: clause.text,
      rawText: clause.raw_text,
      line: clause.line,
      endLine: clause.end_line,
      start: clause.start,
      end: clause.end,
      inContextFile: true,
      deterministic: false,
      sticky: !isMagpie && sticky,
      memoryIds: ids,
      sourceDigest,
    }));
  }
  return entries;
}

const PUBLISHED_KIND_LABEL = /^\s*(?:\*\*)?(about\s+the\s+user|preferences?|rules?|procedures?|facts?|profile|关于用户|偏好|规则|流程|事实|用户事实)(?:\*\*)?\s*[:：]\s*$/iu;

function normalizePublishedKindLabel(label) {
  const value = String(label ?? "").trim().toLowerCase();
  if (/^(?:rules?|规则)$/u.test(value)) return "rule";
  if (/^(?:procedures?|流程)$/u.test(value)) return "procedure";
  if (/^(?:preferences?|偏好)$/u.test(value)) return "preference";
  if (/^(?:about\s+the\s+user|facts?|profile|关于用户|事实|用户事实)$/u.test(value)) return "fact";
  return null;
}

function publishedKindByLine(content) {
  const kinds = new Map();
  const lines = splitLineRecords(content);
  let fenced = false;
  let inMagpie = false;
  let currentKind = null;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].text.trim();
    if (/^```/u.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (MAGPIE_BEGIN_LINE.test(trimmed)) {
      inMagpie = true;
      currentKind = null;
      continue;
    }
    if (MAGPIE_END_LINE.test(trimmed)) {
      inMagpie = false;
      currentKind = null;
      continue;
    }
    if (!inMagpie) continue;
    const label = PUBLISHED_KIND_LABEL.exec(trimmed);
    if (label) {
      currentKind = normalizePublishedKindLabel(label[1]);
      continue;
    }
    if (trimmed) kinds.set(index + 1, currentKind ?? "rule");
  }
  return kinds;
}

export function extractMagpiePublishedContextEntries({
  content,
  path = "AGENTS.md",
  layer = "unknown",
  host = "unknown",
  scope = undefined,
  priority = undefined,
} = {}) {
  if (typeof content !== "string" || !content.trim()) return [];
  const entries = extractAgentsSourceEntries({
    kind: "agents_md",
    path: String(path || "AGENTS.md"),
    content,
    layer: typeof layer === "string" && layer ? layer : "unknown",
    ...(scope !== undefined ? { scope } : {}),
    ...(priority !== undefined ? { priority } : {}),
  }, host);
  const kinds = publishedKindByLine(content);
  return entries
    .filter((entry) => entry.origin === "magpie_published_block")
    .map((entry) => ({
      ...entry,
      kind: entry.kind ?? kinds.get(entry.line) ?? "rule",
    }));
}

// Blank only the published Magpie block (and its marker lines) while keeping
// the line count stable so outside AGENTS/Magpie clauses retain line numbers.
export function stripMagpiePublishedBlocks(content) {
  const source = String(content ?? "");
  if (!source) return "";
  const lines = splitLineRecords(source);
  const output = [];
  let fenced = false;
  let inMagpie = false;
  for (const line of lines) {
    const trimmed = line.text.trim();
    if (/^```/u.test(trimmed)) {
      fenced = !fenced;
      output.push(inMagpie ? "" : line.text);
      continue;
    }
    if (!fenced && MAGPIE_BEGIN_LINE.test(trimmed)) {
      inMagpie = true;
      output.push("");
      continue;
    }
    if (!fenced && MAGPIE_END_LINE.test(trimmed)) {
      inMagpie = false;
      output.push("");
      continue;
    }
    output.push(inMagpie ? "" : line.text);
  }
  return output.join("\n");
}

function extractTtsrSourceEntries(source, host) {
  const sourcePath = normalizePath(source.path ?? source.sourcePath ?? source.source_path);
  const content = typeof source.content === "string" ? source.content : null;
  if (!sourcePath || content === null) return [];
  const text = stripFrontmatter(content);
  if (!text) return [];
  const layer = typeof source.layer === "string" && source.layer ? source.layer : "unknown";
  const priority = sourcePriority(source, "ttsr");
  const scope = sourceScope(source, []);
  const version = typeof source.version === "string" && source.version
    ? source.version
    : stableDigest(normalizeText(text));
  const id = typeof source.id === "string" && source.id
    ? source.id
    : `ttsr.${basename(sourcePath).replace(/\.md$/u, "")}`;
  return [makeEntry({
    id,
    origin: "ttsr_rule",
    sourceKind: "ttsr",
    sourcePath,
    layer,
    scope,
    priority,
    version,
    text,
    rawText: content,
    line: 1,
    endLine: splitLineRecords(content).length,
    start: 0,
    end: content.length,
    inContextFile: false,
    deterministic: true,
    sticky: false,
    sourceDigest: stableDigest(content),
  })];
}

function extractSingleMemorySourceEntries(source) {
  const sourcePath = normalizePath(source.path ?? source.sourcePath ?? source.source_path);
  const content = typeof source.content === "string" ? source.content : null;
  if (!sourcePath || content === null) return [];
  const text = content.trim();
  if (!text) return [];
  const layer = typeof source.layer === "string" && source.layer ? source.layer : "unknown";
  const version = typeof source.version === "string" && source.version
    ? source.version
    : stableDigest(normalizeText(text));
  return [makeEntry({
    id: typeof source.id === "string" && source.id ? source.id : `mem.src.${shortHash(sourcePath, 10)}`,
    origin: "magpie_source_object",
    sourceKind: "magpie_memory",
    sourcePath,
    layer,
    scope: sourceScope(source, []),
    priority: sourcePriority(source, "magpie_memory"),
    version,
    text,
    rawText: content,
    line: 1,
    endLine: splitLineRecords(content).length,
    start: 0,
    end: content.length,
    inContextFile: source.inContextFile === true,
    deterministic: false,
    sticky: false,
    sourceDigest: stableDigest(content),
  })];
}

function memoryRecordEntries(memoryRecords) {
  const entries = [];
  for (const record of Array.isArray(memoryRecords) ? memoryRecords : []) {
    if (!record || typeof record.id !== "string" || typeof record.text !== "string" || !record.text.trim()) continue;
    const text = record.text.trim();
    const version = typeof record.version === "string" && record.version
      ? record.version
      : stableDigest(normalizeText(text));
    const rawPath = record.sourcePath ?? record.source_path ?? record.path ?? `magpie:memory/${record.id}`;
    const sourcePath = normalizePath(rawPath);
    const scope = normalizeScope(record.scope);
    const layer = typeof record.layer === "string" && record.layer ? record.layer : "unknown";
    entries.push(makeEntry({
      id: `mem.${record.id}`,
      origin: "magpie_official_memory",
      sourceKind: "magpie_memory",
      sourcePath,
      layer,
      scope,
      priority: Number.isFinite(Number(record.priority)) ? Number(record.priority) : DEFAULT_PRIORITIES.magpie_memory,
      version,
      text,
      rawText: record.text,
      line: 1,
      endLine: splitLineRecords(record.text).length,
      start: 0,
      end: record.text.length,
      inContextFile: false,
      deterministic: false,
      sticky: false,
      memoryIds: [record.id],
      sourceDigest: stableDigest(record.text),
      memoryKind: typeof record.kind === "string" ? record.kind : null,
    }));
  }
  return entries;
}

function extractSourceEntries(source, host) {
  if (!source || typeof source !== "object") return [];
  const kind = normalizeSourceKind(source.kind ?? source.source_kind);
  if (kind === "ttsr") return extractTtsrSourceEntries(source, host);
  if (kind === "magpie_memory") return extractSingleMemorySourceEntries(source);
  if (kind === "agents_md" || kind === "sticky_rules") return extractAgentsSourceEntries(source, host);
  return [];
}

function sourceSummary(source) {
  if (!source || typeof source !== "object") return null;
  const kind = normalizeSourceKind(source.kind ?? source.source_kind);
  const path = normalizePath(source.path ?? source.sourcePath ?? source.source_path);
  if (!path || typeof source.content !== "string") return null;
  const scope = sourceScope(source, []);
  return {
    source_kind: kind,
    source_path: path,
    layer: typeof source.layer === "string" && source.layer ? source.layer : "unknown",
    priority: sourcePriority(source, kind),
    scope,
    source_digest: stableDigest(source.content),
  };
}

/**
 * Return every parser occurrence before dedup. Callers that rely on exact
 * one-span removal (rather than the deduped planning view) must inspect this
 * list because whitespace-normalized duplicate clauses share one dedup_id.
 */
export function collectOnDemandSourceEntries({
  host = "unknown",
  sources = [],
  memoryRecords = [],
} = {}) {
  const entries = [];
  for (const source of Array.isArray(sources) ? sources : []) {
    entries.push(...extractSourceEntries(source, host));
  }
  entries.push(...memoryRecordEntries(memoryRecords));
  return entries;
}

/**
 * Build the three-source catalog from explicit host sources and official
 * Magpie memory records. No filesystem or cwd discovery is performed here.
 */
export function buildOnDemandRuleIndex({
  host = "unknown",
  sources = [],
  memoryRecords = [],
} = {}) {
  const summaries = [];
  for (const source of Array.isArray(sources) ? sources : []) {
    const summary = sourceSummary(source);
    if (summary) summaries.push(summary);
  }
  const entries = collectOnDemandSourceEntries({ host, sources, memoryRecords });
  const seen = new Set();
  const deduped = [];
  for (const entry of entries) {
    if (seen.has(entry.dedup_id)) continue;
    seen.add(entry.dedup_id);
    deduped.push(entry);
  }
  return {
    schema_version: ON_DEMAND_SCHEMA_VERSION,
    host,
    entries: deduped,
    sources: summaries,
  };
}

function normalizeConfig(config) {
  if (Array.isArray(config)) return config.filter((item) => item && typeof item === "object");
  if (config && Array.isArray(config.rules)) return config.rules.filter((item) => item && typeof item === "object");
  return [];
}

function matchConfig(entry, configList) {
  let sawPath = false;
  for (const item of configList) {
    const itemPath = item.sourcePath ?? item.source_path ?? item.path;
    const itemDedup = item.dedupId ?? item.dedup_id ?? item.ruleKey;
    const itemVersion = item.version ?? item.contentVersion;
    if (!itemPath && !itemDedup) continue;
    if (itemPath && normalizePath(itemPath) !== entry.source_path) continue;
    if (!itemPath && itemDedup && itemDedup !== entry.dedup_id) continue;
    sawPath = true;
    if (itemDedup && itemDedup !== entry.dedup_id) continue;
    if (itemVersion && itemVersion !== entry.version) continue;
    if (item.enabled === false) return { matched: false, disabled: true, sawPath: true };
    return { matched: true, disabled: false, sawPath: true, item };
  }
  return { matched: false, disabled: false, sawPath };
}

function proofVersion(proof) {
  return proof?.version ?? proof?.contentVersion ?? proof?.ruleVersion ?? null;
}

function proofDedup(proof) {
  return proof?.dedupId ?? proof?.dedup_id ?? proof?.ruleKey ?? null;
}

function proofPath(proof) {
  return proof?.sourcePath ?? proof?.source_path ?? proof?.path ?? null;
}

function proofIsHealthy(proof) {
  if (!proof || typeof proof !== "object") return false;
  if (proof.healthy === true) return proof.status !== "unhealthy";
  return proof.status === "healthy";
}

function proofMatchesRule(proof, entry, effectiveScope) {
  if (!proofIsHealthy(proof)) return false;
  const version = proofVersion(proof);
  const dedup = proofDedup(proof);
  const path = proofPath(proof);
  // A proof is bound to the exact source path, content version, dedup
  // identity, and complete effective scope. Dedup alone must never
  // authorize content from a different source in the same batch.
  if (typeof version !== "string" || !version || version !== entry.version) return false;
  if (!path || normalizePath(path) !== entry.source_path) return false;
  if (typeof dedup !== "string" || !dedup) return false;
  if (dedup !== entry.dedup_id) return false;
  const rawScope = proof.scope ?? proof.scope_raw;
  if (rawScope === undefined || rawScope === null) return false;
  const scope = normalizeScope(rawScope);
  if (!isKnownScope(scope) || !sameScope(scope, effectiveScope)) return false;
  return true;
}

function identityMatchesAny(proof, entry) {
  if (!proof || typeof proof !== "object") return false;
  const dedup = proofDedup(proof);
  if (dedup) return dedup === entry.dedup_id;
  const path = proofPath(proof);
  return Boolean(path) && normalizePath(path) === entry.source_path &&
    (proofVersion(proof) === null || proofVersion(proof) === entry.version);
}

function makeDegradedCheck(degraded) {
  if (!degraded) return () => false;
  if (degraded instanceof Map || degraded instanceof Set) {
    return (dedupId) => degraded.has(dedupId) || degraded.has("*");
  }
  if (Array.isArray(degraded)) return (dedupId) => degraded.includes(dedupId) || degraded.includes("*");
  if (typeof degraded === "object") {
    return (dedupId) => Boolean(degraded[dedupId] ?? degraded["*"]);
  }
  return () => false;
}

function decisionBase(entry) {
  return {
    rule_id: entry.id,
    dedup_id: entry.dedup_id,
    source_kind: entry.source_kind,
    source_path: entry.source_path,
    layer: entry.layer,
    scope: entry.scope,
    priority: entry.priority,
    version: entry.version,
    in_context_file: entry.in_context_file,
    deterministic: entry.deterministic,
    sticky: entry.sticky,
  };
}

/**
 * Pre-send plan. Default phase is "pre_send". Calling with phase "mid_request"
 * documents that an already-sent request cannot be rewritten: every decision
 * is preserved and no migrated set is produced.
 */
export function planOnDemandRules({
  host = "unknown",
  sources = [],
  memoryRecords = [],
  migrationConfig = [],
  semanticProofs = [],
  degraded = null,
  requestId = null,
  phase = "pre_send",
  now = Date.now,
  entries: providedEntries = null,
} = {}) {
  const index = Array.isArray(providedEntries)
    ? { entries: providedEntries }
    : buildOnDemandRuleIndex({ host, sources, memoryRecords });
  const configList = normalizeConfig(migrationConfig);
  const proofs = Array.isArray(semanticProofs) ? semanticProofs : [];
  const isDegraded = makeDegradedCheck(degraded);
  const at = typeof now === "function" ? now() : now;
  const events = [];
  const decisions = [];

  if (phase !== "pre_send") {
    for (const entry of index.entries) {
      const base = decisionBase(entry);
      decisions.push({
        ...base,
        decision: "preserved",
        reason: DECISION_REASONS.MID_REQUEST_NO_REWRITE,
      });
      events.push({
        schema_version: ON_DEMAND_SCHEMA_VERSION,
        event: "on_demand_rule_decision",
        at,
        request_id: requestId,
        phase,
        host,
        ...base,
        decision: "preserved",
        reason: DECISION_REASONS.MID_REQUEST_NO_REWRITE,
      });
    }
    const plan = {
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      host,
      request_id: requestId,
      phase,
      entries: index.entries,
      decisions,
      migrated: [],
      preserved: decisions.map((item) => item.dedup_id),
      events,
    };
    return plan;
  }

  for (const entry of index.entries) {
    let decision = "preserved";
    let reason = DECISION_REASONS.NOT_CONFIGURED;
    let effectiveScope = entry.scope;

    if (entry.deterministic || entry.source_kind === "ttsr") {
      reason = DECISION_REASONS.DETERMINISTIC_TTSR;
    } else if (entry.sticky) {
      reason = DECISION_REASONS.STICKY_RULE;
    } else if (!entry.in_context_file) {
      reason = DECISION_REASONS.NOT_IN_CONTEXT_FILE;
    } else {
      const match = matchConfig(entry, configList);
      if (!match.matched) {
        reason = match.disabled
          ? DECISION_REASONS.DISABLED
          : match.sawPath
            ? DECISION_REASONS.CONFIG_MISMATCH
            : DECISION_REASONS.NOT_CONFIGURED;
      } else {
        effectiveScope = match.item.scope !== undefined
          ? normalizeScope(match.item.scope)
          : entry.scope;
        if (!isKnownScope(effectiveScope)) {
          reason = DECISION_REASONS.SCOPE_UNKNOWN;
        } else if (isDegraded(entry.dedup_id)) {
          reason = DECISION_REASONS.SEMANTIC_UNHEALTHY;
        } else if (!proofs.some((proof) => proofMatchesRule(proof, entry, effectiveScope))) {
          const related = proofs.some((proof) => identityMatchesAny(proof, entry));
          reason = related
            ? DECISION_REASONS.HEALTHY_PROOF_MISMATCH
            : DECISION_REASONS.HEALTHY_PROOF_MISSING;
        } else {
          decision = "migrated";
          reason = DECISION_REASONS.MIGRATED;
        }
      }
    }

    const base = decisionBase(entry);
    const row = {
      ...base,
      effective_scope: effectiveScope,
      decision,
      reason,
    };
    decisions.push(row);
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_rule_decision",
      at,
      request_id: requestId,
      phase,
      host,
      ...base,
      effective_scope: effectiveScope,
      decision,
      reason,
    });
  }

  const migrated = decisions.filter((item) => item.decision === "migrated").map((item) => item.dedup_id);
  const preserved = decisions.filter((item) => item.decision !== "migrated").map((item) => item.dedup_id);
  events.push({
    schema_version: ON_DEMAND_SCHEMA_VERSION,
    event: "on_demand_plan",
    at,
    request_id: requestId,
    phase,
    host,
    entry_count: index.entries.length,
    migrated_count: migrated.length,
    preserved_count: preserved.length,
    migrated_dedup_ids: migrated,
  });
  return {
    schema_version: ON_DEMAND_SCHEMA_VERSION,
    host,
    request_id: requestId,
    phase,
    entries: index.entries,
    decisions,
    migrated,
    preserved,
    events,
  };
}

function transformSourceContent(source, migratedDedupIds, host, spanReplacements = null) {
  const entries = extractSourceEntries(source, host);
  const spans = entries
    .filter((entry) => migratedDedupIds.has(entry.dedup_id) &&
      entry.in_context_file &&
      entry.source_kind !== "ttsr" &&
      !entry.sticky)
    .map((entry) => ({ start: entry.span_start, end: entry.span_end, dedup_id: entry.dedup_id }))
    .sort((left, right) => right.start - left.start);
  if (spans.length === 0) return { content: source.content, changed: false, removed: [] };
  let output = source.content;
  const removed = [];
  let previousStart = Infinity;
  for (const span of spans) {
    if (span.end > previousStart) continue; // do not overlap spans; fail safe on malformed input
    const replacement = spanReplacements && typeof spanReplacements.get === "function"
      ? (spanReplacements.get(span.dedup_id) ?? "")
      : "";
    output = output.slice(0, span.start) + replacement + output.slice(span.end);
    previousStart = span.start;
    removed.push(span.dedup_id);
  }
  return { content: output, changed: output !== source.content, removed };
}

function applicableSource(source, host) {
  if (!source || typeof source !== "object" || typeof source.content !== "string") return false;
  const kind = normalizeSourceKind(source.kind ?? source.source_kind);
  return (kind === "agents_md" || kind === "sticky_rules") && Boolean(normalizePath(source.path ?? source.sourcePath ?? source.source_path));
}

function findSourceForBlock(sources, host, normalizedPath, innerContent) {
  const candidates = sources.filter((source) =>
    applicableSource(source, host) &&
    normalizePath(source.path ?? source.sourcePath ?? source.source_path) === normalizedPath);
  if (candidates.length === 0) return { source: null, reason: "source_not_provided" };
  const exact = candidates.find((source) => source.content === innerContent);
  if (exact) return { source: exact, payload: innerContent, prefix: "", suffix: "", reason: null };
  for (const source of candidates) {
    const variants = [
      ["\n", ""],
      ["", "\n"],
      ["\n", "\n"],
      ["\r\n", ""],
      ["", "\r\n"],
      ["\r\n", "\r\n"],
    ];
    for (const [prefix, suffix] of variants) {
      if (innerContent === prefix + source.content + suffix) {
        return { source, payload: source.content, prefix, suffix, reason: null };
      }
    }
  }
  return { source: null, reason: DECISION_REASONS.SOURCE_CONTENT_MISMATCH };
}

function migratedIdsForPath(plan, normalizedPath) {
  const ids = new Set(Array.isArray(plan.migrated) ? plan.migrated : []);
  if (ids.size === 0) return ids;
  const relevant = new Set();
  for (const entry of Array.isArray(plan.entries) ? plan.entries : []) {
    if (entry.source_path === normalizedPath && ids.has(entry.dedup_id)) relevant.add(entry.dedup_id);
  }
  return relevant;
}

/**
 * OMP contract: transform only `<file path="...">` payloads inside
 * `<repo-rules>` blocks, and only when the explicit source object's path and
 * content match the payload exactly. Returns a new string; never mutates input.
 */
export function transformOmpSystemPrompt({
  systemPrompt,
  plan,
  sources = [],
  requestId = null,
  spanReplacements = null,
} = {}) {
  const events = [];
  const requestKey = requestId ?? plan?.request_id ?? null;
  const unchanged = () => ({
    systemPrompt,
    changed: false,
    events,
    plan,
  });
  if (typeof systemPrompt !== "string" || !plan || !Array.isArray(plan.decisions)) {
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform",
      host: "omp",
      request_id: requestKey,
      phase: plan?.phase ?? "unknown",
      changed: false,
      reason: "invalid_input",
    });
    return unchanged();
  }
  if (plan.phase !== "pre_send") {
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform",
      host: "omp",
      request_id: requestKey,
      phase: plan.phase,
      changed: false,
      reason: DECISION_REASONS.MID_REQUEST_NO_REWRITE,
    });
    return unchanged();
  }
  const migrated = new Set(Array.isArray(plan.migrated) ? plan.migrated : []);
  if (migrated.size === 0) {
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform",
      host: "omp",
      request_id: requestKey,
      phase: plan.phase,
      changed: false,
      reason: "no_migrated_rules",
    });
    return unchanged();
  }

  let matchedFiles = 0;
  let transformedFiles = 0;
  let sawRepoRules = false;
  const out = systemPrompt.replace(REPO_RULES_BLOCK, (block) => {
    sawRepoRules = true;
    return block.replace(REPO_FILE, (fileMatch, _quote, rawPath, innerContent) => {
      matchedFiles += 1;
      const normalizedPath = normalizePath(rawPath);
      const ids = migratedIdsForPath(plan, normalizedPath);
      if (ids.size === 0) return fileMatch;
      const found = findSourceForBlock(sources, "omp", normalizedPath, innerContent);
      if (!found.source) {
        events.push({
          schema_version: ON_DEMAND_SCHEMA_VERSION,
          event: "on_demand_transform_file",
          host: "omp",
          request_id: requestKey,
          phase: plan.phase,
          source_path: normalizedPath,
          changed: false,
          reason: found.reason,
        });
        return fileMatch;
      }
      const transformed = transformSourceContent(found.source, ids, "omp", spanReplacements);
      if (!transformed.changed) {
        events.push({
          schema_version: ON_DEMAND_SCHEMA_VERSION,
          event: "on_demand_transform_file",
          host: "omp",
          request_id: requestKey,
          phase: plan.phase,
          source_path: normalizedPath,
          changed: false,
          reason: "no_matching_clause",
        });
        return fileMatch;
      }
      transformedFiles += 1;
      const closeTag = "</file>";
      const openTagLength = fileMatch.length - innerContent.length - closeTag.length;
      const openTag = fileMatch.slice(0, openTagLength);
      events.push({
        schema_version: ON_DEMAND_SCHEMA_VERSION,
        event: "on_demand_transform_file",
        host: "omp",
        request_id: requestKey,
        phase: plan.phase,
        source_path: normalizedPath,
        changed: true,
        removed_dedup_ids: transformed.removed,
        reason: "migrated_clauses_removed",
      });
      return `${openTag}${found.prefix}${transformed.content}${found.suffix}${closeTag}`;
    });
  });

  if (!sawRepoRules) {
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform",
      host: "omp",
      request_id: requestKey,
      phase: plan.phase,
      changed: false,
      reason: "repo_rules_missing",
    });
    return unchanged();
  }
  events.push({
    schema_version: ON_DEMAND_SCHEMA_VERSION,
    event: "on_demand_transform",
    host: "omp",
    request_id: requestKey,
    phase: plan.phase,
    changed: out !== systemPrompt,
    matched_files: matchedFiles,
    transformed_files: transformedFiles,
  });
  return {
    systemPrompt: out,
    changed: out !== systemPrompt,
    events,
    plan,
  };
}

function sourceCandidatesByPath(sources, host) {
  const map = new Map();
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!applicableSource(source, host)) continue;
    const path = normalizePath(source.path ?? source.sourcePath ?? source.source_path);
    const list = map.get(path) ?? [];
    list.push(source);
    map.set(path, list);
  }
  return map;
}

/**
 * Pi contract: transform `systemPromptOptions.contextFiles` entries only.
 * Returns a shallow-cloned options object with a new `contextFiles` array only
 * when at least one entry changed. `forceSystemPrompt` means Pi will not build
 * the prompt from context files, so leave options entirely unchanged.
 */
export function transformPiSystemPromptOptions({
  systemPromptOptions,
  plan,
  sources = [],
  requestId = null,
  spanReplacements = null,
} = {}) {
  const events = [];
  const requestKey = requestId ?? plan?.request_id ?? null;
  const unchanged = () => ({
    systemPromptOptions,
    changed: false,
    events,
    plan,
  });
  if (!systemPromptOptions || typeof systemPromptOptions !== "object" || !plan || !Array.isArray(plan.decisions)) {
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform",
      host: "pi",
      request_id: requestKey,
      phase: plan?.phase ?? "unknown",
      changed: false,
      reason: "invalid_input",
    });
    return unchanged();
  }
  if (plan.phase !== "pre_send") {
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform",
      host: "pi",
      request_id: requestKey,
      phase: plan.phase,
      changed: false,
      reason: DECISION_REASONS.MID_REQUEST_NO_REWRITE,
    });
    return unchanged();
  }
  if (typeof systemPromptOptions.forceSystemPrompt === "string") {
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform",
      host: "pi",
      request_id: requestKey,
      phase: plan.phase,
      changed: false,
      reason: DECISION_REASONS.FORCE_SYSTEM_PROMPT,
    });
    return unchanged();
  }
  if (!Array.isArray(systemPromptOptions.contextFiles)) {
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform",
      host: "pi",
      request_id: requestKey,
      phase: plan.phase,
      changed: false,
      reason: "context_files_missing",
    });
    return unchanged();
  }
  const migrated = new Set(Array.isArray(plan.migrated) ? plan.migrated : []);
  if (migrated.size === 0) {
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform",
      host: "pi",
      request_id: requestKey,
      phase: plan.phase,
      changed: false,
      reason: "no_migrated_rules",
    });
    return unchanged();
  }
  const byPath = sourceCandidatesByPath(sources, "pi");
  let transformedFiles = 0;
  const nextFiles = systemPromptOptions.contextFiles.map((file) => {
    if (!file || typeof file !== "object" || typeof file.path !== "string" || typeof file.content !== "string") {
      return file;
    }
    const normalizedPath = normalizePath(file.path);
    const ids = migratedIdsForPath(plan, normalizedPath);
    if (ids.size === 0) return file;
    const candidates = byPath.get(normalizedPath) ?? [];
    if (candidates.length === 0) {
      events.push({
        schema_version: ON_DEMAND_SCHEMA_VERSION,
        event: "on_demand_transform_file",
        host: "pi",
        request_id: requestKey,
        phase: plan.phase,
        source_path: normalizedPath,
        changed: false,
        reason: "source_not_provided",
      });
      return file;
    }
    const source = candidates.find((item) => item.content === file.content);
    if (!source) {
      events.push({
        schema_version: ON_DEMAND_SCHEMA_VERSION,
        event: "on_demand_transform_file",
        host: "pi",
        request_id: requestKey,
        phase: plan.phase,
        source_path: normalizedPath,
        changed: false,
        reason: DECISION_REASONS.SOURCE_CONTENT_MISMATCH,
      });
      return file;
    }
    const transformed = transformSourceContent(source, ids, "pi", spanReplacements);
    if (!transformed.changed) return file;
    transformedFiles += 1;
    events.push({
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_transform_file",
      host: "pi",
      request_id: requestKey,
      phase: plan.phase,
      source_path: normalizedPath,
      changed: true,
      removed_dedup_ids: transformed.removed,
      reason: "migrated_clauses_removed",
    });
    return { ...file, content: transformed.content };
  });
  const changed = transformedFiles > 0;
  events.push({
    schema_version: ON_DEMAND_SCHEMA_VERSION,
    event: "on_demand_transform",
    host: "pi",
    request_id: requestKey,
    phase: plan.phase,
    changed,
    transformed_files: transformedFiles,
  });
  if (!changed) return unchanged();
  return {
    systemPromptOptions: { ...systemPromptOptions, contextFiles: nextFiles },
    changed: true,
    events,
    plan,
  };
}

/**
 * Reminder retry helper: return original text only for hits marked verified
 * whose dedup identity and content version match a known rule entry. It does
 * not schedule/retry anything; the caller remains responsible for one retry.
 */
export function buildVerifiedReminder({ hits = [], entries = [] } = {}) {
  const byDedup = new Map();
  const byId = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.dedup_id) byDedup.set(entry.dedup_id, entry);
    if (entry.id) byId.set(entry.id, entry);
  }
  const selected = [];
  const seen = new Set();
  for (const hit of Array.isArray(hits) ? hits : []) {
    if (!hit || hit.verified !== true) continue;
    const dedup = hit.dedupId ?? hit.dedup_id ?? hit.ruleKey;
    const id = hit.id ?? hit.ruleId ?? hit.rule_id;
    const entry = (dedup && byDedup.get(dedup)) || (id && byId.get(id)) || null;
    if (!entry) continue;
    if (typeof hit.version !== "string" || hit.version !== entry.version) continue;
    if (hit.sourcePath !== undefined && normalizePath(hit.sourcePath) !== entry.source_path) continue;
    if (hit.scope !== undefined) {
      const scope = normalizeScope(hit.scope);
      if (!isKnownScope(scope) || !sameScope(scope, entry.scope)) continue;
    }
    if (seen.has(entry.dedup_id)) continue;
    seen.add(entry.dedup_id);
    selected.push(entry);
  }
  if (selected.length === 0) return null;
  return {
    rule_ids: selected.map((entry) => entry.id),
    dedup_ids: selected.map((entry) => entry.dedup_id),
    versions: selected.map((entry) => entry.version),
    text: selected.map((entry) => entry.text).join("\n\n"),
  };
}

/**
 * Stateful facade for adapters. It keeps only health/degradation state in
 * memory, emits body-free audit events, and delegates all transformation to
 * the pure exported functions above.
 */
export class OnDemandRuleController {
  constructor({
    host = "unknown",
    migrationConfig = [],
    semanticProofs = [],
    onEvent = null,
    now = () => Date.now(),
  } = {}) {
    this.host = host;
    this.migrationConfig = normalizeConfig(migrationConfig);
    this.semanticProofs = Array.isArray(semanticProofs) ? [...semanticProofs] : [];
    this.degraded = new Map();
    this.onEvent = typeof onEvent === "function" ? onEvent : null;
    this.now = typeof now === "function" ? now : () => now;
    this.lastPlan = null;
    this.lastEntries = [];
  }

  #emit(events) {
    if (!this.onEvent) return;
    for (const event of Array.isArray(events) ? events : []) this.onEvent(event);
  }

  installSemanticProofs(proofs = []) {
    for (const proof of Array.isArray(proofs) ? proofs : []) this.noteSemanticHealthy(proof);
  }

  plan({
    sources = [],
    memoryRecords = [],
    semanticProofs = [],
    requestId = null,
    phase = "pre_send",
  } = {}) {
    const proofs = [...this.semanticProofs, ...(Array.isArray(semanticProofs) ? semanticProofs : [])];
    const plan = planOnDemandRules({
      host: this.host,
      sources,
      memoryRecords,
      migrationConfig: this.migrationConfig,
      semanticProofs: proofs,
      degraded: this.degraded,
      requestId,
      phase,
      now: this.now,
    });
    this.lastPlan = plan;
    this.lastEntries = plan.entries;
    this.#emit(plan.events);
    return plan;
  }

  transformOmpSystemPrompt({ systemPrompt, sources = [], memoryRecords = [], requestId = null } = {}) {
    const plan = this.plan({ sources, memoryRecords, requestId, phase: "pre_send" });
    const result = transformOmpSystemPrompt({ systemPrompt, plan, sources, requestId });
    this.#emit(result.events);
    return {
      ...result,
      plan,
      events: [...plan.events, ...result.events],
    };
  }

  transformPiSystemPromptOptions({ systemPromptOptions, sources = [], memoryRecords = [], requestId = null } = {}) {
    const plan = this.plan({ sources, memoryRecords, requestId, phase: "pre_send" });
    const result = transformPiSystemPromptOptions({ systemPromptOptions, plan, sources, requestId });
    this.#emit(result.events);
    return {
      ...result,
      plan,
      events: [...plan.events, ...result.events],
    };
  }

  /**
   * Record a mid-request failure. The request is already sent; this method
   * never rewrites it and never retries. It marks matching rule versions
   * degraded so subsequent pre-send plans keep the original bodies.
   */
  noteMidRequestFailure({
    requestId = null,
    dedupId = null,
    dedup_id = null,
    dedupIds = [],
    ruleId = null,
    rule_id = null,
    sourcePath = null,
    source_path = null,
    version = null,
    affectsAll = false,
    reason = "semantic_failure",
  } = {}) {
    const ids = new Set();
    for (const value of [...(Array.isArray(dedupIds) ? dedupIds : []), dedupId, dedup_id]) {
      if (typeof value === "string" && value) ids.add(value);
    }
    const wantedRuleId = ruleId ?? rule_id;
    const wantedPath = sourcePath ?? source_path;
    const entries = Array.isArray(this.lastEntries) ? this.lastEntries : [];
    if (wantedRuleId) {
      for (const entry of entries) if (entry.id === wantedRuleId) ids.add(entry.dedup_id);
    }
    if (wantedPath) {
      for (const entry of entries) {
        if (entry.source_path === normalizePath(wantedPath) &&
            (version === null || version === undefined || entry.version === version)) {
          ids.add(entry.dedup_id);
        }
      }
    }
    if (affectsAll || (ids.size === 0 && !wantedRuleId && !wantedPath)) {
      const targets = entries.filter((entry) => entry.in_context_file && !entry.deterministic && !entry.sticky);
      if (targets.length > 0) for (const entry of targets) ids.add(entry.dedup_id);
      else ids.add("*");
    }
    const at = this.now();
    const events = [];
    for (const id of ids) {
      this.degraded.set(id, { reason, request_id: requestId, at });
      events.push({
        schema_version: ON_DEMAND_SCHEMA_VERSION,
        event: "on_demand_mid_request_degraded",
        at,
        request_id: requestId,
        dedup_id: id,
        reason,
        phase: "mid_request",
        already_sent: true,
        request_changed: false,
      });
    }
    this.#emit(events);
    return {
      accepted: ids.size > 0,
      degraded: [...ids],
      phase: "mid_request",
      already_sent: true,
      request_changed: false,
      events,
    };
  }

  /**
   * Confirm real semantic-chain health for one exact content version. If a
   * known entry exists, the version and scope must match it. A wrong version
   * is rejected and leaves the rule degraded.
   */
  noteSemanticHealthy(proof = {}) {
    const dedup = proofDedup(proof);
    const version = proofVersion(proof);
    const sourcePath = proofPath(proof);
    const scope = normalizeScope(proof.scope ?? proof.scope_raw);
    const at = this.now();
    const reject = (reason) => {
      const events = [{
        schema_version: ON_DEMAND_SCHEMA_VERSION,
        event: "on_demand_healthy_rejected",
        at,
        request_id: proof.requestId ?? proof.request_id ?? null,
        dedup_id: dedup,
        version,
        reason,
      }];
      this.#emit(events);
      return { accepted: false, reason, events };
    };
    if (!proof || typeof proof !== "object") return reject("invalid_proof");
    if (!proofIsHealthy(proof)) return reject("proof_not_healthy");
    if (typeof dedup !== "string" || !dedup) return reject("dedup_id_missing");
    if (typeof version !== "string" || !version) return reject("version_missing");
    if (typeof sourcePath !== "string" || !sourcePath) return reject("source_path_missing");
    if (!isKnownScope(scope)) return reject("scope_unknown");
    const known = (Array.isArray(this.lastEntries) ? this.lastEntries : [])
      .find((entry) => entry.dedup_id === dedup);
    if (known) {
      if (normalizePath(sourcePath) !== known.source_path) return reject("source_path_mismatch");
      if (known.version !== version) return reject("content_version_mismatch");
      if (!sameScope(scope, known.scope)) {
        // A live configuration scope may narrow/declare scope; only accept if
        // the proof matches a configured scope for the same identity.
        const config = matchConfig(known, this.migrationConfig);
        const effective = config.matched && config.item.scope !== undefined
          ? normalizeScope(config.item.scope)
          : known.scope;
        if (!sameScope(scope, effective)) return reject("scope_mismatch");
      }
    }
    this.semanticProofs = this.semanticProofs.filter((item) => proofDedup(item) !== dedup);
    this.semanticProofs.push({ ...proof, sourcePath, dedupId: dedup, version, scope });
    this.degraded.delete(dedup);
    const event = {
      schema_version: ON_DEMAND_SCHEMA_VERSION,
      event: "on_demand_healthy_confirmed",
      at,
      request_id: proof.requestId ?? proof.request_id ?? null,
      dedup_id: dedup,
      version,
      scope,
      chain: proof.chain ?? null,
      execution_id: proof.executionId ?? proof.execution_id ?? null,
    };
    this.#emit([event]);
    return { accepted: true, dedup_id: dedup, version, scope, events: [event] };
  }

  buildVerifiedReminder({ hits = [], entries = null } = {}) {
    return buildVerifiedReminder({
      hits,
      entries: Array.isArray(entries) ? entries : this.lastEntries,
    });
  }
}
