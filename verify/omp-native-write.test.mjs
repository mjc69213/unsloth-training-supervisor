import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  OMP_NATIVE_WRITE_SDK_ANCHOR,
  createOmpVerifyNativeWrite,
  injectOmpVerifyNativeWrite,
} from "../adapters/omp-19.7.0-native-write.mjs";
import { DEFAULT_OMP_SDK_PATH } from "../adapters/omp-19.7.0-host-loader.mjs";

function makeSession(overrides = {}) {
  return {
    hasBuiltInTool: (name) => name === "write",
    getToolByName: (name) => (name === "write" ? { name: "write" } : undefined),
    getAllToolInfos: () => [
      { name: "write", sourceInfo: { source: "builtin", path: "<builtin:write>" } },
    ],
    clientBridge: null,
    settings: {},
    enableLsp: true,
    ...overrides,
  };
}

function verify(session, lsp = {}) {
  return createOmpVerifyNativeWrite(session, {
    isLspEnabled: () => lsp.enabled === true,
    isLspFormatOnWrite: () => lsp.formatOnWrite === true,
  })();
}

test("accepts a built-in write tool with no editor bridge and LSP formatting off", () => {
  assert.deepEqual(verify(makeSession(), { enabled: true, formatOnWrite: false }), { ok: true });
  assert.deepEqual(verify(makeSession({ enableLsp: false }), { enabled: true, formatOnWrite: true }), { ok: true });
});

test("rejects non-builtin or unknown write tool provenance", () => {
  assert.deepEqual(
    verify(makeSession({ hasBuiltInTool: () => false })),
    { ok: false, reason: "write_tool_not_builtin", error_code: "native_write_not_builtin" },
  );
  assert.deepEqual(
    verify(makeSession({
      getAllToolInfos: () => [
        { name: "write", sourceInfo: { source: "extension", path: "C:/tmp/write.ts" } },
      ],
    })),
    {
      ok: false,
      reason: "write_tool_source_not_builtin",
      error_code: "native_write_source_not_builtin",
    },
  );
  assert.deepEqual(
    verify(makeSession({ getAllToolInfos: () => undefined })),
    { ok: false, reason: "write_tool_source_unknown", error_code: "native_write_source_unknown" },
  );
});

test("rejects ACP editor write takeover and LSP format-on-write", () => {
  const bridge = {
    capabilities: { writeTextFile: true },
    writeTextFile: async () => {},
  };
  assert.deepEqual(
    verify(makeSession({ clientBridge: bridge })),
    { ok: false, reason: "editor_write_takeover", error_code: "acp_write_bridge" },
  );
  assert.deepEqual(
    verify(makeSession(), { enabled: true, formatOnWrite: true }),
    { ok: false, reason: "lsp_format_on_write", error_code: "native_write_lsp_format_on_write" },
  );
  assert.deepEqual(
    verify(makeSession(), { enabled: false, formatOnWrite: true }),
    { ok: true },
  );
});

test("fails closed without throwing when LSP settings cannot be read", () => {
  const session = makeSession();
  const missing = createOmpVerifyNativeWrite(session)();
  assert.deepEqual(missing, {
    ok: false,
    reason: "lsp_config_unavailable",
    error_code: "native_write_lsp_config_unavailable",
  });
  const throwing = createOmpVerifyNativeWrite(session, {
    isLspEnabled: () => {
      throw new Error("boom");
    },
    isLspFormatOnWrite: () => false,
  })();
  assert.equal(throwing.ok, false);
  assert.equal(throwing.reason, "lsp_config_unavailable");
});

test("injects exactly once at the real SDK anchor and leaves mismatched shape untouched", () => {
  const source = readFileSync(DEFAULT_OMP_SDK_PATH, "utf8");
  assert.equal(source.split(OMP_NATIVE_WRITE_SDK_ANCHOR).length - 1, 1);
  const injected = injectOmpVerifyNativeWrite(source);
  assert.ok(injected);
  assert.equal(injected.split("verifyNativeWrite: globalThis[Symbol.for").length - 1, 1);
  assert.ok(injected.includes(`${OMP_NATIVE_WRITE_SDK_ANCHOR}\n`));
  assert.equal(injectOmpVerifyNativeWrite("const x = 1;"), null);
  assert.equal(
    injectOmpVerifyNativeWrite(`${OMP_NATIVE_WRITE_SDK_ANCHOR}\n${OMP_NATIVE_WRITE_SDK_ANCHOR}\n`),
    null,
  );
});
