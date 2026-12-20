import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildOnDemandRuleIndex } from "../src/on-demand-rules.mjs";
import {
  createPiStructuredTrustedHostBinding,
  createPiTranscriptTrustedHostBinding,
  prepareOmpContextForUpstream,
  preparePiContextForUpstream,
  preparePiTranscriptContextForUpstream,
  validateSemanticProofs,
} from "../adapters/on-demand-prompt.mjs";
import {
  BOM_WRITE_DIAGNOSTIC_SUFFIX,
  BOM_WRITE_FULL_TEXT,
  BOM_WRITE_OBLIGATION_CLAUSE,
  BOM_WRITE_RULE_TEXT_HASH,
  BOM_WRITE_RULE_VERSION,
  BOM_WRITE_RULE_SCOPES,
  sha256Text,
  buildBomWriteRuleContract,
  checkBomWriteRule,
  classifyOrdinaryLocalPath,
  evaluateBomWriteRule,
  markBomWriteNewFile,
  probeBomWriteRuleWithMatcher,
  resolveBomSpanPreservation,
  selectBomRuleMigration,
} from "../src/production-pilot-rule.mjs";
import {
  consumeTrustedHostProof,
  createTrustedHostProofBinding,
  createTrustedHostProofIssuer,
  isTrustedHostProof,
} from "../src/trusted-host-proof.mjs";
import { resolveTrustedRuleContract } from "../src/rule-contracts.mjs";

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
const SOURCE = {
  kind: "agents_md",
  path: SOURCE_PATH,
  content: SOURCE_CONTENT,
  layer: "project",
  priority: 800,
  scope: ["request", "context"],
};

function makeGateway(handler) {
  const calls = [];
  const gatewayFactory = ({ maxTokens, timeoutMs }) => {
    const record = { maxTokens, timeoutMs };
    calls.push(record);
    return async ({ messages, signal, responseSchema }) => {
      record.messages = messages;
      record.signal = signal;
      record.responseSchema = responseSchema;
      return handler({ messages, signal, responseSchema, record, calls });
    };
  };
  return { gatewayFactory, calls };
}

function makeOmpContext(content = SOURCE_CONTENT) {
  return {
    systemPrompt: [
      "static",
      "<repo-rules>",
      `<file path="${SOURCE_PATH}">`,
      content,
      "</file>",
      "</repo-rules>",
    ].join("\n"),
    messages: [{ role: "user", content: "Please summarize." }],
    cwd: "Z:/must-not-be-used",
  };
}

function issueForSelection(selection, binding, overrides = {}) {
  const issuer = createTrustedHostProofIssuer({ host: binding.host });
  return issuer.issue({
    sourcePath: selection.identity.sourcePath,
    dedupId: selection.identity.dedupId,
    version: selection.identity.version,
    scope: selection.identity.scope,
    binding,
    ...overrides,
  });
}

function makePiTranscript(content = SOURCE_CONTENT, userText = "Please summarize.") {
  const projectSection = [
    "<project_context>",
    "Project-specific instructions and guidelines:",
    "",
    `<project_instructions path="${SOURCE_PATH}">`,
    content,
    "</project_instructions>",
    "</project_context>",
  ].join("\n");
  return {
    messages: [
      { role: "system", content: "", sections: { project_context: projectSection }, timestamp: 1 },
      { role: "user", content: userText, timestamp: 2 },
    ],
  };
}

function makeOmpBinding({ requestId, context }) {
  return createTrustedHostProofBinding({ host: "omp", requestId, context });
}

