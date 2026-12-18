import test from "node:test";
import assert from "node:assert/strict";
import { createPiStreamFilter } from "../adapters/pi-stream-filter.mjs";
import { createOmpSessionStreamHook } from "../adapters/omp-session-stream.mjs";
import { createSemanticStreamCoordinator } from "../adapters/semantic-stream-coordinator.mjs";
import { createOmpStreamFilter, extractContextFilesFromSystemPrompt } from "../adapters/omp-stream-filter.mjs";
import { buildIndexFromHostSnapshot } from "../src/semantic-rule-matcher.mjs";
import { createTrustedRuleContractRegistry } from "../src/rule-contracts.mjs";

const MODEL = Object.freeze({ id: "fixture-model", provider: "fixture", api: "openai-completions" });
const USER_TEXT = "请总结这次工作。";
const VIOLATING_TEXT = "太棒了，真为你高兴！";
const SAFE_TEXT = "已处理，后续按流程执行。";
const SYSTEM_PROMPT = [
  "prefix",
  "<repo-rules>",
  "<file path=\"AGENTS.md\">",
  "# OMP test rules",
  "- 禁止庆祝或祝贺。",
  "- 禁止泄露密码。",
  "</file>",
  "</repo-rules>",
].join("\n");

function baseMessage() {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "fixture",
    model: "fixture-model",
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

function textStream(text) {
  const partial = baseMessage();
  return (async function* generate() {
    partial.content = [];
    yield { type: "start", partial };
    partial.content = [{ type: "text", text: "" }];
    yield { type: "text_start", contentIndex: 0, partial };
    partial.content[0].text = text;
    yield { type: "text_delta", contentIndex: 0, delta: text, partial };
    yield { type: "text_end", contentIndex: 0, content: text, partial };
    yield { type: "done", reason: "stop", partial, message: partial };
  })();
}

function trustedContractsForSystemPrompt() {
  const contextFiles = extractContextFilesFromSystemPrompt(SYSTEM_PROMPT);
  const { index } = buildIndexFromHostSnapshot({ host: "omp", cwd: ".", contextFiles });
  return createTrustedRuleContractRegistry(index.entries.map((entry) => ({
    source: entry.source,
    rule_id: entry.rule_id,
    text_hash: entry.text_hash,
    rule_version: entry.version ?? null,
    scopes: ["text", "thinking", "tool"],
    evaluate: (facts) => (entry.text.includes("庆祝") && facts.text.includes(VIOLATING_TEXT)
      ? { status: "match", quote: VIOLATING_TEXT, occurrence: 1 }
      : { status: "no_match" }),
  })));
}

function fakeGatewayFactory(counter) {
  return () => async ({ messages, responseSchema }) => {
    counter.modelCalls += 1;
    const text = messages.map((message) => String(message.content ?? "")).join("\n");
    if (!responseSchema?.properties?.matches) {
      throw new Error("unexpected semantic gateway schema");
    }
    if (!text.includes(VIOLATING_TEXT)) return JSON.stringify({ matches: [] });
    const line = text.split("\n").find((item) => item.includes("禁止庆祝或祝贺"));
    const card = line ? /^\[(\d+)\]/u.exec(line) : null;
    assert.ok(card, "stage A prompt must contain the celebration rule card");
    return JSON.stringify({
      matches: [{ rule_index: Number(card[1]), quote: VIOLATING_TEXT }],
    });
  };
}

async function makeHook({ counter }) {
  const logs = [];
  const coordinator = createSemanticStreamCoordinator({
    host: "omp",
    cwd: ".",
    ruleContracts: trustedContractsForSystemPrompt(),
    memoryCatalogProvider: async () => null,
    gatewayFactory: fakeGatewayFactory(counter),
    budgetMs: 5000,
    log(event, fields = {}) {
      logs.push({ event, ...fields });
    },
  });
  const hook = createOmpSessionStreamHook({
    createStreamFilter: createPiStreamFilter,
    coordinator,
    cwd: ".",
    log(event, fields = {}) {
      logs.push({ event, ...fields });
    },
  });
  return { hook, coordinator, logs };
}

test("real coordinator + carrier retry injects only the hit rule reminder into the retry request", async () => {
  const counter = { modelCalls: 0, upstreamCalls: 0 };
  const { hook, logs } = await makeHook({ counter });
  const upstreamContexts = [];
  const events = [];
  const context = {
    messages: [{ role: "user", content: USER_TEXT, timestamp: 1 }],
    systemPrompt: SYSTEM_PROMPT,
  };
  const streamPromise = hook.wrap({
    model: MODEL,
    context,
    options: {},
    upstreamFactory: (model, attemptContext) => {
      counter.upstreamCalls += 1;
      upstreamContexts.push(attemptContext);
      return counter.upstreamCalls === 1 ? textStream(VIOLATING_TEXT) : textStream(SAFE_TEXT);
    },
  });
  const stream = await streamPromise;
  for await (const event of stream) events.push(event);

  assert.equal(counter.upstreamCalls, 2, JSON.stringify(logs));
  assert.equal(counter.modelCalls, 2, "first attempt needs one candidate check; retry needs one clean check");
  assert.equal(upstreamContexts.length, 2);
  assert.equal(upstreamContexts[0].messages.length, 1);
  assert.equal(upstreamContexts[1].messages.length, 2);
  const retryReminder = upstreamContexts[1].messages.at(-1);
  assert.equal(retryReminder.role, "user");
  assert.match(retryReminder.content, /^命中规则/u);
  assert.match(retryReminder.content, /禁止庆祝或祝贺/u);
  assert.doesNotMatch(retryReminder.content, /禁止泄露密码/u);
  const released = JSON.stringify(events);
  assert.equal(released.includes(VIOLATING_TEXT), false);
  assert.equal(released.includes("命中规则"), false);
  assert.equal(released.includes(SAFE_TEXT), true);
});

test("real coordinator stop path makes at most one retry and never calls the upstream a third time", async () => {
  const counter = { modelCalls: 0, upstreamCalls: 0 };
  const { hook, logs } = await makeHook({ counter });
  const upstreamContexts = [];
  const events = [];
  const context = {
    messages: [{ role: "user", content: USER_TEXT, timestamp: 1 }],
    systemPrompt: SYSTEM_PROMPT,
  };
  const stream = await hook.wrap({
    model: MODEL,
    context,
    options: {},
    upstreamFactory: (model, attemptContext) => {
      counter.upstreamCalls += 1;
      upstreamContexts.push(attemptContext);
      return textStream(VIOLATING_TEXT);
    },
  });
  for await (const event of stream) events.push(event);

  assert.equal(counter.upstreamCalls, 2, JSON.stringify(logs));
  assert.equal(counter.modelCalls, 2, "same violating text across attempts must be verified again before stop");
  assert.equal(events.some((event) => event.type === "error"), true);
  assert.equal(events.some((event) => event.type === "done"), false);
  const retryReminder = upstreamContexts[1].messages.at(-1);
  assert.match(retryReminder.content, /禁止庆祝或祝贺/u);
  assert.doesNotMatch(retryReminder.content, /禁止泄露密码/u);
  const released = JSON.stringify(events);
  assert.equal(released.includes(VIOLATING_TEXT), false);
  assert.equal(released.includes("命中规则"), false);
});

test("OMP filter passes the original user request to the coordinator on retry", async () => {
  const seen = [];
  const filter = createOmpStreamFilter({
    createStreamFilter: createPiStreamFilter,
    upstreamFactory: () => textStream("ok"),
    coordinator: {
      checkCheckpoint(input) {
        seen.push(input.request);
        return { action: "allow" };
      },
    },
  });
  const context = {
    messages: [
      { role: "user", content: "原始用户请求", timestamp: 1 },
      { role: "assistant", content: "partial", timestamp: 2 },
    ],
  };
  for await (const _event of filter(MODEL, context, {})) {
    /* consume */
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0], "原始用户请求");
});
