#!/usr/bin/env bash
# Run the presentation probes in isolated, ephemeral JSON CLI sessions.
# Raw streams and hook logs stay in the system temp directory; only the
# sanitized .evidence.json files are written into the evidence directory.
set -u

ROOT="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$ROOT/../../evidence/presentation}"
RAW="${PROBE_RAW_DIR:-${TMPDIR:-/tmp}/presentation-probe-$$}"
CWD="$ROOT/work-presentation"
PROMPT="$CWD/prompt-exact.txt"
OMP_VERSION="$(omp --version 2>&1 | head -1)"
PI_VERSION="$(pi --version 2>&1 | head -1)"

mkdir -p "$OUT" "$RAW"

run_probe() {
  local host="$1"
  local scenario="$2"
  local extension="$3"
  local stream="$RAW/$host-$scenario.stream.json"
  local stderr_file="$RAW/$host-$scenario.stderr.txt"
  local hooks="none"
  local exit_code
  local -a command

  if [ "$host" = "omp" ]; then
    command=(omp -p "$(cat "$PROMPT")" --mode json --no-session --no-rules --no-extensions --tools read)
    [ -n "$extension" ] && command+=(--extension "$ROOT/$extension")
  else
    command=(pi -p "$(cat "$PROMPT")" --mode json --no-session --no-extensions \
      --no-context-files --no-skills --no-prompt-templates --no-themes --no-mcp \
      --tools read)
    [ -n "$extension" ] && command+=(--extension "$ROOT/$extension")
  fi

  if [ -n "$extension" ]; then
    hooks="$RAW/$host-$scenario.hooks.jsonl"
    : > "$hooks"
    ( cd "$CWD" && PROBE_LOG="$hooks" "${command[@]}" ) > "$stream" 2> "$stderr_file"
  else
    ( cd "$CWD" && "${command[@]}" ) > "$stream" 2> "$stderr_file"
  fi
  exit_code=$?

  local version="$PI_VERSION"
  [ "$host" = "omp" ] && version="$OMP_VERSION"

  node "$ROOT/extract-presentation.mjs" \
    --host "$host" --hostVersion "$version" --scenario "$scenario" \
    --cwd "work-presentation" --stream "$stream" --hooks "$hooks" \
    --stderr "$stderr_file" --exit "$exit_code" --extensions "${extension:-none}" \
    --out "$OUT/$host-$scenario.evidence.json"
}

run_probe omp native ""
run_probe pi native ""
run_probe omp observe presentation-observe.js
run_probe pi observe presentation-observe.js
run_probe omp rewrite presentation-rewrite.omp.js
run_probe pi rewrite presentation-rewrite.pi.js
run_probe omp renderer presentation-renderer.omp.js
run_probe pi renderer presentation-renderer.pi.js

( cd "$RAW" && sha256sum ./*.stream.json ./*.hooks.jsonl ./*.stderr.txt > SHA256SUMS ) 2>/dev/null || true
node "$ROOT/assert-presentation.mjs" "$OUT"
echo "raw streams kept in: $RAW"