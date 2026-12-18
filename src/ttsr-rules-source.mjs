// Pure, synchronous TTSR rule-source loaders shared by Pi and OMP adapters.
//
// This module intentionally has no top-level filesystem reads, global caches,
// or registry/assessment imports. Loading is explicit from options so callers
// can keep stream paths side-effect free and tests can use temporary fixtures.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const HOST_RULE_DIR_PARTS = {
  omp: [".omp", "agent", "rules"],
  pi: [".pi", "agent", "rules"],
};

function ruleDigest(text) {
  return createHash("sha256").update(JSON.stringify({ rule: text })).digest("hex").slice(0, 12);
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

export function parseFrontmatter(text) {
  const match = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)([\s\S]*)$/u.exec(String(text ?? ""));
  if (!match) return { meta: {}, body: String(text ?? "").trim() };
  const meta = {};
  let listKey = null;
  for (const line of String(match[1] ?? "").split(/\r?\n/u)) {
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

function resolveHome(options = {}) {
  const env = options.env ?? process.env;
  const configured = options.home ?? env?.HOME;
  return typeof configured === "string" && configured ? configured : homedir();
}

function resolveCwd(options = {}) {
  return typeof options.cwd === "string" && options.cwd ? options.cwd : process.cwd();
}

function expandRuleRoot(root, { home, cwd }) {
  const raw = String(root ?? "").trim();
  if (!raw) return null;
  let value = raw;
  if (value === "~") value = home;
  else if (value.startsWith("~/") || value.startsWith("~\\")) value = join(home, value.slice(2));
  value = value.replace(/<cwd>/gu, cwd);
  return isAbsolute(value) ? value : resolve(cwd, value);
}

function directoryState(dir) {
  try {
    if (!existsSync(dir)) return "missing";
    return statSync(dir).isDirectory() ? "directory" : "not-directory";
  } catch {
    return "unreadable";
  }
}

function buildRule({ ruleName, dir, fileName, text, meta, body, override = {} }) {
  const scopeRaw = Array.isArray(meta.scope) ? meta.scope.join(",") : String(meta.scope ?? "");
  const scope = scopeRaw ? [scopeRaw] : [];
  const priority = override.priority ?? 700;
  const interruptMode = override.interruptMode ?? meta.interruptMode ?? "unknown";
  const repeatMode = override.repeatMode ?? meta.repeatMode ?? "unknown";
  const agents = Array.isArray(meta.agents) ? meta.agents : metaValue(meta.agents);
  const rulePath = join(dir, fileName);
  const metadata = {
    ...meta,
    ...(Object.keys(override).length > 0 ? { override: { ...override } } : {}),
    path: rulePath,
    scope,
    scope_raw: scopeRaw || "unknown",
    priority,
    interruptMode,
    repeatMode,
    agents,
  };
  return {
    id: `ttsr.${ruleName}`,
    name: ruleName,
    source: "ttsr",
    title: String(meta.description ?? ruleName),
    text: body,
    content: body,
    scope,
    scope_raw: scopeRaw || "unknown",
    priority,
    version: `sha256:${ruleDigest(text)}`,
    path: rulePath,
    interruptMode,
    interrupt_mode: interruptMode,
    repeatMode,
    repeat_mode: repeatMode,
    agents,
    metadata,
  };
}

function readRuleDirectory(dir, {
  disabledRules = new Set(),
  skipRules = new Set(),
  overrides = {},
} = {}) {
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".md") &&
      !name.startsWith("_") && !name.startsWith(".")).sort();
  } catch {
    return { ok: false, rules: [] };
  }
  const rules = [];
  for (const name of names) {
    let text;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue;
    }
    const ruleName = name.replace(/\.md$/u, "");
    const { meta, body } = parseFrontmatter(text);
    const isDisabled = String(meta.disabled ?? "").toLowerCase() === "true" ||
      disabledRules.has(ruleName) || !body.trim();
    if (isDisabled) {
      // Disabled entries remove any earlier-root rule with the same name.
      rules.push({ name: ruleName, disabled: true });
      continue;
    }
    if (skipRules.has(ruleName)) continue;
    const override = overrides[ruleName] && typeof overrides[ruleName] === "object"
      ? overrides[ruleName]
      : {};
    rules.push({
      name: ruleName,
      disabled: false,
      rule: buildRule({ ruleName, dir, fileName: name, text, meta, body, override }),
    });
  }
  return { ok: true, rules };
}

