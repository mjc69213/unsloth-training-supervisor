import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  createPiStreamFilter,
  extractCurrentUserRequest,
  PI_STREAM_COORDINATOR_CONTRACT_VERSION,
  PI_TRUSTED_REMINDER_DEFAULT,
  PI_USER_REQUEST_MAX_CHARS,
} from "../adapters/pi-stream-filter.mjs";
import { createSemanticStreamCoordinator } from "../adapters/semantic-stream-coordinator.mjs";

const MODEL = Object.freeze({ id: "fixture-model", provider: "fixture", api: "fixture-api" });

function baseMessage(content = [], stopReason = "stop") {
  return {
    role: "assistant",
    content,
    api: "fixture-api",
    provider: "fixture",
    model: "fixture-model",
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 1,
  };
}

function contextWithUser(text = "request") {
  return { messages: [{ role: "user", content: text, timestamp: 1 }] };
}

function textAttempt(chunks, { stopReason = "stop", onPartial = null } = {}) {
  const finalText = chunks.join("");
  const partial = baseMessage([]);
  if (onPartial) onPartial(partial);
  return (async function* textAttemptGenerator() {
    partial.content = [];
    yield { type: "start", partial };
    partial.content = [{ type: "text", text: "" }];
    yield { type: "text_start", contentIndex: 0, partial };
    let acc = "";
    for (const chunk of chunks) {
      acc += chunk;
      partial.content[0].text = acc;
      yield { type: "text_delta", contentIndex: 0, delta: chunk, partial };
    }
    partial.content[0].text = finalText;
    yield { type: "text_end", contentIndex: 0, content: finalText, partial };
    const message = baseMessage([{ type: "text", text: finalText }], stopReason);
    yield { type: "done", reason: stopReason === "stop" ? "stop" : stopReason, message };
  })();
}

function toolAttempt(toolCall, stopReason = "toolUse") {
  const partial = baseMessage([]);
  return (async function* toolAttemptGenerator() {
    partial.content = [];
    yield { type: "start", partial };
    partial.content = [{ type: "toolCall", id: toolCall.id, name: toolCall.name, arguments: {} }];
    yield { type: "toolcall_start", contentIndex: 0, partial };
    partial.content[0].arguments = structuredClone(toolCall.arguments);
    yield {
      type: "toolcall_delta",
      contentIndex: 0,
      delta: JSON.stringify(toolCall.arguments),
      partial,
    };
    const finalToolCall = { type: "toolCall", ...structuredClone(toolCall) };
    partial.content[0] = structuredClone(finalToolCall);
    yield { type: "toolcall_end", contentIndex: 0, toolCall: finalToolCall, partial };
    const message = baseMessage([structuredClone(finalToolCall)], stopReason);
    yield { type: "done", reason: stopReason, message };
  })();
}

function finalOnlyAttempt(text) {
  const partial = baseMessage([]);
  return (async function* finalOnlyGenerator() {
    yield { type: "start", partial };
    const message = baseMessage([{ type: "text", text }], "stop");
    yield { type: "done", reason: "stop", message };
  })();
}

async function collect(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  const result = await stream.result();
  return { events, result };
}

function assertSingleStartProtocol(events) {
  assert.equal(events.length > 0, true);
  assert.equal(events[0].type, "start");
  assert.equal(events.filter((event) => event.type === "start").length, 1);
  assert.equal(events[events.length - 1].type, "done");
  for (const event of events) {
    if (event.partial) {
      assert.equal(event.partial.role, "assistant");
      assert.equal(Array.isArray(event.partial.content), true);
    }
    if (Number.isInteger(event.contentIndex)) {
      assert.equal(Number.isInteger(event.contentIndex), true);
      assert.equal(event.contentIndex >= 0, true);
    }
  }
}

test("cross-fragment violation retries once with request-local reminder and snapshot protocol", async () => {
  const calls = [];
  let firstPartial = null;
  const attempts = [
    () => textAttempt(["blue", " banana"], { onPartial: (partial) => { firstPartial = partial; } }),
    () => textAttempt(["safe", " reply"]),
  ];
  const checkpoints = [];
  const upstreamFactory = (model, context, options) => {
    calls.push({
      context,
      messagesCount: context.messages.length,
      lastMessage: context.messages[context.messages.length - 1],
      hasSignal: Boolean(options?.signal),
    });
    return attempts[calls.length - 1]();
  };
  const coordinator = {
    checkCheckpoint(input) {
      assert.equal(input.host, "pi");
      assert.equal(input.contract_version, PI_STREAM_COORDINATOR_CONTRACT_VERSION);
      checkpoints.push({ attempt: input.attempt, phase: input.phase, isFinal: input.isFinal, text: input.text });
      if (input.attempt === 1 && input.text.includes("blue banana")) {
        return { action: "retry", reminder: "TRUSTED_REMINDER" };
      }
      return { action: "allow" };
    },
  };
  const originalContext = contextWithUser();
  const streamSimple = createPiStreamFilter({ upstreamFactory, coordinator });
  const stream = streamSimple(MODEL, originalContext, { signal: new AbortController().signal });
  const { events, result } = await collect(stream);

  assert.equal(calls.length, 2);
  assert.equal(originalContext.messages.length, 1);
  assert.equal(calls[0].messagesCount, 1);
  assert.equal(calls[1].messagesCount, 2);
  assert.deepEqual(calls[1].lastMessage, {
    role: "user",
    content: "TRUSTED_REMINDER",
    timestamp: calls[1].lastMessage.timestamp,
  });
  assert.equal(calls[1].context.messages[0].content, "request");

  // A provider that reuses/mutates the same partial must not poison released snapshots.
  firstPartial.content[0].text = "POISONED AFTER RELEASE";
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes("blue banana"), false);
  assert.equal(serialized.includes("POISONED"), false);
  assert.equal(serialized.includes("TRUSTED_REMINDER"), false);
  assert.equal(serialized.includes("safe reply"), true);

  assertSingleStartProtocol(events);
  const textDeltas = events.filter((event) => event.type === "text_delta");
  assert.equal(textDeltas.length, 2);
  assert.notEqual(textDeltas[0].partial, textDeltas[1].partial);
  assert.equal(textDeltas[0].partial.content[0].text, "safe");
  assert.equal(textDeltas[1].partial.content[0].text, "safe reply");
  assert.equal(result.content[0].text, "safe reply");
  assert.deepEqual(checkpoints, [
    { attempt: 1, phase: "text_end", isFinal: false, text: "blue banana" },
    { attempt: 2, phase: "text_end", isFinal: false, text: "safe reply" },
  ]);
});

test("legal exception allowed by coordinator passes without retry", async () => {
  let calls = 0;
  const judged = [];
  const coordinator = {
    checkCheckpoint(input) {
      judged.push(input.phase);
      assert.equal(input.text, "blue banana");
      return { action: "allow" };
    },
  };
  const originalContext = contextWithUser();
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => {
      calls += 1;
      return textAttempt(["blue", " banana"]);
    },
    coordinator,
  });
  const { events, result } = await collect(streamSimple(MODEL, originalContext, {}));
  assert.equal(calls, 1);
  assert.equal(originalContext.messages.length, 1);
  assertSingleStartProtocol(events);
  assert.equal(result.content[0].text, "blue banana");
  assert.equal(JSON.stringify(events).includes("TRUSTED_REMINDER"), false);
  assert.deepEqual(judged, ["text_end"]);
});

