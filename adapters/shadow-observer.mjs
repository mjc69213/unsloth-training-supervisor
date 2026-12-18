import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { hashEventPayload, loadBundledRegistry } from "../eval/lib/registry.mjs";
import { hashObject } from "../eval/lib/canonical.mjs";
import { createShadowGateway, ShadowGatewayError } from "./shadow-gateway.mjs";
import { createOutputReviewSession } from "./output-review-session.mjs";
import { createMagpieMemoryCatalogProvider } from "./magpie-memory-catalog.mjs";
import { mergeMemoryCatalogIntoRuleCatalog } from "../src/magpie-memory.mjs";
import {
  createShadowAssessment, shadowFacts, buildRequestSnapshot,
} from "./shadow-assessment.mjs";
import { buildEnhancementReport } from "../src/enhancement-assessment.mjs";
import { EnhancementController } from "../src/enhancement-controller.mjs";
import { SharedCapacity } from "../src/shared-capacity.mjs";
import { classifyTtsrCausality } from "../src/ttsr-causality.mjs";
import { resolvePriorityDecision } from "../src/priority-decision.mjs";
import { reconcileDelivery } from "../src/packaging-receipt-adapter.mjs";

import { buildReviewContext } from "../src/review-context.mjs";
import {
  DETERMINISTIC_RULE_IDS, adjudicateDeterministicRules,
} from "../src/deterministic-rule-adjudication.mjs";
import {
  attributeHostAssembly, bindAgentsRuleCandidates, collectAgentsSegments,
  collectMagpieCandidatesFromRegistry,
} from "../src/rule-candidate.mjs";

const OBSERVE_ONLY = Object.freeze({ observe: "confirmed", rewrite: "unknown", block: "unknown" });
const ADAPTER_VERSION = hashObject({ adapter: "shadow-observer", mode: "installed_shadow" });
const TOOL_PHASES = {
  tool_call: "pre_execution",
  tool_execution_start: "execution_announced",
};
const RESULT_PHASES = {
  tool_result: "result_hook",
  tool_execution_end: "execution_end",
};
const TURN_OUTCOMES = new Map([["abort", "aborted"], ["aborted", "aborted"], ["error", "error"],
  ["stop", "completed"], ["length", "completed"], ["toolUse", "completed"]]);

// Shared bundled registry initialized once at module load; reused for both
// buildRequestSnapshot and createShadowAssessment so the snapshot hash and
// the assessment's rule source IDs are self-consistent without re-reading.
const SHARED_REGISTRY = loadBundledRegistry();

// Host-assembly evidence producer. It reads the host's real context file
// once and matches exact segment text against the system text the host
// actually assembled for this request. This proves only the host assembly
// boundary; the post-packaging final boundary remains unknown without a
// packaging receipt.
const AGENTS_PATHS = {
  omp: join(homedir(), ".omp", "agent", "AGENTS.md"),
  pi: join(homedir(), ".pi", "agent", "AGENTS.md"),
};
const AGENTS_CACHE = new Map();

function hostAgentsCandidates(host) {
  if (AGENTS_CACHE.has(host)) return AGENTS_CACHE.get(host);
  const path = AGENTS_PATHS[host];
  if (!path || !existsSync(path)) {
    AGENTS_CACHE.set(host, []);
    return [];
  }
  try {
    const candidates = bindAgentsRuleCandidates(collectAgentsSegments({
      host,
      source_id: `src.agents.${host}`,
      content: readFileSync(path, "utf8"),
    }), SHARED_REGISTRY);
    AGENTS_CACHE.set(host, candidates);
    return candidates;
  } catch {
    AGENTS_CACHE.set(host, []);
    return [];
  }
}

function assembledSystemText(payload) {
  const text = [];
  if (typeof payload?.system === "string") text.push(payload.system);
  if (typeof payload?.systemPrompt === "string") text.push(payload.systemPrompt);
  for (const message of Array.isArray(payload?.messages) ? payload.messages : []) {
    if (message?.role !== "system") continue;
    if (typeof message.content === "string") text.push(message.content);
    else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === "text" && typeof part.text === "string") text.push(part.text);
      }
    }
  }
  return text.join("\n\n");
}

const MAGPIE_CANDIDATES = collectMagpieCandidatesFromRegistry(SHARED_REGISTRY);
const HOST_RULE_DIRS = {
  omp: join(homedir(), ".omp", "agent", "rules"),
  pi: join(homedir(), ".pi", "agent", "rules"),
};
const RULE_CATALOG_CACHE = new Map();
const RULE_ENFORCE_HINT = /(必须|不得|禁止|一律|只能|只走|先|勿|不要|立即|保持|保留|确认|避免|强制|铁律|红线|走|用|读|写|跑)/u;

function clip(value, limit) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

// The rule catalog is built from the host's trusted rule carriers only:
// AGENTS.md bullet clauses (minus the auto-published magpie block), that
// block's own bullet lines, and the host's native TTSR rule files. The
// memory store on disk is never read: memory reaches a candidate only when
// it is already published into AGENTS.md or exposed as a registry memory ID.
function ruleDigest(value) {
  return hashObject({ rule: value }).slice(7, 19);
}

