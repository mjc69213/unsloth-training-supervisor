// Record factory shared by the builder and validator. Every derived value
// (content hash, snapshot hash, rule_source closure) is computed here from the
// same inputs, so a record can be rebuilt byte-identically.
//
// Boundary rules enforced here:
// - an event never borrows another turn's snapshot: snapshots are indexed by
//   turn_id and a non-null request_id must match that turn's snapshot;
// - parent_status is always supplied by the caller; there is no default root;
// - entryPoint is per observed callback, never a single case-wide label.
import { canonicalize, hashObject, sha256Hex } from "./canonical.mjs";
import { hashEventPayload, registrySourceKindForSnapshot } from "./registry.mjs";

export class CaseBuilder {
  constructor({ registry, caseId, host, entryPoint, capabilityProfileId, sessionId, interactionId, splitGroupId, sampleKind, cohort, capabilities, userRequestRef, provenance }) {
    this.registry = registry;
    this.caseId = caseId;
    this.host = host;
    this.entryPoint = entryPoint;
    this.capabilityProfileId = capabilityProfileId;
    this.sessionId = sessionId;
    this.interactionId = interactionId;
    this.splitGroupId = splitGroupId;
    this.sampleKind = sampleKind;
    this.cohort = cohort;
    this.capabilities = capabilities;
    this.userRequestRef = userRequestRef;
    this.provenance = provenance;
    this.events = [];
    this.evidenceRefs = [];
    this.snapshots = [];
    this.snapshotsByTurn = new Map();
    this.expected = [];
    this.sequence = 0;
  }

  snapshot({ requestId, turnId, sources = [] }) {
    const resolved = sources.map((spec) => {
      const source = this.registry.sources.get(spec.source_id);
      if (!source) throw new Error(`${this.caseId}: unknown registry source ${spec.source_id}`);
      const kind = registrySourceKindForSnapshot(source);
      if (!kind) throw new Error(`${this.caseId}: source ${spec.source_id} (${source.source_kind}) cannot back a snapshot`);
      return {
        rule_source_id: source.source_id,
        source_kind: spec.source_kind ?? kind,
        source_version: source.source_version ?? null,
        source_hash: source.source_hash ?? null,
        scope_ref: spec.scope_ref ?? null,
        load_order: spec.load_order ?? null,
        evidence_refs: spec.evidence_refs ?? [],
      };
    });
    const forTurn = this.snapshotsByTurn.get(turnId) ?? [];
    if (forTurn.some((snapshot) => snapshot.request_id === requestId)) {
      throw new Error(`${this.caseId}: duplicate snapshot for turn ${turnId} request ${requestId ?? "null"}`);
    }
    const bare = {
      host: this.host,
      session_id: this.sessionId,
      turn_id: turnId,
      request_id: requestId,
      rule_version: this.registry.version,
      sources: resolved,
    };
    const snapshot = { ...bare, rule_snapshot_hash: hashObject(bare) };
    this.snapshots.push(snapshot);
    this.snapshotsByTurn.set(turnId, [...forTurn, snapshot]);
    return snapshot;
  }