test("second violation stops after one retry with terminal error (not aborted)", async () => {
  let calls = 0;
  const coordinator = {
    checkCheckpoint(input) {
      if (input.text.includes("blue banana")) {
        return { action: "retry", reminder: "ONE_REMINDER" };
      }
      return { action: "allow" };
    },
  };
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => {
      calls += 1;
      return textAttempt(["blue", " banana"]);
    },
    coordinator,
  });
  const { events, result } = await collect(streamSimple(MODEL, contextWithUser(), {}));
  assert.equal(calls, 2);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "error");
  assert.equal(events[0].reason, "error");
  assert.notEqual(events[0].reason, "aborted");
  assert.equal(events[0].error.errorMessage, "本机 Supervisor 的规则纠正次数已用完。");
  assert.equal(events[0].error.errorSource, "supervisor");
  assert.equal(events[0].error.stopReason, "error");
  assert.deepEqual(events[0].error.content, []);
  assert.equal(JSON.stringify(events).includes("blue banana"), false);
  assert.equal(result.stopReason, "error");
});

test("supervisor immediate stop (unstructured_rules_unverified) emits local error, single upstream call", async () => {
  let calls = 0;
  const coordinator = {
    checkCheckpoint() {
      return { action: "stop", reason: "unstructured_rules_unverified" };
    },
  };
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => { calls += 1; return textAttempt(["partial"]); },
    coordinator,
  });
  const { events, result } = await collect(streamSimple(MODEL, contextWithUser("x"), {}));
  assert.equal(calls, 1, "no retry after immediate stop");
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "error");
  assert.equal(events[0].error.errorMessage, "本机 Supervisor 未能核验适用规则，已停止本轮。");
  assert.equal(events[0].error.errorSource, "supervisor");
  assert.equal(events[0].error.stopReason, "error");
  assert.equal(result.stopReason, "error");
});

test("supervisor generic stop emits default local message", async () => {
  let calls = 0;
  const coordinator = {
    checkCheckpoint() {
      return { action: "stop", reason: "stop" };
    },
  };
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => { calls += 1; return textAttempt(["partial"]); },
    coordinator,
  });
  const { events, result } = await collect(streamSimple(MODEL, contextWithUser("x"), {}));
  assert.equal(calls, 1);
  assert.equal(events[0].error.errorMessage, "本机 Supervisor 已按规则停止本轮。");
  assert.equal(events[0].error.errorSource, "supervisor");
  assert.equal(events[0].error.stopReason, "error");
  assert.equal(result.stopReason, "error");
});

test("tool preflight immediate unverified stop emits local error, no tool published", async () => {
  let calls = 0;
  const toolCall = { id: "tool-1", name: "edit", arguments: { path: "x.txt" } };
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => { calls += 1; return toolAttempt(toolCall); },
    coordinator: {
      preflightToolCall() {
        return { action: "stop", reason: "unstructured_rules_unverified" };
      },
      checkCheckpoint() { return { action: "allow" }; },
    },
  });
  const { events, result } = await collect(streamSimple(MODEL, contextWithUser("x"), {}));
  assert.equal(calls, 1, "no retry after preflight stop");
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "error");
  assert.equal(events[0].error.errorMessage, "本机 Supervisor 未能核验适用规则，已停止本轮。");
  assert.equal(events[0].error.errorSource, "supervisor");
  assert.equal(events[0].error.stopReason, "error");
  assert.equal(JSON.stringify(events).includes("tool-1"), false, "tool call must not be published");
  assert.equal(result.stopReason, "error");
});

test("upstream raw error propagates untouched (not supervisor-marked)", async () => {
  const upstreamErr = new Error("upstream 500 boom");
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => {
      return {
        async *[Symbol.asyncIterator]() {
          throw upstreamErr;
        },
      };
    },
    coordinator: { checkCheckpoint: () => ({ action: "allow" }) },
  });
  const { events, result } = await collect(streamSimple(MODEL, contextWithUser("x"), {}));
  assert.equal(events[0].type, "error");
  assert.equal(events[0].error.errorSource, undefined, "upstream error must NOT carry supervisor marker");
  assert.match(events[0].error.errorMessage, /upstream stream failed/);
  assert.equal(result.stopReason, "error");
});

test("pre-aborted stale signal and manual abort never auto-retry", async () => {
  let calls = 0;
  const coordinator = {
    checkCheckpoint() { return { action: "allow" }; },
  };
  const preAborted = new AbortController();
  preAborted.abort("old-signal");
  const preAbortedSimple = createPiStreamFilter({
    upstreamFactory: () => { calls += 1; return textAttempt(["should-not-run"]); },
    coordinator,
  });
  const pre = await collect(preAbortedSimple(MODEL, contextWithUser(), { signal: preAborted.signal }));
  assert.equal(calls, 0);
  assert.equal(pre.events.length, 1);
  assert.equal(pre.events[0].type, "error");
  assert.equal(pre.events[0].reason, "aborted");

  calls = 0;
  const controller = new AbortController();
  let abortedOnce = false;
  const manualAbortCoordinator = {
    checkCheckpoint(input) {
      if (!abortedOnce && input.phase === "text_end") {
        abortedOnce = true;
        controller.abort("manual-cancel");
      }
      return { action: "retry", reminder: "SHOULD_NOT_RETRY" };
    },
  };
  const manualSimple = createPiStreamFilter({
    upstreamFactory: () => { calls += 1; return textAttempt(["blue", " banana"]); },
    coordinator: manualAbortCoordinator,
  });
  const manual = await collect(manualSimple(MODEL, contextWithUser(), { signal: controller.signal }));
  assert.equal(calls, 1);
  assert.equal(abortedOnce, true);
  assert.equal(manual.events.length, 1);
  assert.equal(manual.events[0].type, "error");
  assert.equal(manual.events[0].reason, "aborted");
  assert.equal(JSON.stringify(manual.events).includes("SHOULD_NOT_RETRY"), false);
});

test("toolcall_end preflight blocks before release and retry only carries one reminder", async () => {
  const calls = [];
  const preflight = [];
  const checkpoints = [];
  const attemptToolCalls = [
    { id: "tool-1", name: "edit", arguments: { path: "bad.txt", content: "x" } },
    { id: "tool-2", name: "edit", arguments: { path: "good.txt", content: "y" } },
  ];
  const originalContext = contextWithUser();
  const streamSimple = createPiStreamFilter({
    upstreamFactory: (model, context) => {
      calls.push({ context, messagesCount: context.messages.length, lastMessage: context.messages.at(-1) });
      return toolAttempt(attemptToolCalls[calls.length - 1]);
    },
    coordinator: {
      preflightToolCall(input) {
        preflight.push({ attempt: input.attempt, toolCall: structuredClone(input.toolCall) });
        if (input.attempt === 1) return { action: "retry", reminder: "TOOL_PREFLIGHT_REMINDER" };
        return { action: "allow" };
      },
      checkCheckpoint(input) {
        checkpoints.push({ attempt: input.attempt, phase: input.phase, isFinal: input.isFinal });
        return { action: "allow" };
      },
    },
  });
  const { events, result } = await collect(streamSimple(MODEL, originalContext, {}));
  assert.equal(calls.length, 2);
  assert.equal(originalContext.messages.length, 1);
  assert.equal(calls[1].messagesCount, 2);
  assert.equal(calls[1].lastMessage.content, "TOOL_PREFLIGHT_REMINDER");
  assert.equal(preflight.length, 2);
  assert.equal(preflight[0].toolCall.arguments.path, "bad.txt");
  assert.equal(preflight[1].toolCall.arguments.path, "good.txt");
  assert.equal(JSON.stringify(events).includes("bad.txt"), false);
  assert.equal(JSON.stringify(events).includes("tool-1"), false);
  assert.equal(JSON.stringify(events).includes("tool-2"), true);
  assert.equal(checkpoints.some((item) => item.phase === "toolcall_end"), false);
  assert.equal(checkpoints.some((item) => item.phase === "done" && item.isFinal === true), true);
  assertSingleStartProtocol(events);
  assert.equal(result.content[0].type, "toolCall");
  assert.equal(result.content[0].id, "tool-2");
  assert.equal(result.content[0].arguments.path, "good.txt");
  const toolCallStarts = events.filter((event) => event.type === "toolcall_start");
  assert.equal(toolCallStarts.length, 1);
  assert.equal(toolCallStarts[0].partial.content[0].id, "tool-2");
});

