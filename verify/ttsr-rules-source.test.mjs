import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadHostTtsrRules,
  loadOmpHostTtsrRules,
  loadPiTtsrRules,
  parseFrontmatter,
} from "../src/ttsr-rules-source.mjs";
import { buildPiSnapshotInput, preparePiSnapshot } from "../adapters/pi-semantic-coordinator.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "ttsr-rules-source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRule(dir, name, text) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text, "utf8");
}

test("loadPiTtsrRules loads ruleRoots with disabledRules/skip/overrides and last-root-wins", (t) => {
  const home = tempDir(t);
  const root1 = join(home, "root1");
  const root2 = join(home, "root2");
  writeRule(root1, "alpha.md", "---\ndescription: Alpha One\nscope:\n  - text\n  - tool\ninterruptMode: always\n---\nAlpha one body\n");
  writeRule(root2, "alpha.md", "---\ndescription: Alpha Two\nscope:\n  - text\n  - tool\ninterruptMode: never\n---\nAlpha two body\n");
  writeRule(root1, "beta.md", "---\ndescription: Beta\ninterruptMode: always\n---\nBeta body\n");
  writeRule(root1, "disabled.md", "---\ndescription: Disabled\n---\nDisabled body\n");
  writeRule(root1, "skipped.md", "---\ndescription: Skipped\n---\nSkipped body\n");
  writeRule(root1, "off.md", "---\ndisabled: true\n---\nOff body\n");
  writeRule(root1, "empty.md", "---\ndescription: Empty\n---\n\n");
  const configPath = join(home, ".pi", "agent", "ttsr.json");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    ruleRoots: [root1, root2],
    disabledRules: ["disabled"],
    skip: ["skipped"],
    overrides: {
      alpha: { priority: 123, interruptMode: "prose-only" },
    },
  }), "utf8");

  const result = loadPiTtsrRules({ home, cwd: home, env: {} });
  assert.equal(result.status, "ok");
  assert.equal(result.reason, undefined);
  assert.deepEqual(result.rules.map((rule) => rule.name), ["alpha", "beta"]);

  const alpha = result.rules[0];
  assert.equal(alpha.id, "ttsr.alpha");
  assert.equal(alpha.name, "alpha");
  assert.equal(alpha.text, "Alpha two body");
  assert.equal(alpha.content, "Alpha two body");
  assert.deepEqual(alpha.scope, ["text,tool"]);
  assert.equal(alpha.scope_raw, "text,tool");
  assert.equal(alpha.interruptMode, "prose-only");
  assert.equal(alpha.interrupt_mode, "prose-only");
  assert.equal(alpha.priority, 123);
  assert.equal(alpha.metadata.description, "Alpha Two");
  assert.equal(alpha.metadata.override.priority, 123);

  const beta = result.rules[1];
  assert.equal(beta.priority, 700);
  assert.equal(beta.interruptMode, "always");
  assert.equal(beta.metadata.description, "Beta");
  assert.equal(parseFrontmatter("plain body").body, "plain body");
});

test("loadPiTtsrRules expands ~ and <cwd> ruleRoots", (t) => {
  const home = tempDir(t);
  const cwd = join(home, "project");
  writeRule(join(home, "extra"), "home-rule.md", "---\ndescription: Home\n---\nHome body\n");
  writeRule(join(cwd, "rules"), "cwd-rule.md", "---\ndescription: Cwd\n---\nCwd body\n");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "ttsr.json"), JSON.stringify({
    ruleRoots: ["~/extra", "<cwd>/rules"],
  }), "utf8");

  const result = loadPiTtsrRules({ home, cwd, env: {} });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.rules.map((rule) => rule.name), ["home-rule", "cwd-rule"]);
});

test("loadPiTtsrRules reports missing config / missing rule dirs as unavailable", (t) => {
  const home = tempDir(t);
  const missingConfig = loadPiTtsrRules({ home, cwd: home, env: {} });
  assert.equal(missingConfig.status, "unavailable");
  assert.equal(missingConfig.reason, "config_missing");
  assert.deepEqual(missingConfig.rules, []);

  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "ttsr.json"), JSON.stringify({
    ruleRoots: [join(home, "does-not-exist")],
  }), "utf8");
  const missingRoots = loadPiTtsrRules({ home, cwd: home, env: {} });
  assert.equal(missingRoots.status, "unavailable");
  assert.equal(missingRoots.reason, "rule_roots_missing");
  assert.deepEqual(missingRoots.rules, []);
});

test("loadHostTtsrRules loads OMP host rule dir and maps rule fields", (t) => {
  const home = tempDir(t);
  const rulesDir = join(home, ".omp", "agent", "rules");
  writeRule(rulesDir, "host-rule.md", "---\ndescription: Host Rule\nscope: request,context\ninterruptMode: always\nagents:\n  - main\n---\nHost rule body\n");
  writeRule(rulesDir, "disabled-host.md", "---\ndisabled: true\n---\nDisabled body\n");
  writeRule(rulesDir, "empty-host.md", "---\n---\n");
  writeRule(rulesDir, "_ignored.md", "---\ndescription: Ignored\n---\nIgnored body\n");
  writeRule(rulesDir, ".hidden.md", "---\ndescription: Hidden\n---\nHidden body\n");

  const result = loadHostTtsrRules("omp", { home, env: {} });
  assert.equal(result.status, "ok");
  assert.equal(result.rules.length, 1);
  const rule = result.rules[0];
  assert.equal(rule.id, "ttsr.host-rule");
  assert.equal(rule.name, "host-rule");
  assert.equal(rule.text, "Host rule body");
  assert.equal(rule.content, "Host rule body");
  assert.deepEqual(rule.scope, ["request,context"]);
  assert.equal(rule.interruptMode, "always");
  assert.equal(rule.priority, 700);
  assert.equal(rule.metadata.description, "Host Rule");
  assert.deepEqual(rule.metadata.agents, ["main"]);
  assert.deepEqual(loadOmpHostTtsrRules({ home, env: {} }), result);

  const missing = loadHostTtsrRules("omp", { home: tempDir(t), env: {} });
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.reason, "rules_dir_missing");
  assert.deepEqual(missing.rules, []);
});

