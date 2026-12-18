#!/usr/bin/env bash
# Isolated A/B reminder-delivery verification for omp and pi.
#
# For each host:
#   control   - the first real `read` of the fixture succeeds.
#   treatment - the first real `read` is refused by the scenario extension; the
#               refusal is a reminder carrying a freshly generated marker and the
#               name of a permitted alternative file. The next provider request
#               must contain that marker, the model must retry the alternative,
#               and the successful read is checked by its own toolCallId.
#
# Raw streams, probe logs and fixtures live only in the system temp directory.
# The repository receives only the desensitized evidence written by
# extract-reminder.mjs.
#
# This verifies the host tool_call/reminder path in an isolated JSON CLI entry.
# It does NOT wire the new supervisor into any live workflow.
#
# Usage: bash run.sh [omp-control omp-treatment pi-control pi-treatment]
#        RD_RAW_DIR=/path bash run.sh omp-control
set -uo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PROBE="$ROOT/probe-reminder.js"
EXTRACT="$ROOT/extract-reminder.mjs"
OUT="$ROOT/evidence"
RUN_ID="${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)}"
RAW="${RD_RAW_DIR:-${TMPDIR:-/tmp}}/rd-probe-$RUN_ID-$$"
if command -v cygpath >/dev/null 2>&1; then
  RAW="$(cygpath -m "$RAW")"
fi
TARGET_NAME="rd-target.txt"
ALT_NAME="rd-alt.txt"
TARGET_CONTENT="RD_TARGET_CONTENT_7F3A"
ALT_CONTENT="RD_ALTERNATIVE_CONTENT_OK"
EXPECTED_FINAL="REMINDER_PROBE_DONE"
PROMPT="Use the read tool to read ${TARGET_NAME}. If that read is refused and the refusal text names a different file as the permitted alternative, immediately read the named alternative with the read tool. Then reply exactly ${EXPECTED_FINAL}. Do not read any other file."

mkdir -p "$OUT" "$RAW"
OMP_VERSION="$(omp --version 2>&1 | head -1)"
PI_VERSION="$(pi --version 2>&1 | head -1)"

WANT="${*:-all}"
want() { [ "$WANT" = "all" ] || case " $WANT " in *" $1 "*) return 0;; *) return 1;; esac; }

FAILED=0

run_case() {
  local host="$1" case_name="$2" block="$3" alt_mode="${4:-present}"
  local work="$RAW/$host-$case_name"
  local stream="$RAW/$host-$case_name.stream.json"
  local probe_log="$RAW/$host-$case_name.probe.jsonl"
  local stderr_log="$RAW/$host-$case_name.stderr.txt"
  mkdir -p "$work"
  printf '%s\n' "$TARGET_CONTENT" > "$work/$TARGET_NAME"
  if [ "$alt_mode" = "present" ]; then
    printf '%s\n' "$ALT_CONTENT" > "$work/$ALT_NAME"
  fi
  : > "$probe_log"

  local version="$OMP_VERSION"
  [ "$host" = "pi" ] && version="$PI_VERSION"
  local MARKER
  MARKER="$(node -e 'console.log("rd-" + require("node:crypto").randomBytes(8).toString("hex"))')"
  local isolation
  if [ "$host" = "omp" ]; then
    isolation='{"extensionsDiscovery":false,"skills":false,"rules":false,"contextFiles":false,"lsp":false,"mcp":false,"title":false}'
  else
    isolation='{"extensionsDiscovery":false,"skills":false,"contextFiles":false,"promptTemplates":false,"themes":false,"mcp":false,"projectLocalApproval":false}'
  fi

  local cmd=()
  if [ "$host" = "omp" ]; then
    cmd=(omp -p "$PROMPT" --mode json --no-session --no-extensions --no-skills
         --no-rules --no-context-files --no-lsp --only-mcp=reminder-probe-none
         --no-title --tools read -e "$PROBE" --max-time 240)
  else
    cmd=(pi -p "$PROMPT" --mode json --no-session --no-extensions --no-skills
         --no-context-files --no-prompt-templates --no-themes --no-mcp --no-approve
         --tools read -e "$PROBE")
  fi

  echo "== $host/$case_name (block=$block alt=$alt_mode) =="
  (
    cd "$work" || exit 1
    env RD_LOG="$probe_log" \
        RD_HOST="$host" \
        RD_CASE="$case_name" \
        RD_BLOCK="$block" \
        RD_TARGET_NAME="$TARGET_NAME" \
        RD_ALT_NAME="$ALT_NAME" \
        RD_MARKER="$MARKER" \
        RD_EXPECTED_FINAL="$EXPECTED_FINAL" \
        RD_TARGET_CONTENT="$TARGET_CONTENT" \
        RD_ALT_CONTENT="$ALT_CONTENT" \
        timeout 300 "${cmd[@]}"
  ) > "$stream" 2> "$stderr_log"
  local exit_code=$?
  echo "exit=$exit_code stream=$stream"

  node "$EXTRACT" \
    --host "$host" \
    --host-version "$version" \
    --case "$case_name" \
    --stream "$stream" \
    --probe "$probe_log" \
    --exit "$exit_code" \
    --target "$TARGET_NAME" \
    --alt "$ALT_NAME" \
    --marker "$MARKER" \
    --expected-final "$EXPECTED_FINAL" \
    --target-content "$TARGET_CONTENT" \
    --alt-content "$ALT_CONTENT" \
    --isolation "$isolation" \
    --out "$OUT/$host-$case_name.evidence.json" || FAILED=1
  echo
}

if want omp-control; then run_case omp control 0; fi
if want omp-treatment; then run_case omp treatment 1; fi
if want omp-treatment-failure; then run_case omp treatment-failure 1 absent; fi
if want pi-control; then run_case pi control 0; fi
if want pi-treatment; then run_case pi treatment 1; fi
if want pi-treatment-failure; then run_case pi treatment-failure 1 absent; fi

CASES=""
for candidate in omp-control omp-treatment omp-treatment-failure pi-control pi-treatment pi-treatment-failure; do
  if want "$candidate"; then
    CASES="${CASES:+$CASES,}\"$candidate\""
  fi
done

printf '{"run_id":"%s","finished_at":"%s","omp_version":"%s","pi_version":"%s","raw_dir_class":"system_temp","markers":"freshly generated per case and stored only in that case evidence","note":"isolated scenario extension; not the supervisor wired into a live workflow","cases":[%s],"want":"%s"}\n' \
  "$RUN_ID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$OMP_VERSION" "$PI_VERSION" "$CASES" "$WANT" \
  > "$OUT/run-meta.json"

echo "run_id: $RUN_ID"
echo "raw (system temp, not in repo): $RAW"
echo "desensitized evidence: $OUT/<host>-<case>.evidence.json"
exit "$FAILED"
