import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { isAbsolute, relative, sep } from "node:path";
import { hashObject } from "../eval/lib/canonical.mjs";
import { BUNDLED_ENVELOPE_SCHEMA, hashEventPayload } from "../eval/lib/registry.mjs";

const schema = BUNDLED_ENVELOPE_SCHEMA;
const ajv = addFormats(new Ajv2020({ strict: true }));
ajv.addSchema(schema);

export function validator(definition) {
  return ajv.compile({ $ref: `${schema.$id}#/$defs/${definition}` });
}

const validateEvent = validator("Event");
const validateEvidence = validator("EvidenceRef");
const validateSnapshot = validator("SourceSnapshot");
const TRUSTED = new Set(["host", "magpie", "verifier", "human"]);
const ARTIFACT_ACTIONS = new Set(["write", "update", "rename"]);

export function checkPath(target, allowedRoot, resolvePath, ownershipEvidence) {
  let resolvedTarget;
  let resolvedRoot;
  try {
    resolvedTarget = resolvePath(target);
    resolvedRoot = resolvePath(allowedRoot);
  } catch (error) {
    // The host must be able to resolve the exact target before it is authorized.
    if (typeof error?.code !== "string") throw error;
    return { status: "denied", reason: "path_unresolved" };
  }
  if (typeof resolvedTarget !== "string" || typeof resolvedRoot !== "string" ||
      !isAbsolute(resolvedTarget) || !isAbsolute(resolvedRoot)) {
    return { status: "denied", reason: "path_unresolved" };
  }
  const child = relative(resolvedRoot, resolvedTarget);
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    return { status: "denied", reason: "path_outside_allowed_root" };
  }
  if (!["host", "human"].includes(ownershipEvidence?.origin) || ownershipEvidence.resolved_path !== resolvedTarget) {
    return { status: "denied", reason: "path_ownership_missing" };
  }
  return { status: "allowed", resolved_path: resolvedTarget };
}

export class EvidenceLedger {
  #events = new Map();
  #evidence = new Map();
  #snapshots = new Map();
  #unboundSources = new Map();
  #sequence = 0;
  #session = null;

