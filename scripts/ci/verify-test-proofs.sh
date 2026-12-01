#!/usr/bin/env bash
# Usage: verify-test-proofs.sh <proof dir> <macOS file count>
# <proof dir> holds one verify-shard-proof-<n>/shard-proof.txt per test job (the downloaded artifacts), each written by
# scripts/ci/write-shard-proof.sh from bun's own "--shard=i/N: running R/T test files" line. A full run is three jobs:
#   verify-tests (1)  macOS: the files in scripts/ci/mac-tests.txt as one shard of one. It must have run exactly the <macOS file count> files of the list.
#   verify-tests (2)  Linux: shard 1 of 2 of every other file.
#   verify-tests (3)  Linux: shard 2 of 2 of every other file.
# Fails unless each of the three left exactly one proof that ran with exit 0, the two Linux proofs agree on the total, and their
# ran values add up to it, so bun ran every file that is not on the macOS list exactly once, and the macOS job ran the whole list.
# GitHub can report a matrix as successful when a leg never got a runner, so the job result alone is not evidence that a leg ran.
set -euo pipefail
dir=$1 mac_files=$2
if ! [[ "$mac_files" =~ ^[0-9]+$ ]] || (( mac_files == 0 )); then echo "the macOS list holds no files ($mac_files)"; exit 1; fi

# Prints "<ran> <total>" for test job $1, whose proof must be for shard $2 of $3.
read_proof() {
  local file="$dir/verify-shard-proof-$1/shard-proof.txt"
  [[ -f "$file" ]] || { echo "no completion proof from test job $1 ($file)" >&2; return 1; }
  local proof; proof="$(<"$file")"
  [[ "$proof" =~ ^shard=([0-9]+)\ shards=([0-9]+)\ ran=([0-9]+)\ total=([0-9]+)\ exit=0$ ]] \
    || { echo "test job $1: malformed or failed proof: $proof" >&2; return 1; }
  [[ "${BASH_REMATCH[1]}" == "$2" && "${BASH_REMATCH[2]}" == "$3" ]] \
    || { echo "test job $1: the proof is for shard ${BASH_REMATCH[1]} of ${BASH_REMATCH[2]}, expected $2 of $3" >&2; return 1; }
  (( ${BASH_REMATCH[3]} > 0 )) || { echo "test job $1 ran no test files" >&2; return 1; }
  echo "${BASH_REMATCH[3]} ${BASH_REMATCH[4]}"
}
mac="$(read_proof 1 1 1)" || exit 1
a="$(read_proof 2 1 2)" || exit 1
b="$(read_proof 3 2 2)" || exit 1
read -r mac_ran mac_total <<<"$mac"
read -r a_ran a_total <<<"$a"
read -r b_ran b_total <<<"$b"
[[ "$mac_ran" == "$mac_files" && "$mac_total" == "$mac_files" ]] || { echo "the macOS job ran $mac_ran of $mac_total files, the list holds $mac_files"; exit 1; }
[[ "$a_total" == "$b_total" ]] || { echo "the Linux jobs saw $a_total and $b_total test files"; exit 1; }
[[ "$(( a_ran + b_ran ))" == "$a_total" ]] || { echo "the Linux jobs ran $(( a_ran + b_ran )) test files, bun discovered $a_total"; exit 1; }
[[ "$(find "$dir" -name shard-proof.txt | wc -l | tr -d ' ')" == 3 ]] || { echo "unexpected extra shard proofs under $dir"; exit 1; }
echo "all test jobs completed: $mac_ran files on macOS, $(( a_ran + b_ran )) of $a_total on Linux ($(( mac_ran + a_total )) in all)"
