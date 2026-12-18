#!/usr/bin/env node
// Minimal targeted assertions over the sanitized presentation evidence.
// Fails on schema drift, missing isolation, or a claim the raw evidence cannot support.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const evidenceDir = process.argv[2] ?? join(here, "..", "..", "evidence", "presentation");
const failures = [];
let checks = 0;

function expect(label, condition, detail = "") {
  checks += 1;
  if (!condition) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
}

function load(name) {
  const path = join(evidenceDir, `${name}.evidence.json`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    failures.push(`load ${name}: ${error.message}`);
    return null;
  }
}

const files = [
  "omp-native",
  "pi-native",
  "omp-observe",
  "pi-observe",
  "omp-rewrite",
  "pi-rewrite",
  "omp-renderer",
  "pi-renderer",
];

for (const name of files) {
  const evidence = load(name);
  if (!evidence) continue;
  const [host, scenario] = name.split("-");

  expect(`${name} schemaVersion`, evidence.schemaVersion === 1);
  expect(`${name} host`, evidence.host === host);
  expect(`${name} scenario`, evidence.scenario === scenario);
  expect(`${name} exit`, evidence.exitCode === 0);
  expect(`${name} stderr empty`, evidence.process?.stderrBytes === 0);
  expect(`${name} stream parse`, evidence.stream?.unparseableLines === 0);
  expect(`${name} hooks parse`, evidence.hooks?.unparseableLines === 0);
  expect(`${name} no raw text fields`, !JSON.stringify(evidence).includes("Reply with exactly"));
  expect(`${name} no prompt marker in evidence`, !JSON.stringify(evidence).includes("PRESENT_PROBE_7C1D"));
  expect(
    `${name} correlation runId`,
    typeof evidence.correlation?.runId === "string" && evidence.correlation.runId.length === 12,
  );
  expect(
    `${name} correlation stream hash`,
    typeof evidence.correlation?.streamSha256_12 === "string" &&
      evidence.correlation.streamSha256_12.length === 12,
  );
  expect(
    `${name} correlation hook hash matches presence`,
    evidence.hooks?.present
      ? typeof evidence.correlation?.hookSha256_12 === "string"
      : evidence.correlation?.hookSha256_12 === null,
  );
  expect(
    `${name} final len 18 or 23`,
    [18, 23].includes(evidence.stream?.finalAssistantMessage?.textLen),
  );

  const textStart = evidence.stream?.firstTextStreamEvent;
  const firstText = evidence.stream?.firstTextBearingEvent;
  const final = evidence.stream?.finalAssistantMessage;
  expect(`${name} text_start observed`, textStart?.streamType === "text_start");
  expect(`${name} first text delta observed`, firstText?.streamType === "text_delta");
  expect(
    `${name} text_start precedes first delta`,
    textStart && firstText ? textStart.line < firstText.line : false,
  );
  expect(`${name} final message_end present`, final !== null && final !== undefined);
  expect(
    `${name} final after first delta`,
    final && firstText ? final.line > firstText.line : false,
  );

  if (scenario === "native") {
    expect(`${name} no extension`, evidence.hooks?.present === false);
    expect(`${name} native extensions flag`, evidence.command?.extensionsIsolated === "no_extensions_flag");
    expect(`${name} native original final`, final?.marker === true && final?.rewritten === false);
  }

  if (scenario === "observe") {
    expect(`${name} hooks present`, evidence.hooks?.present === true && evidence.hooks.eventCount > 0);
    expect(`${name} hook turn_start`, evidence.hooks?.turnStart?.turnIndex === 0);
    expect(`${name} hook turn_end`, evidence.hooks?.turnEnd?.toolResultCount === 0);
    expect(`${name} hook text_start`, evidence.hooks?.firstTextStart != null);
    expect(
      `${name} hook marker update at or after text_start`,
      evidence.hooks?.firstMarkerBearingUpdate != null &&
        evidence.hooks.firstMarkerBearingUpdate.seq >= evidence.hooks.firstTextStart.seq,
    );
    expect(`${name} observe original final`, final?.marker === true && final?.rewritten === false);
  }

  if (scenario === "rewrite") {
    expect(`${name} streamed original`, evidence.stream?.streamedText?.marker === true);
    expect(`${name} streamed not rewritten`, evidence.stream?.streamedText?.rewritten === false);
    expect(`${name} final rewritten`, final?.marker === false && final?.rewritten === true);
    expect(`${name} final differs`, evidence.stream?.finalDiffersFromStreamedDeltas === true);
    expect(`${name} rewrite input observed`, evidence.presentation?.rewrite?.input !== null);
    expect(
      `${name} rewrite reflects final`,
      evidence.presentation?.rewrite?.finalMessageReflectsRewrite === true,
    );
    expect(
      `${name} rewrite not in deltas`,
      evidence.presentation?.rewrite?.streamedDeltasReflectRewrite === false,
    );
    expect(
      `${name} rewrite classified post-stream`,
      evidence.presentation?.preFirstDisplayIntercept === "documented_post_stream_final_rewrite",
    );
  }

  if (scenario === "renderer") {
    expect(`${name} json mode`, evidence.presentation?.displayTransform?.mode === "json");
    expect(`${name} no ui`, evidence.presentation?.displayTransform?.hasUI === false);
    expect(`${name} renderer not invoked`, evidence.presentation?.displayTransform?.invocations === 0);
    expect(`${name} stream unaffected`, evidence.presentation?.displayTransform?.streamAffected === false);
    expect(`${name} renderer original final`, final?.marker === true && final?.rendered === false);
    expect(
      `${name} renderer classified display-only`,
      evidence.presentation?.preFirstDisplayIntercept === "display_only_not_invoked_in_json_cli",
    );
  }
}

if (failures.length > 0) {
  console.error(`FAIL ${failures.length}/${checks}`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log(`PASS ${checks}/${checks} checks across ${files.length} evidence files`);