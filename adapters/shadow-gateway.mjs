// Shadow gateway transport. Owns ONLY the HTTP round-trip from a caller to a
// fixed loopback Magpie gateway route. No training, no download, no config
// edit, no host wiring, no fallback, no retry. The caller (deep-supervisor /
// host gate) owns prompt content, routing decision, and authorization.
//
// Constraints (prior live evidence + repo rules):
//   - Fixed loopback endpoint http://127.0.0.1:3425/v1/chat/completions and
//     fixed Magpie group `group/drc-local-supervisor`. No group/baseUrl/
//     endpoint switches; DI only for fetch (and a tiny test timeout / config
//     reader).
//   - Explicit `reasoning_effort: "none"` and `response_format: json_object`.
//   - Enforce Ollama identity on the parsed body
//     (`system_fingerprint === "fp_ollama"`) and echo `model === group`.
//   - Bearer token from MAGPIE_GATEWAY_KEY only; never logged, never returned.
//   - Bounded timeout + bounded output bytes; timer and caller abort live
//     through the whole fetch+read lifecycle under ONE outer finally.
//
// Limitations (explicit, not a security claim):
//   - Stock Magpie cannot guarantee a per-request config-revision lock from
//     this transport. We re-validate providers.json on every dispatch as a
//     static drift guard (singleton local member under the Ollama provider's
//     loopback chat origin, optional account-origin override if present) and
//     honor an `X-Magpie-Model` response header when present. Out-of-band
//     gateway reconfiguration is NOT atomically proven.
//   - We never send raw prompts, rule text, or file contents. The host must
//     send only declassified categorical facts; this module re-sends whatever
//     messages it is given verbatim.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const FIXED_GROUP = "group/drc-local-supervisor";
const FIXED_ENDPOINT = "http://127.0.0.1:3425/v1/chat/completions";
const OLLAMA_FINGERPRINT = "fp_ollama";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TOKENS = 768;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const PROVIDERS_PATH = join(homedir(), ".config", "magpie", "providers.json");

export class ShadowGatewayError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "ShadowGatewayError";
    this.code = code;
  }
}

function readEnvKey() {
  const value = process.env.MAGPIE_GATEWAY_KEY;
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed.length === 0 ? null : trimmed;
}