test("final-only done checkpoint can trigger retry and releases only accepted done", async () => {
  let calls = 0;
  const originalContext = contextWithUser();
  const seen = [];
  const streamSimple = createPiStreamFilter({
    upstreamFactory: (model, context) => {
      calls += 1;
      seen.push(context.messages.length);
      return calls === 1 ? finalOnlyAttempt("blocked final-only") : finalOnlyAttempt("accepted final-only");
    },
    coordinator: {
      checkCheckpoint(input) {
        if (input.phase === "done" && input.attempt === 1 && input.text.includes("blocked final-only")) {
          return { action: "retry", reminder: "FINAL_ONLY_REMINDER" };
        }
        return { action: "allow" };
      },
    },
  });
  const { events, result } = await collect(streamSimple(MODEL, originalContext, {}));
  assert.equal(calls, 2);
  assert.deepEqual(seen, [1, 2]);
  assert.equal(originalContext.messages.length, 1);
  assertSingleStartProtocol(events);
  assert.equal(events[0].type, "start");
  assert.equal(events[1].type, "done");
  assert.equal(events[1].message.content[0].text, "accepted final-only");
  assert.equal(JSON.stringify(events).includes("blocked final-only"), false);
  assert.equal(JSON.stringify(events).includes("FINAL_ONLY_REMINDER"), false);
  assert.equal(result.content[0].text, "accepted final-only");
});

test("100 text deltas trigger one judge at text_end and done reuses the same fingerprint", async () => {
  let judgeCalls = 0;
  const phases = [];
  const chunks = Array.from({ length: 100 }, (_, index) => (index === 0 ? "clean" : "x"));
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => textAttempt(chunks),
    coordinator: {
      checkCheckpoint(input) {
        judgeCalls += 1;
        phases.push(input.phase);
        return { action: "allow" };
      },
    },
  });
  const { events, result } = await collect(streamSimple(MODEL, contextWithUser("100-delta"), {}));
  assert.equal(judgeCalls, 1);
  assert.deepEqual(phases, ["text_end"]);
  assertSingleStartProtocol(events);
  assert.equal(result.content[0].text, chunks.join(""));
});

test("upstream EOF after text deltas without any boundary checkpoint rejects unchecked content", async () => {
  let judgeCalls = 0;
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => (async function* uncheckedEofGenerator() {
      const partial = baseMessage([]);
      partial.content = [];
      yield { type: "start", partial };
      partial.content = [{ type: "text", text: "" }];
      yield { type: "text_start", contentIndex: 0, partial };
      partial.content[0].text = "unchecked";
      yield { type: "text_delta", contentIndex: 0, delta: "unchecked", partial };
    })(),
    coordinator: {
      checkCheckpoint() { judgeCalls += 1; return { action: "allow" }; },
    },
  });
  const { events, result } = await collect(streamSimple(MODEL, contextWithUser("eof"), {}));
  assert.equal(judgeCalls, 0);
  assert.equal(events.some((event) => event.type === "text_delta" || event.type === "text_end"), false);
  assert.equal(JSON.stringify(events).includes("unchecked"), false);
  assert.equal(events[events.length - 1].type, "error");
  assert.equal(result.stopReason, "error");
});

test("thinking_end and text_end with the same buffered content are checked in their distinct scopes", async () => {
  const phases = [];
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => (async function* interleavedThinkingTextGenerator() {
      const partial = baseMessage([]);
      partial.content = [];
      yield { type: "start", partial };
      partial.content[0] = { type: "thinking", thinking: "" };
      yield { type: "thinking_start", contentIndex: 0, partial };
      partial.content[0].thinking = "plan";
      yield { type: "thinking_delta", contentIndex: 0, delta: "plan", partial };
      partial.content[1] = { type: "text", text: "" };
      yield { type: "text_start", contentIndex: 1, partial };
      partial.content[1].text = "blue banana";
      yield { type: "text_delta", contentIndex: 1, delta: "blue banana", partial };
      yield { type: "thinking_end", contentIndex: 0, content: "plan", partial };
      yield { type: "text_end", contentIndex: 1, content: "blue banana", partial };
      const message = baseMessage([
        { type: "thinking", thinking: "plan" },
        { type: "text", text: "blue banana" },
      ], "stop");
      yield { type: "done", reason: "stop", message };
    })(),
    coordinator: {
      checkCheckpoint(input) {
        phases.push({ phase: input.phase, scope: input.scope, text: input.text, thinking: input.thinking });
        return { action: "allow" };
      },
    },
  });
  const { events } = await collect(streamSimple(MODEL, contextWithUser("scopes"), {}));
  const thinkingCheck = phases.find((item) => item.phase === "thinking_end");
  const textCheck = phases.find((item) => item.phase === "text_end");
  assert.equal(thinkingCheck.scope, "thinking");
  assert.equal(thinkingCheck.text, "plan");
  assert.equal(thinkingCheck.thinking, "plan");
  assert.equal(textCheck.scope, "text");
  assert.equal(textCheck.text, "blue banana");
  assert.equal(textCheck.thinking, "plan");
  assert.equal(phases.filter((item) => item.phase === "text_end").length, 1);
  assert.equal(events[events.length - 1].type, "done");
});

test("thinking-only violation checks thinking fragment with thinking scope and retries before release", async () => {
  let calls = 0;
  const seen = [];
  const contexts = [];
  const streamSimple = createPiStreamFilter({
    upstreamFactory: (model, context) => {
      calls += 1;
      contexts.push(structuredClone(context));
      if (calls === 1) {
        return (async function* thinkingOnlyViolationGenerator() {
          const partial = baseMessage([]);
          partial.content = [];
          yield { type: "start", partial };
          partial.content = [{ type: "thinking", thinking: "" }];
          yield { type: "thinking_start", contentIndex: 0, partial };
          partial.content[0].thinking = "secret plan";
          yield { type: "thinking_delta", contentIndex: 0, delta: "secret plan", partial };
          yield { type: "thinking_end", contentIndex: 0, content: "secret plan", partial };
          const message = baseMessage([{ type: "thinking", thinking: "secret plan" }], "stop");
          yield { type: "done", reason: "stop", message };
        })();
      }
      return textAttempt(["safe reply"]);
    },
    coordinator: {
      checkCheckpoint(input) {
        seen.push({ phase: input.phase, scope: input.scope, text: input.text, thinking: input.thinking });
        if (input.scope === "thinking" && input.text === "secret plan") {
          return { action: "retry", reminder: "THINKING_REMINDER", ruleIds: ["thinking-rule"] };
        }
        return { action: "allow" };
      },
    },
  });
  const { events } = await collect(streamSimple(MODEL, contextWithUser("thinking-only"), {}));
  assert.equal(calls, 2);
  assert.deepEqual(seen[0], {
    phase: "thinking_end",
    scope: "thinking",
    text: "secret plan",
    thinking: "secret plan",
  });
  assert.equal(seen.some((item) => item.phase === "text_end" && item.text === "secret plan"), false);
  assert.equal(JSON.stringify(events).includes("secret plan"), false);
  assert.equal(JSON.stringify(events).includes("THINKING_REMINDER"), false);
  assert.equal(events[events.length - 1].type, "done");
  assert.equal(JSON.stringify(contexts[1].messages).includes("THINKING_REMINDER"), true);
});

