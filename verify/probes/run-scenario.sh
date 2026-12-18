#!/usr/bin/env bash
# Run one isolated TTSR/extension probe scenario.
# Usage: run-scenario.sh <omp|pi> <ttsr|ext|combined>
# Raw streams and hook logs go to $PROBE_RAW_DIR (default: OS temp/ttsr-probe-raw).
set -euo pipefail
HOST="${1:?host}"
SCENARIO="${2:?scenario}"
BASE="$(cd "$(dirname "$0")/.." && pwd)"
RAW="${PROBE_RAW_DIR:-${TEMP:-/tmp}/ttsr-probe-raw}"
mkdir -p "$RAW"

case "$HOST-$SCENARIO" in
  omp-ttsr)     CWD="$BASE/probes/work-omp";   RULES=(); BLOCK=0;;
  omp-ext)      CWD="$BASE/probes/work-omp";   RULES=(--no-rules); BLOCK=1;;
  omp-combined) CWD="$BASE/probes/work-omp";   RULES=(); BLOCK=1;;
  pi-ttsr)      CWD="$BASE/probes/work-pi";    RULES=(); BLOCK=0;;
  pi-ext)       CWD="$BASE/probes/work-pi-ext"; RULES=(); BLOCK=1;;
  pi-combined)  CWD="$BASE/probes/work-pi";    RULES=(); BLOCK=1;;
  *) echo "unknown scenario: $HOST-$SCENARIO" >&2; exit 2;;
esac

 EXT=(--extension "$BASE/probes/probe-hooks.js")
 [ "$BLOCK" -eq 1 ] && EXT+=(--extension "$BASE/probes/probe-block.js")
 ISOLATE=()
 [ "$HOST" = "pi" ] && ISOLATE+=(--no-extensions)

export PROBE_LOG="$RAW/$HOST-$SCENARIO.jsonl"
: > "$PROBE_LOG"
 ( cd "$CWD" && "$HOST" -p "$(cat prompt-read.txt)" --mode json --no-session --tools read "${RULES[@]}" "${ISOLATE[@]}" "${EXT[@]}" ) \
  > "$RAW/$HOST-$SCENARIO.stream.json" 2> "$RAW/$HOST-$SCENARIO.stderr.txt"
echo "exit=$? host=$HOST scenario=$SCENARIO raw=$RAW"
