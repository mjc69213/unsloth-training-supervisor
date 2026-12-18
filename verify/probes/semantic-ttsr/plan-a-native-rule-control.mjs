// Real native TTSR rule control for Plan A acceptance.
// Read-only: emits only safe id/body SHA-256, normalized effective scope, count,
// and the actual authority; raw rule bodies and paths never enter the result.
import { createHash } from "node:crypto";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR_ROOT = resolve(HERE, "../../..");
const OMP_SDK_PATH = join(
  SUPERVISOR_ROOT,
  ".omp-19.7.0/node_modules/@oh-my-pi/pi-coding-agent/src/sdk.ts",
);
const OMP_SESSION_MANAGER_PATH = join(
  SUPERVISOR_ROOT,
  ".omp-19.7.0/node_modules/@oh-my-pi/pi-coding-agent/src/session/session-manager.ts",
);
const PI_RULES_MODULE_PATH = process.env.PI_TTSR_RULES_MODULE_PATH ||
  join(homedir(), ".pi", "agent", "extensions", "ttsr", "rules.ts");
const OMP_AUTHORITY = "omp_sdk_createAgentSession_ttsrManager";
const PI_AUTHORITY = "pi_installed_extension_loadConfig_loadRules";
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/u;

function unavailable(host, reason) {
  return {
    authority: "unavailable",
    status: "unavailable",
    host: typeof host === "string" && host.length > 0 ? host : "unknown",
    rule_count: 0,
    rules: [],
    reason,
  };
}

