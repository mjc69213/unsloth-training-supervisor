// Maps DeepSeek Harness StreamChunk boundaries to the shared semantic
// coordinator and enforces fail-closed decisions without leaking text.
import { createHash } from "node:crypto";
import { stableInteractionTurnId } from "./pi-stream-filter.mjs";

const HOST = "dsh";
export const DSH_STREAM_CONTRACT_VERSION = "1.0";
const DSH_AGENT_TEAMS_MEMBER_TOOLS = new Set([
  "agent_teams_create",
  "agent_teams_add_member",
]);
// P0 false-positive suppression. Pure inspection tools read, search or report
// state; they never mutate files, processes or remote systems and spend no
// quota. Every deterministic contract (delete/recycle-bin, destructive SQL,
// big download, script BOM, node --check) binds mutating tools only, so
// exempting this allow-list from semantic adjudication removes false positives
// without weakening a single real guardrail.
// Deliberately EXCLUDED because they can execute arbitrary code or mutate
// state: pwsh, write, edit, apply_patch, ctx_execute, call_tool, run_code,
// job_kill, schedule_create/edit, plugin_manager, generate_image, edit_image.
const DSH_READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "read_image",
  "modlens_read_image",
  "canvas_state",
  "view_canvas",
  "list_agents",
  "list_subagent_models",
  "job_list",
  "job_output",
  "get_goal",
  "get_image_generation_task",
  "agent_teams_status",
  "schedule_list",
  "schedule_view",
  "cordis_inspect",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "cache_search",
  "weather",
  "web_search",
  "advanced_search",
  "multi_search",
  "platform_search",
  "video_search",
  "domain_search",
  "x_search",
  "scholar_citations",
  "free_search_test",
  "mcp__magpie__find_tools",
  "mcp__magpie__magpie-memory__memory_search",
  "mcp__context-mode__ctx_search",
  "mcp__context-mode__ctx_stats",
  "mcp__context-mode__ctx_resume",
  "mcp__context-mode__ctx_doctor",
]);
const DEGRADED_STATUSES = new Set([
  "failed",
  "invalid",
  "incomplete",
  "unavailable",
  "timeout",
  "deadline",
  "error",
  "breaker",
  "disabled",
]);

function stableHash(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex");
}

// DSH's native write tool names its path parameter `file_path`; the shared
// BOM contract evaluates the host-neutral `{ path, content }` shape. Only
// normalize the exact two-field native shape so extra fields stay fail-open.
export function normalizeDshToolArgs(toolName, args) {
  if (String(toolName ?? "").trim().toLowerCase() !== "write") return args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const keys = Object.keys(args);
  if (keys.length !== 2 || !keys.includes("file_path") || !keys.includes("content")) return args;
  if (typeof args.file_path !== "string" || typeof args.content !== "string") return args;
  return { path: args.file_path, content: args.content };
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

export function requestTextOf(request) {
  if (!Array.isArray(request?.messages)) return "";
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message?.role !== "user") continue;
    const text = textOfContent(message.content);
    if (/\[supervisor-(?:rule-recall|reminder):/u.test(text)) continue;
    return text;
  }
  return "";
}

function reasonOf(decision, fallback = "blocked") {
  const reason = typeof decision?.reason === "string" ? decision.reason : "";
  return reason.replace(/[^A-Za-z0-9_.:-]/gu, "_").slice(0, 80) || fallback;
}

function blockedFinish(reason) {
  return {
    type: "finish",
    reason: {
      kind: "error",
      failure: {
        code: "SUPERVISOR_4B_BLOCKED",
        message: `Blocked by supervisor rule enforcement: ${reason}`,
        retryable: false,
      },
    },
  };
}
// Native DSH failure codes per @deepseek-ai/dsh-llm/types/error.js. These are
// the ONLY codes dsh-llm-retry's default `retryableCodes` accepts:
//   EMPTY_RESPONSE, INVALID_TOOL_ARGUMENTS, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT
// Anything outside that set is silently ignored by the normal policy, so we must
// map our upstream throw into one of these rather than inventing a custom code.
const DSH_TRANSPORT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

