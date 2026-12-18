// Bounded reminder state machine for the enhancement layer.
//
// Reminders are planned at most once per (host, session, interaction), only
// for the next natural request in the same interaction, and never migrate to
// another interaction. A claimed reminder starts queued, then reaches a
// terminal state: delivered only when the real request payload proves the
// marker, unresolved when it does not, cancelled on a new interaction or
// session shutdown, or expired/busy without a capacity lease.

export class EnhancementController {
  constructor({ now = () => Date.now(), capacity = null } = {}) {
    this.now = now;
    this.capacity = capacity;
    this.pending = new Map();
  }

  static key({ host, session_id, interaction_id }) {
    return `${host ?? "unknown"}|${session_id ?? "null"}|${interaction_id ?? "null"}`;
  }

  record({ report, host, session_id, interaction_id, capacityKey = "supervisor-reminder" } = {}) {
    if (!report || !report.reminder || report.reminder.eligible !== true) return null;
    const key = EnhancementController.key({ host, session_id, interaction_id });
    const existing = this.pending.get(key);
    if (existing && !existing.expired) return existing;
    const pending = {
      key,
      host,
      session_id,
      interaction_id: interaction_id ?? null,
      source_request_id: report.reminder.source_request_id ?? null,
      target_event_id: report.reminder.target_event_id ?? null,
      rule_ids: report.reminder.rule_ids ?? [],
      expires_at: report.reminder.expires_at ?? null,
      expires_ms: report.reminder.expires_at ? Date.parse(report.reminder.expires_at) : null,
      guidance: typeof report.reminder.guidance === "string"
        ? report.reminder.guidance : null,
      resend: report.reminder.resend === true,
      max_attempts: 1,
      claimed: false,
      state: "queued",
      reminder_id: report.reminder.target_event_id ?? null,
      delivery_request_id: null,
      resolution: null,
      capacityKey,
    };
    this.pending.set(key, pending);
    return pending;
  }

  claim({ host, session_id, interaction_id, request_id, event_id } = {}) {
    const key = EnhancementController.key({ host, session_id, interaction_id });
    const pending = this.pending.get(key);
    if (!pending || pending.claimed || pending.state !== "queued") {
      return { state: "not_pending", attempt: 0, audit_only: true };
    }
    if (pending.expires_ms !== null && this.now() > pending.expires_ms) {
      pending.claimed = true;
      pending.state = "expired";
      pending.resolution = "expired";
      return { state: "expired", attempt: 0, audit_only: true, rule_ids: [] };
    }
    if (request_id !== null && request_id === pending.source_request_id) {
      return { state: "duplicate", attempt: 0, audit_only: true, rule_ids: [] };
    }
    let lease = null;
    if (this.capacity) {
      const acquired = this.capacity.tryAcquire({ key: pending.capacityKey, ttl_ms: 60_000 });
      if (!acquired.acquired) {
        pending.claimed = true;
        pending.state = "unresolved";
        pending.resolution = "capacity_busy";
        return { state: "busy", attempt: 0, audit_only: true, rule_ids: [] };
      }
      lease = acquired.lease;
    }
    pending.claimed = true;
    pending.reminder_id = pending.reminder_id ?? pending.target_event_id ?? event_id ?? null;
    pending.claim_request_id = request_id ?? null;
    return {
      state: "queued",
      attempt: 1,
      max_attempts: 1,
      audit_only: true,
      host,
      session_id,
      interaction_id: interaction_id ?? null,
      request_id,
      event_id,
      source_request_id: pending.source_request_id,
      source_event_id: pending.target_event_id,
      reminder_id: pending.reminder_id,
      rule_ids: pending.rule_ids,
      guidance: pending.guidance,
      resend: pending.resend === true,
      lease,
    };
  }

  findReminder(reminderId) {
    if (typeof reminderId !== "string" || reminderId.length === 0) return null;
    for (const pending of this.pending.values()) {
      if (pending.reminder_id === reminderId || pending.target_event_id === reminderId) {
        return pending;
      }
    }
    return null;
  }

  markDelivered(reminderId, deliveryRequestId = null) {
    const pending = this.findReminder(reminderId);
    if (!pending) return { state: "not_found", reminder_id: reminderId ?? null };
    if (pending.state === "delivered") {
      return {
        state: "delivered", reminder_id: pending.reminder_id,
        delivery_request_id: pending.delivery_request_id, already_delivered: true,
      };
    }
    if (!pending.claimed) {
      return { state: "not_claimed", reminder_id: pending.reminder_id };
    }
    if (pending.state !== "queued") {
      return { state: pending.state, reminder_id: pending.reminder_id,
        reason: pending.resolution ?? null };
    }
    pending.state = "delivered";
    pending.delivery_request_id = deliveryRequestId ?? null;
    pending.resolution = "payload_marker_proven";
    return {
      state: "delivered", reminder_id: pending.reminder_id,
      delivery_request_id: pending.delivery_request_id, already_delivered: false,
    };
  }

  markUnresolved(reminderId, reason = "payload_missing_marker", requestId = null) {
    const pending = this.findReminder(reminderId);
    if (!pending) return { state: "not_found", reminder_id: reminderId ?? null };
    if (pending.state === "delivered") {
      return { state: "delivered", reminder_id: pending.reminder_id,
        delivery_request_id: pending.delivery_request_id, already_delivered: true };
    }
    if (!pending.claimed) {
      return { state: "not_claimed", reminder_id: pending.reminder_id };
    }
    if (pending.state !== "queued") {
      return { state: pending.state, reminder_id: pending.reminder_id,
        reason: pending.resolution ?? null };
    }
    pending.state = "unresolved";
    pending.resolution = reason;
    pending.unresolved_request_id = requestId ?? null;
    return { state: "unresolved", reminder_id: pending.reminder_id, reason };
  }

  cancelInteraction({ host, session_id, interaction_id, reason = "interaction_closed" } = {}) {
    const key = EnhancementController.key({ host, session_id, interaction_id });
    const pending = this.pending.get(key);
    if (!pending) return null;
    if (pending.state === "delivered" || pending.state === "unresolved" ||
        pending.state === "cancelled" || pending.state === "expired") {
      return { state: pending.state, reminder_id: pending.reminder_id };
    }
    pending.state = reason === "session_shutdown" ? "expired" : "cancelled";
    pending.resolution = reason;
    pending.cancelled_at = new Date(this.now()).toISOString();
    return { state: pending.state, reminder_id: pending.reminder_id, reason };
  }

  expire(now = this.now()) {
    let expired = 0;
    for (const pending of this.pending.values()) {
      if (pending.expires_ms !== null && now > pending.expires_ms &&
          pending.state !== "delivered" && pending.state !== "unresolved") {
        pending.claimed = true;
        pending.state = "expired";
        pending.resolution = "expired";
        expired += 1;
      }
    }
    return expired;
  }

  clear() {
    this.pending.clear();
  }
}
