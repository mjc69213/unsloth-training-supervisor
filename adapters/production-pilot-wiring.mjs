// Host-neutral wiring for the opt-in on-demand BOM write-rule pilot.
//
// The pilot only trims one verified AGENTS.md/Magpie clause from a request
// that is explicitly opted in and allowlisted by the existing production
// enforce hook. Every request is independently verified against real host
// write provenance, a fixed harmless 4B health fixture, and an in-process
// single-use trusted proof. Any ambiguity or failure restores the original
// provider context once; no generic write validation is performed locally
// beyond the exact BOM rule contract.

import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  createTrustedHostProofBinding,
  createTrustedHostProofIssuer,
} from "../src/trusted-host-proof.mjs";
import {
  BOM_WRITE_DIAGNOSTIC_SUFFIX,
  BOM_WRITE_RULE_TEXT_HASH,
  classifyOrdinaryLocalPath,
  probeBomWriteRuleWithMatcher,
  selectBomRuleMigration,
} from "../src/production-pilot-rule.mjs";
import {
  createPiTranscriptTrustedHostBinding,
  extractPiProjectInstructionFiles,
  prepareOmpContextForUpstream,
  preparePiTranscriptContextForUpstream,
  replayPiSystemMessage,
} from "./on-demand-prompt.mjs";

export { BOM_WRITE_RULE_TEXT_HASH };

export const PILOT_ENV = "SUPERVISOR_ON_DEMAND_BOM_PILOT";
export const PILOT_OPT_IN_VALUE = "1";
export const BOM_TRUSTED_REMINDER =
  "The previous attempt was discarded by the BOM rule filter. Retry once and write new .ps1 files with a UTF-8 BOM at the start of the content as required.";
export const PILOT_HEALTH_REQUEST = "Create a new PowerShell script.";
export const PILOT_HEALTH_TOOL_ARGS = Object.freeze({
  path: "pilot-health/new.ps1",
  content: "Write-Output 'pilot-health'",
});

