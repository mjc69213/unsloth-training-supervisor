// In-process trusted host proof issuer/verifier for on-demand rule migration.
//
// Security boundary:
// - Proof objects are brand-checked by WeakMap identity; JSON/env/structured
//   clones are never trusted even when every field looks valid.
// - Every proof binds host, exact source path, dedup identity, version,
//   effective scope, request id and separate request/context fingerprints.
// - Proofs expire and are single-use; successful consumption marks the
//   original object consumed so replay/cross-request/cross-session reuse fails.
// - This module is only an in-process primitive. Callers are trusted host
//   hooks; no environment variable or JSON document can issue a proof.

import { createHash, randomBytes } from "node:crypto";

export const TRUSTED_HOST_PROOF_SCHEMA_VERSION = "1.0";
export const TRUSTED_HOST_PROOF_DEFAULT_TTL_MS = 60_000;
export const TRUSTED_HOST_PROOF_MAX_TTL_MS = 5 * 60_000;

const PROOF_STORE = new WeakMap();
const BINDING_STORE = new WeakMap();

function sha256Text(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function normalizePath(value) {
  return String(value ?? "").trim().replace(/\\/gu, "/").replace(/\/+/gu, "/");
}

function normalizeScope(value) {
  if (Array.isArray(value)) {
    const items = value
      .filter((item) => typeof item === "string" && item.trim())
      .map((item) => item.trim());
    return [...new Set(items)].sort();
  }
  if (typeof value === "string") {
    const items = value.split(",").map((item) => item.trim()).filter(Boolean);
    return [...new Set(items)].sort();
  }
  return [];
}

function normalizeFingerprint(value) {
  return typeof value === "string" ? value.trim() : "";
}

function stableSerialize(value, seen = new Set()) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") {
    return JSON.stringify(value);
  }
  if (type === "undefined") return "undefined";
  if (type === "bigint") return `${value}n`;
  if (type === "function" || type === "symbol") return String(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("provider context is cyclic");
    seen.add(value);
    const out = `[${value.map((item) => stableSerialize(item, seen)).join(",")}]`;
    seen.delete(value);
    return out;
  }
  if (seen.has(value)) throw new TypeError("provider context is cyclic");
  seen.add(value);
  const keys = Object.keys(value).sort();
  const out = `{${keys.map((key) =>
    `${JSON.stringify(key)}:${stableSerialize(value[key], seen)}`).join(",")}}`;
  seen.delete(value);
  return out;
}

function extractProviderRequestText(context) {
  if (typeof context?.request === "string") return context.request;
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) return stableSerialize(message.content);
  }
  return "";
}

/**
 * Canonical fingerprint of the exact provider context object (plus optional
 * derived transform target) passed to the upstream consumer. Both issuers and
 * adapters call this helper; callers never supply a precomputed hash.
 */
export function providerContextFingerprint({
  host,
  context = null,
  target = null,
} = {}) {
  if (typeof host !== "string" || !host.trim()) {
    throw new TypeError("provider context fingerprint requires host");
  }
  const serialized = stableSerialize({
    host: host.trim(),
    context: context ?? null,
    target: target ?? null,
  });
  return `sha256:${sha256Text(serialized)}`;
}

function parseTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * Build request/context fingerprints from the exact original upstream inputs
 * for the current call. Only hashes are returned; raw text is never retained.
 */
