import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MEMORY_QUERY_TIMEOUT_MS,
  MEMORY_RULE_PRIORITY,
  MEMORY_SEARCH_LIMIT,
  buildMemoryContextArgs,
  buildMemorySearchArgs,
  fetchMemoryCatalog,
  memoryRecordToRuleEntry,
  mergeMemoryCatalogIntoRuleCatalog,
  normalizeMemoryProjectPath,
  parseMemoryContextJson,
  parseMemorySearchJson,
  parseMemorySearchText,
  resolveMemoryProject,
} from "../src/magpie-memory.mjs";
import { createMagpieMemoryCatalogProvider } from "../adapters/magpie-memory-catalog.mjs";

const HEADER_1 = "[m_syn1] rule, global, #safety #test, pinned, 2026-12-15T10:00:00Z: 第一行说明";
const HEADER_2 = "[m_syn2] profile, project, 2026-12-15T11:30:00+08:00: 偏好内容 (why: 合成原因)";

function envelope(text) {
  return JSON.stringify({ content: [{ type: "text", text }] });
}

test("buildMemorySearchArgs uses official CLI flags for scopes and kinds", () => {
  assert.deepEqual(buildMemorySearchArgs({ scope: "global" }), [
    "tool", "memory_search", "--json", "--limit", "50", "--scope", "global",
  ]);
  assert.deepEqual(buildMemorySearchArgs({
    scope: "project", project: "dir:D:/work/demo", kind: "rule",
  }), [
    "tool", "memory_search", "--json", "--limit", "50", "--scope", "project",
    "--project", "dir:D:/work/demo", "--kind", "rule",
  ]);
  assert.equal(MEMORY_SEARCH_LIMIT, 50);
  assert.equal(MEMORY_QUERY_TIMEOUT_MS, 3000);
});

test("buildMemoryContextArgs and parseMemoryContextJson verify official project schema", () => {
  assert.deepEqual(buildMemoryContextArgs(), ["tool", "memory_context", "--json"]);
  assert.deepEqual(buildMemoryContextArgs({ project: "dir:E:/Other" }), [
    "tool", "memory_context", "--json", "--project", "dir:E:/Other",
  ]);
  const envelope = {
    structuredContent: {
      project: { key: "dir:D:/Work/Demo", scope: "project:dir:D:/Work/Demo" },
    },
  };
  assert.deepEqual(parseMemoryContextJson(envelope), {
    ok: true,
    project: { key: "dir:D:/Work/Demo", scope: "project:dir:D:/Work/Demo" },
  });
  assert.equal(parseMemoryContextJson(JSON.stringify(envelope)).ok, true);
  const gitKey = {
    structuredContent: {
      project: { key: "git:github.com/org/repo", scope: "project:git:github.com/org/repo" },
    },
  };
  assert.equal(parseMemoryContextJson(gitKey).ok, true);
  assert.deepEqual(parseMemoryContextJson({}), { ok: false, error: "memory_project_unverified" });
  assert.deepEqual(parseMemoryContextJson({
    structuredContent: { project: { key: "dir:X", scope: "project:dir:Y" } },
  }), { ok: false, error: "memory_project_unverified" });
  assert.equal(parseMemoryContextJson("{").error, "memory_context_invalid_json");
  assert.equal(parseMemoryContextJson({ isError: true }).error, "memory_context_error");
});

test("parseMemorySearchText handles multiline bodies, tags, pinned, updated, why and footer", () => {
  const text = [
    HEADER_1,
    "  第二行 with two spaces",
    "    four-space continuation",
    "",
    "  第四行 after blank",
    HEADER_2,
    "(looked in: global, project)",
  ].join("\n");
  const parsed = parseMemorySearchText(text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.looked_in, "global, project");
  assert.equal(parsed.records.length, 2);
  assert.deepEqual(parsed.records[0], {
    id: "m_syn1",
    kind: "rule",
    scope: "global",
    tags: ["safety", "test"],
    pinned: true,
    updated: "2026-12-15T10:00:00Z",
    text: "第一行说明\n第二行 with two spaces\n  four-space continuation\n\n第四行 after blank",
    why: null,
  });
  assert.deepEqual(parsed.records[1], {
    id: "m_syn2",
    kind: "profile",
    scope: "project",
    tags: [],
    pinned: false,
    updated: "2026-12-15T11:30:00+08:00",
    text: "偏好内容",
    why: "合成原因",
  });
});

