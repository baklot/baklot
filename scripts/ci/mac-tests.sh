#!/usr/bin/env bash
# Usage: scripts/ci/mac-tests.sh files|ignore|count
# Reads scripts/ci/mac-tests.txt, the test files that run on macOS (ci/README.md says why each one does).
#   files   the paths, space separated: the value of BACKLOT_SELECTED_TESTS for the macOS shard.
#   ignore  one --path-ignore-patterns=<path> flag per file: what the Linux shards pass so they run every other file.
#   count   how many files the list holds.
set -euo pipefail
list="$(dirname "${BASH_SOURCE[0]}")/mac-tests.txt"
paths() { sed -e 's/[[:space:]]*#.*$//' -e '/^[[:space:]]*$/d' "$list"; }
case "${1:-}" in
  files) paths | tr '\n' ' ' ;;
  ignore) paths | sed 's/^/--path-ignore-patterns=/' | tr '\n' ' ' ;;
  count) paths | wc -l | tr -d ' ' ;;
  *) echo "usage: mac-tests.sh files|ignore|count" >&2; exit 2 ;;
esac