test("trusted host proof rejects JSON clones, mismatches, expiry and replay", () => {
  const providerContext = {
    systemPrompt: "original upstream context",
    messages: [{ role: "user", content: "write a script" }],
  };
  const binding = createTrustedHostProofBinding({
    host: "omp",
    requestId: "req-proof-1",
    requestText: "write a script",
    context: providerContext,
  });
  const issuer = createTrustedHostProofIssuer({ host: "omp" });
  const base = {
    sourcePath: SOURCE_PATH,
    dedupId: "odr_test_identity",
    version: BOM_WRITE_RULE_VERSION,
    scope: ["context", "request"],
    binding,
  };
  const proof = issuer.issue(base);
  assert.equal(isTrustedHostProof(proof), true);
  assert.equal(Object.isFrozen(proof), true);
  const clone = JSON.parse(JSON.stringify(proof));
  assert.deepEqual(clone, proof);
  assert.equal(isTrustedHostProof(clone), false);
  assert.equal(consumeTrustedHostProof(clone, binding).reason, "proof_invalid");

  const expectation = {
    ...binding,
    sourcePath: SOURCE_PATH,
    dedupId: "odr_test_identity",
    version: BOM_WRITE_RULE_VERSION,
    scope: ["context", "request"],
  };
  assert.equal(consumeTrustedHostProof(proof, { ...expectation, host: "pi" }).reason, "proof_host_mismatch");
  assert.equal(consumeTrustedHostProof(proof, { ...expectation, requestId: "other" }).reason, "proof_request_mismatch");
  assert.equal(consumeTrustedHostProof(proof, { ...expectation, contextFingerprint: "sha256:dead" }).reason, "proof_context_fingerprint_mismatch");
  const changedRequest = createTrustedHostProofBinding({
    host: "omp", requestId: "req-proof-1", requestText: "different request", context: providerContext,
  });
  assert.equal(consumeTrustedHostProof(proof, { ...expectation, requestFingerprint: changedRequest.requestFingerprint }).reason, "proof_request_fingerprint_mismatch");
  assert.equal(consumeTrustedHostProof(proof, { ...expectation, sourcePath: "C:/other/AGENTS.md" }).reason, "proof_source_path_mismatch");
  assert.equal(consumeTrustedHostProof(proof, { ...expectation, dedupId: "other" }).reason, "proof_dedup_mismatch");
  assert.equal(consumeTrustedHostProof(proof, { ...expectation, version: "sha256:other" }).reason, "proof_version_mismatch");
  assert.equal(consumeTrustedHostProof(proof, { ...expectation, scope: ["request"] }).reason, "proof_scope_mismatch");
  assert.equal(consumeTrustedHostProof(proof, { ...expectation, host: "omp", requestId: "req-proof-1", requestFingerprint: "", contextFingerprint: "" }).reason, "proof_expectation_invalid");

  const consumed = consumeTrustedHostProof(proof, expectation);
  assert.equal(consumed.ok, true);
  assert.equal(consumed.proof.sourcePath, SOURCE_PATH);
  assert.equal(consumeTrustedHostProof(proof, expectation).reason, "proof_consumed");

  const expired = issuer.issue({ ...base, now: 10_000, ttlMs: 100 });
  assert.equal(
    consumeTrustedHostProof(expired, { ...expectation, now: 10_101 }).reason,
    "proof_expired",
  );
  const future = issuer.issue({ ...base, now: 20_000, ttlMs: 100 });
  assert.equal(
    consumeTrustedHostProof(future, { ...expectation, now: 19_999 }).reason,
    "proof_not_yet_valid",
  );
});

test("trusted host proof accepts only exact host-bound bindings and no env/JSON production proofs", () => {
  const binding = createTrustedHostProofBinding({
    host: "omp",
    requestId: "req-env",
    requestText: "r",
    context: { systemPrompt: "c", messages: [{ role: "user", content: "r" }] },
  });
  const proof = createTrustedHostProofIssuer({ host: "omp" }).issue({
    sourcePath: SOURCE_PATH,
    dedupId: "odr_env",
    version: BOM_WRITE_RULE_VERSION,
    scope: ["request", "context"],
    binding,
  });
  const rejectedClone = validateSemanticProofs([], {
    host: "omp",
    requestId: "req-env",
    sources: [SOURCE],
    trustedHostProofs: [JSON.parse(JSON.stringify(proof))],
    trustedHostBinding: binding,
  });
  assert.equal(rejectedClone.proofs.length, 0);
  assert.equal(rejectedClone.rejected.some((item) => item.reason === "proof_invalid"), true);

  const accepted = validateSemanticProofs([], {
    host: "omp",
    requestId: "req-env",
    sources: [SOURCE],
    trustedHostProofs: [proof],
    trustedHostBinding: binding,
  });
  assert.equal(accepted.proofs.length, 1);
  assert.equal(accepted.proofs[0].evidenceKind, "trusted_host");
  assert.equal(accepted.proofs[0].sourcePath, SOURCE_PATH);
  assert.equal(accepted.rejected.length, 0);

  const selfReported = validateSemanticProofs([{
    host: "omp",
    sourcePath: SOURCE_PATH,
    dedupId: "odr_env",
    version: BOM_WRITE_RULE_VERSION,
    scope: ["request", "context"],
    status: "healthy",
    chain: "semantic_tsr",
    executionId: "exec",
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    requestId: "req-env",
    evidenceKind: "production",
  }], { host: "omp", requestId: "req-env", sources: [SOURCE] });
  assert.equal(selfReported.proofs.length, 0);
  assert.equal(selfReported.rejected[0].reason, "production_proof_untrusted");
});

