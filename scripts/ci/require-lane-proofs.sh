#!/usr/bin/env bash
# Usage: require-lane-proofs.sh <lane log> <lane>...
# <lane log> is the captured output of `bun run studio:lanes`. Fails unless every named lane printed its completion line, `STUDIO LANE <lane> OK`, exactly once,
# and no lane printed a PARTIAL line. The runner prints PARTIAL (not proof) and exits 0 for a lane that ran without something it needs, so the exit code alone
# is not evidence that a lane completed; this is the second check a verify step makes after the first (the lane run exiting 0, which the step's pipefail keeps).
set -euo pipefail
log=$1
shift
(( $# > 0 )) || { echo "no lane named: nothing would be required"; exit 1; }
[[ -s "$log" ]] || { echo "the lane log $log is missing or empty"; exit 1; }
if grep -E -q '^STUDIO LANE [A-Za-z0-9_-]+ PARTIAL' "$log"; then
  echo "a lane ran partially, which is not proof:"
  grep -E '^STUDIO LANE [A-Za-z0-9_-]+ PARTIAL' "$log"
  exit 1
fi
for lane in "$@"; do
  [[ "$lane" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo "invalid lane name: $lane"; exit 1; }
  count="$(grep -c -x -F "STUDIO LANE $lane OK" "$log" || true)"
  [[ "$count" == 1 ]] || { echo "lane $lane printed its OK line $count times, not once"; exit 1; }
  echo "lane $lane: OK line present once"
done
