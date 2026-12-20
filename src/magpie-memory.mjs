// Pure Magpie memory prefetch logic for the OMP output-review path.
//
// This module never reads disk, invokes a process, or writes memory. It
// normalizes project identity, builds official CLI arguments, parses the
// official JSON/text output, splits saturated queries by kind, maps records
// into rule-catalog entries, and merges them over published fallback entries.

import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

export const MEMORY_SEARCH_LIMIT = 50;
export const MEMORY_QUERY_TIMEOUT_MS = 3_000;
export const MEMORY_RULE_PRIORITY = 600;
export const MEMORY_KINDS = Object.freeze([
  "profile", "preference", "rule", "reference", "fact", "procedure", "episode",
]);

const UPDATED_PATTERN = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})):\s?/u;
const FOOTER_PATTERN = /\(looked in:\s*([^\n]*?)\)\s*$/u;
const HEADER_PATTERN = /^\[(m_[A-Za-z0-9]+)\]\s+(.*)$/u;

function sha256Text(text) {
  return `sha256:${createHash("sha256").update(String(text ?? ""), "utf8").digest("hex")}`;
}

/** Normalize a cwd, folder override, or `dir:` key to `dir:<forward-slash-path>`. */
export function normalizeMemoryProjectPath(input, { cwd = process.cwd() } = {}) {
  let value = String(input ?? "").trim();
  if (value.toLowerCase().startsWith("dir:")) value = value.slice(4);
  if (!value) value = String(cwd ?? "");
  if (/^[A-Za-z]:[\\/]/u.test(value)) {
    value = value.replace(/\\/gu, "/");
    value = value.replace(/\/+$/u, "");
    if (/^[A-Za-z]:$/u.test(value)) value += "/";
    return value;
  }
  const absolute = isAbsolute(value) ? value : resolve(cwd, value);
  let normalized = absolute.replace(/\\/gu, "/").replace(/\/+$/u, "");
  if (!normalized) normalized = "/";
  if (/^[A-Za-z]:$/u.test(normalized)) normalized += "/";
  return normalized;
}

/** Resolve the project identity; cwd-derived keys are never assumed verified. */
export function resolveMemoryProject({ cwd = process.cwd(), env = process.env } = {}) {
  const override = typeof env?.SUPERVISOR_MAGPIE_PROJECT === "string"
    ? env.SUPERVISOR_MAGPIE_PROJECT.trim()
    : "";
  const source = override ? "env_SUPERVISOR_MAGPIE_PROJECT" : "process_cwd";
  const projectPath = normalizeMemoryProjectPath(override || cwd, { cwd });
  return {
    key: `dir:${projectPath}`,
    path: projectPath,
    source,
    verified: false,
  };
}

/** Build the official `magpie tool memory_search` argument vector. */
export function buildMemorySearchArgs({
  scope,
  project = null,
  kind = null,
  limit = MEMORY_SEARCH_LIMIT,
} = {}) {
  const args = [
    "tool", "memory_search", "--json", "--limit", String(limit), "--scope", String(scope),
  ];
  if (scope === "project" && project) args.push("--project", String(project));
  if (kind) args.push("--kind", String(kind));
  return args;
}

/** Build official `magpie tool memory_context` arguments. */
export function buildMemoryContextArgs({ project = null } = {}) {
  const args = ["tool", "memory_context", "--json"];
  if (typeof project === "string" && project.trim()) args.push("--project", project.trim());
  return args;
}

/**
 * Parse the official memory_context JSON envelope and require the current
 * `{ project: { key, scope: "project:<key>" } }` schema. Never invents a key
 * from cwd here; the official CLI remains the source of truth.
 */
export function parseMemoryContextJson(raw) {
  let value;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, error: "memory_context_invalid_json" };
    }
  } else if (raw && typeof raw === "object") {
    value = raw;
  } else {
    return { ok: false, error: "memory_context_invalid_json" };
  }
  if (!value || typeof value !== "object") {
    return { ok: false, error: "memory_context_invalid_json" };
  }
  if (value.isError === true) return { ok: false, error: "memory_context_error" };
  const structured = value.structuredContent;
  const project = structured && typeof structured === "object" &&
    structured.project && typeof structured.project === "object"
    ? structured.project : null;
  if (!project) return { ok: false, error: "memory_project_unverified" };
  const key = typeof project.key === "string" ? project.key.trim() : "";
  const scope = typeof project.scope === "string" ? project.scope.trim() : "";
  if (!key || scope !== `project:${key}`) {
    return { ok: false, error: "memory_project_unverified" };
  }
  return { ok: true, project: { key, scope } };
}

