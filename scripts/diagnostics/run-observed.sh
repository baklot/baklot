#!/usr/bin/env bash
# PR185 planner Unit A: run a test set under an outside process observer.
#
#   run-observed.sh <fresh-output-dir> [focused|gate] [burners]
#
#   focused  the seven test files named in the planner's focused command
#   gate     bun run gate (the required CI command, without the Blender wrapper)
#   burners  optional count of CPU-burning children this script starts and
#            then kills by PID, to test whether contention alone reproduces the
#            stall. Burners are not descendants of the test, so the observer
#            does not track them.
#
# Writes everything into a fresh output directory and prints only exit codes
# and paths. The environment is never printed.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${1:-}"
MODE="${2:-focused}"
BURNERS="${3:-0}"
if [ -z "$OUT" ] || [ -e "$OUT" ]; then
  echo "usage: $0 <fresh-output-dir> [focused|gate] [burners]  (dir must not exist)" >&2
  exit 2
fi
mkdir -p "$OUT" || exit 2
cd "$ROOT" || exit 2

TRACE="$OUT/trace.jsonl"
: > "$TRACE"

BURN_PIDS=()
for _ in $(seq 1 "$BURNERS"); do
  python3 -c 'while True: pass' &
  BURN_PIDS+=("$!")
done
cleanup_burners() {
  for pid in "${BURN_PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
}
trap cleanup_burners EXIT

if [ "$MODE" = "gate" ]; then
  TEST_CMD=(bun run gate)
else
  TEST_CMD=(
    bun run scripts/run-deterministic-tests.ts
    packages/assembly/test/bundle-subprocess.test.ts
    packages/assembly/test/bundle-entry.test.ts
    packages/assembly/test/loudness-conform.test.ts
    packages/assembly/test/media-timing.test.ts
    packages/assembly/test/chunked-render-timing.test.ts
    packages/assembly/test/bundle-replay.test.ts
    packages/assembly/test/assemble-render.test.ts
    --timeout 75000 --parallel=1
  )
fi

# Same flags as the required CI step (.github/workflows/pr.yml). The trace path
# is the only addition. `env` execs the command, so $! is the test's own PID.
env \
  CI=true \
  PYTHON_PATH="$ROOT/.venv/bin/python" \
  BACKLOT_TIMING_CAPTURE=1 \
  BACKLOT_BUNDLE_TIMING=1 \
  BACKLOT_PREVIZ_DEVICE=CPU \
  BACKLOT_PROCESS_TRACE_FILE="$TRACE" \
  "${TEST_CMD[@]}" \
  > "$OUT/test.log" 2>&1 &
RUN_PID=$!

python3 "$ROOT/scripts/diagnostics/observe-process-tree.py" \
  --root-pid "$RUN_PID" \
  --out "$OUT/observer" \
  --trace "$TRACE" \
  > "$OUT/observer.log" 2>&1 &
OBS_PID=$!

wait "$RUN_PID"
TEST_EXIT=$?
wait "$OBS_PID"
OBS_EXIT=$?
cleanup_burners
trap - EXIT

echo "OUT=$OUT"
echo "MODE=$MODE BURNERS=$BURNERS"
echo "TEST_EXIT=$TEST_EXIT"
echo "OBSERVER_EXIT=$OBS_EXIT"
exit "$TEST_EXIT"
