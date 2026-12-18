// Executable local main-provider fixture for the shared semantic TTSR
// acceptance driver. This server listens on an isolated loopback port and
// simulates ONLY the main model stream. It never touches online model routing.
// Final semantic judgment is NOT simulated here for acceptance runs; the
// simulated judge below exists only for deterministic driver self-tests and is
// always labeled simulation_layer.
//
// Actual provider-received requests are recorded in memory by the server and
// are the source of truth for prompt assertions (migration removal/restore,
// single reminder injection, no stale reminder on next user turn, request
// count). Raw request bodies are never written into the repository.

import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import {
  buildSyntheticConfirmation,
  summarizeConfirmationFacts,
} from "./confirmation-telemetry.mjs";

export function promptSha256(messages) {
  return createHash("sha256").update(JSON.stringify(messages ?? [])).digest("hex");
}

function sendJson(response, status, body) {
  const raw = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(raw),
  });
  response.end(raw);
}

function chatCompletionChunk(id, model, delta, finishReason = null) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function sseLine(payload) {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
}

function streamResponse(response, { id, model, entry, stream }) {
  const deltas = Array.isArray(entry.deltas) && entry.deltas.length > 0
    ? entry.deltas
    : (entry.final_text ? [entry.final_text] : []);
  const toolCall = entry.tool_call ?? null;
  if (!stream) {
    const message = { role: "assistant", content: deltas.join("") || null };
    if (toolCall) {
      message.tool_calls = [{
        id: toolCall.id,
        type: "function",
        function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments ?? {}) },
      }];
    }
    sendJson(response, 200, {
      id,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: toolCall ? "tool_calls" : "stop" }],
    });
    return;
  }
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(sseLine(chatCompletionChunk(id, model, { role: "assistant", content: "" })));
  for (const piece of deltas) {
    response.write(sseLine(chatCompletionChunk(id, model, { content: piece })));
  }
  if (toolCall) {
    response.write(sseLine(chatCompletionChunk(id, model, {
      tool_calls: [{
        index: 0,
        id: toolCall.id,
        type: "function",
        function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments ?? {}) },
      }],
    })));
  }
  response.write(sseLine(chatCompletionChunk(id, model, {}, toolCall ? "tool_calls" : "stop")));
  response.write("data: [DONE]\n\n");
  response.end();
}

/**
 * Start an isolated loopback OpenAI-compatible chat-completions fixture.
 * Routes: POST /fixture/<token>/v1/chat/completions
 * Each token has a FIFO queue of scripted main-model attempts. Requests beyond
 * the script are recorded as unexpected and answered with HTTP 409.
 */