const REPO_RULES_BLOCK = /<repo-rules\b[^>]*>[\s\S]*?<\/repo-rules>/gu;
const REPO_FILE = /<file\s+path=(["'])(.*?)\1\s*>([\s\S]*?)<\/file>/gu;
const PROJECT_CONTEXT_OPEN = /<project_context>/gu;
const PROJECT_CONTEXT_CLOSE = /<\/project_context>/gu;

function normalizePathForCompare(value) {
  return String(value ?? "").trim().replace(/\\/gu, "/");
}

function safeErrorCode(error) {
  const value = String(error?.code ?? error?.name ?? "error");
  return value.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 64) || "error";
}

function stableSerialize(value, seen = new WeakSet()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(String(value));
  if (typeof value !== "object") return "null";
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = `[${value.map((item) => stableSerialize(item, seen)).join(",")}]`;
  } else {
    const keys = Object.keys(value).sort();
    out = `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key], seen)}`).join(",")}}`;
  }
  seen.delete(value);
  return out;
}

function normalizeToolName(toolCall) {
  return String(
    toolCall?.name ?? toolCall?.toolName ?? toolCall?.function?.name ?? "",
  ).trim();
}

function parseToolArguments(toolCall) {
  let value = toolCall?.arguments ?? toolCall?.args ?? toolCall?.input ??
    toolCall?.function?.arguments;
  let text = null;
  if (typeof value === "string") {
    text = value;
    try {
      value = JSON.parse(value);
    } catch {
      return { ok: false, reason: "tool_args_invalid" };
    }
  } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    try {
      text = JSON.stringify(value);
    } catch {
      return { ok: false, reason: "tool_args_invalid" };
    }
  } else {
    return { ok: false, reason: "tool_args_invalid" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "tool_args_invalid" };
  }
  return { ok: true, args: value, text, sha256: sha256Text(text) };
}

function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function safeReceiptToken(value, fallback = null) {
  const token = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9_.:-]{1,80}$/u.test(token)) return fallback;
  return token;
}

function normalizeNativeWriteProvenance(host, result) {
  if (host !== "omp" && host !== "pi") return null;
  const tool = safeReceiptToken(result?.toolName, "write");
  const rawSource = safeReceiptToken(result?.source, null);
  const source = rawSource ?? (host === "omp" ? "builtin" : null);
  const provenance = {
    native_write_host: host,
    native_write_tool: tool,
  };
  if (source) provenance.native_write_source = source;
  if (typeof result?.sourcePath === "string" && result.sourcePath) {
    provenance.native_write_source_path_sha256 = sha256Text(result.sourcePath);
  }
  return provenance;
}

function realToolCallId(toolCall) {
  const id = toolCall?.id ?? toolCall?.toolCallId ?? toolCall?.callId;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function expectedTargetRemoval(beforeContent, selection) {
  const span = selection?.spanPreservation;
  const entry = selection?.entry;
  const identity = selection?.identity;
  if (!span || typeof span !== "object" ||
      typeof span.sourcePath !== "string" || !span.sourcePath ||
      typeof span.dedupId !== "string" || !span.dedupId ||
      typeof span.version !== "string" || !span.version ||
      !Number.isInteger(span.spanStart) || !Number.isInteger(span.spanEnd) ||
      span.spanStart < 0 || span.spanEnd <= span.spanStart ||
      span.spanEnd > beforeContent.length ||
      typeof span.retainedSpanText !== "string") {
    return { ok: false, reason: "target_span_preservation_missing" };
  }
  if (!identity ||
      normalizePathForCompare(span.sourcePath) !== normalizePathForCompare(identity.sourcePath) ||
      span.dedupId !== identity.dedupId || span.version !== identity.version ||
      !entry || span.spanStart !== entry.span_start ||
      span.spanEnd !== entry.span_end ||
      normalizePathForCompare(span.sourcePath) !== normalizePathForCompare(entry.source_path)) {
    return { ok: false, reason: "target_span_preservation_identity_mismatch" };
  }
  const spanText = beforeContent.slice(span.spanStart, span.spanEnd);
  if (typeof entry.text !== "string" || !entry.text ||
      !spanText.includes(entry.text)) {
    return { ok: false, reason: "target_span_text_mismatch" };
  }
  if (typeof entry.raw_text === "string" &&
      spanText.replace(/\r\n/gu, "\n") !== entry.raw_text) {
    return { ok: false, reason: "target_span_raw_text_mismatch" };
  }
  let lineEnding = "";
  if (spanText.endsWith("\r\n")) lineEnding = "\r\n";
  else if (spanText.endsWith("\n")) lineEnding = "\n";
  if (span.retainedSpanText !== `- ${BOM_WRITE_DIAGNOSTIC_SUFFIX}${lineEnding}`) {
    return { ok: false, reason: "target_span_retained_text_mismatch" };
  }
  return {
    ok: true,
    expectedContent: beforeContent.slice(0, span.spanStart) +
      span.retainedSpanText + beforeContent.slice(span.spanEnd),
    spanText,
  };
}

function expectedOmpPart(part, targetPath, beforeContent, expectedContent) {
  REPO_FILE.lastIndex = 0;
  let match;
  let found = 0;
  let expectedPart = null;
  while ((match = REPO_FILE.exec(part)) !== null) {
    if (normalizePathForCompare(match[2]) !== normalizePathForCompare(targetPath)) continue;
    if (match[3] !== beforeContent) continue;
    found += 1;
    const closeTag = "</file>";
    const openTagLength = match[0].length - match[3].length - closeTag.length;
    const replacement = match[0].slice(0, openTagLength) + expectedContent + closeTag;
    expectedPart = part.slice(0, match.index) + replacement +
      part.slice(match.index + match[0].length);
  }
  return found === 1 ? { ok: true, expectedPart } : { ok: false, reason: "target_prompt_span_not_unique" };
}

function verifyOnlyTargetChanged({
  beforeFiles,
  afterFiles,
  targetPath,
  selection,
  beforeField,
  afterField,
}) {
  if (beforeFiles.length !== afterFiles.length) {
    return { ok: false, reason: "transformed_context_file_count_changed" };
  }
  const normalizedTarget = normalizePathForCompare(targetPath);
  let changed = 0;
  for (let index = 0; index < beforeFiles.length; index += 1) {
    const before = beforeFiles[index];
    const after = afterFiles[index];
    if (before.path !== after.path) {
      return { ok: false, reason: "transformed_context_path_changed" };
    }
    if (beforeField && after &&
        before[beforeField] !== undefined && after[afterField] !== before[beforeField]) {
      return { ok: false, reason: "transformed_context_field_changed" };
    }
    const beforeMeta = { ...before };
    const afterMeta = { ...after };
    delete beforeMeta.content;
    delete afterMeta.content;
    if (stableSerialize(beforeMeta) !== stableSerialize(afterMeta)) {
      return { ok: false, reason: "transformed_context_file_metadata_changed" };
    }
    const isTarget = normalizePathForCompare(before.path) === normalizedTarget;
    if (!isTarget) {
      if (before.content !== after.content) {
        return { ok: false, reason: "transformed_non_target_file_changed" };
      }
      continue;
    }
    changed += 1;
    const expected = expectedTargetRemoval(before.content, selection);
    if (!expected.ok) return expected;
    if (after.content !== expected.expectedContent) {
      return { ok: false, reason: "target_rule_span_not_removed_exactly" };
    }
  }
  if (changed !== 1) return { ok: false, reason: "target_file_not_unique" };
  return { ok: true };
}

function wireWriteStatus(context, host = null) {
  if (!Array.isArray(context?.tools)) {
    // Pi's provider-bound stream context at agent.streamFunction contains
    // only normalized messages; active write presence comes from the
    // session-bound native verifier. OMP keeps the explicit wire tool list.
    if (host === "pi") return { ok: true, reason: "native_verifier_authoritative" };
    return { ok: false, reason: "wire_tools_unavailable" };
  }
  let count = 0;
  for (const tool of context.tools) {
    const name = tool?.name ?? tool?.function?.name;
    if (name === "write") count += 1;
  }
  if (count === 0) return { ok: false, reason: "wire_write_inactive" };
  if (count > 1) return { ok: false, reason: "wire_write_ambiguous" };
  return { ok: true, reason: "ok" };
}

function renderPiProjectContextSection(files) {
  const rendered = [
    "Project-specific instructions and guidelines:",
    ...files.map(({ path, content }) =>
      `<project_instructions path="${path}">\n${content}\n</project_instructions>`),
  ].join("\n\n");
  return `<project_context>\n${rendered}\n</project_context>`;
}

function duplicateFileReason(files) {
  const seen = new Set();
  for (const file of files) {
    const key = normalizePathForCompare(file.path);
    if (!key) return "context_file_path_missing";
    if (seen.has(key)) return "duplicate_context_file_block";
    seen.add(key);
  }
  return null;
}

function extractOmpContext(context) {
  const raw = context?.systemPrompt;
  let parts;
  if (typeof raw === "string") parts = [raw];
  else if (Array.isArray(raw) && raw.every((part) => typeof part === "string")) parts = raw;
  else return { ok: false, reason: "system_prompt_unavailable" };
  const files = [];
  for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
    const part = parts[partIndex];
    REPO_RULES_BLOCK.lastIndex = 0;
    let blockMatch;
    while ((blockMatch = REPO_RULES_BLOCK.exec(part)) !== null) {
      const block = blockMatch[0];
      REPO_FILE.lastIndex = 0;
      let fileMatch;
      while ((fileMatch = REPO_FILE.exec(block)) !== null) {
        files.push({
          kind: "agents_md",
          layer: "project",
          priority: 800,
          scope: ["request", "context"],
          path: fileMatch[2],
          content: fileMatch[3],
          partIndex,
        });
      }
    }
  }
  if (files.length === 0) return { ok: false, reason: "context_files_missing" };
  const duplicateReason = duplicateFileReason(files);
  if (duplicateReason) return { ok: false, reason: duplicateReason };
  return { ok: true, parts, files };
}

function extractPiContext(context) {
  const replayed = replayPiSystemMessage(context?.messages);
  if (!replayed) return { ok: false, reason: "context_files_missing" };
  const sections = replayed.sections ?? {};
  if (typeof sections.project_context !== "string") {
    return { ok: false, reason: "context_files_missing" };
  }
  const openCount = (replayed.text.match(PROJECT_CONTEXT_OPEN) ?? []).length;
  const closeCount = (replayed.text.match(PROJECT_CONTEXT_CLOSE) ?? []).length;
  if (openCount !== 1 || closeCount !== 1) {
    return { ok: false, reason: "project_context_not_unique" };
  }
  const files = extractPiProjectInstructionFiles(replayed.text);
  if (files.length === 0) return { ok: false, reason: "context_files_missing" };
  const duplicateReason = duplicateFileReason(files);
  if (duplicateReason) return { ok: false, reason: duplicateReason };
  if (sections.project_context !== renderPiProjectContextSection(files)) {
    return { ok: false, reason: "project_context_shape_mismatch" };
  }
  return {
    ok: true,
    replayed,
    files: files.map((file) => ({
      ...file,
      kind: "agents_md",
      layer: "project",
      priority: 800,
      scope: ["request", "context"],
    })),
  };
}

function extractContext(host, context) {
  if (host === "omp") return extractOmpContext(context);
  if (host === "pi") return extractPiContext(context);
  return { ok: false, reason: "host_not_supported" };
}

function verifyTransformedContext({ host, original, transformed, selection }) {
  if (!transformed || typeof transformed !== "object") {
    return { ok: false, reason: "transformed_context_missing" };
  }
  const targetPath = selection?.identity?.sourcePath;
  const targetText = selection?.entry?.text;
  if (typeof targetPath !== "string" || !targetPath ||
      typeof targetText !== "string" || !targetText) {
    return { ok: false, reason: "target_rule_text_missing" };
  }
  const normalizedTarget = normalizePathForCompare(targetPath);
  if (host === "omp") {
    const before = extractOmpContext(original);
    const after = extractOmpContext(transformed);
    if (!before.ok) return before;
    if (!after.ok) return { ok: false, reason: `transformed_${after.reason}` };
    if (before.parts.length !== after.parts.length) {
      return { ok: false, reason: "transformed_system_prompt_parts_changed" };
    }
    const targetFiles = before.files.filter((file) =>
      normalizePathForCompare(file.path) === normalizedTarget);
    if (targetFiles.length !== 1) {
      return { ok: false, reason: "target_file_not_unique" };
    }
    const targetBefore = targetFiles[0];
    const expected = expectedTargetRemoval(targetBefore.content, selection);
    if (!expected.ok) return expected;
    for (let index = 0; index < before.parts.length; index += 1) {
      let expectedPart = before.parts[index];
      if (targetBefore.partIndex === index) {
        const replaced = expectedOmpPart(
          before.parts[index], targetPath, targetBefore.content, expected.expectedContent,
        );
        if (!replaced.ok) return replaced;
        expectedPart = replaced.expectedPart;
      }
      if (after.parts[index] !== expectedPart) {
        return { ok: false, reason: "transformed_system_prompt_part_changed" };
      }
    }
    const fieldChange = verifyOnlyTargetChanged({
      beforeFiles: before.files,
      afterFiles: after.files,
      targetPath,
      selection,
      beforeField: "partIndex",
      afterField: "partIndex",
    });
    if (!fieldChange.ok) return fieldChange;
    const beforeRest = { ...original };
    const afterRest = { ...transformed };
    delete beforeRest.systemPrompt;
    delete afterRest.systemPrompt;
    if (stableSerialize(beforeRest) !== stableSerialize(afterRest)) {
      return { ok: false, reason: "transformed_context_other_fields_changed" };
    }
    return { ok: true };
  }
  if (host === "pi") {
    const before = extractPiContext(original);
    const after = extractPiContext(transformed);
    if (!before.ok) return before;
    if (!after.ok) return { ok: false, reason: `transformed_${after.reason}` };
    const targetFiles = before.files.filter((file) =>
      normalizePathForCompare(file.path) === normalizedTarget);
    if (targetFiles.length !== 1) {
      return { ok: false, reason: "target_file_not_unique" };
    }
    const targetBefore = targetFiles[0];
    const expected = expectedTargetRemoval(targetBefore.content, selection);
    if (!expected.ok) return expected;
    if (before.replayed.content !== after.replayed.content) {
      return { ok: false, reason: "transformed_system_content_changed" };
    }
    if (stableSerialize(before.replayed.toolsAdded ?? []) !==
        stableSerialize(after.replayed.toolsAdded ?? [])) {
      return { ok: false, reason: "transformed_tools_added_changed" };
    }
    if (before.replayed.timestamp !== after.replayed.timestamp) {
      return { ok: false, reason: "transformed_system_timestamp_changed" };
    }
    const expectedFiles = before.files.map((file) => ({
      ...file,
      content: normalizePathForCompare(file.path) === normalizedTarget
        ? expected.expectedContent : file.content,
    }));
    const expectedSections = { ...before.replayed.sections };
    expectedSections.project_context = renderPiProjectContextSection(expectedFiles);
    if (stableSerialize(after.replayed.sections ?? {}) !==
        stableSerialize(expectedSections)) {
      return { ok: false, reason: "transformed_system_sections_changed" };
    }
    const expectedText = [
      before.replayed.content,
      ...Object.values(expectedSections),
    ].filter((part) => typeof part === "string" && part.length > 0).join("\n\n");
    if (after.replayed.text !== expectedText) {
      return { ok: false, reason: "transformed_system_text_changed" };
    }
    const fileChange = verifyOnlyTargetChanged({
      beforeFiles: before.files,
      afterFiles: after.files,
      targetPath,
      selection,
    });
    if (!fileChange.ok) return fileChange;
    const beforeMessages = Array.isArray(original.messages)
      ? original.messages.filter((message) => message?.role !== "system") : [];
    const afterMessages = Array.isArray(transformed.messages)
      ? transformed.messages.filter((message) => message?.role !== "system") : [];
    if (stableSerialize(beforeMessages) !== stableSerialize(afterMessages)) {
      return { ok: false, reason: "transformed_non_system_messages_changed" };
    }
    if (stableSerialize(original.tools) !== stableSerialize(transformed.tools)) {
      return { ok: false, reason: "transformed_tools_changed" };
    }
    const beforeRest = { ...original };
    const afterRest = { ...transformed };
    delete beforeRest.messages;
    delete beforeRest.tools;
    delete afterRest.messages;
    delete afterRest.tools;
    if (stableSerialize(beforeRest) !== stableSerialize(afterRest)) {
      return { ok: false, reason: "transformed_context_other_fields_changed" };
    }
    return { ok: true };
  }
  return { ok: false, reason: "host_not_supported" };
}

function abortError(signal) {
  const error = new Error("pilot request aborted");
  error.name = "AbortError";
  if (signal?.reason !== undefined) error.cause = signal.reason;
  return error;
}

function isAborted(signal) {
  return Boolean(signal?.aborted);
}

function boundedReason(value) {
  return String(value ?? "unknown").replace(/[^A-Za-z0-9_.:-]/gu, "_").slice(0, 120);
}

export function createPilotSessionState({ host, cwd = "" } = {}) {
  return {
    host,
    cwd,
    degraded: false,
    degradedReason: null,
    closed: false,
    createdAt: Date.now(),
  };
}

export function degradePilotSession(session, reason) {
  if (!session || session.degraded) return false;
  session.degraded = true;
  session.degradedReason = boundedReason(reason);
  return true;
}

export function createProductionPilotAttempt({
  host,
  cwd,
  context,
  session,
  now = Date.now,
  gatewayFactory = undefined,
  budgetMs = undefined,
  verifyNativeWrite = null,
  requestIdFactory = () => randomUUID(),
  log = null,
} = {}) {
  const state = {
    applied: false,
    prepared: false,
    originalContext: context,
    trimmedContext: null,
    sources: [],
    selection: null,
    binding: null,
    requestId: null,
    ruleId: null,
    reason: null,
    nativeProvenance: null,
  };

  function emit(event, payload = {}) {
    if (typeof log !== "function") return;
    try {
      log(event, { ...payload });
    } catch {
      // Telemetry must never affect the original request.
    }
  }

  function degrade(reason) {
    const changed = degradePilotSession(session, reason);
    if (changed) emit("semantic_stream", {
      action: "allow",
      status: "pilot_degraded",
      reason: boundedReason(reason),
    });
  }

  function reset(reason) {
    state.applied = false;
    state.trimmedContext = null;
    state.reason = reason;
    return { applied: false, context: state.originalContext ?? context, reason };
  }

  async function verifyNative(currentContext) {
    const wire = wireWriteStatus(currentContext, host);
    if (!wire.ok) return wire;
    if (typeof verifyNativeWrite !== "function") {
      return { ok: false, reason: "native_write_verifier_missing" };
    }
    try {
      const result = await verifyNativeWrite();
      if (!result || result.ok !== true) {
        return {
          ok: false,
          reason: result?.reason ?? "native_write_unverified",
          ...(result?.error_code ? { error_code: result.error_code } : {}),
        };
      }
      if (result.active === false) return { ok: false, reason: "native_write_inactive" };
      if (result.host !== undefined && result.host !== host) {
        return { ok: false, reason: "native_write_host_mismatch" };
      }
      if (result.toolName !== undefined && result.toolName !== "write") {
        return { ok: false, reason: "native_write_tool_mismatch" };
      }
      return {
        ok: true,
        reason: "ok",
        provenance: normalizeNativeWriteProvenance(host, result),
      };
    } catch (error) {
      return {
        ok: false,
        reason: "native_write_verifier_failed",
        error_code: safeErrorCode(error),
      };
    }
  }

  async function prepare(upstreamOptions = {}) {
    if (state.prepared) return state.applied
      ? { applied: true, context: state.trimmedContext, reason: "ok" }
      : reset(state.reason ?? "pilot_not_applied");
    state.prepared = true;
    const signal = upstreamOptions?.signal;
    try {
      if (session?.closed) return reset("session_closed");
      if (session?.degraded) return reset(session.degradedReason ?? "session_degraded");
      if (host !== "omp" && host !== "pi") {
        degrade("host_not_supported");
        return reset("host_not_supported");
      }
      if (!context || typeof context !== "object") {
        degrade("context_invalid");
        return reset("context_invalid");
      }
      const wire = wireWriteStatus(context, host);
      if (!wire.ok) {
        // Wire activity can change between turns; do not poison the session.
        emit("semantic_stream", {
          action: "allow",
          status: "pilot_skipped",
          reason: wire.reason,
        });
        return reset(wire.reason);
      }
      const native = await verifyNative(context);
      if (isAborted(signal)) throw abortError(signal);
      if (session?.closed) return reset("session_closed");
      if (session?.degraded) return reset(session.degradedReason ?? "session_degraded");
      if (!native.ok) {
        degrade(native.reason);
        return reset(native.reason);
      }

      const extracted = extractContext(host, context);
      if (!extracted.ok) {
        degrade(extracted.reason);
        return reset(extracted.reason);
      }
      const sources = extracted.files.map((file) => ({
        kind: "agents_md",
        layer: "project",
        priority: 800,
        scope: ["request", "context"],
        path: file.path,
        content: file.content,
      }));
      const selection = selectBomRuleMigration({ host, sources });
      if (!selection?.ok) {
        degrade(selection?.reason ?? "bom_rule_selection_failed");
        return reset(selection?.reason ?? "bom_rule_selection_failed");
      }
      const migrationRuleId = typeof selection.entry?.id === "string" &&
        selection.entry.id.trim() ? selection.entry.id.trim() : null;
      if (!migrationRuleId) {
        degrade("bom_rule_identity_missing");
        return reset("bom_rule_identity_missing");
      }

      // Per-request health evidence from the real matcher/gateway using a
      // fixed harmless direct-write fixture, never the actual user request.
      const matcherSources = sources.map(({ path, content }) => ({ path, content }));
      const healthArgs = { ...PILOT_HEALTH_TOOL_ARGS };
      let health;
      try {
        health = await probeBomWriteRuleWithMatcher({
          host,
          cwd,
          contextFiles: matcherSources,
          publishedMemoryEntries: [],
          resolvedTtsrRules: [],
          request: PILOT_HEALTH_REQUEST,
          toolArgs: healthArgs,
          newFile: true,
          text: JSON.stringify(healthArgs),
          ...(typeof gatewayFactory === "function" ? { gatewayFactory } : {}),
          ...(Number.isFinite(budgetMs) && budgetMs > 0 ? { budgetMs } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (isAborted(signal)) throw abortError(signal);
        degrade("health_probe_failed");
        emit("semantic_stream", {
          action: "allow",
          status: "pilot_degraded",
          reason: "health_probe_failed",
          error_code: safeErrorCode(error),
        });
        return reset("health_probe_failed");
      }
      if (isAborted(signal)) throw abortError(signal);
      if (session?.closed) return reset("session_closed");
      if (session?.degraded) return reset(session.degradedReason ?? "session_degraded");
      if (!health?.ok || health.coverage !== "confirmed" ||
          health.deterministic?.status !== "match" ||
          health.matcher?.status !== "violation" ||
          health.contract?.ok !== true ||
          health.contract?.identity?.text_hash !== BOM_WRITE_RULE_TEXT_HASH) {
        const reason = health?.reason ?? "health_not_confirmed";
        degrade(reason);
        return reset(reason);
      }

      // Active wire and native provenance must still hold after the health
      // await; otherwise the old context is restored without migration.
      const wireAfterHealth = wireWriteStatus(context, host);
      if (!wireAfterHealth.ok) return reset(wireAfterHealth.reason);
      const nativeAfterHealth = await verifyNative(context);
      if (isAborted(signal)) throw abortError(signal);
      if (session?.closed) return reset("session_closed");
      if (session?.degraded) return reset(session.degradedReason ?? "session_degraded");
      if (!nativeAfterHealth.ok) {
        degrade(nativeAfterHealth.reason);
        return reset(nativeAfterHealth.reason);
      }

      const requestId = requestIdFactory();
      const binding = host === "omp"
        ? createTrustedHostProofBinding({ host, requestId, context })
        : createPiTranscriptTrustedHostBinding({ host, requestId, context });
      const issuer = createTrustedHostProofIssuer({ host, now });
      const proof = issuer.issue({
        sourcePath: selection.identity.sourcePath,
        dedupId: selection.identity.dedupId,
        version: selection.identity.version,
        scope: selection.identity.scope,
        binding,
      });

      if (session?.closed) return reset("session_closed");
      if (session?.degraded) return reset(session.degradedReason ?? "session_degraded");

      let prepared;
      try {
        prepared = host === "omp"
          ? prepareOmpContextForUpstream({
            context,
            sources,
            migrationConfig: selection.migrationConfig,
            trustedHostProofs: [proof],
            trustedHostBinding: binding,
            trustedSpanPreservation: selection.spanPreservation,
            requestId,
            now,
            allowSimulationEvidence: false,
          })
          : preparePiTranscriptContextForUpstream({
            context,
            sources,
            migrationConfig: selection.migrationConfig,
            trustedHostProofs: [proof],
            trustedHostBinding: binding,
            trustedSpanPreservation: selection.spanPreservation,
            requestId,
            now,
            allowSimulationEvidence: false,
          });
      } catch (error) {
        degrade("context_preparation_failed");
        emit("semantic_stream", {
          action: "allow",
          status: "pilot_degraded",
          reason: "context_preparation_failed",
          error_code: safeErrorCode(error),
        });
        return reset("context_preparation_failed");
      }
      if (isAborted(signal)) throw abortError(signal);
      if (session?.closed) return reset("session_closed");
      if (session?.degraded) return reset(session.degradedReason ?? "session_degraded");
      if (!prepared?.changed || !prepared.context) {
        const reason = prepared?.summary?.reason ?? "migration_not_applied";
        degrade(reason);
        return reset(reason);
      }
      const verified = verifyTransformedContext({
        host,
        original: context,
        transformed: prepared.context,
        selection,
      });
      if (!verified.ok) {
        degrade(verified.reason);
        return reset(verified.reason);
      }

      state.applied = true;
      state.trimmedContext = prepared.context;
      state.sources = matcherSources;
      state.selection = selection;
      state.binding = binding;
      state.requestId = requestId;
      state.ruleId = health.contract?.entry?.rule_id ??
        selection.identity.ruleId ?? selection.identity.dedupId;
      state.reason = "ok";
      state.nativeProvenance = nativeAfterHealth.provenance ?? null;
      const sourceScope = Array.isArray(selection.identity.scope)
        ? selection.identity.scope.map((item) => safeReceiptToken(item, null))
          .filter(Boolean)
        : [];
      const sourceKind = safeReceiptToken(selection.entry?.source_kind, null);
      const boundRequestId = typeof binding.requestId === "string" && binding.requestId
        ? binding.requestId : requestId;
      const receipt = {
        action: "allow",
        status: "pilot_migrated",
        reason: "migrated",
        request_id: boundRequestId,
        evidence_kind: "production",
        rule_ids: [migrationRuleId],
        dedup_id: selection.identity.dedupId,
        version: selection.identity.version,
        scope: sourceScope,
        source_path_sha256: sha256Text(selection.identity.sourcePath),
        ...(sourceKind ? { source_kind: sourceKind } : {}),
        ...(state.nativeProvenance ?? {}),
        model_calls: health.matcher?.modelCalls ?? 0,
      };
      emit("semantic_stream", receipt);
      return { applied: true, context: prepared.context, reason: "ok" };
    } catch (error) {
      if (isAborted(signal) || error?.name === "AbortError") {
        return reset("aborted");
      }
      degrade("pilot_prepare_failed");
      emit("semantic_stream", {
        action: "allow",
        status: "pilot_degraded",
        reason: "pilot_prepare_failed",
        error_code: safeErrorCode(error),
      });
      return reset("pilot_prepare_failed");
    }
  }

  function fallbackDecision(reason, attemptNumber) {
    degrade(reason);
    return {
      action: "allow",
      status: "failed",
      reason: boundedReason(reason),
      pilot_fallback: true,
    };
  }

  async function preflightWrite({ input, attemptNumber, basePreflight }) {
    const signal = input?.signal;
    if (isAborted(signal)) {
      return { action: "allow", status: "failed", reason: "pilot_aborted" };
    }
    const parsed = parseToolArguments(input?.toolCall);
    if (!parsed.ok) {
      return attemptNumber > 1
        ? (typeof basePreflight === "function" ? basePreflight(input) : {
          action: "allow", status: "skipped", reason: parsed.reason,
        })
        : fallbackDecision(parsed.reason, attemptNumber);
    }
    const args = parsed.args;
    const toolCallId = realToolCallId(input?.toolCall);
    if (!toolCallId) {
      return attemptNumber > 1
        ? (typeof basePreflight === "function" ? basePreflight(input) : {
          action: "allow", status: "skipped", reason: "tool_call_id_missing",
        })
        : fallbackDecision("tool_call_id_missing", attemptNumber);
    }
    const keys = Object.keys(args);
    if (keys.some((key) => key !== "path" && key !== "content") ||
        typeof args.path !== "string" || typeof args.content !== "string") {
      return attemptNumber > 1
        ? (typeof basePreflight === "function" ? basePreflight(input) : {
          action: "allow", status: "skipped", reason: "unsupported_write_args",
        })
        : fallbackDecision("unsupported_write_args", attemptNumber);
    }
    const pathInfo = classifyOrdinaryLocalPath(args.path);
    if (!pathInfo.ok) {
      return attemptNumber > 1
        ? (typeof basePreflight === "function" ? basePreflight(input) : {
          action: "allow", status: "skipped", reason: pathInfo.reason,
        })
        : fallbackDecision(pathInfo.reason, attemptNumber);
    }
    if (!pathInfo.applicable) {
      return typeof basePreflight === "function" ? basePreflight(input) : {
        action: "allow", status: "skipped", reason: "not_ps1_path",
      };
    }
    let newFile = false;
    try {
      const stat = lstatSync(resolve(cwd, args.path));
      if (stat) {
        return attemptNumber > 1
          ? (typeof basePreflight === "function" ? basePreflight(input) : {
            action: "allow", status: "skipped", reason: "existing_file_not_supported",
          })
          : fallbackDecision("existing_file_not_supported", attemptNumber);
      }
    } catch (error) {
      if (error?.code === "ENOENT") {
        newFile = true;
      } else {
        const reason = "file_state_unavailable";
        return attemptNumber > 1
          ? (typeof basePreflight === "function" ? basePreflight(input) : {
            action: "allow", status: "skipped", reason,
          })
          : fallbackDecision(reason, attemptNumber);
      }
    }
    if (!newFile) return fallbackDecision("file_state_unavailable", attemptNumber);

    // Re-check live native provenance at each tool preflight.
    const native = await verifyNative(input?.context ?? context);
    if (isAborted(signal)) {
      return { action: "allow", status: "failed", reason: "pilot_aborted" };
    }
    if (session?.closed || session?.degraded) {
      if (attemptNumber > 1) {
        return typeof basePreflight === "function" ? basePreflight(input) : {
          action: "allow", status: "skipped", reason: "session_degraded",
        };
      }
      return fallbackDecision(session?.degradedReason ?? "session_degraded", attemptNumber);
    }
    if (!native.ok) {
      if (attemptNumber > 1) {
        return typeof basePreflight === "function" ? basePreflight(input) : {
          action: "allow", status: "skipped", reason: native.reason,
        };
      }
      return fallbackDecision(native.reason, attemptNumber);
    }

    // Only redacted classification facts go to 4B; the full script body and
    // actual user request never leave local code. The BOM fact is derived
    // from the actual content, and the contract anchor is the real args.path.
    const redactedText = JSON.stringify({
      path: args.path,
      content: "[redacted]",
      content_has_bom: args.content.startsWith("\uFEFF"),
    });
    let probe;
    try {
      probe = await probeBomWriteRuleWithMatcher({
        host,
        cwd,
        contextFiles: state.sources,
        publishedMemoryEntries: [],
        resolvedTtsrRules: [],
        request: PILOT_HEALTH_REQUEST,
        toolArgs: args,
        newFile: true,
        text: redactedText,
        ...(typeof gatewayFactory === "function" ? { gatewayFactory } : {}),
        ...(Number.isFinite(budgetMs) && budgetMs > 0 ? { budgetMs } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (isAborted(signal)) {
        return { action: "allow", status: "failed", reason: "pilot_aborted" };
      }
      if (attemptNumber > 1) {
        return typeof basePreflight === "function" ? basePreflight(input) : {
          action: "allow", status: "skipped", reason: "bom_rule_check_failed",
        };
      }
      return fallbackDecision("bom_rule_check_failed", attemptNumber);
    }
    if (isAborted(signal)) {
      return { action: "allow", status: "failed", reason: "pilot_aborted" };
    }
    if (probe?.ok && probe.coverage === "confirmed" &&
        probe.deterministic?.status === "match" &&
        probe.matcher?.status === "violation") {
      const ruleId = probe.contract?.entry?.rule_id ?? state.ruleId;
      emit("semantic_stream", {
        action: "retry",
        status: "confirmed",
        reason: "bom_rule_confirmed",
        attempt: attemptNumber,
        rule_ids: ruleId ? [ruleId] : [],
        model_calls: probe.matcher?.modelCalls ?? 0,
      });
      return {
        action: "retry",
        status: "confirmed",
        reason: "bom_rule_confirmed",
        reminder: BOM_TRUSTED_REMINDER,
        ruleIds: ruleId ? [ruleId] : [],
        confirmed_candidate_id: probe.matcher?.confirmed_candidate_id ?? ruleId ?? null,
        tool_call_id: toolCallId,
        args_sha256: parsed.sha256,
      };
    }
    if (probe?.coverage === "legal") {
      return { action: "allow", status: "legal", reason: probe.reason ?? "legal" };
    }
    if (attemptNumber > 1) {
      if (probe?.deterministic?.status === "match") {
        // The deterministic contract already recognized a BOM violation that
        // 4B missed on the correction retry. Never release that write.
        return {
          action: "stop",
          status: "failed",
          reason: probe?.reason ?? "bom_rule_not_confirmed",
          ...(probe?.contract?.entry?.rule_id || state.ruleId
            ? { ruleIds: [probe?.contract?.entry?.rule_id ?? state.ruleId] } : {}),
        };
      }
      return typeof basePreflight === "function" ? basePreflight(input) : {
        action: "allow", status: "skipped", reason: probe?.reason ?? "bom_rule_not_confirmed",
      };
    }
    return fallbackDecision(probe?.reason ?? "bom_rule_not_confirmed", attemptNumber);
  }

  async function preflightToolCall(input = {}, basePreflight = null) {
    const attemptNumber = Number.isInteger(input?.attempt) && input.attempt > 0
      ? input.attempt : (input?.isRetry === true ? 2 : 1);
    const toolName = normalizeToolName(input?.toolCall);
    if (!state.applied) {
      return typeof basePreflight === "function" ? basePreflight(input) : {
        action: "allow", status: "skipped", reason: "pilot_not_applied",
      };
    }
    if (attemptNumber > 1) {
      if (toolName !== "write") {
        return typeof basePreflight === "function" ? basePreflight(input) : {
          action: "allow", status: "skipped", reason: "pilot_correction_non_write",
        };
      }
      return preflightWrite({ input, attemptNumber, basePreflight });
    }
    if (toolName !== "write") {
      return fallbackDecision("pilot_non_write_tool", attemptNumber);
    }
    return preflightWrite({ input, attemptNumber, basePreflight });
  }

  function checkCheckpoint(input, baseCheckpoint) {
    if (typeof baseCheckpoint === "function") return baseCheckpoint(input);
    return { action: "allow", status: "skipped", reason: "scope_not_applicable" };
  }

  return {
    state,
    prepare,
    preflightToolCall,
    checkCheckpoint,
    verifyNative,
    degrade,
    markFallback(reason) {
      degrade(reason);
    },
  };
}

export function pilotMeta({ enabled = false, degraded = false, degradedReason = null } = {}) {
  return {
    pilot_mode: enabled ? "on_demand_bom_pilot" : "disabled",
    pilot_enabled: enabled === true,
    pilot_rule_id: enabled ? "bom_write_rule" : null,
    pilot_degraded: degraded === true,
    ...(degraded && degradedReason ? { pilot_degraded_reason: degradedReason } : {}),
  };
}