test("buildPiSnapshotInput prefers explicit resolvedTtsrRules over the loader", (t) => {
  const explicit = [{
    id: "ttsr.explicit",
    name: "explicit",
    text: "Explicit body",
    content: "Explicit body",
    scope: ["request"],
    interruptMode: "always",
    priority: 900,
    metadata: {},
  }];
  let called = 0;
  const input = buildPiSnapshotInput({ resolvedTtsrRules: explicit }, {
    cwd: tempDir(t),
    ttsrRulesLoader() {
      called += 1;
      return { status: "unavailable", rules: [], reason: "should_not_load" };
    },
  });
  assert.equal(called, 0);
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_status, "provided");
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_source, "context.resolvedTtsrRules");
  assert.deepEqual(input.resolvedTtsrRules, explicit);
});

test("buildPiSnapshotInput loads Pi TTSR rules when context does not provide them", (t) => {
  const home = tempDir(t);
  const rulesDir = join(home, "rules");
  writeRule(rulesDir, "loaded.md", "---\ndescription: Loaded\ninterruptMode: always\n---\nLoaded body\n");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "ttsr.json"), JSON.stringify({
    ruleRoots: [rulesDir],
  }), "utf8");

  const input = buildPiSnapshotInput({ messages: [] }, { cwd: home, home, env: {} });
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_status, "advisory");
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_reason, "directory_advisory");
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_source, "src/ttsr-rules-source.mjs");
  assert.equal(input.resolvedTtsrRules.length, 1);
  assert.equal(input.resolvedTtsrRules[0].name, "loaded");
  assert.equal(input.resolvedTtsrRules[0].text, "Loaded body");
});

test("buildPiSnapshotInput marks caller-supplied TTSR loader as provided", (t) => {
  const rules = [{
    id: "ttsr.caller",
    name: "caller",
    text: "Caller body",
    content: "Caller body",
    scope: ["text", "tool"],
  }];
  const input = buildPiSnapshotInput({ messages: [] }, {
    cwd: tempDir(t),
    ttsrRulesLoader() {
      return { status: "ok", rules };
    },
  });
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_status, "provided");
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_source, "src/ttsr-rules-source.mjs");
  assert.deepEqual(input.resolvedTtsrRules, rules);
});

test("preparePiSnapshot forwards loaded TTSR rules and logs status", async (t) => {
  const home = tempDir(t);
  const rulesDir = join(home, "rules");
  writeRule(rulesDir, "prepared.md", "---\ndescription: Prepared\n---\nPrepared body\n");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "ttsr.json"), JSON.stringify({
    ruleRoots: [rulesDir],
  }), "utf8");
  let seenInput = null;
  const logged = [];
  const coordinator = {
    async prepareSnapshot(input) {
      seenInput = input;
      return { index: { entries: input.resolvedTtsrRules, catalog_hash: "sha256:prepared" } };
    },
  };
  const result = await preparePiSnapshot(coordinator, { messages: [] }, {
    cwd: home,
    home,
    env: {},
    log(event, fields) { logged.push({ event, ...fields }); },
  });
  assert.equal(seenInput.resolvedTtsrRules.length, 1);
  assert.equal(seenInput.resolvedTtsrRules[0].name, "prepared");
  assert.equal(result.ok, true);
  assert.equal(result.resolved_ttsr_rules_status, "advisory");
  assert.equal(result.resolved_ttsr_rules_reason, "directory_advisory");
  assert.equal(logged.some((entry) => entry.event === "rule_snapshot" &&
    entry.status === "ready" && entry.resolved_ttsr_rules_status === "advisory" &&
    entry.resolved_ttsr_rules_reason === "directory_advisory"), true);
});

test("buildPiSnapshotInput keeps unavailable fail-open status when loader fails", (t) => {
  const input = buildPiSnapshotInput({ messages: [] }, {
    cwd: tempDir(t),
    ttsrRulesLoader() {
      return { status: "unavailable", rules: [], reason: "config_missing" };
    },
  });
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_status, "unavailable");
  assert.equal(input.snapshotMeta.resolved_ttsr_rules_reason, "config_missing");
  assert.deepEqual(input.resolvedTtsrRules, []);

  const explicitEmpty = buildPiSnapshotInput({ resolvedTtsrRules: [] }, {
    cwd: tempDir(t),
    ttsrRulesLoader() {
      throw new Error("loader must not run for explicit empty");
    },
  });
  assert.equal(explicitEmpty.snapshotMeta.resolved_ttsr_rules_status, "unavailable");
  assert.equal(explicitEmpty.snapshotMeta.resolved_ttsr_rules_reason, "explicit_empty");
});