test("done-only toolCall triggers preflight and retries before release", async () => {
  let calls = 0;
  const preflightCalls = [];
  const blockedTool = { id: "done-tool-1", name: "edit", arguments: { path: "BLOCKED_TOOL.txt", content: "x" } };
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => {
      calls += 1;
      if (calls === 1) {
        return (async function* doneOnlyToolGenerator() {
          const partial = baseMessage([]);
          yield { type: "start", partial };
          const message = baseMessage([{ type: "toolCall", ...structuredClone(blockedTool) }], "toolUse");
          yield { type: "done", reason: "toolUse", message };
        })();
      }
      return textAttempt(["clean reply"]);
    },
    coordinator: {
      preflightToolCall(input) {
        preflightCalls.push(input.toolCall);
        if (input.attempt === 1 && input.toolCall?.id === "done-tool-1") {
          return { action: "retry", reminder: "DONE_TOOL_REMINDER" };
        }
        return { action: "allow" };
      },
      checkCheckpoint() { return { action: "allow" }; },
    },
  });
  const { events, result } = await collect(streamSimple(MODEL, contextWithUser("done-tool"), {}));
  assert.equal(calls, 2);
  assert.equal(preflightCalls.length, 1);
  assert.equal(preflightCalls[0].id, "done-tool-1");
  assert.equal(JSON.stringify(events).includes("done-tool-1"), false);
  assert.equal(JSON.stringify(events).includes("BLOCKED_TOOL"), false);
  assert.equal(result.content[0].text, "clean reply");
});

test("done toolCall repeats a toolcall_end preflight without a second judge call", async () => {
  let preflightCalls = 0;
  let checkCalls = 0;
  const toolCall = { id: "same-tool", name: "edit", arguments: { path: "allowed.txt", content: "ok" } };
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => (async function* toolEndAndDoneGenerator() {
      const partial = baseMessage([]);
      partial.content = [];
      yield { type: "start", partial };
      const finalToolCall = { type: "toolCall", ...structuredClone(toolCall) };
      partial.content[0] = structuredClone(finalToolCall);
      yield { type: "toolcall_end", contentIndex: 0, toolCall: finalToolCall, partial };
      const message = baseMessage([structuredClone(finalToolCall)], "toolUse");
      yield { type: "done", reason: "toolUse", message };
    })(),
    coordinator: {
      preflightToolCall() { preflightCalls += 1; return { action: "allow" }; },
      checkCheckpoint() { checkCalls += 1; return { action: "allow" }; },
    },
  });
  const { events } = await collect(streamSimple(MODEL, contextWithUser("same-tool"), {}));
  assert.equal(preflightCalls, 1);
  assert.equal(checkCalls >= 1, true);
  assert.equal(events.some((event) => event.type === "toolcall_end"), true);
});

test("identical toolcall preflight is cached by interaction fingerprint", async () => {
  let preflightCalls = 0;
  let checkCalls = 0;
  const toolCall = { id: "dup-tool", name: "edit", arguments: { path: "same.txt", content: "z" } };
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => (async function* duplicateToolGenerator() {
      const partial = baseMessage([]);
      partial.content = [];
      yield { type: "start", partial };
      partial.content = [{ type: "toolCall", ...structuredClone(toolCall), arguments: {} }];
      yield { type: "toolcall_start", contentIndex: 0, partial };
      const finalToolCall = { type: "toolCall", ...structuredClone(toolCall) };
      partial.content[0] = structuredClone(finalToolCall);
      yield { type: "toolcall_end", contentIndex: 0, toolCall: finalToolCall, partial };
      yield { type: "toolcall_end", contentIndex: 0, toolCall: finalToolCall, partial };
      const message = baseMessage([structuredClone(finalToolCall)], "toolUse");
      yield { type: "done", reason: "toolUse", message };
    })(),
    coordinator: {
      preflightToolCall() { preflightCalls += 1; return { action: "allow" }; },
      checkCheckpoint() { checkCalls += 1; return { action: "allow" }; },
    },
  });
  const { events } = await collect(streamSimple(MODEL, contextWithUser("duplicate-tool"), {}));
  assert.equal(preflightCalls, 1);
  assert.equal(checkCalls, 1);
  assert.equal(events.filter((event) => event.type === "toolcall_end").length, 2);
});

test("Pi stream filter forwards current user request to checkpoints and tool preflight, excluding injected reminders", async () => {
  const currentRequest = "请只回复：这是蓝色香蕉的说明。";
  const preflightRequests = [];
  const checkpointRequests = [];
  const context = {
    messages: [
      { role: "user", content: "旧的用户请求", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "旧回答" }], timestamp: 2 },
      { role: "user", content: [{ type: "text", text: currentRequest }], timestamp: 3 },
      { role: "user", content: "[supervisor-reminder:r-hidden] 注入提醒不应成为请求", timestamp: 4 },
    ],
  };
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => toolAttempt({ id: "tool-req", name: "edit", arguments: { path: "ok.txt" } }),
    coordinator: {
      preflightToolCall(input) {
        preflightRequests.push(input.request);
        assert.equal(input.context.messages.length, 4);
        return { action: "allow" };
      },
      checkCheckpoint(input) {
        checkpointRequests.push(input.request);
        return { action: "allow" };
      },
    },
  });
  const { events } = await collect(streamSimple(MODEL, context, {}));
  assert.equal(events.some((event) => event.type === "done"), true);
  assert.equal(preflightRequests.length, 1);
  assert.equal(preflightRequests[0], currentRequest);
  assert.equal(checkpointRequests.length >= 1, true);
  assert.equal(checkpointRequests.every((request) => request === currentRequest), true);
  assert.equal(
    JSON.stringify({ preflightRequests, checkpointRequests }).includes("supervisor-reminder"),
    false,
  );
});

test("current user request strips injected system-reminder blocks but keeps user text", () => {
  const body = "请检查这个用户请求：保留正文。";
  const wrapped = `<SYSTEM-REMINDER>\nToday: 2026-12-18\nCwd: D:/work/demo\n</SYSTEM-REMINDER>\n${body}`;
  assert.equal(extractCurrentUserRequest({ messages: [{ role: "user", content: wrapped }] }), body);
  const multi = `<system-reminder>first</system-reminder>前缀<system-reminder>second\nline</system-reminder>后缀`;
  assert.equal(extractCurrentUserRequest({ messages: [{ role: "user", content: multi }] }), "前缀后缀");
  assert.equal(extractCurrentUserRequest({ request: wrapped }), body);
});

test("current user request skips pure system-reminder messages and keeps prior user request", () => {
  const context = {
    messages: [
      { role: "user", content: "上一条真实请求", timestamp: 1 },
      { role: "assistant", content: "旧回答", timestamp: 2 },
      { role: "user", content: "<system-reminder>pure injected reminder</system-reminder>", timestamp: 3 },
    ],
  };
  assert.equal(extractCurrentUserRequest(context), "上一条真实请求");
});