function isLoopbackUrl(url) {
  const host = url.hostname.toLowerCase();
  return (host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost")
    && !url.username && !url.password;
}

// Parse a Magpie group member token. Grammar observed in providers.json:
//   "ollama/<model>[:<tag>][:<reasoning-selector>]"
// where <reasoning-selector> is the trailing :none / :low / :medium / :high
// token Magpie appends to pick reasoning_effort mode. We accept the bare
// model OR ":none" explicitly; any other selector (:low, :medium, :high, …)
// is rejected by the caller because this transport hard-codes
// reasoning_effort=none on the wire.
const REASONING_SELECTORS = new Set(["none", "low", "medium", "high"]);
function parseMember(token) {
  if (typeof token !== "string" || !token.startsWith("ollama/")) return null;
  const rest = token.slice("ollama/".length);
  if (rest.length === 0) return null;
  let reasoningSelector = null;
  let model = rest;
  // Find a trailing :<word> suffix that is a known reasoning selector.
  const suffixIdx = rest.lastIndexOf(":");
  if (suffixIdx > 0) {
    const candidate = rest.slice(suffixIdx + 1);
    if (REASONING_SELECTORS.has(candidate)) {
      reasoningSelector = candidate;
      model = rest.slice(0, suffixIdx);
    }
  }
  if (model.length === 0) return null;
  return { model, reasoningSelector };
}

// Per-dispatch static drift guard. Async so a slow disk never blocks the
// caller synchronously. Any structural surprise -> preflight_failed; no
// fallback, no key reads.
async function runPreflight(readConfig) {
  let doc;
  try {
    doc = JSON.parse(await readConfig());
  } catch (cause) {
    throw new ShadowGatewayError("preflight_failed", "magpie providers.json unreadable");
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new ShadowGatewayError("preflight_failed", "magpie providers.json schema unexpected");
  }
  const group = Array.isArray(doc.groups)
    ? doc.groups.find((entry) => entry && entry.id === "drc-local-supervisor")
    : undefined;
  if (!group || !Array.isArray(group.members) || group.members.length !== 1) {
    throw new ShadowGatewayError("preflight_failed", "drc-local-supervisor group singleton member missing");
  }
  const parsed = parseMember(group.members[0]);
  if (!parsed) {
    throw new ShadowGatewayError("preflight_failed", "drc-local-supervisor member is not an ollama model");
  }
  // We force reasoning_effort=none on the wire; accept the :none selector OR
  // the bare model tag, but reject other selectors (e.g. :low).
  if (parsed.reasoningSelector !== null && parsed.reasoningSelector !== "none") {
    throw new ShadowGatewayError("preflight_failed", "drc-local-supervisor member has a non-none selector");
  }
  const provider = Array.isArray(doc.providers)
    ? doc.providers.find((entry) => entry && entry.id === "ollama")
    : undefined;
  if (!provider || typeof provider.chat !== "string") {
    throw new ShadowGatewayError("preflight_failed", "ollama provider missing chat origin");
  }
  // Account origin override (observed shape: providers[].chat is a string;
  // account-scoped overrides, if present as provider.accounts[*].chat, must
  // also be loopback). We only inspect chat at the provider root; any account
  // entry carrying a non-loopback chat causes failure.
  let chatUrl;
  try {
    chatUrl = new URL(provider.chat);
  } catch {
    throw new ShadowGatewayError("preflight_failed", "ollama chat origin not a URL");
  }
  if (!isLoopbackUrl(chatUrl)) {
    throw new ShadowGatewayError("preflight_failed", "ollama chat origin is not loopback");
  }
  if (Array.isArray(provider.accounts)) {
    for (const acct of provider.accounts) {
      if (!acct || typeof acct.chat !== "string") continue;
      let url;
      try { url = new URL(acct.chat); } catch {
        throw new ShadowGatewayError("preflight_failed", "ollama account chat origin not a URL");
      }
      if (!isLoopbackUrl(url)) {
        throw new ShadowGatewayError("preflight_failed", "ollama account chat origin is not loopback");
      }
    }
  }
  if (!Array.isArray(provider.models) || !provider.models.includes(parsed.model)) {
    throw new ShadowGatewayError("preflight_failed", "singleton model not listed under ollama provider");
  }
  return { member: group.members[0], model: parsed.model };
}

async function readBoundedStream(reader, maxBytes) {
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength) {
      total += value.byteLength;
      if (total > maxBytes) {
        // Do NOT await reader.cancel(); the adapter's outer finally will
        // tear down the AbortController, and real fetch will then error the
        // stream. Awaiting cancel here can itself hang on a stalled peer.
        reader.cancel().catch(() => { /* swallow */ });
        throw new ShadowGatewayError("response_too_large", "gateway response body exceeds bound");
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

function assertIdentity(body, expectedGroup, expectedMember, headerModel) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ShadowGatewayError("invalid_response", "gateway returned a non-object body");
  }
  if (body.system_fingerprint !== OLLAMA_FINGERPRINT) {
    throw new ShadowGatewayError("identity_mismatch", "gateway response does not identify Ollama");
  }
  if (typeof body.model !== "string" || body.model !== expectedGroup) {
    throw new ShadowGatewayError("identity_mismatch", "gateway response did not echo the requested group");
  }
  if (typeof headerModel === "string" && headerModel.length > 0 && headerModel !== expectedMember) {
    throw new ShadowGatewayError("identity_mismatch", "gateway routed model drift vs preflight singleton");
  }
  const choice = body.choices && body.choices[0];
  const content = choice?.message?.content;
  if (typeof content !== "string" || content.length === 0) {
    throw new ShadowGatewayError("invalid_response", "gateway response has no assistant content");
  }
  return content;
}

/**
 * Build a shadow-gateway request function compatible with deep-supervisor's
 * `request({ group, messages, signal })` contract.
 *
 * Options (DI only; no route override):
 *   - fetch: injectable fetch for tests (default global fetch).
 *   - readConfig: async config reader (default reads providers.json).
 *   - timeoutMs: per-request hard ceiling (default 30_000 ms).
 *   - maxTokens: cap on generated tokens (default 768).
 *   - maxBodyBytes: cap on raw response bytes (default 64 KiB).
 *
 * Returns an async `request({ group, messages, signal })` that resolves to a
 * string of assistant content, or throws ShadowGatewayError.
 */
export function createShadowGateway(options = {}) {
  const apiKey = readEnvKey();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  const maxTokens = Number.isFinite(options.maxTokens) && options.maxTokens > 0
    ? Math.floor(options.maxTokens)
    : DEFAULT_MAX_TOKENS;
  const maxBodyBytes = Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
    ? Math.floor(options.maxBodyBytes)
    : DEFAULT_MAX_BODY_BYTES;
  const fetchImpl = typeof options.fetch === "function" ? options.fetch : fetch;
  const readConfig = typeof options.readConfig === "function"
    ? options.readConfig
    : async () => readFile(PROVIDERS_PATH, "utf8");

  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  return async function request({ group: callerGroup, messages, signal, responseSchema } = {}) {
    if (callerGroup !== undefined && callerGroup !== FIXED_GROUP) {
      throw new ShadowGatewayError("group_mismatch", "shadow gateway group drift is not allowed");
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new ShadowGatewayError("invalid_request", "shadow gateway requires a non-empty messages array");
    }
    if (signal?.aborted) {
      throw new ShadowGatewayError("aborted", "shadow gateway aborted before dispatch");
    }

    // Per-dispatch static drift guard.
    const pf = await runPreflight(readConfig);

    // Recheck: parent signal may have fired while we awaited disk I/O.
    if (signal?.aborted) {
      throw new ShadowGatewayError("aborted", "shadow gateway aborted during preflight");
    }

    const controller = new AbortController();
    const onParentAbort = () => controller.abort(signal?.reason);
    if (signal) signal.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new ShadowGatewayError("timeout", "shadow gateway timed out")),
      timeoutMs,
    );

    let response;
    let raw;
    try {
      try {
        response = await fetchImpl(FIXED_ENDPOINT, {
          method: "POST",
          redirect: "error",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model: FIXED_GROUP,
            messages,
            max_tokens: maxTokens,
            temperature: 0,
            stream: false,
            reasoning_effort: "none",
            response_format: responseSchema === undefined ||
              responseSchema === null || responseSchema === false
              ? { type: "json_object" }
              : {
                type: "json_schema",
                json_schema: {
                  name: "supervisor_compact_review",
                  strict: true,
                  schema: responseSchema,
                },
              },
          }),
        });
      } catch (error) {
        if (error instanceof ShadowGatewayError) throw error;
        if (error?.name === "AbortError" || controller.signal.aborted) {
          const reason = controller.signal.reason;
          if (reason instanceof ShadowGatewayError) throw reason;
          throw new ShadowGatewayError("aborted", "shadow gateway aborted");
        }
        throw new ShadowGatewayError("transport_error", "shadow gateway transport failed");
      }

      if (!response.ok) {
        // Cancel the body (non-blocking) so the socket can be reclaimed.
        if (response.body) response.body.cancel().catch(() => { /* swallow */ });
        throw new ShadowGatewayError("http_status", `shadow gateway HTTP ${response.status}`);
      }
      if (!response.body || typeof response.body.getReader !== "function") {
        throw new ShadowGatewayError("invalid_response", "gateway response has no readable body");
      }
      try {
        raw = await readBoundedStream(response.body.getReader(), maxBodyBytes);
      } catch (error) {
        if (error instanceof ShadowGatewayError) throw error;
        if (error?.name === "AbortError" || controller.signal.aborted) {
          const reason = controller.signal.reason;
          if (reason instanceof ShadowGatewayError) throw reason;
          throw new ShadowGatewayError("aborted", "shadow gateway aborted during body read");
        }
        throw new ShadowGatewayError("invalid_response", "shadow gateway response unreadable");
      }
    } finally {
      // One outer finally: any exit path (success, fetch throw, http_status,
      // stream error, timeout abort, parent abort) releases timer + listener.
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onParentAbort);
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new ShadowGatewayError("invalid_response", "shadow gateway returned non-JSON");
    }
    const headerModel = typeof response.headers?.get === "function"
      ? response.headers.get("x-magpie-model")
      : null;
    return assertIdentity(body, FIXED_GROUP, pf.member, headerModel);
  };
}

export const shadowGatewayContract = Object.freeze({
  group: FIXED_GROUP,
  endpoint: FIXED_ENDPOINT,
  ollamaFingerprint: OLLAMA_FINGERPRINT,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxTokens: DEFAULT_MAX_TOKENS,
  maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  providersPath: PROVIDERS_PATH,
});