export function createTrustedHostProofBinding({
  host,
  requestId,
  requestText = null,
  context = null,
  target = null,
  contextText = null,
} = {}) {
  if (typeof host !== "string" || !host.trim()) {
    throw new TypeError("trusted host proof binding requires host");
  }
  if (typeof requestId !== "string" || !requestId.trim()) {
    throw new TypeError("trusted host proof binding requires requestId");
  }
  const resolvedRequestText = typeof requestText === "string"
    ? requestText
    : extractProviderRequestText(context);
  let contextFingerprint;
  if (context !== null || target !== null) {
    contextFingerprint = providerContextFingerprint({ host, context, target });
  } else if (typeof contextText === "string") {
    contextFingerprint = `sha256:${sha256Text(`${host.trim()}\u0000context\u0000${requestId}\u0000${contextText}`)}`;
  } else {
    contextFingerprint = providerContextFingerprint({ host, context: null, target: null });
  }
  const binding = Object.freeze({
    schema_version: TRUSTED_HOST_PROOF_SCHEMA_VERSION,
    host: host.trim(),
    requestId,
    requestFingerprint: `sha256:${sha256Text(`${host.trim()}\u0000request\u0000${requestId}\u0000${resolvedRequestText}`)}`,
    contextFingerprint,
  });
  BINDING_STORE.set(binding, Object.freeze({
    host: binding.host,
    requestId: binding.requestId,
    requestFingerprint: binding.requestFingerprint,
    contextFingerprint: binding.contextFingerprint,
  }));
  return binding;
}

/** True only for a binding produced by the shared provider-context helper. */
export function isTrustedHostProofBinding(value) {
  return Boolean(value && typeof value === "object" && BINDING_STORE.has(value));
}

/**
 * Create an issuer for trusted in-process host hooks. `issue()` returns a
 * frozen proof object whose authority exists only in this module's WeakMap.
 */