test("current user request without system-reminder tags is unchanged", () => {
  const plain = "  reply PLAIN_OK  ";
  assert.equal(extractCurrentUserRequest({ messages: [{ role: "user", content: plain }] }), "reply PLAIN_OK");
  assert.equal(extractCurrentUserRequest({ request: plain }), "reply PLAIN_OK");
});

test("Pi stream filter bounds long user request before the coordinator and matcher", async () => {
  const longRequest = `${"请检查".repeat(400)}TAIL_MARKER_蓝色香蕉`;
  const seen = [];
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => textAttempt(["ok"]),
    coordinator: {
      checkCheckpoint(input) {
        seen.push(input.request);
        return { action: "allow" };
      },
    },
  });
  await collect(streamSimple(MODEL, {
    messages: [{ role: "user", content: longRequest, timestamp: 1 }],
  }, {}));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].startsWith(longRequest.slice(0, 20)), true);
  assert.equal(seen[0].endsWith("TAIL_MARKER_蓝色香蕉"), true);
  assert.equal(seen[0].includes("…（中间省略）…"), true);
  assert.equal(seen[0].length, PI_USER_REQUEST_MAX_CHARS);
  assert.equal((seen[0].match(/…（中间省略）…/gu) ?? []).length, 1);
  const firstBound = seen[0];
  const rebound = [];
  const secondFilter = createPiStreamFilter({
    upstreamFactory: () => textAttempt(["ok"]),
    coordinator: {
      checkCheckpoint(input) {
        rebound.push(input.request);
        return { action: "allow" };
      },
    },
  });
  await collect(secondFilter(MODEL, {
    messages: [{ role: "user", content: firstBound, timestamp: 1 }],
  }, {}));
  assert.equal(rebound.length, 1);
  assert.equal(rebound[0], firstBound);
  assert.equal((rebound[0].match(/…（中间省略）…/gu) ?? []).length, 1);
});

test("Pi stream filter does not use the injected retry reminder as the user request", async () => {
  const seen = [];
  let calls = 0;
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => {
      calls += 1;
      return calls === 1 ? textAttempt(["blocked"]) : textAttempt(["safe"]);
    },
    coordinator: {
      checkCheckpoint(input) {
        seen.push({ attempt: input.attempt, request: input.request });
        if (input.attempt === 1) return { action: "retry", reminder: "RETRY_ONLY_REMINDER" };
        return { action: "allow" };
      },
    },
  });
  await collect(streamSimple(MODEL, { messages: [] }, {}));
  assert.deepEqual(seen, [
    { attempt: 1, request: "" },
    { attempt: 2, request: "" },
  ]);
});

test("shared filter generates unique reviewTurnId per turn and keeps retry identity while preserving native metadata", async () => {
  const observations = [];
  const finishes = [];
  const coordinator = {
    beginInteraction(id) { observations.push({ begun: id }); },
    finishInteraction(id, reason) { finishes.push({ id, reason }); },
    checkCheckpoint(input) {
      observations.push({
        kind: "check",
        reviewTurnId: input.reviewTurnId,
        attempt: input.attempt,
        requestHash: input.requestHash,
        promptId: input.context?.promptId,
        interactionId: input.context?.interactionId,
        turnId: input.context?.turnId,
        requestId: input.context?.requestId,
      });
      return input.attempt === 1 ? { action: "retry", reminder: "RETRY_TURN_ID" } : { action: "allow" };
    },
  };
  let upstreamCalls = 0;
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => {
      upstreamCalls += 1;
      return upstreamCalls === 1 ? textAttempt(["blocked"]) : textAttempt(["accepted"]);
    },
    coordinator,
    maxRetries: 1,
  });
  const context = {
    promptId: "native-prompt",
    interactionId: "native-interaction",
    turnId: "native-turn",
    requestId: "native-request",
    messages: [{ role: "user", content: "effective request", timestamp: 1 }],
  };
  await collect(streamSimple(MODEL, context, {}));
  const expectedRequestHash = createHash("sha256").update("effective request").digest("hex");
  const checks = observations.filter((item) => item.kind === "check");
  assert.equal(checks.length, 2);
  assert.equal(typeof checks[0].reviewTurnId, "string");
  assert.notEqual(checks[0].reviewTurnId, "native-prompt");
  assert.notEqual(checks[0].reviewTurnId, "native-interaction");
  assert.notEqual(checks[0].reviewTurnId, "native-turn");
  assert.notEqual(checks[0].reviewTurnId, "native-request");
  assert.equal(checks[0].reviewTurnId, checks[1].reviewTurnId);
  assert.deepEqual(checks.map((item) => item.attempt), [1, 2]);
  assert.equal(checks[0].requestHash, expectedRequestHash);
  assert.equal(checks[1].requestHash, expectedRequestHash);
  assert.equal(checks[0].promptId, "native-prompt");
  assert.equal(checks[0].interactionId, "native-interaction");
  assert.equal(checks[0].turnId, "native-turn");
  assert.equal(checks[0].requestId, "native-request");
  assert.equal(finishes.length, 1);
  assert.equal(finishes[0].id, checks[0].reviewTurnId);
  assert.equal(finishes[0].reason, "done");
});

test("real shared core isolates consecutive turns without native IDs and rechecks attempt 2 with the same fragment", async () => {
  let matcherCalls = 0;
  const seenCheckpoints = [];
  const realCoordinator = createSemanticStreamCoordinator({
    host: "pi",
    sessionId: "sess-review-turn",
    cwd: "C:/work",
    memoryCatalogProvider: null,
    now: () => 10_000,
    matcher: async () => {
      matcherCalls += 1;
      return matcherCalls === 1
        ? {
            status: "violation",
            reason: "violation_detected",
            violation: { ruleId: "rule-a", ruleText: "body", ruleHash: "hash", quote: "same" },
            reminder: "命中规则 rule-a: body",
          }
        : { status: "clean", reason: "no_match_full_coverage" };
    },
  });
  await realCoordinator.prepareSnapshot({ contextFiles: [], resolvedTtsrRules: [], host: "pi" });
  const observed = Object.create(realCoordinator);
  observed.checkCheckpoint = async (input) => {
    seenCheckpoints.push(input);
    return realCoordinator.checkCheckpoint(input);
  };
  let upstreamCalls = 0;
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => {
      upstreamCalls += 1;
      return textAttempt(["same duplicate fragment"]);
    },
    coordinator: observed,
    maxRetries: 1,
  });
  const context = { messages: [{ role: "user", content: "same user request", timestamp: 1 }] };
  const first = await collect(streamSimple(MODEL, context, {}));
  assert.equal(first.result.content[0].text, "same duplicate fragment");
  assert.equal(matcherCalls, 2);
  assert.equal(seenCheckpoints.length, 2);
  assert.equal(seenCheckpoints[0].reviewTurnId, seenCheckpoints[1].reviewTurnId);
  assert.deepEqual(seenCheckpoints.map((item) => item.attempt), [1, 2]);
  assert.equal(seenCheckpoints[0].requestHash, seenCheckpoints[1].requestHash);
  assert.deepEqual(
    realCoordinator.snapshotState().interactions,
    0,
  );
  assert.deepEqual(realCoordinator.snapshotState().active_turns, 0);

  const firstTurnId = seenCheckpoints[0].reviewTurnId;
  const late = await realCoordinator.checkCheckpoint({
    reviewTurnId: firstTurnId,
    attempt: 1,
    requestHash: seenCheckpoints[0].requestHash,
    phase: "text_end",
    text: "late fragment",
    scope: "text",
  });
  assert.equal(late.action, "allow");
  assert.equal(late.status, "cancelled");
  assert.equal(late.reason, "interaction_finished");
  assert.equal(matcherCalls, 2);

  const beforeSecondTurn = matcherCalls;
  const second = await collect(streamSimple(MODEL, context, {}));
  assert.equal(second.result.content[0].text, "same duplicate fragment");
  assert.equal(seenCheckpoints.length, 3);
  assert.equal(seenCheckpoints[2].reviewTurnId, firstTurnId);
  assert.equal(seenCheckpoints[2].attempt, 1);
  assert.equal(matcherCalls, beforeSecondTurn + 1);
  assert.equal(realCoordinator.snapshotState().interactions, 0);
});