function unavailable(reason) {
  return { status: "unavailable", rules: [], reason };
}

export function loadPiTtsrRules(options = {}) {
  const env = options.env ?? process.env;
  const home = resolveHome(options);
  const cwd = resolveCwd(options);
  const configPath = options.configPath ??
    (typeof env?.TTSR_CONFIG_PATH === "string" && env.TTSR_CONFIG_PATH
      ? env.TTSR_CONFIG_PATH
      : join(home, ".pi", "agent", "ttsr.json"));
  if (!existsSync(configPath)) return unavailable("config_missing");

  let config;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return unavailable("config_invalid");
    }
  } catch {
    return unavailable("config_invalid");
  }

  const rawRoots = Array.isArray(config.ruleRoots) ? config.ruleRoots : [];
  const configuredRoots = rawRoots
    .map((root) => expandRuleRoot(root, { home, cwd }))
    .filter(Boolean);
  const hostDir = options.rulesDir ?? join(home, ...HOST_RULE_DIR_PARTS.pi);
  const roots = [];
  if (options.includeHostRulesDir !== false && directoryState(hostDir) === "directory") {
    roots.push(hostDir);
  }
  for (const root of configuredRoots) {
    if (root === hostDir) continue;
    if (directoryState(root) === "directory") roots.push(root);
  }
  if (roots.length === 0) {
    return unavailable(configuredRoots.length > 0 ? "rule_roots_missing" : "rule_directories_missing");
  }

  const disabledRules = new Set(Array.isArray(config.disabledRules)
    ? config.disabledRules.map((name) => String(name).trim()).filter(Boolean)
    : []);
  const skipRules = new Set(Array.isArray(config.skip)
    ? config.skip.map((name) => String(name).trim()).filter(Boolean)
    : []);
  const overrides = config.overrides && typeof config.overrides === "object" &&
    !Array.isArray(config.overrides) ? config.overrides : {};

  const rulesMap = new Map();
  let readableSources = 0;
  for (const root of roots) {
    const loaded = readRuleDirectory(root, { disabledRules, skipRules, overrides });
    if (!loaded.ok) continue;
    readableSources += 1;
    // Last-root-wins: later roots override earlier roots by rule name.
    for (const entry of loaded.rules) {
      if (entry.disabled) rulesMap.delete(entry.name);
      else rulesMap.set(entry.name, entry.rule);
    }
  }
  if (readableSources === 0) return unavailable("rule_roots_unreadable");
  return { status: "ok", rules: [...rulesMap.values()] };
}

export function loadHostTtsrRules(host = "omp", options = {}) {
  let hostName = host;
  let opts = options;
  if (host && typeof host === "object") {
    opts = host;
    hostName = typeof opts.host === "string" && opts.host ? opts.host : "omp";
  }
  const env = opts.env ?? process.env;
  const home = resolveHome(opts);
  const parts = HOST_RULE_DIR_PARTS[hostName];
  if (!parts) return unavailable("unknown_host");
  const rulesDir = opts.rulesDir ?? join(home, ...parts);
  const state = directoryState(rulesDir);
  if (state !== "directory") return unavailable("rules_dir_missing");

  const disabledRules = new Set(Array.isArray(opts.disabledRules)
    ? opts.disabledRules.map((name) => String(name).trim()).filter(Boolean)
    : []);
  const skipRules = new Set(Array.isArray(opts.skip)
    ? opts.skip.map((name) => String(name).trim()).filter(Boolean)
    : []);
  const overrides = opts.overrides && typeof opts.overrides === "object" &&
    !Array.isArray(opts.overrides) ? opts.overrides : {};
  const loaded = readRuleDirectory(rulesDir, { disabledRules, skipRules, overrides });
  if (!loaded.ok) return unavailable("rules_dir_unreadable");

  const rulesMap = new Map();
  for (const entry of loaded.rules) {
    if (!entry.disabled) rulesMap.set(entry.name, entry.rule);
  }
  return { status: "ok", rules: [...rulesMap.values()] };
}

export function loadOmpHostTtsrRules(options = {}) {
  return loadHostTtsrRules("omp", options);
}
