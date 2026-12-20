// Per-request, opt-in on-demand rendering for Pi/OMP while full three-source
// supervision remains active. The supervisor snapshot is always built from
// the original host context; only the outgoing upstream context is cloned and
// transformed. All proofs are issued here after exact source/contract checks;
// contract JSON proof/simulation fields are ignored.
import { createHash, randomUUID } from "node:crypto";
import {
  createTrustedHostProofBinding,
  createTrustedHostProofIssuer,
} from "../src/trusted-host-proof.mjs";
import { resolveTrustedRuleContract } from "../src/rule-contracts.mjs";
import {
  createPiTranscriptTrustedHostBinding,
  extractPiProjectInstructionFiles,
  normalizeOnDemandContract,
  prepareOmpContextForUpstream,
  preparePiContextForUpstream,
  preparePiTranscriptContextForUpstream,
  readOnDemandContractFromEnv,
  replayPiSystemPromptText,
  resolvePiContextTarget,
} from "./on-demand-prompt.mjs";
import { extractContextFilesFromSystemPrompt } from "./semantic-stream-coordinator.mjs";
import {
  collectToolObservations,
  globMatches,
  toolNameMatches,
} from "../src/semantic-rule-matcher.mjs";
import {
  buildOnDemandRuleIndex,
  planOnDemandRules,
} from "../src/on-demand-rules.mjs";
import {
  BOM_WRITE_RULE_VERSION,
  resolveBomSpanPreservation,
} from "../src/production-pilot-rule.mjs";
import { classifyRuleApplicability } from "../src/rule-applicability.mjs";