test("parseMemorySearchText accepts fullwidth why, empty footers and rejects malformed text", () => {
  const fullwidth = parseMemorySearchText(
    "[m_syn3] fact, global, 2026-12-15T12:00:00Z: 事实 (why：全角原因)\n(looked in: global)",
  );
  assert.equal(fullwidth.ok, true);
  assert.equal(fullwidth.records[0].text, "事实");
  assert.equal(fullwidth.records[0].why, "全角原因");

  const empty = parseMemorySearchText("(looked in: global, project)");
  assert.deepEqual(empty, { ok: true, records: [], looked_in: "global, project" });

  assert.deepEqual(parseMemorySearchText(""), { ok: false, error: "memory_parse_error" });
  assert.deepEqual(parseMemorySearchText("garbage without header"), {
    ok: false, error: "memory_parse_error",
  });
  assert.deepEqual(parseMemorySearchText("[m_bad] note, global"), {
    ok: false, error: "memory_parse_error",
  });
  assert.deepEqual(parseMemorySearchText(null), { ok: false, error: "invalid_text" });
});

test("parseMemorySearchJson handles envelopes, error flags and invalid payloads", () => {
  const ok = parseMemorySearchJson({
    content: [{ type: "text", text: `${HEADER_1}\n(looked in: global)` }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.count, 1);
  assert.equal(ok.looked_in, "global");

  const isError = parseMemorySearchJson({
    isError: true,
    content: [{ type: "text", text: "memory backend unavailable" }],
  });
  assert.equal(isError.ok, false);
  assert.equal(isError.error, "memory_cli_error");
  assert.equal(isError.detail, "memory backend unavailable");

  assert.equal(parseMemorySearchJson("{").error, "invalid_json");
  assert.equal(parseMemorySearchJson({ content: [] }).error, "missing_content");
  assert.equal(parseMemorySearchJson({ content: [{ text: "garbage" }] }).error,
    "memory_parse_error");
});

test("resolveMemoryProject normalizes dir keys and records cwd/env source", () => {
  assert.equal(normalizeMemoryProjectPath("dir:D:\\Work\\Demo\\"), "D:/Work/Demo");
  const fromCwd = resolveMemoryProject({
    cwd: "D:\\Work\\Demo", env: {},
  });
  assert.deepEqual(fromCwd, {
    key: "dir:D:/Work/Demo",
    path: "D:/Work/Demo",
    source: "process_cwd",
    verified: false,
  });
  const fromEnv = resolveMemoryProject({
    cwd: "D:\\Work\\Demo",
    env: { SUPERVISOR_MAGPIE_PROJECT: "dir:E:\\Other\\Project" },
  });
  assert.equal(fromEnv.key, "dir:E:/Other/Project");
  assert.equal(fromEnv.source, "env_SUPERVISOR_MAGPIE_PROJECT");
  assert.equal(fromEnv.verified, false);
});

test("memoryRecordToRuleEntry maps rule/procedure as reviewable and others non-reviewable", () => {
  const record = {
    id: "m_syn4",
    kind: "rule",
    scope: "global",
    tags: ["test"],
    pinned: true,
    updated: "2026-12-15T10:00:00Z",
    text: "合成规则正文",
    why: null,
  };
  const ruleEntry = memoryRecordToRuleEntry(record);
  assert.equal(ruleEntry.id, "mem.m_syn4");
  assert.equal(ruleEntry.source, "magpie_memory");
  assert.equal(ruleEntry.title, "rule");
  assert.equal(ruleEntry.text, "合成规则正文");
  assert.deepEqual(ruleEntry.scope, ["request", "context"]);
  assert.equal(ruleEntry.priority, MEMORY_RULE_PRIORITY);
  assert.equal(ruleEntry.kind, "rule");
  assert.equal(ruleEntry.pinned, true);
  assert.deepEqual(ruleEntry.memory_ids, ["m_syn4"]);
  assert.equal(ruleEntry.reviewable, true);
  assert.match(ruleEntry.version, /^sha256:[0-9a-f]{64}$/);

  const procedure = memoryRecordToRuleEntry({ ...record, id: "m_syn5", kind: "procedure" });
  assert.equal(procedure.reviewable, true);
  const profile = memoryRecordToRuleEntry({ ...record, id: "m_syn6", kind: "profile" });
  assert.equal(profile.reviewable, false);
  assert.equal(memoryRecordToRuleEntry(null), null);
  assert.equal(memoryRecordToRuleEntry({ id: "m_x", text: "   " }), null);
});

test("fetchMemoryCatalog merges global+project, dedupes by id and counts lookups", async () => {
  const calls = [];
  const runSearch = async (args) => {
    calls.push(args);
    const scope = args[args.indexOf("--scope") + 1];
    if (scope === "global") {
      return {
        ok: true,
        stdout: envelope([
          "[m_syn1] rule, global, 2026-12-15T10:00:00Z: 全局规则",
          "[m_syn2] profile, global, 2026-12-15T10:00:00Z: 全局偏好",
          "(looked in: global)",
        ].join("\n")),
      };
    }
    return {
      ok: true,
      stdout: envelope([
        "[m_syn2] profile, project, 2026-12-15T10:00:00Z: 重复记录",
        "[m_syn3] rule, project, 2026-12-15T10:00:00Z: 项目规则",
        "(looked in: project)",
      ].join("\n")),
    };
  };
  const result = await fetchMemoryCatalog({
    runSearch,
    projectKey: "dir:D:/Work/Demo",
    limit: 50,
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, "ok");
  assert.equal(result.scope, "global+project");
  assert.deepEqual(result.records.map((record) => record.id), ["m_syn1", "m_syn2", "m_syn3"]);
  assert.deepEqual(result.counts, { global: 2, project: 2, total: 3, deduped: 1 });
  assert.deepEqual(result.kinds, { rule: 2, profile: 1 });
  assert.equal(result.truncated, false);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [
    "tool", "memory_search", "--json", "--limit", "50", "--scope", "global",
  ]);
  assert.deepEqual(calls[1], [
    "tool", "memory_search", "--json", "--limit", "50", "--scope", "project",
    "--project", "dir:D:/Work/Demo",
  ]);
});

test("fetchMemoryCatalog splits saturated scope by kind and marks still-saturated kinds truncated", async () => {
  const calls = [];
  const runSearch = async (args) => {
    calls.push(args);
    const kindIndex = args.indexOf("--kind");
    const kind = kindIndex >= 0 ? args[kindIndex + 1] : null;
    if (!kind) {
      return {
        ok: true,
        stdout: envelope([
          "[m_s1] rule, global, 2026-12-15T10:00:00Z: 初始一",
          "[m_s2] rule, global, 2026-12-15T10:00:00Z: 初始二",
          "(looked in: global)",
        ].join("\n")),
      };
    }
    if (kind === "rule") {
      return {
        ok: true,
        stdout: envelope([
          "[m_s2] rule, global, 2026-12-15T10:00:00Z: 规则二",
          "[m_s3] rule, global, 2026-12-15T10:00:00Z: 规则三",
          "(looked in: global)",
        ].join("\n")),
      };
    }
    if (kind === "profile") {
      return {
        ok: true,
        stdout: envelope(
          "[m_s4] profile, global, 2026-12-15T10:00:00Z: 偏好\n(looked in: global)",
        ),
      };
    }
    return { ok: true, stdout: envelope("(looked in: global)") };
  };
  const result = await fetchMemoryCatalog({ runSearch, projectKey: null, limit: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.status, "ok");
  assert.equal(result.truncated, true);
  assert.deepEqual(result.global.truncated_kinds, ["rule"]);
  assert.equal(result.global.split_by_kind, true);
  assert.equal(result.global.lookups, 8);
  assert.deepEqual(result.truncated_queries, [{ scope: "global", kind: "rule" }]);
  assert.deepEqual(
    result.records.map((record) => record.id).sort(),
    ["m_s2", "m_s3", "m_s4"],
  );
  assert.equal(calls.length, 8);
  assert.deepEqual(calls[1], [
    "tool", "memory_search", "--json", "--limit", "2", "--scope", "global", "--kind", "profile",
  ]);
});

test("fetchMemoryCatalog failure/partial status preserves fallback semantics", async () => {
  const failures = await fetchMemoryCatalog({
    runSearch: async () => ({ ok: false, error: "memory_cli_timeout" }),
    projectKey: "dir:D:/Work/Demo",
  });
  assert.equal(failures.ok, false);
  assert.equal(failures.status, "fallback");
  assert.equal(failures.records.length, 0);
  assert.equal(failures.errors.some((item) => item.error === "memory_cli_timeout"), true);

  const partial = await fetchMemoryCatalog({
    runSearch: async (args) => {
      const scope = args[args.indexOf("--scope") + 1];
      if (scope === "global") return { ok: false, error: "memory_cli_failed" };
      return {
        ok: true,
        stdout: envelope(
          "[m_p1] rule, project, 2026-12-15T10:00:00Z: 项目规则\n(looked in: project)",
        ),
      };
    },
    projectKey: "dir:D:/Work/Demo",
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.status, "partial");
  assert.equal(partial.counts.project, 1);
  assert.equal(partial.records[0].id, "m_p1");
});

test("mergeMemoryCatalogIntoRuleCatalog replaces published blocks only on full success", () => {
  const baseCatalog = {
    entries: [
      {
        id: "mem.pub.old", source: "magpie_memory", title: "profile",
        text: "旧发布块正文", priority: 600, scope: ["request", "context"],
      },
      {
        id: "r-agents", source: "agents_md", title: "agents",
        text: "保留规则", priority: 10, scope: ["context"],
      },
    ],
  };
  const successCatalog = {
    ok: true,
    status: "ok",
    records: [
      { id: "m_1", kind: "rule", text: "新规则正文" },
      { id: "m_2", kind: "profile", text: "新偏好正文" },
    ],
    counts: { global: 1, project: 1, total: 2, deduped: 0 },
    kinds: { rule: 1, profile: 1 },
    truncated: false,
    errors: [],
    scope: "global+project",
    project_source: "process_cwd",
    project_key_verified: true,
  };
  const merged = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, successCatalog);
  assert.deepEqual(merged.entries.map((entry) => entry.id),
    ["r-agents", "mem.m_1", "mem.m_2"]);
  assert.equal(merged.memory_catalog.applied, true);
  assert.equal(merged.memory_catalog.status, "ok");
  assert.equal(merged.memory_catalog.count, 2);
  assert.deepEqual(merged.memory_catalog.kinds, { rule: 1, profile: 1 });
  assert.equal(merged.memory_catalog.truncated, false);
  assert.equal(merged.memory_catalog.scope, "global+project");
  assert.equal(merged.memory_catalog.project_source, "process_cwd");
  assert.equal(merged.memory_catalog.project_key_verified, true);

  const fallback = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, {
    ok: false,
    status: "fallback",
    records: [],
    counts: { total: 0 },
    kinds: {},
    truncated: false,
    errors: [{ error: "memory_cli_timeout" }],
  });
  assert.deepEqual(fallback.entries, baseCatalog.entries);
  assert.equal(fallback.memory_catalog.applied, false);
  assert.equal(fallback.memory_catalog.status, "fallback");
  assert.equal(fallback.memory_catalog.count, 0);
  assert.deepEqual(fallback.memory_catalog.kinds, {});
  assert.equal(fallback.memory_catalog.truncated, false);
  assert.equal(fallback.memory_catalog.error, "memory_cli_timeout");

  const partial = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, {
    ...successCatalog,
    ok: false,
    status: "partial",
  });
  assert.deepEqual(partial.entries, baseCatalog.entries);
  assert.equal(partial.memory_catalog.applied, false);
  assert.equal(partial.memory_catalog.status, "partial");
});

test("mergeMemoryCatalogIntoRuleCatalog rejects truncated, incomplete scopes and unverified keys", () => {
  const baseCatalog = {
    entries: [
      {
        id: "mem.pub.old", source: "magpie_memory", title: "profile",
        text: "旧发布块正文", priority: 600, scope: ["request", "context"],
      },
      {
        id: "r-agents", source: "agents_md", title: "agents",
        text: "保留规则", priority: 10, scope: ["context"],
      },
    ],
  };
  const complete = {
    ok: true,
    status: "ok",
    records: [{ id: "m_new", kind: "rule", text: "新规则正文" }],
    counts: { global: 1, project: 0, total: 1, deduped: 0 },
    kinds: { rule: 1 },
    truncated: false,
    errors: [],
    scope: "global+project",
    project_source: "process_cwd",
    project_key_verified: true,
    global: { ok: true, truncated: false, truncated_kinds: [], errors: [] },
    project: { ok: true, truncated: false, truncated_kinds: [], errors: [] },
  };

  const truncated = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, {
    ...complete,
    truncated: true,
    truncated_queries: [{ scope: "global", kind: "rule" }],
  });
  assert.deepEqual(truncated.entries.map((entry) => entry.id), ["mem.pub.old", "r-agents"]);
  assert.equal(truncated.memory_catalog.applied, false);
  assert.equal(truncated.memory_catalog.status, "incomplete");
  assert.equal(truncated.memory_catalog.reason, "memory_catalog_truncated");
  assert.equal(truncated.memory_catalog.error, "memory_catalog_truncated");
  assert.equal(truncated.memory_catalog.truncated, true);

  const scopeTruncated = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, {
    ...complete,
    global: { ok: true, truncated: true, truncated_kinds: ["rule"], errors: [] },
  });
  assert.deepEqual(scopeTruncated.entries.map((entry) => entry.id), ["mem.pub.old", "r-agents"]);
  assert.equal(scopeTruncated.memory_catalog.applied, false);
  assert.equal(scopeTruncated.memory_catalog.status, "incomplete");
  assert.equal(scopeTruncated.memory_catalog.reason, "global_scope_truncated");

  const partialScope = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, {
    ...complete,
    project: {
      ok: false, truncated: false, truncated_kinds: [],
      errors: [{ scope: "project", error: "memory_cli_timeout" }],
    },
  });
  assert.deepEqual(partialScope.entries.map((entry) => entry.id), ["mem.pub.old", "r-agents"]);
  assert.equal(partialScope.memory_catalog.applied, false);
  assert.equal(partialScope.memory_catalog.status, "incomplete");
  assert.equal(partialScope.memory_catalog.reason, "memory_cli_timeout");

  const unverified = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, {
    ...complete,
    project_key_verified: false,
  });
  assert.deepEqual(unverified.entries.map((entry) => entry.id), ["mem.pub.old", "r-agents"]);
  assert.equal(unverified.memory_catalog.applied, false);
  assert.equal(unverified.memory_catalog.status, "incomplete");
  assert.equal(unverified.memory_catalog.reason, "project_key_unverified");
  assert.equal(unverified.memory_catalog.error, "project_key_unverified");
});

