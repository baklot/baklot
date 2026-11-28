#!/usr/bin/env bash
# Usage: write-shard-proof.sh <bun test log> <shard> <shards> <proof file>
# Run only after the shard's tests exited 0. Reads the "--shard=i/N: running R/T test files" line that bun test prints,
# checks it names this shard, and writes one line of completion evidence for the verify aggregator.
set -euo pipefail
log=$1 shard=$2 shards=$3 out=$4
line="$(grep -E -m1 -- '--shard=[0-9]+/[0-9]+: running [0-9]+/[0-9]+ test files?' "$log" || true)"
[[ "$line" =~ --shard=([0-9]+)/([0-9]+):\ running\ ([0-9]+)/([0-9]+)\ test\ files? ]] \
  || { echo "no '--shard=i/N: running R/T test files' line in $log"; exit 1; }
[[ "${BASH_REMATCH[1]}" == "$shard" && "${BASH_REMATCH[2]}" == "$shards" ]] \
  || { echo "log reports shard ${BASH_REMATCH[1]}/${BASH_REMATCH[2]}, expected $shard/$shards"; exit 1; }
(( ${BASH_REMATCH[3]} > 0 )) || { echo "shard $shard ran no test files"; exit 1; }
mkdir -p "$(dirname "$out")"
printf 'shard=%s shards=%s ran=%s total=%s exit=0\n' "$shard" "$shards" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}" > "$out"
cat "$out"
