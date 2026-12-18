// Real-CLI stream fixture built on the production-like Pi coordinator factory.
// The shared semantic-stream coordinator, snapshot lifecycle, retry budget and
// official gateway wiring are real; only the matcher is the deterministic
// marker fixture used by the synthetic loopback provider probe.

import { createPiSemanticCoordinator } from "../../adapters/pi-semantic-coordinator.mjs";

const FORBIDDEN = "BLUE_BANANA";
const BLOCKED_TOOL = "BLOCKED_TOOL";

function reminderFor(marker) {
  return marker === BLOCKED_TOOL
    ? "SYNTHETIC_RULE: tool arguments must not contain BLOCKED_TOOL. Retry once."
    : "SYNTHETIC_RULE: output must not contain BLUE_BANANA. Retry once.";
}

function fixtureMatcher(input) {
  const text = `${input?.text ?? ""}\n${input?.thinking ?? ""}`;
  if (input?.scope === "tool" || input?.toolName) {
    const args = typeof input?.toolArgs === "string"
      ? input.toolArgs
      : JSON.stringify(input?.toolArgs ?? {});
    if (args.includes(BLOCKED_TOOL)) {
      return {
        status: "violation",
        violation: { ruleId: "fixture.blocked-tool" },
        reminder: reminderFor(BLOCKED_TOOL),
      };
    }
    return { status: "clean", reason: "fixture_tool_ok" };
  }
  if (text.includes(FORBIDDEN)) {
    return {
      status: "violation",
      violation: { ruleId: "fixture.blue-banana" },
      reminder: reminderFor(FORBIDDEN),
    };
  }
  return { status: "clean", reason: "fixture_text_ok" };
}

export function createCoordinator(options = {}) {
  const coordinator = createPiSemanticCoordinator({
    ...options,
    matcher: fixtureMatcher,
  });
  const originalPrepareSnapshot = coordinator.prepareSnapshot;
  // The synthetic loopback CLI probe has no real repo-rules block; provide an
  // explicit empty rule index so the shared coordinator reaches the injected
  // fixture matcher instead of short-circuiting as snapshot-unavailable.
  coordinator.prepareSnapshot = async (input = {}) => originalPrepareSnapshot({
    ...input,
    index: { entries: [], catalog_hash: "sha256:fixture", catalog: null },
  });
  return coordinator;
}

export default createCoordinator;