test("fetchMemoryCatalog stops on abort or deadline without continuing CLI queries", async () => {
  let calls = 0;
  const controller = new AbortController();
  const aborted = await fetchMemoryCatalog({
    runSearch: async () => {
      calls += 1;
      controller.abort();
      return { ok: true, stdout: envelope("(looked in: global)") };
    },
    projectKey: "dir:D:/Work/Demo",
    signal: controller.signal,
  });
  assert.equal(calls, 1);
  assert.equal(aborted.ok, false);
  assert.equal(aborted.status, "fallback");
  assert.ok(aborted.errors.some((item) => item.error === "memory_cli_aborted"));

  let expiredCalls = 0;
  const expired = await fetchMemoryCatalog({
    runSearch: async () => {
      expiredCalls += 1;
      return { ok: true, stdout: envelope("(looked in: global)") };
    },
    projectKey: "dir:D:/Work/Demo",
    deadlineAt: Date.now() - 1,
  });
  assert.equal(expiredCalls, 0);
  assert.equal(expired.ok, false);
  assert.ok(expired.errors.some((item) => item.error === "memory_cli_timeout"));
});

function contextEnvelope(project) {
  return JSON.stringify({ structuredContent: { project } });
}

test("provider verifies project via memory_context and queries project from the same cwd", async () => {
  const calls = [];
  const executor = async (args, options) => {
    calls.push({ args, options });
    if (args[1] === "memory_context") {
      return {
        ok: true,
        stdout: contextEnvelope({
          key: "dir:D:/Work/Demo", scope: "project:dir:D:/Work/Demo",
        }),
      };
    }
    const scope = args[args.indexOf("--scope") + 1];
    if (scope === "global") {
      return {
        ok: true,
        stdout: envelope(
          "[m_g1] rule, global, 2026-12-15T10:00:00Z: 全局\n(looked in: global)",
        ),
      };
    }
    return {
      ok: true,
      stdout: envelope(
        "[m_p1] profile, project, 2026-12-15T10:00:00Z: 项目\n(looked in: project)",
      ),
    };
  };
  const provider = createMagpieMemoryCatalogProvider({
    host: "omp",
    cwd: "D:\\Work\\Demo",
    env: {},
    cliExecutor: executor,
    limit: 50,
  });
  const controller = new AbortController();
  const deadlineAt = Date.now() + 5000;
  const result = await provider("omp", { signal: controller.signal, deadlineAt });
  assert.equal(result.ok, true);
  assert.equal(result.status, "ok");
  assert.equal(result.records.length, 2);
  assert.equal(result.project_source, "process_cwd");
  assert.equal(result.project_key_verified, true);
  assert.equal(result.project_key, "dir:D:/Work/Demo");
  assert.equal(result.scope, "global+project");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((call) => call.args), [
    ["tool", "memory_context", "--json"],
    ["tool", "memory_search", "--json", "--limit", "50", "--scope", "global"],
    ["tool", "memory_search", "--json", "--limit", "50", "--scope", "project"],
  ]);
  for (const call of calls) {
    assert.equal(call.options.signal, controller.signal);
    assert.equal(call.options.deadlineAt, deadlineAt);
  }

  const overrideCalls = [];
  const overrideProvider = createMagpieMemoryCatalogProvider({
    host: "omp",
    cwd: "D:\\Work\\Demo",
    env: { SUPERVISOR_MAGPIE_PROJECT: "dir:E:/Other" },
    cliExecutor: async (args, options) => {
      overrideCalls.push({ args, options });
      if (args[1] === "memory_context") {
        return {
          ok: true,
          stdout: contextEnvelope({
            key: "dir:E:/Other", scope: "project:dir:E:/Other",
          }),
        };
      }
      if (args[args.indexOf("--scope") + 1] === "global") {
        return { ok: true, stdout: envelope("(looked in: global)") };
      }
      return {
        ok: true,
        stdout: envelope(
          "[m_o1] rule, project, 2026-12-15T10:00:00Z: 覆盖项目\n(looked in: project)",
        ),
      };
    },
    limit: 50,
  });
  const overrideResult = await overrideProvider();
  assert.equal(overrideResult.ok, true);
  assert.equal(overrideResult.project_source, "env_SUPERVISOR_MAGPIE_PROJECT");
  assert.equal(overrideResult.project_key_verified, true);
  assert.deepEqual(overrideCalls.map((call) => call.args), [
    ["tool", "memory_context", "--json", "--project", "dir:E:/Other"],
    ["tool", "memory_search", "--json", "--limit", "50", "--scope", "global"],
    ["tool", "memory_search", "--json", "--limit", "50", "--scope", "project",
      "--project", "dir:E:/Other"],
  ]);
});

