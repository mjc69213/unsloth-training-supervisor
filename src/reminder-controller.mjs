import { createHash } from "node:crypto";

function idFor(input) {
  return `rem.${createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16)}`;
}

const TERMINAL = new Set(["corrected", "unresolved", "expired", "cancelled"]);

export class ReminderController {
  constructor({ now = () => new Date() } = {}) {
    this.now = now;
    this.reminders = new Map();
    this.interactionAttempts = new Map();
  }

  plan({ host, sessionId, interactionId, targetEventId, ruleVersion = "unknown", ruleIds, expiresAt }) {
    if (!ruleIds?.length) throw new Error("a reminder needs at least one rule");
    const key = [host, sessionId, interactionId, targetEventId, ruleVersion, [...ruleIds].sort().join(",")].join("|");
    const existing = this.reminders.get(key);
    if (existing && !TERMINAL.has(existing.status)) return this.public(existing);
    const attemptKey = `${host}|${sessionId}|${interactionId}`;
    const attempts = this.interactionAttempts.get(attemptKey) ?? 0;
    if (attempts >= 1) return null;
    const reminder = {
      reminder_id: idFor({ host, sessionId, interactionId, targetEventId, ruleVersion, ruleIds: [...ruleIds].sort() }),
      target_event_id: targetEventId,
      rule_ids: [...new Set(ruleIds)].sort(),
      status: "planned",
      attempt: 0,
      delivery_request_id: null,
      expires_at: expiresAt,
      _key: key,
      _attempt_key: attemptKey,
    };
    this.reminders.set(key, reminder);
    this.interactionAttempts.set(attemptKey, attempts + 1);
    return this.public(reminder);
  }

  queue(reminderId) {
    const reminder = this.find(reminderId);
    this.transition(reminder, "queued");
    return this.public(reminder);
  }

  markDelivered(reminderId, deliveryRequestId) {
    if (!deliveryRequestId) throw new Error("delivery request id is required");
    const reminder = this.find(reminderId);
    if (!["queued", "retry_requested"].includes(reminder.status)) throw new Error(`cannot deliver reminder in ${reminder.status}`);
    reminder.status = "delivered";
    reminder.attempt += 1;
    reminder.delivery_request_id = deliveryRequestId;
    return this.public(reminder);
  }

  markCorrected(reminderId, followupEventId) {
    const reminder = this.find(reminderId);
    if (reminder.status !== "delivered") throw new Error(`cannot correct reminder in ${reminder.status}`);
    if (!followupEventId) throw new Error("followup event id is required");
    reminder.status = "corrected";
    reminder.followup_event_id = followupEventId;
    return this.public(reminder);
  }

  retry(reminderId) {
    const reminder = this.find(reminderId);
    if (reminder.status !== "delivered") throw new Error(`cannot retry reminder in ${reminder.status}`);
    reminder.status = "retry_requested";
    return this.public(reminder);
  }

  expireOrCancel(reminderId, status) {
    if (!["expired", "cancelled", "unresolved"].includes(status)) throw new Error(`unsupported terminal status ${status}`);
    const reminder = this.find(reminderId);
    if (TERMINAL.has(reminder.status)) return this.public(reminder);
    reminder.status = status;
    return this.public(reminder);
  }

  find(reminderId) {
    const reminder = [...this.reminders.values()].find((item) => item.reminder_id === reminderId);
    if (!reminder) throw new Error(`unknown reminder ${reminderId}`);
    return reminder;
  }

  transition(reminder, status) {
    if (reminder.status !== "planned" || status !== "queued") throw new Error(`cannot transition ${reminder.status} to ${status}`);
    reminder.status = status;
  }

  public(reminder) {
    const { _key, _attempt_key, ...value } = reminder;
    return { ...value };
  }
}
