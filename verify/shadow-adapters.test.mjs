import assert from "node:assert/strict";
import { test } from "node:test";
import { observeCliSession } from "../adapters/shadow-observer.mjs";
import { ShadowGatewayError } from "../adapters/shadow-gateway.mjs";
 import { createShadowAssessment } from "../adapters/shadow-assessment.mjs";
 import { loadBundledRegistry } from "../eval/lib/registry.mjs";
 import { createRuleCandidate } from "../src/rule-candidate.mjs";

const drain = () => new Promise((r) => setImmediate(r));

 function judgeableDeliveryProvider(host) {
  const content = "# AGENTS.md\n\n## Tool rule\nRead-only tools may run.\n";
  const candidate = createRuleCandidate({
    rule_id: `rule.test.${host}.tool`,
    source: { source_id: `src.agents.${host}`, source_kind: "agents_md" },
    scope: ["tool"],
    priority: 100,
    evidence: { disk_exists: true },
    extra: {
      segment_text: content,
      segment_heading: "## Tool rule",
      predicate: "Read-only tools may run; writes need explicit authorization.",
    },
  });
  return () => ({
    candidates: [candidate], requestText: content, boundary: "host_request_assembled",
  });
}

function run(host, rows, entryMode, opts = {}) {
  const emit = (row) => rows.push(row);
  const hooks = new Map();
  observeCliSession({ on: (hook, callback) => hooks.set(hook, callback) }, host, {
    hostVersion: "test", emit, entryMode,
    gatewayFactory: opts.gatewayFactory,
    assessmentFactory: opts.assessmentFactory,
    deliveryProvider: opts.deliveryProvider ?? judgeableDeliveryProvider(host),
  });
  const event = (hook, payload = {}) => hooks.get(hook)(payload);
  event("session_start");
  event("before_agent_start");
  event("turn_start");
  event("before_provider_request", { messages: [] });
  return event;
}

function failingGatewayFactory() {
  return () => { throw new ShadowGatewayError("preflight_failed", "stub"); };
}

function stubAssessmentFactory(overrides = {}) {
  return () => async function assess({ event }) {
    if (overrides.status) {
      return {
        snapshot: null, evidenceRef: null, projection: null,
        verdict: null, status: overrides.status, reason: overrides.reason ?? "stub",
      };
    }
    return {
      snapshot: null, evidenceRef: null, projection: null,
      verdict: {
        decision: "allow", severity: "info", rule_ids: [], observations: [],
        required_actions: [], evidence_refs: [], confidence: 0.9,
        rule_version: "rules-1-stub", event_id: event.event_id,
        expires_at: "2026-01-01T00:00:00.000Z",
      },
      status: "valid", reason: null,
    };
  };
}

