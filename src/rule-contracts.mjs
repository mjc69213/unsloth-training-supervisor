// Trusted rule-contract registry for deterministic semantic verification.
//
// Contracts are executable rule definitions supplied by a trusted host
// constructor through an explicit matcher option. Nothing in a host snapshot,
// rule text, model response, or snapshot metadata can create or grant a
// contract. Each contract is bound to the exact rule source, id, text hash,
// optional rule version, and effective scope set it was authored for.
//
// A contract evaluator receives only the current actual facts and the bound
// rule identity. It never receives rule prose to reinterpret and returns a
// reviewable span claim (`match` with quote/occurrence) or a safe
// no_match/unknown result. The matcher independently validates the returned
// span against the strict unreleased-evidence boundary before allowing any
// block.

import { sha256Text } from "./output-review.mjs";

export const RULE_CONTRACT_SCHEMA_VERSION = "1.0";
export const RULE_CONTRACT_STATUSES = Object.freeze(["match", "no_match", "unknown"]);
export const RULE_CONTRACT_SOURCES = Object.freeze(["agents_md", "ttsr", "magpie_memory"]);
export const RULE_CONTRACT_SCOPES = Object.freeze(["text", "tool", "thinking"]);

const REGISTRY_STORE = new WeakMap();
const DEFINITION_KEYS = new Set([
  "source", "rule_id", "text_hash", "rule_version", "scopes", "evaluate",
]);
const SOURCE_SET = new Set(RULE_CONTRACT_SOURCES);
const SCOPE_SET = new Set(RULE_CONTRACT_SCOPES);
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/u;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalScopes(scopes) {
  return [...new Set(scopes)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function normalizeDefinition(raw, position) {
  if (!isPlainObject(raw)) {
    throw new TypeError(`rule contract #${position} must be an object`);
  }
  const unknownKeys = Object.keys(raw).filter((key) => !DEFINITION_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new TypeError(`rule contract #${position} has unsupported keys: ${unknownKeys.join(",")}`);
  }
  const source = raw.source;
  if (typeof source !== "string" || !SOURCE_SET.has(source)) {
    throw new TypeError(`rule contract #${position} has invalid source`);
  }
  const ruleId = raw.rule_id;
  if (typeof ruleId !== "string" || ruleId.length === 0 || ruleId.trim() !== ruleId) {
    throw new TypeError(`rule contract #${position} has invalid rule_id`);
  }
  const textHash = raw.text_hash;
  if (typeof textHash !== "string" || !HASH_PATTERN.test(textHash)) {
    throw new TypeError(`rule contract #${position} has invalid text_hash`);
  }
  let ruleVersion = raw.rule_version ?? null;
  if (ruleVersion !== null) {
    if (typeof ruleVersion !== "string" || ruleVersion.length === 0 ||
        ruleVersion.trim() !== ruleVersion) {
      throw new TypeError(`rule contract #${position} has invalid rule_version`);
    }
  }
  if (!Array.isArray(raw.scopes) || raw.scopes.length === 0 ||
      raw.scopes.some((scope) => typeof scope !== "string" || !SCOPE_SET.has(scope)) ||
      new Set(raw.scopes).size !== raw.scopes.length) {
    throw new TypeError(`rule contract #${position} has invalid scopes`);
  }
  if (typeof raw.evaluate !== "function") {
    throw new TypeError(`rule contract #${position} must provide evaluate(facts, ruleIdentity)`);
  }
  const scopes = canonicalScopes(raw.scopes);
  const material = {
    schema_version: RULE_CONTRACT_SCHEMA_VERSION,
    source,
    rule_id: ruleId,
    text_hash: textHash,
    rule_version: ruleVersion,
    scopes,
  };
  return {
    material,
    contract_hash: sha256Text(JSON.stringify(material)),
    definition: Object.freeze({
      source,
      rule_id: ruleId,
      text_hash: textHash,
      rule_version: ruleVersion,
      scopes: Object.freeze(scopes),
      evaluate: raw.evaluate,
    }),
  };
}

/**
 * Create a branded, immutable registry from explicit trusted definitions.
 * Duplicate `(source, rule_id)` definitions are rejected to keep resolution
 * unambiguous.
 */
export function createTrustedRuleContractRegistry(definitions = []) {
  if (!Array.isArray(definitions)) {
    throw new TypeError("rule contract definitions must be an array");
  }
  const byKey = new Map();
  const contractHashes = [];
  for (let position = 0; position < definitions.length; position += 1) {
    const normalized = normalizeDefinition(definitions[position], position);
    const { source, rule_id: ruleId } = normalized.material;
    const key = `${source}\u0000${ruleId}`;
    if (byKey.has(key)) {
      throw new TypeError(`duplicate rule contract for ${source}:${ruleId}`);
    }
    byKey.set(key, normalized);
    contractHashes.push(normalized.contract_hash);
  }
  contractHashes.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const registry = Object.freeze({
    schema_version: RULE_CONTRACT_SCHEMA_VERSION,
    registry_hash: sha256Text(JSON.stringify(contractHashes)),
    contract_count: contractHashes.length,
    contract_hashes: Object.freeze(contractHashes),
  });
  REGISTRY_STORE.set(registry, byKey);
  return registry;
}

/** True only for registries constructed by createTrustedRuleContractRegistry. */
export function isTrustedRuleContractRegistry(value) {
  return isPlainObject(value) && REGISTRY_STORE.has(value);
}

/**
 * Resolve a contract only when the exact rule identity and effective scope
 * match. `effective_scopes` is supplied by the matcher after applying the
 * existing host scope semantics; `active_scope` must be authorized by the
 * contract as well.
 */
export function resolveTrustedRuleContract(registry, identity = {}) {
  if (!isTrustedRuleContractRegistry(registry)) {
    return { ok: false, reason: "rule_contract_registry_invalid" };
  }
  if (!isPlainObject(identity)) {
    return { ok: false, reason: "rule_contract_identity_invalid" };
  }
  const source = identity.source;
  const ruleId = identity.rule_id;
  const textHash = identity.text_hash;
  const activeScope = identity.active_scope;
  const version = identity.version ?? null;
  const effectiveScopes = Array.isArray(identity.effective_scopes)
    ? canonicalScopes(identity.effective_scopes) : null;
  if (typeof source !== "string" || typeof ruleId !== "string" ||
      typeof textHash !== "string" || effectiveScopes === null ||
      !SCOPE_SET.has(activeScope)) {
    return { ok: false, reason: "rule_contract_identity_invalid" };
  }
  const entry = REGISTRY_STORE.get(registry).get(`${source}\u0000${ruleId}`);
  if (!entry) return { ok: false, reason: "rule_contract_missing" };
  const { material, contract_hash: contractHash, definition } = entry;
  if (material.text_hash !== textHash) {
    return { ok: false, reason: "rule_contract_text_hash_mismatch" };
  }
  if (material.rule_version !== version) {
    return { ok: false, reason: "rule_contract_version_mismatch" };
  }
  if (material.scopes.length !== effectiveScopes.length ||
      material.scopes.some((scope, index) => scope !== effectiveScopes[index])) {
    return { ok: false, reason: "rule_contract_scope_mismatch" };
  }
  if (!material.scopes.includes(activeScope)) {
    return { ok: false, reason: "rule_contract_scope_inactive" };
  }
  const ruleIdentity = Object.freeze({
    source: material.source,
    rule_id: material.rule_id,
    text_hash: material.text_hash,
    version: material.rule_version ?? version,
    scopes: definition.scopes,
  });
  return {
    ok: true,
    contract_hash: contractHash,
    contract: definition,
    identity: ruleIdentity,
  };
}
