#!/usr/bin/env bash
set -euo pipefail

repo="${GITHUB_REPOSITORY:?}"
policy="$(gh api "repos/$repo/immutable-releases")" || { echo 'Cannot verify immutable release policy' >&2; exit 1; }
printf '%s' "$policy" | jq -e '.enabled == true and .enforced_by_owner == true' >/dev/null || {
  echo 'Owner-enforced immutable releases are required' >&2
  exit 1
}