function nativeUpstreamCode(error) {
  // Explicit native code wins if caller already classified.
  if (typeof error?.code === "string" && error.code) {
    const c = error.code.toUpperCase();
    if (c === "TRANSPORT" || c === "TIMEOUT" || c === "SERVER" ||
        c === "RATE_LIMIT" || c === "EMPTY_RESPONSE" || c === "STREAM_CLOSED" ||
        c === "MALFORMED_RESPONSE" || c === "INVALID_REQUEST" ||
        c === "INVALID_TOOL_ARGUMENTS" || c === "AUTH" || c === "QUOTA" ||
        c === "CONTEXT_WINDOW_EXCEEDED" || c === "PI_AI_ERROR" || c === "UNKNOWN") {
      return c;
    }
    if (DSH_TRANSPORT_NETWORK_CODES.has(c)) return "TRANSPORT";
  }
  const status = typeof error?.status === "number" ? error.status : null;
  if (status !== null) {
    if (status === 401 || status === 403) return "AUTH";
    if (status === 429) return "RATE_LIMIT";
    if (status >= 500) return "SERVER";
    if (status === 408 || status === 409 || status === 425) return "SERVER";
    if (status >= 400 && status < 500) return "INVALID_REQUEST";
  }
  // Network wording fallback.
  const msg = error instanceof Error && error.message ? error.message : "";
  if (/\btime ?out\b/i.test(msg)) return "TIMEOUT";
  if (/\b(?:socket|network|connection|fetch|ECONN|other side closed|premature close|terminated)\b/i.test(msg)) {
    return "TRANSPORT";
  }
  // Mirror dsh-llm-pi-ai classifyPiAiError: unrecognised -> PI_AI_ERROR, not TRANSPORT.
  return "PI_AI_ERROR";
}

function upstreamFailureFinish(error) {
  const code = nativeUpstreamCode(error);
  const message = error instanceof Error && error.message
    ? `Upstream stream failure: ${error.message}`
    : `Upstream stream failure: ${code}`;
  const failure = {
    code,
    message,
    upstream: true,
  };
  // Preserve the raw upstream code separately when caller gave one we had to remap.
  if (typeof error?.code === "string" && error.code && error.code.toUpperCase() !== code) {
    failure.upstreamCode = error.code.toUpperCase();
  }
  if (typeof error?.providerRetryAfterMs === "number" && Number.isFinite(error.providerRetryAfterMs)) {
    failure.providerRetryAfterMs = error.providerRetryAfterMs;
  }
  if (typeof error?.requestId === "string" && error.requestId.trim()) {
    failure.requestId = error.requestId;
  }
  return {
    type: "finish",
    reason: { kind: "error", failure },
  };
}

export function dshDecisionBlocker(decision) {
  if (!decision || typeof decision !== "object") return "coordinator_no_decision";
  const action = decision.action;
  const status = typeof decision.status === "string" ? decision.status : "";
  if (action === "stop") return reasonOf(decision, "stopped");
  if (action === "retry") return "retry_unsupported";
  if (action !== "allow") return reasonOf(decision, "invalid_action");
  if (decision.incomplete === true || DEGRADED_STATUSES.has(status)) {
    return reasonOf(decision, status || "degraded");
  }
  if (status === "skipped" &&
      decision.reason !== "scope_not_applicable" &&
      decision.reason !== "tool_not_applicable") {
    return reasonOf(decision, "skipped");
  }
  return null;
}

