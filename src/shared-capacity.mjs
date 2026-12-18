// Cross-process single-flight capacity for the local 2B enhancement.
//
// A lease is an exclusively-created file under a shared directory. It carries
// an owner, pid, lease id and expiry. A crashed or cancelled owner is reclaimed
// on the next acquire (dead pid) or after the TTL, so a hung transport cannot
// hold the machine forever. This is intentionally only used by the installed
// observer; isolated tests pass no capacity and keep the existing per-session
// single-flight semantics.

import {
  mkdirSync, readFileSync, unlinkSync, writeFileSync, openSync, closeSync,
  fsyncSync, linkSync, renameSync, statSync,
} from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const DEFAULT_ROOT = join(tmpdir(), "magpie-supervisor-capacity");
const SAFE = /^[A-Za-z0-9._-]{1,64}$/;

function safeName(name) {
  if (SAFE.test(name)) return name;
  return `cap-${Buffer.from(name).toString("base64url").slice(0, 40)}`;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readLease(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

// Publish a fully written lease with one atomic link. A competing process can
// therefore never observe a half-written/empty file and mistake it for stale.
function createLeaseAtomically(path, lease) {
  const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  let fd = null;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(lease)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    linkSync(tmp, path);
    return { created: true, lease };
  } catch (error) {
    if (error?.code === "EEXIST") return { created: false };
    throw error;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    try { unlinkSync(tmp); } catch { /* tmp already linked/unlinked */ }
  }
}

// Remove a lease only after atomically detaching the exact directory entry and
// verifying its lease id. A successor that appears at the same path is put
// back instead of being deleted.
function detachLease(path, expectedLeaseId) {
  const tomb = `${path}.tomb.${process.pid}.${randomUUID()}`;
  try {
    renameSync(path, tomb);
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    return false;
  }
  const moved = readLease(tomb);
  const ours = moved && (!expectedLeaseId || moved.lease_id === expectedLeaseId);
  if (!ours) {
    try { linkSync(tomb, path); } catch { /* path re-occupied; keep tomb */ }
    try { unlinkSync(tomb); } catch { /* link covers the entry */ }
    return false;
  }
  try { unlinkSync(tomb); } catch { /* another remover won */ }
  return true;
}

export class SharedCapacity {
  constructor({ root = DEFAULT_ROOT, name = "supervisor-2b", capacity = 1, now = Date.now } = {}) {
    this.root = root;
    this.name = safeName(name);
    this.capacity = Math.max(1, capacity);
    this.now = now;
    this.hostname = hostname();
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  paths(key = this.name) {
    const out = [];
    for (let slot = 1; slot <= this.capacity; slot += 1) {
      out.push(join(this.root, `${safeName(key)}-${slot}.lease`));
    }
    return out;
  }

  tryAcquire({ owner = `${process.pid}:${this.hostname}`, ttl_ms = 60_000, key = this.name } = {}) {
    const ttl = Number.isFinite(ttl_ms) && ttl_ms > 0 ? ttl_ms : 60_000;
    const now = this.now();
    for (const path of this.paths(key)) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const lease = {
          lease_id: `lease.${randomUUID()}`,
          key,
          owner,
          pid: process.pid,
          host: this.hostname,
          created_at: new Date(now).toISOString(),
          expires_at: new Date(now + ttl).toISOString(),
          expires_ms: now + ttl,
        };
        const created = createLeaseAtomically(path, lease);
        if (created.created) {
          return { acquired: true, state: "acquired", lease, path };
        }
        const existing = readLease(path);
        let ageMs = 0;
        try { ageMs = now - statSync(path).mtimeMs; } catch { /* raced away */ }
        const stale = (existing &&
          (existing.expires_ms <= now ||
            (existing.host === this.hostname && !pidAlive(existing.pid))))
          || (!existing && ageMs > ttl);
        if (stale) {
          if (detachLease(path, existing?.lease_id ?? null)) continue;
          break;
        }
        break;
      }
    }
    return { acquired: false, state: "busy", retry_after_ms: 250 };
  }

  release(lease) {
    if (!lease || typeof lease !== "object") return false;
    const path = lease.path ?? this.paths(lease.key ?? this.name)[0];
    const existing = readLease(path);
    if (!existing) return false;
    if (lease.lease_id && existing.lease_id !== lease.lease_id) return false;
    return detachLease(path, existing.lease_id);
  }

  sweep() {
    const removed = [];
    for (const path of this.paths()) {
      const existing = readLease(path);
      if (!existing || existing.expires_ms <= this.now() ||
          (existing.host === this.hostname && !pidAlive(existing.pid))) {
        if (detachLease(path, existing?.lease_id ?? null)) removed.push(path);
      }
    }
    return removed;
  }

  async withCapacity(work, { signal = null, ttl_ms = 60_000, owner } = {}) {
    if (signal?.aborted) return { state: "cancelled" };
    const acquired = this.tryAcquire({ owner, ttl_ms });
    if (!acquired.acquired) return { state: "busy" };

    const inner = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.release(acquired.lease);
      inner.abort();
    }, ttl_ms);
    timer.unref?.();
    const onAbort = () => inner.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    const aborted = new Promise((resolvePromise) => {
      inner.signal.addEventListener("abort", () => resolvePromise({ aborted: true }), { once: true });
    });

    try {
      const result = await Promise.race([
        Promise.resolve().then(() => work({ lease: acquired.lease, signal: inner.signal })),
        aborted,
      ]);
      if (timedOut) return { state: "timeout" };
      if (inner.signal.aborted || signal?.aborted) return { state: "cancelled" };
      return { state: "completed", result };
    } catch (error) {
      if (inner.signal.aborted || signal?.aborted) {
        return { state: timedOut ? "timeout" : "cancelled", error: error?.message ?? null };
      }
      return { state: "failed", error: error?.message ?? String(error) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      this.release(acquired.lease);
    }
  }
}
