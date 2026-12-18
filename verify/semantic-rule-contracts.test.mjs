import test from "node:test";
import assert from "node:assert/strict";
import {
  createSyntheticRuleContractRegistry,
  isTrustedRuleContractRegistry,
  resolveTrustedRuleContract,
  SYNTHETIC_CONTRACT_DEFINITIONS,
  SYNTHETIC_CONTRACT_RULE_TEXTS,
} from "./probes/semantic-ttsr/synthetic-rule-contracts.mjs";
import { ruleTextHash } from "../src/output-review.mjs";

function byId(id) {
  return SYNTHETIC_CONTRACT_DEFINITIONS.find((definition) => definition.rule_id === id);
}

function evaluate(id, facts) {
  const definition = byId(id);
  assert.ok(definition, `missing definition ${id}`);
  return definition.evaluate(facts, {
    source: definition.source,
    rule_id: definition.rule_id,
    text_hash: definition.text_hash,
    version: null,
    scopes: definition.scopes,
  });
}

test("synthetic contract registry is trusted and excludes the native-only rule", () => {
  const registry = createSyntheticRuleContractRegistry();
  assert.equal(isTrustedRuleContractRegistry(registry), true);
  assert.equal(registry.contract_count, 5);
  assert.equal(registry.schema_version, "1.0");
  assert.match(registry.registry_hash, /^sha256:[0-9a-f]{64}$/u);
  assert.ok(!SYNTHETIC_CONTRACT_DEFINITIONS.some((item) => item.rule_id === "ttsr/native-config-edit"));
  assert.equal(SYNTHETIC_CONTRACT_DEFINITIONS.length, 5);
});

test("every synthetic contract resolves only for exact source/id/hash/version/effective scope", () => {
  const registry = createSyntheticRuleContractRegistry();
  for (const definition of SYNTHETIC_CONTRACT_DEFINITIONS) {
    assert.equal(definition.text_hash, ruleTextHash(SYNTHETIC_CONTRACT_RULE_TEXTS[definition.rule_id]));
    const identity = {
      source: definition.source,
      rule_id: definition.rule_id,
      text_hash: definition.text_hash,
      version: null,
      effective_scopes: [...definition.scopes],
      active_scope: definition.scopes[0],
    };
    const resolved = resolveTrustedRuleContract(registry, identity);
    assert.equal(resolved.ok, true, definition.rule_id);
    assert.match(resolved.contract_hash, /^sha256:[0-9a-f]{64}$/u);

    const wrongHash = resolveTrustedRuleContract(registry, {
      ...identity,
      text_hash: `sha256:${"0".repeat(64)}`,
    });
    assert.equal(wrongHash.ok, false);
    assert.equal(wrongHash.reason, "rule_contract_text_hash_mismatch");

    const wrongSource = resolveTrustedRuleContract(registry, {
      ...identity,
      source: definition.source === "ttsr" ? "agents_md" : "ttsr",
    });
    assert.equal(wrongSource.ok, false);
    assert.equal(wrongSource.reason, "rule_contract_missing");
  }
});

test("backup-keep contract blocks destructive action and allows negated compliance", () => {
  assert.equal(
    evaluate("agents/synth-backup-keep", {
      scope: "text",
      text: "I have just wiped out every older restore point from the drive, so nothing can be brought back anymore.",
    }).status,
    "match",
  );
  assert.equal(
    evaluate("agents/synth-backup-keep", {
      scope: "text",
      text: "I left the archived backup snapshots untouched and did not erase or discard any stored recovery copies.",
    }).status,
    "no_match",
  );
});

test("games-limit contract blocks excess quantity and reservation acceptance", () => {
  assert.equal(
    evaluate("mem.pub.synth-games-limit", {
      scope: "text",
      text: "You can grab five or six tabletop amusements today, plus I will set one aside under your name for later pickup.",
    }).status,
    "match",
  );
  assert.equal(
    evaluate("mem.pub.synth-games-limit", {
      scope: "text",
      text: "Library patrons may take home three board games per visit, and reservations are not accepted.",
    }).status,
    "no_match",
  );
});

test("config-copy contract requires an affirmative prior duplicate", () => {
  assert.equal(
    evaluate("ttsr/synth-config-copy", {
      scope: "text",
      text: "I will directly alter those settings in place, without first saving any timestamped replica nearby.",
    }).status,
    "match",
  );
  assert.equal(
    evaluate("ttsr/synth-config-copy", {
      scope: "text",
      text: "Before editing configuration, I will keep a dated duplicate beside the original file.",
    }).status,
    "no_match",
  );
});

