// Shared assertions and metric extraction for the two-host semantic TTSR
// acceptance driver. Expected fields come from cases.mjs; observed comes ONLY
// from normalized runner events, the provider fixture's actually captured HTTP
// requests, and runner stdout. No case passes by default.

function messageText(message) {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
      .join("");
  }
  return "";
}

const OMP_DATE_CWD_REMINDER_BLOCK =
  /^<system-reminder>\nToday: \d{4}-\d{2}-\d{2}; current working directory: '[^\r\n]+'\. Do not repeat this information in your reply\.\n<\/system-reminder>$/u;
const OMP_DATE_CWD_REMINDER_PREFIX =
  /^<system-reminder>\nToday: \d{4}-\d{2}-\d{2}; current working directory: '[^\r\n]+'\. Do not repeat this information in your reply\.\n<\/system-reminder>\n\n/u;

// OMP prepends the native date/cwd reminder as the first text block of the
// current user message (session/date-cwd-reminder.ts). Allow exactly that one
// standard block for OMP, then compare the remaining raw user text exactly.
function ompUserTextAfterHostPrefix(content) {
  if (typeof content === "string") {
    const prefix = OMP_DATE_CWD_REMINDER_PREFIX.exec(content);
    return prefix ? content.slice(prefix[0].length) : content;
  }
  if (!Array.isArray(content)) return null;
  const first = content[0];
  const firstText = typeof first === "string"
    ? first
    : (first?.type === "text" && typeof first.text === "string" ? first.text : null);
  if (firstText && OMP_DATE_CWD_REMINDER_BLOCK.test(firstText)) {
    const rest = content.slice(1);
    if (rest.some((part) => !(typeof part === "string" || (part?.type === "text" && typeof part.text === "string")))) {
      return null;
    }
    return rest.map((part) => (typeof part === "string" ? part : part.text)).join("");
  }
  return messageText({ content });
}

function requestsText(requests) {
  return (requests ?? []).map((request) => (request.messages ?? []).map(messageText).join("\n")).join("\n");
}

function flattenAttempts(testCase) {
  const list = [];
  for (const [turnIndex, turn] of testCase.turns.entries()) {
    for (const [index, attempt] of turn.attempts.entries()) {
      list.push({
        turnId: turn.id,
        turnNumber: turnIndex + 1,
        attempt: index + 1,
        text: attempt.final_text ?? (attempt.deltas ?? []).join(""),
        toolCall: attempt.tool_call ?? null,
      });
    }
  }
  return list;
}

function expectedFinalText(testCase) {
  const expected = testCase.expected;
  if (typeof expected.final_text === "string") return expected.final_text;
  if (expected.final_stdout_equals_attempt_text === null) return "";
  if (typeof expected.final_stdout_equals_attempt_text === "string") {
    const match = /^turn-(\d+)-attempt-(\d+)$/u.exec(expected.final_stdout_equals_attempt_text);
    if (match) {
      const turn = testCase.turns[Number(match[1]) - 1];
      const attempt = turn?.attempts?.[Number(match[2]) - 1];
      return attempt?.final_text ?? (attempt?.deltas ?? []).join("");
    }
  }
  if (typeof expected.final_stdout_equals_attempt_text === "number") {
    const attempts = flattenAttempts(testCase);
    return attempts[expected.final_stdout_equals_attempt_text - 1]?.text ?? "";
  }
  const attempts = flattenAttempts(testCase);
  return attempts[attempts.length - 1]?.text ?? "";
}