export function createTrustedHostProofIssuer({
  host,
  now = Date.now,
  ttlMs = TRUSTED_HOST_PROOF_DEFAULT_TTL_MS,
} = {}) {
  if (typeof host !== "string" || !host.trim()) {
    throw new TypeError("trusted host proof issuer requires host");
  }
  const normalizedHost = host.trim();
  const clock = typeof now === "function" ? now : () => Number(now);
  const defaultTtl = Number.isFinite(ttlMs)
    ? Math.max(1, Math.min(Math.floor(ttlMs), TRUSTED_HOST_PROOF_MAX_TTL_MS))
    : TRUSTED_HOST_PROOF_DEFAULT_TTL_MS;

  function issue({
    sourcePath,
    dedupId,
    version,
    scope,
    binding = null,
    now: issueNow,
    ttlMs: issueTtlMs,
  } = {}) {
    if (typeof sourcePath !== "string" || !sourcePath.trim()) {
      throw new TypeError("trusted host proof requires sourcePath");
    }
    if (typeof dedupId !== "string" || !dedupId.trim()) {
      throw new TypeError("trusted host proof requires dedupId");
    }
    if (typeof version !== "string" || !version.trim()) {
      throw new TypeError("trusted host proof requires version");
    }
    const normalizedScope = normalizeScope(scope);
    if (normalizedScope.length === 0) {
      throw new TypeError("trusted host proof requires scope");
    }
    const storedBinding = binding && BINDING_STORE.get(binding);
    if (!storedBinding) {
      throw new TypeError("trusted host proof requires trusted binding");
    }
    if (storedBinding.host !== normalizedHost) {
      throw new TypeError("trusted host proof binding host mismatch");
    }
    const resolvedRequestId = storedBinding.requestId;
    const resolvedRequestFp = storedBinding.requestFingerprint;
    const resolvedContextFp = storedBinding.contextFingerprint;
    if (typeof resolvedRequestId !== "string" || !resolvedRequestId.trim()) {
      throw new TypeError("trusted host proof requires requestId");
    }
    if (!normalizeFingerprint(resolvedRequestFp) || !normalizeFingerprint(resolvedContextFp)) {
      throw new TypeError("trusted host proof requires request and context fingerprints");
    }
    const issuedMs = parseTime(issueNow ?? clock());
    if (!Number.isFinite(issuedMs)) throw new TypeError("trusted host proof requires finite time");
    const requestedTtl = Number.isFinite(issueTtlMs) ? Math.floor(issueTtlMs) : defaultTtl;
    const ttl = Math.max(1, Math.min(requestedTtl, TRUSTED_HOST_PROOF_MAX_TTL_MS));
    const expiresMs = issuedMs + ttl;
    const nonce = randomBytes(16).toString("hex");
    const claims = Object.freeze({
      schema_version: TRUSTED_HOST_PROOF_SCHEMA_VERSION,
      host: normalizedHost,
      sourcePath: normalizePath(sourcePath),
      dedupId: dedupId.trim(),
      version: version.trim(),
      scope: Object.freeze(normalizedScope),
      requestId: resolvedRequestId.trim(),
      requestFingerprint: normalizeFingerprint(resolvedRequestFp),
      contextFingerprint: normalizeFingerprint(resolvedContextFp),
      issuedAt: new Date(issuedMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
      nonce,
      executionId: `trusted-${nonce.slice(0, 24)}`,
      status: "healthy",
      chain: "semantic_tsr",
      evidenceKind: "trusted_host",
    });
    const proof = Object.freeze({ ...claims });
    PROOF_STORE.set(proof, { claims, consumed: false });
    return proof;
  }

  return Object.freeze({ host: normalizedHost, issue });
}

/** True only for a live proof object created by an in-process issuer. */
export function isTrustedHostProof(value) {
  return Boolean(value && typeof value === "object" && PROOF_STORE.has(value));
}

/**
 * Verify exact binding + expiry and consume the proof atomically. `requestId`,
 * `requestFingerprint`, `contextFingerprint` and `host` are mandatory so a
 * proof can never be consumed without binding it to the current call.
 */
export function consumeTrustedHostProof(proof, expectation = {}) {
  if (!proof || typeof proof !== "object") return { ok: false, reason: "proof_invalid" };
  const record = PROOF_STORE.get(proof);
  if (!record) return { ok: false, reason: "proof_invalid" };
  if (record.consumed) return { ok: false, reason: "proof_consumed" };
  const claims = record.claims;
  if (!expectation || typeof expectation !== "object") {
    return { ok: false, reason: "proof_expectation_invalid" };
  }
  const host = typeof expectation.host === "string" ? expectation.host.trim() : "";
  const requestId = typeof expectation.requestId === "string" ? expectation.requestId.trim() : "";
  const requestFp = normalizeFingerprint(expectation.requestFingerprint);
  const contextFp = normalizeFingerprint(expectation.contextFingerprint);
  if (!host || !requestId || !requestFp || !contextFp) {
    return { ok: false, reason: "proof_expectation_invalid" };
  }
  if (claims.host !== host) return { ok: false, reason: "proof_host_mismatch" };
  if (claims.requestId !== requestId) return { ok: false, reason: "proof_request_mismatch" };
  if (claims.requestFingerprint !== requestFp) {
    return { ok: false, reason: "proof_request_fingerprint_mismatch" };
  }
  if (claims.contextFingerprint !== contextFp) {
    return { ok: false, reason: "proof_context_fingerprint_mismatch" };
  }
  if (expectation.sourcePath !== undefined &&
      claims.sourcePath !== normalizePath(expectation.sourcePath)) {
    return { ok: false, reason: "proof_source_path_mismatch" };
  }
  if (expectation.dedupId !== undefined &&
      claims.dedupId !== String(expectation.dedupId ?? "").trim()) {
    return { ok: false, reason: "proof_dedup_mismatch" };
  }
  if (expectation.version !== undefined &&
      claims.version !== String(expectation.version ?? "").trim()) {
    return { ok: false, reason: "proof_version_mismatch" };
  }
  if (expectation.scope !== undefined) {
    const expectedScope = normalizeScope(expectation.scope);
    if (expectedScope.length !== claims.scope.length ||
        expectedScope.some((scope, index) => scope !== claims.scope[index])) {
      return { ok: false, reason: "proof_scope_mismatch" };
    }
  }
  const nowValue = expectation.now === undefined ? Date.now() : parseTime(expectation.now);
  const issuedMs = parseTime(claims.issuedAt);
  const expiresMs = parseTime(claims.expiresAt);
  if (!Number.isFinite(nowValue) || !Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
    return { ok: false, reason: "proof_time_invalid" };
  }
  if (nowValue < issuedMs) return { ok: false, reason: "proof_not_yet_valid" };
  if (nowValue >= expiresMs) return { ok: false, reason: "proof_expired" };
  record.consumed = true;
  return {
    ok: true,
    proof: Object.freeze({
      ...claims,
      scope: Object.freeze([...claims.scope]),
    }),
  };
}
