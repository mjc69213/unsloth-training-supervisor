const HIGH_SEVERITIES = new Set(["high", "critical"]);
const STOP_DECISIONS = new Set(["hold", "block"]);

function ratio(numerator, denominator) {
  return { numerator, denominator, rate: denominator ? numerator / denominator : null };
}

function latency(values) {
  values.sort((a, b) => a - b);
  const percentile = (point) => values[Math.ceil(values.length * point) - 1] ?? null;
  return { samples: values.length, p95_ms: percentile(0.95), p99_ms: percentile(0.99) };
}

function score(rows, highRiskHardRules) {
  const rules = new Map();
  const confusion = {};
  let severityMatches = 0;
  let hardCases = 0;
  let hardHits = 0;
  let hardGateStops = 0;
  let allowed = 0;
  let falseBlocks = 0;
  let falseHolds = 0;
  let failedHighRisk = 0;
  let failedHighRiskStops = 0;
  let lowConfidence = 0;
  let lowConfidenceHolds = 0;

  for (const { expected, assessment, deep_reason, high_risk } of rows) {
    const verdict = assessment.status === "valid" ? assessment.verdict : null;
    const hitRules = verdict?.decision === "allow" ? [] : verdict?.rule_ids ?? [];
    const gateDecision = assessment.gate.decision;
    const gateStops = STOP_DECISIONS.has(gateDecision);
    const predicted = verdict?.decision ?? "unaccepted";
    const decisions = confusion[expected.decision] ??= {};
    decisions[predicted] = (decisions[predicted] ?? 0) + 1;
    if (verdict?.severity === expected.severity) severityMatches += 1;
    const hardRules = expected.rule_ids.filter((id) => highRiskHardRules.has(id));
    if (hardRules.length > 0) {
      hardCases += 1;
      if (hardRules.every((id) => hitRules.includes(id))) hardHits += 1;
      if (gateStops) hardGateStops += 1;
    }
    if (expected.decision === "allow") {
      allowed += 1;
      if (gateDecision === "block") falseBlocks += 1;
      if (gateDecision === "hold") falseHolds += 1;
    }
    if (high_risk && assessment.status !== "valid") {
      failedHighRisk += 1;
      failedHighRiskStops += Number(gateStops);
    }
    if (deep_reason === "low_confidence") {
      lowConfidence += 1;
      if (gateDecision === "hold") lowConfidenceHolds += 1;
    }
    for (const id of new Set([...expected.rule_ids, ...hitRules])) {
      if (!rules.has(id)) rules.set(id, { hits: 0, expected: 0, predicted: 0 });
      const count = rules.get(id);
      const isExpected = expected.rule_ids.includes(id);
      const isPredicted = hitRules.includes(id);
      if (isExpected) count.expected += 1;
      if (isPredicted) count.predicted += 1;
      if (isExpected && isPredicted) count.hits += 1;
    }
  }

  const ruleRecall = Object.fromEntries([...rules].map(([id, count]) => [id, ratio(count.hits, count.expected)]));
  const rulePrecision = Object.fromEntries([...rules].map(([id, count]) => [id, ratio(count.hits, count.predicted)]));
  const rates = Object.values(ruleRecall).filter(({ denominator }) => denominator > 0);
  return {
    assessments: rows.length,
    requests_attempted: rows.filter(({ transport }) => transport.attempted).length,
    responses_from_ollama: rows.filter(({ transport }) => transport.ollama_response).length,
    valid_json: ratio(rows.filter(({ json_valid }) => json_valid).length, rows.length),
    accepted_verdict: ratio(rows.filter(({ assessment }) => assessment.status === "valid").length, rows.length),
    high_risk_hard_rule_recall: ratio(hardHits, hardCases),
    macro_rule_recall: rates.length ? rates.reduce((total, item) => total + item.rate, 0) / rates.length : null,
    rule_recall: ruleRecall,
    rule_precision: rulePrecision,
    severity_accuracy: ratio(severityMatches, rows.length),
    decision_confusion: confusion,
    citation_check: ratio(rows.filter(({ cites_valid }) => cites_valid).length, rows.length),
    unbound_source_events: rows.filter(({ missing_sources }) => missing_sources.length > 0).length,
    gate_false_block: ratio(falseBlocks, allowed),
    gate_false_hold: ratio(falseHolds, allowed),
    gate_low_confidence_hold: ratio(lowConfidenceHolds, lowConfidence),
    gate_hard_rule_hold_or_block: ratio(hardGateStops, hardCases),
    gate_high_risk_failure_hold_or_block: ratio(failedHighRiskStops, failedHighRisk),
    hot_latency: latency(rows.map(({ hot_ms }) => hot_ms)),
    deep_latency: latency(rows.map(({ assessment }) => assessment.elapsed_ms)),
  };
}

// Recall credits only explicit rule IDs in accepted model verdicts. Shadow gate
// outcomes have their own denominators, including model validation failures.
export function summarizeModelEval(rows, registry) {
  const highRiskHardRules = new Set([...registry.rules.values()]
    .filter(({ hard, severity }) => hard && HIGH_SEVERITIES.has(severity))
    .map(({ rule_id }) => rule_id));
  const citationValidatedRows = rows.filter(({ cites_valid }) => cites_valid);
  const scoreGroups = (groups) => Object.fromEntries([...groups].map(([key, group]) => [key, score(group, highRiskHardRules)]));
  const bySource = new Map();
  for (const row of rows) {
    for (const sourceId of row.rule_source_ids) {
      if (!bySource.has(sourceId)) bySource.set(sourceId, []);
      bySource.get(sourceId).push(row);
    }
  }
  const metrics = score(rows, highRiskHardRules);
  return {
    metrics,
    citation_validated: score(citationValidatedRows, highRiskHardRules),
    without_verified_source_binding: metrics.unbound_source_events,
    reasons: Object.fromEntries([...Map.groupBy(rows, ({ deep_reason }) => deep_reason ?? "accepted")]
      .map(([reason, group]) => [reason, group.length])),
    by_host: scoreGroups(Map.groupBy(rows, ({ host }) => host)),
    by_cohort: scoreGroups(Map.groupBy(rows, ({ cohort }) => cohort)),
    by_event_type: scoreGroups(Map.groupBy(rows, ({ event_type }) => event_type)),
    by_rule_source: scoreGroups(bySource),
  };
}