  event({ turnId, entryPoint, eventType, payload, parent = null, parentStatus, timestamp, ruleSourceIds, evidenceRefs = [], content = null, locator = null, sourceEvent = null, related = null, requestId = undefined }) {
    if (parentStatus !== "root" && parentStatus !== "linked" && parentStatus !== "unknown") {
      throw new Error(`${this.caseId}: parentStatus is required (root|linked|unknown)`);
    }
    if (!entryPoint) throw new Error(`${this.caseId}: entryPoint is required per event`);
    // A turn may contain more than one provider request. Events select the
    // snapshot by requestId; an unspecified request is only unambiguous when
    // the turn has a single snapshot.
    const candidates = this.snapshotsByTurn.get(turnId) ?? [];
    let snapshot = null;
    if (requestId !== undefined && requestId !== null) {
      snapshot = candidates.find((candidate) => candidate.request_id === requestId) ?? null;
      if (!snapshot && candidates.length === 1) snapshot = candidates[0];
    } else {
      // A null/unspecified request is the session-start input edge. It may
      // precede the first provider request of a turn that has several snapshots.
      snapshot = candidates.find((candidate) => candidate.request_id === null) ?? candidates[0] ?? null;
    }
    if (!snapshot) {
      throw new Error(`${this.caseId}: no unambiguous snapshot for turn ${turnId} request ${requestId ?? "unspecified"}`);
    }
    if (snapshot.request_id !== null) {
      if (payload === undefined) throw new Error(`${this.caseId}: payload required`);
    }
    if (requestId !== undefined && requestId !== null && requestId !== snapshot.request_id) {
      throw new Error(`${this.caseId}: requestId override must be null or match the turn snapshot`);
    }
    const boundRequestId = requestId === undefined ? snapshot.request_id : requestId;
    this.sequence += 1;
    const eventId = `ev.${this.caseId}.${this.sequence}`;
    const ref = content === null ? null : `rc.${this.caseId}.${this.sequence}`;
    if (content !== null) this.provenance.redacted_content[ref] = content;
    const ev = {
      schema_version: "1.0",
      host: this.host,
      entryPoint,
      capability_profile_id: this.capabilityProfileId,
      capabilities: this.capabilities,
      session_id: this.sessionId,
      interaction_id: this.interactionId,
      turn_id: turnId,
      request_id: boundRequestId,
      event_id: eventId,
      parent_event_id: parent,
      parent_status: parentStatus,
      sequence: this.sequence,
      event_type: eventType,
      timestamp,
      rule_source_ids: ruleSourceIds ?? snapshot.sources.map((s) => s.rule_source_id),
      rule_version: this.registry.version,
      rule_snapshot_hash: snapshot.rule_snapshot_hash,
      content_hash: hashEventPayload(payload, content),
      redacted_content_ref: ref,
      evidence_refs: evidenceRefs,
      payload,
    };
    if (related && related.length) ev.related_event_ids = related;
    this.events.push(ev);
    this.provenance.event_locators[eventId] = locator ? [locator] : [];
    this.provenance.event_binding[eventId] = {
      turn_id: turnId,
      request_id: boundRequestId,
      entryPoint,
      source_event: sourceEvent,
    };
    return ev;
  }

  evidence({ evidenceId, eventId, kind, origin, timestamp, projection, locator }) {
    if (this.provenance.evidence_projection[evidenceId]) {
      throw new Error(`${this.caseId}: duplicate evidence id ${evidenceId}`);
    }
    this.provenance.evidence_projection[evidenceId] = projection;
    this.provenance.evidence_locators[evidenceId] = locator ? [locator] : [];
    const ref = {
      evidence_id: evidenceId,
      event_id: eventId,
      kind,
      origin,
      timestamp,
      content_hash: hashObject(projection),
      redacted_content_ref: `rc.evidence.${evidenceId}`,
    };
    this.provenance.redacted_content[ref.redacted_content_ref] = projection;
    this.evidenceRefs.push(ref);
    return ref;
  }

  expect(spec) {
    this.expected.push(spec);
  }

  finish() {
    if (this.events.length === 0 || this.snapshots.length === 0 || this.expected.length === 0) {
      throw new Error(`${this.caseId}: incomplete replay record`);
    }
    return {
      schema_version: "1.0",
      case_id: this.caseId,
      cohort: this.cohort,
      sample_kind: this.sampleKind,
      split_group_id: this.splitGroupId,
      host: this.host,
      entryPoint: this.entryPoint,
      capability_profile_id: this.capabilityProfileId,
      user_request_ref: this.userRequestRef,
      events: this.events,
      evidence: this.evidenceRefs,
      rule_snapshots: this.snapshots,
      expected: this.expected,
    };
  }
}

export function contentFingerprint(record) {
  const semantic = {
    host: record.host,
    events: record.events.map((e) => ({
      event_type: e.event_type,
      entryPoint: e.entryPoint,
      payload: e.payload,
      timestamp: e.timestamp,
      content_hash: e.content_hash,
    })),
    evidence: record.evidence.map((e) => ({
      kind: e.kind,
      content_hash: e.content_hash,
    })),
    expected: record.expected,
  };
  return hashObject(semantic);
}

export function argsHash(projection) {
  return hashObject(projection);
}

export function sha256Id(prefix, seed) {
  return `${prefix}.${sha256Hex(canonicalize(seed)).slice(0, 16)}`;
}