function extractFooter(text) {
  const match = FOOTER_PATTERN.exec(text);
  if (!match) return { body: text, looked_in: null };
  return {
    body: text.slice(0, match.index),
    looked_in: match[1].trim(),
  };
}

function stripContinuationIndent(line) {
  if (line.startsWith("  ")) return line.slice(2);
  if (line.startsWith("\t")) return line.slice(1);
  return line;
}

function extractWhy(text) {
  const trimmed = text.trim();
  const ascii = trimmed.lastIndexOf("(why:");
  const fullwidth = trimmed.lastIndexOf("(why：");
  const markerIndex = Math.max(ascii, fullwidth);
  if (markerIndex < 0 || !trimmed.endsWith(")")) {
    return { text: trimmed, why: null };
  }
  const why = trimmed.slice(markerIndex + 5, -1).trim();
  if (!why) return { text: trimmed.slice(0, markerIndex).trim(), why: null };
  return { text: trimmed.slice(0, markerIndex).trim(), why };
}

function parseHeader(headerRest) {
  const timestamp = UPDATED_PATTERN.exec(headerRest);
  if (!timestamp) return null;
  const metadata = headerRest.slice(0, timestamp.index).trim();
  const parts = metadata.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const kind = parts[0].toLowerCase();
  const scope = parts[1];
  const tags = [];
  let pinned = false;
  for (const part of parts.slice(2)) {
    for (const token of part.split(/\s+/u)) {
      if (!token) continue;
      if (token.startsWith("#")) {
        const tag = token.slice(1);
        if (tag) tags.push(tag);
      } else if (token.toLowerCase() === "pinned") {
        pinned = true;
      }
    }
  }
  return {
    kind,
    scope,
    tags,
    pinned,
    updated: timestamp[1],
    firstBody: headerRest.slice(timestamp.index + timestamp[0].length),
  };
}

/** Parse the text payload of `magpie tool memory_search --json`. */
export function parseMemorySearchText(text) {
  if (typeof text !== "string") return { ok: false, error: "invalid_text" };
  const extracted = extractFooter(text);
  const lines = extracted.body.split(/\r?\n/u);
  const records = [];
  let current = null;

  function flush() {
    if (!current) return true;
    const joined = [current.firstBody, ...current.continuations].join("\n");
    const { text: bodyText, why } = extractWhy(joined);
    if (!bodyText) return false;
    records.push({
      id: current.id,
      kind: current.kind,
      scope: current.scope,
      tags: current.tags,
      pinned: current.pinned,
      updated: current.updated,
      text: bodyText,
      why,
    });
    current = null;
    return true;
  }

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/u, "");
    if (!line.trim()) {
      if (current) current.continuations.push("");
      continue;
    }
    const header = HEADER_PATTERN.exec(line);
    if (header) {
      if (!flush()) return { ok: false, error: "memory_parse_error" };
      const parsed = parseHeader(header[2]);
      if (!parsed) return { ok: false, error: "memory_parse_error" };
      current = { id: header[1], ...parsed, continuations: [] };
      continue;
    }
    if (!current) {
      if (extracted.looked_in !== null) continue;
      return { ok: false, error: "memory_parse_error" };
    }
    current.continuations.push(stripContinuationIndent(line));
  }

  if (!flush()) return { ok: false, error: "memory_parse_error" };
  if (records.length === 0 && extracted.looked_in === null) {
    return { ok: false, error: "memory_parse_error" };
  }
  return { ok: true, records, looked_in: extracted.looked_in };
}

/** Parse the complete JSON envelope returned by `magpie tool ... --json`. */
export function parseMemorySearchJson(raw) {
  let value;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, error: "invalid_json" };
    }
  } else if (raw && typeof raw === "object") {
    value = raw;
  } else {
    return { ok: false, error: "invalid_json" };
  }
  if (!value || typeof value !== "object") {
    return { ok: false, error: "memory_cli_error" };
  }
  const content = Array.isArray(value.content) ? value.content : [];
  const textItem = content.find((item) =>
    item && typeof item === "object" && typeof item.text === "string");
  if (value.isError === true) {
    return {
      ok: false,
      error: "memory_cli_error",
      detail: typeof textItem?.text === "string" ? textItem.text.slice(0, 1000) : "",
    };
  }
  if (!textItem) return { ok: false, error: "missing_content" };
  const parsed = parseMemorySearchText(textItem.text);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    records: parsed.records,
    looked_in: parsed.looked_in,
    count: parsed.records.length,
  };
}

