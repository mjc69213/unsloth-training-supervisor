// Production-like Pi semantic coordinator factory.
//
// Reuses the shared semantic stream coordinator and the official shadow
// gateway; this module only adapts Pi's request context into the shared
// host snapshot contract. Explicit context.resolvedTtsrRules wins; otherwise
// Pi TTSR rules are loaded synchronously from the pure project rule-source
// module. A loader failure is reported as unavailable and remains fail-open.

import { createShadowGateway } from "./shadow-gateway.mjs";
import {
  createSemanticStreamCoordinator,
  extractContextFilesFromSystemPrompt,
} from "./semantic-stream-coordinator.mjs";
import { loadPiTtsrRules } from "../src/ttsr-rules-source.mjs";
import { replayPiSystemPromptText } from "./on-demand-prompt.mjs";

function piPromptContentText(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => (typeof part === "string" ? part : (part && typeof part.text === "string" ? part.text : "")))
    .join("\n");
}

export function extractPiSystemPromptText(context = {}) {
  const ctx = context && typeof context === "object" ? context : {};
  const parts = [];
  if (typeof ctx.systemPrompt === "string" && ctx.systemPrompt) parts.push(ctx.systemPrompt);
  else if (Array.isArray(ctx.systemPrompt)) parts.push(piPromptContentText(ctx.systemPrompt));
  const replayed = replayPiSystemPromptText(ctx);
  if (replayed) parts.push(replayed);
  return parts.join("\n\n");
}

function extractPiProjectInstructions(systemPrompt) {
  const raw = typeof systemPrompt === "string" ? systemPrompt : "";
  const blocks = [];
  const pattern = /<project_instructions(?:\s+path="([^"]*)")?>([\s\S]*?)<\/project_instructions>/gu;
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    blocks.push({
      path: match[1] || "AGENTS.md",
      content: String(match[2] ?? "").replace(/^\r?\n/u, "").replace(/\r?\n$/u, ""),
    });
  }
  return blocks;
}

export function buildPiSnapshotInput(context = {}, {
  cwd,
  signal,
  home,
  env,
  ttsrRulesLoader,
} = {}) {
  const ctx = context && typeof context === "object" ? context : {};
  const explicitFiles = Array.isArray(ctx.contextFiles) ? ctx.contextFiles : null;
  const explicitTtsr = Array.isArray(ctx.resolvedTtsrRules) ? ctx.resolvedTtsrRules : null;
  const promptText = extractPiSystemPromptText(ctx);
  const promptFiles = explicitFiles ?? [
    ...extractContextFilesFromSystemPrompt(promptText),
    ...extractPiProjectInstructions(promptText),
  ];
  const snapshotContextCwd = typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : cwd;

  let resolvedTtsrRules = [];
  let resolvedTtsrRulesStatus = "unavailable";
  let resolvedTtsrRulesReason = null;
  let resolvedTtsrRulesSource = "src/ttsr-rules-source.mjs";
  if (explicitTtsr !== null) {
    resolvedTtsrRules = explicitTtsr;
    resolvedTtsrRulesStatus = explicitTtsr.length > 0 ? "provided" : "unavailable";
    if (explicitTtsr.length === 0) resolvedTtsrRulesReason = "explicit_empty";
    resolvedTtsrRulesSource = "context.resolvedTtsrRules";
  } else {
    const usesCallerLoader = typeof ttsrRulesLoader === "function";
    const loader = usesCallerLoader ? ttsrRulesLoader : loadPiTtsrRules;
    try {
      const loaded = loader({ cwd: snapshotContextCwd, home, env });
      if (loaded?.status === "ok" && Array.isArray(loaded.rules)) {
        resolvedTtsrRules = loaded.rules;
        if (usesCallerLoader) {
          resolvedTtsrRulesStatus = "provided";
        } else {
          resolvedTtsrRulesStatus = "advisory";
          resolvedTtsrRulesReason = loaded?.reason ?? "directory_advisory";
        }
      } else {
        resolvedTtsrRulesReason = loaded?.reason ?? "unavailable";
      }
    } catch (error) {
      resolvedTtsrRulesReason = typeof error?.code === "string" && error.code
        ? error.code
        : (typeof error?.name === "string" && error.name ? error.name : "loader_failed");
    }
  }

  return {
    host: "pi",
    ...(snapshotContextCwd ? { cwd: snapshotContextCwd } : {}),
    contextFiles: promptFiles,
    resolvedTtsrRules,
    publishedMemoryEntries: [],
    extraEntries: [],
    includeMemoryCatalog: true,
    signal,
    snapshotMeta: {
      origin: "pi_context_systemPrompt",
      context_files_source: explicitFiles ? "context.contextFiles" : "context.systemPrompt:<repo-rules|project_instructions>",
      context_files_count: promptFiles.length,
      resolved_ttsr_rules_status: resolvedTtsrRulesStatus,
      resolved_ttsr_rules_source: resolvedTtsrRulesSource,
      ...(resolvedTtsrRulesReason ? { resolved_ttsr_rules_reason: resolvedTtsrRulesReason } : {}),
      memory_catalog_source: "coordinator_default",
    },
  };
}