export const ON_DEMAND_RULE_INJECTION_ENV = "SUPERVISOR_ON_DEMAND_RULE_INJECTION";
const ON_DEMAND_RULE_INJECTION_VALUE = "1";
const KNOWN_SCOPES = new Set(["text", "tool", "thinking"]);
const PUBLISHED_MARKER = /(?:<!--\s*magpie:begin\b|MAGPIE_MEMORY_BEGIN)/u;
const REQUEST_OPERATION_CUE = /(?:写|创建|生成|保存|修改|编辑|执行|运行|脚本|文件|路径|目录|write|create|edit|save|script|file|path|directory|execute|run|powershell|cmd|shell|git)/iu;
const RELEVANT_TOOL_TOKENS = /[`.\w\u4e00-\u9fff-]{2,}/gu;
const TOKEN_STOPLIST = new Set(["skill", "why", "see", "the", "and", "with", "must", "rule", "rules", "file", "files"]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizePath(value) {
  return String(value ?? "").trim().replace(/\\/gu, "/").replace(/\/+/gu, "/");
}

function normalizeText(value) {
  return String(value ?? "").replace(/\r\n?/gu, "\n").trim().replace(/\s+/gu, " ");
}

function splitSnapshotHeadingText(value) {
  const raw = String(value ?? "");
  const newline = raw.indexOf("\n");
  if (newline <= 0 || raw.indexOf("\n", newline + 1) !== -1) return null;
  const heading = raw.slice(0, newline);
  if (!/^#{1,6}[ \t]+\S[^\r\n]*$/u.test(heading)) return null;
  return { heading, body: raw.slice(newline + 1) };
}

function stableDigest(value) {
  return `sha256:${createHash("sha256").update(String(value ?? ""), "utf8").digest("hex")}`;
}

function normalizeScope(value) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string" ? value.split(",") : [];
  return [...new Set(raw.map((item) => String(item ?? "").trim().toLowerCase()).filter(Boolean))].sort();
}

function isKnownScope(scope) {
  return scope.length > 0 && scope.every((item) => KNOWN_SCOPES.has(item));
}

function sameScope(left, right) {
  const a = normalizeScope(left);
  const b = normalizeScope(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function configRules(migrationConfig) {
  if (Array.isArray(migrationConfig)) return migrationConfig.filter(isObject);
  if (isObject(migrationConfig) && Array.isArray(migrationConfig.rules)) {
    return migrationConfig.rules.filter(isObject);
  }
  return [];
}

function configMatchesEntry(item, entry) {
  if (!isObject(item)) return false;
  if (item.enabled === false) return false;
  const path = normalizePath(item.sourcePath ?? item.source_path ?? item.path);
  const dedup = item.dedupId ?? item.dedup_id ?? item.ruleKey;
  const version = item.version ?? item.contentVersion ?? item.ruleVersion ?? item.rule_version;
  if (!path || !dedup || !version) return false;
  return path === entry.source_path && dedup === entry.dedup_id && version === entry.version;
}

function isDegradingDecision(decision) {
  if (!decision || typeof decision !== "object") return true;
  const status = String(decision.status ?? "").toLowerCase();
  if (decision.deterministic_fallback === true && decision.action === "allow" &&
      status === "clean") {
    return true;
  }
  if (["clean", "violation", "cache_hit", "duplicate_checkpoint", "aborted",
    "cancelled", "canceled", "user_cancel", "user_cancelled"].includes(status)) {
    return false;
  }
  if (decision.incomplete === true || decision.breaker_state) return true;
  return /timeout|error|fail|unavailable|incomplete|degrad|breaker|budget|exception/iu
    .test(`${status} ${decision.reason ?? ""}`);
}

function isHealthyDecision(decision) {
  if (!decision || typeof decision !== "object") return false;
  if (decision.action !== "allow") return false;
  if (decision.deterministic_fallback === true || decision.deterministic_only === true) {
    return false;
  }
  if (decision.cache_hit === true || decision.duplicate_checkpoint === true) return false;
  if (decision.deterministic_source === "cache" || decision.deterministic_source === "duplicate") return false;
  const status = String(decision.status ?? "").toLowerCase();
  if (status === "cache_hit" || status === "duplicate_checkpoint") return false;
  if (isDegradingDecision(decision)) return false;
  if (status === "clean") return true;
  // The coordinator's normal clean allow is { action: "allow" } with no status.
  return status === "" && decision.reason === undefined;
}

function gateIsHealthy(gate) {
  if (!isObject(gate)) return false;
  if (gate.validation && gate.validation.ok !== true) return false;
  if (typeof gate.handshakeConfirmed === "function") {
    try {
      return gate.handshakeConfirmed() === true;
    } catch {
      return false;
    }
  }
  return gate.handshakeConfirmed === true;
}

function sourceMetadataFor(contractSources, hostSource) {
  const path = normalizePath(hostSource.path);
  const matched = (Array.isArray(contractSources) ? contractSources : [])
    .find((item) => isObject(item) &&
      normalizePath(item.path ?? item.sourcePath ?? item.source_path) === path);
  if (!matched) return hostSource;
  const enriched = { ...hostSource };
  if (enriched.scope === undefined && enriched.scope_raw === undefined) {
    if (matched.scope !== undefined) enriched.scope = matched.scope;
    else if (matched.scope_raw !== undefined) enriched.scope_raw = matched.scope_raw;
  }
  if (!enriched.layer && typeof matched.layer === "string" && matched.layer) {
    enriched.layer = matched.layer;
  }
  for (const key of [
    "metadata", "applies_to", "rule_applicability", "applicability",
    "path_patterns", "command_patterns", "tool_names", "paths", "commands", "tools",
  ]) {
    if (matched[key] !== undefined) enriched[key] = matched[key];
  }
  return enriched;
}

function buildHostSources(host, context, contractSources) {
  const ctx = isObject(context) ? context : {};
  let files = [];
  if (host === "pi") {
    const target = resolvePiContextTarget({ context: ctx });
    if (target.targetOptions) {
      files = Array.isArray(target.targetOptions.contextFiles)
        ? [...target.targetOptions.contextFiles] : [];
    } else {
      const replayedText = replayPiSystemPromptText(ctx);
      files = replayedText ? extractPiProjectInstructionFiles(replayedText) : [];
    }
  } else if (Array.isArray(ctx.contextFiles)) {
    files = [...ctx.contextFiles];
  } else if (ctx.systemPromptOptions && Array.isArray(ctx.systemPromptOptions.contextFiles)) {
    files = [...ctx.systemPromptOptions.contextFiles];
  } else if (typeof ctx.systemPrompt === "string" || Array.isArray(ctx.systemPrompt)) {
    files = extractContextFilesFromSystemPrompt(ctx.systemPrompt);
  }
  const out = [];
  const seen = new Set();
  for (const file of Array.isArray(files) ? files : []) {
    if (!isObject(file)) continue;
    const path = normalizePath(file.path ?? file.id ?? file.name);
    const content = typeof file.content === "string" ? file.content
      : typeof file.text === "string" ? file.text : null;
    if (!path || content === null || seen.has(path)) continue;
    seen.add(path);
    const base = { path, kind: "agents_md", content };
    if (file.layer !== undefined) base.layer = file.layer;
    if (file.scope !== undefined) base.scope = file.scope;
    if (file.scope_raw !== undefined) base.scope_raw = file.scope_raw;
    if (file.sticky === true) base.sticky = true;
    out.push(sourceMetadataFor(contractSources, base));
  }
  return out;
}

function resolveContract({ env, host }) {
  const fromEnv = readOnDemandContractFromEnv(env, { host });
  if (fromEnv.ok) return fromEnv;
  if (fromEnv.reason !== "not_configured") return fromEnv;
  return { ok: false, reason: "not_configured", contract: null };
}

function entryMemoryIds(entry) {
  const ids = new Set();
  if (Array.isArray(entry.memory_ids)) {
    for (const id of entry.memory_ids) if (typeof id === "string" && id) ids.add(id);
  }
  if (entry.source_kind === "magpie_memory" && typeof entry.id === "string" &&
      entry.id.startsWith("mem.")) {
    ids.add(entry.id.slice(4));
  }
  return ids;
}

function snapshotEntryFor(snapshotInfo, entry) {
  const entries = Array.isArray(snapshotInfo?.snapshot?.index?.entries)
    ? snapshotInfo.snapshot.index.entries : [];
  const text = normalizeText(entry.text);
  const path = normalizePath(entry.source_path);
  if (entry.source_kind === "magpie_memory") {
    const ids = entryMemoryIds(entry);
    const matches = entries.filter((candidate) => {
      if (!isObject(candidate) || candidate.source !== "magpie_memory") return false;
      const candidateIds = new Set(Array.isArray(candidate.memory_ids) ? candidate.memory_ids : []);
      if (typeof candidate.rule_id === "string" && candidate.rule_id.startsWith("mem.")) {
        candidateIds.add(candidate.rule_id.slice(4));
      }
      if (![...ids].some((id) => candidateIds.has(id))) return false;
      if (normalizeText(candidate.text) !== text) return false;
      if (candidate.text_hash !== entry.version) return false;
      return true;
    });
    return matches.length === 1 ? matches[0] : null;
  }
  const line = Number(entry.line);
  const lineMarker = Number.isInteger(line) && line > 0 ? `#L${line}` : null;
  const rawClause = String(entry.text ?? "");
  const matches = entries.filter((candidate) => {
    if (!isObject(candidate)) return false;
    if (candidate.source !== entry.source_kind && candidate.source !== entry.source) return false;
    const candidatePath = normalizePath(candidate.path ?? candidate.source_path ?? candidate.title);
    if (candidatePath !== path) return false;
    const ruleId = String(candidate.rule_id ?? "");
    if (lineMarker && !ruleId.endsWith(lineMarker)) return false;
    const candidateRaw = String(candidate.text ?? "");
    if (normalizeText(candidateRaw) === text) return true;
    // Snapshot entries preserve their raw heading text. A headed clause is the
    // exact parser span only when the single Markdown heading line plus LF is
    // followed by exactly the enrolled raw clause, never an arbitrary suffix.
    if (!lineMarker) return false;
    const split = splitSnapshotHeadingText(candidateRaw);
    return Boolean(split) && split.body === rawClause;
  });
  return matches.length === 1 ? matches[0] : null;
}