function dedupeRecords(records) {
  const byId = new Map();
  for (const record of records) {
    if (!record || typeof record.id !== "string" || byId.has(record.id)) continue;
    byId.set(record.id, record);
  }
  return [...byId.values()];
}

function catalogBudgetError(signal, deadlineAt, now) {
  if (signal?.aborted) return "memory_cli_aborted";
  if (Number.isFinite(deadlineAt) && now() >= deadlineAt) return "memory_cli_timeout";
  return null;
}

async function runParsedSearch(runSearch, args, options = {}) {
  const { signal = null, deadlineAt = null, now = Date.now } = options;
  const before = catalogBudgetError(signal, deadlineAt, now);
  if (before) return { ok: false, error: before };
  try {
    const output = await runSearch(args, { signal, deadlineAt });
    const after = catalogBudgetError(signal, deadlineAt, now);
    if (after) return { ok: false, error: after };
    if (!output || output.ok === false) {
      return { ok: false, error: output?.error ?? "memory_cli_failed" };
    }
    const parsed = parseMemorySearchJson(output.stdout ?? output.raw ?? output);
    if (!parsed.ok) return parsed;
    return parsed;
  } catch {
    if (signal?.aborted) return { ok: false, error: "memory_cli_aborted" };
    return { ok: false, error: "memory_cli_failed" };
  }
}

function summarizeScope(scopeResult) {
  return {
    ok: scopeResult.ok,
    count: scopeResult.count ?? 0,
    raw_count: scopeResult.raw_count ?? 0,
    truncated: scopeResult.truncated === true,
    truncated_kinds: scopeResult.truncated_kinds ?? [],
    split_by_kind: scopeResult.split_by_kind === true,
    lookups: scopeResult.lookups ?? 0,
    looked_in: scopeResult.looked_in ?? null,
    errors: scopeResult.errors ?? [],
  };
}

/**
 * Prefetch active global+project memories through an injected CLI search runner.
 * A query returning exactly the limit is split by kind; any still-saturated
 * kind is recorded as truncated instead of being treated as complete.
 */
export async function fetchMemoryCatalog({
  runSearch,
  projectKey = null,
  projectArg = projectKey,
  includeProject = projectKey !== null,
  limit = MEMORY_SEARCH_LIMIT,
  kinds = MEMORY_KINDS,
  signal = null,
  deadlineAt = null,
  now = Date.now,
} = {}) {
  const searchLimit = Number.isFinite(limit) && limit > 0
    ? Math.min(MEMORY_SEARCH_LIMIT, Math.floor(limit))
    : MEMORY_SEARCH_LIMIT;
  const searchOptions = { signal, deadlineAt, now };

  async function queryScope(scope) {
    const base = {
      scope,
      project: scope === "project" ? (projectArg ?? null) : null,
      limit: searchLimit,
    };
    const initial = await runParsedSearch(runSearch, buildMemorySearchArgs(base), searchOptions);
    if (!initial.ok) {
      return {
        ok: false,
        scope,
        records: [],
        count: 0,
        raw_count: 0,
        truncated: false,
        lookup_count: 1,
        lookups: 1,
        errors: [{ scope, error: initial.error }],
        looked_in: null,
      };
    }
    if (initial.records.length < searchLimit) {
      const deduped = dedupeRecords(initial.records);
      return {
        ok: true,
        scope,
        records: deduped,
        count: deduped.length,
        raw_count: initial.records.length,
        truncated: false,
        truncated_kinds: [],
        split_by_kind: false,
        lookups: 1,
        errors: [],
        looked_in: initial.looked_in ?? null,
      };
    }

    const allRecords = [];
    const errors = [];
    const truncatedKinds = [];
    const kindResults = {};
    let ok = true;
    let lookups = 1;
    for (const kind of kinds) {
      const budgetError = catalogBudgetError(signal, deadlineAt, now);
      if (budgetError) {
        ok = false;
        errors.push({ scope, kind, error: budgetError });
        kindResults[kind] = { ok: false, count: 0, truncated: false, error: budgetError };
        break;
      }
      lookups += 1;
      const result = await runParsedSearch(runSearch, buildMemorySearchArgs({ ...base, kind }), searchOptions);
      if (!result.ok) {
        ok = false;
        errors.push({ scope, kind, error: result.error });
        kindResults[kind] = { ok: false, count: 0, truncated: false, error: result.error };
        continue;
      }
      const truncated = result.records.length >= searchLimit;
      if (truncated) truncatedKinds.push(kind);
      allRecords.push(...result.records);
      kindResults[kind] = {
        ok: true,
        count: result.records.length,
        truncated,
      };
    }
    const deduped = dedupeRecords(allRecords);
    return {
      ok,
      scope,
      records: deduped,
      count: deduped.length,
      raw_count: allRecords.length,
      truncated: truncatedKinds.length > 0,
      truncated_kinds: truncatedKinds,
      split_by_kind: true,
      kind_results: kindResults,
      lookups,
      errors,
      looked_in: initial.looked_in ?? null,
    };
  }

  const global = await queryScope("global");
  const project = includeProject ? await queryScope("project") : null;
  const combined = [...global.records, ...(project?.records ?? [])];
  const records = dedupeRecords(combined);
  const kindsCount = {};
  for (const record of records) {
    const kind = record.kind || "unknown";
    kindsCount[kind] = (kindsCount[kind] ?? 0) + 1;
  }
  const errors = [
    ...(global.errors ?? []),
    ...(project?.errors ?? []),
  ];
  const scopeOk = global.ok && (!project || project.ok);
  const status = scopeOk ? "ok" : ((global.ok || project?.ok) ? "partial" : "fallback");
  const truncatedQueries = [
    ...(global.truncated_kinds ?? []).map((kind) => ({ scope: "global", kind })),
    ...((project?.truncated_kinds ?? []).map((kind) => ({ scope: "project", kind }))),
  ];
  return {
    ok: scopeOk,
    status,
    records,
    counts: {
      global: global.count ?? 0,
      project: project?.count ?? 0,
      total: records.length,
      deduped: combined.length - records.length,
    },
    kinds: kindsCount,
    truncated: Boolean(global.truncated || project?.truncated),
    truncated_queries: truncatedQueries,
    errors,
    scope: "global+project",
    global: summarizeScope(global),
    project: project ? summarizeScope(project) : null,
  };
}

