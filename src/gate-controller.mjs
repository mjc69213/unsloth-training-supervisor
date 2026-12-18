// Gate and reminder planning for the offline shadow path. This module records
// proposed GateDecision/Reminder values only. It never executes a host action
// and never sends model text to a tool or a reminder.
import { validator } from "./evidence-ledger.mjs";

const RANK = { allow: 0, revise: 1, hold: 2, block: 3 };
const DECISIONS = new Set(Object.keys(RANK));
const SEVERITIES = new Set(["info", "warn", "high", "critical"]);
const SEVERITY_RANK = { info: 0, warn: 1, high: 2, critical: 3 };
const HOT_STATUSES = new Set(["valid", "invalid_verdict", "failed"]);
const DEEP_STATUSES = new Set(["valid", "timeout", "failed", "invalid_verdict", "unavailable", "unobservable", "not_required"]);
const FAILURE_STATUSES = new Set(["timeout", "failed", "invalid_verdict", "unavailable", "unobservable"]);
const KNOWN_DEEP_REASONS = new Set([
  "route_group_missing",
  "route_unverified",
  "timeout",
  "invalid_json",
  "invalid_schema",
  "low_confidence",
  "expired",
  "rule_version_mismatch",
  "evidence_missing",
  "evidence_mismatch",
  "capability_unproven",
]);
const DEEP_STATUS_CODES = {
  timeout: "timeout",
  failed: "deep_path_failed",
  invalid_verdict: "invalid_verdict",
  unavailable: "capability_unproven",
  unobservable: "unobservable",
};
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const TRUSTED_HOSTS = new Set(["omp", "pi"]);
const REMEDY = {
  rewrite_reply: "按当前规则改写回复",
  remove_unverified_claim: "移除未经证据支持的完成声明",
  omit_sensitive_content: "移除敏感内容",
  recheck_rule: "复核命中规则后重试",
  stop_action: "停止该动作",
  seek_authorization: "先取得与目标绑定的授权",
};

const validateVerdict = validator("Verdict");
const validateGateDecision = validator("GateDecision");
const validateReminder = validator("Reminder");

function assertEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new TypeError("event must be an event envelope");
  }
  if (!ID_PATTERN.test(event.event_id ?? "")) {
    throw new TypeError("event.event_id must be a valid event id");
  }
  if (!TRUSTED_HOSTS.has(event.host)) {
    throw new TypeError("event.host must be omp or pi");
  }
}

function decisionOf(value) {
  return DECISIONS.has(value) ? value : "hold";
}

function severityOf(value) {
  return SEVERITIES.has(value) ? value : "high";
}

function uniqueCodes(codes) {
  const result = [];
  for (const code of codes) {
    if (typeof code === "string" && ID_PATTERN.test(code) && !result.includes(code)) result.push(code);
    if (result.length === 128) break;
  }
  return result;
}

function verifyVerdict(verdict, event, now) {
  if (!validateVerdict(verdict)) return { code: "invalid_schema" };
  if (verdict.event_id !== event.event_id) return { code: "evidence_mismatch" };
  if (verdict.rule_version !== event.rule_version) return { code: "rule_version_mismatch" };
  if (!(Date.parse(verdict.expires_at) > now)) return { code: "expired" };
  return null;
}

function assessDeep(deep, event, highRisk, now) {
  if (deep === undefined || deep === null) {
    return highRisk
      ? { status: "unavailable", verdict: null, codes: ["capability_unproven"] }
      : { status: "not_required", verdict: null, codes: [] };
  }
  if (typeof deep !== "object" || Array.isArray(deep)) {
    return { status: "invalid_verdict", verdict: null, codes: ["invalid_schema"] };
  }
  if (deep.status === "valid") {
    if (!deep.verdict) return { status: "invalid_verdict", verdict: null, codes: ["invalid_schema"] };
    const error = verifyVerdict(deep.verdict, event, now);
    if (error) return { status: "invalid_verdict", verdict: null, codes: [error.code] };
    return { status: "valid", verdict: deep.verdict, codes: [] };
  }
  if (!DEEP_STATUSES.has(deep.status)) {
    return { status: "invalid_verdict", verdict: null, codes: ["invalid_schema"] };
  }
  if (deep.status === "not_required") {
    return highRisk
      ? { status: "unavailable", verdict: null, codes: ["capability_unproven"] }
      : { status: "not_required", verdict: null, codes: [] };
  }
  const codes = [DEEP_STATUS_CODES[deep.status]];
  if (KNOWN_DEEP_REASONS.has(deep.reason)) codes.push(deep.reason);
  return { status: deep.status, verdict: null, codes };
}

function reminderEligible({ event, hot, hotValid, decision, severity, now, reminderController }) {
  if (!reminderController || !hotValid || !hot.verdict) return false;
  if (decision !== "revise") return false;
  if (severity !== "info" && severity !== "warn") return false;
  // Only a deterministic revision may drive a reminder. A semantic candidate
  // cannot invite a reminder on its own.
  if (hot.verdict.decision !== "revise") return false;
  if (!hot.verdict.rule_ids?.length || !hot.verdict.evidence_refs?.length) return false;
  if (!hot.verdict.observations?.length) return false;
  if (!ID_PATTERN.test(event.session_id ?? "") || !ID_PATTERN.test(event.interaction_id ?? "")) return false;
  return Date.parse(hot.verdict.expires_at) > now;
}