function contractCovers(snapshotInfo, entry, effectiveScope, cache) {
  const snapshotEntry = snapshotEntryFor(snapshotInfo, entry);
  if (!snapshotEntry) return false;
  if (!cache.registry) return false;
  for (const activeScope of effectiveScope) {
    const resolved = resolveTrustedRuleContract(cache.registry, {
      source: snapshotEntry.source,
      rule_id: snapshotEntry.rule_id,
      text_hash: snapshotEntry.text_hash,
      version: snapshotEntry.version ?? null,
      effective_scopes: effectiveScope,
      active_scope: activeScope,
    });
    if (!resolved?.ok) return false;
  }
  return true;
}

function officialRecordForEntry(entry, records) {
  if (entry.source_kind !== "magpie_memory") return null;
  const ids = entryMemoryIds(entry);
  if (ids.size === 0) return null;
  const matches = records.filter((item) =>
    isObject(item) && typeof item.id === "string" && ids.has(item.id) &&
    typeof item.text === "string");
  return matches.length === 1 ? matches[0] : null;
}

function officialRecordVersion(record) {
  return typeof record.version === "string" && record.version
    ? record.version
    : stableDigest(normalizeText(record.text));
}

function officialRecordMatchesEntry(entry, records) {
  if (entry.source_kind !== "magpie_memory") return true;
  const record = officialRecordForEntry(entry, records);
  if (!record) return false;
  return normalizeText(record.text) === normalizeText(entry.text) &&
    officialRecordVersion(record) === entry.version;
}

function extractPatternList(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
  }
  return typeof value === "string" && value.trim() ? [value.trim()] : [];
}

function firstPatternList(sources, keys) {
  for (const source of sources) {
    if (!isObject(source)) continue;
    for (const key of keys) {
      const list = extractPatternList(source[key]);
      if (list.length > 0) return list;
    }
  }
  return [];
}

function applicabilityFields(entry, snapshotEntry, record, contractSource = null) {
  const meta = isObject(record?.metadata) ? record.metadata : {};
  const snapMeta = isObject(snapshotEntry?.metadata) ? snapshotEntry.metadata : {};
  const sourceMeta = isObject(contractSource?.metadata) ? contractSource.metadata : {};
  const sources = [
    isObject(record?.applies_to) ? record.applies_to : null,
    isObject(meta.applies_to) ? meta.applies_to : null,
    isObject(snapshotEntry?.applies_to) ? snapshotEntry.applies_to : null,
    isObject(snapMeta.applies_to) ? snapMeta.applies_to : null,
    isObject(contractSource?.applies_to) ? contractSource.applies_to : null,
    isObject(sourceMeta.applies_to) ? sourceMeta.applies_to : null,
    record,
    snapshotEntry,
    contractSource,
    meta,
    snapMeta,
    sourceMeta,
    entry,
  ].filter(Boolean);
  return {
    pathPatterns: firstPatternList(sources, ["paths", "path_patterns", "pathPatterns"]),
    commandPatterns: firstPatternList(sources, ["commands", "command_patterns", "commandPatterns"]),
    toolNames: firstPatternList(sources, ["tool_names", "toolNames", "tools", "tool"]),
    always: sources.some((source) => source.always === true ||
      (isObject(source.applies_to) && source.applies_to.always === true)),
    scope: String(meta.scope ?? record?.scope ?? snapMeta.scope ??
      snapshotEntry?.scope ?? "").toLowerCase(),
  };
}