test("BOM migration selection requires exactly one verbatim clause occurrence in one live source", () => {
  const selected = selectBomRuleMigration({ host: "omp", sources: [SOURCE] });
  assert.equal(selected.ok, true);
  assert.equal(selected.entry.source_kind, "magpie_memory");
  assert.equal(selected.entry.version, BOM_WRITE_RULE_VERSION);
  assert.equal(selected.entry.in_context_file, true);
  assert.equal(selected.entry.migratable, true);
  assert.deepEqual(selected.identity.scope, ["context", "request"]);
  assert.equal(selected.migrationConfig.length, 1);
  assert.equal(selected.migrationConfig[0].sourcePath, SOURCE_PATH);
  assert.equal(selected.migrationConfig[0].dedupId, selected.entry.dedup_id);
  assert.equal(selected.migrationConfig[0].version, BOM_WRITE_RULE_VERSION);
  assert.equal(selected.spanPreservation.sourcePath, SOURCE_PATH);
  assert.equal(selected.spanPreservation.dedupId, selected.entry.dedup_id);
  assert.equal(selected.spanPreservation.version, BOM_WRITE_RULE_VERSION);
  assert.equal(selected.spanPreservation.spanStart >= 0, true);
  assert.equal(selected.spanPreservation.spanEnd > selected.spanPreservation.spanStart, true);
  assert.equal(selected.spanPreservation.retainedSpanText, `- ${BOM_WRITE_DIAGNOSTIC_SUFFIX}\n`);
  assert.equal(selected.spanPreservation.retainedSpanText.includes(BOM_WRITE_OBLIGATION_CLAUSE), false);
  const forgedRetained = resolveBomSpanPreservation({
    host: "omp",
    sources: [SOURCE],
    requested: { ...selected.spanPreservation, retainedSpanText: "- forged\n" },
  });
  assert.equal(forgedRetained.ok, false);
  assert.equal(forgedRetained.reason, "bom_rule_preservation_mismatch");
  const requestedWithoutText = { ...selected.spanPreservation };
  delete requestedWithoutText.retainedSpanText;
  const recomputed = resolveBomSpanPreservation({
    host: "omp",
    sources: [SOURCE],
    requested: requestedWithoutText,
  });
  assert.equal(recomputed.ok, true);
  assert.equal(recomputed.replacement, `- ${BOM_WRITE_DIAGNOSTIC_SUFFIX}\n`);

  const duplicateSameFile = {
    ...SOURCE,
    content: [
      "# AGENTS",
      "<!-- magpie:begin -->",
      "## Memory",
      `- ${BOM_TEXT}`,
      `- ${BOM_TEXT}`,
      "<!-- magpie:end -->",
    ].join("\n"),
  };
  const sameFile = selectBomRuleMigration({ host: "omp", sources: [duplicateSameFile] });
  assert.equal(sameFile.ok, false);
  assert.equal(sameFile.reason, "bom_rule_verbatim_ambiguous");
  assert.deepEqual(sameFile.migrationConfig, []);

  const whitespaceVariant = BOM_TEXT.replace("一律带 BOM", "一律带  BOM");
  const whitespaceDuplicate = {
    ...SOURCE,
    content: [
      "# AGENTS",
      "<!-- magpie:begin -->",
      "## Memory",
      `- ${BOM_TEXT}`,
      `- ${whitespaceVariant}`,
      "<!-- magpie:end -->",
    ].join("\n"),
  };
  assert.equal(buildOnDemandRuleIndex({ host: "omp", sources: [whitespaceDuplicate] }).entries.length, 1);
  const whitespaceSelection = selectBomRuleMigration({ host: "omp", sources: [whitespaceDuplicate] });
  assert.equal(whitespaceSelection.ok, false);
  assert.equal(whitespaceSelection.reason, "bom_rule_verbatim_ambiguous");
  assert.deepEqual(whitespaceSelection.migrationConfig, []);

  const otherSource = { ...SOURCE, path: "C:/fixtures/pilot/OTHER.md" };
  const acrossFiles = selectBomRuleMigration({ host: "omp", sources: [SOURCE, otherSource] });
  assert.equal(acrossFiles.ok, false);
  assert.equal(acrossFiles.reason, "bom_rule_ambiguous");

  const duplicatePromptSource = selectBomRuleMigration({ host: "omp", sources: [SOURCE, { ...SOURCE }] });
  assert.equal(duplicatePromptSource.ok, false);
  assert.equal(duplicatePromptSource.reason, "bom_rule_verbatim_ambiguous");

  const absent = selectBomRuleMigration({ host: "omp", sources: [{ ...SOURCE, content: "# empty" }] });
  assert.equal(absent.ok, false);
  assert.equal(absent.reason, "bom_rule_missing");
});

test("real OMP and Pi AGENTS entries match the bound contract identity", () => {
  for (const host of ["omp", "pi"]) {
    const path = join(homedir(), `.${host}`, "agent", "AGENTS.md").replace(/\\/gu, "/");
    if (!existsSync(path)) continue;
    const content = readFileSync(path, "utf8");
    const source = {
      kind: "agents_md",
      path,
      content,
      layer: "global",
      priority: 800,
      scope: ["request", "context"],
    };
    const selection = selectBomRuleMigration({ host, sources: [source] });
    assert.equal(selection.ok, true, `${host} selection`);
    assert.equal(selection.identity.version, BOM_WRITE_RULE_VERSION, host);

    const contract = buildBomWriteRuleContract({
      host,
      cwd: "D:/software/Unsloth-training/supervisor",
      contextFiles: [{ path, content }],
    });
    assert.equal(contract.ok, true, `${host} contract: ${contract.reason}`);
    assert.equal(contract.identity.text_hash, contract.entry.text_hash, host);
    assert.equal(contract.identity.text_hash, sha256Text(contract.entry.text), host);
    const expectedVersion = contract.entry.version ?? null;
    assert.equal(contract.identity.version, expectedVersion, host);
    assert.ok(expectedVersion === null || expectedVersion === BOM_WRITE_RULE_VERSION, host);
    assert.deepEqual(contract.identity.scopes, [...BOM_WRITE_RULE_SCOPES], host);
    assert.equal(contract.identity.rule_id, contract.entry.rule_id, host);
    if (contract.entry.source === "magpie_memory") {
      assert.ok(contract.entry.rule_id.startsWith("mem.pub."), host);
    } else {
      assert.equal(contract.entry.rule_id, `${path}#L${selection.entry.line}`, host);
    }
    const resolved = resolveTrustedRuleContract(contract.registry, {
      source: contract.identity.source,
      rule_id: contract.identity.rule_id,
      text_hash: contract.identity.text_hash,
      version: contract.identity.version,
      effective_scopes: [...BOM_WRITE_RULE_SCOPES],
      active_scope: "tool",
    });
    assert.equal(resolved.ok, true, `${host} resolve`);
  }
});