/** Map one active memory record to a full-catalog rule entry. */
export function memoryRecordToRuleEntry(record) {
  if (!record || typeof record.id !== "string" || typeof record.text !== "string" ||
      !record.text.trim()) {
    return null;
  }
  const kind = typeof record.kind === "string" && record.kind ? record.kind : null;
  return {
    id: `mem.${record.id}`,
    source: "magpie_memory",
    title: kind ?? "memory",
    text: record.text,
    scope: ["request", "context"],
    scope_raw: "request,context",
    priority: MEMORY_RULE_PRIORITY,
    version: sha256Text(record.text),
    kind,
    pinned: record.pinned === true,
    memory_ids: [record.id],
    reviewable: kind === "rule" || kind === "procedure",
  };
}

function firstErrorFromList(list) {
  return Array.isArray(list)
    ? list.map((item) => item?.error ?? (typeof item === "string" ? item : null))
      .filter(Boolean)[0] ?? null
    : null;
}

function memoryCompleteness(memoryCatalog) {
  const requestedStatus = memoryCatalog?.status;
  const errors = Array.isArray(memoryCatalog?.errors)
    ? memoryCatalog.errors.map((item) => item?.error ?? (typeof item === "string" ? item : null))
      .filter(Boolean)
    : (typeof memoryCatalog?.error === "string" && memoryCatalog.error
      ? [memoryCatalog.error] : []);
  const firstError = errors[0] ?? null;
  function statusFor(value) {
    if (value === "disabled" || value === "partial" || value === "not_provided") return value;
    return "fallback";
  }
  if (!memoryCatalog || memoryCatalog.ok !== true) {
    return { complete: false, status: statusFor(requestedStatus), reason: firstError ?? "memory_catalog_not_ok" };
  }
  if (requestedStatus && requestedStatus !== "ok") {
    return {
      complete: false,
      status: statusFor(requestedStatus),
      reason: firstError ?? `memory_catalog_${requestedStatus}`,
    };
  }
  if (memoryCatalog.truncated === true) {
    return { complete: false, status: "incomplete", reason: firstError ?? "memory_catalog_truncated" };
  }
  if (errors.length > 0) return { complete: false, status: "incomplete", reason: firstError };
  for (const scopeName of ["global", "project"]) {
    if (!Object.hasOwn(memoryCatalog, scopeName)) continue;
    const scope = memoryCatalog[scopeName];
    if (scopeName === "project" && scope === null) {
      if (typeof memoryCatalog.scope === "string" && memoryCatalog.scope.includes("project")) {
        return { complete: false, status: "incomplete", reason: "project_scope_missing" };
      }
      continue;
    }
    if (!scope || typeof scope !== "object") {
      return { complete: false, status: "incomplete", reason: `${scopeName}_scope_incomplete` };
    }
    if (scope.ok !== true) {
      return {
        complete: false,
        status: "incomplete",
        reason: firstErrorFromList(scope.errors) ?? `${scopeName}_scope_incomplete`,
      };
    }
    if (scope.truncated === true ||
        (Array.isArray(scope.truncated_kinds) && scope.truncated_kinds.length > 0)) {
      return { complete: false, status: "incomplete", reason: `${scopeName}_scope_truncated` };
    }
    if (Array.isArray(scope.errors) && scope.errors.length > 0) {
      return {
        complete: false,
        status: "incomplete",
        reason: firstErrorFromList(scope.errors) ?? `${scopeName}_scope_incomplete`,
      };
    }
  }
  if (memoryCatalog.project_key_verified !== true) {
    return { complete: false, status: "incomplete", reason: "project_key_unverified" };
  }
  return { complete: true, status: "ok", reason: null };
}

