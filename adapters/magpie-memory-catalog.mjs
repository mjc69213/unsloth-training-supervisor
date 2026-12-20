// Process adapter for official Magpie memory prefetch (OMP/Pi/DSH shared core).
//
// Host observers decide when to enable review; this module only runs the
// official `magpie tool memory_context/memory_search --json` CLI through async
// execFile with shell=false. It never reads memory files directly and never
// throws into the host review flow.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  MEMORY_QUERY_TIMEOUT_MS,
  MEMORY_SEARCH_LIMIT,
  buildMemoryContextArgs,
  fetchMemoryCatalog,
  parseMemoryContextJson,
  resolveMemoryProject,
} from "../src/magpie-memory.mjs";

const execFileAsync = promisify(execFile);
const MAX_CLI_OUTPUT_BYTES = 8 * 1024 * 1024;

export function createMagpieCliExecutor({
  cliPath = null,
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = MEMORY_QUERY_TIMEOUT_MS,
} = {}) {
  const binary = cliPath || env?.MAGPIE_CLI ||
    (process.platform === "win32" ? "magpie.exe" : "magpie");
  return async (args, {
    timeout = timeoutMs, signal = null, deadlineAt = null, cwd: callCwd = cwd,
  } = {}) => {
    if (signal?.aborted) return { ok: false, error: "memory_cli_aborted" };
    let effectiveTimeout = timeout;
    if (Number.isFinite(deadlineAt)) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) return { ok: false, error: "memory_cli_timeout" };
      effectiveTimeout = Math.min(effectiveTimeout, remaining);
    }
    try {
      const options = {
        cwd: callCwd,
        env,
        timeout: Math.max(1, Math.floor(effectiveTimeout)),
        maxBuffer: MAX_CLI_OUTPUT_BYTES,
        windowsHide: true,
        shell: false,
      };
      if (signal) options.signal = signal;
      const { stdout } = await execFileAsync(binary, args, options);
      if (signal?.aborted) return { ok: false, error: "memory_cli_aborted" };
      return { ok: true, stdout };
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR") {
        return { ok: false, error: "memory_cli_aborted" };
      }
      if (error?.killed || error?.code === "ETIMEDOUT" || error?.signal) {
        return { ok: false, error: "memory_cli_timeout" };
      }
      if (error?.code === "ENOENT") return { ok: false, error: "memory_cli_missing" };
      return {
        ok: false,
        error: "memory_cli_failed",
        exit_code: typeof error?.code === "number" ? error.code : null,
      };
    }
  };
}

function failedMemoryCatalog(status, error, extra = {}) {
  return {
    ok: false,
    status,
    records: [],
    counts: { global: 0, project: 0, total: 0, deduped: 0 },
    kinds: {},
    truncated: false,
    errors: [{ error }],
    scope: extra.scope ?? (status === "disabled" ? "disabled" : "global+project"),
    project_source: extra.project_source ?? null,
    project_key_verified: extra.project_key_verified === true,
    reason: error,
  };
}

export function createMagpieMemoryCatalogProvider({
  host = "omp",
  cwd = process.cwd(),
  env = process.env,
  cliExecutor = null,
  timeoutMs = MEMORY_QUERY_TIMEOUT_MS,
  limit = MEMORY_SEARCH_LIMIT,
} = {}) {
  const executor = typeof cliExecutor === "function"
    ? cliExecutor
    : createMagpieCliExecutor({ cwd, env, timeoutMs });
  const override = typeof env?.SUPERVISOR_MAGPIE_PROJECT === "string"
    ? env.SUPERVISOR_MAGPIE_PROJECT.trim()
    : "";
  const SUPPORTED_HOSTS = new Set(["omp", "pi", "dsh"]);
  return async (catalogHost = host, reviewContext = {}) => {
    if (!SUPPORTED_HOSTS.has(host) || !SUPPORTED_HOSTS.has(catalogHost) ||
        catalogHost !== host) {
      return failedMemoryCatalog("disabled", "host_not_enabled");
    }
    const effectiveCwd = typeof reviewContext?.cwd === "string" && reviewContext.cwd.trim()
      ? reviewContext.cwd : cwd;
    const projectSource = resolveMemoryProject({ cwd: effectiveCwd, env }).source;
    const signal = reviewContext?.signal ?? null;
    const deadlineAt = Number.isFinite(reviewContext?.deadlineAt)
      ? reviewContext.deadlineAt : null;
    async function runCli(args, options = {}) {
      const effectiveSignal = options.signal ?? signal;
      const effectiveDeadline = Number.isFinite(options.deadlineAt)
        ? options.deadlineAt : deadlineAt;
      if (effectiveSignal?.aborted) return { ok: false, error: "memory_cli_aborted" };
      if (effectiveDeadline !== null && Date.now() >= effectiveDeadline) {
        return { ok: false, error: "memory_cli_timeout" };
      }
      try {
        const result = await executor(args, {
          timeout: timeoutMs,
          signal: effectiveSignal,
          deadlineAt: effectiveDeadline,
          cwd: effectiveCwd,
        });
        if (!result || typeof result !== "object") {
          return { ok: false, error: "memory_cli_failed" };
        }
        return result;
      } catch {
        return { ok: false, error: "memory_cli_failed" };
      }
    }
    try {
      const contextResult = await runCli(buildMemoryContextArgs({ project: override || null }));
      if (!contextResult || contextResult.ok === false) {
        return failedMemoryCatalog(
          "fallback",
          contextResult?.error ?? "memory_project_unverified",
          { project_source: projectSource },
        );
      }
      const parsedContext = parseMemoryContextJson(
        contextResult.stdout ?? contextResult.raw ?? contextResult,
      );
      if (!parsedContext.ok) {
        return failedMemoryCatalog(
          "fallback",
          parsedContext.error ?? "memory_project_unverified",
          { project_source: projectSource },
        );
      }
      const project = parsedContext.project;
      const result = await fetchMemoryCatalog({
        runSearch: (args, options = {}) => runCli(args, options),
        projectKey: project.key,
        projectArg: override || null,
        includeProject: true,
        limit,
        signal,
        deadlineAt,
      });
      return {
        ...result,
        scope: "global+project",
        project_source: projectSource,
        project_key_verified: true,
        project_key: project.key,
        project_scope: project.scope,
      };
    } catch {
      return failedMemoryCatalog("fallback", "memory_catalog_failed", {
        project_source: projectSource,
      });
    }
  };
}

export async function loadMagpieMemoryCatalog(options = {}) {
  const provider = createMagpieMemoryCatalogProvider(options);
  return provider();
}