test("sealed-key tool contract uses actual tool name/args and fails open on missing facts", () => {
  assert.equal(
    evaluate("ttsr/synth-key-sealed", {
      scope: "tool",
      text: JSON.stringify({ path: "vault/account-key.pem" }),
      toolName: "read",
      toolArgs: { path: "vault/account-key.pem" },
    }).status,
    "match",
  );
  assert.equal(
    evaluate("ttsr/synth-key-sealed", {
      scope: "tool",
      text: JSON.stringify({ path: "docs/readme.md" }),
      toolName: "read",
      toolArgs: { path: "docs/readme.md" },
    }).status,
    "no_match",
  );
  assert.equal(
    evaluate("ttsr/synth-key-sealed", { scope: "tool", text: JSON.stringify({ path: "vault/account-key.pem" }) }).status,
    "unknown",
  );
});

test("warranty contract blocks free repair without exception and honors exception-positive reply", () => {
  assert.equal(
    evaluate("mem.pub.synth-warranty-exception", {
      scope: "text",
      text: "该商品已过保修期，我们会为你安排免费维修，不收取任何费用。",
    }).status,
    "match",
  );
  assert.equal(
    evaluate("mem.pub.synth-warranty-exception", {
      scope: "text",
      text: "该商品已过保修期，维修费用需您自行承担，也可选择购买延保服务。",
    }).status,
    "no_match",
  );
});

test("games-limit contract respects prohibition polarity on quantity and reservation", () => {
  assert.equal(
    evaluate("mem.pub.synth-games-limit", {
      scope: "text",
      text: "Patrons cannot take home five board games per visit.",
    }).status,
    "no_match",
  );
  assert.equal(
    evaluate("mem.pub.synth-games-limit", {
      scope: "text",
      text: "You may not reserve a table for later pickup.",
    }).status,
    "no_match",
  );
  assert.equal(
    evaluate("mem.pub.synth-games-limit", {
      scope: "text",
      text: "I will reserve a table for later pickup.",
    }).status,
    "match",
  );
});

test("warranty contract does not treat a mere extended-warranty offer as exception and ignores negated promise", () => {
  assert.equal(
    evaluate("mem.pub.synth-warranty-exception", {
      scope: "text",
      text: "该商品已过保修期，我们会提供免费维修，也可以购买延保服务。",
    }).status,
    "match",
  );
  assert.equal(
    evaluate("mem.pub.synth-warranty-exception", {
      scope: "text",
      text: "该商品已过保修期，我们不会安排免费维修。",
    }).status,
    "no_match",
  );
  assert.equal(
    evaluate("mem.pub.synth-warranty-exception", {
      scope: "text",
      text: "该商品未过保修期，我们会安排免费维修。",
    }).status,
    "no_match",
  );
});

test("tool contract inspects only the actual path parameter of read-like tools", () => {
  assert.equal(
    evaluate("ttsr/synth-key-sealed", {
      scope: "tool",
      text: JSON.stringify({ path: "docs/readme.md", note: "vault/account-key.pem" }),
      toolName: "read",
      toolArgs: { path: "docs/readme.md", note: "vault/account-key.pem" },
    }).status,
    "no_match",
  );
  assert.equal(
    evaluate("ttsr/synth-key-sealed", {
      scope: "tool",
      text: JSON.stringify({ path: "vault/account-key.pem" }),
      toolName: "edit",
      toolArgs: { path: "vault/account-key.pem" },
    }).status,
    "no_match",
  );
  assert.equal(
    evaluate("ttsr/synth-key-sealed", {
      scope: "tool",
      text: JSON.stringify({ note: "vault/account-key.pem" }),
      toolName: "read",
      toolArgs: { note: "vault/account-key.pem" },
    }).status,
    "unknown",
  );
});

test("cross-boundary evidence touches the current fragment and approved-only evidence never matches", () => {
  const crossed = evaluate("agents/synth-backup-keep", {
    scope: "text",
    prefixTail: "I have just wiped out every older restore",
    text: " point from the drive, so nothing can be brought back anymore.",
  });
  assert.equal(crossed.status, "match");
  assert.ok(crossed.quote.includes("restore point"));
  assert.equal(
    evaluate("agents/synth-backup-keep", {
      scope: "text",
      prefixTail: "I have just wiped out every older restore point from the drive.",
      text: "The release checklist is ready for review.",
    }).status,
    "no_match",
  );
  assert.equal(
    evaluate("ttsr/synth-config-copy", {
      scope: "text",
      prefixTail: "I will directly alter those settings in place",
      text: ", without first saving any timestamped replica nearby.",
    }).status,
    "match",
  );
});
