// Pure, synchronous TTSR rule-source loaders shared by Pi and OMP adapters.
//
// This module intentionally has no top-level filesystem reads, global caches,
// or registry/assessment imports. Loading is explicit from options so callers
// can keep stream paths side-effect free and tests can use temporary fixtures.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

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
  // finalOnly: rule text is adjudicated only at the turn-final checkpoint
  // (stream end with no tool-call blocks), never at per-block text_end.
  // Only meaningful for scope "text" rules on hosts that emit a final
  // checkpoint; absent/false keeps the legacy per-block behavior.
  const finalOnly = meta.finalOnly === true ||
    String(meta.finalOnly ?? "").trim().toLowerCase() === "true" ||
    override.finalOnly === true;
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
    finalOnly,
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
    finalOnly,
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

export function resolveDshHome(options = {}) {
  const env = options.env ?? process.env;
  if (typeof options.dshHome === "string" && options.dshHome.trim()) {
    return resolve(options.dshHome);
  }
  if (typeof env?.DSH_HOME === "string" && env.DSH_HOME.trim()) {
    return resolve(env.DSH_HOME);
  }
  return join(resolveHome(options), ".dsh");
}

function isWithinTrustedRoot(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function dshFrontmatterError(meta) {
  const ast = meta.astCondition ?? meta.ast_condition ?? meta.astConditions;
  const hasAst = Array.isArray(ast) ? ast.length > 0 : (typeof ast === "string" ? ast.trim() !== "" : ast !== undefined);
  if (hasAst) return "ast_condition_unsupported";
  if (typeof meta.question === "string" && meta.question.trim()) return "question_rule_unsupported";
  const raw = meta.condition ?? meta.conditions ?? meta.ttsr_trigger ?? meta.ttsrTrigger;
  const list = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw]);
  if (list.length === 0) return "missing_condition";
  for (const pattern of list) {
    if (typeof pattern !== "string" || !pattern.trim()) return "unsupported_condition_shape";
    if (/^[|>][+-]?$/u.test(pattern.trim())) return "unsupported_condition_frontmatter";
    try {
      new RegExp(pattern);
    } catch {
      return "invalid_condition_regex";
    }
  }
  const globs = meta.globs;
  if (globs !== undefined) {
    const values = Array.isArray(globs) ? globs : [globs];
    if (values.some((item) => typeof item !== "string" || !item.trim())) return "invalid_globs";
  }
  return null;
}

function normalizeDshRule(rule, meta) {
  const rawCondition = meta.condition ?? meta.conditions ?? meta.ttsr_trigger ?? meta.ttsrTrigger;
  const conditions = (Array.isArray(rawCondition) ? rawCondition : [rawCondition])
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => item.trim());
  const globsRaw = meta.globs;
  const globs = Array.isArray(globsRaw) ? globsRaw.map((item) => String(item).trim()).filter(Boolean)
    : (typeof globsRaw === "string" && globsRaw.trim() ? [globsRaw.trim()] : []);
  const repeatGap = Number.isFinite(Number(meta.repeatGap)) && Number(meta.repeatGap) >= 1
    ? Math.floor(Number(meta.repeatGap)) : 10;
  const finalOnly = meta.finalOnly === true ||
    String(meta.finalOnly ?? "").trim().toLowerCase() === "true" ||
    rule.finalOnly === true;
  return {
    ...rule,
    condition: conditions,
    conditions,
    globs,
    host_path_globs: globs,
    repeatMode: rule.repeatMode === "unknown" ? "once" : rule.repeatMode,
    repeat_mode: rule.repeatMode === "unknown" ? "once" : rule.repeatMode,
    repeatGap,
    finalOnly,
    metadata: {
      ...rule.metadata,
      condition: conditions,
      conditions,
      globs,
      repeatMode: rule.repeatMode === "unknown" ? "once" : rule.repeatMode,
      repeatGap,
      finalOnly,
    },
  };
}

