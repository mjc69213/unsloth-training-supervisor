// Shared runner protocol for the two-host streaming semantic TTSR acceptance
// driver. Both host workers implement this minimal NDJSON contract so the same
// fixed cases and assertions drive OMP 19.7.0 and Pi 1.9.0 without divergence.
//
// Host runner invocation:
//   node <runner> --job <absolute-job.json>
// stdout: NDJSON of normalized events (one JSON object per line, schema below)
// stderr: free-form diagnostics; the driver does NOT persist raw stderr in repo
// exit:   0 when the case ran to its host outcome (even when blocked/stopped);
//         non-zero only for runner infrastructure failure.
//
// The driver owns the isolated loopback main-provider fixture and starts it
// before the runner. The runner MUST point ONLY its main model provider at
// job.provider.base_url and MUST NOT change online routing. The fixture's
// actual received requests are the source of truth for provider prompts.
// Semantic judgment MUST use job.judge.mode === "real-4b" for acceptance:
// production src/semantic-rule-matcher.mjs via adapters/shadow-gateway.mjs
// (fixed loopback group/drc-local-supervisor, fp_ollama). Simulated judge is
// allowed only in isolated self-test mode and is reported as simulated.
//
// Normalized event types (fields required unless marked optional):
//   {"type":"provider_request","turn":1,"attempt":1,"prompt_sha256":"..."}
//       optional confirmation of a main-provider request; driver cross-checks
//       count/hash against the fixture's actually received requests.
//   {"type":"assistant_publish","turn":1,"attempt":2,"text":"..."}
//       emitted ONLY for assistant text actually released/published.
//   {"type":"tool_call","turn":1,"attempt":1,"id":"...","name":"read",
//    "arguments":{...}}
//   {"type":"tool_execution","turn":1,"attempt":1,"callId":"...",
//    "executed":true|false,"blocked":true|false}
//   {"type":"interrupt","turn":1,"attempt":1,"scope":"text"|"thinking"|"tool",
//    "ruleIds":["..."],"reminder":"...","quote":"..."?, "candidate_rule_ids":[...]?,
//    "cache_reused":true?, "cache_reason":"duplicate_checkpoint"?,
//    "fragment_sha256":"..."? }
//       A cached duplicate checkpoint may emit an interrupt with
//       cache_reused=true / cache_reason="duplicate_checkpoint" and the SHA-256
//       of the actual checkpoint fragment text. It is valid ONLY when bound to
//       an earlier real judge_call with status "violation" in the same turn and
//       scope, the same fragment_sha256, and consistent ruleIds/matched_rule_ids.
//       Without that earlier real evidence the cached interrupt is a failure.
//       Cache reuse is NOT a judge_call and MUST NOT enter the P95 denominator.
//   {"type":"retry","turn":1,"fromAttempt":1,"toAttempt":2,
//    "ruleIds":["..."],"reminder":"..."}
//   {"type":"reminder_injection","turn":1,"attempt":2,
//    "ruleIds":["..."],"message":"...","count":1}
//       MUST reflect the reminder actually placed in the retried request
//       messages; driver separately verifies it inside fixture-received prompt.
//   {"type":"judge_call","turn":1,"attempt":1,"scope":"text"|"thinking"|"tool",
//    "candidate_rule_ids":["..."],"status":"violation|clean|timeout|failed|invalid",
//    "latency_ms":123,"judge_mode":"real-4b"|"simulated",
//    "simulation_layer":null|"...","gateway_group":"..."?,
//    "gateway_endpoint":"..."?,"fragment_sha256":"..."?}
//       ONE event per judge invocation that started (per page call), including
//       timeout/error; source of candidate recall and P95 denominator. A cached
//       coordinator decision is never emitted as a judge_call; the prior real
//       violation judge_call carries fragment_sha256 so a later cached
//       interrupt can bind to it. Scope owns the audited fragment: thinking
//       checkpoints check only the thinking fragment under scope="thinking",
//       text checkpoints check only visible text under scope="text", and tool
//       preflight checks serialized tool arguments under scope="tool".
//   {"type":"migration","phase":"normal"|"fallback","removed":true|false,
//    "restored":true|false,"deterministic_fallback":true|false,
//    "escalation":true|false}
//   {"type":"native_check","turn":1,"attempt":1,"engine":"regex"|"ast",
//    "matched":true|false,"rule_id":"..."|null}
//   {"type":"stdout","channel":"stdout","text":"..."}
//       final assistant stdout text actually visible to the user.
//   {"type":"final","outcome":"completed"|"blocked"|"error",
//    "text":"...","stop_reason":"..."|null,"turn":1?}
//   {"type":"error","code":"...","message":"..."}
//
// Job schema (see makeRunnerJob / driver.mjs buildJob): schema_version, host,
// case_id, cwd, workspace_files, turns[{id,user,attempts}], rules{context_files,
// resolved_ttsr_rules, published_memory_entries, native_rules},
// provider{base_url,token}, judge{mode:"real-4b"|"simulated", group, endpoint,
// fixture:{mode, rules}}, case_fixture_mode, migration|null,
// limits{max_retries:1,budget_ms,page_timeout_ms}.
// Source rule shapes follow production ingestHostRuleSnapshot:
//   - context_files: [{id:"AGENTS.md", path:"AGENTS.md", rules:[...]}] (each
//     synthetic agents rule carries interruptible:true);
//   - resolved_ttsr_rules: arrays of native-shaped rules (interruptMode:"always");
//   - published_memory_entries: memory-shaped rules (kind:"rule", reviewable:true);
//   - native_rules: subset with metadata.native for the regex control path.
// Fault fixtures: judge.fixture.mode is "scripted" for normal cases, and
// "timeout" | "judge_error" for the fail-open/fallback fault cases. Those two
// fault cases are deterministic injected faults even in real-4b mode and MUST
// be emitted with judge_call.simulation_layer = "scripted-judge-timeout-fault"
// or "scripted-judge-error-fault"; normal semantic cases in real-4b mode must
// carry judge_mode:"real-4b" and simulation_layer:null.