function extractExplicitRequestPaths(text) {
  const out = [];
  for (const token of String(text ?? "").split(/\s+/u)) {
    const cleaned = token.replace(/^[("'`[{]+|[)"'`\]},.;:，。；：]+$/gu, "");
    if (!cleaned || /^[a-z]+:\/\//iu.test(cleaned)) continue;
    if (!/[\\/]/u.test(cleaned) && !/\.[A-Za-z0-9]{1,8}$/u.test(cleaned)) continue;
    out.push(cleaned);
  }
  return out;
}

function expandPathCandidates(rawPaths, cwd) {
  const candidates = new Set();
  const cwdNormalized = normalizePath(cwd || "");
  const add = (raw) => {
    const normalized = normalizePath(String(raw ?? ""));
    if (!normalized) return;
    candidates.add(normalized);
    const baseName = normalized.split("/").pop();
    if (baseName) candidates.add(baseName);
    if (!cwdNormalized) return;
    const prefix = cwdNormalized.endsWith("/") ? cwdNormalized : `${cwdNormalized}/`;
    if (normalized.toLowerCase().startsWith(prefix.toLowerCase())) {
      candidates.add(normalized.slice(prefix.length));
    } else if (!/^(?:[a-z]:)?\//iu.test(normalized)) {
      candidates.add(`${cwdNormalized}/${normalized.replace(/^\.\//u, "")}`);
    }
  };
  for (const raw of rawPaths) add(raw);
  return [...candidates];
}

function knownActionFacts(context, options = {}, requestText = "") {
  const ctx = isObject(context) ? context : {};
  const toolCall = isObject(options?.toolCall) ? options.toolCall
    : isObject(ctx.toolCall) ? ctx.toolCall : null;
  const toolArgs = isObject(options?.toolArgs) ? options.toolArgs
    : isObject(ctx.toolArgs) ? ctx.toolArgs
      : isObject(toolCall?.arguments) ? toolCall.arguments
        : isObject(toolCall?.args) ? toolCall.args : null;
  const toolMeta = isObject(options?.toolMeta) ? options.toolMeta
    : isObject(ctx.toolMeta) ? ctx.toolMeta : null;
  const toolName = options?.toolName ?? options?.tool_name ?? ctx.toolName ?? ctx.tool_name ??
    toolCall?.name ?? toolCall?.toolName ?? toolArgs?.name ?? toolArgs?.toolName ?? "";
  const cwd = normalizePath(ctx.cwd ?? options?.cwd ?? "");
  const observations = collectToolObservations({ toolName, toolMeta, toolArgs, cwd });
  const rawPaths = [...(observations.rawPaths ?? []), ...(observations.paths ?? [])];
  for (const source of [options, ctx]) {
    for (const key of ["path", "filePath", "file_path", "targetPath", "target_path", "destination"]) {
      if (typeof source?.[key] === "string" && source[key]) rawPaths.push(source[key]);
    }
  }
  rawPaths.push(...extractExplicitRequestPaths(requestText));
  const explicitPaths = expandPathCandidates(rawPaths, cwd);
  const paths = [...explicitPaths];
  if (cwd && !paths.includes(cwd)) paths.push(cwd);
  const commands = [...new Set([
    ...(observations.commands ?? []),
    ...(typeof options?.command === "string" ? [options.command] : []),
    ...(typeof ctx.command === "string" ? [ctx.command] : []),
  ].map((item) => normalizeText(item)).filter(Boolean))];
  return {
    toolName: observations.toolName,
    toolArgs,
    paths,
    explicitPaths,
    commands,
    requestText: String(requestText ?? ""),
  };
}

function mergeActionFacts(first, second) {
  if (!first) return second;
  if (!second) return first;
  return {
    toolName: second.toolName || first.toolName || "",
    toolArgs: second.toolArgs ?? first.toolArgs ?? null,
    paths: [...new Set([...(first.paths ?? []), ...(second.paths ?? [])])],
    explicitPaths: [...new Set([...(first.explicitPaths ?? []), ...(second.explicitPaths ?? [])])],
    commands: [...new Set([...(first.commands ?? []), ...(second.commands ?? [])])],
    requestText: second.requestText || first.requestText || "",
  };
}

function requestClearlyIrrelevant(entry, { context, options = {}, requestText, records }) {
  const facts = mergeActionFacts(options?.knownActions,
    knownActionFacts(context, options, requestText));
  const text = facts.requestText.trim();
  const lower = [text, ...facts.paths, ...facts.commands].join(" ").toLowerCase();
  if (entry.source_kind === "magpie_memory") {
    const record = officialRecordForEntry(entry, records);
    if (!record) return false;
    const fields = applicabilityFields(entry, null, record);
    if (fields.scope === "global" || fields.always) return false;
    if (fields.pathPatterns.length === 0 && fields.commandPatterns.length === 0) return false;
    const pathRelevant = fields.pathPatterns.length > 0 &&
      pathMatchesPatterns(facts.paths, fields.pathPatterns);
    const commandRelevant = fields.commandPatterns.length > 0 &&
      commandMatchesPatterns(facts.commands, fields.commandPatterns, facts.requestText);
    if (pathRelevant || commandRelevant) return false;
    if (fields.pathPatterns.length > 0 && facts.paths.length === 0) return false;
    if (fields.commandPatterns.length > 0 && facts.commands.length === 0 &&
        !facts.requestText.trim()) return false;
    return true;
  }
  if (entry.version === BOM_WRITE_RULE_VERSION) {
    if (!text && facts.paths.length === 0 && facts.commands.length === 0) return true;
    return !/(?:\.ps1(?:\b|$)|powershell|bom\b|写|脚本|落盘|write|create|edit|save)/iu.test(lower);
  }
  const applicability = classifyRuleApplicability({ ...entry, source: entry.source_kind });
  if (applicability !== "tool_only") return false;
  if (!lower.trim()) return true;
  if (REQUEST_OPERATION_CUE.test(lower)) return false;
  const tokens = (String(entry.text ?? "").match(RELEVANT_TOOL_TOKENS) ?? [])
    .map((token) => token.toLowerCase())
    .filter((token) => token.length >= 2 && !TOKEN_STOPLIST.has(token));
  if (tokens.length === 0) return false;
  return !tokens.some((token) => lower.includes(token));
}

function memoryCatalogFromSnapshot(snapshotInfo) {
  const catalog = snapshotInfo?.memoryCatalog ?? snapshotInfo?.snapshot?.catalog?.memory_catalog;
  if (!isObject(catalog) || catalog.status !== "ok" || catalog.truncated === true ||
      catalog.applied === false || catalog.project_key_verified !== true ||
      !Array.isArray(catalog.records)) {
    return null;
  }
  return catalog;
}

function maskText(text) {
  return typeof text === "string" ? text : "";
}

function pathMatchesPatterns(paths, patterns) {
  const list = extractPatternList(patterns);
  if (list.length === 0) return false;
  const normalizedPaths = (Array.isArray(paths) ? paths : [])
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => normalizePath(item));
  if (normalizedPaths.length === 0) return false;
  return list.some((pattern) => globMatches(pattern, normalizedPaths));
}

function commandMatchesPatterns(commands, patterns, requestText = "") {
  const list = extractPatternList(patterns);
  if (list.length === 0) return false;
  const commandList = (Array.isArray(commands) ? commands : [])
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => normalizeText(item));
  if (commandList.length > 0 && list.some((pattern) => globMatches(pattern, commandList))) {
    return true;
  }
  if (typeof requestText === "string" && requestText) {
    const lower = requestText.toLowerCase();
    return list.some((pattern) => lower.includes(pattern.toLowerCase()));
  }
  return false;
}

function isOfficialRecordApplicable(record, { context, requestText, facts = null }) {
  const mandatory = record?.mandatory === true ||
    (record?.kind === "rule" && record?.pinned === true);
  if (!mandatory) return false;
  const fields = applicabilityFields(record, null, record);
  if (fields.scope === "global" || fields.always) return true;
  const actionFacts = facts ?? mergeActionFacts(null, knownActionFacts(context, {}, requestText));
  if (fields.pathPatterns.length > 0 &&
      pathMatchesPatterns(actionFacts.paths, fields.pathPatterns)) return true;
  if (fields.commandPatterns.length > 0 &&
      commandMatchesPatterns(actionFacts.commands, fields.commandPatterns, actionFacts.requestText)) {
    return true;
  }
  return false;
}

function officialMemoryBlock(record) {
  const id = String(record.id ?? "").replace(/[^A-Za-z0-9_.:-]/gu, "_");
  return `\n<supervisor-official-memory id="${id}">\n${record.text}\n</supervisor-official-memory>\n`;
}

function injectOfficialMemory(host, context, records, options) {
  const ctx = isObject(context) ? { ...context } : context;
  if (!isObject(ctx) || records.length === 0) return { context, injected: 0 };

  const existingText = [
    maskText(ctx.systemPrompt),
    ...(Array.isArray(ctx.contextFiles) ? ctx.contextFiles.map((f) => maskText(f?.content)) : []),
    ...(ctx.systemPromptOptions?.contextFiles ?? []).map((f) => maskText(f?.content)),
    maskText(ctx.forceSystemPrompt),
    ...(host === "pi" ? [maskText(replayPiSystemPromptText(ctx))] : []),
  ].join("\n");
  const requestText = options?.requestText ?? extractProviderRequestText(ctx);
  const actionFacts = mergeActionFacts(options?.knownActions,
    knownActionFacts(ctx, options, requestText));
  const inject = records.filter((record) => {
    if (!isOfficialRecordApplicable(record, { context: ctx, requestText, facts: actionFacts })) return false;
    const id = typeof record.id === "string" ? record.id : "";
    if (!id || typeof record.text !== "string" || !record.text.trim()) return false;
    if (existingText.includes(record.text)) return false;
    // Preserve an existing published body with a mismatching ID/body/version.
    if (existingText.includes(id) && PUBLISHED_MARKER.test(existingText)) return false;
    return true;
  });
  if (inject.length === 0) return { context, injected: 0 };
  const blocks = inject.map(officialMemoryBlock).join("");
  if (host === "pi") {
    const added = inject.map((record) => ({
      path: `magpie://official/${record.id}`,
      content: record.text,
    }));
    const target = resolvePiContextTarget({ context: ctx });
    if (target.targetOptions) {
      if (typeof target.targetOptions.forceSystemPrompt === "string") {
        const forceSystemPrompt = `${target.targetOptions.forceSystemPrompt}${blocks}`;
        return {
          context: target.mode === "context.systemPromptOptions"
            ? { ...ctx, systemPromptOptions: { ...ctx.systemPromptOptions, forceSystemPrompt } }
            : { ...ctx, forceSystemPrompt },
          injected: inject.length,
        };
      }
      if (Array.isArray(target.targetOptions.contextFiles)) {
        const contextFiles = [...target.targetOptions.contextFiles, ...added];
        return {
          context: target.mode === "context.systemPromptOptions"
            ? { ...ctx, systemPromptOptions: { ...ctx.systemPromptOptions, contextFiles } }
            : { ...ctx, contextFiles },
          injected: inject.length,
        };
      }
    }
    if (typeof ctx.forceSystemPrompt === "string") {
      return {
        context: { ...ctx, forceSystemPrompt: `${ctx.forceSystemPrompt}${blocks}` },
        injected: inject.length,
      };
    }
    if (Array.isArray(ctx.messages)) {
      const messages = ctx.messages.slice();
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message?.role !== "system") continue;
        const content = typeof message.content === "string" ? `${message.content}${blocks}`
          : Array.isArray(message.content)
            ? [...message.content, { type: "text", text: blocks }] : blocks;
        messages[i] = { ...message, content };
        return { context: { ...ctx, messages }, injected: inject.length };
      }
    }
  }
  if (typeof ctx.systemPrompt === "string") {
    return { context: { ...ctx, systemPrompt: `${ctx.systemPrompt}${blocks}` }, injected: inject.length };
  }
  if (Array.isArray(ctx.systemPrompt)) {
    const parts = [...ctx.systemPrompt];
    const last = parts.length - 1;
    if (last >= 0 && typeof parts[last] === "string") parts[last] = `${parts[last]}${blocks}`;
    else parts.push(blocks);
    return { context: { ...ctx, systemPrompt: parts }, injected: inject.length };
  }
  if (Array.isArray(ctx.messages)) {
    const messages = ctx.messages.slice();
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "system" && typeof messages[i].content === "string") {
        messages[i] = { ...messages[i], content: `${messages[i].content}${blocks}` };
        return { context: { ...ctx, messages }, injected: inject.length };
      }
    }
  }
  return { context, injected: 0 };
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => typeof part === "string" ? part
      : part?.type === "text" && typeof part.text === "string" ? part.text : "")
    .filter(Boolean).join("\n");
}

