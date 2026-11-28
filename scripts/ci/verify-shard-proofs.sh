#!/usr/bin/env bash
# Usage: verify-shard-proofs.sh <proof dir> <shards> <expected total test files>
# <proof dir> holds one verify-shard-proof-<i>/shard-proof.txt per shard (the downloaded artifacts). Fails unless every
# shard left a proof that it ran with exit 0 and the files they ran add up to the whole suite. GitHub can report a
# matrix as successful when a leg never got a runner, so the job result alone is not evidence that a shard ran.
set -euo pipefail
dir=$1 shards=$2 expected=$3
sum=0
for i in $(seq 1 "$shards"); do
  file="$dir/verify-shard-proof-$i/shard-proof.txt"
  [[ -f "$file" ]] || { echo "no completion proof from shard $i of $shards ($file)"; exit 1; }
  proof="$(<"$file")"
  [[ "$proof" =~ ^shard=([0-9]+)\ shards=([0-9]+)\ ran=([0-9]+)\ total=([0-9]+)\ exit=0$ ]] \
    || { echo "unreadable proof from shard $i: $proof"; exit 1; }
  [[ "${BASH_REMATCH[1]}" == "$i" && "${BASH_REMATCH[2]}" == "$shards" ]] || { echo "shard $i proof names another shard: $proof"; exit 1; }
  [[ "${BASH_REMATCH[4]}" == "$expected" ]] || { echo "shard $i saw ${BASH_REMATCH[4]} test files, the checkout has $expected"; exit 1; }
  (( ${BASH_REMATCH[3]} > 0 )) || { echo "shard $i ran no test files"; exit 1; }
  sum=$(( sum + BASH_REMATCH[3] ))
  echo "shard $i: ran ${BASH_REMATCH[3]} of $expected"
done
[[ "$(find "$dir" -name shard-proof.txt | wc -l | tr -d ' ')" == "$shards" ]] || { echo "unexpected extra shard proofs under $dir"; exit 1; }
[[ "$sum" == "$expected" ]] || { echo "shards ran $sum test files, the suite has $expected"; exit 1; }
echo "all $shards shards completed: $sum of $expected test files"
