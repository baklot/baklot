#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo="${GITHUB_REPOSITORY:?}"
sha="${RELEASE_SHA:?}"
tag="${RELEASE_TAG:?}"
dir="${1:?missing digest directory}"
manifest="${2:?missing manifest path}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail 'Invalid repository'
[[ "$sha" =~ ^[0-9a-f]{40}$ && "${GITHUB_SHA:?}" = "$sha" ]] || fail 'Publisher revision differs from admitted source'
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Invalid version tag'
[[ "${manifest##*/}" = release-manifest.json && -f "$manifest" ]] || fail 'Missing release manifest'
owner="${repo%%/*}"
names=(studio inspection-worker render-worker assembly-worker media-fetch-broker)

jq -e --arg repo "$repo" --arg tag "$tag" --arg sha "$sha" '
  .schema == "baklot.release-manifest.v1" and .repository == $repo and .tag == $tag and .source_sha == $sha and
  (.images | type == "array" and length == 5)
' "$manifest" >/dev/null || fail 'Invalid release manifest'
for name in "${names[@]}"; do
  digest="$(cat "$dir/release-digest-$name/digest")" || fail "Missing digest for $name"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Invalid digest for $name"
  jq -e --arg name "$name" --arg image "ghcr.io/$owner/$name" --arg digest "$digest" '
    [.images[] | select(.name == $name and .image == $image and .digest == $digest)] | length == 1
  ' "$manifest" >/dev/null || fail "Manifest digest mismatch for $name"
done

gh attestation verify "$manifest" --repo "$repo" --signer-workflow "$repo/.github/workflows/release-publish.yml" \
  --signer-digest "$sha" --source-ref refs/heads/main --source-digest "$sha" || fail 'Manifest attestation verification failed'
manifest_hash="$(shasum -a 256 "$manifest" | awk '{print $1}')"
[[ "$manifest_hash" =~ ^[0-9a-f]{64}$ ]] || fail 'Invalid manifest hash'
asset_digest="sha256:$manifest_hash"

check_write() {
  bash "$script_dir/release-gate.sh" recheck
  bash "$script_dir/check-release-immutability.sh"
}
find_release() {
  local pages
  pages="$(gh api --paginate --slurp "repos/$repo/releases?per_page=100")" || fail 'Cannot list releases'
  printf '%s' "$pages" | jq -ce --arg tag "$tag" '
    if type != "array" or any(.[]; type != "array") then error("invalid release list") else
      [ .[][] | select(.tag_name == $tag) ] |
      if length == 0 then {} elif length == 1 then .[0] else error("duplicate releases") end
    end
  ' || fail 'Cannot identify release'
}
find_asset() {
  local id="$1" pages
  pages="$(gh api --paginate --slurp "repos/$repo/releases/$id/assets?per_page=100")" || fail 'Cannot list release assets'
  printf '%s' "$pages" | jq -er --arg digest "$asset_digest" '
    if type != "array" or any(.[]; type != "array") then error("invalid asset list") else
      [ .[][] ] |
      if length == 0 then "absent"
      elif length == 1 and .[0].name == "release-manifest.json" and .[0].state == "starter" and .[0].size == 0 and (.[0] | has("digest")) and .[0].digest == null and (.[0].id | type == "number" and . > 0 and floor == .) then "incomplete:" + (.[0].id | tostring)
      elif length == 1 and .[0].name == "release-manifest.json" and .[0].state == "uploaded" and .[0].digest == $digest then "matching"
      else error("conflicting release asset") end
    end
  ' || fail 'Release asset is missing, conflicting, or unreadable'
}

check_write
release="$(find_release)" || fail 'Cannot inspect release'
if [ "$release" = '{}' ]; then
  check_write
  gh release create "$tag" --repo "$repo" --draft --verify-tag --latest=false --title "$tag" --notes 'Verified image digests are in release-manifest.json.' || fail 'Cannot create release draft'
  release="$(find_release)" || fail 'Cannot read release draft'
fi
id="$(printf '%s' "$release" | jq -er --arg tag "$tag" '. | select(.tag_name == $tag) | .id | select(type == "number" and . > 0 and floor == .)')" || fail 'Invalid release identity'
draft="$(printf '%s' "$release" | jq -er '.draft | select(type == "boolean") | tostring')" || fail 'Missing release state'
if [ "$draft" = false ]; then
  printf '%s' "$release" | jq -e '.immutable == true' >/dev/null || fail 'Existing release is not immutable'
  [ "$(find_asset "$id")" = matching ] || fail 'Published release has no matching manifest'
  gh release verify-asset "$tag" "$manifest" --repo "$repo" || fail 'Native release asset verification failed'
  exit 0
fi

asset="$(find_asset "$id")" || fail 'Cannot inspect release asset'
case "$asset" in
  incomplete:*) fail "Empty starter asset ${asset#incomplete:} remains in draft release $id; inspect and remove it only after confirming no upload is active" ;;
esac
if [ "$asset" = absent ]; then
  check_write
  uploaded="$(gh api --method POST -H 'Content-Type: application/octet-stream' --input "$manifest" \
    "https://uploads.github.com/repos/$repo/releases/$id/assets?name=release-manifest.json")" || fail 'Cannot upload release manifest'
  printf '%s' "$uploaded" | jq -e --arg digest "$asset_digest" '
    .name == "release-manifest.json" and .state == "uploaded" and .digest == $digest
  ' >/dev/null || fail 'Uploaded manifest does not match'
fi
[ "$(find_asset "$id")" = matching ] || fail 'Release manifest readback failed'
check_write
gh api --method PATCH "repos/$repo/releases/$id" -F draft=false -f make_latest=false >/dev/null || fail 'Cannot publish release'
release="$(gh api "repos/$repo/releases/$id")" || fail 'Cannot read published release'
printf '%s' "$release" | jq -e --arg tag "$tag" '.tag_name == $tag and .draft == false and .immutable == true' >/dev/null || fail 'Published release is not immutable'
[ "$(find_asset "$id")" = matching ] || fail 'Published manifest readback failed'
gh release verify-asset "$tag" "$manifest" --repo "$repo" || fail 'Native release asset verification failed'
