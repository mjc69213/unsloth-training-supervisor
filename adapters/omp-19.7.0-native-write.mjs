// Pure helpers for the OMP on-demand BOM write pilot. This module has no
// runtime dependency on OMP internals so it can be unit-tested with plain Node.

export const OMP_VERIFY_NATIVE_WRITE_SYMBOL = Symbol.for(
  "supervisor.omp.verifyNativeWriteFactory",
);

// Unique anchor in the version-locked OMP 19.7.0 SDK stream wrapper. The
// launcher injects one verifyNativeWrite property into the real wrap() call
// in memory; installed SDK files are never modified.
export const OMP_NATIVE_WRITE_SDK_ANCHOR =
  'resolvedTtsrRulesStatus: supervisorTtsrManager ? "provided" : "unavailable",';

function fail(reason, errorCode) {
  return {
    ok: false,
    reason,
    ...(errorCode ? { error_code: errorCode } : {}),
  };
}

/**
 * Inject the zero-argument session-bound verifier factory into the wrap()
 * options. Returns null when the exact anchor is absent or ambiguous so the
 * loader can leave the original source untouched.
 */
export function injectOmpVerifyNativeWrite(sdkSource) {
  if (typeof sdkSource !== "string") return null;
  const anchor = OMP_NATIVE_WRITE_SDK_ANCHOR;
  const first = sdkSource.indexOf(anchor);
  if (first === -1 || sdkSource.indexOf(anchor, first + anchor.length) !== -1) {
    return null;
  }
  const lineStart = sdkSource.lastIndexOf("\n", first) + 1;
  const indent = sdkSource.slice(lineStart, first);
  const insertion = [
    "",
    `${indent}verifyNativeWrite: globalThis[Symbol.for("supervisor.omp.verifyNativeWriteFactory")]?.(session),`,
  ].join("\n");
  const at = first + anchor.length;
  return sdkSource.slice(0, at) + insertion + sdkSource.slice(at);
}

/**
 * Build the zero-argument verifier passed to hook.wrap({ verifyNativeWrite }).
 * It fails closed (returns ok:false, never throws) when the write tool is not
 * a live built-in registration, when an ACP/editor write bridge owns writes,
 * or when LSP format-on-write is actually enabled for this session.
 */
export function createOmpVerifyNativeWrite(session, options = {}) {
  const { isLspEnabled, isLspFormatOnWrite } = options;
  return function verifyNativeWrite() {
    try {
      if (!session || typeof session !== "object") {
        return fail("session_unavailable", "native_write_session_unavailable");
      }
      if (
        typeof session.hasBuiltInTool !== "function" ||
        session.hasBuiltInTool("write") !== true
      ) {
        return fail("write_tool_not_builtin", "native_write_not_builtin");
      }
      if (typeof session.getToolByName === "function" && !session.getToolByName("write")) {
        return fail("write_tool_missing", "native_write_missing");
      }
      if (typeof session.getAllToolInfos !== "function") {
        return fail("write_tool_source_unknown", "native_write_source_unknown");
      }
      const infos = session.getAllToolInfos();
      if (!Array.isArray(infos)) {
        return fail("write_tool_source_unknown", "native_write_source_unknown");
      }
      const writeInfo = infos.find((info) => info?.name === "write");
      if (!writeInfo) {
        return fail("write_tool_missing", "native_write_missing");
      }
      if (writeInfo.sourceInfo?.source !== "builtin") {
        return fail("write_tool_source_not_builtin", "native_write_source_not_builtin");
      }

      const bridge =
        session.clientBridge ??
        (typeof session.getClientBridge === "function"
          ? session.getClientBridge()
          : undefined);
      if (
        bridge?.capabilities?.writeTextFile === true &&
        typeof bridge.writeTextFile === "function"
      ) {
        return fail("editor_write_takeover", "acp_write_bridge");
      }

      if (session.enableLsp !== false) {
        if (typeof isLspEnabled !== "function" || typeof isLspFormatOnWrite !== "function") {
          return fail("lsp_config_unavailable", "native_write_lsp_config_unavailable");
        }
        let lspEnabled;
        let formatOnWrite;
        try {
          lspEnabled = isLspEnabled(session);
          formatOnWrite = isLspFormatOnWrite(session);
        } catch {
          return fail("lsp_config_unavailable", "native_write_lsp_config_unavailable");
        }
        if (lspEnabled === true && formatOnWrite === true) {
          return fail("lsp_format_on_write", "native_write_lsp_format_on_write");
        }
      }
      return { ok: true };
    } catch (error) {
      return fail(
        "verification_error",
        typeof error?.code === "string" ? error.code : "native_write_verification_error",
      );
    }
  };
}