test("provider fails open without search when project key is unverified", async () => {
  const baseCatalog = {
    entries: [
      {
        id: "mem.pub.old", source: "magpie_memory", title: "profile",
        text: "旧发布块正文", priority: 600, scope: ["request", "context"],
      },
      {
        id: "r-agents", source: "agents_md", title: "agents",
        text: "保留规则", priority: 10, scope: ["context"],
      },
    ],
  };
  const invalidContexts = [
    contextEnvelope({}),
    contextEnvelope({ key: "dir:X", scope: "project:dir:Y" }),
    JSON.stringify({ structuredContent: {} }),
  ];
  for (const stdout of invalidContexts) {
    let calls = 0;
    const provider = createMagpieMemoryCatalogProvider({
      host: "omp",
      cwd: "D:\\Work\\Demo",
      env: {},
      cliExecutor: async () => {
        calls += 1;
        return { ok: true, stdout };
      },
    });
    const result = await provider();
    assert.equal(calls, 1);
    assert.equal(result.ok, false);
    assert.equal(result.status, "fallback");
    assert.equal(result.project_key_verified, false);
    assert.ok(result.errors.some((item) => item.error === "memory_project_unverified"));
    const merged = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, result);
    assert.deepEqual(merged.entries, baseCatalog.entries);
    assert.equal(merged.memory_catalog.applied, false);
    assert.equal(merged.memory_catalog.status, "fallback");
    assert.equal(merged.memory_catalog.error, "memory_project_unverified");
  }
});

