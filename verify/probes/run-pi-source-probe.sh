#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$HERE/work-pi"
PACK="$HERE/../evidence/native-hooks"
RAW="${PROBE_RAW_DIR:-${TMPDIR:-/tmp}/pi-ttsr-source-$$}"
HOME_DIR="${HOME:-${USERPROFILE:-}}"
PI_EXT="${PI_TTSR_EXT:-$HOME_DIR/.pi/agent/extensions/ttsr/index.ts}"
CONFIG="$HERE/pi-ttsr-source-config.json"
PROMPT="$(<"$WORK/prompt-ttsr.txt")"

if [ ! -f "$PI_EXT" ]; then
  echo "TTSR extension not found: $PI_EXT" >&2
  echo "Set PI_TTSR_EXT to the installed extension entry; no files were modified." >&2
  exit 2
fi
mkdir -p "$RAW/control" "$RAW/ttsr" "$PACK"
: > "$RAW/control/hits.log"
: > "$RAW/ttsr/hits.log"

run_control() {
  (
    cd "$WORK"
    PROBE_LOG="$RAW/control/hooks.jsonl" \
    TTSR_CONFIG_PATH="$CONFIG" \
    TTSR_HITS_LOG="$RAW/control/hits.log" \
    pi -p "$PROMPT" --mode json --no-session --tools read --no-extensions \
      --no-context-files --no-skills --no-prompt-templates --no-themes --no-mcp \
      --extension "$HERE/probe-hooks.js"
  ) > "$RAW/control/stream.json" 2> "$RAW/control/stderr.txt"
}

run_ttsr() {
  (
    cd "$WORK"
    PROBE_LOG="$RAW/ttsr/hooks.jsonl" \
    TTSR_CONFIG_PATH="$CONFIG" \
    TTSR_HITS_LOG="$RAW/ttsr/hits.log" \
    pi -p "$PROMPT" --mode json --no-session --tools read --no-extensions \
      --no-context-files --no-skills --no-prompt-templates --no-themes --no-mcp \
      --extension "$HERE/probe-hooks.js" \
      --extension "$PI_EXT"
  ) > "$RAW/ttsr/stream.json" 2> "$RAW/ttsr/stderr.txt"
}

run_control
run_ttsr

node "$HERE/extract.mjs" \
  --host pi --scenario pi-ttsr-control --cwd work-pi \
  --stream "$RAW/control/stream.json" --hooks "$RAW/control/hooks.jsonl" \
  --hits "$RAW/control/hits.log" --exit 0 \
  --out "$PACK/pi-ttsr-control.evidence.json" \
  --hostVersion 1.9.0 --rules project --piExtensionsIsolated isolated \
  --ttsrSource none --ttsrConfig isolated_project_file --hitsLog isolated_temp \
  --promptFile prompt-ttsr.txt --extensions probe-hooks.js

node "$HERE/extract.mjs" \
  --host pi --scenario pi-ttsr-explicit --cwd work-pi \
  --stream "$RAW/ttsr/stream.json" --hooks "$RAW/ttsr/hooks.jsonl" \
  --hits "$RAW/ttsr/hits.log" --exit 0 \
  --out "$PACK/pi-ttsr-explicit.evidence.json" \
  --hostVersion 1.9.0 --rules project --piExtensionsIsolated isolated \
  --ttsrSource explicit_extension --ttsrConfig isolated_project_file --hitsLog isolated_temp \
  --promptFile prompt-ttsr.txt --extensions probe-hooks.js,ttsr/index.ts

echo "RAW=$RAW"
echo "CONTROL=$PACK/pi-ttsr-control.evidence.json"
echo "TTSR=$PACK/pi-ttsr-explicit.evidence.json"