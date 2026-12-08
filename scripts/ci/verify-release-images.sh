#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
repo="${GITHUB_REPOSITORY:?}"
sha="${RELEASE_SHA:?}"
tag="${RELEASE_TAG:?}"
dir="${1:?missing digest directory}"
mode="${2:?missing verification mode}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail 'Invalid repository'
[[ "$sha" =~ ^[0-9a-f]{40}$ && "${GITHUB_SHA:?}" = "$sha" ]] || fail 'Publisher revision differs from admitted source'
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Invalid version tag'
[[ "$mode" = staged || "$mode" = promoted ]] || fail 'Invalid verification mode'
owner="${repo%%/*}"
names=(studio inspection-worker render-worker assembly-worker media-fetch-broker)
digests=()

for name in "${names[@]}"; do
  file="$dir/release-digest-$name/digest"
  [ -f "$file" ] || fail "Missing digest for $name"
  digest="$(cat "$file")"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Invalid digest for $name"
  digests+=("$digest")
done

for i in "${!names[@]}"; do
  name="${names[$i]}"
  digest="${digests[$i]}"
  image="ghcr.io/$owner/$name"
  verification="$(gh attestation verify "oci://$image@$digest" \
    --repo "$repo" --signer-workflow "$repo/.github/workflows/release-publish.yml" \
    --signer-digest "$sha" --source-ref refs/heads/main --source-digest "$sha" --format json)" || fail "Attestation verification failed for $name"
  printf '%s' "$verification" | jq -e --arg name "$image" --arg digest "${digest#sha256:}" '
    type == "array" and any(.[];
      .verificationResult.statement.subject |
      if type == "array" then any(.[]; .name == $name and .digest.sha256 == $digest) else false end)
  ' >/dev/null || fail "Attestation subject mismatch for $name"
done

if [ "$mode" = promoted ]; then
  for i in "${!names[@]}"; do
    name="${names[$i]}"
    digest="${digests[$i]}"
    for alias in "$tag" "sha-$sha"; do
      manifest="$(docker buildx imagetools inspect --format '{{json .Manifest}}' "ghcr.io/$owner/$name:$alias")" || fail "Cannot read $name:$alias"
      actual="$(printf '%s' "$manifest" | jq -er '.digest | select(type == "string" and test("^sha256:[0-9a-f]{64}$"))')" || fail "Invalid manifest for $name:$alias"
      [ "$actual" = "$digest" ] || fail "Digest conflict for $name:$alias"
    done
  done
fi