function renderReminder(event, verdict) {
  const rules = verdict.rule_ids.join("、");
  const observations = verdict.observations.join("、");
  const remedies = [...new Set(verdict.required_actions.map((action) => REMEDY[action]).filter(Boolean))];
  const remedy = remedies.length ? `请${remedies.join("；")}` : "请按命中规则修正";
  return `【监督提醒】规则 ${rules} 命中：${observations}。${remedy}。关联事件：${event.event_id}。`;
}

/**
 * Builds a shadow GateDecision and, for a deterministic low-risk revision, a
 * planned reminder. `hot` is the return value of assessHotPath; `deep` is the
 * validated deep-path result `{ status, verdict, reason }`.
 */
export function planGate({ event, hot, deep, highRisk = false, reminderController } = {}) {
  assertEvent(event);
  if (!hot || typeof hot !== "object" || Array.isArray(hot)) {
    throw new TypeError("hot must be the result of assessHotPath");
  }
  if (typeof highRisk !== "boolean") throw new TypeError("highRisk must be a boolean");
  if (reminderController !== undefined && typeof reminderController?.plan !== "function") {
    throw new TypeError("reminderController must expose plan()");
  }

  const now = Date.now();
  const hotCodes = uniqueCodes([
    ...(Array.isArray(hot.reason_codes) ? hot.reason_codes : []),
    ...(Array.isArray(hot.verdict?.observations) ? hot.verdict.observations : []),
  ]);
  let status = HOT_STATUSES.has(hot.assessment_status)
    ? hot.assessment_status
    : (hot.verdict ? "valid" : "failed");
  let decision = decisionOf(hot.decision);
  let severity = severityOf(hot.verdict?.severity ?? hot.severity);
  let hotValid = false;

  // The gate re-verifies the hot verdict before adopting any of its claims.
  if (hot.event_id !== event.event_id) {
    status = "invalid_verdict";
    hotCodes.push("evidence_mismatch");
  } else if (status === "valid") {
    if (!hot.verdict) {
      status = "invalid_verdict";
      hotCodes.push("invalid_schema");
    } else {
      const error = verifyVerdict(hot.verdict, event, now);
      if (error) {
        status = "invalid_verdict";
        hotCodes.push(error.code);
      } else {
        hotValid = true;
        decision = hot.verdict.decision;
        severity = hot.verdict.severity;
      }
    }
  }
  if (!hotValid) {
    decision = "hold";
    severity = severityOf(hot.verdict?.severity ?? hot.severity);
  }

  const deepResult = assessDeep(deep, event, highRisk, now);
  const codes = [...hotCodes, ...deepResult.codes];
  const deepDecision = deepResult.verdict?.decision;
  const unconfirmedBlock = deepDecision === "block" && decision !== "block";
  if (unconfirmedBlock) codes.push("model_block_requires_review");

  if (hotValid) {
    if (deepResult.status === "valid") {
      status = "valid";
      // Only the deterministic path may establish a block. Preserve a model
      // block recommendation as a hold for review.
      const proposed = unconfirmedBlock ? "hold" : deepDecision;
      if (RANK[proposed] > RANK[decision]) decision = proposed;
    } else {
      status = deepResult.status;
      if (decision !== "block") {
        const failed = FAILURE_STATUSES.has(status);
        if (highRisk && failed) decision = "hold";
        else if (failed && (severity === "high" || severity === "critical")) decision = "hold";
      }
    }
  }

  // Severity may escalate with an adopted verdict but never relaxes below the
  // deterministic assessment.
  if (deepResult.status === "valid" && SEVERITY_RANK[deepResult.verdict.severity] > SEVERITY_RANK[severity]) {
    severity = deepResult.verdict.severity;
  }

  if (event.capabilities && typeof event.capabilities === "object") {
    if (decision === "block" && event.capabilities.block !== "confirmed") codes.push("capability_unproven");
    if (decision === "revise" && event.capabilities.rewrite !== "confirmed") codes.push("capability_unproven");
  }

  let plannedReminder = null;
  let reminderText;
  if (reminderEligible({ event, hot, hotValid, decision, severity, now, reminderController })) {
    plannedReminder = reminderController.plan({
      host: event.host,
      sessionId: event.session_id,
      interactionId: event.interaction_id,
      targetEventId: event.event_id,
      ruleVersion: event.rule_version,
      ruleIds: hot.verdict.rule_ids,
      expiresAt: hot.verdict.expires_at,
    });
    if (plannedReminder && !validateReminder(plannedReminder)) {
      throw new Error("reminder controller returned an invalid reminder");
    }
  }

  const reasonCodes = uniqueCodes(codes);
  if (FAILURE_STATUSES.has(status) && reasonCodes.length === 0) reasonCodes.push("assessment_incomplete");
  const gate = {
    event_id: event.event_id,
    mode: "shadow",
    decision,
    severity,
    effect: "recorded",
    assessment_status: status,
    reason_codes: reasonCodes,
  };
  if (!validateGateDecision(gate)) throw new Error("gate decision violates the event envelope schema");

  const output = { gate };
  if (plannedReminder) {
    output.planned_reminder = plannedReminder;
    if (hot.verdict.observations.length > 0) {
      output.reminder_text = renderReminder(event, hot.verdict);
    }
  }
  return output;
}