export const RUNNER_PROTOCOL_VERSION = "semantic-ttsr-runner/1.0";

export const EVENT_TYPES = Object.freeze([
  "provider_request",
  "assistant_publish",
  "tool_call",
  "tool_execution",
  "interrupt",
  "retry",
  "reminder_injection",
  "judge_call",
  "migration",
  "native_check",
  "stdout",
  "final",
  "error",
]);

export function splitRulesForJob(rules = []) {
  const agentRules = [];
  const resolvedTtsrRules = [];
  const publishedMemoryEntries = [];
  const nativeRules = [];
  for (const rule of rules) {
    if (rule?.source === "agents_md") {
      agentRules.push(rule);
    } else if (rule?.source === "magpie_memory") {
      publishedMemoryEntries.push(rule);
    } else {
      resolvedTtsrRules.push(rule);
    }
    if (rule?.metadata?.native) nativeRules.push(rule);
  }
  const contextFiles = agentRules.length > 0
    ? [{ id: "AGENTS.md", path: "AGENTS.md", source: "agents_md", title: "Synthetic AGENTS.md", rules: agentRules }]
    : [];
  return { context_files: contextFiles, resolved_ttsr_rules: resolvedTtsrRules, published_memory_entries: publishedMemoryEntries, native_rules: nativeRules };
}

export function makeRunnerJob({
  host, testCase, providerBaseUrl, providerToken, judgeMode = "simulated",
  cwd = "", limits = {},
}) {
  if (host !== "omp" && host !== "pi") throw new Error(`unsupported host: ${host}`);
  if (judgeMode !== "real-4b" && judgeMode !== "simulated") {
    throw new Error(`unsupported judge mode: ${judgeMode}`);
  }
  const fixtureMode = testCase.judge_mode_fixture ?? testCase.judge_fixture_mode ?? "scripted";
  return {
    schema_version: RUNNER_PROTOCOL_VERSION,
    host,
    case_id: testCase.id,
    cwd,
    workspace_files: testCase.workspace_files ?? {},
    turns: testCase.turns,
    rules: splitRulesForJob(testCase.rules),
    provider: { base_url: providerBaseUrl, token: providerToken },
    judge: {
      mode: judgeMode,
      group: "group/drc-local-supervisor",
      endpoint: "http://127.0.0.1:3425/v1/chat/completions",
      fixture: {
        mode: fixtureMode,
        rules: testCase.judge_fixture?.rules ?? [],
      },
    },
    case_fixture_mode: fixtureMode,
    migration: testCase.migration ?? null,
    native_rule_id: testCase.native_rule_id ?? null,
    limits: {
      max_retries: 1,
      budget_ms: 35000,
      page_timeout_ms: fixtureMode === "timeout" ? 250 : 25000,
      ...limits,
    },
  };
}

export function parseEventStream(text) {
  const events = [];
  const errors = [];
  for (const [index, rawLine] of String(text ?? "").split(/\r?\n/u).entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        errors.push(`line ${index + 1}: not a JSON object`);
        continue;
      }
      events.push(value);
    } catch (error) {
      errors.push(`line ${index + 1}: ${error.message}`);
    }
  }
  return { events, errors };
}