test("provider supports OMP and Pi, rejects unsupported/mismatched hosts, and respects aborted/expired budget", async () => {
  let calls = 0;
  const provider = createMagpieMemoryCatalogProvider({
    host: "omp",
    cwd: "D:\\Work\\Demo",
    env: {},
    cliExecutor: async () => {
      calls += 1;
      return { ok: true, stdout: envelope("(looked in: global)") };
    },
  });
  const controller = new AbortController();
  controller.abort();
  const aborted = await provider("omp", {
    signal: controller.signal, deadlineAt: Date.now() + 1000,
  });
  assert.equal(calls, 0);
  assert.equal(aborted.ok, false);
  assert.equal(aborted.errors[0].error, "memory_cli_aborted");

  const expired = await provider("omp", { deadlineAt: Date.now() - 1 });
  assert.equal(calls, 0);
  assert.equal(expired.ok, false);
  assert.equal(expired.errors[0].error, "memory_cli_timeout");

  let disabledCalls = 0;
  const disabled = createMagpieMemoryCatalogProvider({
    host: "unknown-host",
    cliExecutor: async () => {
      disabledCalls += 1;
      return { ok: true, stdout: envelope("(looked in: global)") };
    },
  });
  const disabledResult = await disabled();
  assert.equal(disabledResult.ok, false);
  assert.equal(disabledResult.status, "disabled");
  assert.equal(disabledCalls, 0);

  const mismatched = createMagpieMemoryCatalogProvider({
    host: "omp",
    cliExecutor: async () => {
      disabledCalls += 1;
      return { ok: true, stdout: envelope("(looked in: global)") };
    },
  });
  const mismatchResult = await mismatched("pi");
  assert.equal(mismatchResult.ok, false);
  assert.equal(mismatchResult.status, "disabled");
  assert.equal(disabledCalls, 0);

  const throwing = createMagpieMemoryCatalogProvider({
    host: "omp",
    cliExecutor: async () => {
      throw new Error("boom");
    },
  });
  const failed = await throwing();
  assert.equal(failed.ok, false);
  assert.equal(failed.status, "fallback");
  assert.equal(failed.scope, "global+project");
});

