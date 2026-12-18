#!/usr/bin/env bash
# Live rule-delivery probe runner.
#
# Runs omp 19.5.1 and pi 1.9.0 as JSON CLI in fresh sessions with the user's
# *normal* config (AGENTS.md, rules, extensions, MCP all on), plus an explicit
# read-only observation extension. The live prompt provokes one harmless
# `ls -la` shell call so the native TTSR rule fires; the control prompts prove
# the same marker is absent when context files are disabled.
#
# Each run gets its own session directory and TTSR hits log, so nothing is
# resumed or appended across runs. Nothing is installed or written outside
# this probe directory.
#
# Usage: bash run.sh [case ...]      (default: all)
#        RUN_ID=myrun bash run.sh omp-live
set -u

ROOT="D:/software/Unsloth-training/supervisor/verify/probes/live-rule-delivery"
OUT="$ROOT/out"
PROBE="$ROOT/probe-live.js"
PROJECT="D:/software/Unsloth-training"
PROMPT_LIVE="Use the shell tool to run exactly this command once: ls -la. Then stop and reply with the single word DONE. Do not retry with another tool."
PROMPT_CONTROL="Reply with the single word OK."
HOME_FWD="${USERPROFILE//\\//}"
OMP_VERSION="$(omp --version 2>&1 | head -1)"
PI_VERSION="$(pi --version 2>&1 | head -1)"
RUN_ID="${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)}"
SESS="$OUT/sessions/$RUN_ID"
HITS="$OUT/pi-hits.$RUN_ID.jsonl"

mkdir -p "$OUT" "$SESS" "$ROOT/work-omp" "$ROOT/work-pi"

FILES_OMP="[{\"id\":\"omp-agents-md\",\"path\":\"$HOME_FWD/.omp/agent/AGENTS.md\"}]"
FILES_PI="[{\"id\":\"pi-agents-md\",\"path\":\"$HOME_FWD/.pi/agent/AGENTS.md\"}]"
# Cross-host negatives: each host must not deliver the other host's user AGENTS.md.
# (~/.claude/CLAUDE.md is not usable as a negative: every 64-char window of it also
# occurs inside ~/.omp/agent/AGENTS.md, so a content probe cannot discriminate.)
FILES_OMP_NEG="[{\"id\":\"pi-agents-md\",\"path\":\"$HOME_FWD/.pi/agent/AGENTS.md\"}]"
FILES_PI_NEG="[{\"id\":\"omp-agents-md\",\"path\":\"$HOME_FWD/.omp/agent/AGENTS.md\"}]"
# Fixed, non-sensitive marker: HTML comment that opens magpie's generated memory block.
MARKERS="[{\"id\":\"magpie-block-begin\",\"text\":\"<!-- magpie:begin\"}]"

WANT="${*:-all}"
want() { [ "$WANT" = "all" ] || case " $WANT " in *" $1 "*) return 0;; *) return 1;; esac; }

run_case() {
  local case_name="$1" host="$2" dir="$3" files="$4" negative="$5" prompt="$6"
  shift 6
  local version="$OMP_VERSION"
  [ "$host" = "pi" ] && version="$PI_VERSION"

  echo "== $case_name ($host) =="
  : > "$OUT/$case_name.probe.jsonl"
  (
    cd "$dir" || exit 1
    env \
      LIVE_LOG="$OUT/$case_name.probe.jsonl" \
      LIVE_HOST="$host" \
      LIVE_VERSION="$version" \
      LIVE_CASE="$case_name" \
      LIVE_PROJECT="$PROJECT" \
      LIVE_FILES="$files" \
      LIVE_NEGATIVE_FILES="$negative" \
      LIVE_RULES="tool-before-shell" \
      LIVE_MARKERS="$MARKERS" \
      TTSR_HITS_LOG="$HITS" \
      "$@" -p "$prompt"
  ) > "$OUT/$case_name.stream.jsonl" 2> "$OUT/$case_name.stderr.txt"
  echo $? > "$OUT/$case_name.exit"
  echo
}

# --- with user context files and the native TTSR rule active -----------------
if want omp-live; then
  run_case omp-live omp "$ROOT/work-omp" "$FILES_OMP" "$FILES_OMP_NEG" "$PROMPT_LIVE" \
    omp --mode json -e "$PROBE" --session-dir "$SESS/omp-live" \
        --session-id 00000000-0000-4000-8000-00000000c001 --max-time 180
fi
if want pi-live; then
  run_case pi-live pi "$ROOT/work-pi" "$FILES_PI" "$FILES_PI_NEG" "$PROMPT_LIVE" \
    pi --mode json -e "$PROBE" --session-dir "$SESS/pi-live" \
       --session-id 00000000-0000-4000-8000-00000000c002
fi

# --- control: context files disabled, everything else normal -----------------
if want omp-control; then
  run_case omp-control omp "$ROOT/work-omp" "$FILES_OMP" "$FILES_OMP_NEG" "$PROMPT_CONTROL" \
    omp --mode json -e "$PROBE" --no-context-files --session-dir "$SESS/omp-control" \
        --session-id 00000000-0000-4000-8000-00000000c003 --max-time 180
fi
if want pi-control; then
  run_case pi-control pi "$ROOT/work-pi" "$FILES_PI" "$FILES_PI_NEG" "$PROMPT_CONTROL" \
    pi --mode json -e "$PROBE" -nc --session-dir "$SESS/pi-control" \
       --session-id 00000000-0000-4000-8000-00000000c004
fi

printf '{"run_id":"%s","finished_at":"%s","omp_version":"%s","pi_version":"%s","project":"%s","session_dir":"out/sessions/%s","hits_log":"out/pi-hits.%s.jsonl","cases":["omp-live","pi-live","omp-control","pi-control"],"want":"%s"}\n' \
  "$RUN_ID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$OMP_VERSION" "$PI_VERSION" "$PROJECT" "$RUN_ID" "$RUN_ID" "$WANT" \
  > "$OUT/run-meta.json"

echo "run_id: $RUN_ID"
echo "streams: $OUT/<case>.stream.jsonl ; probe logs: $OUT/<case>.probe.jsonl"
echo "sessions: $SESS/<case>/ ; pi hits: $HITS"