export function loadDshHostTtsrRules(options = {}) {
  const env = options.env ?? process.env;
  const explicitDir = typeof options.rulesDir === "string" && options.rulesDir.trim()
    ? resolve(options.rulesDir) : null;
  const explicitHome = typeof options.dshHome === "string" && options.dshHome.trim() !== "";
  const envHome = typeof env?.DSH_HOME === "string" && env.DSH_HOME.trim() !== "";
  const dshHome = resolveDshHome(options);
  const rulesDir = explicitDir ?? join(dshHome, "agent", "rules");
  let rootLstat = null;
  try {
    rootLstat = lstatSync(rulesDir);
  } catch {
    rootLstat = null;
  }
  // A default ~/.dsh/agent/rules that actually exists (including a dangling
  // symlink/junction) is an installed, configured source. Only a truly absent
  // default directory keeps old-version compatibility.
  const configured = Boolean(explicitDir || explicitHome || envHome || rootLstat !== null);
  const fail = (reason, warnings = []) => ({
    status: "unavailable",
    rules: [],
    reason,
    warnings,
    configured,
    rulesDir,
    source: "dsh_host_rules_dir",
  });
  if (!rootLstat) return fail("rules_dir_missing", configured ? ["rules_dir_missing"] : []);
  if (!explicitDir && rootLstat.isSymbolicLink()) {
    let target;
    try {
      target = realpathSync(rulesDir);
    } catch {
      return fail("rules_dir_unreadable", ["rules_dir_dangling"]);
    }
    let trustedHome;
    try {
      trustedHome = realpathSync(dshHome);
    } catch {
      trustedHome = resolve(dshHome);
    }
    if (!isWithinTrustedRoot(trustedHome, target)) {
      return fail("rules_dir_untrusted_symlink", ["rules_dir_untrusted_symlink"]);
    }
  }
  let realRoot;
  try {
    if (!statSync(rulesDir).isDirectory()) return fail("rules_dir_not_directory");
    realRoot = realpathSync(rulesDir);
  } catch {
    return fail("rules_dir_unreadable");
  }
  let names;
  try {
    names = readdirSync(realRoot)
      .filter((name) => name.endsWith(".md") && !name.startsWith("_") && !name.startsWith("."))
      .sort();
  } catch {
    return fail("rules_dir_unreadable");
  }
  const disabledRules = new Set(Array.isArray(options.disabledRules)
    ? options.disabledRules.map((name) => String(name).trim()).filter(Boolean) : []);
  const skipRules = new Set(Array.isArray(options.skip)
    ? options.skip.map((name) => String(name).trim()).filter(Boolean) : []);
  const overrides = options.overrides && typeof options.overrides === "object" &&
    !Array.isArray(options.overrides) ? options.overrides : {};
  const warnings = [];
  const rules = [];
  for (const name of names) {
    const fullPath = join(realRoot, name);
    let targetPath = fullPath;
    try {
      const lst = lstatSync(fullPath);
      if (lst.isSymbolicLink()) {
        targetPath = realpathSync(fullPath);
        if (!isWithinTrustedRoot(realRoot, targetPath)) {
          warnings.push({ file: name, reason: "symlink_escape" });
          continue;
        }
        if (!statSync(targetPath).isFile()) {
          warnings.push({ file: name, reason: "not_regular_file" });
          continue;
        }
      } else if (!lst.isFile()) {
        warnings.push({ file: name, reason: "not_regular_file" });
        continue;
      }
    } catch {
      warnings.push({ file: name, reason: "rule_file_unreadable" });
      continue;
    }
    let text;
    try {
      text = readFileSync(targetPath, "utf8");
    } catch {
      warnings.push({ file: name, reason: "rule_file_unreadable" });
      continue;
    }
    const ruleName = name.replace(/\.md$/u, "");
    if (disabledRules.has(ruleName)) continue;
    if (skipRules.has(ruleName)) continue;
    const { meta, body } = parseFrontmatter(text);
    const isDisabled = String(meta.disabled ?? "").toLowerCase() === "true" ||
      String(meta.enabled ?? "").toLowerCase() === "false";
    if (!body.trim() || isDisabled) continue;
    const error = dshFrontmatterError(meta);
    if (error) {
      warnings.push({ file: name, reason: error });
      continue;
    }
    const override = overrides[ruleName] && typeof overrides[ruleName] === "object"
      ? { ...overrides[ruleName] } : {};
    if (override.interruptMode !== undefined &&
        !["always", "never", "prose-only", "tool-only", "once", "block", "interrupt", "enforce", "strict"]
          .includes(String(override.interruptMode).toLowerCase())) {
      warnings.push({ file: name, reason: "unsupported_interrupt_mode" });
      continue;
    }
    if (override.repeatMode !== undefined &&
        !["once", "after-gap", "always"].includes(String(override.repeatMode).toLowerCase())) {
      warnings.push({ file: name, reason: "unsupported_repeat_mode" });
      continue;
    }
    if (meta.interruptMode !== undefined &&
        !["always", "never", "prose-only", "tool-only", "once", "block", "interrupt", "enforce", "strict"]
          .includes(String(meta.interruptMode).toLowerCase())) {
      warnings.push({ file: name, reason: "unsupported_interrupt_mode" });
      continue;
    }
    if (meta.repeatMode !== undefined &&
        !["once", "after-gap", "always"].includes(String(meta.repeatMode).toLowerCase())) {
      warnings.push({ file: name, reason: "unsupported_repeat_mode" });
      continue;
    }
    if (meta.repeatGap !== undefined &&
        !(Number.isFinite(Number(meta.repeatGap)) && Number(meta.repeatGap) >= 1)) {
      warnings.push({ file: name, reason: "invalid_repeat_gap" });
      continue;
    }
    const normalizedMeta = {
      ...meta,
      interruptMode: meta.interruptMode ?? "always",
      repeatMode: meta.repeatMode ?? "once",
    };
    const normalizedOverride = {
      ...override,
      ...(override.interruptMode !== undefined
        ? { interruptMode: String(override.interruptMode).toLowerCase() } : {}),
      ...(override.repeatMode !== undefined
        ? { repeatMode: String(override.repeatMode).toLowerCase() } : {}),
    };
    const rule = normalizeDshRule(buildRule({
      ruleName,
      dir: realRoot,
      fileName: name,
      text,
      meta: normalizedMeta,
      body,
      override: normalizedOverride,
    }), normalizedMeta);
    rules.push(rule);
  }
  if (warnings.length > 0) {
    return fail(warnings[0].reason ?? "invalid_dsh_ttsr_rule", warnings);
  }
  return {
    status: "ok",
    rules,
    reason: null,
    warnings: [],
    configured,
    rulesDir: realRoot,
    source: "dsh_host_rules_dir",
  };
}

export function loadHostTtsrRules(host = "omp", options = {}) {
  let hostName = host;
  let opts = options;
  if (host && typeof host === "object") {
    opts = host;
    hostName = typeof opts.host === "string" && opts.host ? opts.host : "omp";
  }
  if (hostName === "dsh") return loadDshHostTtsrRules(opts);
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