test("Pi provider uses official CLI from actual cwd and verifies project key", async () => {
  const calls = [];
  const provider = createMagpieMemoryCatalogProvider({
    host: "pi",
    cwd: "D:\\Work\\PiDemo",
    env: {},
    cliExecutor: async (args, options) => {
      calls.push({ args, options });
      if (args[1] === "memory_context") {
        return {
          ok: true,
          stdout: contextEnvelope({
            key: "git:https://example.invalid/demo.git",
            scope: "project:git:https://example.invalid/demo.git",
          }),
        };
      }
      if (args[args.indexOf("--scope") + 1] === "global") {
        return { ok: true, stdout: envelope("(looked in: global)") };
      }
      return {
        ok: true,
        stdout: envelope(
          "[m_pi1] rule, project, 2026-12-15T10:00:00Z: 项目规则\n(looked in: project)",
        ),
      };
    },
    limit: 50,
  });
  const result = await provider("pi", { cwd: "D:\\Work\\PiDemo\\nested" });
  assert.equal(result.ok, true);
  assert.equal(result.status, "ok");
  assert.equal(result.project_key_verified, true);
  assert.equal(result.project_key, "git:https://example.invalid/demo.git");
  assert.equal(result.scope, "global+project");
  assert.equal(result.project_source, "process_cwd");
  assert.equal(calls.length, 3);
  assert.equal(calls[0].args[1], "memory_context");
  assert.equal(calls[1].args[1], "memory_search");
  assert.equal(calls[2].args[1], "memory_search");
  assert.equal(calls[2].args.includes("--project"), false);
  for (const call of calls) {
    assert.equal(call.options.cwd, "D:\\Work\\PiDemo\\nested");
    assert.equal(call.options.shell, undefined);
  }
});

