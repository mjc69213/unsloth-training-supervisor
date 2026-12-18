// Isolated CLI smoke fixture coordinator: proves the OMP host calls
// prepareSnapshot with parsed context files and binds that snapshot into
// boundary checkpoints without making any model/network call.
import { appendFileSync } from "node:fs";

export function createSemanticStreamCoordinator({ env = process.env, log } = {}) {
  const statePath = env.SUPERVISOR_OMP_FIXTURE_STATE;
  const record = (entry) => {
    if (!statePath) return;
    appendFileSync(statePath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, "utf8");
  };
  const prepared = new WeakMap();
  let latest = null;
  return {
    async prepareSnapshot(input = {}) {
      const files = Array.isArray(input.contextFiles) ? input.contextFiles : [];
      const snapshot = {
        host: "omp",
        cwd: input.cwd ?? process.cwd(),
        index: {
          entries: files.map((file, index) => ({ index, path: file.path })),
          catalog_hash: `fixture:${files.length}`,
        },
        catalog: null,
      };
      if (snapshot.index.entries.length === 0) snapshot.index.entries = [];
      prepared.set(snapshot, true);
      latest = snapshot;
      record({
        event: "prepare_snapshot",
        host: input.host ?? null,
        cwd: input.cwd ?? null,
        context_files: files.map((file) => ({ path: file.path, chars: String(file.content ?? "").length })),
        resolved_ttsr_rules_count: Array.isArray(input.resolvedTtsrRules) ? input.resolvedTtsrRules.length : 0,
        snapshot_meta: input.snapshotMeta ?? null,
        entry_count: snapshot.index.entries.length,
      });
      log?.("fixture_prepare_snapshot", {
        host: "omp",
        status: "ready",
        rule_count: snapshot.index.entries.length,
        context_files_count: files.length,
        resolved_ttsr_rules_status: input.snapshotMeta?.resolved_ttsr_rules_status ?? "unavailable",
      });
      return snapshot;
    },
    async checkCheckpoint(input = {}) {
      const snapshot = input.snapshot ?? latest;
      const bound = snapshot && prepared.has(snapshot);
      record({
        event: "checkpoint",
        host: input.host ?? null,
        phase: input.phase ?? null,
        attempt: input.attempt ?? null,
        snapshot_bound: bound,
        snapshot_hash: snapshot?.index?.catalog_hash ?? null,
        text_chars: typeof input.text === "string" ? input.text.length : 0,
        is_final: input.isFinal === true,
      });
      return { action: "allow", status: bound ? "clean" : "unavailable" };
    },
    snapshotState() {
      return { entries: latest?.index?.entries?.length ?? 0 };
    },
  };
}