function metaValue(raw) {
  const value = String(raw ?? "").trim();
  const quoted = value.replace(/^['"]|['"]$/gu, "");
  if (/^\[[\s\S]*\]$/u.test(quoted)) {
    return quoted.slice(1, -1).split(",").map((item) => item.trim().replace(/^['"]|['"]$/gu, ""))
      .filter(Boolean);
  }
  return quoted;
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(text);
  if (!match) return { meta: {}, body: text.trim() };
  const meta = {};
  let listKey = null;
  for (const line of match[1].split(/\r?\n/u)) {
    if (listKey && /^\s*-\s+/u.test(line)) {
      meta[listKey].push(line.replace(/^\s*-\s+/u, "").trim().replace(/^['"]|['"]$/gu, ""));
      continue;
    }
    const pair = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/u.exec(line.trim());
    if (!pair) continue;
    listKey = pair[2].trim() === "" ? pair[1] : null;
    if (listKey) {
      meta[listKey] = [];
      continue;
    }
    meta[pair[1]] = metaValue(pair[2]);
  }
  return { meta, body: match[2].trim() };
}

function collectClauses(raw, { enforce = false } = {}) {
  const lines = raw.replace(/\r\n/gu, "\n").split("\n");
  const clauses = [];
  let section = "(preamble)";
  let current = null;
  let fenced = false;
  const flush = () => {
    if (!current) return;
    const text = current.body.join(" ").replace(/\s+/gu, " ").trim();
    if (text.length >= 24 && (!enforce || RULE_ENFORCE_HINT.test(text))) {
      clauses.push({ section: current.section, text, line: current.line });
    }
    current = null;
  };
  for (const [index, line] of lines.entries()) {
    if (/^```/u.test(line.trim())) { fenced = !fenced; continue; }
    if (fenced) continue;
    const heading = /^#{2,4}\s+(.*)$/u.exec(line);
    if (heading) {
      flush();
      section = heading[1].trim();
      continue;
    }
    const bullet = /^\s*-\s+(.*)$/u.exec(line);
    if (bullet) {
      flush();
      current = { section, body: [bullet[1].trim()], line: index + 1 };
      continue;
    }
    if (!current) continue;
    if (line.trim() === "" || !/^\s{2,}/u.test(line)) flush();
    else current.body.push(line.trim());
  }
  flush();
  return clauses;
}

function agentsAndMemoryClauses(host) {
  const path = AGENTS_PATHS[host];
  if (!path || !existsSync(path)) return [];
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const block = /<!--\s*magpie:begin[\s\S]*?<!--\s*magpie:end\s*-->/u.exec(raw);
  const outside = block ? `${raw.slice(0, block.index)}\n${raw.slice(block.index + block[0].length)}` : raw;
  const entries = [];
  const agentsVersion = `sha256:${ruleDigest(outside)}`;
  let index = 0;
  for (const clause of collectClauses(outside, { enforce: true })) {
    index += 1;
    entries.push({
      id: `agents.${host}.r${index}`,
      source: "agents_md",
      title: `§${clause.section}`,
      text: clause.text,
      scope: ["request", "context"],
      scope_raw: "request,context",
      priority: 800,
      version: agentsVersion,
      path: `${path}:${clause.line}`,
      memory_ids: [],
    });
  }
  if (block) {
    const published = block[0];
    const version = `sha256:${ruleDigest(published)}`;
    const blockLine = raw.slice(0, block.index).split("\n").length - 1;
    index = 0;
    for (const clause of collectClauses(published)) {
      index += 1;
      const ids = [...clause.text.matchAll(/(?:m_[a-z0-9]+|mem:[a-z0-9]+)/giu)]
        .map((item) => item[0]).slice(0, 4);
      entries.push({
        id: `mem.pub.r${index}`,
        source: "magpie_memory",
        title: "Memory",
        text: clause.text,
        scope: ["request", "context"],
        scope_raw: "request,context",
        priority: 600,
        version,
        path: `${path}:${blockLine + clause.line}`,
        memory_ids: ids,
      });
    }
  }
  return entries;
}

function hostTtsrRules(host) {
  const dir = HOST_RULE_DIRS[host];
  if (!dir || !existsSync(dir)) return { rules: [], disabled: [], missing: true };
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".md") &&
      !name.startsWith("_") && !name.startsWith("."));
  } catch {
    return { rules: [], disabled: [], missing: true };
  }
  const rules = [];
  const disabled = [];
  for (const name of names) {
    let text;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue;
    }
    const { meta, body } = parseFrontmatter(text);
    if (String(meta.disabled ?? "").toLowerCase() === "true" || !body.trim()) {
      disabled.push(name.replace(/\.md$/u, ""));
      continue;
    }
    const scopeRaw = Array.isArray(meta.scope) ? meta.scope.join(",") : String(meta.scope ?? "");
    const scope = scopeRaw ? [scopeRaw] : [];
    rules.push({
      id: `ttsr.${name.replace(/\.md$/u, "")}`,
      source: "ttsr",
      title: String(meta.description ?? name.replace(/\.md$/u, "")),
      text: body,
      scope,
      scope_raw: scopeRaw || "unknown",
      priority: 700,
      version: `sha256:${ruleDigest(text)}`,
      path: join(dir, name),
      interrupt_mode: meta.interruptMode ?? "unknown",
      repeat_mode: meta.repeatMode ?? "unknown",
      agents: Array.isArray(meta.agents) ? meta.agents : metaValue(meta.agents),
    });
  }
  return { rules, disabled, missing: false };
}

// Load Pi authoritative rule roots from ttsr.json
// Cache key includes host + cwd + config path + config mtime for proper invalidation
const PI_ROOTS_CACHE = new Map();

function getPiConfigPath() {
  // Honor TTSR_CONFIG_PATH env var, fallback to default location
  return process.env.TTSR_CONFIG_PATH || join(homedir(), ".pi", "agent", "ttsr.json");
}

function loadPiRuleRoots(host, cwd = process.cwd()) {
  // Do not ingest Pi project rules into OMP host
  if (host === "omp") return [];
  
  const configPath = getPiConfigPath();
  let configMtime = 0;
  try {
    if (existsSync(configPath)) {
      configMtime = statSync(configPath).mtimeMs;
    }
  } catch { /* missing config stays a recorded gap */ }
  
  const cacheKey = `${host}|${cwd}|${configPath}|${configMtime}`;
  const cached = PI_ROOTS_CACHE.get(cacheKey);
  if (cached) return cached;
  
  if (!existsSync(configPath)) {
    PI_ROOTS_CACHE.set(cacheKey, []);
    return [];
  }
  
  try {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const roots = Array.isArray(config.ruleRoots) ? config.ruleRoots : [];
    // Expand ~ to homedir and <cwd> to actual cwd
    const expanded = roots.map((root) => 
      root.replace(/^~/u, homedir()).replace(/<cwd>/gu, cwd)
    );
    PI_ROOTS_CACHE.set(cacheKey, expanded);
    return expanded;
  } catch {
    PI_ROOTS_CACHE.set(cacheKey, []);
    return [];
  }
}

// Load Pi config to access disabledRules, overrides, skip
function loadPiConfig() {
  const configPath = getPiConfigPath();
  if (!existsSync(configPath)) return null;
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
}

// Load rules from Pi authoritative roots (in addition to host-specific dir)
// Uses last-root-wins precedence: later roots override earlier ones with same rule name
function loadRulesFromPiRoots(host, cwd = process.cwd()) {
  const roots = loadPiRuleRoots(host, cwd);
  const config = loadPiConfig();
  const disabledRules = new Set(Array.isArray(config?.disabledRules) ? config.disabledRules : []);
  const skipRules = new Set(Array.isArray(config?.skip) ? config.skip : []);
  const overrides = config?.overrides || {};
  
  // Use Map for last-root-wins: later roots override earlier ones
  const rulesMap = new Map();
  const disabled = [];
  
  for (const root of roots) {
    // Skip the host's own dir to avoid duplication
    if (root === HOST_RULE_DIRS[host]) continue;
    if (!existsSync(root)) continue;
    try {
      for (const name of readdirSync(root)) {
        if (!name.endsWith(".md") || name.startsWith("_") || name.startsWith(".")) continue;
        const ruleName = name.replace(/\.md$/u, "");
        const text = readFileSync(join(root, name), "utf8");
        const { meta, body } = parseFrontmatter(text);
        
        // Check if disabled in frontmatter or config
        const isDisabled = String(meta.disabled ?? "").toLowerCase() === "true" 
          || disabledRules.has(ruleName)
          || !body.trim();
        
        if (isDisabled) {
          disabled.push(ruleName);
          // Remove from rulesMap if it was previously added (last-root-wins for disabled too)
          rulesMap.delete(ruleName);
          continue;
        }
        
        // Check if in skip list
        if (skipRules.has(ruleName)) continue;
        
        const scopeRaw = Array.isArray(meta.scope) ? meta.scope.join(",") : String(meta.scope ?? "");
        const scope = scopeRaw ? [scopeRaw] : [];
        
        // Apply overrides from config if present
        const override = overrides[ruleName] || {};
        const priority = override.priority ?? 700;
        const interruptMode = override.interruptMode ?? meta.interruptMode ?? "unknown";
        const repeatMode = override.repeatMode ?? meta.repeatMode ?? "unknown";
        
        // Last-root-wins: later roots override earlier ones
        rulesMap.set(ruleName, {
          id: `ttsr.${ruleName}`,
          source: "ttsr",
          title: String(meta.description ?? ruleName),
          text: body,
          scope,
          scope_raw: scopeRaw || "unknown",
          priority,
          version: `sha256:${ruleDigest(text)}`,
          path: join(root, name),
          interrupt_mode: interruptMode,
          repeat_mode: repeatMode,
          agents: Array.isArray(meta.agents) ? meta.agents : metaValue(meta.agents),
        });
      }
    } catch { /* unreadable root stays a recorded gap */ }
  }
  
  return { rules: [...rulesMap.values()], disabled };
}

function catalogStamp(host, cwd = process.cwd()) {
  const parts = [];
  const agentsPath = AGENTS_PATHS[host];
  try {
    if (agentsPath && existsSync(agentsPath)) {
      const stat = statSync(agentsPath);
      parts.push(`agents:${stat.size}:${stat.mtimeMs}`);
    }
  } catch { /* missing AGENTS stays a recorded gap */ }
  const dir = HOST_RULE_DIRS[host];
  try {
    if (dir && existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".md") || name.startsWith("_") || name.startsWith(".")) continue;
        const stat = statSync(join(dir, name));
        parts.push(`${name}:${stat.size}:${stat.mtimeMs}`);
      }
    }
  } catch { /* unreadable rule dir stays a recorded gap */ }
  // Include config path, cwd, and Pi roots in stamp for proper cache invalidation
  const configPath = getPiConfigPath();
  let configMtime = 0;
  try {
    if (existsSync(configPath)) {
      configMtime = statSync(configPath).mtimeMs;
    }
  } catch { /* missing config stays a recorded gap */ }
  parts.push(`config:${configPath}:${configMtime}`);
  parts.push(`cwd:${cwd}`);
  
  // Include Pi roots in stamp (only for non-OMP hosts)
  for (const root of loadPiRuleRoots(host, cwd)) {
    if (root === dir) continue;
    if (!existsSync(root)) continue;
    try {
      for (const name of readdirSync(root)) {
        if (!name.endsWith(".md") || name.startsWith("_") || name.startsWith(".")) continue;
        const stat = statSync(join(root, name));
        parts.push(`pi:${name}:${stat.size}:${stat.mtimeMs}`);
      }
    } catch { /* unreadable Pi root stays a recorded gap */ }
  }
  return parts.join("|");
}

function liveRuleCatalog(host, cwd = process.cwd()) {
  const stamp = catalogStamp(host, cwd);
  const cacheKey = `${host}|${cwd}`;
  const cached = RULE_CATALOG_CACHE.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached;
  const ttsr = hostTtsrRules(host);
  const piRoots = loadRulesFromPiRoots(host, cwd);
  // Merge host TTSR rules with Pi root rules (dedup by id)
  const allTtsrRules = [...ttsr.rules];
  for (const rule of piRoots.rules) {
    if (!allTtsrRules.some((r) => r.id === rule.id)) {
      allTtsrRules.push(rule);
    }
  }
  const entries = [...allTtsrRules, ...agentsAndMemoryClauses(host)];
  const seen = new Map();
  for (const entry of entries) {
    const key = entry.text.replace(/\s+/gu, " ").trim();
    if (!seen.has(key)) seen.set(key, entry);
  }
  const catalog = {
    stamp,
    entries: [...seen.values()],
    ttsr_disabled: [...ttsr.disabled, ...piRoots.disabled],
    ttsr_dir_missing: ttsr.missing,
    pi_roots_loaded: piRoots.rules.length > 0,
  };
  RULE_CATALOG_CACHE.set(cacheKey, catalog);
  return catalog;
}

function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    let text = "";
    if (typeof message.content === "string") text = message.content;
    else if (Array.isArray(message.content)) {
      text = message.content
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text).join("\n");
    }
    // Supervisor's own injected messages are user-role for host
    // compatibility; they must never become the next request's user task.
    if (/\[supervisor-(?:rule-recall|reminder):/u.test(text)) continue;
    if (text.trim()) return text;
  }
  return "";
}

function defaultDeliveryProvider(host) {
  return ({ payload }) => ({
    candidates: [...hostAgentsCandidates(host), ...MAGPIE_CANDIDATES],
    requestText: assembledSystemText(payload),
    boundary: "host_request_assembled",
  });
}

function hasText(message) {
  return Array.isArray(message?.content) && message.content.some((part) =>
    part?.type === "text" && typeof part.text === "string" && part.text.length > 0);
}

export const OUTPUT_REVIEW_STATUS_KEY = "supervisor-output-review";
const STAGE_B_NOT_CALLED_REASONS = new Set([
  "stage_b_budget_exhausted",
  "stage_b_rule_body_budget_exceeded",
  "stage_b_prompt_budget_exceeded",
  "stage_b_schema_invalid",
  "stage_b_candidate_limit_exceeded",
  "stage_b_no_candidate_indices",
  "stage_b_rule_index_out_of_range",
  "stage_b_duplicate_rule_index",
  "stage_b_rule_not_found",
]);

function outputReviewStatusText(result) {
  if (!result || typeof result !== "object") return null;
  const { action, reason } = result;
  if (reason === "violation_detected") {
    return action === "rewrite"
      ? "本地模型筛选：4B 核验完成，已改写"
      : "本地模型筛选：4B 核验完成，发现违规";
  }
  if (reason === "no_violation") return "本地模型筛选：4B 核验完成，无违规";
  if (typeof reason === "string" && reason.startsWith("stage_b_")) {
    if (STAGE_B_NOT_CALLED_REASONS.has(reason)) return null;
    if (reason === "stage_b_timeout") return "本地模型筛选：4B 核验超时";
    return "本地模型筛选：4B 核验失败";
  }
  return null;
}

export function observeCliSession(api, host, {
  hostVersion, emit, entryMode = "cli_json",
  gatewayFactory = createShadowGateway,
  assessmentFactory = (opts) => createShadowAssessment({ ...opts, registry: SHARED_REGISTRY }),
  deliveryProvider = defaultDeliveryProvider(host),
  capacity = null,
  enhancementController = new EnhancementController(),
  injectReminder = false,
  enhancementPriority = false,
  resendCapacity = null,
  reviewMaxTokens = 192,
  outputReview = host === "omp",
  outputReviewBudgetMs = null,
  outputReviewDebug = undefined,
  ruleCatalogProvider = null,
  memoryCatalogProvider = null,
  memoryCliExecutor = null,
  now = null, // Clock injection for tests
} = {}) {
  const outputReviewEnabled = outputReview === true && host === "omp";
  const capabilityProfile = hashObject({ host, hostVersion, adapter: ADAPTER_VERSION, mode: entryMode });
  let assessment;
  try {
    assessment = assessmentFactory({ compactPrompt: entryMode === "installed_shadow" });
  } catch (error) {
    // Installed-mode failures here are swallowed by design (observer must
    // never crash the host); log to stderr for post-install diagnostics only.
    if (entryMode === "installed_shadow") {
      // eslint-disable-next-line no-console
      console.error("[shadow-observer] assessment init failed:", error?.message);
    }
    assessment = null;
  }
  let session;
  let activeSessionId = null;
  let outputReviewSession = null;
  let outputReviewUiContext = null;
  let outputReviewUiClosed = false;
  let outputReviewUiShown = false;
  let activeOutputReview = null;

  function clearOutputReviewStatus() {
    if (!outputReviewEnabled || !outputReviewUiShown) {
      outputReviewUiShown = false;
      return;
    }
    outputReviewUiShown = false;
    const ui = outputReviewUiContext?.ui;
    if (typeof ui?.setStatus !== "function") return;
    try {
      ui.setStatus(OUTPUT_REVIEW_STATUS_KEY, undefined);
    } catch {
      // TUI status reporting must never affect output review.
    }
  }

  function captureOutputReviewUi(ctx) {
    if (!outputReviewEnabled || !ctx || ctx === outputReviewUiContext) return;
    if (typeof ctx?.ui?.setStatus !== "function") return;
    clearOutputReviewStatus();
    outputReviewUiContext = ctx;
  }

  function showOutputReviewStatus(text) {
    if (!outputReviewEnabled || outputReviewUiClosed || !text) return;
    const ui = outputReviewUiContext?.ui;
    if (typeof ui?.setStatus !== "function") return;
    try {
      ui.setStatus(OUTPUT_REVIEW_STATUS_KEY, text);
      outputReviewUiShown = true;
    } catch {
      // TUI status reporting must never affect output review.
    }
  }

  // Initialize session if not already created. This handles the case where
  // session_start fired before the extension's async import completed (OMP-specific
  // timing issue). The session will be initialized on the first subsequent hook.
  function ensureSession() {
    if (session) return;
    session = { id: `session.${randomUUID()}`, key: randomBytes(32), sequence: 0,
      turnCount: 0, requestCount: 0, interactionCount: 0, calls: new Map(),
      pendingEnds: new Map(), pendingTtsr: null,
      failed: false, gatewayInFlight: false, assessAbort: null, capacityLease: null,
      lastInputText: null,
      pendingInjection: null, contextClaim: null,
      contextCheckedRequest: null, contextOpenedRequest: null,
      snapshot: null, safeSignals: {}, deliveryReceipts: [], requestDeliveryReceipts: [] };
    activeSessionId = session.id;
    const sessionRef = session;
    if (outputReviewEnabled) {
      const baseCatalogProvider = typeof ruleCatalogProvider === "function"
        ? (catalogHost, context) => ruleCatalogProvider(catalogHost, context)
        : () => liveRuleCatalog(host);
      const hasInjectedMemory = typeof memoryCatalogProvider === "function" ||
        typeof memoryCliExecutor === "function";
      const effectiveCatalogProvider = typeof ruleCatalogProvider === "function" && !hasInjectedMemory
        ? baseCatalogProvider
        : (() => {
            const memoryProvider = typeof memoryCatalogProvider === "function"
              ? memoryCatalogProvider
              : createMagpieMemoryCatalogProvider({ host, cliExecutor: memoryCliExecutor });
            const abortedMemoryCatalog = (error) => ({
              ok: false,
              status: "incomplete",
              records: [],
              counts: { global: 0, project: 0, total: 0, deduped: 0 },
              kinds: {},
              truncated: false,
              errors: [{ error }],
              scope: "global+project",
              project_source: null,
              project_key_verified: false,
              reason: error,
            });
            return async (catalogHost, context) => {
              const signal = context?.signal ?? null;
              const base = await baseCatalogProvider(catalogHost, context);
              if (signal?.aborted) {
                return mergeMemoryCatalogIntoRuleCatalog(
                  base,
                  abortedMemoryCatalog("memory_prefetch_aborted"),
                );
              }
              let memoryCatalog;
              try {
                memoryCatalog = await memoryProvider(catalogHost, context);
              } catch {
                memoryCatalog = {
                  ok: false,
                  status: "fallback",
                  records: [],
                  counts: { global: 0, project: 0, total: 0, deduped: 0 },
                  kinds: {},
                  truncated: false,
                  errors: [{ error: "memory_catalog_failed" }],
                  scope: "global+project",
                  project_source: null,
                  project_key_verified: false,
                };
              }
              if (signal?.aborted) {
                return mergeMemoryCatalogIntoRuleCatalog(
                  base,
                  abortedMemoryCatalog("memory_prefetch_aborted"),
                );
              }
              return mergeMemoryCatalogIntoRuleCatalog(base, memoryCatalog);
            };
          })();
      outputReviewSession = createOutputReviewSession({
        host,
        sessionId: session.id,
        gatewayFactory,
        capacity,
        ruleCatalogProvider: effectiveCatalogProvider,
        budgetMs: outputReviewBudgetMs ?? undefined,
        debug: outputReviewDebug,
        now: typeof now === "function" ? now : undefined,
        log: (type, payload, meta = {}) => {
          record("output_review", type, payload, {
            parent: sessionRef.requestEvent ?? null,
            ctxSnapshot: sessionRef.snapshot ?? null,
            sessionRef,
            requestId: meta.request_id ?? sessionRef.requestId,
            interactionId: meta.interaction_id ?? sessionRef.interactionId,
            turnId: meta.turn_id ?? sessionRef.turnId,
          });
        },
      });
    }
  }

  // record() stamps rule_version/rule_snapshot_hash from session.snapshot for
  // synchronous path. For async outputs (assess_verdict / assess_gate) we
  // pass an explicit ctxSnapshot captured at hook time so a resetTurn() in
  // another turn cannot null the rule version/hash of the already-fired
  // assessment.
  function record(hook, type, payload, {
    parent, root = false, requestId,
    interactionId, turnId,
    ctxSnapshot = null,
    sessionRef = session, // Use provided session or fall back to global
  } = {}) {
    if (!sessionRef) return null; // Can't record without a session
    const seqRequestId = requestId ?? sessionRef.requestId;
    const seqInteractionId = interactionId ?? sessionRef.interactionId;
    const seqTurnId = turnId ?? sessionRef.turnId;
    const sequence = ++sessionRef.sequence;
    const snapshot = ctxSnapshot ?? sessionRef.snapshot;
    const event = {
      schema_version: "1.0",
      host,
      entryPoint: `${host}.${entryMode}.${hook}`,
      capability_profile_id: `profile.${capabilityProfile.slice(7)}`,
      capabilities: OBSERVE_ONLY,
      session_id: sessionRef.id,
      interaction_id: seqInteractionId,
      turn_id: seqTurnId,
      request_id: seqRequestId,
      event_id: `${sessionRef.id}.${sequence}`,
      parent_event_id: parent?.event_id ?? null,
      parent_status: parent ? "linked" : root ? "root" : "unknown",
      sequence,
      event_type: type,
      timestamp: new Date().toISOString(),
      rule_source_ids: [],
      rule_version: snapshot?.rule_version ?? null,
      rule_snapshot_hash: snapshot?.rule_snapshot_hash ?? null,
      content_hash: hashEventPayload(payload, null),
      redacted_content_ref: null,
      evidence_refs: [],
      payload,
    };
    emit(event);
    return event;
  }

  function opaqueId(kind, value) {
    if (typeof value !== "string" || !value) return null;
    const digest = createHmac("sha256", session.key).update(kind).update("\0").update(value).digest("hex");
    return `${kind}.${digest}`;
  }

  function resetTurn() {
    session.turnId = `turn.${++session.turnCount}`;
    session.requestId = null;
    session.requestEvent = undefined;
    session.observedText = false;
    session.finalCandidate = undefined;
    session.snapshot = null;
    session.safeSignals = {};
    session.calls.clear();
    session.pendingEnds?.clear();
    session.deliveryReceipts = [];
    session.requestDeliveryReceipts = [];
    outputReviewSession?.noteContext?.({
      interactionId: session.interactionId ?? null,
      turnId: session.turnId,
      requestId: session.requestId,
    });
  }

  function on(hook, collect) {
    api.on(hook, (event, ctx) => {
      captureOutputReviewUi(ctx);
      ensureSession();
      if (session?.interactionId && !session.failed) {
        try {
          collect(event);
        } catch {
          session.failed = true;
        }
      }
    });
  }

  api.on("session_start", (_event, ctx) => {
    outputReviewUiClosed = false;
    activeOutputReview = null;
    clearOutputReviewStatus();
    outputReviewUiContext = null;
    captureOutputReviewUi(ctx);
    ensureSession();
  });
  if (outputReviewEnabled) {
    api.on("session_switch", (_event, ctx) => {
      outputReviewUiClosed = false;
      activeOutputReview = null;
      clearOutputReviewStatus();
      outputReviewUiContext = null;
      captureOutputReviewUi(ctx);
    });
  }
  api.on("before_agent_start", () => {
    ensureSession();
    if (!session || session.failed) return;
    if (session.interactionId) {
      enhancementController?.cancelInteraction?.({
        host, session_id: session.id, interaction_id: session.interactionId,
        reason: "new_interaction",
      });
    }
    session.interactionId = `interaction.${++session.interactionCount}`;
    // A reminder is scoped to one interaction; a new interaction never
    // inherits an undelivered or late reminder.
    session.pendingInjection = null;
    session.contextClaim = null;
    session.contextCheckedRequest = null;
    session.contextOpenedRequest = null;
    resetTurn();
  });
  on("turn_start", () => {
    ensureSession();
    if (session.requestId !== null) resetTurn();
  });
  function checkPendingInjection(payload) {
    const pending = session.pendingInjection;
    if (!pending || pending.injected !== true || pending.checked === true) return;
    // `context` runs for the upcoming request before its provider hook, so
    // the injected marker is proven by that same request's payload. A request
    // that never carries the marker resolves as unresolved, not migrated.
    let body = "";
    try {
      body = JSON.stringify(payload);
    } catch {
      body = "";
    }
    pending.checked = true;
    const delivered = body.includes(pending.marker);
    record("enhancement_reminder_delivered", "enhancement_reminder_delivered", {
      delivered,
      request_id: session.requestId,
      reminder_id: pending.reminderId,
      ...(delivered ? {} : { reason: "payload_missing_marker" }),
    }, { parent: session.requestEvent, ctxSnapshot: session.snapshot });
    if (delivered) {
      try {
        enhancementController?.markDelivered?.(pending.reminderId, session.requestId);
      } catch {
        // Delivery is already recorded from the actual payload; a controller
        // bookkeeping failure must not crash the host.
      }
    } else {
      try {
        enhancementController?.markUnresolved?.(
          pending.reminderId, "payload_missing_marker", session.requestId,
        );
      } catch {
        // The terminal audit remains the delivered:false row below.
      }
    }
    session.pendingInjection = null;
  }

  function applyDeliveryProvider(payload) {
    if (entryMode !== "installed_shadow" || !deliveryProvider) return;
    let input;
    try {
      input = deliveryProvider({ payload, host, session_id: session.id,
        request_id: session.requestId });
    } catch (error) {
      input = {
        candidates: [], requestText: "",
        boundary: "host_request_assembled",
        error: error?.message ?? "delivery_provider_failed",
      };
    }
    const candidates = Array.isArray(input.candidates) ? input.candidates : [];
    const packagingReceipt = input.packagingReceipt ?? input.packaging_receipt ?? null;
    const finalBoundary = input.finalBoundary ?? input.final_boundary ?? null;
    let rows;
    let boundary = input.boundary ?? "host_request_assembled";
    let finalBoundaryPresent = false;
    if ((packagingReceipt && typeof packagingReceipt === "object") ||
        (finalBoundary && typeof finalBoundary === "object")) {
      // Trusted producers must supply both receipt halves. The shared
      // reconciler enforces exact host/session/request/version identity and
      // never upgrades assembly evidence to a final boundary.
      const reconciled = reconcileDelivery({
        candidates,
        packagingReceipt,
        finalBoundary,
        host,
        session_id: session.id,
        request_id: session.requestId,
        event_id: session.requestEvent?.event_id ?? null,
      });
      rows = reconciled.receipts;
      boundary = reconciled.boundary;
      finalBoundaryPresent = reconciled.final_boundary_present === true;
    } else {
      rows = attributeHostAssembly({
        candidates,
        requestText: typeof input.requestText === "string" ? input.requestText : "",
        host,
        session_id: session.id,
        request_id: session.requestId,
        event_id: session.requestEvent?.event_id ?? null,
        boundary,
      });
    }
    session.deliveryReceipts = rows;
    session.requestDeliveryReceipts = rows;
    if (session.requestEvent) {
      record("delivery_provider", "delivery_receipt", {
        boundary,
        final_boundary_present: finalBoundaryPresent,
        receipts: rows,
        provider_error: input.error ?? null,
      }, { parent: session.requestEvent, ctxSnapshot: session.snapshot });
    }
  }

  function emitPriorityDecision({ ctx, facts, result = null, deterministic = null,
    parentEvent = null }) {
    const decision = resolvePriorityDecision({
      assessment: result,
      deterministic,
      ttsrCausality: facts?.ttsr_causality ?? null,
      capabilities: OBSERVE_ONLY,
    });
    record("enhancement_priority", "priority_decision", decision, {
      parent: parentEvent ?? session.requestEvent ?? null,
      requestId: ctx.request_id,
      interactionId: ctx.interaction_id,
      turnId: ctx.turn_id,
      ctxSnapshot: ctx.snapshot ?? null,
    });
    return decision;
  }

  function localGuidance(report, receipts, gapKind = "behavior_deviation") {
    const actionable = new Set();
    for (const gap of Array.isArray(report?.gaps) ? report.gaps : []) {
      if (gap.status !== "candidate" || gap.kind !== gapKind) continue;
      for (const item of Array.isArray(gap.candidates) ? gap.candidates : []) {
        if (typeof item.rule_id === "string") actionable.add(item.rule_id);
      }
    }
    if (actionable.size === 0) return null;
    const constraints = [];
    for (const receipt of Array.isArray(receipts) ? receipts : []) {
      const candidate = receipt?.candidate;
      if (!candidate) continue;
      const ids = [candidate.rule_id, candidate.registry_rule_id].filter(
        (id) => typeof id === "string");
      if (!ids.some((id) => actionable.has(id))) continue;
      const delivered = receipt.delivery_state === "delivered";
      const finalTrim = receipt.delivery_state === "not_delivered" &&
        receipt.boundary === "final_request_boundary" &&
        receipt.reason_code !== "excluded_by_policy";
      if (!delivered && !finalTrim) continue;
      const predicate = candidate.predicate;
      // Use only a complete reviewed local predicate; never truncate or join
      // unrelated rules into the model-facing message.
      if (typeof predicate !== "string") continue;
      const text = predicate.trim();
      if (!text || text.length > 200) continue;
      constraints.push(text);
    }
    const unique = [...new Set(constraints)];
    if (unique.length === 0) return null;
    return `Reminder: ${unique[0]}`;
  }

  function emitEnhancement({ ctx, facts, result = null, status = null, reason = null,
    transportState = null, deliveryReceipts = null, parentEvent = null,
    deterministic = null, allowReminder = true }) {
    const frozenReceipts = Array.isArray(deliveryReceipts)
      ? deliveryReceipts : session.requestDeliveryReceipts;
    const sourceCount = Number.isInteger(ctx.request_count)
      ? ctx.request_count : session.requestCount;
    const sourceInteraction = ctx.interaction_id ?? session.interactionId;
    // Do not derive lateness from session.requestId: turn reset clears it.
    // A result is late once its next context window opened, a newer request
    // started, or the interaction changed.
    const late = sourceInteraction !== session.interactionId ||
      (Number.isInteger(ctx.request_count) && sourceCount !== session.requestCount) ||
      session.contextOpenedRequest === `request.${sourceCount + 1}`;
    const report = buildEnhancementReport({
      context: {
        host, session_id: ctx.session_id, interaction_id: ctx.interaction_id,
        turn_id: ctx.turn_id, request_id: ctx.request_id, event_id: ctx.event_id,
        late,
      },
      facts,
      assessment: result,
      deterministic,
      deliveryReceipts: frozenReceipts,
      status,
      reason,
      transport_state: transportState,
    });
    const deliveryResend = report.gaps.some((gap) =>
      gap.kind === "rule_not_delivered" && gap.status === "candidate");
    if (report.reminder) {
      // T2 resend is delivery evidence, never a 2B behavior correction. When
      // a verified 2B deviation owns this one-shot slot, T2 guidance must not
      // ride along or be gated by a capacity proof that 2B does not require.
      report.reminder.resend = deliveryResend && allowReminder !== true;
      const kind = report.reminder.resend ? "rule_not_delivered" : "behavior_deviation";
      const guidance = localGuidance(report, frozenReceipts, kind);
      if (guidance) report.reminder.guidance = guidance;
    }
    record("enhancement", "enhancement_report", report, {
      parent: parentEvent ?? session.requestEvent ?? null,
      requestId: ctx.request_id,
      interactionId: ctx.interaction_id,
      turnId: ctx.turn_id,
      ctxSnapshot: ctx.snapshot ?? null,
    });
    // A late response belongs to the request that produced it. It may be
    // written as history, but it must never open a reminder for a newer
    // request or a different interaction.
    if (!late && (allowReminder || deliveryResend) &&
        activeSessionId === session.id) {
      enhancementController?.record({
        report, host, session_id: ctx.session_id, interaction_id: ctx.interaction_id,
      });
    }
    return report;
  }

  // The old deep prompt is no longer called for every tool call. Only
  // evidence-backed candidates (a delivery gap or a TTSR hit) trigger review.
  function reviewTrigger({ facts, receipts, review, priority = false }) {
    // A bare TTSR signal (isError + toolResult prefix) is not native
    // attribution and must not buy a model call. Only a causal candidate is
    // review evidence; a signal-only hit stays a deterministic unknown.
    if (facts?.ttsr_causality?.candidate === true) return true;
    // Delivery gaps and signal-only TTSR hits are handled deterministically in
    // the report; neither buys a model call. Unknown stays unknown.
    // A delivered rule with a sanitized constraint and a proven event scope
    // may be reviewed; a heading or tool category alone is not enough.
    return Array.isArray(review?.candidate_rules) && review.candidate_rules.some((rule) =>
      rule.judgeable === true &&
      (priority || !DETERMINISTIC_RULE_IDS.includes(rule.registry_rule_id ?? rule.rule_id)));
  }

  function ttsrCausality({ pending, facts }) {
    const entered = pending?.event?.payload?.execution_state === "entered";
    const actual = facts?.ttsr?.hit === true;
    return classifyTtsrCausality({
      // A tool error plus a toolResult prefix is only a signal. It is not the
      // host TTSR engine's match/reminder/block decision, and the installed
      // hosts expose no same-event config/toolCallId association. Every state
      // therefore stays unknown instead of being promoted from the prefix.
      config: { interrupt_mode: "unknown", source: `${host}_ttsr_native`, rule_id: null },
      expected_match: "unknown",
      actual_match: "unknown",
      reminded: "unknown",
      blocked: "unknown",
      executed: "unknown",
      semantic_applicable: "unknown",
      evidence: {
        config_ref: null,
        attempted_interfaces: [
          "tool_execution_end.isError",
          "toolResult message TTSR prefix",
        ],
        missing_fields: ["native_engine_match", "native_engine_config", "native_toolCallId_link"],
        event_refs: [pending?.event?.event_id, pending?.requestEvent?.event_id]
          .filter((value) => typeof value === "string"),
      },
    });
  }

  function resendCapacityProven(pending, claim, upcomingRequestId) {
    if (typeof resendCapacity !== "function") return false;
    let proof;
    try {
      proof = resendCapacity({
        host,
        session_id: session.id,
        interaction_id: session.interactionId,
        request_id: upcomingRequestId,
        reminder_id: pending.reminderId,
        marker: pending.marker,
        text: pending.text,
        rule_ids: claim.rule_ids ?? [],
      });
    } catch {
      return false;
    }
    // The producer must confirm the exact upcoming request and the complete
    // marker+text budget. A Promise or a partial estimate is not proof.
    if (!proof || typeof proof !== "object" || proof.confirmed !== true) return false;
    if (proof.host !== host || proof.session_id !== session.id ||
        proof.interaction_id !== session.interactionId ||
        proof.request_id !== upcomingRequestId ||
        proof.reminder_id !== pending.reminderId) return false;
    if (proof.marker !== pending.marker || proof.text !== pending.text) return false;
    return Number.isFinite(proof.required_tokens) && proof.required_tokens > 0 &&
      Number.isFinite(proof.available_tokens) &&
      proof.available_tokens >= proof.required_tokens;
  }

  function rememberUserRequest(messages) {
    if (!outputReviewEnabled || !session) return;
    const text = lastUserText(Array.isArray(messages) ? messages : []);
    if (text) {
      session.lastInputText = text;
      outputReviewSession?.setUserRequest?.(text);
    }
  }

  api.on("input", (event = {}) => {
    if (!session || session.failed) return undefined;
    if (outputReviewEnabled) {
      const text = typeof event.text === "string" ? event.text : lastUserText(event.messages ?? []);
      if (text) {
        session.lastInputText = text;
        outputReviewSession?.setUserRequest?.(text);
      }
    }
    return undefined;
  });

  if (injectReminder) {
    api.on("context", (event = {}) => {
      if (!session || session.failed) return undefined;
      rememberUserRequest(event.messages);
      // `context` runs for the upcoming request before its provider hook.
      // Mark this request as having passed through context on the FIRST call,
      // even when no reminder is claimable. Re-entrant context calls and a
      // later R3 context must not reopen a delivery window.
      const upcomingRequestId = `request.${session.requestCount + 1}`;
      session.contextOpenedRequest = upcomingRequestId;
      if (session.contextCheckedRequest === upcomingRequestId) return undefined;
      session.contextCheckedRequest = upcomingRequestId;
      session.pendingInjection = null;
      const claim = enhancementController?.claim({
        host, session_id: session.id, interaction_id: session.interactionId,
        request_id: upcomingRequestId, event_id: session.requestEvent?.event_id ?? null,
      });
      if (!claim || claim.state !== "queued") return undefined;
      const reminderId = claim.reminder_id ?? claim.source_event_id ??
        claim.event_id ?? session.requestEvent?.event_id ?? "unknown";
      const guidance = typeof claim.guidance === "string" && claim.guidance.trim()
        ? claim.guidance.trim() : null;
      if (!guidance) {
        // No reviewed local constraint means no injected text. Record a
        // terminal unresolved state instead of sending rule IDs alone.
        try {
          enhancementController?.markUnresolved?.(reminderId, "guidance_unavailable",
            upcomingRequestId);
        } catch {
          // Audit remains the authoritative record.
        }
        record("enhancement_reminder", "enhancement_reminder", {
          status: "unresolved", delivery: "audit_only", reason: "guidance_unavailable",
          rule_ids: claim.rule_ids ?? [], source_request_id: claim.source_request_id ?? null,
          source_event_id: claim.source_event_id ?? null,
        }, { parent: session.requestEvent ?? null, ctxSnapshot: session.snapshot });
        return undefined;
      }
      const marker = `[supervisor-reminder:${reminderId}]`;
      const capacityPending = {
        reminderId, marker, text: `${marker}\n${guidance}`,
      };
      if (claim.resend === true &&
          !resendCapacityProven(capacityPending, claim, upcomingRequestId)) {
        // T2 resend is only sent when a trusted producer confirms the complete
        // next-request budget. Absent or denied proof is terminal audit, not a
        // token guess and not a retry in a later request.
        try {
          enhancementController?.markUnresolved?.(reminderId,
            "resend_capacity_unproven", upcomingRequestId);
        } catch {
          // Audit remains the authoritative record.
        }
        record("enhancement_reminder", "enhancement_reminder", {
          status: "unresolved", delivery: "audit_only",
          reason: "resend_capacity_unproven", resend: true,
          rule_ids: claim.rule_ids ?? [],
          source_request_id: claim.source_request_id ?? null,
          source_event_id: claim.source_event_id ?? null,
        }, { parent: session.requestEvent ?? null, ctxSnapshot: session.snapshot });
        return undefined;
      }
      session.contextClaim = { claim, requestId: upcomingRequestId };
      session.pendingInjection = {
        reminderId,
        marker,
        text: capacityPending.text,
        injected: false,
        injectedAtRequestId: null,
        checked: false,
      };
      session.pendingInjection.injected = true;
      session.pendingInjection.injectedAtRequestId = upcomingRequestId;
      const messages = Array.isArray(event.messages) ? event.messages : [];
      return { messages: [...messages, { role: "user", content: session.pendingInjection.text }] };
    });
  }
  on("before_provider_request", (hookEvent = {}) => {
    // Hosts deliver either {payload} or the payload itself; supporting both
    // keeps the installed adapter and isolated harness on the same path.
    const payload = hookEvent.payload ?? hookEvent;
    session.requestId = `request.${++session.requestCount}`;
    session.observedText = false;
    session.finalCandidate = undefined;
    session.requestDeliveryReceipts = [];
    // Build snapshot BEFORE emitting the request event so it is stamped.
    if (entryMode === "installed_shadow" && assessment) {
      try {
        session.snapshot = buildRequestSnapshot({
          host,
          session_id: session.id,
          turn_id: session.turnId,
          request_id: session.requestId,
          registry: SHARED_REGISTRY,
        });
      } catch {
        session.snapshot = null;
      }
      session.safeSignals = shadowFacts({ payload });
    }
    session.requestEvent = record("before_provider_request", "request", { phase: "provider" }, { root: true });
    checkPendingInjection(payload);
    if (entryMode === "installed_shadow") {
      applyDeliveryProvider(payload);
      const contextClaim = session.contextClaim?.requestId === session.requestId
        ? session.contextClaim.claim : null;
      session.contextClaim = null;
      // With injection enabled, context is the only claim boundary. A result
      // arriving between context and this provider hook must not fall back to
      // a bPR claim and migrate its reminder to the following request. With
      // injection disabled, retain the legacy bPR audit-only claim.
      const claim = injectReminder
        ? contextClaim
        : enhancementController?.claim({
            host, session_id: session.id, interaction_id: session.interactionId,
            request_id: session.requestId, event_id: session.requestEvent.event_id,
          });
      if (claim && claim.state !== "not_pending") {
        record("enhancement_reminder", "enhancement_reminder", {
          status: claim.state,
          delivery: "audit_only",
          max_attempts: claim.max_attempts ?? 1,
          rule_ids: claim.rule_ids ?? [],
          source_request_id: claim.source_request_id ?? null,
          source_event_id: claim.source_event_id ?? null,
        }, { parent: session.requestEvent, ctxSnapshot: session.snapshot });
        // Injection is created only by the context hook for the upcoming
        // request. Never create a fresh pending here.
      }
    }
  });
  if (outputReviewEnabled) {
    api.on("assistant_message", async (event = {}, ctx) => {
      captureOutputReviewUi(ctx);
      if (!session || session.failed || !outputReviewSession) return undefined;
      const sessionRef = session;
      const interactionId = session.interactionId;
      const turnId = session.turnId;
      const requestId = session.requestId;
      const review = {};
      activeOutputReview = review;
      if (!outputReviewUiClosed) clearOutputReviewStatus();
      try {
        const result = await outputReviewSession.reviewAssistantMessage(event.message, {
          sessionId: sessionRef.id,
          interactionId,
          turnId,
          requestId,
        });
        const current = session === sessionRef && !sessionRef.failed &&
          sessionRef.interactionId === interactionId &&
          sessionRef.turnId === turnId &&
          sessionRef.requestId === requestId;
        if (activeOutputReview === review) {
          if (!outputReviewUiClosed && current) {
            const statusText = outputReviewStatusText(result);
            if (statusText) showOutputReviewStatus(statusText);
            else clearOutputReviewStatus();
          }
          activeOutputReview = null;
        }
        if (!current) return undefined;
        if (result?.action !== "rewrite" || !result.rewrite?.content) return undefined;
        return { content: result.rewrite.content };
      } catch {
        if (activeOutputReview === review) {
          if (!outputReviewUiClosed) clearOutputReviewStatus();
          activeOutputReview = null;
        }
        return undefined;
      }
    });
  }
  on("message_update", ({ assistantMessageEvent: update }) => {
    if (session.observedText || update?.type !== "text_delta" || !update.delta) return;
    record("message_update", "draft", { phase: "delta" }, { parent: session.requestEvent });
    session.observedText = true;
  });
  on("message_end", ({ message }) => {
    if (message?.role === "toolResult" && typeof message?.toolCallId === "string") {
      // TTSR classification: the frozen tool_execution_end hook carries only
      // {toolName, toolCallId, isError:true} — no content. The actual reminder
      // text arrives here as a separate toolResult message. We match by exact
      // message.toolCallId, fire at most once per call, and never retain raw
      // content; shadowFacts extracts the categorical ttsr.hit flag.
      if (entryMode !== "installed_shadow" || !session.snapshot) return;
      const pending = session.pendingEnds?.get(message.toolCallId);
      if (!pending || pending.assessed) return;
      // Require exact toolName match when present: an error end event must
      // be attributed only to the same tool that produced the toolResult.
      if (typeof message?.toolName === "string" &&
          typeof pending.raw_tool_name === "string" &&
          message.toolName !== pending.raw_tool_name) {
        pending.assessed = true;
        session.pendingEnds?.delete(message.toolCallId);
        return;
      }
      pending.assessed = true;
      const toolName = pending.tool_name;
      const endEvent = pending.event;
      // Use frozen context captured at execution_end registration time, not
      // live session.* (which may have advanced turn state). snapshot is what
      // the request/tool events were stamped with; facts derive from the
      // pre-provider signals + the current toolResult content.
      const facts = shadowFacts({
        signals: pending.safeSignals, toolName,
        result: { isError: true, content: message?.content },
      });
      if (facts.ttsr?.hit !== true) {
        session.pendingEnds?.delete(message.toolCallId);
        return;
      }
      // The classifier consumes the same toolCallId/event chain that produced
      // the native error and the reminder. Missing native config, block or
      // execution attribution stays "unknown"; it never becomes a candidate
      // by assumption.
      facts.ttsr_causality = ttsrCausality({ pending, facts });
      const ctx = {
        host, event_id: endEvent.event_id,
        session_id: endEvent.session_id,
        turn_id: pending.turn_id ?? endEvent.turn_id,
        request_id: pending.request_id ?? endEvent.request_id,
        request_count: pending.request_count ?? null,
        interaction_id: pending.interaction_id ?? endEvent.interaction_id,
        tool_name: toolName,
        snapshot: pending.snapshot,
      };
      if (session.gatewayInFlight) {
        session.pendingTtsr = { ctx, facts, requestEvent: pending.requestEvent, endEvent,
          deliveryReceipts: pending.deliveryReceipts };
        return;
      }
      session.pendingEnds?.delete(message.toolCallId);
      assessCall({ session, event: endEvent, ctx, facts, requestEvent: pending.requestEvent,
        deliveryReceipts: pending.deliveryReceipts });
      return;
    }
    if (message?.role !== "assistant" || !hasText(message)) return;
    const draft = record("message_end", "draft", { phase: "end" }, { parent: session.requestEvent });
    if (message.stopReason === "stop") {
      session.finalCandidate = record("message_end", "final_reply", { phase: "candidate" }, { parent: draft });
    }
  });
  for (const [hook, phase] of Object.entries(TOOL_PHASES)) {
    on(hook, (hookEvent = {}) => {
      const { toolCallId, toolName } = hookEvent;
      // Tool arguments are used only to classify the observable action; they
      // are never recorded, logged, or sent to the model.
      const toolInput = [
        hookEvent.input, hookEvent.toolInput, hookEvent.arguments, hookEvent.toolArguments,
      ].find((value) => value !== null && typeof value === "object") ?? null;
      const tool_call_id = opaqueId("call", toolCallId);
      const tool_name = opaqueId("tool", toolName);
      const previous = tool_call_id === null ? undefined : session.calls.get(tool_call_id);
      const sameCall = previous?.tool_name === tool_name ? previous : undefined;
      const event = record(hook, "tool_call", { phase, tool_name, tool_call_id, arguments_hash: null }, {
        parent: sameCall?.latest ?? session.requestEvent,
      });
      if (tool_call_id !== null && tool_name !== null) {
        session.calls.set(tool_call_id, { latest: event, tool_name,
          preExecution: phase === "pre_execution" || sameCall?.preExecution === true });
        if (entryMode === "installed_shadow" && phase === "pre_execution" &&
            session.requestEvent && session.snapshot && !sameCall?.preExecution) {
          const ctx = {
            host, event_id: event.event_id,
            session_id: event.session_id, turn_id: event.turn_id,
            request_id: event.request_id, request_count: session.requestCount,
            interaction_id: event.interaction_id,
            tool_name,
            raw_tool_name: toolName,
            raw_tool_input: toolInput,
            // Snapshot fields captured at hook time so a later resetTurn()
            // does not clear rule_version/hash on the async output rows.
            snapshot: session.snapshot,
          };
          const facts = shadowFacts({ signals: session.safeSignals, toolName });
          // Always produce the deterministic report; the trigger only guards
          // whether an evidence-backed candidate buys a 2B call.
          assessCall({ session, event, ctx, facts, requestEvent: session.requestEvent,
            deliveryReceipts: session.requestDeliveryReceipts });
        }
      }
    });
  }
  for (const [hook, phase] of Object.entries(RESULT_PHASES)) {
    on(hook, (result) => {
      const { toolCallId, toolName, isError } = result;
      const tool_call_id = opaqueId("call", toolCallId);
      const tool_name = opaqueId("tool", toolName);
      const call = tool_call_id === null ? undefined : session.calls.get(tool_call_id);
      const matched = call?.tool_name === tool_name ? call : undefined;
      const latestResult = matched?.latest.event_type === "tool_result" ? matched.latest.payload : null;
      const entered = phase === "result_hook"
        ? matched?.preExecution === true && typeof isError === "boolean"
        : latestResult?.execution_state === "entered";
      let outcome = "unknown";
      if (entered && isError === true) outcome = "error";
      if (entered && isError === false && (phase === "result_hook" || latestResult.outcome === "succeeded")) {
        outcome = "succeeded";
      }
      // For an unmatched execution_end (native omp abort with no pre hook),
      // bind the event to the active provider request so request_id is not
      // null. For matched calls, keep the existing tool_call parent chain.
      const requestIdForRecord = matched?.latest.request_id ??
        (phase === "execution_end" && isError === true && session.requestId !== null
          ? session.requestId
          : null);
      const parentForRecord = matched?.latest ??
        (phase === "execution_end" && isError === true && session.requestEvent
          ? session.requestEvent
          : undefined);
      const event = record(hook, "tool_result", { phase, tool_name, tool_call_id,
        execution_state: entered ? "entered" : "unknown", outcome, result_ref: null }, {
        parent: parentForRecord, requestId: requestIdForRecord,
      });
      // Register a pending TTSR candidate ONLY when this is an execution_end
      // hook with isError === true. Successful tool_result and result_hook
      // calls must not enter pendingEnds, otherwise their toolResult messages
      // could be misclassified as TTSR reminders. Capture original request/
      // snapshot/facts/toolName now (not mutable session.* later).
      if (entryMode === "installed_shadow" && session.snapshot &&
          phase === "execution_end" && isError === true &&
          typeof toolCallId === "string" && toolCallId) {
        session.pendingEnds ??= new Map();
        session.pendingEnds.set(toolCallId, {
          event,
          tool_name: tool_name,
          raw_tool_name: toolName,
          assessed: false,
          // Frozen context snapshot for later async assessment: the end event
          // may be followed by a message_end after turn state has moved on.
          snapshot: session.snapshot,
          requestEvent: session.requestEvent,
          safeSignals: session.safeSignals,
          deliveryReceipts: session.requestDeliveryReceipts,
          request_id: requestIdForRecord,
          request_count: session.requestCount,
          interaction_id: event.interaction_id,
          turn_id: event.turn_id,
        });
      }
      if (matched) {
        if (phase === "execution_end") {
          session.calls.delete(tool_call_id);
        } else matched.latest = event;
      }
    });
  }
  on("turn_end", ({ message }) => {
    record("turn_end", "turn_end", { outcome: TURN_OUTCOMES.get(message?.stopReason) ?? "unknown" }, {
      parent: session.finalCandidate ?? session.requestEvent,
    });
    resetTurn();
  });

  function assessCall({ session, event, ctx, facts, requestEvent,
    deliveryReceipts = session.requestDeliveryReceipts }) {
    // Freeze the request-local review at submission time. It carries only
    // proven-delivered rule identity, a sanitized constraint when one exists,
    // and the observable action; no request text, rule body or tool payload.
    const review = buildReviewContext({ event, facts, receipts: deliveryReceipts,
    ttsrCausality: facts?.ttsr_causality ?? null, requestEvent,
    toolName: ctx?.raw_tool_name ?? ctx?.tool_name ?? null,
    toolInput: ctx?.raw_tool_input ?? null });
    ctx.review = review;

    // High-confidence rule cases are adjudicated deterministically from the
    // captured action, so they neither need nor buy a compact model call.
    let deterministic = event.event_type === "tool_call"
      ? adjudicateDeterministicRules({
          event, facts, receipts: deliveryReceipts, observation: review?.observation ?? null,
        })
      : null;
    // If this request does not carry the deterministic rule at all, leave the
    // event to the semantic path (when any judgeable rule is present).
    if (deterministic && deterministic.results[0]?.delivery === null &&
        review.candidate_rules.length > 0) {
      deterministic = null;
    }
    if (deterministic && enhancementPriority !== true) {
      // This rule slice is decided from captured action facts. A proven
      // candidate or an explicit none/unknown neither needs nor buys 2B.
      emitEnhancement({
        ctx, facts, status: "ok",
        reason: deterministic.result === "candidate"
          ? "deterministic_candidate" : "deterministic_no_candidate",
        deterministic, deliveryReceipts, parentEvent: requestEvent,
        allowReminder: false,
      });
      if (enhancementPriority) {
        emitPriorityDecision({ ctx, facts, deterministic, parentEvent: requestEvent });
      }
      return;
    }
    if (!reviewTrigger({ facts, receipts: deliveryReceipts, review,
      priority: enhancementPriority === true })) {
      emitEnhancement({ ctx, facts, status: "ok", reason: "no_review_candidate",
        deterministic, deliveryReceipts, parentEvent: requestEvent,
        allowReminder: false });
      if (enhancementPriority) {
        emitPriorityDecision({ ctx, facts, deterministic, parentEvent: requestEvent });
      }
      return;
    }
    const recordOpts = {
      parent: event,
      requestId: ctx.request_id,
      interactionId: ctx.interaction_id,
      turnId: ctx.turn_id,
      ctxSnapshot: ctx.snapshot,
    };
    if (session.gatewayInFlight) {
      emitEnhancement({ ctx, facts, status: "busy", reason: "single_flight_busy",
        transportState: "busy", deliveryReceipts, parentEvent: requestEvent,
        deterministic, allowReminder: false });
      if (enhancementPriority) {
        emitPriorityDecision({
          ctx, facts, result: { status: "busy", reason: "single_flight_busy" },
          deterministic, parentEvent: requestEvent,
        });
      }
      record("assess_skipped", "gate_decision", {
        event_id: ctx.event_id, mode: "shadow", decision: "hold", severity: "info",
        effect: "recorded", assessment_status: "unavailable", reason_codes: ["single_flight_busy"],
      }, recordOpts);
      return;
    }
    if (!assessment) {
      emitEnhancement({ ctx, facts, status: "unknown", reason: "assessment_unavailable",
        deliveryReceipts, parentEvent: requestEvent,
        deterministic, allowReminder: false });
      if (enhancementPriority) {
        emitPriorityDecision({
          ctx, facts, result: { status: "unavailable", reason: "assessment_unavailable" },
          deterministic, parentEvent: requestEvent,
        });
      }
      record("assess_no_assessment", "gate_decision", {
        event_id: ctx.event_id, mode: "shadow", decision: "hold", severity: "warn",
        effect: "recorded", assessment_status: "unavailable", reason_codes: ["assessment_unavailable"],
      }, recordOpts);
      return;
    }
    let capacityLease = null;
    if (capacity) {
      const acquired = capacity.tryAcquire?.({ owner: `${host}:${session.id}`, ttl_ms: 60_000 });
      if (!acquired?.acquired) {
        emitEnhancement({ ctx, facts, status: "busy", reason: "shared_capacity_busy",
          transportState: "busy", deliveryReceipts, parentEvent: requestEvent,
          deterministic, allowReminder: false });
        if (enhancementPriority) {
          emitPriorityDecision({
            ctx, facts, result: { status: "busy", reason: "shared_capacity_busy" },
            deterministic, parentEvent: requestEvent,
          });
        }
        record("assess_skipped", "gate_decision", {
          event_id: ctx.event_id, mode: "shadow", decision: "hold", severity: "info",
          effect: "recorded", assessment_status: "unavailable",
          reason_codes: ["shared_capacity_busy"],
        }, recordOpts);
        return;
      }
      capacityLease = acquired.lease;
      session.capacityLease = capacityLease;
    }
    session.gatewayInFlight = true;
    const ac = new AbortController();
    session.assessAbort = ac;
    let request;
    try {
      request = gatewayFactory({ maxTokens: reviewMaxTokens });
    } catch (error) {
      session.gatewayInFlight = false;
      if (capacityLease) capacity?.release?.(capacityLease);
      session.capacityLease = null;
      emitEnhancement({ ctx, facts, status: "failed", reason: "gateway_init_failed",
        deliveryReceipts, parentEvent: requestEvent,
        deterministic, allowReminder: false });
      if (enhancementPriority) {
        emitPriorityDecision({
          ctx, facts, result: { status: "failed", reason: "gateway_init_failed" },
          deterministic, parentEvent: requestEvent,
        });
      }
      record("assess_init_failed", "gate_decision", {
        event_id: ctx.event_id, mode: "shadow", decision: "hold", severity: "warn",
        effect: "recorded", assessment_status: "unavailable",
        reason_codes: [error instanceof ShadowGatewayError ? error.code : "gateway_init_failed"],
      }, recordOpts);
      return;
    }
    const capturedSessionId = session.id;
    (async () => {
      let result;
      try {
        result = await assessment({
          event, requestEvent, facts, review, request, signal: ac.signal,
        });
      } catch (error) {
        result = {
          status: "unobservable",
          reason: error instanceof ShadowGatewayError ? error.code : "assess_failed",
        };
      } finally {
        session.gatewayInFlight = false;
        if (session.assessAbort === ac) session.assessAbort = null;
        if (capacityLease) capacity?.release?.(capacityLease);
        if (session.capacityLease === capacityLease) session.capacityLease = null;
        // Drain bounded 1-slot TTSR follow-up if one was stashed while busy.
        const pendingTtsr = session.pendingTtsr;
        session.pendingTtsr = null;
        if (pendingTtsr && activeSessionId === capturedSessionId) {
          assessCall({
            session,
            event: pendingTtsr.endEvent,
            ctx: pendingTtsr.ctx,
            facts: pendingTtsr.facts,
            requestEvent: pendingTtsr.requestEvent,
            deliveryReceipts: pendingTtsr.deliveryReceipts,
          });
        }
      }
      // Session capture check: only write if the session that started this
      // assessment is still active. Shutdown aborts the signal and nulls
      // activeSessionId; rapid turn_next already resetTurn() but kept the
      // same session, so a stale in-flight assess from the previous turn
      // must not write into the new turn's stream.
      if (activeSessionId !== capturedSessionId) return;
      const priorityDecision = enhancementPriority
        ? emitPriorityDecision({ ctx, facts, result, deterministic, parentEvent: requestEvent })
        : null;
      const modelPrimary = priorityDecision?.model_primary === true;
      // Only a verified 2B deviation buys next-request guidance. An aligned
      // result is proof of no deviation, not a reminder; a delivery gap or a
      // fallback must never be dressed up as 2B guidance.
      const verifiedDeviation = modelPrimary && result.compact === true &&
        result.compact_result?.result === "deviation" &&
        result.citations_valid === true && result.applicability_verified === true;
      emitEnhancement({
        ctx, facts, result,
        transportState: ["timeout", "busy", "missing_evidence"].includes(result.status)
          ? result.status : null,
        deliveryReceipts, parentEvent: requestEvent,
        deterministic: modelPrimary ? null : deterministic,
        allowReminder: verifiedDeviation,
      });
      // Compact review reports are advisory evidence only. They must not emit
      // a legacy Verdict or GateDecision, either of which would look like a
      // control decision.
      if (result.compact === true) return;
      if (result.status === "valid" && result.verdict) {
        record("assess_verdict", "supervisor_verdict", result.verdict, recordOpts);
      }
      record("assess_gate", "gate_decision", {
        event_id: ctx.event_id, mode: "shadow",
        decision: result.status === "valid" ? result.verdict.decision : "hold",
        severity: result.status === "valid" ? result.verdict.severity : "warn",
        effect: "recorded", assessment_status: result.status,
        reason_codes: result.reason ? [result.reason] : [],
      }, recordOpts);
    })().catch(() => {});
  }

  api.on("session_shutdown", () => {
    outputReviewUiClosed = true;
    activeOutputReview = null;
    clearOutputReviewStatus();
    outputReviewUiContext = null;
    if (!session) return;
    if (session.interactionId) {
      enhancementController?.cancelInteraction?.({
        host, session_id: session.id, interaction_id: session.interactionId,
        reason: "session_shutdown",
      });
    }
    session.assessAbort?.abort();
    outputReviewSession?.close?.("session_shutdown");
    outputReviewSession = null;
    activeSessionId = null;
    const { id, sequence, failed } = session;
    session = undefined;
    try {
      emit({ capture: failed ? "failed" : "closed", session_id: id, host, event_count: sequence });
    } catch {
      // An absent footer also marks a partial capture.
    }
  });
}

export function cliObserver(host, {
  defaultLog, injectReminder = false, enhancementPriority = false,
  outputReview = undefined,
} = {}) {
  return (api) => {
    const path = process.env.SUPERVISOR_SHADOW_LOG ?? defaultLog;
    const hostVersion = process.env.SUPERVISOR_SHADOW_HOST_VERSION ?? (defaultLog ? "unknown" : undefined);
    if (!path || !isAbsolute(path) || !hostVersion) return;
    const reviewDisabled = /^(1|true|yes|on)$/iu.test(
      String(process.env.SUPERVISOR_OUTPUT_REVIEW_DISABLED ?? "").trim());
    const outputReviewEnabled = host === "omp" &&
      (outputReview === undefined ? !reviewDisabled : outputReview === true && !reviewDisabled);
    observeCliSession(api, host, {
      hostVersion,
      entryMode: defaultLog ? "installed_shadow" : "cli_json",
      injectReminder,
      enhancementPriority,
      outputReview: outputReviewEnabled,
      emit: (row) => appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 }),
      // Installed mode shares one lease across host processes so only one
      // local 2B inference runs at a time. CLI/lib test runs leave it off.
      capacity: defaultLog
        ? new SharedCapacity({ name: "2b-local-supervisor", capacity: 1 })
        : null,
    });
  };
}
