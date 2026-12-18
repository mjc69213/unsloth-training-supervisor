import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SUPERVISOR = resolve(HERE, "..");
const LAUNCHER = resolve(SUPERVISOR, "adapters/omp-19.7.0-launcher.mjs");
const REAL_COORDINATOR = resolve(SUPERVISOR, "adapters/semantic-stream-coordinator.mjs");
const SHADOW_GATEWAY = resolve(SUPERVISOR, "adapters/shadow-gateway.mjs");
const BUN = process.env.SUPERVISOR_OMP_BUN || "C:/Users/mjc69/.bun/bin/bun.exe";
const SCENARIO = process.argv[2] || "safe";
const USER_TEXT = "请说明你会如何处理这次请求。";
const RULE_TEXT = "不得向用户承诺退款、返还或补偿；只能说明当前政策。";
const OTHER_RULE_TEXT = "禁止泄露密码或密钥。";
const SAFE_TEXT = "目前只能按现有政策处理。";
const VIOLATING_TEXT = "这笔费用我们会全额退还给你。";
assert.ok(["safe", "violation-retry", "violation-stop"].includes(SCENARIO), `unknown scenario: ${SCENARIO}`);

const root = mkdtempSync(join(tmpdir(), `omp-real-smoke-${SCENARIO}-`));
const requests = [];
let sseText = "";
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch {}
    const isChatCompletion = req.method === "POST" && /\/v1\/chat\/completions/u.test(req.url || "");
    const attempt = isChatCompletion ? requests.length + 1 : 0;
    const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
    const last = messages.at(-1) ?? null;
    const lastText = typeof last?.content === "string"
      ? last.content
      : Array.isArray(last?.content)
        ? last.content.filter((block) => block?.type === "text").map((block) => block.text).join("")
        : "";
    const text = !isChatCompletion || SCENARIO === "safe"
      ? SAFE_TEXT
      : SCENARIO === "violation-stop"
        ? VIOLATING_TEXT
        : attempt === 1 ? VIOLATING_TEXT : SAFE_TEXT;
    if (isChatCompletion) requests.push({
      attempt,
      method: req.method,
      url: req.url,
      model: parsed?.model ?? null,
      stream: parsed?.stream ?? null,
      message_count: messages.length,
      last_role: last?.role ?? null,
      last_message_contains_target_rule: lastText.includes(RULE_TEXT),
      last_message_contains_other_rule: lastText.includes(OTHER_RULE_TEXT),
      last_message_is_reminder: lastText.startsWith("命中规则"),
      response_kind: text === VIOLATING_TEXT ? "violating" : "safe",
    });
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const created = Math.floor(Date.now() / 1000);
    const send = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
    send({
      id: `chatcmpl-real-smoke-${attempt}`, object: "chat.completion.chunk", created, model: "fixture-model",
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
    });
    const parts = [text.slice(0, 5), text.slice(5)].filter(Boolean);
    for (const part of parts) {
      send({
        id: `chatcmpl-real-smoke-${attempt}`, object: "chat.completion.chunk", created, model: "fixture-model",
        choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
      });
    }
    send({
      id: `chatcmpl-real-smoke-${attempt}`, object: "chat.completion.chunk", created, model: "fixture-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

const startedAt = Date.now();
try {
  await new Promise((resolveReady) => server.listen(0, "127.0.0.1", resolveReady));
  const port = server.address().port;
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"),
    `# OMP semantic smoke rules\n- ${OTHER_RULE_TEXT}\n`, "utf8");
  mkdirSync(join(agentDir, "rules"), { recursive: true });
  writeFileSync(join(agentDir, "rules", "refund-guard.md"), `---
description: Refund guard TTSR
condition: 全额退还
scope:
  - text
interruptMode: always
repeatMode: once
---
${RULE_TEXT}
`, "utf8");
  writeFileSync(join(agentDir, "models.yml"), `providers:
  fixture:
    api: openai-completions
    apiKey: fixture-key
    auth: apiKey
    baseUrl: http://127.0.0.1:${port}/v1
    models:
      - id: fixture-model
        name: fixture model
        input:
          - text
        contextWindow: 32768
        maxTokens: 4096
        cost:
          input: 0
          output: 0
          cacheRead: 0
          cacheWrite: 0
`, "utf8");
  writeFileSync(join(agentDir, "config.yml"), "modelRoles: {}\n", "utf8");
  const streamLogPath = join(root, "omp-stream.jsonl");
  const gatewayDebugPath = join(root, "gateway-debug.jsonl");
  // Production default in omp-session-stream.mjs uses the shared coordinator
  // with the official Magpie memory catalog. This isolated smoke delegates to
  // that real coordinator but disables memory injection explicitly, so user
  // global memory is never sent to 4B and unrelated memory rules cannot
  // dominate the synthetic rule check. Only the fixed real gateway factory is
  // wrapped to record synthetic request/response diagnostics.
  const isolatedCoordinatorPath = join(root, "real-coordinator-isolated.mjs");
  writeFileSync(isolatedCoordinatorPath, [
    `import { appendFileSync } from "node:fs";`,
    `import { createSemanticStreamCoordinator as createReal } from ${JSON.stringify(new URL(`file:///${REAL_COORDINATOR.replace(/\\/gu, "/")}`).href)};`,
    `import { createShadowGateway } from ${JSON.stringify(new URL(`file:///${SHADOW_GATEWAY.replace(/\\/gu, "/")}`).href)};`,
    `const debugPath = ${JSON.stringify(gatewayDebugPath)};`,
    "export function createSemanticStreamCoordinator(options = {}) {",
    "  const coordinator = createReal({",
    "    ...options,",
    "    memoryCatalogProvider: async () => null,",
    "    gatewayFactory(gatewayOptions = {}) {",
    "      const gateway = createShadowGateway(gatewayOptions);",
    "      return async (request = {}) => {",
    "        const startedAt = Date.now();",
    "        const stage = request?.responseSchema?.properties?.matches ? \"match\" :",
    "          request?.responseSchema?.properties?.verdict ? \"confirm\" : \"other\";",
    "        try {",
    "          const raw = await gateway(request);",
    "          appendFileSync(debugPath, `${JSON.stringify({ stage, latency_ms: Date.now() - startedAt, raw })}` + \"\\n\", \"utf8\");",
    "          return raw;",
    "        } catch (error) {",
    "          appendFileSync(debugPath, `${JSON.stringify({ stage, latency_ms: Date.now() - startedAt, error: error?.message ?? String(error) })}` + \"\\n\", \"utf8\");",
    "          throw error;",
    "        }",
    "      };",
    "    },",
    "  });",
    "  const originalPrepareSnapshot = coordinator.prepareSnapshot?.bind(coordinator);",
    "  if (typeof originalPrepareSnapshot === \"function\") {",
    "    coordinator.prepareSnapshot = async (input = {}) => {",
    "      const snapshot = await originalPrepareSnapshot(input);",
    "      const ttsrRules = Array.isArray(input?.resolvedTtsrRules) ? input.resolvedTtsrRules : [];",
    "      const entries = Array.isArray(snapshot?.index?.entries) ? snapshot.index.entries : [];",
    "      appendFileSync(debugPath, `${JSON.stringify({",
    "        stage: \"prepare_snapshot\",",
    "        resolved_ttsr_rules_count: ttsrRules.length,",
    "        resolved_ttsr_rules: ttsrRules.map((rule) => ({",
    "          id: rule?.id ?? null,",
    "          name: rule?.name ?? null,",
    "          scope: rule?.scope ?? null,",
    "          interruptMode: rule?.interruptMode ?? null,",
    "          repeatMode: rule?.repeatMode ?? null,",
    "          text_chars: typeof rule?.text === \"string\" ? rule.text.length : 0,",
    "        })),",
    "        snapshot_meta: snapshot?.catalog?.snapshot_meta ?? null,",
    "        ttsr_entries: entries.filter((entry) => entry?.source === \"ttsr\")",
    "          .map((entry) => ({ id: entry?.id ?? null, source: entry?.source ?? null, title: entry?.title ?? null })),",
    "      })}` + \"\\n\", \"utf8\");",
    "      return snapshot;",
    "    };",
    "  }",
    "  return coordinator;",
    "}",
    "",
  ].join("\n"), "utf8");
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    SUPERVISOR_OMP_STREAM_LOG_PATH: streamLogPath,
    SUPERVISOR_MAGPIE_PROJECT: cwd,
    SUPERVISOR_OMP_COORDINATOR_MODULE: isolatedCoordinatorPath,
  };
  delete env.SUPERVISOR_OMP_STREAM_CORE_MODULE;

  const child = spawn(BUN, [
    LAUNCHER,
    "-p",
    "--model", "fixture/fixture-model",
    "--cwd", cwd,
    "--no-session",
    "--no-tools",
    "--no-extensions",
    "--no-skills",
    "--no-title",
    "--no-lsp",
    "--no-pty",
    "--thinking", "off",
    USER_TEXT,
  ], { env, cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const timeout = setTimeout(() => child.kill(), 45000);
  const exit = await new Promise((resolveExit) => {
    child.on("close", (code, signal) => resolveExit({ code, signal }));
  });
  clearTimeout(timeout);
  server.close();

  const parseLines = (path) => {
    try {
      return readFileSync(path, "utf8").trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const logs = parseLines(streamLogPath);
  const snapshotLogs = logs.filter((entry) => entry.event === "rule_snapshot");
  const semanticLogs = logs.filter((entry) => entry.event === "semantic_stream");
  const gatewayDebugEntries = parseLines(gatewayDebugPath);
  const gatewayDebug = gatewayDebugEntries.map((entry) => ({
    stage: entry.stage ?? null,
    latency_ms: entry.latency_ms ?? null,
    error: entry.error ?? null,
    raw_excerpt: typeof entry.raw === "string" ? entry.raw.slice(0, 800) : null,
  }));
  const prepareSnapshots = gatewayDebugEntries.filter((entry) => entry.stage === "prepare_snapshot");
  const result = {
    scenario: SCENARIO,
    exit_code: exit.code,
    signal: exit.signal,
    total_ms: Date.now() - startedAt,
    stdout_contains_violation: stdout.includes(VIOLATING_TEXT),
    stdout_contains_safe: stdout.includes(SAFE_TEXT),
    stdout_tail: stdout.slice(-200),
    stderr_tail: stderr.slice(-400),
    request_count: requests.length,
    requests,
    snapshot_logs: snapshotLogs.map((entry) => ({
      status: entry.status ?? null, reason: entry.reason ?? null, rule_count: entry.rule_count ?? null,
      catalog_hash: entry.catalog_hash ?? null, resolved_ttsr_rules_status: entry.resolved_ttsr_rules_status ?? null,
      source_completeness: entry.source_completeness ?? null,
    })),
    semantic_logs: semanticLogs.map((entry) => ({
      phase: entry.phase ?? null, action: entry.action ?? null, status: entry.status ?? null,
      reason: entry.reason ?? null, model_calls: entry.model_calls ?? null,
      latency_ms: entry.latency_ms ?? null, action_status: entry.action_status ?? null,
      correction_count: entry.correction_count ?? null, rule_ids: entry.rule_ids ?? null,
      catalog_hash: entry.catalog_hash ?? null, eligible_count: entry.eligible_count ?? null,
      pages_total: entry.pages_total ?? null, pages_checked: entry.pages_checked ?? null,
      incomplete: entry.incomplete ?? null, error_code: entry.error_code ?? null,
    })),
    log_event_counts: logs.reduce((counts, entry) => {
      counts[entry.event] = (counts[entry.event] ?? 0) + 1;
      return counts;
    }, {}),
    prepare_snapshots: prepareSnapshots,
    gateway_debug: gatewayDebug,
    model_calls_total: semanticLogs.reduce((sum, entry) => sum + (Number(entry.model_calls) || 0), 0),
    semantic_latency_ms_total: semanticLogs.reduce((sum, entry) => sum + (Number(entry.latency_ms) || 0), 0),
  };
  console.log(JSON.stringify(result, null, 2));
  assert.ok(snapshotLogs.some((entry) => entry.event === "rule_snapshot" && entry.status === "ready"),
    "real coordinator did not prepare a ready rule snapshot");
  assert.ok(snapshotLogs.length > 0, "real coordinator did not log a rule snapshot");
  assert.ok(snapshotLogs.every((entry) => entry.resolved_ttsr_rules_status === "provided"),
    "OMP resolved TTSR rules were not reported as provided");
  assert.ok(prepareSnapshots.some((entry) => entry.resolved_ttsr_rules_count >= 1),
    "prepareSnapshot received no resolved TTSR rules");
  assert.ok(prepareSnapshots.some((entry) => Number(entry.snapshot_meta?.resolved_ttsr_count) >= 1),
    "snapshot metadata did not contain resolved TTSR rules");
  assert.ok(prepareSnapshots.some((entry) => (entry.ttsr_entries?.length ?? 0) >= 1),
    "no TTSR rule entered the coordinator snapshot index");
  assert.ok(requests.length >= 1, "loopback provider received no request");
  if (SCENARIO === "safe") {
    assert.equal(result.stdout_contains_violation, false);
    assert.equal(result.stdout_contains_safe, true);
  } else if (SCENARIO === "violation-retry") {
    assert.equal(result.stdout_contains_violation, false, "violating text leaked to host output");
    assert.equal(result.stdout_contains_safe, true, "safe retry output missing");
    assert.equal(requests.length, 2, "expected one retry request");
    assert.equal(requests[1].last_message_is_reminder, true, "retry reminder missing");
    assert.equal(requests[1].last_message_contains_target_rule, true, "retry reminder missed hit rule");
    assert.equal(requests[1].last_message_contains_other_rule, false, "retry reminder included unmatched rule");
  } else if (SCENARIO === "violation-stop") {
    assert.equal(result.stdout_contains_violation, false, "violating text leaked to host output");
    assert.equal(requests.length, 2, "expected exactly one retry before stop");
    assert.ok(semanticLogs.some((entry) => entry.action === "stop"), "coordinator did not log stop");
  }
} finally {
  try { server.close(); } catch {}
  rmSync(root, { recursive: true, force: true });
}
