#!/usr/bin/env bash
# The number of test files `bun test` discovers in the current directory, asked of bun itself so it can never disagree with the
# shards: bun matches *.test.*, *_test.*, *.spec.* and *_spec.* in any letter case, skips node_modules and dot directories, and
# honours bunfig.toml's pathIgnorePatterns. `bun test --shard=1/1` prints "running N/N test files" before it imports anything,
# so the count is read from that line and bun is stopped there. No dependencies need to be installed.
set -euo pipefail
log="$(mktemp)"
pid=""
cleanup() { [[ -z "$pid" ]] || kill "$pid" 2>/dev/null || true; rm -f "$log"; }
trap cleanup EXIT
bun test --config=bunfig.toml --shard=1/1 --test-name-pattern='^$never-matches' >"$log" 2>&1 &
pid=$!
for _ in $(seq 1 600); do
  if [[ "$(<"$log")" =~ running\ ([0-9]+)/([0-9]+)\ test\ files? ]]; then
    printf '%s\n' "${BASH_REMATCH[2]}"
    exit 0
  fi
  kill -0 "$pid" 2>/dev/null || break
  sleep 0.1
done
[[ "$(<"$log")" =~ running\ ([0-9]+)/([0-9]+)\ test\ files? ]] && { printf '%s\n' "${BASH_REMATCH[2]}"; exit 0; }
echo "bun test did not report how many test files it discovered:" >&2
cat "$log" >&2
exit 1