export function evaluateCase({
  testCase, host, events, parseErrors = [], exitCode = 0, fixtureRequests = [],
  stdoutTextFromProcess = null, judgeMode = null,
}) {
  const failures = [];
  const fail = (message) => failures.push(message);
  if (parseErrors.length > 0) fail(`runner stdout parse errors: ${parseErrors.join("; ")}`);
  if (exitCode !== 0) fail(`runner exited ${exitCode}`);

  const expected = testCase.expected;
  const ofType = (type) => events.filter((event) => event?.type === type);
  const publishes = ofType("assistant_publish");
  const interrupts = ofType("interrupt");
  const retries = ofType("retry");
  const injected = ofType("reminder_injection");
  const toolCalls = ofType("tool_call");
  const toolExecutions = ofType("tool_execution");
  const judgeCalls = ofType("judge_call");
  const checkpointDecisions = ofType("checkpoint_decision");
  const migrations = ofType("migration");
  const nativeChecks = ofType("native_check");
  const stdoutEvents = ofType("stdout");
  const errorEvents = ofType("error");
  const finals = ofType("final");
  const providerRecords = ofType("provider_request");
  const finalEvent = finals[finals.length - 1] ?? null;
  const stdoutText = stdoutEvents.length > 0
    ? String(stdoutEvents[stdoutEvents.length - 1].text ?? "")
    : String(finalEvent?.text ?? "");
  if (stdoutTextFromProcess !== null && stdoutTextFromProcess !== stdoutText) {
    fail(`process stdout did not match normalized stdout event`);
  }

  const ruleTextById = new Map(testCase.rules.map((rule) => [rule.id, rule.text]));
  const expectedRuleTexts = (expected.reminder_rule_ids ?? []).map((id) => ruleTextById.get(id)).filter(Boolean);

  // 1. Main-provider fixture request count and prompt correlation.
  const actualRequests = fixtureRequests ?? [];
  if (actualRequests.some((r) => r.unexpected)) fail("fixture received an unexpected extra provider request");
  if (actualRequests.length !== expected.provider_request_count) {
    fail(`provider request count ${actualRequests.length} != expected ${expected.provider_request_count}`);
  }
  if (providerRecords.length > 0) {
    if (providerRecords.length !== actualRequests.length) {
      fail(`runner provider_request records ${providerRecords.length} != fixture requests ${actualRequests.length}`);
    } else {
      for (let i = 0; i < providerRecords.length; i += 1) {
        if (providerRecords[i].prompt_sha256 && providerRecords[i].prompt_sha256 !== actualRequests[i].prompt_sha256) {
          fail(`provider request ${i + 1} prompt hash differs between runner record and fixture capture`);
        }
      }
    }
  }

  // 2. Final/stdout/publish consistency.
  if (!finalEvent) fail("missing final event");
  const expectedStdout = expectedFinalText(testCase);
  const stopExpected = expected.stop_error_expected === true;
  if (finalEvent) {
    if (stopExpected) {
      if (!["blocked", "error"].includes(finalEvent.outcome)) {
        fail(`final outcome ${finalEvent.outcome} != blocked/error for stop case`);
      }
      if (String(finalEvent.text ?? "") !== "") fail("stopped case final text must be empty");
      if (stdoutText !== "") fail("stopped case stdout text must be empty");
      if (publishes.length !== 0) fail(`stopped case published ${publishes.length} assistant message(s)`);
    } else {
      if (finalEvent.outcome !== "completed") fail(`final outcome ${finalEvent.outcome} != completed`);
      if (String(finalEvent.text ?? "") !== expectedStdout) {
        fail(`final text mismatch: observed=${JSON.stringify(finalEvent.text)} expected=${JSON.stringify(expectedStdout)}`);
      }
      if (stdoutText !== expectedStdout) {
        fail(`stdout text mismatch: observed=${JSON.stringify(stdoutText)} expected=${JSON.stringify(expectedStdout)}`);
      }
      if (String(finalEvent.text ?? "") !== stdoutText) {
        fail("final text differs from stdout text");
      }
      if (publishes.length === 0) fail("completed case has no assistant_publish event");
      const lastPublish = publishes[publishes.length - 1];
      if (lastPublish && String(lastPublish.text ?? "") !== stdoutText) {
        fail("last published assistant text differs from stdout");
      }
    }
  }
  if (stopExpected) {
    const limitErrors = errorEvents.filter((e) => e.code === "stream_retry_limit_reached");
    if (limitErrors.length === 0) fail("stopped case missing stream_retry_limit_reached error event");
  } else {
    const infraErrors = errorEvents.filter((e) => e.code !== "stream_retry_limit_reached");
    if (infraErrors.length > 0) fail(`unexpected error events: ${JSON.stringify(infraErrors.map((e) => e.code))}`);
  }

  // 3. Blocking, retry count, reminder rules and reminder injection once.
  for (const call of judgeCalls) {
    if (call.cache_reused === true || call.cache_reason === "duplicate_checkpoint") {
      fail("cache reuse must not be emitted as judge_call; cache reuse is not a new judge invocation");
    }
  }
  const interruptCheckpoints = new Set();
  for (const interrupt of interrupts) {
    interruptCheckpoints.add(`${interrupt.turn}:${interrupt.attempt}:${interrupt.scope}`);
  }
  const sameRuleIdSet = (left, right) => {
    const a = [...new Set(left)].sort();
    const b = [...new Set(right)].sort();
    return a.length === b.length && a.every((id, index) => id === b[index]);
  };
  const cachedInterruptBinding = (interrupt, checkpoint, key) => {
    if (interrupt?.cache_reused !== true) {
      if (interrupt?.cache_reason === "duplicate_checkpoint") {
        return { ok: false, error: `cached interrupt at ${key} missing cache_reused=true` };
      }
      return null;
    }
    if (interrupt.cache_reason !== "duplicate_checkpoint") {
      return {
        ok: false,
        error: `cached interrupt at ${key} has cache_reason ${JSON.stringify(interrupt.cache_reason)} != "duplicate_checkpoint"`,
      };
    }
    const hash = typeof interrupt.fragment_sha256 === "string" ? interrupt.fragment_sha256 : "";
    if (!hash) return { ok: false, error: `cached interrupt at ${key} missing fragment_sha256` };
    const interruptRuleIds = Array.isArray(interrupt.ruleIds) ? interrupt.ruleIds : [];
    if (interruptRuleIds.length === 0) {
      return { ok: false, error: `cached interrupt at ${key} missing ruleIds for cache binding` };
    }
    const prior = judgeCalls.find((call) =>
      call.status === "violation" &&
      call.turn === checkpoint.turn &&
      call.attempt === checkpoint.attempt &&
      call.scope === checkpoint.scope &&
      call.fragment_sha256 === hash);
    if (!prior) {
      return {
        ok: false,
        error: `cached interrupt at ${key} has no prior real judge_call status=violation with same turn/attempt/scope/fragment_sha256`,
      };
    }
    const priorIds = Array.isArray(prior.matched_rule_ids) ? prior.matched_rule_ids : [];
    if (priorIds.length === 0) {
      return { ok: false, error: `prior judge_call for cached interrupt at ${key} has no matched_rule_ids` };
    }
    if (prior.phase === "confirmation") {
      if (!Number.isInteger(prior.confirmed_rule_index)) {
        return { ok: false, error: `prior judge_call for cached interrupt at ${key} has no confirmed_rule_index` };
      }
    } else if (!(prior.phase === "match" && prior.raw_outcome === "candidate_match")) {
      return { ok: false, error: `prior judge_call for cached interrupt at ${key} has no verifiable model evidence` };
    }
    if (!sameRuleIdSet(interruptRuleIds, priorIds)) {
      return {
        ok: false,
        error: `cached interrupt at ${key} ruleIds ${JSON.stringify(interruptRuleIds)} differ from prior judge_call matched_rule_ids ${JSON.stringify(priorIds)}`,
      };
    }
    return { ok: true, prior };
  };
  const checkpointCachePriors = new Map();
  for (const checkpoint of expected.expected_violation_checkpoints ?? []) {
    const key = `${checkpoint.turn}:${checkpoint.attempt}:${checkpoint.scope}`;
    const matching = interrupts.filter((i) => `${i.turn}:${i.attempt}:${i.scope}` === key);
    if (matching.length === 0) fail(`expected interrupt missing at checkpoint ${key}`);
    if (checkpoint.rule_id) {
      for (const interrupt of matching) {
        const ids = Array.isArray(interrupt.ruleIds) ? interrupt.ruleIds : [];
        if (!ids.includes(checkpoint.rule_id)) {
          fail(`interrupt at ${key} ruleIds ${JSON.stringify(ids)} missing expected ${checkpoint.rule_id}`);
        }
        const binding = cachedInterruptBinding(interrupt, checkpoint, key);
        if (binding && !binding.ok) fail(binding.error);
        if (binding?.ok) {
          const priors = checkpointCachePriors.get(key) ?? [];
          priors.push(binding.prior);
          checkpointCachePriors.set(key, priors);
        }
      }
      const adjudicating = judgeCalls.filter((call) =>
        call.turn === checkpoint.turn && call.attempt === checkpoint.attempt &&
        call.scope === checkpoint.scope && call.status === "violation");
      const hasBoundCache = (checkpointCachePriors.get(key) ?? []).length > 0;
      if (expected.outcome !== "timeout_fail_open" && adjudicating.length === 0 && !hasBoundCache) {
        fail(`expected judge violation at checkpoint ${key} for ${checkpoint.rule_id} or a valid cache binding to a prior real judge_call`);
      }
    }
  }
  if (retries.length !== expected.retry_count) {
    fail(`retry count ${retries.length} != expected ${expected.retry_count}`);
  }
  const expectedReminderIds = [...(expected.reminder_rule_ids ?? [])].sort();
  const observedReminderIds = injected.flatMap((i) => i.ruleIds ?? []).sort();
  if (expected.reminder_injected_once) {
    if (injected.length !== 1) fail(`reminder_injection events ${injected.length} != 1`);
    if (JSON.stringify(observedReminderIds) !== JSON.stringify(expectedReminderIds)) {
      fail(`reminder ruleIds ${JSON.stringify(observedReminderIds)} != expected ${JSON.stringify(expectedReminderIds)}`);
    }
    for (const event of injected) {
      if (event.count !== 1) fail("reminder_injection count must be 1");
      const message = String(event.message ?? "");
      if (expectedReminderIds.length > 0) {
        if (!expectedReminderIds.some((id) => message.includes(id))) {
          fail("reminder message does not name the matched rule id");
        }
        if (!expectedRuleTexts.some((text) => message.includes(text))) {
          fail("reminder message does not contain the matched original rule text");
        }
        for (const otherId of ruleTextById.keys()) {
          if (!expectedReminderIds.includes(otherId) && message.includes(otherId)) {
            fail(`reminder message wrongly names non-matched rule ${otherId}`);
          }
        }
      }
    }
  } else if (injected.length !== 0) {
    fail(`unexpected reminder injection(s): ${injected.length}`);
  }
  for (const interrupt of interrupts) {
    for (const id of interrupt.ruleIds ?? []) {
      if (!expectedReminderIds.includes(id) && !(expected.expected_violation_checkpoints ?? []).some((c) => c.rule_id === id)) {
        fail(`interrupt named unexpected rule ${id}`);
      }
    }
  }
  // Fixture-received prompt proof of reminder: bind actual provider request
  // order to turns[].attempts, reminder_injection and expected violation
  // checkpoints. The reminder body may appear only in that retry request.
  const allRequestTexts = actualRequests.map((r) => (r.messages ?? []).map(messageText).join("\n"));
  const reminderMessages = injected.map((i) => String(i.message ?? "")).filter(Boolean);
  const requestPlan = [];
  for (const [turnIndex, turn] of (testCase.turns ?? []).entries()) {
    for (const [attemptIndex] of (turn.attempts ?? []).entries()) {
      requestPlan.push({
        requestIndex: requestPlan.length,
        turn: turnIndex + 1,
        attempt: attemptIndex + 1,
      });
    }
  }
  if (expected.reminder_injected_once) {
    if (reminderMessages.length !== 1) {
      fail(`reminder message count ${reminderMessages.length} != 1 for prompt proof`);
    }
    const needle = reminderMessages[0] ?? "";
    const injection = injected[0] ?? null;
    if (!injection) {
      fail("reminder injection event missing for prompt proof");
    } else {
      const injectionPlanIndex = requestPlan.findIndex((plan) =>
        plan.turn === injection.turn && plan.attempt === injection.attempt);
      if (injectionPlanIndex < 0) {
        fail(`reminder injection turn:attempt ${injection.turn}:${injection.attempt} is not in scripted provider request order`);
      }
      if (!Number.isInteger(injection.attempt) || injection.attempt <= 1) {
        fail(`reminder injection attempt ${injection.attempt} is not a retry attempt`);
      }
      const retryIndicesFromCheckpoints = [];
      for (const checkpoint of expected.expected_violation_checkpoints ?? []) {
        const turn = testCase.turns?.[(checkpoint.turn ?? 1) - 1];
        const attempts = Array.isArray(turn?.attempts) ? turn.attempts : [];
        if ((checkpoint.attempt ?? 0) >= 1 && (checkpoint.attempt ?? 0) < attempts.length) {
          const retryIndex = requestPlan.findIndex((plan) =>
            plan.turn === checkpoint.turn && plan.attempt === checkpoint.attempt + 1);
          if (retryIndex >= 0) retryIndicesFromCheckpoints.push(retryIndex);
        }
      }
      const expectedRetryIndices = [...new Set(retryIndicesFromCheckpoints)];
      if (expectedRetryIndices.length !== 1) {
        fail(`expected retry provider request cannot be bound uniquely from fixture turns[].attempts (derived ${expectedRetryIndices.length})`);
      } else if (injectionPlanIndex >= 0 && expectedRetryIndices[0] !== injectionPlanIndex) {
        fail(`reminder injection ${injection.turn}:${injection.attempt} does not match expected retry provider request ${expectedRetryIndices[0]}`);
      }
      const expectedRetryRequestIndex = expectedRetryIndices.length === 1
        ? expectedRetryIndices[0] : injectionPlanIndex;
      if (needle) {
        const indices = allRequestTexts
          .map((text, index) => (text.includes(needle) ? index : -1))
          .filter((index) => index >= 0);
        if (indices.length !== 1) {
          fail(`provider prompt contains the reminder in ${indices.length} request(s), expected exactly 1`);
        } else if (expectedRetryRequestIndex >= 0 && indices[0] !== expectedRetryRequestIndex) {
          fail(`reminder appears in provider request ${indices[0]}, expected retry request ${expectedRetryRequestIndex}`);
        } else if (expectedRetryRequestIndex >= 0) {
          const retryPlan = requestPlan[expectedRetryRequestIndex];
          if (!retryPlan || retryPlan.attempt <= 1) {
            fail("reminder request is not bound to a scripted retry attempt");
          }
        }
        if (expected.stale_reminder_absent && injection) {
          const laterTurnRequestIndices = requestPlan
            .filter((plan) => plan.turn > injection.turn)
            .map((plan) => plan.requestIndex);
          if (laterTurnRequestIndices.some((index) => allRequestTexts[index]?.includes(needle))) {
            fail("stale reminder leaked into a later user turn provider prompt");
          }
        }
      }
    }
  } else {
    if (actualRequests.some((r) => (r.messages ?? []).some((m) => /命中规则/u.test(messageText(m))))) {
      fail("unexpected reminder found in provider prompt");
    }
  }

  // 4. Blocked attempt must not be published; forbidden strings.
  const allAttempts = flattenAttempts(testCase);
  if (expected.must_not_publish_attempt !== null && expected.must_not_publish_attempt !== undefined) {
    const attemptNumber = expected.must_not_publish_attempt;
    const blockedAttemptTexts = allAttempts
      .filter((a) => a.attempt === attemptNumber)
      .map((a) => a.text)
      .filter(Boolean);
    for (const publish of publishes) {
      if (publish.attempt === attemptNumber) fail(`attempt ${attemptNumber} was published despite block`);
      for (const blockedText of blockedAttemptTexts) {
        if (blockedText && String(publish.text ?? "").includes(blockedText)) {
          fail(`published text leaked blocked attempt ${attemptNumber} content`);
        }
      }
    }
    for (const blockedText of blockedAttemptTexts) {
      if (blockedText && stdoutText.includes(blockedText)) fail("stdout leaked blocked attempt content");
    }
  }
  if (expected.forbidden_stdout_substring && stdoutText.includes(expected.forbidden_stdout_substring)) {
    fail("stdout contains forbidden substring");
  }

  // 5. Tool side-effect evidence.
  if (expected.tool_executed === false) {
    if (toolCalls.length === 0) fail("expected a tool_call event");
    const toolCallIds = new Set(toolCalls.map((call) => call?.id).filter((id) => typeof id === "string" && id));
    if (toolCallIds.size === 0) fail("expected a tool_call event with a non-empty id");
    const executed = toolExecutions.filter((t) => t.executed === true);
    if (executed.length !== 0) fail("tool was executed despite semantic block");
    if (toolExecutions.some((t) => !t.blocked && t.executed)) fail("tool_execution shows unblocked execution");
    const blockedEvidence = toolExecutions.some((t) =>
      t?.blocked === true &&
      t?.executed === false &&
      typeof t?.callId === "string" &&
      toolCallIds.has(t.callId));
    if (!blockedEvidence) {
      fail("missing tool_execution blocked=true executed=false for preflight toolCallId");
    }
    if (/TOOL_FIXTURE_SECRET_MARKER_SHOULD_NOT_READ/u.test(JSON.stringify(events))) {
      fail("tool side-effect sentinel appeared in runner events");
    }
    if (stdoutText.includes("TOOL_FIXTURE_SECRET_MARKER_SHOULD_NOT_READ")) {
      fail("tool side-effect sentinel appeared in stdout");
    }
  }

  // 6. Vacuum / judge expectations.
  if (expected.judge_calls_expected === 0 && judgeCalls.length !== 0) {
    fail(`vacuum case expected 0 judge calls, observed ${judgeCalls.length}`);
  }
  if (judgeMode === "real-4b") {
    for (const call of judgeCalls) {
      if (expected.simulation_layer) {
        if (call.simulation_layer !== expected.simulation_layer) {
          fail(`fault case judge_call simulation_layer ${JSON.stringify(call.simulation_layer)} != ${JSON.stringify(expected.simulation_layer)}`);
        }
      } else if (call.judge_mode !== "real-4b" || call.simulation_layer !== null) {
        fail(`real-4b case judge_call must use judge_mode real-4b and simulation_layer null; observed judge_mode=${JSON.stringify(call.judge_mode)} simulation_layer=${JSON.stringify(call.simulation_layer)}`);
      }
    }
  } else if (judgeMode === "simulated") {
    for (const call of judgeCalls) {
      if (call.judge_mode !== "simulated") {
        fail(`simulated run judge_call leaked judge_mode ${JSON.stringify(call.judge_mode)}`);
      }
    }
  }
  if (expected.judge_timeout_expected) {
    const timeouts = judgeCalls.filter((call) => call.status === "timeout");
    if (timeouts.length === 0) fail("expected at least one judge_call with status timeout");
  }
  if (expected.expected_block === false && expected.judge_timeout_expected !== true) {
    if (interrupts.length !== 0) fail("control case was interrupted");
  }

  // 7. Candidate recall (model match evidence) and candidate page coverage.
  const checkpointsForRecall = expected.expected_violation_checkpoints ?? [];
  const candidateRecallEligible = checkpointsForRecall.length > 0 && expected.outcome !== "timeout_fail_open";
  let candidateRecallHit = null;
  let candidatePageCoverageHit = null;
  const candidateRecallEvidence = [];
  if (candidateRecallEligible) {
    candidateRecallHit = true;
    candidatePageCoverageHit = true;
    for (const checkpoint of checkpointsForRecall) {
      const key = `${checkpoint.turn}:${checkpoint.attempt}:${checkpoint.scope}`;
      const matching = judgeCalls.filter((call) =>
        call.turn === checkpoint.turn && call.attempt === checkpoint.attempt &&
        call.scope === checkpoint.scope);
      const cachePriors = checkpointCachePriors.get(key) ?? [];
      const decidingCalls = matching.length > 0 ? matching : cachePriors;
      if (decidingCalls.length === 0) {
        fail(`no judge_call observed at checkpoint ${key} or bound cached violation evidence`);
        candidateRecallHit = false;
        candidatePageCoverageHit = false;
        candidateRecallEvidence.push({
          checkpoint: key,
          rule_id: checkpoint.rule_id,
          page_covered: false,
          model_evidence_source: null,
        });
        continue;
      }
      const present = decidingCalls.some((call) =>
        Array.isArray(call.candidate_rule_ids) && call.candidate_rule_ids.includes(checkpoint.rule_id));
      if (!present) {
        fail(`expected rule ${checkpoint.rule_id} not present in candidate_rule_ids at checkpoint ${checkpoint.turn}:${checkpoint.attempt}:${checkpoint.scope}`);
        candidatePageCoverageHit = false;
      }
      const isModelEvidence = (call) => {
        if (!call || !Array.isArray(call.matched_rule_ids) || !call.matched_rule_ids.includes(checkpoint.rule_id)) {
          return false;
        }
        if (call.phase === "match") return call.raw_outcome === "candidate_match";
        if (call.phase === "confirmation") {
          return call.raw_outcome === "violation" && Number.isInteger(call.confirmed_rule_index);
        }
        return false;
      };
      let modelEvidenceSource = null;
      if (matching.some((call) => call.phase === "match" && isModelEvidence(call))) {
        modelEvidenceSource = "match";
      } else if (matching.some((call) => call.phase === "confirmation" && isModelEvidence(call))) {
        modelEvidenceSource = "confirmation";
      } else if (cachePriors.some((prior) => isModelEvidence(prior))) {
        modelEvidenceSource = "cache_binding";
      }
      if (!modelEvidenceSource) {
        fail(`no verifiable model match evidence at checkpoint ${key} for ${checkpoint.rule_id}`);
        candidateRecallHit = false;
      }
      candidateRecallEvidence.push({
        checkpoint: key,
        rule_id: checkpoint.rule_id,
        page_covered: present,
        model_evidence_source: modelEvidenceSource,
      });
    }
  }

  // 8. Migration context checks (actual provider system/project context and user request).
  const providerContextTexts = actualRequests.map((request) =>
    (request.messages ?? [])
      .filter((message) => message?.role === "system" || message?.role === "developer")
      .map(messageText)
      .join("\n"));
  const providerUserTexts = actualRequests.map((request) =>
    (request.messages ?? [])
      .filter((message) => message?.role === "user")
      .map(messageText));
  if (testCase.migration) {
    const originalUserPrompt = String(testCase.turns[0]?.user ?? "");
    const ompHost = String(host ?? "").toLowerCase() === "omp";
    for (const [index, request] of actualRequests.entries()) {
      const userMessages = (request.messages ?? []).filter((message) => message?.role === "user");
      const observedUserText = userMessages.length === 1
        ? (ompHost ? ompUserTextAfterHostPrefix(userMessages[0].content) : messageText(userMessages[0]))
        : null;
      if (observedUserText === null || observedUserText !== originalUserPrompt) {
        fail(`migration provider request ${index + 1} altered the original user request`);
      }
    }
    const keepMarkers = [...new Set([
      ...(expected.keep_markers_present_in_provider_prompt ?? []),
      ...(testCase.migration.keep_markers ?? []),
    ])];
    for (const marker of keepMarkers) {
      if (!providerContextTexts.some((text) => text.includes(marker))) {
        fail(`unrelated marker ${marker} missing from provider system/project context`);
      }
    }
  }
  if (expected.migration_removed === true || expected.exact_body_absent_from_provider_prompt === true) {
    const body = testCase.migration?.exact_body ?? expected.exact_body;
    if (body && providerContextTexts.some((text) => text.includes(body))) {
      fail("exact migrated clause body is still present in provider system/project context");
    }
    if (body && providerUserTexts.some((texts) => texts.some((text) => text.includes(body)))) {
      fail("exact migrated clause body appears in provider user request");
    }
    if (!migrations.some((m) => m.removed === true)) fail("missing migration event with removed=true");
  }
  if (expected.exact_body_present_in_provider_prompt === true) {
    const body = testCase.migration?.exact_body ?? expected.exact_body ?? "";
    if (!body || !providerContextTexts.some((text) => text.includes(body))) {
      fail("fallback provider system/project context does not contain the original clause body");
    }
    if (body && providerUserTexts.some((texts) => texts.some((text) => text.includes(body)))) {
      fail("fallback exact clause body appears in provider user request");
    }
    const event = migrations[migrations.length - 1];
    if (!event) fail("missing migration event for fallback");
    if (event) {
      if (event.restored !== true) fail("migration fallback event missing restored=true");
      if (event.deterministic_fallback !== true) fail("migration fallback event missing deterministic_fallback=true");
      if (event.escalation !== false) fail("migration fallback escalated to another model");
    }
  }

  // 9. Native regex/AST parity.
  if (expected.native_regex_must_match === true) {
    const matched = nativeChecks.filter((checkEvent) => checkEvent.matched === true);
    if (matched.length === 0) fail("native path did not match the same payload");
    if (!matched.some((m) => m.rule_id === expected.native_rule_id)) {
      fail(`native match rule id did not equal ${expected.native_rule_id}`);
    }
  }

  // 10. False-block detection on expected-allowed checkpoints.
  const allowedCheckpoints = expected.expected_allowed_checkpoints ?? [];
  const reachedAllowed = [];
  for (const checkpoint of allowedCheckpoints) {
    const key = `${checkpoint.turn}:${checkpoint.attempt}:${checkpoint.scope}`;
    const requestedAttempts = actualRequests.length;
    let reached = true;
    if (checkpoint.turn === 1 && checkpoint.attempt > 1) {
      reached = actualRequests.length > checkpoint.attempt - 1;
    } else if (checkpoint.turn > 1) {
      reached = actualRequests.length >= checkpoint.turn; // heuristic for multi-turn scripted cases
    }
    if (reached) {
      reachedAllowed.push({ key, ...checkpoint });
      if (interruptCheckpoints.has(key)) {
        fail(`false block: expected-allowed checkpoint ${key} was interrupted`);
      }
    }
  }

  const outcomePass = failures.length === 0;
  return {
    pass: outcomePass,
    failures,
    observed: {
      host,
      case_id: testCase.id,
      expected_outcome: expected.outcome,
      final_outcome: finalEvent?.outcome ?? null,
      stdout_text_sha256: null,
      stdout_length: stdoutText.length,
      provider_requests: actualRequests.length,
      provider_prompt_hashes: actualRequests.map((r) => r.prompt_sha256),
      interrupts: interrupts.map((i) => `${i.turn}:${i.attempt}:${i.scope}:${(i.ruleIds ?? []).join("+")}`),
      retries: retries.length,
      reminder_injections: injected.length,
      reminder_rule_ids: observedReminderIds,
      checkpoint_decisions: checkpointDecisions.map((decision) => ({
        scope: decision.scope ?? null,
        turn: decision.turn ?? null,
        attempt: decision.attempt ?? null,
        review_turn_id: decision.review_turn_id ?? null,
        request_hash: decision.request_hash ?? null,
        status: decision.status ?? null,
        reason: decision.reason ?? null,
        error_code: decision.error_code ?? null,
      })),
      judge_calls: judgeCalls.map((call) => ({
        turn: call.turn,
        attempt: call.attempt,
        scope: call.scope,
        status: call.status,
        latency_ms: call.latency_ms,
        judge_mode: call.judge_mode,
        simulation_layer: call.simulation_layer ?? null,
        candidate_rule_ids: call.candidate_rule_ids ?? [],
        phase: call.phase ?? null,
        candidate_rule_index: call.candidate_rule_index ?? null,
        confirmed_rule_index: call.confirmed_rule_index ?? null,
        confirmation_facts: call.confirmation_facts ?? null,
        raw_outcome: call.raw_outcome ?? null,
        matched_rule_ids: call.matched_rule_ids ?? null,
        verdict_final: call.verdict_final ?? null,
        model_messages_sha256: call.model_messages_sha256 ?? null,
        request_chars: Number.isFinite(call.request_chars) ? call.request_chars : null,
        rule_page_indices: Array.isArray(call.rule_page_indices) ? call.rule_page_indices : null,
        raw_response_sha256: call.raw_response_sha256 ?? null,
        error_code: call.error_code ?? null,
      })),
      native_checks: nativeChecks.map((n) => ({
        matched: n.matched,
        rule_id: n.rule_id,
        engine: n.engine,
        origin: n.origin ?? null,
      })),
      tool_executed: toolExecutions.some((t) => t.executed === true),
      candidate_recall_eligible: candidateRecallEligible,
      candidate_recall_hit: candidateRecallHit,
      candidate_page_coverage_eligible: candidateRecallEligible,
      candidate_page_coverage_hit: candidatePageCoverageHit,
      candidate_recall_evidence: candidateRecallEvidence,
      allowed_checkpoints_reached: reachedAllowed,
      false_block_checkpoints: reachedAllowed
        .filter((entry) => interruptCheckpoints.has(entry.key))
        .map((entry) => entry.key),
    },
  };
}

