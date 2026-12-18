// Opt-in production Pi enforcement for the single approved project and native
// `git-no-destructive` Bash rule.
//
// The effective rule/config source is the installed Pi TTSR compatibility
// extension discovered from the session's loaded extensionsResult. This
// adapter imports its real rules.ts resolver, validates the resolved rule and
// supported config shape, and fails open on every mismatch, unsupported
// state, or error. The normal Pi entry/extension is never modified.

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import {
  ENFORCE_MODE,
  ENFORCE_RECEIPT_STRING_MAX,
  createProductionEnforceHook,
  isProjectAllowed,
  normalizeProjectPath,
  safeErrorCode,
  sha256Hex,
  verifyHostRule as verifySharedHostRule,
} from "./production-enforce-core.mjs";
import {
  GIT_NO_DESTRUCTIVE_AGENTS,
  PRODUCTION_BYPASS_RULE,
} from "../src/production-bypass-contracts.mjs";
import {
  PI_STREAM_COORDINATOR_CONTRACT_VERSION,
  PI_TRUSTED_REMINDER_DEFAULT,
  createPiStreamFilter,
} from "./pi-stream-filter.mjs";

export { ENFORCE_MODE, ENFORCE_RECEIPT_STRING_MAX };

export const PI_ENFORCE_PROJECTS_ENV = "SUPERVISOR_PI_ENFORCE_PROJECTS";
export const PI_ENFORCE_LOG_ENV = "SUPERVISOR_PI_ENFORCE_LOG_PATH";
export const PI_ENFORCE_MODE = ENFORCE_MODE;

const DEFAULT_PI_ENFORCE_LOG_PATH = fileURLToPath(
  new URL("../logs/pi-production-enforce.jsonl", import.meta.url),
);
const DEFAULT_PI_PACKAGE_ROOT =
  "C:/Users/mjc69/.pi/agent/install/releases/1.9.0/node_modules/@earendil-works/pi-coding-agent";
const wrappedAgents = new WeakSet();

function installedPiExtensionPath() {
  return join(homedir(), ".pi", "agent", "extensions", "ttsr", "index.ts");
}

function installedPiRulePath() {
  return join(homedir(), ".omp", "agent", "rules", "git-no-destructive.md");
}

export function isPiEnforceProjectAllowed(cwd, env = process.env) {
  return isProjectAllowed(cwd, env, PI_ENFORCE_PROJECTS_ENV);
}

function normalizedExtensionPath(extension) {
  return String(extension?.resolvedPath ?? extension?.path ?? "").replace(/\\/gu, "/");
}

export function findPiCompatibilityExtension(
  extensionsResult,
  { trustedExtensionPath = installedPiExtensionPath() } = {},
) {
  const extensions = extensionsResult?.extensions;
  if (!Array.isArray(extensions) || extensions.length === 0) {
    return { ok: false, reason: "compatibility_extension_missing" };
  }
  const expectedPath = normalizeProjectPath(trustedExtensionPath);
  const found = extensions.find((extension) => {
    const resolvedPath = typeof extension?.resolvedPath === "string"
      ? extension.resolvedPath
      : "";
    if (!resolvedPath) return false;
    return normalizeProjectPath(resolvedPath) === expectedPath;
  });
  if (!found) {
    return { ok: false, reason: "compatibility_extension_mismatch" };
  }
  const extensionPath = String(found.resolvedPath);
  const rulesPath = normalizedExtensionPath(found).replace(/\/index\.ts$/iu, "/rules.ts");
  return { ok: true, extensionPath, rulesPath };
}

export async function resolvePiRuntimeMarker(piRoot = null) {
  const root = typeof piRoot === "string" && piRoot
    ? piRoot
    : (process.env.SUPERVISOR_PI_PACKAGE_ROOT || DEFAULT_PI_PACKAGE_ROOT);
  const moduleUrl = pathToFileURL(join(root, "dist/core/agent-session.js")).href;
  const module = await import(moduleUrl);
  if (typeof module.markRuntimeStreamFunction !== "function") {
    throw new Error("Pi runtime markRuntimeStreamFunction is unavailable");
  }
  return module.markRuntimeStreamFunction;
}