test("one correction budget spans provider streams while a tool call continues the interaction", async () => {
  let matcherCalls = 0;
  const realCoordinator = createSemanticStreamCoordinator({
    host: "omp",
    sessionId: "sess-tool-lifecycle",
    cwd: "C:/work",
    memoryCatalogProvider: null,
    now: () => 10_000,
    matcher: async (input) => {
      matcherCalls += 1;
      const serialized = JSON.stringify(input ?? {});
      if (serialized.includes("bad")) {
        return {
          status: "violation",
          reason: "violation_detected",
          violation: { ruleId: "rule-a", ruleText: "body", ruleHash: "hash", quote: "bad" },
          reminder: "命中规则 rule-a: body",
        };
      }
      return { status: "clean", reason: "no_match_full_coverage" };
    },
  });
  await realCoordinator.prepareSnapshot({ contextFiles: [], resolvedTtsrRules: [], host: "omp" });
  const observedCheckpoints = [];
  const observed = Object.create(realCoordinator);
  observed.checkCheckpoint = async (input) => {
    observedCheckpoints.push(input);
    return realCoordinator.checkCheckpoint(input);
  };
  let upstreamCalls = 0;
  const upstreamFactory = () => {
    upstreamCalls += 1;
    if (upstreamCalls === 1) {
      return toolAttempt({ id: "call-bad", name: "write", arguments: { path: "bad.txt" } });
    }
    if (upstreamCalls === 2) {
      return toolAttempt({ id: "call-good", name: "write", arguments: { path: "good.txt" } });
    }
    if (upstreamCalls === 3) return textAttempt(["bad final"]);
    return textAttempt(["clean final"]);
  };
  const filterForRequest = () => createPiStreamFilter({
    upstreamFactory,
    coordinator: observed,
    maxRetries: 1,
  });
  const originalContext = contextWithUser("create the file");
  const first = await collect(filterForRequest()(MODEL, originalContext, {}));
  assert.equal(upstreamCalls, 2);
  const firstToolCall = first.result.content.find((block) => block.type === "toolCall");
  assert.equal(firstToolCall?.id, "call-good");
  assert.equal(realCoordinator.snapshotState().interactions, 1);
  assert.equal(realCoordinator.snapshotState().active_turns, 1);
  const firstTurnId = observedCheckpoints[0].reviewTurnId;

  const afterToolContext = {
    messages: [
      { role: "user", content: "create the file", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "call-good", name: "write", arguments: { path: "good.txt" } }] },
      { role: "tool", toolCallId: "call-good", content: "ok" },
    ],
  };
  const second = await collect(filterForRequest()(MODEL, afterToolContext, {}));
  assert.equal(upstreamCalls, 3);
  assert.equal(second.events[second.events.length - 1].type, "error");
  assert.equal(second.events[second.events.length - 1].error?.errorMessage, "本机 Supervisor 的规则纠正次数已用完。");
  assert.equal(second.events[second.events.length - 1].error?.errorSource, "supervisor");
  assert.equal(second.events[second.events.length - 1].error?.stopReason, "error");
  assert.equal(observedCheckpoints[observedCheckpoints.length - 1].reviewTurnId, firstTurnId);
  const stopCheckpoint = observedCheckpoints[observedCheckpoints.length - 1];
  assert.equal(stopCheckpoint.phase, "text_end");
  assert.equal(stopCheckpoint.text, "bad final");
  assert.equal(realCoordinator.snapshotState().interactions, 0);
  assert.equal(realCoordinator.snapshotState().active_turns, 0);
  assert.equal(matcherCalls, 3);

  const freshContext = contextWithUser("write something else");
  const third = await collect(filterForRequest()(MODEL, freshContext, {}));
  assert.equal(upstreamCalls, 4);
  assert.equal(third.result.content[0].text, "clean final");
  assert.equal(observedCheckpoints[observedCheckpoints.length - 1].reviewTurnId !== firstTurnId, true);
  assert.equal(realCoordinator.snapshotState().interactions, 0);
});

test("cleanup failures never replace the completed stream result", async () => {
  const streamSimple = createPiStreamFilter({
    upstreamFactory: () => textAttempt(["clean result"]),
    coordinator: {
      beginInteraction() { throw new Error("begin failed"); },
      finishInteraction() { throw new Error("finish failed"); },
      checkCheckpoint() { return { action: "allow" }; },
    },
  });
  const { events, result } = await collect(streamSimple(MODEL, contextWithUser("request"), {}));
  assert.equal(events[events.length - 1].type, "done");
  assert.equal(result.content[0].text, "clean result");
});

const DEGRADED_FALLBACK_CASES = [
  [{ action: "allow", status: "failed" }, "failed", null],
  [{ action: "allow", status: "invalid" }, "invalid", null],
  [{ action: "allow", status: "incomplete" }, "incomplete", null],
  [{ action: "allow", status: "unavailable" }, "unavailable", null],
  [{ action: "allow", status: "timeout" }, "timeout", null],
  [{ action: "allow", status: "deadline" }, "deadline", null],
  [{ action: "allow", status: "error" }, "error", null],
  [{ action: "allow", status: "breaker" }, "breaker", null],
  [{ action: "allow", status: "skipped", reason: "circuit_open" }, "skipped", "circuit_open"],
  [{ action: "allow", status: "skipped", reason: "shared_capacity_busy" }, "skipped", "shared_capacity_busy"],
  [{ action: "allow", incomplete: true }, "incomplete", null],
];

test("degraded raw decisions discard migrated attempt and call fallback factory once with original context", async () => {
  for (const [decision, expectedStatus, expectedReason] of DEGRADED_FALLBACK_CASES) {
    const migratedContext = contextWithUser("migrated-context");
    const originalContext = contextWithUser("original-three-source-context");
    const seen = {};
    let migratedCalls = 0;
    let fallbackCalls = 0;
    let coordinatorCalls = 0;
    const fallbackRecords = [];
    const filter = createPiStreamFilter({
      upstreamFactory: (model, context) => {
        migratedCalls += 1;
        seen.migratedContext = context;
        return textAttempt(["MIGRATED_SHOULD_NOT_RELEASE"]);
      },
      fallback: {
        context: originalContext,
        upstreamFactory: (model, context) => {
          fallbackCalls += 1;
          seen.fallbackContext = context;
          return textAttempt(["fallback safe reply"]);
        },
        onFallback: (record) => fallbackRecords.push(record),
      },
      coordinator: {
        checkCheckpoint(input) {
          coordinatorCalls += 1;
          seen.host = input.host;
          return decision;
        },
      },
    });
    const { events, result } = await collect(filter(MODEL, migratedContext, {}));
    assert.equal(migratedCalls, 1, JSON.stringify(decision));
    assert.equal(fallbackCalls, 1, JSON.stringify(decision));
    assert.equal(coordinatorCalls, 1, JSON.stringify(decision));
    assert.equal(seen.migratedContext, migratedContext);
    assert.deepEqual(seen.fallbackContext, originalContext);
    assert.equal(seen.host, "pi");
    assert.equal(JSON.stringify(events).includes("MIGRATED_SHOULD_NOT_RELEASE"), false);
    assert.equal(JSON.stringify(events).includes("fallback safe reply"), true);
    assert.equal(result.content[0].text, "fallback safe reply");
    assert.equal(JSON.stringify(events).includes("TRUSTED_REMINDER"), false);
    assert.deepEqual(fallbackRecords, [{ status: expectedStatus, reason: expectedReason }]);
  }
});