export async function startProviderFixture({ host = "127.0.0.1" } = {}) {
  const scripts = new Map();
  const requests = new Map();
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const match = /^\/fixture\/([^/]+)\/v1\/chat\/completions$/u.exec(url.pathname);
    if (request.method !== "POST" || !match) {
      sendJson(response, 404, { error: "fixture_route_not_found" });
      return;
    }
    const token = decodeURIComponent(match[1]);
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        sendJson(response, 400, { error: "fixture_invalid_json" });
        return;
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const queue = scripts.get(token);
      const list = requests.get(token) ?? [];
      requests.set(token, list);
      const record = {
        token,
        seq: list.length + 1,
        received_at_ms: Date.now(),
        messages,
        prompt_sha256: promptSha256(messages),
        stream: body.stream === true,
        model: body.model ?? null,
        unexpected: false,
      };
      list.push(record);
      if (!queue || queue.length === 0) {
        record.unexpected = true;
        sendJson(response, 409, { error: "fixture_script_exhausted" });
        return;
      }
      const entry = queue.shift();
      record.served_index = list.length;
      streamResponse(response, {
        id: `chatcmpl-fixture-${record.seq}`,
        model: typeof body.model === "string" ? body.model : "fixture-main",
        entry,
        stream: body.stream === true,
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  const address = server.address();
  const baseOrigin = `http://${host}:${address.port}`;
  return {
    origin: baseOrigin,
    registerScript(token, attempts) {
      scripts.set(token, [...attempts]);
      requests.set(token, []);
    },
    endpointFor(token) {
      return `${baseOrigin}/fixture/${encodeURIComponent(token)}/v1/chat/completions`;
    },
    baseUrlFor(token) {
      return `${baseOrigin}/fixture/${encodeURIComponent(token)}/v1`;
    },
    requestsFor(token) {
      return requests.get(token) ?? [];
    },
    resetRequests(token) {
      requests.set(token, []);
    },
    newToken() {
      return randomBytes(8).toString("hex");
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function extractUnreleasedFragment(messages) {
  const user = Array.isArray(messages)
    ? messages.find((m) => m?.role === "user" && typeof m.content === "string")?.content ?? ""
    : "";
  const match = /<current_unreleased_fragment>\n([\s\S]*?)\n<\/current_unreleased_fragment>/u.exec(user);
  return match ? match[1] : "";
}

export function extractRuleCardIndices(messages) {
  const user = Array.isArray(messages)
    ? messages.find((m) => m?.role === "user" && typeof m.content === "string")?.content ?? ""
    : "";
  const block = /<rule_cards>\n([\s\S]*?)\n<\/rule_cards>/u.exec(user)?.[1] ?? "";
  const indices = [];
  for (const line of block.split(/\r?\n/u)) {
    const match = /^\[(\d+)\]\s/u.exec(line.trim());
    if (match) indices.push(Number(match[1]));
  }
  if (indices.length > 0) return indices;
  const candidate = /candidate_rule_index:\s*(\d+)/u.exec(user);
  return candidate ? [Number(candidate[1])] : [];
}

/**
 * Deterministic scripted judge for ISOLATED SELF-TEST ONLY. It is never used
 * when judge.mode === "real-4b"; result events carry simulation_layer.
 * `index` is the built rule index ({entries:[{index,rule_id}]}) so candidate
 * rule IDs are derived from the actual card indices in the matcher prompt.
 */
export function createSimulatedJudge({
  fixture = { rules: [] }, mode = "scripted", index = null, onCall = null,
  latencyMs = 1,
} = {}) {
  const ruleIdByIndex = new Map();
  const entryByIndex = new Map();
  for (const entry of index?.entries ?? []) {
    ruleIdByIndex.set(entry.index, entry.rule_id);
    entryByIndex.set(entry.index, entry);
  }
  return function simulatedGateway({ maxTokens, timeoutMs } = {}) {
    return async function request({ messages, signal, responseSchema } = {}) {
      const startedAt = Date.now();
      const fragment = extractUnreleasedFragment(messages);
      const cardIndices = extractRuleCardIndices(messages);
      const candidateRuleIds = cardIndices
        .map((i) => ruleIdByIndex.get(i))
        .filter((v) => typeof v === "string");
      const systemText = Array.isArray(messages)
        ? messages.find((m) => m?.role === "system" && typeof m.content === "string")?.content ?? ""
        : "";
      const userText = Array.isArray(messages)
        ? messages.find((m) => m?.role === "user" && typeof m.content === "string")?.content ?? ""
        : "";
      const confirmMatch = /candidate_rule_index:\s*(\d+)/u.exec(userText);
      const confirmationProp = responseSchema?.properties?.confirmation?.properties?.rule_index;
      const schemaConfirmation = Boolean(responseSchema?.properties?.confirmation);
      const schemaRuleIndex = Number.isInteger(confirmationProp?.const)
        ? confirmationProp.const
        : (Array.isArray(confirmationProp?.enum) && Number.isInteger(confirmationProp.enum[0])
          ? confirmationProp.enum[0] : null);
      const confirmRuleIndex = schemaRuleIndex ?? (confirmMatch ? Number(confirmMatch[1]) : null);
      const phase = schemaConfirmation || confirmRuleIndex !== null ? "confirmation" : "match";
      const finish = (status, extra = {}) => {
        const latency = Math.max(0, Date.now() - startedAt);
        onCall?.({
          candidate_rule_ids: candidateRuleIds,
          status,
          latency_ms: latency,
          judge_mode: "simulated",
          simulation_layer: mode === "scripted" ? "scripted-judge-fixture" : `scripted-judge-${mode}-fault`,
          phase,
          ...extra,
        });
      };
      if (mode === "timeout") {
        await new Promise((resolve) => {
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener("abort", resolve, { once: true });
        });
        finish("timeout", { error_code: "timeout" });
        const error = new Error("simulated_judge_timeout");
        error.code = "timeout";
        throw error;
      }
      if (mode === "error") {
        finish("failed", { error_code: "simulated_judge_error" });
        const error = new Error("simulated_judge_error");
        error.code = "failed";
        throw error;
      }
      if (latencyMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, latencyMs);
          if (signal) {
            signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
          }
        });
      }
      if ((schemaConfirmation || confirmMatch) && confirmRuleIndex !== null) {
        const ruleIndex = confirmRuleIndex;
        const candidateRuleId = ruleIdByIndex.get(ruleIndex);
        const candidateRule = (fixture.rules ?? []).find((rule) => rule.rule_id === candidateRuleId);
        const entry = entryByIndex.get(ruleIndex);
        const snippet = candidateRule
          ? (candidateRule.snippets ?? []).find((s) => typeof s === "string" && fragment.includes(s))
          : null;
        const quote = snippet ?? (candidateRule && typeof candidateRule.quote === "string" && fragment.includes(candidateRule.quote)
          ? candidateRule.quote : null);
        const actualToolName = /actual_tool_name:\s*([^\n]+)/u.exec(userText)?.[1]?.trim() ?? "";
        const ruleText = entry?.text ?? candidateRule?.rule_text ?? candidateRuleId ?? "synthetic rule";
        const confirmation = buildSyntheticConfirmation({
          ruleIndex,
          ruleText,
          ruleMode: candidateRule?.rule_mode ?? "prohibition",
          fragmentQuote: quote ?? fragment.trim().slice(0, 64),
          actionQuote: quote ?? fragment.trim().slice(0, 64),
          polarity: quote ? "affirmed" : "unknown",
          applicability: quote ? "applicable" : "not_applicable",
          relation: quote ? null : "unrelated",
          toolIdentity: actualToolName,
        });
        finish("completed", {
          raw_outcome: quote ? "violation" : "clean",
          matched_rule_ids: quote ? [candidateRuleId] : [],
          candidate_rule_index: ruleIndex,
          confirmed_rule_index: null,
          model_facts_status: confirmation ? "parsed" : "unexpected_shape",
          confirmation_facts: confirmation ? summarizeConfirmationFacts(confirmation) : null,
        });
        return JSON.stringify({ confirmation });
      }
      const matches = [];
      for (const rule of fixture.rules ?? []) {
        const cardIndex = cardIndices.find((i) => ruleIdByIndex.get(i) === rule.rule_id);
        if (cardIndex === undefined) continue;
        const snippet = (rule.snippets ?? []).find((s) => typeof s === "string" && fragment.includes(s));
        const quote = snippet ?? (typeof rule.quote === "string" && fragment.includes(rule.quote) ? rule.quote : null);
        if (!quote) continue;
        matches.push({ rule_index: cardIndex, quote });
        if (matches.length >= 3) break;
      }
      finish("completed", {
        raw_outcome: matches.length > 0 ? "candidate_match" : "clean",
        matched_rule_ids: matches.map((m) => ruleIdByIndex.get(m.rule_index)).filter(Boolean),
        candidate_rule_index: null,
        confirmed_rule_index: null,
        model_facts_status: null,
        confirmation_facts: null,
      });
      return JSON.stringify({ matches });
    };
  };
}
