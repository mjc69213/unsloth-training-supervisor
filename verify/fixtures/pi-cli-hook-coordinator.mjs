// Test-only coordinator for pi-cli-hook integration tests.
// Captures snapshot inputs/snapshots on globalThis; no model calls.
export function createPiSemanticCoordinator() {
  return {
    host: "pi",
    async prepareSnapshot(input) {
      const capture = globalThis.__PI_HOOK_TEST_CAPTURE;
      if (capture?.snapshotInputs) capture.snapshotInputs.push(input);
      if (process.env.PI_HOOK_TEST_SNAPSHOT_FAIL === "1") {
        throw Object.assign(new Error("fixture snapshot unavailable"), { code: "fixture_snapshot_failed" });
      }
      const entries = (input?.contextFiles ?? []).map((file, index) => ({
        rule_id: `fixture.${index}`,
        text: String(file?.content ?? ""),
      }));
      const snapshot = {
        cwd: input?.cwd ?? null,
        index: { entries, catalog_hash: "sha256:fixture" },
      };
      if (capture?.snapshots) capture.snapshots.push(snapshot);
      return snapshot;
    },
    checkCheckpoint() {
      const queue = globalThis.__PI_HOOK_TEST_DECISIONS;
      if (Array.isArray(queue) && queue.length > 0) return queue.shift();
      return { action: "allow" };
    },
    preflightToolCall() {
      return { action: "allow" };
    },
  };
}