function verifyPiConfigShape(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { ok: false, reason: "compatibility_config_invalid" };
  }
  if (config.enabled !== true) return { ok: false, reason: "config_disabled" };
  if (!Array.isArray(config.ruleRoots) ||
      !Array.isArray(config.disabledRules) ||
      !Array.isArray(config.skip) ||
      !config.overrides || typeof config.overrides !== "object" ||
      Array.isArray(config.overrides)) {
    return { ok: false, reason: "config_shape_unsupported" };
  }
  if (config.agentNamespace !== undefined &&
      typeof config.agentNamespace !== "string") {
    return { ok: false, reason: "config_shape_unsupported" };
  }
  const namespace = config.agentNamespace;
  if (namespace && !GIT_NO_DESTRUCTIVE_AGENTS.includes(namespace)) {
    return { ok: false, reason: "agent_namespace_mismatch" };
  }
  return { ok: true };
}

export function verifyPiCompatibilityRules({
  rulesModule,
  cwd,
  snapshotNow = Date.now,
  trustedRulePath = installedPiRulePath(),
}) {
  try {
    if (!rulesModule ||
        typeof rulesModule.loadConfig !== "function" ||
        typeof rulesModule.loadRules !== "function") {
      return { ok: false, reason: "compatibility_resolver_unavailable" };
    }
    const config = rulesModule.loadConfig(cwd);
    const configCheck = verifyPiConfigShape(config);
    if (!configCheck.ok) return configCheck;
    const rules = rulesModule.loadRules(config, cwd);
    if (!Array.isArray(rules)) return { ok: false, reason: "resolved_rules_unavailable" };
    const candidates = rules.filter((rule) =>
      rule && (rule.name === PRODUCTION_BYPASS_RULE.rule_id ||
        rule.id === PRODUCTION_BYPASS_RULE.rule_id));
    if (candidates.length !== 1) {
      return {
        ok: false,
        reason: candidates.length > 1 ? "rule_duplicate" : "rule_missing",
      };
    }
    const rawRule = candidates[0];
    if (rawRule.enabled !== true) return { ok: false, reason: "rule_disabled" };
    if (Array.isArray(rawRule.unsupported) && rawRule.unsupported.length > 0) {
      return {
        ok: false,
        reason: rawRule.unsupported.includes("astCondition")
          ? "rule_ast_condition_unsupported"
          : "rule_unsupported_condition",
      };
    }
    if (!Array.isArray(rawRule.conditions) || rawRule.conditions.length === 0) {
      return { ok: false, reason: "rule_condition_mismatch" };
    }
    for (const condition of rawRule.conditions) {
      if (!condition || typeof condition.source !== "string" ||
          typeof condition.flags !== "string" || condition.flags !== "") {
        return { ok: false, reason: "rule_condition_mismatch" };
      }
    }
    if (Array.isArray(rawRule.globs) && rawRule.globs.length > 0) {
      return { ok: false, reason: "rule_globs_restricted" };
    }
    if (normalizeProjectPath(rawRule.path) !== normalizeProjectPath(trustedRulePath)) {
      return { ok: false, reason: "rule_path_provenance_mismatch" };
    }
    const normalizedRule = {
      ...rawRule,
      condition: rawRule.conditions.map((condition) => condition.source),
    };
    const verified = verifySharedHostRule({
      host: "pi",
      resolvedTtsrRules: [normalizedRule],
      cwd,
      snapshotNow,
    });
    if (!verified.ok) return verified;
    return { ...verified, rule_path: rawRule.path, config_enabled: config.enabled };
  } catch (error) {
    return {
      ok: false,
      reason: "compatibility_resolver_failed",
      error_code: safeErrorCode(error),
    };
  }
}

export function createPiThreeSourceTtsrLoader(resolver) {
  if (!resolver ||
    typeof resolver.loadConfig !== "function" ||
    typeof resolver.loadRules !== "function") {
    return null;
  }
  return ({ cwd: loadCwd }) => {
    try {
      const config = resolver.loadConfig(loadCwd);
      if (config && config.enabled === false) {
        return { status: "ok", rules: [] };
      }
      const rules = resolver.loadRules(config, loadCwd);
      if (!Array.isArray(rules)) {
        return { status: "unavailable", rules: [], reason: "resolved_rules_unavailable" };
      }
      return { status: "ok", rules };
    } catch (error) {
      return {
        status: "unavailable",
        rules: [],
        reason: safeErrorCode(error),
      };
    }
  };
}