function memoryCatalogMeta(memoryCatalog, { status, reason } = {}) {
  const finalStatus = status ?? (
    ["ok", "partial", "incomplete", "fallback", "disabled", "not_provided"].includes(memoryCatalog?.status)
      ? memoryCatalog.status
      : (memoryCatalog?.ok === true ? "ok" : "fallback"));
  const counts = memoryCatalog?.counts && typeof memoryCatalog.counts === "object"
    ? memoryCatalog.counts : {};
  const kinds = memoryCatalog?.kinds && typeof memoryCatalog.kinds === "object"
    ? { ...memoryCatalog.kinds } : {};
  const errors = Array.isArray(memoryCatalog?.errors)
    ? memoryCatalog.errors.map((item) => item?.error ?? (typeof item === "string" ? item : null))
      .filter(Boolean).slice(0, 8)
    : (typeof memoryCatalog?.error === "string" && memoryCatalog.error
      ? [memoryCatalog.error] : []);
  const count = Number.isFinite(Number(counts.total))
    ? Number(counts.total)
    : (Array.isArray(memoryCatalog?.records) ? memoryCatalog.records.length : 0);
  const finalReason = reason ?? null;
  return {
    status: finalStatus,
    count,
    kinds,
    truncated: memoryCatalog?.truncated === true,
    applied: false,
    scope: typeof memoryCatalog?.scope === "string" ? memoryCatalog.scope : null,
    project_source: typeof memoryCatalog?.project_source === "string"
      ? memoryCatalog.project_source : null,
    project_key_verified: memoryCatalog?.project_key_verified === true,
    reason: finalReason,
    error: errors[0] ?? finalReason ?? null,
    errors,
  };
}

/**
 * Replace published `mem.pub.*` memory blocks with complete active memories only
 * when every scope/kind is complete and the project key is verified. Truncated,
 * partial, fallback or unverified results keep base entries unchanged.
 */
export function mergeMemoryCatalogIntoRuleCatalog(baseCatalog, memoryCatalog, options = {}) {
  const base = baseCatalog && typeof baseCatalog === "object" ? baseCatalog : {};
  const baseEntries = Array.isArray(base.entries) ? base.entries : [];
  const preserveEntry = typeof options?.preserveEntry === "function"
    ? options.preserveEntry : null;
  const completeness = memoryCompleteness(memoryCatalog);
  const meta = memoryCatalogMeta(memoryCatalog, {
    status: completeness.status,
    reason: completeness.reason,
  });
  if (!completeness.complete) {
    return {
      ...base,
      entries: baseEntries,
      memory_catalog: meta,
    };
  }
  const mapped = (Array.isArray(memoryCatalog.records) ? memoryCatalog.records : [])
    .map(memoryRecordToRuleEntry)
    .filter(Boolean);
  const remaining = baseEntries.filter((entry) => {
    const published = entry && entry.source === "magpie_memory" &&
      typeof entry.id === "string" && entry.id.startsWith("mem.pub.");
    if (!published) return true;
    if (!preserveEntry) return false;
    try {
      return preserveEntry(entry) === true;
    } catch {
      return false;
    }
  });
  const kinds = {};
  for (const entry of mapped) {
    const kind = entry.kind ?? "unknown";
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  const appliedMeta = {
    ...meta,
    status: "ok",
    applied: true,
    count: mapped.length,
    kinds,
    reason: null,
    error: null,
  };
  Object.defineProperty(appliedMeta, "records", {
    value: Array.isArray(memoryCatalog.records) ? memoryCatalog.records : [],
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return {
    ...base,
    entries: [...remaining, ...mapped],
    memory_catalog: appliedMeta,
  };
}