function sha256(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function safeErrorCode(error) {
  for (const candidate of [error?.code, error?.name]) {
    if (typeof candidate === "string" && SAFE_CODE.test(candidate)) return candidate;
  }
  return "unknown";
}

function canonicalTokens(rawScope) {
  const raw = Array.isArray(rawScope)
    ? rawScope
    : (typeof rawScope === "string" ? rawScope.split(",") : []);
  const tokens = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const token = item.trim().toLowerCase();
    if (token.length > 0) tokens.push(token);
  }
  // Host-effective default: text+tool only (never thinking) when scope is absent.
  const effective = tokens.length > 0 ? tokens : ["text", "tool"];
  return [...new Set(effective)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function canonicalGlobs(rawGlobs) {
  const raw = Array.isArray(rawGlobs)
    ? rawGlobs
    : (typeof rawGlobs === "string" ? [rawGlobs] : []);
  const globs = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const glob = item.trim().replaceAll("\\", "/").toLowerCase();
    if (glob.length > 0) globs.push(glob);
  }
  return [...new Set(globs)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function scopeDigest(tokens, globs) {
  // Canonical encoding shared with production: {"v":1,"tokens":[...],"globs":[...]}.
  return sha256(JSON.stringify({ v: 1, tokens, globs }));
}

function projectRule(rule) {
  const tokens = canonicalTokens(rule?.scope);
  const globs = canonicalGlobs(rule?.globs);
  return {
    id_sha256: sha256(rule?.name ?? ""),
    body_sha256: sha256(rule?.content ?? ""),
    scope_sha256: scopeDigest(tokens, globs),
    scope_count: tokens.length,
    globs_count: globs.length,
  };
}

function projectHostStyleRule(rule) {
  // Emulate buildRuleIndex scope join(',') followed by canonicalDigestTokens split(',').
  const serializedScope = Array.isArray(rule?.scope)
    ? rule.scope.join(",")
    : String(rule?.scope ?? rule?.scopes ?? "");
  const tokens = canonicalTokens(serializedScope);
  const globs = canonicalGlobs(rule?.globs);
  return {
    id_sha256: sha256(rule?.name ?? ""),
    body_sha256: sha256(rule?.content ?? ""),
    scope_sha256: scopeDigest(tokens, globs),
    scope_count: tokens.length,
    globs_count: globs.length,
  };
}

function projectRules(rules, authority, host) {
  if (!Array.isArray(rules)) return unavailable(host, "resolved_rules_unavailable");
  const projected = rules
    .map(projectRule)
    .sort((left, right) =>
      (left.id_sha256 < right.id_sha256 ? -1 : left.id_sha256 > right.id_sha256 ? 1 : 0) ||
      (left.body_sha256 < right.body_sha256 ? -1 : left.body_sha256 > right.body_sha256 ? 1 : 0) ||
      (left.scope_sha256 < right.scope_sha256 ? -1 : left.scope_sha256 > right.scope_sha256 ? 1 : 0));
  const hostStyle = rules
    .map(projectHostStyleRule)
    .sort((left, right) =>
      (left.id_sha256 < right.id_sha256 ? -1 : left.id_sha256 > right.id_sha256 ? 1 : 0) ||
      (left.body_sha256 < right.body_sha256 ? -1 : left.body_sha256 > right.body_sha256 ? 1 : 0) ||
      (left.scope_sha256 < right.scope_sha256 ? -1 : left.scope_sha256 > right.scope_sha256 ? 1 : 0));
  return {
    authority,
    status: "ok",
    host,
    rule_count: projected.length,
    rules: projected,
    host_style_rules: hostStyle,
    host_style_digest: sha256(JSON.stringify(hostStyle)),
  };
}

function isDirectory(pathValue) {
  try {
    return statSync(pathValue).isDirectory();
  } catch {
    return false;
  }
}

function isInside(parent, candidate) {
  const parentResolved = resolve(parent);
  const candidateResolved = resolve(candidate);
  return candidateResolved === parentResolved ||
    candidateResolved.startsWith(parentResolved + sep);
}

function realProfileRoots() {
  return [
    join(homedir(), ".omp", "agent"),
    join(homedir(), ".pi", "agent"),
  ];
}

function touchesRealProfile(pathValue) {
  return realProfileRoots().some((root) => isInside(root, pathValue));
}

function parseRuleRoots(value) {
  if (value === undefined || value === null) return { roots: [] };
  const raw = Array.isArray(value) ? value : [value];
  const roots = [];
  for (const item of raw) {
    if (typeof item !== "string") return { error: "rule_root_invalid" };
    const token = item.trim();
    if (!token) continue;
    if (token.startsWith("~") || !isAbsolute(token)) return { error: "rule_root_not_isolated" };
    if (touchesRealProfile(token)) return { error: "rule_root_is_real_profile" };
    roots.push(resolve(token));
  }
  return { roots };
}

function validateIsolatedDirs(cwd, agentDir) {
  if (typeof cwd !== "string" || typeof agentDir !== "string" || !cwd || !agentDir) {
    return "isolated_dirs_required";
  }
  if (!isAbsolute(cwd) || !isAbsolute(agentDir)) return "isolated_dirs_must_be_absolute";
  if (touchesRealProfile(cwd) || touchesRealProfile(agentDir)) return "isolated_dir_is_real_profile";
  if (!isDirectory(cwd) || !isDirectory(agentDir)) return "isolated_dirs_missing";
  return null;
}

function validateOmpConfig(agentDir, configPath) {
  const defaultConfigs = [
    resolve(agentDir, "config.yml"),
    resolve(agentDir, "config.yaml"),
  ];
  if (configPath !== undefined && configPath !== null && configPath !== "") {
    if (typeof configPath !== "string" || !isAbsolute(configPath)) return "omp_config_must_be_absolute";
    const resolved = resolve(configPath);
    if (touchesRealProfile(resolved)) return "omp_config_is_real_profile";
    if (!defaultConfigs.includes(resolved)) return "omp_config_must_live_in_agent_dir";
    if (!existsSync(resolved)) return "omp_config_missing";
    return null;
  }
  if (!defaultConfigs.some((candidate) => existsSync(candidate))) {
    return "omp_isolated_config_required";
  }
  return null;
}

function validatePiConfig(configPath, ttsrConfigPath) {
  const chosen = configPath ?? ttsrConfigPath;
  if (typeof chosen !== "string" || chosen.length === 0) return { error: "pi_isolated_config_required" };
  if (!isAbsolute(chosen)) return { error: "pi_config_must_be_absolute" };
  const resolved = resolve(chosen);
  if (touchesRealProfile(resolved)) return { error: "pi_config_is_real_profile" };
  if (!existsSync(resolved)) return { error: "pi_config_missing" };
  return { path: resolved };
}

function silenceHostOutput() {
  const saved = {};
  for (const key of ["log", "info", "warn", "error", "debug"]) {
    saved[key] = console[key];
    console[key] = () => {};
  }
  const savedStderrWrite = process.stderr.write;
  process.stderr.write = () => true;
  return () => {
    for (const key of Object.keys(saved)) console[key] = saved[key];
    process.stderr.write = savedStderrWrite;
  };
}

async function withEnv(overrides, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function collectOmp({ cwd, agentDir, configPath, ruleRoots }) {
  const dirError = validateIsolatedDirs(cwd, agentDir);
  if (dirError) return unavailable("omp", dirError);
  const configError = validateOmpConfig(agentDir, configPath);
  if (configError) return unavailable("omp", configError);
  const roots = parseRuleRoots(ruleRoots);
  if (roots.error) return unavailable("omp", roots.error);
  if (typeof Bun === "undefined") return unavailable("omp", "bun_runtime_required");

  let restore = () => {};
  try {
    restore = silenceHostOutput();
    return await withEnv({
      PI_CODING_AGENT_DIR: resolve(agentDir),
      SUPERVISOR_OMP_STREAM_HOOK: undefined,
      SUPERVISOR_ON_DEMAND_BOM_PILOT: undefined,
      SUPERVISOR_THREE_SOURCE_SEMANTIC_ENFORCE: undefined,
      SUPERVISOR_OMP_ENFORCE_PROJECTS: undefined,
    }, async () => {
      const sdk = await import(pathToFileURL(OMP_SDK_PATH).href);
      const { SessionManager } = await import(pathToFileURL(OMP_SESSION_MANAGER_PATH).href);
      if (typeof sdk.createAgentSession !== "function" ||
          typeof SessionManager?.inMemory !== "function") {
        return unavailable("omp", "omp_sdk_unavailable");
      }
      const created = await sdk.createAgentSession({
        cwd: resolve(cwd),
        agentDir: resolve(agentDir),
        sessionManager: SessionManager.inMemory(resolve(cwd)),
        bindProcessState: false,
        disableExtensionDiscovery: true,
        ...(roots.roots.length > 0 ? { additionalExtensionPaths: roots.roots } : {}),
      });
      try {
        const rules = created?.session?.ttsrManager?.getRules?.();
        return projectRules(rules, OMP_AUTHORITY, "omp");
      } finally {
        try {
          await created?.session?.dispose?.();
        } catch {
          // Disposal failure does not change the already captured native control.
        }
      }
    });
  } catch (error) {
    return unavailable("omp", `omp_native_session_failed:${safeErrorCode(error)}`);
  } finally {
    restore();
  }
}

async function collectPi({ cwd, agentDir, configPath, ttsrConfigPath, ruleRoots }) {
  const dirError = validateIsolatedDirs(cwd, agentDir);
  if (dirError) return unavailable("pi", dirError);
  const config = validatePiConfig(configPath, ttsrConfigPath);
  if (config.error) return unavailable("pi", config.error);
  const roots = parseRuleRoots(ruleRoots);
  if (roots.error) return unavailable("pi", roots.error);
  if (typeof Bun === "undefined") return unavailable("pi", "bun_runtime_required");

  let restore = () => {};
  try {
    restore = silenceHostOutput();
    return await withEnv({ TTSR_CONFIG_PATH: config.path }, async () => {
      const rulesModule = await import(pathToFileURL(PI_RULES_MODULE_PATH).href);
      if (typeof rulesModule.loadConfig !== "function" ||
          typeof rulesModule.loadRules !== "function") {
        return unavailable("pi", "pi_resolver_unavailable");
      }
      const loadedConfig = rulesModule.loadConfig(resolve(cwd));
      if (roots.roots.length > 0) loadedConfig.ruleRoots = roots.roots;
      if (!Array.isArray(loadedConfig.ruleRoots)) {
        return unavailable("pi", "pi_rule_roots_unavailable");
      }
      for (const root of loadedConfig.ruleRoots) {
        if (typeof root !== "string" || root.startsWith("~") || !isAbsolute(root)) {
          return unavailable("pi", "pi_rule_roots_not_isolated");
        }
        if (touchesRealProfile(root)) return unavailable("pi", "pi_rule_root_is_real_profile");
      }
      const rules = rulesModule.loadRules(loadedConfig, resolve(cwd));
      return projectRules(rules, PI_AUTHORITY, "pi");
    });
  } catch (error) {
    return unavailable("pi", `pi_native_resolver_failed:${safeErrorCode(error)}`);
  } finally {
    restore();
  }
}

export async function collectNativeRuleControl(options = {}) {
  const host = options?.host;
  if (host !== "omp" && host !== "pi") return unavailable(host, "invalid_host");
  try {
    return host === "omp" ? await collectOmp(options) : await collectPi(options);
  } catch (error) {
    return unavailable(host, `helper_failed:${safeErrorCode(error)}`);
  }
}

function parseCliArgs(argv) {
  const parsed = { host: "", cwd: "", agentDir: "", configPath: undefined, ttsrConfigPath: undefined, ruleRoots: [], outFile: undefined, help: false };
  const valueAfter = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing_value:${flag}`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help") { parsed.help = true; continue; }
    if (arg === "--host") { parsed.host = valueAfter(index, arg); index += 1; continue; }
    if (arg === "--cwd") { parsed.cwd = valueAfter(index, arg); index += 1; continue; }
    if (arg === "--agent-dir") { parsed.agentDir = valueAfter(index, arg); index += 1; continue; }
    if (arg === "--config") { parsed.configPath = valueAfter(index, arg); index += 1; continue; }
    if (arg === "--ttsr-config") { parsed.ttsrConfigPath = valueAfter(index, arg); index += 1; continue; }
    if (arg === "--rule-root") { parsed.ruleRoots.push(valueAfter(index, arg)); index += 1; continue; }
    if (arg === "--out") { parsed.outFile = valueAfter(index, arg); index += 1; continue; }
    throw new Error("unknown_argument");
  }
  return parsed;
}

const USAGE = "Usage: bun plan-a-native-rule-control.mjs --host omp|pi --cwd <isolated-cwd> --agent-dir <isolated-agentDir> [--config <isolated-config>] [--ttsr-config <isolated-tsr-json>] [--rule-root <abs-isolated-root>]... [--out <json-file>]";

async function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stdout.write(JSON.stringify(unavailable("unknown", `invalid_arguments:${safeErrorCode(error)}`)) + "\n");
    return;
  }
  if (parsed.help) {
    process.stdout.write(USAGE + "\n");
    return;
  }
  const result = await collectNativeRuleControl(parsed);
  const text = JSON.stringify(result) + "\n";
  if (typeof parsed.outFile === "string" && parsed.outFile.length > 0) {
    try {
      writeFileSync(resolve(parsed.outFile), text, "utf8");
    } catch (error) {
      process.stdout.write(JSON.stringify(unavailable(parsed.host, `out_write_failed:${safeErrorCode(error)}`)) + "\n");
      return;
    }
  }
  process.stdout.write(text);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stdout.write(JSON.stringify(unavailable("unknown", "helper_failed")) + "\n");
  });
}