test("deterministic BOM rule only matches verified new ordinary local PS1 writes", () => {
  const args = { path: "scripts/new.ps1", content: "Write-Host 'secret-body'" };
  const text = JSON.stringify(args);
  assert.equal(
    evaluateBomWriteRule({ scope: "tool", toolName: "write", toolArgs: args, text }).reason,
    "new_file_evidence_required",
  );
  assert.equal(markBomWriteNewFile(args), args);
  assert.deepEqual(Object.keys(args), ["path", "content"]);
  const match = evaluateBomWriteRule({ scope: "tool", toolName: "write", toolArgs: args, text });
  assert.equal(match.status, "match");
  assert.equal(match.quote, '"path":"scripts/new.ps1"');
  assert.equal(match.quote.includes("secret-body"), false);
  assert.equal(match.occurrence, 1);

  const driveArgs = markBomWriteNewFile({ path: "D:\\work\\out.ps1", content: "Write-Host hi" });
  const drive = checkBomWriteRule({
    scope: "tool", toolName: "write", toolArgs: driveArgs,
    text: JSON.stringify(driveArgs),
  });
  assert.equal(drive.status, "match");
  assert.equal(drive.quote.includes("Write-Host"), false);

  const legal = { path: "scripts/new.ps1", content: "\uFEFFWrite-Host hi" };
  markBomWriteNewFile(legal);
  assert.equal(
    evaluateBomWriteRule({ scope: "tool", toolName: "write", toolArgs: legal, text: JSON.stringify(legal) }).status,
    "no_match",
  );

  const existing = { path: "scripts/existing.ps1", content: "Write-Host hi" };
  markBomWriteNewFile(existing, { newFile: false });
  assert.equal(
    evaluateBomWriteRule({ scope: "tool", toolName: "write", toolArgs: existing, text: JSON.stringify(existing) }).reason,
    "existing_file_not_supported",
  );

  const nonPs1 = markBomWriteNewFile({ path: "scripts/readme.txt", content: "text" });
  assert.equal(
    evaluateBomWriteRule({ scope: "tool", toolName: "write", toolArgs: nonPs1, text: JSON.stringify(nonPs1) }).status,
    "no_match",
  );
  assert.equal(
    evaluateBomWriteRule({ scope: "text", toolName: "write", toolArgs: args, text }).status,
    "unknown",
  );
  assert.equal(
    evaluateBomWriteRule({ scope: "tool", toolName: "edit", toolArgs: args, text }).status,
    "no_match",
  );
  const extra = markBomWriteNewFile({ path: "a.ps1", content: "x", mode: "append" });
  assert.equal(
    evaluateBomWriteRule({ scope: "tool", toolName: "write", toolArgs: extra, text: JSON.stringify(extra) }).reason,
    "unsupported_write_args",
  );
  const duplicateKeyText = '{"path":"a.ps1","path":"a.ps1","content":"x"}';
  const duplicateArgs = markBomWriteNewFile({ path: "a.ps1", content: "x" });
  assert.equal(
    evaluateBomWriteRule({ scope: "tool", toolName: "write", toolArgs: duplicateArgs, text: duplicateKeyText }).reason,
    "path_field_not_unique",
  );
});

test("ordinary local path allowlist classifies special write forms as unknown", () => {
  for (const path of [
    "script.ps1",
    "./script.ps1",
    "../dir/script.ps1",
    "dir/sub dir/script.ps1",
    "C:/dir/script.ps1",
    "C:\\dir\\script.ps1",
    "/tmp/script.ps1",
  ]) {
    const result = classifyOrdinaryLocalPath(path);
    assert.equal(result.ok, true, path);
    assert.equal(result.applicable, true, path);
  }
  for (const path of [
    "file:///C:/x.ps1",
    "\\\\server\\share\\x.ps1",
    "//server/share/x.ps1",
    "C:relative.ps1",
    "C:/dir/x.ps1:stream",
    "C:/dir/",
    "C:/dir//x.ps1",
    "C:/dir/x.ps1#selector",
    "C:/dir/x.ps1?selector",
    "C:/dir/x.ps1 [old]",
    "~/.config/x.ps1",
    "C:/dir/x.PS1",
    "C:/CON.ps1",
    "C:/dir/ x.ps1",
    " C:/dir/x.ps1",
    "C:/dir/x.ps1.",
    "",
  ]) {
    const result = classifyOrdinaryLocalPath(path);
    assert.equal(result.ok, false, path);
  }
  const notPs1 = classifyOrdinaryLocalPath("C:/dir/file.txt");
  assert.equal(notPs1.ok, true);
  assert.equal(notPs1.applicable, false);
});