test("DSH provider loads live records and preserves published memory on fallback", async () => {
  const baseCatalog = {
    entries: [
      {
        id: "mem.pub.old", source: "magpie_memory", title: "profile",
        text: "旧发布块正文", priority: 600, scope: ["request", "context"],
      },
      {
        id: "r-agents", source: "agents_md", title: "agents",
        text: "保留规则", priority: 10, scope: ["context"],
      },
    ],
  };
  const calls = [];
  const provider = createMagpieMemoryCatalogProvider({
    host: "dsh",
    cwd: "D:\\Work\\DshDemo",
    env: {},
    cliExecutor: async (args, options) => {
      calls.push({ args, options });
      if (args[1] === "memory_context") {
        return {
          ok: true,
          stdout: contextEnvelope({
            key: "git:github.com/example/dsh-demo",
            scope: "project:git:github.com/example/dsh-demo",
          }),
        };
      }
      if (args[args.indexOf("--scope") + 1] === "global") {
        return {
          ok: true,
          stdout: envelope(
            "[m_dsh1] rule, global, 2026-12-15T10:00:00Z: 合成全局规则\n(looked in: global)",
          ),
        };
      }
      return { ok: true, stdout: envelope("(looked in: project)") };
    },
    limit: 50,
  });
  const result = await provider("dsh", { cwd: "D:\\Work\\DshDemo\\nested" });
  assert.equal(result.ok, true);
  assert.equal(result.status, "ok");
  assert.equal(result.project_key_verified, true);
  assert.equal(result.project_key, "git:github.com/example/dsh-demo");
  assert.equal(result.scope, "global+project");
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].id, "m_dsh1");
  assert.equal(calls.length, 3);
  assert.equal(calls[0].options.cwd, "D:\\Work\\DshDemo\\nested");
  assert.equal(calls[0].options.shell, undefined);
  const merged = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, result);
  assert.equal(merged.memory_catalog.applied, true);
  assert.equal(merged.memory_catalog.count, 1);
  assert.equal(merged.entries.some((entry) => entry.id === "mem.m_dsh1" &&
    entry.source === "magpie_memory"), true);
  assert.equal(merged.entries.some((entry) => entry.id === "mem.pub.old"), false);
  assert.equal(merged.entries.some((entry) => entry.id === "r-agents"), true);

  const failingProvider = createMagpieMemoryCatalogProvider({
    host: "dsh",
    cwd: "D:\\Work\\DshDemo",
    env: {},
    cliExecutor: async () => ({ ok: false, error: "memory_cli_failed" }),
  });
  const failed = await failingProvider("dsh", { cwd: "D:\\Work\\DshDemo" });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, "fallback");
  const fallbackMerged = mergeMemoryCatalogIntoRuleCatalog(baseCatalog, failed);
  assert.deepEqual(fallbackMerged.entries, baseCatalog.entries);
  assert.equal(fallbackMerged.memory_catalog.applied, false);
  assert.equal(fallbackMerged.memory_catalog.status, "fallback");

  let mismatchCalls = 0;
  const mismatched = createMagpieMemoryCatalogProvider({
    host: "dsh",
    env: {},
    cliExecutor: async () => {
      mismatchCalls += 1;
      return { ok: true, stdout: envelope("(looked in: global)") };
    },
  });
  const mismatch = await mismatched("omp");
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, "disabled");
  assert.equal(mismatch.reason, "host_not_enabled");
  assert.equal(mismatchCalls, 0);
});
