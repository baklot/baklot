#!/usr/bin/env bash
# Usage: verify-shard-proofs.sh <proof dir> <shards> [<expected total>]
# <proof dir> holds one verify-shard-proof-<i>/shard-proof.txt per shard (the downloaded artifacts). Each proof carries bun's own
# banner from that shard: ran, the files the shard ran, and total, the files bun discovered. Fails unless every shard 1..<shards>
# left exactly one proof that ran with exit 0, every proof reports the same total, and the ran values add up to it, so every file
# bun discovered ran exactly once. GitHub can report a matrix as successful when a leg never got a runner, so the job result
# alone is not evidence that a shard ran. Nothing here runs a test runner or counts files itself. With <expected total> (a scoped run, whose
# files the affected job selected) the total bun reports must also be that number, so a selected file that bun did not find fails.
set -euo pipefail
dir=$1 shards=$2 expected=${3:-}
sum=0 total=""
for i in $(seq 1 "$shards"); do
  file="$dir/verify-shard-proof-$i/shard-proof.txt"
  [[ -f "$file" ]] || { echo "no completion proof from shard $i of $shards ($file)"; exit 1; }
  proof="$(<"$file")"
  [[ "$proof" =~ ^shard=([0-9]+)\ shards=([0-9]+)\ ran=([0-9]+)\ total=([0-9]+)\ exit=0$ ]] \
    || { echo "unreadable proof from shard $i: $proof"; exit 1; }
  ran=${BASH_REMATCH[3]} reported=${BASH_REMATCH[4]}
  [[ "${BASH_REMATCH[1]}" == "$i" && "${BASH_REMATCH[2]}" == "$shards" ]] \
    || { echo "shard $i proof names another shard (a duplicate or misplaced proof): $proof"; exit 1; }
  [[ -z "$total" || "$reported" == "$total" ]] || { echo "shard $i saw $reported test files, an earlier shard saw $total"; exit 1; }
  total=$reported
  (( ran > 0 )) || { echo "shard $i ran no test files"; exit 1; }
  sum=$(( sum + ran ))
  echo "shard $i: ran $ran of $total"
done
[[ "$(find "$dir" -name shard-proof.txt | wc -l | tr -d ' ')" == "$shards" ]] || { echo "unexpected extra shard proofs under $dir"; exit 1; }
[[ "$sum" == "$total" ]] || { echo "shards ran $sum test files, bun discovered $total"; exit 1; }
[[ -z "$expected" || "$total" == "$expected" ]] || { echo "bun discovered $total test files, the decision selected $expected"; exit 1; }
echo "all $shards shards completed: $sum of $total test files"
