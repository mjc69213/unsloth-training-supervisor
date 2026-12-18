#!/usr/bin/env bash
# Context-source probe runner. Usage: bash run.sh [case ...]
# Records only whitelisted fields; never persists payload text.
set -u

BASE="D:/software/Unsloth-training/supervisor/verify/probes/context-source"
OUT="$BASE/out"
PROBE="$BASE/probe-ctx.js"
PROJECT="D:/software/Unsloth-training"
PROMPT="Reply with OK only."

run_case() {
  local host="$1" name="$2" dir="$3" fixture="$4" markers="$5" control="$6"
  shift 6
  local version
  if [ "$host" = "omp" ]; then version="$(omp --version)"; else version="$(pi --version)"; fi

  echo "== $name ($host) =="
  (
    cd "$dir" || exit 1
    env \
      CTX_PROBE_LOG="$OUT/$name.jsonl" \
      CTX_PROBE_HOST="$host" \
      CTX_PROBE_VERSION="$version" \
      CTX_PROBE_MARKERS="$markers" \
      CTX_PROBE_FIXTURE="$fixture" \
      CTX_PROBE_PROJECT="$PROJECT" \
      CTX_PROBE_CONTROL="$control" \
      "$@" -p "$PROMPT"
  )
  echo
}

WANT="${*:-all}"
want() { [ "$WANT" = "all" ] || case " $WANT " in *" $1 "*) return 0;; *) return 1;; esac; }

common=(--no-session)
FIXTURE_MARKERS='["CTXPROBE-7f3a91c4"]'
NESTED_MARKERS='["CTXPROBE-PARENT-9c41e2b7","CTXPROBE-CHILD-9c41e2b7"]'

if want omp-on; then
  run_case omp omp-on "$BASE/fixture" "$BASE/fixture" "$FIXTURE_MARKERS" 0 \
    omp --no-extensions -e "$PROBE" "${common[@]}" --no-rules --no-skills --no-lsp --max-time 120
fi
if want omp-control; then
  run_case omp omp-control "$BASE/fixture" "$BASE/fixture" "$FIXTURE_MARKERS" 1 \
    omp --no-extensions -e "$PROBE" "${common[@]}" --no-rules --no-skills --no-lsp --no-context-files --max-time 120
fi
if want omp-nested; then
  run_case omp omp-nested "$BASE/nested/cwd" "$BASE/nested" "$NESTED_MARKERS" 0 \
    omp --no-extensions -e "$PROBE" "${common[@]}" --no-rules --no-skills --no-lsp --max-time 120
fi
if want pi-on; then
  run_case pi pi-on "$BASE/fixture" "$BASE/fixture" "$FIXTURE_MARKERS" 0 \
    pi -ne -e "$PROBE" "${common[@]}"
fi
if want pi-control; then
  run_case pi pi-control "$BASE/fixture" "$BASE/fixture" "$FIXTURE_MARKERS" 1 \
    pi -ne -e "$PROBE" "${common[@]}" -nc
fi
if want pi-nested; then
  run_case pi pi-nested "$BASE/nested/cwd" "$BASE/nested" "$NESTED_MARKERS" 0 \
    pi -ne -e "$PROBE" "${common[@]}"
fi