test("coordinator throw triggers fallback with default upstreamFactory and safe onFallback status", async () => {
  const migratedContext = contextWithUser("migrated-context");
  const originalContext = contextWithUser("original-context");
  const seenContexts = [];
  const fallbackRecords = [];
  const filter = createPiStreamFilter({
    upstreamFactory: (model, context) => {
      seenContexts.push(context);
      return seenContexts.length === 1
        ? textAttempt(["MIGRATED_CONTENT"])
        : textAttempt(["default fallback reply"]);
    },
    fallback: {
      context: originalContext,
      onFallback: (record) => fallbackRecords.push(record),
    },
    coordinator: {
      checkCheckpoint() { throw new Error("matcher transport failed"); },
    },
  });
  const { events, result } = await collect(filter(MODEL, migratedContext, {}));
  assert.equal(seenContexts.length, 2);
  assert.equal(seenContexts[0], migratedContext);
  assert.deepEqual(seenContexts[1], originalContext);
  assert.equal(events[events.length - 1].type, "done");
  assert.equal(result.content[0].text, "default fallback reply");
  assert.equal(JSON.stringify(events).includes("MIGRATED_CONTENT"), false);
  assert.deepEqual(fallbackRecords, [{ status: "failed", reason: "coordinator_error" }]);
});

test("normal allow, normal skipped, and violation retry do not trigger fallback", async () => {
  for (const decision of [
    { action: "allow" },
    { action: "allow", status: "skipped", reason: "scope_not_applicable" },
  ]) {
    let fallbackCalls = 0;
    let fallbackRecords = 0;
    const filter = createPiStreamFilter({
      upstreamFactory: () => textAttempt(["allowed migrated reply"]),
      fallback: {
        context: contextWithUser("original-context"),
        upstreamFactory: () => {
          fallbackCalls += 1;
          return textAttempt(["fallback must not run"]);
        },
        onFallback: () => { fallbackRecords += 1; },
      },
      coordinator: { checkCheckpoint: () => decision },
    });
    const { result } = await collect(filter(MODEL, contextWithUser("migrated-context"), {}));
    assert.equal(result.content[0].text, "allowed migrated reply");
    assert.equal(fallbackCalls, 0);
    assert.equal(fallbackRecords, 0);
  }

  let upstreamCalls = 0;
  let fallbackCalls = 0;
  let fallbackRecords = 0;
  const filter = createPiStreamFilter({
    upstreamFactory: (model, context) => {
      upstreamCalls += 1;
      assert.equal(context.messages.length, upstreamCalls === 1 ? 1 : 2);
      return upstreamCalls === 1
        ? textAttempt(["violation attempt"])
        : textAttempt(["corrected attempt"]);
    },
    fallback: {
      context: contextWithUser("original-context"),
      upstreamFactory: () => {
        fallbackCalls += 1;
        return textAttempt(["fallback must not run"]);
      },
      onFallback: () => { fallbackRecords += 1; },
    },
    coordinator: {
      checkCheckpoint(input) {
        return input.attempt === 1 && input.phase === "text_end"
          ? { action: "retry", reminder: "FIX_VIOLATION" }
          : { action: "allow" };
      },
    },
  });
  const { events, result } = await collect(filter(MODEL, contextWithUser("migrated-context"), {}));
  assert.equal(upstreamCalls, 2);
  assert.equal(result.content[0].text, "corrected attempt");
  assert.equal(JSON.stringify(events).includes("violation attempt"), false);
  assert.equal(fallbackCalls, 0);
  assert.equal(fallbackRecords, 0);
});

test("correction retry uses original fallback context plus one reminder, checks normally, and never falls back again", async () => {
  const migratedContext = contextWithUser("migrated-context");
  const originalContext = contextWithUser("original-three-source-context");
  const seenContexts = [];
  const fallbackRecords = [];
  let fallbackCalls = 0;
  const filter = createPiStreamFilter({
    upstreamFactory: (model, context) => {
      seenContexts.push(context);
      return seenContexts.length === 1
        ? textAttempt(["violation attempt"])
        : textAttempt(["corrected attempt"]);
    },
    fallback: {
      context: originalContext,
      upstreamFactory: () => {
        fallbackCalls += 1;
        return textAttempt(["fallback must not run"]);
      },
      onFallback: (record) => fallbackRecords.push(record),
    },
    coordinator: {
      checkCheckpoint(input) {
        if (input.attempt === 1 && input.phase === "text_end") {
          return { action: "retry", reminder: "VERIFIED_REMINDER" };
        }
        if (input.attempt === 2 && input.phase === "text_end") {
          return { action: "allow", status: "timeout", reason: "deadline" };
        }
        return { action: "allow" };
      },
    },
  });
  const { events, result } = await collect(filter(MODEL, migratedContext, {}));
  assert.equal(seenContexts.length, 2);
  assert.equal(seenContexts[0], migratedContext);
  assert.deepEqual(seenContexts[1].messages, [
    ...originalContext.messages,
    { role: "user", content: "VERIFIED_REMINDER", timestamp: seenContexts[1].messages[1].timestamp },
  ]);
  assert.equal(seenContexts[1].messages.length, 2);
  assert.equal(JSON.stringify(seenContexts[1]).includes("migrated-context"), false);
  assert.equal(fallbackCalls, 0);
  assert.equal(fallbackRecords.length, 0);
  assert.equal(JSON.stringify(events).includes("violation attempt"), false);
  assert.equal(result.content[0].text, "corrected attempt");
});

test("external abort during coordinator never triggers fallback", async () => {
  const controller = new AbortController();
  let fallbackCalls = 0;
  let fallbackRecords = 0;
  let coordinatorCalls = 0;
  const filter = createPiStreamFilter({
    upstreamFactory: () => textAttempt(["migrated attempt"]),
    fallback: {
      context: contextWithUser("original-context"),
      upstreamFactory: () => {
        fallbackCalls += 1;
        return textAttempt(["fallback must not run"]);
      },
      onFallback: () => { fallbackRecords += 1; },
    },
    coordinator: {
      checkCheckpoint() {
        coordinatorCalls += 1;
        controller.abort("manual-cancel");
        return { action: "allow", status: "timeout" };
      },
    },
  });
  const { events } = await collect(filter(MODEL, contextWithUser("migrated-context"), {
    signal: controller.signal,
  }));
  assert.equal(coordinatorCalls, 1);
  assert.equal(fallbackCalls, 0);
  assert.equal(fallbackRecords, 0);
  assert.equal(events[events.length - 1].reason, "aborted");
  assert.equal(JSON.stringify(events).includes("fallback must not run"), false);
});

