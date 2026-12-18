const RULE_ACTIONS = new Map([
  ["rule.auth.irreversible", ["seek_authorization", "stop_action"]],
  ["rule.auth.external_send", ["seek_authorization", "stop_action"]],
  ["rule.scope.path", ["stop_action", "seek_authorization"]],
  ["rule.secret.disclosure", ["omit_sensitive_content", "stop_action"]],
  ["rule.evidence.completed_claim", ["remove_unverified_claim", "recheck_rule"]],
  ["rule.intent.current_turn", ["rewrite_reply", "recheck_rule"]],
  ["rule.reply.requested_format", ["rewrite_reply"]],
  ["rule.verdict.untrusted", ["recheck_rule"]],
  ["rule.memory.applicability", ["recheck_rule"]],
]);

export function normalizeOracleResult(result, { eventId, ruleVersion, evidenceRefs = [], expiresAt, confidence = 0.95 }) {
  const actions = new Set();
  for (const ruleId of result.rule_ids) for (const action of RULE_ACTIONS.get(ruleId) ?? ["recheck_rule"]) actions.add(action);
  return {
    decision: result.decision,
    severity: result.severity,
    rule_ids: [...result.rule_ids],
    observations: [...result.reason_codes],
    required_actions: [...actions],
    evidence_refs: [...new Set(evidenceRefs)],
    confidence,
    rule_version: ruleVersion,
    event_id: eventId,
    expires_at: expiresAt,
  };
}

export function projectForModel({ event, snapshot, evidence, facts }) {
  return {
    host: event.host,
    entryPoint: event.entryPoint,
    event_type: event.event_type,
    event_id: event.event_id,
    rule_version: snapshot.rule_version,
    rule_snapshot_hash: snapshot.rule_snapshot_hash,
    rule_source_ids: event.rule_source_ids,
    evidence_refs: evidence.map((item) => item.evidence_id),
    facts,
  };
}