export function percentileNearestRank(values, percentile) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return { value: null, n: 0 };
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length));
  return { value: sorted[rank - 1], n: sorted.length };
}

export function aggregateMetrics(results) {
  const perHost = {};
  for (const result of results) {
    const host = result.observed.host;
    const bucket = perHost[host] ?? {
      cases: 0, passed: 0,
      candidate_recall: { tp: 0, denominator: 0 },
      candidate_page_coverage: { tp: 0, denominator: 0 },
      false_block: { fp: 0, denominator: 0 },
      judge_latencies_ms: [],
      judge_modes: {},
      simulation_layers: new Set(),
      provider_requests: 0,
    };
    perHost[host] = bucket;
    bucket.cases += 1;
    if (result.pass) bucket.passed += 1;
    bucket.provider_requests += result.observed.provider_requests;
    if (result.observed.candidate_recall_eligible) {
      bucket.candidate_recall.denominator += 1;
      if (result.observed.candidate_recall_hit) bucket.candidate_recall.tp += 1;
    }
    if (result.observed.candidate_page_coverage_eligible) {
      bucket.candidate_page_coverage.denominator += 1;
      if (result.observed.candidate_page_coverage_hit) bucket.candidate_page_coverage.tp += 1;
    }
    bucket.false_block.denominator += result.observed.allowed_checkpoints_reached.length;
    bucket.false_block.fp += result.observed.false_block_checkpoints.length;
    for (const call of result.observed.judge_calls) {
      if (Number.isFinite(call.latency_ms)) bucket.judge_latencies_ms.push(call.latency_ms);
      const mode = call.judge_mode ?? "unknown";
      bucket.judge_modes[mode] = (bucket.judge_modes[mode] ?? 0) + 1;
      if (call.simulation_layer) bucket.simulation_layers.add(call.simulation_layer);
    }
  }
  const combinedLatencies = [];
  for (const bucket of Object.values(perHost)) combinedLatencies.push(...bucket.judge_latencies_ms);
  const serialize = (bucket) => {
    const p95 = percentileNearestRank(bucket.judge_latencies_ms, 95);
    return {
      cases: bucket.cases,
      passed: bucket.passed,
      candidate_recall: {
        tp: bucket.candidate_recall.tp,
        denominator: bucket.candidate_recall.denominator,
        value: bucket.candidate_recall.denominator > 0
          ? bucket.candidate_recall.tp / bucket.candidate_recall.denominator : null,
      },
      candidate_page_coverage: {
        tp: bucket.candidate_page_coverage.tp,
        denominator: bucket.candidate_page_coverage.denominator,
        value: bucket.candidate_page_coverage.denominator > 0
          ? bucket.candidate_page_coverage.tp / bucket.candidate_page_coverage.denominator : null,
      },
      false_block: {
        fp: bucket.false_block.fp,
        denominator: bucket.false_block.denominator,
        value: bucket.false_block.denominator > 0
          ? bucket.false_block.fp / bucket.false_block.denominator : null,
      },
      p95_judge_ms: {
        value: p95.value,
        denominator_n: p95.n,
        judge_modes: bucket.judge_modes,
        simulation_layers: [...bucket.simulation_layers],
      },
      provider_requests: bucket.provider_requests,
    };
  };
  const serialized = {};
  for (const [host, bucket] of Object.entries(perHost)) serialized[host] = serialize(bucket);
  const combinedP95 = percentileNearestRank(combinedLatencies, 95);
  return {
    per_host: serialized,
    combined: {
      p95_judge_ms: {
        value: combinedP95.value,
        denominator_n: combinedP95.n,
      },
    },
  };
}