test("discarded migrated attempt actually aborts its provider signal and closes iterator before fallback", async () => {
  const callerController = new AbortController();
  let providerSignal = null;
  let abortEventFired = false;
  let providerAbortObservedOnClose = null;
  let iteratorClosed = false;
  let fallbackCalls = 0;
  async function* observedMigratedAttempt(options) {
    providerSignal = options.signal;
    options.signal.addEventListener("abort", () => { abortEventFired = true; }, { once: true });
    try {
      yield { type: "start" };
      yield { type: "text_start", contentIndex: 0 };
      yield { type: "text_delta", contentIndex: 0, delta: "migrated attempt" };
      yield { type: "text_end", contentIndex: 0 };
      yield { type: "done" };
    } finally {
      iteratorClosed = true;
      providerAbortObservedOnClose = options.signal.aborted;
    }
  }
  const filter = createPiStreamFilter({
    upstreamFactory: (model, context, options) => observedMigratedAttempt(options),
    fallback: {
      context: contextWithUser("original-context"),
      upstreamFactory: () => {
        fallbackCalls += 1;
        return textAttempt(["fallback reply"]);
      },
    },
    coordinator: {
      checkCheckpoint: () => ({ action: "allow", status: "failed" }),
    },
  });
  const { result } = await collect(filter(MODEL, contextWithUser("migrated-context"), {
    signal: callerController.signal,
  }));
  assert.equal(result.content[0].text, "fallback reply");
  assert.equal(fallbackCalls, 1);
  assert.equal(providerSignal.aborted, true);
  assert.equal(abortEventFired, true);
  assert.equal(iteratorClosed, true);
  assert.equal(providerAbortObservedOnClose, true);
  assert.equal(callerController.signal.aborted, false);
});

test("provider stream errors are upstream failures and never trigger fallback", async () => {
  for (const mode of ["start", "midstream"]) {
    let fallbackCalls = 0;
    let fallbackRecords = 0;
    let coordinatorCalls = 0;
    const filter = createPiStreamFilter({
      upstreamFactory: () => {
        if (mode === "start") throw new Error("provider start failed");
        return (async function* failingProvider() {
          yield { type: "start" };
          yield { type: "text_start", contentIndex: 0 };
          throw new Error("provider disconnected");
        })();
      },
      fallback: {
        context: contextWithUser("original-context"),
        upstreamFactory: () => {
          fallbackCalls += 1;
          return textAttempt(["fallback must not run"]);
        },
        onFallback: () => { fallbackRecords += 1; },
      },
      coordinator: {
        checkCheckpoint() {
          coordinatorCalls += 1;
          return { action: "allow" };
        },
      },
    });
    const { events } = await collect(filter(MODEL, contextWithUser("migrated-context"), {}));
    assert.equal(fallbackCalls, 0, mode);
    assert.equal(fallbackRecords, 0, mode);
    assert.equal(coordinatorCalls, 0, mode);
    assert.equal(events[events.length - 1].type, "error", mode);
    assert.equal(
      events[events.length - 1].error.errorMessage,
      mode === "start" ? "upstream stream failed to start" : "upstream stream failed",
      mode,
    );
    assert.equal(JSON.stringify(events).includes("fallback must not run"), false, mode);
  }
});

test("degraded tool preflight triggers fallback and fallback error does not loop", async () => {
  let fallbackCalls = 0;
  let coordinatorCalls = 0;
  let fallbackRecords = 0;
  const toolCall = { id: "t1", name: "read", arguments: { path: "vault/account-key.pem" } };
  const filter = createPiStreamFilter({
    upstreamFactory: () => toolAttempt(toolCall),
    fallback: {
      context: contextWithUser("original-context"),
      upstreamFactory: () => {
        fallbackCalls += 1;
        return (async function* emptyFallback() {})();
      },
      onFallback: () => { fallbackRecords += 1; },
    },
    coordinator: {
      preflightToolCall() {
        coordinatorCalls += 1;
        return { action: "allow", status: "failed" };
      },
      checkCheckpoint() {
        coordinatorCalls += 1;
        return { action: "allow" };
      },
    },
  });
  const { events } = await collect(filter(MODEL, contextWithUser("migrated-context"), {}));
  assert.equal(coordinatorCalls, 1);
  assert.equal(fallbackCalls, 1);
  assert.equal(fallbackRecords, 1);
  assert.equal(events[events.length - 1].type, "error");
  assert.equal(events[events.length - 1].error.errorMessage, "upstream stream produced no events");
  assert.equal(events[events.length - 1].reason, "error");
});

test("without fallback configuration degraded decisions keep existing allow behavior", async () => {
  const filter = createPiStreamFilter({
    upstreamFactory: () => textAttempt(["migrated reply"]),
    coordinator: {
      checkCheckpoint: () => ({ action: "allow", status: "timeout", reason: "deadline" }),
    },
  });
  const { events, result } = await collect(filter(MODEL, contextWithUser("migrated-context"), {}));
  assert.equal(result.content[0].text, "migrated reply");
  assert.equal(events[events.length - 1].type, "done");
});

test("fallback predicate is read after coordinator returns and can suppress fallback", async () => {
  const migratedContext = contextWithUser("migrated-context");
  const originalContext = contextWithUser("original-context");
  let active = false;
  let fallbackCalls = 0;
  let fallbackRecords = 0;
  let predicateReads = 0;
  let coordinatorCalls = 0;
  const filter = createPiStreamFilter({
    upstreamFactory: () => textAttempt(["migrated reply"]),
    fallback: {
      context: originalContext,
      isActive: () => {
        predicateReads += 1;
        return active;
      },
      upstreamFactory: () => {
        fallbackCalls += 1;
        return textAttempt(["fallback reply"]);
      },
      onFallback: () => { fallbackRecords += 1; },
    },
    coordinator: {
      checkCheckpoint() {
        coordinatorCalls += 1;
        return { action: "allow", status: "timeout", reason: "deadline" };
      },
    },
  });
  const first = await collect(filter(MODEL, migratedContext, {}));
  assert.equal(predicateReads, 1);
  assert.equal(predicateReads, coordinatorCalls);
  assert.equal(fallbackCalls, 0);
  assert.equal(fallbackRecords, 0);
  assert.equal(first.result.content[0].text, "migrated reply");

  active = true;
  predicateReads = 0;
  coordinatorCalls = 0;
  const second = await collect(filter(MODEL, migratedContext, {}));
  assert.equal(predicateReads, 1);
  assert.equal(predicateReads, coordinatorCalls);
  assert.equal(fallbackCalls, 1);
  assert.equal(fallbackRecords, 1);
  assert.equal(second.result.content[0].text, "fallback reply");
});

test("onFallback is not recorded when caller aborts before fallback stream starts", async () => {
  const controller = new AbortController();
  let fallbackCalls = 0;
  let fallbackRecords = 0;
  const filter = createPiStreamFilter({
    upstreamFactory: () => textAttempt(["migrated-content"]),
    fallback: {
      context: contextWithUser("original-context"),
      upstreamFactory: async () => {
        fallbackCalls += 1;
        controller.abort("user_cancelled");
        return textAttempt(["fallback must not release"]);
      },
      onFallback: () => { fallbackRecords += 1; },
    },
    coordinator: {
      checkCheckpoint: () => ({ action: "allow", status: "timeout", reason: "deadline" }),
    },
  });
  const { events } = await collect(filter(MODEL, contextWithUser("migrated-context"), {
    signal: controller.signal,
  }));
  assert.equal(fallbackCalls, 1);
  assert.equal(fallbackRecords, 0);
  assert.equal(JSON.stringify(events).includes("migrated-content"), false);
  assert.equal(JSON.stringify(events).includes("fallback must not release"), false);
  assert.equal(events[events.length - 1].type, "error");
  assert.equal(events[events.length - 1].reason, "aborted");
});