export async function createPiProductionEnforceHook({
  cwd = process.cwd(),
  env = process.env,
  now = Date.now,
  log = null,
  logPath = undefined,
  gatewayFactory = undefined,
  budgetMs = undefined,
  extensionsResult = null,
  rulesModule = null,
  trustedExtensionPath = undefined,
  trustedRulePath = undefined,
} = {}) {
  const enabled = isPiEnforceProjectAllowed(cwd, env);
  let extension = { ok: false, reason: "compatibility_extension_missing" };
  let resolver = rulesModule;
  let setupReason = null;
  if (enabled) {
    extension = findPiCompatibilityExtension(
      extensionsResult,
      trustedExtensionPath === undefined ? {} : { trustedExtensionPath },
    );
    if (!extension.ok) {
      setupReason = extension.reason;
    } else if (!resolver) {
      try {
        resolver = await import(pathToFileURL(extension.rulesPath).href);
      } catch (error) {
        setupReason = error?.code === "ERR_MODULE_NOT_FOUND"
          ? "compatibility_extension_missing"
          : "compatibility_extension_import_failed";
      }
    }
    if (!setupReason && (!resolver ||
        typeof resolver.loadConfig !== "function" ||
        typeof resolver.loadRules !== "function")) {
      setupReason = "compatibility_resolver_unavailable";
    }
  }

  // The compatibility extension caches its configuration when it loads at
  // factory startup. Only a session whose startup snapshot proves the exact
  // installed rule is authorized to ever intercept; later disk changes
  // without an extension reload cannot upgrade this hook. Qualified sessions
  // still re-verify every request below so later disable/downgrade fails open.
  let startupReason = setupReason;
  let startupQualified = false;
  if (enabled && !startupReason) {
    const startupVerification = verifyPiCompatibilityRules({
      rulesModule: resolver,
      cwd,
      snapshotNow: now,
      ...(trustedRulePath === undefined ? {} : { trustedRulePath }),
    });
    if (startupVerification.ok) {
      startupQualified = true;
    } else {
      startupReason = startupVerification.reason;
    }
  }

  const threeSourceTtsrLoader = createPiThreeSourceTtsrLoader(resolver);
  const hook = createProductionEnforceHook({
    host: "pi",
    projectEnv: PI_ENFORCE_PROJECTS_ENV,
    logEnv: PI_ENFORCE_LOG_ENV,
    defaultLogPath: DEFAULT_PI_ENFORCE_LOG_PATH,
    contractVersion: PI_STREAM_COORDINATOR_CONTRACT_VERSION,
    sessionId: "pi-production-enforce",
    verifyRule: ({ cwd: hookCwd, now: hookNow }) => {
      if (!startupQualified) {
        return { ok: false, reason: startupReason ?? "startup_not_authorized" };
      }
      return verifyPiCompatibilityRules({
        rulesModule: resolver,
        cwd: hookCwd,
        snapshotNow: hookNow,
        ...(trustedRulePath === undefined ? {} : { trustedRulePath }),
      });
    },
    makeStreamFilter: ({ upstreamFactory, coordinator, fallback }) =>
      createPiStreamFilter({
        upstreamFactory,
        coordinator,
        maxRetries: 1,
        trustedReminder: PI_TRUSTED_REMINDER_DEFAULT,
        ...(fallback ? { fallback } : {}),
      }),
    extraMeta: {
      compatibility_extension_present: extension.ok,
      compatibility_extension_path_hash: extension.ok
        ? sha256Hex(extension.extensionPath).slice(0, 16)
        : null,
      runtime_stream_metadata: "markRuntimeStreamFunction",
      rule_resolver_source: "installed_pi_compat_extension",
      startup_authorized: enabled ? startupQualified : false,
      ...(startupReason ? { startup_reason: startupReason } : {}),
    },
    cwd,
    env,
    now,
    log,
    logPath,
    gatewayFactory,
    budgetMs,
    ttsrRulesLoader: threeSourceTtsrLoader,
  });
  return hook;
}