test("matcher health probe reports coverage loss when a deterministic violation is missed", async () => {
  const toolArgs = { path: "scripts/new.ps1", content: "Write-Host hi" };
  const text = JSON.stringify(toolArgs);
  const contextFiles = [{ path: SOURCE_PATH, content: SOURCE_CONTENT }];
  const violationGateway = makeGateway(({ responseSchema }) => {
    const index = responseSchema.properties.matches.items.properties.rule_index.enum[0];
    return JSON.stringify({ matches: [{ rule_index: index, quote: '"path":"scripts/new.ps1"' }] });
  });
  const confirmed = await probeBomWriteRuleWithMatcher({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles,
    request: "create a script",
    toolArgs: { ...toolArgs },
    newFile: true,
    text,
    gatewayFactory: violationGateway.gatewayFactory,
    budgetMs: 2000,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.coverage, "confirmed");
  assert.equal(confirmed.coverage_lost, false);
  assert.equal(confirmed.matcher.status, "violation");
  assert.equal(confirmed.contract.identity.text_hash, BOM_WRITE_RULE_TEXT_HASH);
  assert.equal(confirmed.contract.entry.rule_id.startsWith(SOURCE_PATH), true);

  const missedGateway = makeGateway(() => JSON.stringify({ matches: [] }));
  const missed = await probeBomWriteRuleWithMatcher({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles,
    request: "create a script",
    toolArgs: { ...toolArgs },
    newFile: true,
    text,
    gatewayFactory: missedGateway.gatewayFactory,
    budgetMs: 2000,
  });
  assert.equal(missed.ok, false);
  assert.equal(missed.coverage, "lost");
  assert.equal(missed.coverage_lost, true);
  assert.equal(missed.reason, "matcher_coverage_lost");
  assert.equal(missed.matcher.status, "clean");

  const invalidGateway = makeGateway(() => "not-json");
  const invalid = await probeBomWriteRuleWithMatcher({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles,
    request: "create a script",
    toolArgs: { ...toolArgs },
    newFile: true,
    text,
    gatewayFactory: invalidGateway.gatewayFactory,
    budgetMs: 2000,
  });
  assert.equal(invalid.coverage_lost, true);

  const zeroGateway = makeGateway(() => JSON.stringify({ matches: [] }));
  const existing = await probeBomWriteRuleWithMatcher({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles,
    request: "create a script",
    toolArgs: { ...toolArgs },
    newFile: false,
    text,
    gatewayFactory: zeroGateway.gatewayFactory,
  });
  assert.equal(existing.reason, "existing_file_not_supported");
  assert.equal(existing.coverage_lost, false);

  const special = await probeBomWriteRuleWithMatcher({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles,
    request: "create a script",
    toolArgs: { path: "file:///C:/x.ps1", content: "x" },
    newFile: true,
    gatewayFactory: zeroGateway.gatewayFactory,
  });
  assert.equal(special.coverage, "unknown");
  assert.equal(special.reason, "url_path_not_supported");

  const legal = await probeBomWriteRuleWithMatcher({
    host: "omp",
    cwd: "D:/work/demo",
    contextFiles,
    request: "create a script",
    toolArgs: { path: "scripts/new.ps1", content: "\uFEFFx" },
    newFile: true,
    gatewayFactory: zeroGateway.gatewayFactory,
  });
  assert.equal(legal.coverage, "legal");
  assert.equal(legal.coverage_lost, false);
  assert.equal(zeroGateway.calls.length, 0);
});

test("OMP and Pi adapters consume trusted host proofs and restore body on mismatch or replay", () => {
  const selection = selectBomRuleMigration({ host: "omp", sources: [SOURCE] });
  assert.equal(selection.ok, true);
  const context = makeOmpContext();
  const binding = makeOmpBinding({ requestId: "req-omp-trusted", context });
  const proof = issueForSelection(selection, binding);
  const prepared = prepareOmpContextForUpstream({
    context,
    sources: [SOURCE],
    migrationConfig: selection.migrationConfig,
    trustedHostProofs: [proof],
    trustedHostBinding: binding,
    trustedSpanPreservation: selection.spanPreservation,
    requestId: "req-omp-trusted",
  });
  assert.equal(prepared.changed, true);
  assert.equal(prepared.systemPrompt.includes(BOM_TEXT), false);
  assert.equal(prepared.systemPrompt.includes(BOM_WRITE_OBLIGATION_CLAUSE), false);
  assert.equal(prepared.systemPrompt.includes(BOM_WRITE_DIAGNOSTIC_SUFFIX), true);
  assert.equal(prepared.systemPrompt.includes(`- ${BOM_WRITE_DIAGNOSTIC_SUFFIX}`), true);
  assert.equal(prepared.systemPrompt.includes(`- ${BOM_WRITE_FULL_TEXT}`), false);
  assert.equal(prepared.systemPrompt.includes("<!-- magpie:begin -->"), true);
  assert.equal(prepared.context.messages[0].content, context.messages[0].content);

  const replay = prepareOmpContextForUpstream({
    context,
    sources: [SOURCE],
    migrationConfig: selection.migrationConfig,
    trustedHostProofs: [proof],
    trustedHostBinding: binding,
    trustedSpanPreservation: selection.spanPreservation,
    requestId: "req-omp-trusted",
  });
  assert.equal(replay.changed, false);
  assert.equal(replay.systemPrompt.includes(BOM_TEXT), true);

  const cloneBinding = makeOmpBinding({ requestId: "req-clone", context });
  const proof2 = issueForSelection(selection, cloneBinding);
  const cloned = prepareOmpContextForUpstream({
    context,
    sources: [SOURCE],
    migrationConfig: selection.migrationConfig,
    trustedHostProofs: [JSON.parse(JSON.stringify(proof2))],
    trustedHostBinding: cloneBinding,
    trustedSpanPreservation: selection.spanPreservation,
    requestId: "req-clone",
  });
  assert.equal(cloned.changed, false);
  assert.equal(cloned.systemPrompt.includes(BOM_TEXT), true);

  const swappedContext = {
    ...context,
    messages: [{ role: "user", content: "Different user message B." }],
  };
  const wrong = prepareOmpContextForUpstream({
    context: swappedContext,
    sources: [SOURCE],
    migrationConfig: selection.migrationConfig,
    trustedHostProofs: [proof2],
    trustedHostBinding: cloneBinding,
    trustedSpanPreservation: selection.spanPreservation,
    requestId: "req-clone",
  });
  assert.equal(wrong.changed, false);
  assert.equal(wrong.systemPrompt.includes(BOM_TEXT), true);

  const changedSource = {
    ...SOURCE,
    content: SOURCE_CONTENT.replace(BOM_TEXT, `${BOM_TEXT} changed`),
  };
  const changedContext = makeOmpContext(changedSource.content);
  const binding3 = makeOmpBinding({ requestId: "req-source-change", context: changedContext });
  const proof3 = issueForSelection(selection, binding3, { sourcePath: changedSource.path });
  const sourceChanged = prepareOmpContextForUpstream({
    context: changedContext,
    sources: [changedSource],
    migrationConfig: selection.migrationConfig,
    trustedHostProofs: [proof3],
    trustedHostBinding: binding3,
    trustedSpanPreservation: selection.spanPreservation,
    requestId: "req-source-change",
  });
  assert.equal(sourceChanged.changed, false);
  assert.equal(sourceChanged.systemPrompt.includes(BOM_TEXT), true);

  // Same user request, same rule, but an unrelated system-prompt change must
  // not reuse a proof bound to context A.
  const ompSystemContext = makeOmpContext();
  ompSystemContext.systemPrompt = ompSystemContext.systemPrompt.replace(
    "static",
    "static changed unrelated system prompt",
  );
  const ompSystemBinding = makeOmpBinding({
    requestId: "req-omp-system-swap",
    context,
  });
  const ompSystemProof = issueForSelection(selection, ompSystemBinding);
  const ompSystemSwap = prepareOmpContextForUpstream({
    context: ompSystemContext,
    sources: [SOURCE],
    migrationConfig: selection.migrationConfig,
    trustedHostProofs: [ompSystemProof],
    trustedHostBinding: ompSystemBinding,
    trustedSpanPreservation: selection.spanPreservation,
    requestId: "req-omp-system-swap",
  });
  assert.equal(ompSystemSwap.changed, false);
  assert.equal(ompSystemSwap.systemPrompt.includes(BOM_TEXT), true);

  const duplicateBlockContext = {
    ...context,
    systemPrompt: [
      context.systemPrompt,
      "<repo-rules>",
      `<file path="${SOURCE_PATH}">`,
      SOURCE_CONTENT,
      "</file>",
      "</repo-rules>",
    ].join("\n"),
  };
  const duplicateBlockBinding = makeOmpBinding({
    requestId: "req-omp-duplicate-block",
    context: duplicateBlockContext,
  });
  const duplicateBlockProof = issueForSelection(selection, duplicateBlockBinding);
  const duplicateBlock = prepareOmpContextForUpstream({
    context: duplicateBlockContext,
    sources: [SOURCE],
    migrationConfig: selection.migrationConfig,
    trustedHostProofs: [duplicateBlockProof],
    trustedHostBinding: duplicateBlockBinding,
    trustedSpanPreservation: selection.spanPreservation,
    requestId: "req-omp-duplicate-block",
  });
  assert.equal(duplicateBlock.changed, false);
  assert.equal(duplicateBlock.systemPrompt.includes(BOM_TEXT), true);

  const piSelection = selectBomRuleMigration({ host: "pi", sources: [SOURCE] });
  const piContext = {
    contextFiles: [{ path: SOURCE_PATH, content: SOURCE_CONTENT }],
    messages: [{ role: "user", content: "Please summarize." }],
  };
  const piBinding = createPiStructuredTrustedHostBinding({
    requestId: "req-pi-trusted",
    context: piContext,
  });
  const piProof = issueForSelection(piSelection, piBinding);
  const pi = preparePiContextForUpstream({
    context: piContext,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [piProof],
    trustedHostBinding: piBinding,
    trustedSpanPreservation: piSelection.spanPreservation,
    requestId: "req-pi-trusted",
  });
  assert.equal(pi.changed, true);
  assert.equal(pi.systemPromptOptions.contextFiles[0].content.includes(BOM_TEXT), false);
  assert.equal(pi.systemPromptOptions.contextFiles[0].content.includes(BOM_WRITE_OBLIGATION_CLAUSE), false);
  assert.equal(pi.systemPromptOptions.contextFiles[0].content.includes(BOM_WRITE_DIAGNOSTIC_SUFFIX), true);
  assert.equal(pi.systemPromptOptions.contextFiles[0].content.includes(`- ${BOM_WRITE_DIAGNOSTIC_SUFFIX}`), true);

  // Same Pi structured rule, but a proof/binding for context A must not trim
  // context B even when the caller supplies the old binding object.
  const piContextB = {
    contextFiles: [{ path: SOURCE_PATH, content: SOURCE_CONTENT }],
    messages: [{ role: "user", content: "Different Pi message B." }],
  };
  const piBindingB = createPiStructuredTrustedHostBinding({
    requestId: "req-pi-swap",
    context: piContext,
  });
  const piProofB = issueForSelection(piSelection, piBindingB);
  const piSwap = preparePiContextForUpstream({
    context: piContextB,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [piProofB],
    trustedHostBinding: piBindingB,
    trustedSpanPreservation: piSelection.spanPreservation,
    requestId: "req-pi-swap",
  });
  assert.equal(piSwap.changed, false);
  assert.equal(piSwap.systemPromptOptions.contextFiles[0].content.includes(BOM_TEXT), true);

  const duplicatePiContext = {
    contextFiles: [
      { path: SOURCE_PATH, content: SOURCE_CONTENT },
      { path: SOURCE_PATH, content: SOURCE_CONTENT },
    ],
    messages: [{ role: "user", content: "Please summarize." }],
  };
  const duplicatePiBinding = createPiStructuredTrustedHostBinding({
    requestId: "req-pi-duplicate-block",
    context: duplicatePiContext,
  });
  const duplicatePiProof = issueForSelection(piSelection, duplicatePiBinding);
  const duplicatePi = preparePiContextForUpstream({
    context: duplicatePiContext,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [duplicatePiProof],
    trustedHostBinding: duplicatePiBinding,
    trustedSpanPreservation: piSelection.spanPreservation,
    requestId: "req-pi-duplicate-block",
  });
  assert.equal(duplicatePi.changed, false);
  assert.equal(duplicatePi.systemPromptOptions.contextFiles[0].content.includes(BOM_TEXT), true);

  const piContextSystem = {
    ...piContext,
    systemPrompt: "unrelated Pi system prompt changed",
  };
  const piSystemBinding = createPiStructuredTrustedHostBinding({
    requestId: "req-pi-system-swap",
    context: piContext,
  });
  const piSystemProof = issueForSelection(piSelection, piSystemBinding);
  const piSystemSwap = preparePiContextForUpstream({
    context: piContextSystem,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [piSystemProof],
    trustedHostBinding: piSystemBinding,
    trustedSpanPreservation: piSelection.spanPreservation,
    requestId: "req-pi-system-swap",
  });
  assert.equal(piSystemSwap.changed, false);
  assert.equal(piSystemSwap.systemPromptOptions.contextFiles[0].content.includes(BOM_TEXT), true);

  const transcriptA = makePiTranscript(SOURCE_CONTENT, "Please summarize.");
  const transcriptBinding = createPiTranscriptTrustedHostBinding({
    requestId: "req-pi-transcript",
    context: transcriptA,
  });
  const transcriptProof = issueForSelection(piSelection, transcriptBinding);
  const transcript = preparePiTranscriptContextForUpstream({
    context: transcriptA,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [transcriptProof],
    trustedHostBinding: transcriptBinding,
    trustedSpanPreservation: piSelection.spanPreservation,
    requestId: "req-pi-transcript",
  });
  assert.equal(transcript.changed, true);
  assert.equal(
    transcript.context.messages[0].sections.project_context.includes(BOM_TEXT),
    false,
  );
  assert.equal(
    transcript.context.messages[0].sections.project_context.includes(BOM_WRITE_OBLIGATION_CLAUSE),
    false,
  );
  assert.equal(
    transcript.context.messages[0].sections.project_context.includes(BOM_WRITE_DIAGNOSTIC_SUFFIX),
    true,
  );

  const transcriptB = makePiTranscript(SOURCE_CONTENT, "Different transcript message B.");
  const transcriptBindingB = createPiTranscriptTrustedHostBinding({
    requestId: "req-pi-transcript-swap",
    context: transcriptA,
  });
  const transcriptProofB = issueForSelection(piSelection, transcriptBindingB);
  const transcriptSwap = preparePiTranscriptContextForUpstream({
    context: transcriptB,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [transcriptProofB],
    trustedHostBinding: transcriptBindingB,
    trustedSpanPreservation: piSelection.spanPreservation,
    requestId: "req-pi-transcript-swap",
  });
  assert.equal(transcriptSwap.changed, false);
  assert.equal(transcriptSwap.context, transcriptB);
  assert.equal(
    transcriptSwap.context.messages[0].sections.project_context.includes(BOM_TEXT),
    true,
  );

  const transcriptSystem = makePiTranscript(SOURCE_CONTENT, "Please summarize.");
  transcriptSystem.messages[0].sections = {
    ...transcriptSystem.messages[0].sections,
    unrelated: "changed unrelated system section",
  };
  const transcriptSystemBinding = createPiTranscriptTrustedHostBinding({
    requestId: "req-pi-transcript-system-swap",
    context: transcriptA,
  });
  const transcriptSystemProof = issueForSelection(piSelection, transcriptSystemBinding);
  const transcriptSystemSwap = preparePiTranscriptContextForUpstream({
    context: transcriptSystem,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [transcriptSystemProof],
    trustedHostBinding: transcriptSystemBinding,
    trustedSpanPreservation: piSelection.spanPreservation,
    requestId: "req-pi-transcript-system-swap",
  });
  assert.equal(transcriptSystemSwap.changed, false);
  assert.equal(transcriptSystemSwap.context, transcriptSystem);
  assert.equal(
    transcriptSystemSwap.context.messages[0].sections.project_context.includes(BOM_TEXT),
    true,
  );
});

test("trusted BOM migration requires preservation and rejects forged retained text", () => {
  const ompSelection = selectBomRuleMigration({ host: "omp", sources: [SOURCE] });
  const piSelection = selectBomRuleMigration({ host: "pi", sources: [SOURCE] });
  assert.equal(ompSelection.ok, true);
  assert.equal(piSelection.ok, true);
  const fullBullet = `- ${BOM_WRITE_FULL_TEXT}`;
  const forgedPreservation = {
    ...ompSelection.spanPreservation,
    retainedSpanText: "- forged diagnostic\n",
  };

  const ompMissingContext = makeOmpContext();
  const ompMissingBinding = makeOmpBinding({
    requestId: "req-omp-missing-preservation",
    context: ompMissingContext,
  });
  const ompMissingProof = issueForSelection(ompSelection, ompMissingBinding);
  const ompMissing = prepareOmpContextForUpstream({
    context: ompMissingContext,
    sources: [SOURCE],
    migrationConfig: ompSelection.migrationConfig,
    trustedHostProofs: [ompMissingProof],
    trustedHostBinding: ompMissingBinding,
    requestId: "req-omp-missing-preservation",
  });
  assert.equal(ompMissing.changed, false);
  assert.equal(ompMissing.summary.reason, "trusted_span_preservation_invalid");
  assert.equal(ompMissing.systemPrompt.includes(fullBullet), true);
  assert.equal(ompMissing.systemPrompt.includes(BOM_WRITE_OBLIGATION_CLAUSE), true);

  const ompForgedContext = makeOmpContext();
  const ompForgedBinding = makeOmpBinding({
    requestId: "req-omp-forged-preservation",
    context: ompForgedContext,
  });
  const ompForgedProof = issueForSelection(ompSelection, ompForgedBinding);
  const ompForged = prepareOmpContextForUpstream({
    context: ompForgedContext,
    sources: [SOURCE],
    migrationConfig: ompSelection.migrationConfig,
    trustedHostProofs: [ompForgedProof],
    trustedHostBinding: ompForgedBinding,
    trustedSpanPreservation: forgedPreservation,
    requestId: "req-omp-forged-preservation",
  });
  assert.equal(ompForged.changed, false);
  assert.equal(ompForged.summary.reason, "trusted_span_preservation_invalid");
  assert.equal(ompForged.systemPrompt.includes(fullBullet), true);

  const piMissingContext = {
    contextFiles: [{ path: SOURCE_PATH, content: SOURCE_CONTENT }],
    messages: [{ role: "user", content: "Please summarize." }],
  };
  const piMissingBinding = createPiStructuredTrustedHostBinding({
    requestId: "req-pi-missing-preservation",
    context: piMissingContext,
  });
  const piMissingProof = issueForSelection(piSelection, piMissingBinding);
  const piMissing = preparePiContextForUpstream({
    context: piMissingContext,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [piMissingProof],
    trustedHostBinding: piMissingBinding,
    requestId: "req-pi-missing-preservation",
  });
  assert.equal(piMissing.changed, false);
  assert.equal(piMissing.summary.reason, "trusted_span_preservation_invalid");
  assert.equal(piMissing.systemPromptOptions.contextFiles[0].content.includes(fullBullet), true);

  const piForgedBinding = createPiStructuredTrustedHostBinding({
    requestId: "req-pi-forged-preservation",
    context: piMissingContext,
  });
  const piForgedProof = issueForSelection(piSelection, piForgedBinding);
  const piForged = preparePiContextForUpstream({
    context: piMissingContext,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [piForgedProof],
    trustedHostBinding: piForgedBinding,
    trustedSpanPreservation: {
      ...piSelection.spanPreservation,
      retainedSpanText: "- forged diagnostic\n",
    },
    requestId: "req-pi-forged-preservation",
  });
  assert.equal(piForged.changed, false);
  assert.equal(piForged.summary.reason, "trusted_span_preservation_invalid");
  assert.equal(piForged.systemPromptOptions.contextFiles[0].content.includes(fullBullet), true);

  const transcriptMissing = makePiTranscript(SOURCE_CONTENT, "Please summarize.");
  const transcriptMissingBinding = createPiTranscriptTrustedHostBinding({
    requestId: "req-pi-transcript-missing-preservation",
    context: transcriptMissing,
  });
  const transcriptMissingProof = issueForSelection(piSelection, transcriptMissingBinding);
  const transcriptNoPreservation = preparePiTranscriptContextForUpstream({
    context: transcriptMissing,
    sources: [SOURCE],
    migrationConfig: piSelection.migrationConfig,
    trustedHostProofs: [transcriptMissingProof],
    trustedHostBinding: transcriptMissingBinding,
    requestId: "req-pi-transcript-missing-preservation",
  });
  assert.equal(transcriptNoPreservation.changed, false);
  assert.equal(transcriptNoPreservation.summary.reason, "trusted_span_preservation_invalid");
  assert.equal(
    transcriptNoPreservation.context.messages[0].sections.project_context.includes(fullBullet),
    true,
  );
});