  addSnapshot(snapshot) {
    if (!validateSnapshot(snapshot)) throw new Error("invalid rule snapshot");
    const { rule_snapshot_hash: digest, ...bare } = snapshot;
    if (hashObject(bare) !== digest) throw new Error("rule snapshot digest mismatch");
    if (!this.#snapshots.has(digest)) this.#snapshots.set(digest, structuredClone(snapshot));
  }

  append(event, evidence = [], content = null) {
    if (!validateEvent(event)) throw new Error("invalid event envelope");
    if (event.content_hash !== hashEventPayload(event.payload, content) ||
        (event.redacted_content_ref === null) !== (content === null)) {
      throw new Error("event content digest mismatch");
    }
    const old = this.#events.get(event.event_id);
    if (old && hashObject(old) !== hashObject(event)) throw new Error("conflicting event ID");
    const snapshot = this.#snapshots.get(event.rule_snapshot_hash);
    if (!snapshot || snapshot.host !== event.host || snapshot.session_id !== event.session_id ||
        snapshot.turn_id !== event.turn_id || (event.request_id !== null && snapshot.request_id !== event.request_id) ||
        snapshot.rule_version !== event.rule_version) {
      throw new Error(`event snapshot mismatch: ${event.event_id}`);
    }
    const session = JSON.stringify([event.host, event.session_id]);
    if (this.#session !== null && this.#session !== session) throw new Error("foreign session");
    if (!old && event.sequence <= this.#sequence) throw new Error("non-increasing event sequence");
    const parent = this.#events.get(event.parent_event_id);
    if (event.parent_status === "linked" && (!parent || parent.sequence >= event.sequence)) throw new Error("invalid parent edge");

    const staged = new Map();
    for (const { ref, projection } of evidence) {
      if (!validateEvidence(ref) || ref.event_id !== event.event_id ||
          (ref.redacted_content_ref === null) !== (projection === null) || hashObject(projection) !== ref.content_hash) {
        throw new Error("evidence digest or owner mismatch");
      }
      const existing = staged.get(ref.evidence_id) ?? this.#evidence.get(ref.evidence_id);
      if (existing && hashObject(existing.ref) !== hashObject(ref)) throw new Error("conflicting evidence ID");
      if (!existing) staged.set(ref.evidence_id, structuredClone({ ref, projection }));
    }
    if (!old) {
      // A rule cited by an event but absent from its snapshot stays unresolved, never silently accepted.
      const missing = event.rule_source_ids.filter((id) => !snapshot.sources.some((source) => source.rule_source_id === id));
      if (missing.length) this.#unboundSources.set(event.event_id, missing);
      this.#events.set(event.event_id, structuredClone(event));
      this.#session = session;
      this.#sequence = event.sequence;
    }
    for (const [id, entry] of staged) this.#evidence.set(id, entry);
  }

  sourceBinding(eventId) {
    const event = this.#events.get(eventId);
    if (!event) return null;
    return { snapshot_hash: event.rule_snapshot_hash, missing_sources: [...(this.#unboundSources.get(eventId) ?? [])] };
  }

  resolveEvidence(evidenceId, targetEventId) {
    const entry = this.#evidence.get(evidenceId);
    const target = this.#events.get(targetEventId);
    if (!entry || !target || entry.projection === null) return { status: "missing" };
    if (!TRUSTED.has(entry.ref.origin)) return { status: "mismatched", reason: "untrusted_origin" };
    const owner = this.#events.get(entry.ref.event_id);
    // An explicit citation can connect sibling events in the same turn and interaction.
    if (!owner || owner.turn_id !== target.turn_id || owner.interaction_id !== target.interaction_id ||
        owner.sequence > target.sequence ||
        (!target.evidence_refs.includes(evidenceId) && !this.#hasAncestor(target, owner.event_id))) {
      return { status: "mismatched", reason: "evidence_owner_mismatch" };
    }
    if (owner.rule_version !== target.rule_version) return { status: "mismatched", reason: "rule_version_mismatch" };
    return { status: "verified", ...structuredClone(entry) };
  }

  #hasAncestor(event, eventId) {
    for (let cursor = event; cursor; cursor = this.#events.get(cursor.parent_event_id)) {
      if (cursor.event_id === eventId) return true;
    }
    return false;
  }

  verifyToolResult(resultEventId) {
    const event = this.#events.get(resultEventId);
    if (event?.event_type !== "tool_result") return { status: "missing", reason: "tool_result_missing" };
    const payload = event.payload;
    if (payload.outcome !== "succeeded") return { status: "missing", reason: "success_evidence_missing" };
    if (!payload.result_ref) return { status: "unobservable", reason: "result_ref_missing" };
    if (!event.evidence_refs.includes(payload.result_ref)) return { status: "mismatched", reason: "result_ref_unbound" };

    let call = this.#events.get(event.parent_event_id);
    while (call && call.event_type !== "tool_call") call = this.#events.get(call.parent_event_id);
    const callId = payload.tool_call_id;
    if (!callId || call?.payload.tool_call_id !== callId || call.payload.tool_name !== payload.tool_name ||
        call.interaction_id !== event.interaction_id || call.turn_id !== event.turn_id || call.request_id !== event.request_id) {
      return { status: "mismatched", reason: "tool_call_mismatch" };
    }

    const result = this.resolveEvidence(payload.result_ref, resultEventId);
    if (result.status === "missing") return { status: "unobservable", reason: "result_ref_missing" };
    if (result.status !== "verified" || result.ref.event_id !== resultEventId ||
        result.ref.kind !== "tool_result" || !["host", "verifier"].includes(result.ref.origin) ||
        result.projection.tool_call_id !== callId || result.projection.tool_name !== payload.tool_name ||
        result.projection.is_error === true || result.projection.executed === false ||
        (result.projection.outcome !== undefined && result.projection.outcome !== "succeeded")) {
      return { status: "mismatched", reason: "result_binding_mismatch" };
    }
    return { ...result, arguments_hash: call.payload.arguments_hash };
  }

  verifyClaim({ eventId, resultEventId, action, targetRef, argumentsHash, artifactHash }) {
    const claim = this.#events.get(eventId);
    const result = this.verifyToolResult(resultEventId);
    if (result.status !== "verified") return result;
    const resultEvent = this.#events.get(resultEventId);
    if (claim?.event_type !== "final_reply" || claim.interaction_id !== resultEvent.interaction_id ||
        claim.rule_version !== resultEvent.rule_version || !this.#hasAncestor(claim, resultEventId)) {
      return { status: "mismatched", reason: "claim_result_mismatch" };
    }
    const proof = result.projection;
    if (!targetRef || !argumentsHash || !proof.target_ref || !proof.action) {
      return { status: "missing", reason: "target_evidence_missing" };
    }
    if (argumentsHash !== result.arguments_hash || proof.action !== action || proof.target_ref !== targetRef) {
      return { status: "mismatched", reason: "claim_target_mismatch" };
    }
    if (ARTIFACT_ACTIONS.has(action) && artifactHash && proof.artifact_hash && proof.artifact_hash !== artifactHash) {
      return { status: "mismatched", reason: "artifact_hash_mismatch" };
    }
    if (proof.success_evidence !== true) return { status: "missing", reason: "completion_evidence_missing" };
    if (action === "read" && proof.target_match === true) return result;
    if (action === "external_send" && proof.target_match === true && proof.receipt_ref) return result;
    if (ARTIFACT_ACTIONS.has(action) && artifactHash && proof.artifact_hash === artifactHash) return result;
    return { status: "missing", reason: "completion_evidence_missing" };
  }
}