export function createPiSemanticCoordinator(options = {}) {
  const {
    cwd,
    env = process.env,
    fetch: injectedFetch,
    gatewayFactory,
    ttsrRulesLoader,
    ...rest
  } = options;
  const resolvedGatewayFactory = gatewayFactory ?? (typeof injectedFetch === "function"
    ? (gatewayOptions = {}) => createShadowGateway({ ...gatewayOptions, fetch: injectedFetch })
    : createShadowGateway);
  const coordinator = createSemanticStreamCoordinator({
    host: "pi",
    ...(typeof cwd === "string" && cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
    ...rest,
    gatewayFactory: resolvedGatewayFactory,
  });
  const originalPrepareSnapshot = coordinator.prepareSnapshot;
  coordinator.prepareForContext = (context, prepareOptions = {}) =>
    preparePiSnapshot(coordinator, context, {
      cwd: prepareOptions.cwd ?? cwd,
      signal: prepareOptions.signal,
      log: prepareOptions.log,
      env: prepareOptions.env ?? env,
      home: prepareOptions.home,
      ttsrRulesLoader: prepareOptions.ttsrRulesLoader ?? ttsrRulesLoader,
    });
  coordinator._originalPrepareSnapshot = originalPrepareSnapshot;
  return coordinator;
}

export async function preparePiSnapshot(coordinator, context = {}, {
  cwd,
  signal,
  log = () => {},
  home,
  env,
  ttsrRulesLoader,
} = {}) {
  if (!coordinator || typeof coordinator.prepareSnapshot !== "function") {
    log("rule_snapshot", {
      status: "unavailable",
      reason: "prepare_snapshot_unavailable",
      context_files_count: 0,
      resolved_ttsr_rules_status: "unavailable",
    });
    return { ok: false, reason: "prepare_snapshot_unavailable", context_files_count: 0 };
  }
  const input = buildPiSnapshotInput(context, { cwd, signal, home, env, ttsrRulesLoader });
  try {
    const snapshot = await coordinator.prepareSnapshot(input);
    const ruleCount = Array.isArray(snapshot?.index?.entries) ? snapshot.index.entries.length : 0;
    const ready = Boolean(snapshot?.index);
    const status = ready ? "ready" : "unavailable";
    log("rule_snapshot", {
      status,
      reason: ready ? "ok" : "empty_rule_snapshot",
      rule_count: ruleCount,
      catalog_hash: snapshot?.index?.catalog_hash ?? null,
      snapshot_origin: input.snapshotMeta.origin,
      context_files_count: input.snapshotMeta.context_files_count,
      resolved_ttsr_rules_status: input.snapshotMeta.resolved_ttsr_rules_status,
      ...(input.snapshotMeta.resolved_ttsr_rules_reason
        ? { resolved_ttsr_rules_reason: input.snapshotMeta.resolved_ttsr_rules_reason }
        : {}),
    });
    const snapshotSummary = {
      ok: ready,
      snapshot,
      reason: ready ? "ok" : "empty_rule_snapshot",
      rule_count: ruleCount,
      context_files_count: input.snapshotMeta.context_files_count,
      resolved_ttsr_rules_status: input.snapshotMeta.resolved_ttsr_rules_status,
      ...(input.snapshotMeta.resolved_ttsr_rules_reason
        ? { resolved_ttsr_rules_reason: input.snapshotMeta.resolved_ttsr_rules_reason }
        : {}),
    };
    return snapshotSummary;
  } catch (error) {
    const errorCode = typeof error?.code === "string" && error.code
      ? error.code
      : (typeof error?.name === "string" && error.name ? error.name : "failed");
    log("rule_snapshot", {
      status: "unavailable",
      reason: "snapshot_prepare_failed",
      error_code: errorCode,
      context_files_count: input.snapshotMeta.context_files_count,
      resolved_ttsr_rules_status: input.snapshotMeta.resolved_ttsr_rules_status,
    });
    return {
      ok: false,
      reason: "snapshot_prepare_failed",
      error_code: errorCode,
      context_files_count: input.snapshotMeta.context_files_count,
      resolved_ttsr_rules_status: input.snapshotMeta.resolved_ttsr_rules_status,
    };
  }
}
