#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
artifacts="${STAGED_ARTIFACTS:?}"
destination="${1:?missing artifact destination}"
names=(studio inspection-worker render-worker assembly-worker media-fetch-broker)
printf '%s' "$artifacts" | jq -e '
  type == "array" and length == 5 and
  ([.[].id] | unique | length) == 5 and
  all(.[]; (.id | type == "number" and . > 0 and floor == .) and
    (.digest | type == "string" and test("^sha256:[0-9a-f]{64}$"))) and
  ([.[].name] | sort) == (["release-digest-studio", "release-digest-inspection-worker", "release-digest-render-worker", "release-digest-assembly-worker", "release-digest-media-fetch-broker"] | sort)
' >/dev/null || fail 'Invalid staged artifact selection'
for name in "${names[@]}"; do
  entry="$(printf '%s' "$artifacts" | jq -ce --arg name "release-digest-$name" '.[] | select(.name == $name)')" || fail "Missing artifact for $name"
  id="$(printf '%s' "$entry" | jq -er '.id | tostring')"
  digest="$(printf '%s' "$entry" | jq -er '.digest')"
  bash "$script_dir/download-release-artifact.sh" "$id" "$digest" "$destination/release-digest-$name"
done