export async function instrumentPiEnforceSession({
  session,
  modelRuntime,
  options = {},
  extensionsResult = null,
  piRoot = null,
  markRuntimeStreamFunction = null,
  env = process.env,
} = {}) {
  try {
    const agent = session?.agent;
    if (!agent || typeof agent.streamFunction !== "function") {
      return { installed: false, reason: "agent_stream_unavailable" };
    }
    if (wrappedAgents.has(agent)) {
      return { installed: false, reason: "already_wrapped" };
    }
    const cwd = typeof options?.cwd === "string" && options.cwd
      ? options.cwd : process.cwd();
    if (!isPiEnforceProjectAllowed(cwd, env)) {
      return { installed: false, enabled: false, reason: "project_not_enabled" };
    }
    const hook = await createPiProductionEnforceHook({
      cwd,
      env,
      extensionsResult,
    });
    if (!hook.meta.enabled) {
      return { installed: false, enabled: false, reason: "project_not_enabled" };
    }
    let marker = markRuntimeStreamFunction;
    if (typeof marker !== "function") {
      try {
        marker = await resolvePiRuntimeMarker(piRoot);
      } catch {
        marker = null;
      }
    }
    if (typeof marker !== "function") {
      hook.failOpen("runtime_marker_unavailable");
      return {
        installed: false,
        enabled: true,
        reason: "runtime_marker_unavailable",
        meta: hook.meta,
      };
    }
    const originalStreamFunction = agent.streamFunction;
    const verifyNativeWrite = createPiNativeWriteVerifier(session, { piRoot });
    const wrapped = function wrappedPiEnforceStreamFunction(model, context, streamOptions) {
      return hook.wrap({
        model,
        context,
        options: streamOptions ?? {},
        upstreamFactory: (upstreamModel, upstreamContext, upstreamOptions) =>
          originalStreamFunction.call(agent, upstreamModel, upstreamContext, upstreamOptions),
        verifyNativeWrite,
      });
    };
    marker(wrapped, modelRuntime);
    agent.streamFunction = wrapped;
    wrappedAgents.add(agent);
    return {
      installed: true,
      enabled: true,
      meta: hook.meta,
      hook,
    };
  } catch (error) {
    return {
      installed: false,
      reason: "enforce_hook_failed",
      error_code: safeErrorCode(error),
    };
  }
}

const PI_PINNED_WRITE_JS_SHA256 =
  "0e9daec15a5001cafe651db391aed63a463c346d29b60e6dc91ef09477fd22f5";

function piPackageRoot(piRoot = null) {
  return typeof piRoot === "string" && piRoot
    ? piRoot
    : (process.env.SUPERVISOR_PI_PACKAGE_ROOT || DEFAULT_PI_PACKAGE_ROOT);
}

function verifyPinnedPiWriteDefinition(piRoot = null) {
  try {
    const root = piPackageRoot(piRoot);
    const packageMeta = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    );
    if (packageMeta?.version !== "1.9.0") {
      return { ok: false, reason: "pi_package_version_mismatch" };
    }
    const writeSource = readFileSync(
      join(root, "dist/core/tools/write.js"),
    );
    const hash = createHash("sha256").update(writeSource).digest("hex");
    if (hash !== PI_PINNED_WRITE_JS_SHA256) {
      return { ok: false, reason: "pi_write_definition_hash_mismatch" };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "pi_write_definition_unavailable" };
  }
}

export function createPiNativeWriteVerifier(
  session,
  { piRoot = null, root = undefined } = {},
) {
  if (!session ||
      typeof session.getAllTools !== "function" ||
      typeof session.getActiveToolNames !== "function") {
    return null;
  }
  const resolvedRoot = root === undefined ? piRoot : root;
  return function verifyNativeWrite() {
    try {
      const pinned = verifyPinnedPiWriteDefinition(resolvedRoot);
      if (!pinned.ok) return pinned;
      const allTools = session.getAllTools();
      const activeNames = session.getActiveToolNames();
      if (!Array.isArray(allTools) || !Array.isArray(activeNames)) {
        return { ok: false, reason: "pi_tool_registry_unavailable" };
      }
      const writes = allTools.filter((tool) => tool?.name === "write");
      if (writes.length !== 1) {
        return {
          ok: false,
          reason: writes.length > 1
            ? "pi_native_write_duplicate" : "pi_native_write_missing",
        };
      }
      const tool = writes[0];
      const info = tool.sourceInfo;
      if (!info || info.source !== "builtin" ||
          info.path !== "builtin:write") {
        return { ok: false, reason: "pi_native_write_provenance_mismatch" };
      }
      const active = activeNames.includes("write");
      return {
        ok: true,
        host: "pi",
        toolName: "write",
        source: "builtin",
        sourcePath: info.path,
        active,
      };
    } catch (error) {
      return {
        ok: false,
        reason: "pi_native_write_verify_failed",
        error_code: safeErrorCode(error),
      };
    }
  };
}
