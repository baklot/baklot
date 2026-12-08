#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo="${GITHUB_REPOSITORY:?}"
sha="${RELEASE_SHA:?}"
tag="${RELEASE_TAG:?}"
actor="${GITHUB_ACTOR:?}"
credential="${GH_TOKEN:?}"
dir="${1:?missing digest directory}"
manifest="${2:?missing manifest path}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail 'Invalid repository'
[[ "$actor" =~ ^[A-Za-z0-9-]+$ ]] || fail 'Invalid registry actor'
[[ "${manifest##*/}" = release-manifest.json && ! -e "$manifest" ]] || fail 'Manifest path is invalid or already exists'
owner="${repo%%/*}"
names=(studio inspection-worker render-worker assembly-worker media-fetch-broker)
digests=()
tokens=()
tmp="$(mktemp -d "${RUNNER_TEMP:?}/baklot-promotion.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

bash "$script_dir/release-gate.sh" recheck
bash "$script_dir/check-release-immutability.sh"
bash "$script_dir/verify-release-images.sh" "$dir" staged

registry_token() {
  local name="$1" basic response token
  basic="$(printf '%s:%s' "$actor" "$credential" | base64 | tr -d '\n')"
  response="$(printf 'header = "Authorization: Basic %s"\n' "$basic" | curl --config - --silent --show-error --fail --max-time 30 \
    "https://ghcr.io/token?service=ghcr.io&scope=repository:$owner/$name:pull")" || fail "Registry authentication failed for $name"
  token="$(printf '%s' "$response" | jq -er '.token | select(type == "string" and test("^[A-Za-z0-9._~+/=-]+$"))')" || fail "Invalid registry token for $name"
  printf '%s\n' "$token"
}

registry_manifest() {
  local name="$1" reference="$2" token="$3" status digest resource=manifests
  status="$(printf 'header = "Authorization: Bearer %s"\n' "$token" | curl --config - --silent --show-error --max-time 30 \
    --header 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
    --dump-header "$tmp/headers" --output "$tmp/body" --write-out '%{http_code}' \
    "https://ghcr.io/v2/$owner/$name/$resource/$reference")" || fail "Registry read failed for $name:$reference"
  case "$status" in
    200)
      digest="$(awk 'tolower($1) == "docker-content-digest:" { gsub("\r", "", $2); print $2 }' "$tmp/headers")"
      [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Invalid registry digest for $name:$reference"
      printf '%s\n' "$digest" ;;
    404)
      jq -e '.errors | type == "array" and length > 0 and all(.[]; .code == "MANIFEST_UNKNOWN")' "$tmp/body" >/dev/null || fail "Untrusted registry absence for $name:$reference"
      printf 'absent\n' ;;
    *) fail "Registry returned $status for $name:$reference" ;;
  esac
}

for name in "${names[@]}"; do
  digest="$(cat "$dir/release-digest-$name/digest")"
  token="$(registry_token "$name")" || fail "Cannot authenticate $name"
  actual="$(registry_manifest "$name" "$digest" "$token")" || fail "Cannot inspect staged $name"
  [ "$actual" = "$digest" ] || fail "Staged digest mismatch for $name"
  digests+=("$digest")
  tokens+=("$token")
  for alias in "$tag" "sha-$sha"; do
    actual="$(registry_manifest "$name" "$alias" "$token")" || fail "Cannot inspect $name:$alias"
    [ "$actual" = absent ] || [ "$actual" = "$digest" ] || fail "Digest conflict for $name:$alias"
  done
done

for i in "${!names[@]}"; do
  name="${names[$i]}"
  digest="${digests[$i]}"
  token="${tokens[$i]}"
  for alias in "$tag" "sha-$sha"; do
    actual="$(registry_manifest "$name" "$alias" "$token")" || fail "Cannot inspect $name:$alias"
    if [ "$actual" = absent ]; then
      bash "$script_dir/release-gate.sh" recheck
      bash "$script_dir/check-release-immutability.sh"
      docker buildx imagetools create --prefer-index=false --tag "ghcr.io/$owner/$name:$alias" "ghcr.io/$owner/$name@$digest" || fail "Cannot create $name:$alias"
    else
      [ "$actual" = "$digest" ] || fail "Digest conflict for $name:$alias"
    fi
  done
done

for i in "${!names[@]}"; do
  name="${names[$i]}"
  digest="${digests[$i]}"
  token="${tokens[$i]}"
  for alias in "$tag" "sha-$sha"; do
    actual="$(registry_manifest "$name" "$alias" "$token")" || fail "Cannot read back $name:$alias"
    [ "$actual" = "$digest" ] || fail "Digest readback failed for $name:$alias"
  done
  jq -nc --arg name "$name" --arg image "ghcr.io/$owner/$name" --arg digest "$digest" \
    '{name:$name,image:$image,digest:$digest}' >> "$tmp/images.jsonl"
done

jq -nS --arg repo "$repo" --arg tag "$tag" --arg sha "$sha" --slurpfile images "$tmp/images.jsonl" \
  '{schema:"baklot.release-manifest.v1",repository:$repo,tag:$tag,source_sha:$sha,images:$images}' > "$tmp/release-manifest.json"
mv "$tmp/release-manifest.json" "$manifest"
