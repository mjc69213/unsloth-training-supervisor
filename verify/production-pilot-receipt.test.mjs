import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  BOM_WRITE_RULE_TEXT_HASH,
  BOM_WRITE_RULE_VERSION,
  selectBomRuleMigration,
} from "../src/production-pilot-rule.mjs";
import {
  createPilotSessionState,
  createProductionPilotAttempt,
} from "../adapters/production-pilot-wiring.mjs";

const BOM_TEXT =
  "PowerShell 5.1 写 .ps1 一律带 BOM 落盘；ParserError 行号错位且文本看不出缺陷先怀疑编码，别重构逻辑。见 skill `powershell-recycle-bin`。 (why: 2026-11-17 行号错位排查 30 分钟，根因无 BOM。)";
const SOURCE_PATH = "C:/fixtures/pilot/AGENTS.md";
const SOURCE_CONTENT = [
  "# AGENTS",
  "<!-- magpie:begin -->",
  "## Memory",
  `- ${BOM_TEXT}`,
  "<!-- magpie:end -->",
].join("\n");
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";

function sha256(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function makeOmpContext() {
  return {
    systemPrompt: [
      "static",
      "<repo-rules>",
      `<file path="${SOURCE_PATH}">`,
      SOURCE_CONTENT,
      "</file>",
      "</repo-rules>",
    ].join("\n"),
    tools: [{ name: "write", parameters: { path: "string", content: "string" } }],
    messages: [{ role: "user", content: "Create a PowerShell script." }],
  };
}

function makeGateway() {
  const calls = [];
  const gatewayFactory = () => async ({ messages, responseSchema }) => {
    calls.push({ messages, responseSchema });
    const indices = responseSchema?.properties?.matches?.items?.properties?.rule_index?.enum;
    assert.ok(Array.isArray(indices) && indices.length === 1);
    return JSON.stringify({
      matches: [{
        rule_index: indices[0],
        quote: "\"path\":\"pilot-health/new.ps1\"",
      }],
    });
  };
  return { gatewayFactory, calls };
}

function makeAttempt({ verifyNativeWrite }) {
  const events = [];
  const context = makeOmpContext();
  const gateway = makeGateway();
  const attempt = createProductionPilotAttempt({
    host: "omp",
    cwd: "C:/fixtures/pilot",
    context,
    session: createPilotSessionState({ host: "omp", cwd: "C:/fixtures/pilot" }),
    gatewayFactory: gateway.gatewayFactory,
    verifyNativeWrite,
    requestIdFactory: () => REQUEST_ID,
    log: (event, payload) => events.push({ event, ...payload }),
  });
  return { attempt, events, context, gateway };
}

test("pilot_migrated carries verified production receipt fields without proof or prompt", async () => {
  const { attempt, events, gateway } = makeAttempt({
    verifyNativeWrite: () => ({
      ok: true,
      host: "omp",
      toolName: "write",
      source: "builtin",
      active: true,
    }),
  });
  const prepared = await attempt.prepare({});
  assert.equal(prepared.applied, true);
  assert.equal(gateway.calls.length, 1);
  assert.equal(JSON.stringify(gateway.calls).includes("Create a PowerShell script."), false);

  const selection = selectBomRuleMigration({
    host: "omp",
    sources: [{
      kind: "agents_md",
      layer: "project",
      priority: 800,
      scope: ["request", "context"],
      path: SOURCE_PATH,
      content: SOURCE_CONTENT,
    }],
  });
  assert.equal(selection.ok, true);
  const receipt = events.find((item) => item.status === "pilot_migrated");
  assert.ok(receipt);
  assert.equal(receipt.event, "semantic_stream");
  assert.equal(receipt.action, "allow");
  assert.equal(receipt.request_id, REQUEST_ID);
  assert.equal(receipt.evidence_kind, "production");
  assert.equal(receipt.dedup_id, selection.identity.dedupId);
  assert.equal(receipt.version, BOM_WRITE_RULE_VERSION);
  assert.deepEqual(receipt.scope, selection.identity.scope);
  assert.equal(receipt.source_path_sha256, sha256(SOURCE_PATH));
  assert.equal(receipt.source_kind, selection.entry.source_kind);
  assert.match(receipt.source_kind, /^[A-Za-z0-9_.:-]{1,80}$/u);
  assert.equal(receipt.native_write_host, "omp");
  assert.equal(receipt.native_write_tool, "write");
  assert.equal(receipt.native_write_source, "builtin");
  assert.equal(receipt.native_write_source_path_sha256, undefined);
  assert.equal(receipt.rule_ids.length, 1);
  assert.deepEqual(receipt.rule_ids, [selection.entry.id]);
  assert.notEqual(
    receipt.rule_ids[0],
    `${selection.identity.sourcePath}#L${selection.entry.line}`,
  );
  assert.equal(typeof receipt.model_calls, "number");
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes(BOM_TEXT), false);
  assert.equal(serialized.includes("Create a PowerShell script."), false);
  for (const forbidden of [
    "proof", "nonce", "token", "requestFingerprint", "contextFingerprint",
    "issuedAt", "expiresAt", "executionId",
  ]) {
    assert.equal(serialized.includes(`"${forbidden}"`), false, forbidden);
  }
});

test("pilot_migrated is not emitted when native write verifier fails", async () => {
  const { attempt, events, gateway } = makeAttempt({
    verifyNativeWrite: () => ({ ok: false, reason: "native_write_not_builtin" }),
  });
  const prepared = await attempt.prepare({});
  assert.equal(prepared.applied, false);
  assert.equal(gateway.calls.length, 0);
  assert.equal(events.some((item) => item.status === "pilot_migrated"), false);
});

test("pilot_migrated hashes verifier sourcePath without logging the raw path", async () => {
  const context = makeOmpContext();
  const events = [];
  const gateway = makeGateway();
  const session = createPilotSessionState({ host: "omp", cwd: "C:/fixtures/pilot" });
  const attempt = createProductionPilotAttempt({
    host: "omp",
    cwd: "C:/fixtures/pilot",
    context,
    session,
    gatewayFactory: gateway.gatewayFactory,
    verifyNativeWrite: () => ({
      ok: true,
      host: "omp",
      toolName: "write",
      source: "builtin",
      sourcePath: "builtin:write",
      active: true,
    }),
    requestIdFactory: () => REQUEST_ID,
    log: (event, payload) => events.push({ event, ...payload }),
  });
  const prepared = await attempt.prepare({});
  assert.equal(prepared.applied, true);
  const receipt = events.find((item) => item.status === "pilot_migrated");
  assert.ok(receipt);
  assert.equal(receipt.native_write_host, "omp");
  assert.equal(receipt.native_write_source_path_sha256, sha256("builtin:write"));
  assert.equal(JSON.stringify(events).includes("builtin:write"), false);
});

test("pilot_migrated rejects verifier provenance for a different host", async () => {
  const { attempt, events } = makeAttempt({
    verifyNativeWrite: () => ({
      ok: true,
      host: "pi",
      toolName: "write",
      source: "builtin",
      active: true,
    }),
  });
  const prepared = await attempt.prepare({});
  assert.equal(prepared.applied, false);
  assert.equal(prepared.reason, "native_write_host_mismatch");
  assert.equal(events.some((item) => item.status === "pilot_migrated"), false);
});

test("BOM rule identity hash stays bound to the selected source clause", () => {
  assert.equal(typeof BOM_WRITE_RULE_TEXT_HASH, "string");
  assert.equal(BOM_WRITE_RULE_TEXT_HASH.startsWith("sha256:"), true);
});
