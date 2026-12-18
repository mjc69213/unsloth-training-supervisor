// Opt-in production OMP stream enforcement for the single approved project
// and native rule `git-no-destructive`.
//
// Host-neutral safety, receipt, narrow Bash boundary, rule snapshot and
// coordinator logic lives in production-enforce-core.mjs. This adapter only
// binds OMP environment names, the OMP stream-filter wrapper, and native OMP
// resolved rule input.

import { fileURLToPath } from "node:url";
import {
  ENFORCE_MODE,
  ENFORCE_RECEIPT_STRING_MAX,
  createProductionEnforceHook,
  isProjectAllowed,
  verifyHostRule as verifySharedHostRule,
} from "./production-enforce-core.mjs";
import { createPiStreamFilter } from "./pi-stream-filter.mjs";
import {
  createOmpStreamFilter,
  OMP_STREAM_COORDINATOR_CONTRACT_VERSION,
  OMP_TRUSTED_REMINDER_DEFAULT,
} from "./omp-stream-filter.mjs";

export { ENFORCE_MODE, ENFORCE_RECEIPT_STRING_MAX };

export const ENFORCE_PROJECTS_ENV = "SUPERVISOR_OMP_ENFORCE_PROJECTS";
export const ENFORCE_LOG_ENV = "SUPERVISOR_OMP_ENFORCE_LOG_PATH";

const DEFAULT_ENFORCE_LOG_PATH = fileURLToPath(
  new URL("../logs/omp-production-enforce.jsonl", import.meta.url),
);

export function isEnforceProjectAllowed(cwd, env = process.env) {
  return isProjectAllowed(cwd, env, ENFORCE_PROJECTS_ENV);
}

function verifyHostRule(resolvedTtsrRules, cwd, snapshotNow) {
  return verifySharedHostRule({
    host: "omp",
    resolvedTtsrRules,
    cwd,
    snapshotNow,
  });
}

export function createOmpProductionEnforceHook({
  cwd = process.cwd(),
  env = process.env,
  now = Date.now,
  log = null,
  logPath = undefined,
  gatewayFactory = undefined,
  budgetMs = undefined,
} = {}) {
  return createProductionEnforceHook({
    host: "omp",
    projectEnv: ENFORCE_PROJECTS_ENV,
    logEnv: ENFORCE_LOG_ENV,
    defaultLogPath: DEFAULT_ENFORCE_LOG_PATH,
    contractVersion: OMP_STREAM_COORDINATOR_CONTRACT_VERSION,
    sessionId: "omp-production-enforce",
    verifyRule: ({ resolvedTtsrRules, cwd: hookCwd, now: hookNow }) =>
      verifyHostRule(resolvedTtsrRules, hookCwd, hookNow),
    makeStreamFilter: ({ upstreamFactory, coordinator, snapshot, fallback }) =>
      createOmpStreamFilter({
        createStreamFilter: createPiStreamFilter,
        upstreamFactory,
        coordinator,
        snapshot,
        maxRetries: 1,
        trustedReminder: OMP_TRUSTED_REMINDER_DEFAULT,
        ...(fallback ? { fallback } : {}),
      }),
    cwd,
    env,
    now,
    log,
    logPath,
    gatewayFactory,
    budgetMs,
  });
}

export async function loadOmpStreamHook({
  cwd = process.cwd(),
  agentDir = null,
  env = process.env,
  gatewayFactory = undefined,
} = {}) {
  const hook = createOmpProductionEnforceHook({ cwd, env, gatewayFactory });
  return {
    ...hook,
    meta: {
      ...hook.meta,
      agent_dir_present: typeof agentDir === "string" && agentDir.length > 0,
      agent_dir_controlled: false,
    },
  };
}
