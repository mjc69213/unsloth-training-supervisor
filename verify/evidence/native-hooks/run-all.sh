#!/usr/bin/env bash
# Re-run all six isolated probes and regenerate the sanitized evidence pack.
# Raw JSONL/streams stay in $PROBE_RAW_DIR (OS temp), never in the project.
set -euo pipefail
PACK="$(cd "$(dirname "$0")" && pwd)"
VERIFY="$(cd "$PACK/../.." && pwd)"
PROBES="$VERIFY/probes"
RAW="${PROBE_RAW_DIR:-${TEMP:-/tmp}/ttsr-probe-raw}"
mkdir -p "$RAW" "$PACK"

for scenario in ttsr ext combined; do
  for host in omp pi; do
    VERSION="$("$host" --version 2>/dev/null | head -n1)"
    bash "$PROBES/run-scenario.sh" "$host" "$scenario"
    case "$host-$scenario" in
      omp-ext)  CWD="work-omp";;
      pi-ext)   CWD="work-pi-ext";;
      *)        CWD="work-$host";;
    esac
    EXTS="probe-hooks.js"
    RULES="project"
    PI_ISO="isolated"
    [ "$scenario" != "ttsr" ] && EXTS="probe-hooks.js,probe-block.js"
    [ "$scenario" = "ext" ] && RULES="none"
    node "$PROBES/extract.mjs" \
      --host "$host" --scenario "$scenario" --cwd "$CWD" \
      --stream "$RAW/$host-$scenario.stream.json" \
      --hooks "$RAW/$host-$scenario.jsonl" \
      --exit 0 --out "$PACK/$host-$scenario.evidence.json" \
      --hostVersion "$VERSION" --rules "$RULES" --piExtensionsIsolated "$PI_ISO" --extensions "$EXTS"
  done
done
