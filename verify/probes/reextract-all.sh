#!/usr/bin/env bash
# Rebuild the six sanitized evidence files from raw streams without re-running hosts.
# Usage: PROBE_RAW_DIR=/tmp/ttsr-probe-raw bash reextract-all.sh [output-dir]
set -euo pipefail
PACK="$(cd "$(dirname "$0")" && pwd)"
PROBES="$PACK"
RAW="${PROBE_RAW_DIR:-${TEMP:-/tmp}/ttsr-probe-raw}"
OUT="${1:-$PROBES/../evidence/native-hooks}"
 mkdir -p "$OUT"
PI_ISO="${PI_EXTENSIONS_ISOLATED:-not_isolated}"

for scenario in ttsr ext combined; do
  for host in omp pi; do
    case "$host-$scenario" in
      omp-ext)  CWD="work-omp";;
      pi-ext)   CWD="work-pi-ext";;
      *)        CWD="work-$host";;
    esac
    EXTS="probe-hooks.js"
    RULES="project"
    if [ "$scenario" = "ext" ]; then
      EXTS="probe-hooks.js,probe-block.js"
      RULES="none"
    elif [ "$scenario" = "combined" ]; then
      EXTS="probe-hooks.js,probe-block.js"
    fi
    VERSION="$("$host" --version 2>/dev/null | head -n1)"
    node "$PROBES/extract.mjs" \
      --host "$host" --scenario "$scenario" --cwd "$CWD" \
      --stream "$RAW/$host-$scenario.stream.json" \
      --hooks "$RAW/$host-$scenario.jsonl" \
      --exit 0 --out "$OUT/$host-$scenario.evidence.json" \
      --hostVersion "$VERSION" --rules "$RULES" --piExtensionsIsolated "$PI_ISO" --extensions "$EXTS"
  done
done