function parseToolArguments(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return raw ?? "";
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : raw;
  } catch {
    return raw;
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function dshToolArgsFingerprint(toolName, rawArgs) {
  const parsed = parseToolArguments(rawArgs);
  const normalized = normalizeDshToolArgs(toolName, parsed);
  return stableHash(canonicalJson(normalized));
}

export function isDshAgentTeamsMemberTool(toolName) {
  return DSH_AGENT_TEAMS_MEMBER_TOOLS.has(String(toolName ?? "").trim().toLowerCase());
}

export function isDshReadOnlyTool(toolName) {
  return DSH_READ_ONLY_TOOLS.has(String(toolName ?? "").trim().toLowerCase());
}

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function blockKey(block) {
  return `${block.type}:${block.index}`;
}

function blockSignature(block) {
  if (block.type === "tool-call") {
    return `${blockKey(block)}:${block.id ?? ""}:${block.name ?? ""}:${block.arguments ?? ""}`;
  }
  return `${blockKey(block)}:${block.text ?? ""}`;
}

export function createDshStreamFilter({
  upstreamFactory,
  coordinator,
  snapshot = null,
  gate = null,
  log = null,
  onSemanticToolViolation = null,
  onStreamViolation = null,
  onStreamSuccess = null,
} = {}) {
  if (typeof upstreamFactory !== "function") {
    throw new Error("DSH stream filter requires upstreamFactory");
  }
  if (!coordinator || typeof coordinator.checkCheckpoint !== "function") {
    throw new Error("DSH stream filter requires coordinator");
  }

  return (model, context = {}, options = {}) => {
    const request = context && typeof context === "object" ? context : {};
    const cwd = typeof request.cwd === "string" ? request.cwd : options.cwd;
    const reviewTurnId = stableInteractionTurnId(request, HOST, { deterministicOnly: true });
    const requestText = requestTextOf(request);
    const requestHash = stableHash(requestText || JSON.stringify(request.messages ?? []));
    const signal = options?.signal ?? request?.signal;
    const sessionId = nonEmptyString(
      request.sessionId,
      request.sessionID,
      request.agent?.id,
      request.agent?.session?.id,
    );
    const attempt = 1;
    const contextForCoordinator = cwd ? { ...request, cwd } : request;

    const safeLog = (payload = {}) => {
      if (typeof log !== "function") return;
      try {
        log("semantic_stream", {
          ...payload,
          attempt,
          is_retry: false,
          phase: payload.phase ?? "done",
          scope: payload.scope ?? "text",
          request_hash: requestHash,
          ...(snapshot?.catalog_hash ? { catalog_hash: snapshot.catalog_hash } : {}),
        }, {
          review_turn_id: reviewTurnId,
          ...(sessionId ? { session_id: stableHash(sessionId) } : {}),
        });
      } catch {
        // Logging must not affect stream enforcement.
      }
    };

    const finishInteraction = (reason) => {
      if (typeof coordinator.finishInteraction === "function") {
        try { coordinator.finishInteraction(reviewTurnId, reason); } catch { /* ignore */ }
      }
      if (gate && typeof gate.finishInteraction === "function") {
        try { gate.finishInteraction(reviewTurnId); } catch { /* ignore */ }
      }
    };

    async function* run() {
      if (typeof coordinator.beginInteraction === "function") {
        try { coordinator.beginInteraction(reviewTurnId); } catch { /* ignore */ }
      }
      if (gate && typeof gate.beforeAttempt === "function") {
        let verdict;
        try { verdict = gate.beforeAttempt({ reviewTurnId }); } catch {
          verdict = { allow: false, reason: "gate_error" };
        }
        if (verdict && verdict.allow === false) {
          safeLog({ action: "allow", status: "degraded", reason: verdict.reason ?? "gate_blocked" });
        }
      }

      const pending = [];
      const blocks = new Map();
      const checked = new Map();
      let released = false;
      let finalChecksDone = false;
      let blockedReason = null;

      // A tool-call block anywhere in the turn means finalOnly text rules must
      // never adjudicate: the turn continues into tool execution, so a trailing
      // intent sentence is not an abandoned turn.
      const turnHasToolCall = () =>
        [...blocks.values()].some((item) => item.type === "tool-call");

      const checkDecision = async (phase, scope, block) => {
        const key = block ? blockKey(block) : `${phase}:${scope}`;
        const signature = block ? blockSignature(block) : `${key}:empty`;
        // The turn-final ("done") checkpoint always re-evaluates: it is the only
        // pass that sees finalOnly rules, so the per-block signature cache must
        // not short-circuit it.
        if (phase !== "done" && checked.get(key) === signature) return null;
        const base = {
          host: HOST,
          contract_version: DSH_STREAM_CONTRACT_VERSION,
          reviewTurnId,
          attempt,
          isRetry: false,
          requestHash,
          phase,
          scope,
          isFinal: phase === "done",
          hasToolCall: turnHasToolCall(),
          request: requestText,
          context: contextForCoordinator,
          signal,
        };
        if (scope !== "text") {
          checked.set(key, signature);
          return {
            decision: {
              action: "allow",
              status: "clean",
              reason: "non_reply_scope_not_supervised",
            },
          };
        }
        const decision = await coordinator.checkCheckpoint({
          ...base,
          ...(scope === "thinking"
            ? { text: "", thinking: block?.text ?? "" }
            : { text: block?.text ?? "" }),
        });
        checked.set(key, signature);
        return { decision, phase, scope };
      };

      const ensureRelease = async () => {
        if (pending.length === 0) return true;
        if (!released) {
          if (gate && typeof gate.beforeRelease === "function") {
            let verdict;
            try { verdict = gate.beforeRelease({ reviewTurnId }); } catch {
              verdict = { allow: false, reason: "gate_error" };
            }
            if (verdict && verdict.allow === false) {
              safeLog({ action: "allow", status: "degraded", reason: verdict.reason ?? "gate_blocked" });
            }
          }
          released = true;
        }
        return true;
      };

      const applyBlock = async (block, phase, scope) => {
        let result;
        try {
          result = await checkDecision(phase, scope, block);
        } catch (error) {
          const reason = typeof error?.code === "string" && error.code
            ? error.code : "coordinator_error";
          safeLog({ action: "allow", status: "degraded", reason, phase, scope });
          return true;
        }
        if (!result) return true;
        if (!result.decision || !["allow", "retry", "stop"].includes(result.decision.action) ||
            (result.decision.action === "allow" && dshDecisionBlocker(result.decision))) {
          safeLog({ action: "allow", status: "degraded", reason: "review_decision_unavailable", phase, scope });
          return true;
        }
        if (result.decision?.status !== "violation" &&
            (result.decision?.incomplete === true || DEGRADED_STATUSES.has(result.decision?.status))) {
          safeLog({ action: "allow", status: "degraded", reason: result.decision.reason ?? "review_unavailable", phase, scope });
          return true;
        }
        const decisionReason = typeof result.decision?.reason === "string"
          ? result.decision.reason.trim() : "";
        const correctionRuleIds = Array.isArray(result.decision?.ruleIds)
          ? result.decision.ruleIds
            .filter((id) => typeof id === "string" && id.trim())
            .map((id) => id.trim())
            .slice(0, 8)
          : [];
        let correctionSource = typeof result.decision?.correction_source === "string"
          ? result.decision.correction_source.trim() : "";
        if (!correctionSource && decisionReason.startsWith("deterministic_ttsr")) {
          correctionSource = "deterministic_ttsr_violation";
        } else if (!correctionSource && (decisionReason.startsWith("deterministic_") ||
            result.decision?.deterministic_fallback === true ||
            result.decision?.deterministic_precheck === true)) {
          correctionSource = "deterministic_contract_violation";
        } else if (!correctionSource) {
          correctionSource = "semantic_tool_violation";
        }
        // Any tool-scope retry carrying rule ids is a correctable violation.
        // Do not whitelist correction_source values: future deterministic
        // contracts must not fall back to the terminal retry_unsupported path.
        const correctableToolViolation =
          result.decision?.action === "retry" && correctionRuleIds.length > 0;
        if (phase === "toolcall_end" && scope === "tool" &&
            correctableToolViolation &&
            sessionId &&
            typeof onSemanticToolViolation === "function" &&
            block?.type === "tool-call" &&
            nonEmptyString(block.id) && nonEmptyString(block.name) &&
            block.arguments !== undefined && block.arguments !== null) {
          const record = {
            sessionId,
            reviewTurnId,
            callId: block.id,
            toolName: block.name,
            argsHash: dshToolArgsFingerprint(block.name, block.arguments),
            ruleIds: correctionRuleIds,
            confirmedCandidateId: typeof result.decision.confirmed_candidate_id === "string"
              ? result.decision.confirmed_candidate_id : null,
            reminder: typeof result.decision.reminder === "string"
              ? result.decision.reminder : null,
            correctionSource,
            denialReason: decisionReason || null,
          };
          let deferred = false;
          try {
            deferred = onSemanticToolViolation(record) === true;
          } catch {
            deferred = false;
          }
          if (deferred) {
            safeLog({
              action: "retry",
              status: "deferred_to_pre_execute",
              reason: decisionReason || "semantic_violation_detected",
              phase,
              scope,
              correction_source: correctionSource,
              deferred_to_pre_execute: true,
              rule_ids: record.ruleIds,
              ...(record.confirmedCandidateId
                ? { confirmed_candidate_id: record.confirmedCandidateId } : {}),
              deterministic_fallback: result.decision?.deterministic_fallback === true,
            });
            return true;
          }
        }
        const blocker = dshDecisionBlocker(result.decision);
        if (blocker) {
          const status = result.decision?.status ?? "blocked";
          const action = result.decision?.action === "retry" ? "stop" : (result.decision?.action ?? "stop");
          safeLog({
            action,
            status: action === "stop" ? "blocked" : status,
            reason: blocker,
            phase,
            scope,
            deterministic_fallback: result.decision?.deterministic_fallback === true,
            ...(scope === "tool" && block?.name ? { tool_name: String(block.name) } : {}),
          });
          // P2: a text/thinking violation that the coordinator wanted to
          // correct (action=retry) must not silently kill the turn. Surface it
          // to the plugin so agent/request-error can own a bounded recovery
          // and agent/pre-step can inject the trusted correction reminder.
          if ((result.decision?.action === "retry" || result.decision?.action === "stop") && scope === "text") {
            let recoveryAvailable = typeof onStreamViolation === "function";
            try {
              if (recoveryAvailable && onStreamViolation({
                sessionId,
                reviewTurnId,
                scope,
                reason: result.decision.reason ?? blocker,
                ruleIds: Array.isArray(result.decision.ruleIds)
                  ? result.decision.ruleIds
                    .filter((id) => typeof id === "string" && id.trim())
                    .map((id) => id.trim())
                    .slice(0, 8)
                  : [],
                reminder: typeof result.decision.reminder === "string"
                  ? result.decision.reminder : null,
              }) === false) recoveryAvailable = false;
            } catch { recoveryAvailable = false; }
            if (!recoveryAvailable) {
              safeLog({ action: "allow", status: "degraded", reason: "review_recovery_unavailable", phase, scope });
              return true;
            }
          }
          blockedReason = blocker;
          return false;
        }
        safeLog({
          action: "allow",
          status: result.decision?.status ?? "clean",
          reason: result.decision?.reason ?? "allowed",
          phase,
          scope,
          deterministic_fallback: result.decision?.deterministic_fallback === true,
          ...(scope === "tool" && block?.name ? { tool_name: String(block.name) } : {}),
        });
        return true;
      };

      // Turn-end marker gate (inverted default): when a request schedules tools
      // and the turn ends with no structured tool-call block, require an explicit
      // terminal marker at the end of the reply so intent-only prose cannot
      // silently end the turn. The marker is stripped before chunks reach the host.
      const TURN_END_MARKER_RE = /\[\[turn-end:(done|wait-user|wait-agent|blocked)\]\]\s*$/u;
      const TURN_END_MARKER_GLOBAL_RE = /\s*\[\[turn-end:(?:done|wait-user|wait-agent|blocked)\]\]\s*$/u;
      const turnSchedulesTools = Array.isArray(request?.tools) && request.tools.length > 0;
      const stripTurnEndMarkerFromPending = () => {
        // Handle markers split across multiple text-delta chunks by trimming
        // the exact trailing match length from the tail deltas, plus block-end.
        let lastTextIndex = -1;
        for (const block of blocks.values()) {
          if (block.type === "text") lastTextIndex = block.index;
        }
        const targetBlock = blocks.get(lastTextIndex);
        const fullText = typeof targetBlock?.text === "string" ? targetBlock.text : "";
        const match = fullText.match(TURN_END_MARKER_GLOBAL_RE);
        if (!match) return;
        let remaining = match[0].length;
        for (let i = pending.length - 1; i >= 0; i -= 1) {
          const item = pending[i];
          if (!item || typeof item !== "object") continue;
          if (item.type === "block-end" && item.block?.type === "text" && typeof item.block.text === "string") {
            const stripped = item.block.text.replace(TURN_END_MARKER_GLOBAL_RE, "");
            if (stripped !== item.block.text) {
              pending[i] = { ...item, block: { ...item.block, text: stripped } };
            }
          } else if (remaining > 0 && item.type === "text-delta" && item.index === lastTextIndex && typeof item.text === "string") {
            if (item.text.length <= remaining) {
              remaining -= item.text.length;
              pending[i] = { ...item, text: "" };
            } else {
              pending[i] = { ...item, text: item.text.slice(0, item.text.length - remaining) };
              remaining = 0;
            }
          }
        }
      };

      // Turn-final text adjudication for finalOnly rules: runs once at stream
      // end, only when the turn produced no tool-call block. Existing rule
      // violations keep priority; the turn-end marker gate only backfills a
      // clean reply that scheduled tools without calling any of them.
      const runFinalTextChecks = async () => {
        if (finalChecksDone) return true;
        finalChecksDone = true;
        if (turnHasToolCall()) return true;
        const textBlocks = [...blocks.values()].filter((block) => block.type === "text");
        let hasTurnEndMarker = false;
        if (turnSchedulesTools && textBlocks.length > 0) {
          const lastText = String(textBlocks.at(-1)?.text ?? "");
          if (TURN_END_MARKER_RE.test(lastText)) {
            hasTurnEndMarker = true;
            stripTurnEndMarkerFromPending();
            for (const block of textBlocks) {
              if (typeof block.text === "string") {
                block.text = block.text.replace(TURN_END_MARKER_GLOBAL_RE, "");
              }
            }
          }
        }
        for (const block of textBlocks) {
          if (!(await applyBlock(block, "done", "text"))) return false;
        }
        if (turnSchedulesTools && textBlocks.length > 0 && !hasTurnEndMarker) {
          const reason = "missing_turn_end_marker";
          const reminder = "This turn has tools available but ended without a tool call or explicit turn-end marker. Either emit the real tool call now, or end the reply with [[turn-end:done]], [[turn-end:wait-user]], [[turn-end:wait-agent]], or [[turn-end:blocked]].";
          let recoveryAvailable = true;
          if (typeof onStreamViolation === "function") {
            try {
              if (onStreamViolation({
                sessionId,
                reviewTurnId,
                scope: "text",
                reason,
                ruleIds: ["ttsr.no-idle-turn"],
                reminder,
              }) === false) recoveryAvailable = false;
            } catch { recoveryAvailable = false; }
          }
          if (recoveryAvailable) {
            safeLog({
              action: "stop",
              status: "blocked",
              reason,
              phase: "done",
              scope: "text",
            });
            blockedReason = reason;
            return false;
          }
          safeLog({
            action: "stop",
            status: "blocked",
            reason: "turn_end_correction_exhausted",
            phase: "done",
            scope: "text",
          });
          blockedReason = "turn_end_correction_exhausted";
          return false;
        }
        return true;
      };

      const upstream = upstreamFactory(model, request, options);
      try {
        for await (const chunk of upstream) {
          if (signal?.aborted) {
            finishInteraction("aborted");
            return;
          }
          if (!chunk || typeof chunk.type !== "string") {
            pending.push(chunk);
            continue;
          }
          if (chunk.type === "block-start") {
            pending.push(chunk);
            const type = chunk.blockType === "tool-call" ? "tool-call"
              : (chunk.blockType === "reasoning" ? "thinking" : "text");
            const block = type === "tool-call"
              ? { type, index: chunk.index, id: "", name: "", arguments: "" }
              : { type, index: chunk.index, text: "" };
            blocks.set(chunk.index, block);
            continue;
          }
          if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
            pending.push(chunk);
            const type = chunk.type === "text-delta" ? "text" : "thinking";
            const block = blocks.get(chunk.index) ?? { type, index: chunk.index, text: "" };
            block.type = type;
            block.text = `${block.text ?? ""}${typeof chunk.text === "string" ? chunk.text : ""}`;
            blocks.set(chunk.index, block);
            continue;
          }
          if (chunk.type === "tool-call-delta") {
            pending.push(chunk);
            const block = blocks.get(chunk.index ?? chunk.id) ?? {
              type: "tool-call",
              index: chunk.index ?? chunk.id,
              id: chunk.id,
              name: "",
              arguments: "",
            };
            if (typeof chunk.id === "string") block.id = chunk.id;
            if (typeof chunk.name === "string") block.name = `${block.name ?? ""}${chunk.name}`;
            if (typeof chunk.argumentsDelta === "string") {
              block.arguments = `${block.arguments ?? ""}${chunk.argumentsDelta}`;
            }
            blocks.set(block.index, block);
            continue;
          }
          if (chunk.type === "block-end") {
            pending.push(chunk);
            const existing = blocks.get(chunk.index);
            const finalBlock = chunk.block && typeof chunk.block === "object" ? chunk.block : null;
            let block;
            if (finalBlock?.type === "tool-call") {
              block = {
                type: "tool-call",
                index: chunk.index,
                id: finalBlock.id ?? existing?.id ?? "",
                name: finalBlock.name ?? existing?.name ?? "",
                arguments: finalBlock.arguments ?? existing?.arguments ?? "",
              };
            } else if (finalBlock?.type === "reasoning") {
              block = {
                type: "thinking",
                index: chunk.index,
                text: finalBlock.text ?? existing?.text ?? "",
              };
            } else {
              block = {
                type: "text",
                index: chunk.index,
                text: finalBlock?.text ?? existing?.text ?? "",
              };
            }
            blocks.set(chunk.index, block);
            const phase = block.type === "text" ? "text_end"
              : (block.type === "thinking" ? "thinking_end" : "toolcall_end");
            const scope = block.type === "text" ? "text"
              : (block.type === "thinking" ? "thinking" : "tool");
            if (!(await applyBlock(block, phase, scope))) {
              yield blockedFinish(blockedReason ?? "blocked");
              finishInteraction("blocked");
              return;
            }
            if ([...blocks.values()].some((item) =>
              item.type !== "tool-call" && checked.get(blockKey(item)) !== blockSignature(item))) {
              continue;
            }
            // Hold pending chunks until the turn either proves it continues
            // into tool execution or passes turn-final (finalOnly)
            // adjudication at finish. Releasing at text_end would leak an
            // intent-only trailing sentence before the final check blocks it.
            if (!turnHasToolCall()) continue;
            if (!(await ensureRelease())) {
              yield blockedFinish(blockedReason ?? "gate_blocked");
              finishInteraction("gate_blocked");
              return;
            }
            for (const pendingChunk of pending) yield pendingChunk;
            pending.length = 0;
            continue;
          }
          if (chunk.type === "finish") {
            for (const [index, block] of blocks) {
              if (checked.get(blockKey(block)) === blockSignature(block)) continue;
              const phase = block.type === "text" ? "text_end"
                : (block.type === "thinking" ? "thinking_end" : "toolcall_end");
              const scope = block.type === "text" ? "text"
                : (block.type === "thinking" ? "thinking" : "tool");
              if (!(await applyBlock(block, phase, scope))) {
                yield blockedFinish(blockedReason ?? "blocked");
                finishInteraction("blocked");
                return;
              }
              void index;
            }
            // Turn-final adjudication of finalOnly text rules: only when the
            // turn ended without any tool-call block.
            if (!(await runFinalTextChecks())) {
              yield blockedFinish(blockedReason ?? "blocked");
              finishInteraction("blocked");
              return;
            }
            if (blocks.size === 0 && !released) {
              if (!(await applyBlock({ type: "text", index: 0, text: "" }, "done", "text"))) {
                yield blockedFinish(blockedReason ?? "blocked");
                finishInteraction("blocked");
                return;
              }
            }
            pending.push(chunk);
            if (!(await ensureRelease())) {
              yield blockedFinish(blockedReason ?? "gate_blocked");
              finishInteraction("gate_blocked");
              return;
            }
            if (chunk.reason?.kind !== "error" && chunk.reason?.kind !== "aborted") {
              try { onStreamSuccess?.({ sessionId, reviewTurnId }); } catch { /* audit only */ }
            }
            for (const pendingChunk of pending) yield pendingChunk;
            pending.length = 0;
            continue;
          }
          pending.push(chunk);
        }
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") {
          finishInteraction("aborted");
          return;
        }
        // Genuine upstream/provider/socket/parse failure: propagate as upstream
        // retryable finish, NOT as a supervisor block. Preserve error.code/message.
        safeLog({
          action: "stop",
          status: "upstream_failed",
          reason: typeof error?.code === "string" && error.code ? error.code : "upstream_failed",
          phase: "error",
          scope: "text",
        });
        yield upstreamFailureFinish(error);
        finishInteraction("upstream_failed");
        return;
      }

      // Delta-only streams may omit block-end and finish: check remaining
      // open blocks before releasing anything to the host.
      for (const block of blocks.values()) {
        if (checked.get(blockKey(block)) === blockSignature(block)) continue;
        const phase = block.type === "text" ? "text_end"
          : (block.type === "thinking" ? "thinking_end" : "toolcall_end");
        const scope = block.type === "text" ? "text"
          : (block.type === "thinking" ? "thinking" : "tool");
        if (!(await applyBlock(block, phase, scope))) {
          yield blockedFinish(blockedReason ?? "blocked");
          finishInteraction("blocked");
          return;
        }
      }
      // Streams without a finish chunk still owe turn-final finalOnly
      // adjudication before held text is released.
      if (!(await runFinalTextChecks())) {
        yield blockedFinish(blockedReason ?? "blocked");
        finishInteraction("blocked");
        return;
      }
      if (!(await ensureRelease())) {
        yield blockedFinish(blockedReason ?? "gate_blocked");
        finishInteraction("gate_blocked");
        return;
      }
      for (const pendingChunk of pending) yield pendingChunk;
      pending.length = 0;
      finishInteraction("finished");
    }

    return run();
  };
}

export default createDshStreamFilter;
