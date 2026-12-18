// RFC 8785 (JCS) canonicalization via the audited `canonicalize` package
// (er-dtman/canonicalize@5.1.0), pinned in supervisor/package.json. The local
// rules registry uses the same RFC 8785 digest, so replay and registry hashes
// share one canonical form.
import canonicalizeValue from "canonicalize";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export function canonicalize(value) {
  const text = canonicalizeValue(value);
  if (typeof text !== "string") throw new Error("JCS: canonicalize returned a non-string");
  return text;
}

export function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function hashObject(value) {
  return `sha256:${sha256Hex(canonicalize(value))}`;
}

export function hashFile(path) {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}