function extractProviderRequestText(context) {
  if (typeof context?.request === "string") return context.request;
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === "user") {
      const text = messageText(message.content);
      if (text) return text;
    }
  }
  return "";
}

export function isOnDemandRuleInjectionEnabled(env = process.env) {
  return env?.[ON_DEMAND_RULE_INJECTION_ENV] === ON_DEMAND_RULE_INJECTION_VALUE;
}

export function createOnDemandThreeSourceInjection({
  host,
  env = process.env,
  now = Date.now,
  log = () => {},
} = {}) {
  const degraded = new Map();

  function emit(event, fields = {}) {
    try { log(event, fields); } catch { /* logging never affects safety */ }
  }

  function createRequest({ context, options = {}, snapshotPromise, verifyNativeWrite = null, activeGate = null } = {}) {
    let active = null;
    let preparedOnce = false;
    let preparedResult = null;

    async function prepare() {
      if (preparedOnce) return preparedResult;
      preparedOnce = true;
      const skip = (reason) => {
        emit("on_demand_injection_skip", { host, reason });
        preparedResult = null;
        return null;
      };
      try {
        const contractCheck = resolveContract({ env, host });
        const contract = contractCheck.ok
          ? normalizeOnDemandContract(contractCheck.contract, { host })
          : { ok: true, contract: { sources: [], migrationConfig: [] } };
        if (!contract.ok) return skip("contract_invalid");
        const cfg = configRules(contract.contract.migrationConfig);
        const snapshotInfo = await snapshotPromise;
        if (!snapshotInfo?.ok || !snapshotInfo.snapshot) return skip("snapshot_unavailable");
        if (snapshotInfo.source_completeness !== "complete") return skip("source_incomplete");
        if (!activeGate) return skip("gate_missing");
        if (!gateIsHealthy(activeGate)) return skip("gate_unhealthy");
        const officialCatalog = memoryCatalogFromSnapshot(snapshotInfo);
        const records = officialCatalog?.records ?? [];
        const sources = buildHostSources(host, context, contract.contract.sources);
        const { createThreeSourceContractRegistry } = await import("./three-source-enforce.mjs");
        const registry = createThreeSourceContractRegistry(snapshotInfo.snapshot.index.entries);
        const index = buildOnDemandRuleIndex({ host, sources, memoryRecords: records });
        const entries = Array.isArray(index?.entries) ? index.entries : [];
        const requestId = typeof options?.requestId === "string" && options.requestId.trim()
          ? options.requestId : `odr-${randomUUID()}`;
        const requestText = typeof options?.requestText === "string"
          ? options.requestText : extractProviderRequestText(context);
        const knownActions = mergeActionFacts(options?.knownActions,
          knownActionFacts(context, options, requestText));
        const piTarget = host === "pi" ? resolvePiContextTarget({ context }) : null;
        const structuredPi = host === "pi" && Boolean(piTarget?.targetOptions);
        let binding;
        if (host === "omp") {
          binding = createTrustedHostProofBinding({ host, requestId, requestText, context });
        } else if (structuredPi) {
          binding = createTrustedHostProofBinding({
            host, requestId, requestText, context, target: piTarget.targetOptions,
          });
        } else if (host === "pi") {
          binding = createPiTranscriptTrustedHostBinding({ host, requestId, requestText, context });
        } else {
          return null;
        }
        const issuer = createTrustedHostProofIssuer({ host, now, ttlMs: 60_000 });
        const proofs = [];
        const enrolledConfig = [];
        const versionById = new Map();
        const enrollSkips = [];
        for (const entry of entries) {
          if (entry && typeof entry.dedup_id === "string" && typeof entry.version === "string") {
            versionById.set(entry.dedup_id, entry.version);
          }
        }
        for (const item of cfg) {
          const entry = entries.find((candidate) => configMatchesEntry(item, candidate));
          if (!entry) { enrollSkips.push("entry_missing"); continue; }
          if (entry.in_context_file !== true || entry.migratable !== true ||
              entry.deterministic === true || entry.sticky === true ||
              entry.source_kind === "ttsr") { enrollSkips.push("not_migratable"); continue; }
          if (entry.source_path.toLowerCase().endsWith("/rules.md")) { enrollSkips.push("sticky_path"); continue; }
          const effectiveScope = normalizeScope(item.scope ?? entry.scope);
          if (!isKnownScope(effectiveScope) || !sameScope(effectiveScope, entry.scope)) {
            enrollSkips.push("scope_unknown"); continue;
          }
          if (!officialRecordMatchesEntry(entry, records)) { enrollSkips.push("official_mismatch"); continue; }
          if (!requestClearlyIrrelevant(entry, {
            context,
            options: { ...options, knownActions },
            requestText,
            records,
          })) {
            enrollSkips.push("request_relevant_or_uncertain"); continue;
          }
          if (degraded.get(entry.dedup_id) === entry.version) { enrollSkips.push("degraded"); continue; }
          if (!contractCovers(snapshotInfo, entry, effectiveScope, { registry })) {
            enrollSkips.push("contract_missing"); continue;
          }
          if (entry.version === BOM_WRITE_RULE_VERSION) {
            if (typeof verifyNativeWrite !== "function") { enrollSkips.push("native_write_missing"); continue; }
            try {
              const native = await verifyNativeWrite();
              if (!native || native.ok !== true || native.active === false) {
                enrollSkips.push("native_write_inactive"); continue;
              }
              if (native.host !== undefined && native.host !== host) {
                enrollSkips.push("native_write_host_mismatch"); continue;
              }
              if (native.toolName !== undefined && native.toolName !== "write") {
                enrollSkips.push("native_write_tool_mismatch"); continue;
              }
            } catch { enrollSkips.push("native_write_error"); continue; }
          }
          proofs.push(issuer.issue({
            sourcePath: entry.source_path,
            dedupId: entry.dedup_id,
            version: entry.version,
            scope: effectiveScope,
            binding,
            now: now(),
            ttlMs: 60_000,
          }));
          enrolledConfig.push(item);
          versionById.set(entry.dedup_id, entry.version);
        }
        if (proofs.length === 0) {
          // Still allow official mandatory unpublished records to be injected
          // from a complete verified catalog.
          if (enrollSkips.length > 0) {
            emit("on_demand_enroll_skip", { host, reasons: [...new Set(enrollSkips)].slice(0, 8) });
          }
          const injectedOnly = injectOfficialMemory(host, context, records, {
            ...options, requestText, knownActions,
          });
          const candidates = new Set(entries.map((entry) => entry.dedup_id));
          active = {
            migratedIds: [],
            migratedRules: [],
            originalCandidateIds: candidates,
            versionById,
            officialRecords: records,
            knownActions,
            proofExpiresAt: now() + 60_000,
          };
          preparedResult = { context: injectedOnly.context, changed: injectedOnly.injected > 0, migratedIds: [] };
          return preparedResult;
        }
        const degradedForPlan = [...degraded.entries()]
          .filter(([id, version]) => versionById.get(id) === version || enrolledConfig.some((item) => item.dedupId === id || item.dedup_id === id))
          .map(([id]) => id);
        let bomSpan = null;
        let bomDedupId = null;
        const configBom = enrolledConfig.find((item) => item.version === BOM_WRITE_RULE_VERSION);
        if (configBom) {
          const resolved = resolveBomSpanPreservation({ host, sources });
          if (!resolved.ok || !proofs.some((proof) => proof.dedupId === resolved.dedupId)) {
            return null;
          }
          bomSpan = resolved.preservation;
          bomDedupId = resolved.dedupId;
        }
        const common = {
          sources,
          migrationConfig: enrolledConfig,
          semanticProofs: [],
          trustedHostProofs: proofs,
          trustedSpanPreservation: bomSpan,
          degraded: degradedForPlan,
          requestId,
          proofRequestId: requestId,
          requestText,
          log: (event, payload = {}) => emit(event, payload),
          now,
          allowSimulationEvidence: false,
        };
        let prepared;
        if (host === "omp") {
          prepared = prepareOmpContextForUpstream({ context, ...common });
        } else if (structuredPi) {
          prepared = preparePiContextForUpstream({ context, ...common });
        } else {
          prepared = preparePiTranscriptContextForUpstream({ context, ...common });
        }
        if (!prepared?.changed || !prepared.plan || prepared.escalation === true) return skip("prepare_not_changed");
        const migrated = Array.isArray(prepared.plan.migrated) ? prepared.plan.migrated : [];
        if (migrated.length === 0) return skip("no_migrated_rules");
        const finalContext = prepared.context ?? prepared;
        const injected = injectOfficialMemory(host, finalContext, records, {
          ...options, requestText, knownActions,
        });
        const candidateIds = new Set(entries.map((entry) => entry.dedup_id));
        const migratedRules = entries
          .filter((entry) => migrated.includes(entry.dedup_id))
          .map((entry) => {
            const snapshotEntry = snapshotEntryFor(snapshotInfo, entry);
            const contractSource = sources.find((item) =>
              normalizePath(item?.path) === normalizePath(entry.source_path)) ?? null;
            return {
              dedupId: entry.dedup_id,
              ruleId: snapshotEntry?.rule_id ?? null,
              scope: normalizeScope(entry.scope),
              applicability: bomDedupId !== null && entry.dedup_id === bomDedupId
                ? "tool_only"
                : classifyRuleApplicability({
                    ...entry,
                    source: entry.source_kind,
                    metadata: snapshotEntry?.metadata ?? contractSource?.metadata ?? entry.metadata,
                    rule_applicability: contractSource?.rule_applicability ??
                      contractSource?.applicability ?? entry.rule_applicability,
                  }),
              fields: applicabilityFields(entry, snapshotEntry, null, contractSource),
            };
          });
        active = {
          migratedIds: migrated,
          migratedRules,
          originalCandidateIds: new Set([...candidateIds].filter((id) => !migrated.includes(id))),
          versionById,
          officialRecords: records,
          knownActions,
          proofExpiresAt: now() + 55_000,
        };
        emit("on_demand_injection", {
          host,
          request_id: requestId,
          migrated_count: migrated.length,
          injected_count: injected.injected,
          protection: "trusted_contract",
        });
        preparedResult = { context: injected.context, changed: true, migratedIds: migrated };
        return preparedResult;
      } catch (error) {
        emit("on_demand_injection_skip", {
          host,
          reason: "prepare_failed",
          error_code: String(error?.code ?? "prepare_failed").slice(0, 64),
        });
        active = null;
        preparedResult = null;
        return null;
      }
    }

    function observeDecision(decision) {
      if (!active) return;
      if (isDegradingDecision(decision)) {
        for (const id of active.migratedIds) {
          const version = active.versionById.get(id);
          if (version) degraded.set(id, version);
        }
        return;
      }
      if (!isHealthyDecision(decision)) return;
      for (const id of [...active.migratedIds, ...active.originalCandidateIds]) {
        const version = active.versionById.get(id);
        if (version && degraded.get(id) === version) degraded.delete(id);
      }
    }

    function protectionUnavailable() {
      if (!active) return false;
      if (!gateIsHealthy(activeGate)) return true;
      if (active.migratedIds.length === 0) return false;
      if (now() >= active.proofExpiresAt) return true;
      return active.migratedIds.some((id) => {
        const version = active.versionById.get(id);
        return version !== undefined && degraded.get(id) === version;
      });
    }

    function actionFactsFor(input = {}, contextOverride = null, requestText = "") {
      const ctx = contextOverride ?? input?.context ?? context;
      const toolCall = isObject(input?.toolCall) ? input.toolCall : null;
      return mergeActionFacts(active?.knownActions, knownActionFacts(ctx, {
        ...options,
        knownActions: active?.knownActions,
        toolName: input?.toolName ?? input?.tool_name ?? toolCall?.name ?? toolCall?.toolName,
        toolArgs: input?.toolArgs ?? toolCall?.arguments ?? toolCall?.args,
        toolCall,
        command: input?.command ?? options?.command,
      }, String(requestText || input?.request || options?.requestText || "")));
    }

    function ruleConstrainsTool(rule, facts) {
      const { fields } = rule;
      if (fields.pathPatterns.length > 0) {
        const explicit = Array.isArray(facts.explicitPaths) ? facts.explicitPaths : [];
        if (explicit.length > 0 &&
            !pathMatchesPatterns(explicit, fields.pathPatterns)) {
          return false;
        }
      }
      if (fields.commandPatterns.length > 0 && Array.isArray(facts.commands) &&
          facts.commands.length > 0 &&
          !commandMatchesPatterns(facts.commands, fields.commandPatterns, facts.requestText)) {
        return false;
      }
      if (fields.toolNames.length > 0 && facts.toolName) {
        if (!fields.toolNames.some((pattern) => toolNameMatches(pattern, facts.toolName, host))) {
          return false;
        }
      }
      return true;
    }

    function ruleRequiresProtection(rule, activeScope, facts) {
      const scope = String(activeScope ?? "text").toLowerCase();
      if (!rule.scope.includes(scope)) return false;
      if (scope === "tool") {
        if (rule.applicability === "text_only") return false;
        if (rule.applicability === "unknown" || rule.applicability === "tool_only" ||
            rule.applicability === "both") {
          return ruleConstrainsTool(rule, facts);
        }
        return false;
      }
      return rule.applicability !== "tool_only";
    }

    function requiresProtection(activeScope, facts) {
      if (!active || !Array.isArray(active.migratedRules) || active.migratedRules.length === 0) {
        return false;
      }
      return active.migratedRules.some((rule) => ruleRequiresProtection(rule, activeScope, facts));
    }

    function protectionBlock(scope, input) {
      const breakerState = String(input?.decision?.breaker_state ?? "").toLowerCase();
      const deterministicCovered = Number.isFinite(input?.decision?.deterministic_covered_count)
        ? Math.max(0, Math.floor(input.decision.deterministic_covered_count)) : 0;
      const deterministicValidated = String(scope ?? "").toLowerCase() === "tool" &&
        input?.decision?.action === "allow" &&
        String(input.decision.status ?? "").toLowerCase() === "clean" &&
        input.decision.deterministic_fallback === true &&
        input.decision.deterministic_only === true &&
        deterministicCovered > 0 &&
        input.decision.incomplete !== true &&
        (!breakerState || breakerState === "closed");
      if (deterministicValidated) return null;
      const facts = actionFactsFor(input?.input ?? input ?? {}, null,
        input?.requestText ?? input?.request ?? "");
      if (!requiresProtection(scope, facts)) return null;
      emit("on_demand_protection_blocked", {
        host,
        reason: "removed_rule_protection_unavailable",
        scope,
        tool_name: String(facts.toolName ?? "").slice(0, 64),
      });
      return {
        action: "stop",
        status: "blocked",
        reason: "removed_rule_protection_unavailable",
        deterministic_fallback: true,
      };
    }

    function trustedContractGateFor(input, activeScope) {
      if (!active || String(activeScope ?? "").toLowerCase() !== "tool") return null;
      const facts = actionFactsFor(input ?? {}, null, input?.requestText ?? input?.request ?? "");
      const ruleIds = [...new Set(active.migratedRules
        .filter((rule) => ruleRequiresProtection(rule, "tool", facts))
        .map((rule) => rule.ruleId)
        .filter((ruleId) => typeof ruleId === "string" && ruleId))];
      return ruleIds.length > 0
        ? { trustedContractCleanGate: true, trustedContractRuleIds: ruleIds }
        : null;
    }

    function wrapCoordinator(coordinator) {
      const wrapped = Object.create(coordinator);
      wrapped.checkCheckpoint = async (input) => {
        const gate = trustedContractGateFor(input, input?.scope ?? "text");
        const decision = await coordinator.checkCheckpoint(gate ? { ...input, ...gate } : input);
        observeDecision(decision);
        if (protectionUnavailable() && decision?.action === "allow") {
          const scope = String(input?.scope ?? "text").toLowerCase();
          const blocked = protectionBlock(scope, {
            decision,
            input,
            requestText: input?.request,
          });
          if (blocked) return blocked;
        }
        return decision;
      };
      if (typeof coordinator.preflightToolCall === "function") {
        wrapped.preflightToolCall = async (input) => {
          const gate = trustedContractGateFor(input, "tool");
          const decision = await coordinator.preflightToolCall(gate ? { ...input, ...gate } : input);
          observeDecision(decision);
          if (protectionUnavailable() && decision?.action === "allow") {
            const blocked = protectionBlock("tool", {
              decision,
              input,
              requestText: input?.request,
            });
            if (blocked) return blocked;
          }
          return decision;
        };
      }
      return wrapped;
    }

    function wrapUpstreamFactory(upstreamFactory) {
      let upstreamCalls = 0;
      return async function onDemandUpstreamFactory(model, upstreamContext, upstreamOptions) {
        upstreamCalls += 1;
        if (upstreamCalls === 1) {
          const result = await prepare();
          if (result?.changed) return upstreamFactory(model, result.context, upstreamOptions);
          return upstreamFactory(model, upstreamContext, upstreamOptions);
        }
        // Retry/correction attempts keep the filter's original host context
        // and trusted reminder. Never reuse the cropped first-attempt prompt;
        // re-inject applicable unpublished official rules using known actions
        // from both the request and this retry context.
        const result = await prepare();
        const records = active?.officialRecords ?? [];
        if (result && records.length > 0) {
          const retryText = extractProviderRequestText(upstreamContext);
          const retryActions = actionFactsFor({ context: upstreamContext }, upstreamContext, retryText);
          const injected = injectOfficialMemory(host, upstreamContext, records, {
            ...options,
            requestText: retryText,
            knownActions: retryActions,
          });
          return upstreamFactory(model, injected.context, upstreamOptions);
        }
        return upstreamFactory(model, upstreamContext, upstreamOptions);
      };
    }

    return { wrapCoordinator, wrapUpstreamFactory };
  }

  return { degraded, createRequest };
}
