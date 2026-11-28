#!/usr/bin/env bash
# The number of files `bun test` runs in this checkout: tracked test files, minus the *.live.test.ts files that
# bunfig.toml's pathIgnorePatterns excludes. The verify aggregator compares the shards' reports with this count.
set -euo pipefail
git ls-files -z \
  | tr '\0' '\n' \
  | { grep -E '(^|/)[^/]*[._](test|spec)\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$' || true; } \
  | { grep -vE '\.live\.test\.ts$|(^|/)node_modules/' || true; } \
  | wc -l | tr -d ' '