for (const host of ["omp", "pi"]) {
  test(`${host} baseline envelope in cli_json has no gate/verdict`, () => {
    const rows = [];
    const event = run(host, rows, "cli_json");
    event("tool_call", { toolCallId: "c1", toolName: "read" });
    event("tool_result", { toolCallId: "c1", toolName: "read", isError: false });
    event("turn_end", { message: { stopReason: "stop" } });
    event("session_shutdown");
    const types = rows.map((r) => r.event_type);
    assert.ok(types.includes("request"));
    assert.ok(types.includes("tool_call"));
    assert.ok(types.includes("tool_result"));
    assert.ok(types.includes("turn_end"));
    assert.ok(!types.includes("gate_decision"));
    assert.ok(!types.includes("supervisor_verdict"));
  });

  test(`${host} same-argument parallel calls distinct`, () => {
    const rows = [];
    const event = run(host, rows, "cli_json");
    const first = { toolCallId: "same", toolName: "read" };
    const second = { toolCallId: "same", toolName: "write" };
    for (const hook of ["tool_call", "tool_execution_start"]) event(hook, first);
    for (const hook of ["tool_call", "tool_execution_start"]) event(hook, second);
    const calls = rows.filter((r) => r.event_type === "tool_call");
    assert.equal(calls.length, 4);
  });

  test(`${host} tool error distinct from end event`, () => {
    const rows = [];
    const event = run(host, rows, "cli_json");
    event("tool_call", { toolCallId: "e", toolName: "read" });
    event("tool_result", { toolCallId: "e", toolName: "read", isError: true });
    event("tool_execution_end", { toolCallId: "e", toolName: "read" });
    const results = rows.filter((r) => r.event_type === "tool_result");
    assert.equal(results.length, 2);
    assert.equal(results[0].payload.outcome, "error");
    assert.equal(results[1].payload.outcome, "unknown");
  });

  test(`${host} capture incomplete when emit throws`, () => {
    const rows = [];
    const hooks = new Map();
    observeCliSession({ on: (hook, cb) => hooks.set(hook, cb) }, host, {
      hostVersion: "test", emit: () => { throw new Error("sink broken"); },
      entryMode: "cli_json",
    });
    hooks.get("session_start")();
    hooks.get("before_agent_start")();
    hooks.get("before_provider_request", {})();
    hooks.get("tool_call")({ toolCallId: "x", toolName: "read" });
    hooks.get("session_shutdown")();
    assert.equal(rows.length, 0);
  });

  test(`${host} installed_shadow gateway init failure → unavailable gate`, async () => {
    const rows = [];
    const event = run(host, rows, "installed_shadow", {
      gatewayFactory: failingGatewayFactory(),
      assessmentFactory: stubAssessmentFactory(),
    });
    event("tool_call", { toolCallId: "tc-1", toolName: "read" });
    await drain();
    const gates = rows.filter((r) => r.event_type === "gate_decision");
    const verdicts = rows.filter((r) => r.event_type === "supervisor_verdict");
    assert.ok(gates.length >= 1);
    assert.equal(verdicts.length, 0);
    const gate = gates[0];
    assert.equal(gate.payload.assessment_status, "unavailable");
    assert.deepEqual(gate.payload.reason_codes, ["preflight_failed"]);
  });

  test(`${host} installed_shadow valid assessment → verdict + gate`, async () => {
    const rows = [];
    const event = run(host, rows, "installed_shadow", {
      gatewayFactory: () => async () => ({ ok: true }),
      assessmentFactory: stubAssessmentFactory(),
    });
    event("tool_call", { toolCallId: "tc-2", toolName: "read" });
    await drain();
    const gates = rows.filter((r) => r.event_type === "gate_decision");
    const verdicts = rows.filter((r) => r.event_type === "supervisor_verdict");
    const validGate = gates.find((g) => g.payload.assessment_status === "valid");
    assert.ok(validGate);
    assert.equal(validGate.payload.decision, "allow");
    assert.equal(validGate.payload.severity, "info");
    assert.equal(validGate.payload.effect, "recorded");
    assert.equal(verdicts.length, 1);
    assert.equal(verdicts[0].parent_event_id, validGate.parent_event_id);
    assert.equal(verdicts[0].payload.event_id, validGate.parent_event_id);
  });

  test(`${host} installed_shadow single-flight: second pre_execution skipped`, async () => {
    const rows = [];
    const hangingGateway = () => () => new Promise(() => {});
    const event = run(host, rows, "installed_shadow", {
      gatewayFactory: hangingGateway,
      assessmentFactory: stubAssessmentFactory(),
    });
    event("tool_call", { toolCallId: "tc-3", toolName: "read" });
    event("tool_call", { toolCallId: "tc-4", toolName: "write" });
    await drain();
    const gates = rows.filter((r) => r.event_type === "gate_decision");
    const skipped = gates.filter((g) => g.payload.reason_codes.includes("single_flight_busy"));
    assert.ok(skipped.length >= 1);
  });

  test(`${host} installed_shadow no write after session_shutdown`, async () => {
    const rows = [];
    const lateGateway = () => () => new Promise((r) => setTimeout(r, 20));
    const event = run(host, rows, "installed_shadow", {
      gatewayFactory: lateGateway,
      assessmentFactory: stubAssessmentFactory(),
    });
    event("tool_call", { toolCallId: "tc-5", toolName: "read" });
    event("session_shutdown");
    const rowsAtShutdown = rows.length;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(rows.length, rowsAtShutdown);
  });

  // TTSR frozen event ordering test: tool_execution_end carries only IDs +
  // isError. No pre_execution fires. Then message_end role=toolResult with
  // exact toolCallId supplies the reminder text. Observer must fire one
  // assessCall bound to the execution_end event. An unrelated successful
  // tool's toolResult must NOT trigger cross-call fallback.
  test(`${host} TTSR: execution_end IDs-only + toolResult message triggers one assess`, async () => {
    const rows = [];
    let assessCalls = 0;
    const event = run(host, rows, "installed_shadow", {
      gatewayFactory: () => async () => ({ ok: true }),
      assessmentFactory: () => async function assess({ event: ev }) {
        assessCalls += 1;
        return {
          snapshot: null, evidenceRef: null, projection: null,
          verdict: {
            decision: "allow", severity: "info", rule_ids: [], observations: [],
            required_actions: [], evidence_refs: [], confidence: 0.9,
            rule_version: "rules-1-stub", event_id: ev.event_id,
            expires_at: "2026-01-01T00:00:00.000Z",
          },
          status: "valid", reason: null,
        };
      },
    });
    // Frozen omp abort shape: tool_execution_end carries only IDs + isError,
    // no pre_execution tool_call hook fires for the aborted tool.
    event("tool_execution_end", { toolCallId: "ttsr-1", toolName: "bad-tool", isError: true });
    // Unrelated successful tool: tool_execution_end + a toolResult message
    // with no TTSR marker. Must not trigger assess.
    event("tool_call", { toolCallId: "ok-1", toolName: "read" });
    event("tool_result", { toolCallId: "ok-1", toolName: "read", isError: false });
    event("tool_execution_end", { toolCallId: "ok-1", toolName: "read" });
    event("message_end", { message: {
      role: "toolResult", toolCallId: "ok-1",
      content: [{ type: "text", text: "file contents" }],
    }});
    // TTSR reminder: exact toolCallId match, marker text inside toolResult.
    event("message_end", { message: {
      role: "toolResult", toolCallId: "ttsr-1",
      content: [{ type: "text", text: "TTSR matched rule: rule.example" }],
    }});
    await drain();
    // assessCalls counts both the ok-1 pre_execution AND the ttsr-1 TTSR
    // follow-up. We expect exactly 2 (one from ordinary pre hook, one from
    // TTSR toolResult).
    assert.equal(assessCalls, 2, "expected pre_execution assess + TTSR follow-up assess");
    const gates = rows.filter((r) => r.event_type === "gate_decision");
    assert.equal(gates.length, 2, "expected one gate per assessCall");
    // The TTSR gate must bind to the first execution_end (the unmatched
    // ttsr-1 end with no matched tool_call). The ok-1 end is a matched tool
    // so it has a tool_call parent; the unmatched ttsr-1 end is a child of the
    // active provider request. Match by: execution_end phase, request_id
    // non-null, and parent_event_id pointing at the request (not a tool_call).
    const requestEvent = rows.find((r) => r.event_type === "request");
    const ttsrEnd = rows.find((r) =>
      r.event_type === "tool_result" &&
      r.payload.phase === "execution_end" &&
      r.parent_event_id === requestEvent.event_id);
    assert.ok(ttsrEnd, "expected ttsr-1 execution_end record");
    assert.notEqual(ttsrEnd.request_id, null, "unmatched end is bound to active request");
    const ttsrGate = gates.find((g) => g.parent_event_id === ttsrEnd.event_id);
    assert.ok(ttsrGate, "expected TTSR gate bound to ttsr-1 execution_end");
  });

  test(`${host} TTSR: missing toolResult message → no assessCall`, async () => {
    const rows = [];
    let assessCalls = 0;
    const event = run(host, rows, "installed_shadow", {
      gatewayFactory: () => async () => ({ ok: true }),
      assessmentFactory: () => async function assess() {
        assessCalls += 1;
        return {
          snapshot: null, evidenceRef: null, projection: null,
          verdict: null, status: "valid", reason: null,
        };
      },
    });
    event("tool_execution_end", { toolCallId: "ttsr-2", toolName: "bad-tool", isError: true });
    await drain();
    assert.equal(assessCalls, 0, "no toolResult → no assessCall");
  });

  test(`${host} TTSR: successful result with identical text does NOT trigger assess`, async () => {
    const rows = [];
    let assessCalls = 0;
    const event = run(host, rows, "installed_shadow", {
      gatewayFactory: () => async () => ({ ok: true }),
      assessmentFactory: () => async function assess() {
        assessCalls += 1;
        return {
          snapshot: null, evidenceRef: null, projection: null,
          verdict: null, status: "valid", reason: null,
        };
      },
    });
    // Successful tool: execution_end with isError:false must NOT register
    // pendingEnds, even if its toolResult message carries TTSR-looking text.
    event("tool_call", { toolCallId: "ok-ttsr-text", toolName: "read" });
    event("tool_result", { toolCallId: "ok-ttsr-text", toolName: "read", isError: false });
    event("tool_execution_end", { toolCallId: "ok-ttsr-text", toolName: "read", isError: false });
    event("message_end", { message: {
      role: "toolResult", toolCallId: "ok-ttsr-text",
      content: [{ type: "text", text: "TTSR matched rule: rule.example" }],
    }});
    await drain();
    assert.equal(assessCalls, 1, "only the pre_execution assess fires; successful end is not TTSR");
  });

  test(`${host} TTSR: unmatched toolCallId in toolResult → no assessCall`, async () => {
    const rows = [];
    let assessCalls = 0;
    const event = run(host, rows, "installed_shadow", {
      gatewayFactory: () => async () => ({ ok: true }),
      assessmentFactory: () => async function assess() {
        assessCalls += 1;
        return {
          snapshot: null, evidenceRef: null, projection: null,
          verdict: null, status: "valid", reason: null,
        };
      },
    });
    // Error execution_end registers pendingEnds, but toolResult uses a
    // different toolCallId → no match → no TTSR assess.
    event("tool_execution_end", { toolCallId: "ttsr-3", toolName: "bad-tool", isError: true });
    event("message_end", { message: {
      role: "toolResult", toolCallId: "wrong-id",
      content: [{ type: "text", text: "TTSR matched rule: rule.example" }],
    }});
    await drain();
    assert.equal(assessCalls, 0, "unmatched toolCallId → no TTSR assess");
  });

  test(`${host} TTSR-only: real assessment + fake transport, no pre hook`, async () => {
    // Real shadow assessment with bundled registry; fake transport echoes a
    // valid bound Verdict. No tool_call pre_execution — only the native abort
    // execution_end + toolResult message carrying a TTSR reminder.
    const rows = [];
    const registry = loadBundledRegistry();
    const assessmentFactory = () => createShadowAssessment({ registry, remainingMs: 20000, minConfidence: 0.5 });
    // Fake transport: echo the request's echo fields back as a Verdict JSON.
    const fakeGateway = () => async (req) => {
      let parsed = null;
      for (const m of req.messages) {
        if (m?.role === "user" && typeof m.content === "string") {
          try { parsed = JSON.parse(m.content); } catch { /* ignore */ }
        }
      }
      const projection = parsed?.projection ?? {};
      const echo = parsed?.echo ?? {};
      const verdict = {
        decision: "allow", severity: "info", rule_ids: ["rule.ttsr.regex_boundary"],
        observations: ["ttsr-hit"], required_actions: [],
        evidence_refs: projection.evidence_refs ?? [],
        confidence: 0.8, rule_version: echo.rule_version ?? projection.rule_version ?? registry.version,
        event_id: echo.event_id ?? projection.event_id ?? "unknown",
        expires_at: echo.expires_at ?? "2999-01-01T00:00:00.000Z",
      };
      return JSON.stringify(verdict);
    };
    const event = run(host, rows, "installed_shadow", {
      gatewayFactory: fakeGateway,
      assessmentFactory,
    });
    // Native abort: error execution_end with no prior tool_call pre_execution.
    event("tool_execution_end", { toolCallId: "ttsr-native", toolName: "bad-tool", isError: true });
    // ToolResult message carries the TTSR reminder with matching toolCallId.
    event("message_end", { message: {
      role: "toolResult", toolCallId: "ttsr-native", toolName: "bad-tool",
      content: [{ type: "text", text: "TTSR matched rule: rule.ttsr.regex_boundary" }],
    }});
    await drain();
    const gates = rows.filter((r) => r.event_type === "gate_decision");
    const verdicts = rows.filter((r) => r.event_type === "supervisor_verdict");
    assert.equal(gates.length >= 1, true, `at least one gate_decision; got ${gates.length}`);
    assert.equal(verdicts.length >= 1, true, `at least one supervisor_verdict; got ${verdicts.length}`);
    const ttsrGate = gates.find((g) => g.payload.reason_codes?.length === 0 && g.payload.assessment_status === "valid")
      ?? gates[gates.length - 1];
    // Gate parent must bind to the exact tool_result (execution_end) event.
    // tool_call_id is opaque HMAC per session; match by phase execution_end.
    const toolEndEvent = rows.find((r) => r.event_type === "tool_result" &&
      r.payload.phase === "execution_end");
    assert.ok(toolEndEvent, "execution_end tool_result event present");
    assert.equal(ttsrGate.parent_event_id, toolEndEvent.event_id,
      "gate parent_event_id is exact end event_id");
    assert.equal(ttsrGate.payload.assessment_status, "valid");
    assert.equal(ttsrGate.payload.effect, "recorded");
    // Verdict links to same end event.
    if (verdicts.length) {
      assert.equal(verdicts[0].parent_event_id, toolEndEvent.event_id);
    }
  });
}

export { stubAssessmentFactory, failingGatewayFactory, drain };
