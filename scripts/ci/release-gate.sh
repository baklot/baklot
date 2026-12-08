#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
api() { gh api "$@" || fail 'GitHub API read failed'; }
repo="${GITHUB_REPOSITORY:?}"

check_rules() {
  local create_id="${RELEASE_TAG_CREATION_RULESET_ID:?}" immutable_id="${RELEASE_TAG_IMMUTABLE_RULESET_ID:?}"
  local role_id="${RELEASE_TAG_CREATOR_ROLE_ID:?}" create immutable
  [[ "$create_id" =~ ^[0-9]+$ && "$immutable_id" =~ ^[0-9]+$ && "$role_id" =~ ^[0-9]+$ && "$create_id" != "$immutable_id" ]] || fail 'Invalid tag ruleset configuration'
  create="$(api "repos/$repo/rulesets/$create_id")"
  immutable="$(api "repos/$repo/rulesets/$immutable_id")"
  printf '%s' "$create" | jq -e --argjson role "$role_id" '
    .target == "tag" and .enforcement == "active" and
    .conditions.ref_name.include == ["refs/tags/v*.*.*"] and .conditions.ref_name.exclude == [] and
    any(.rules[]; .type == "creation") and
    .bypass_actors == [{"actor_id": $role, "actor_type": "RepositoryRole", "bypass_mode": "always"}]
  ' >/dev/null || fail 'Tag creation policy missing or unsafe'
  printf '%s' "$immutable" | jq -e '
    .target == "tag" and .enforcement == "active" and
    .conditions.ref_name.include == ["refs/tags/v*.*.*"] and .conditions.ref_name.exclude == [] and
    any(.rules[]; .type == "update") and any(.rules[]; .type == "deletion") and
    .bypass_actors == []
  ' >/dev/null || fail 'Tag immutability policy missing or unsafe'
}

resolve_tag() {
  local tag="$1" ref obj type sha raw n
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Invalid version tag'
  # workflow_run exposes head_branch without a ref type. A same-named branch
  # makes the original push ambiguous, even if a matching tag also exists.
  ref="$(api "repos/$repo/git/matching-refs/heads/$tag")"
  printf '%s' "$ref" | jq -e --arg name "refs/heads/$tag" 'type == "array" and all(.[]; .ref != $name)' >/dev/null || fail 'Ambiguous branch and tag'
  ref="$(api "repos/$repo/git/ref/tags/$tag")"
  printf '%s' "$ref" | jq -e --arg name "refs/tags/$tag" '.ref == $name' >/dev/null || fail 'Tag ref missing or ambiguous'
  obj="$(printf '%s' "$ref" | jq -ce '.object | select(type == "object")')" || fail 'Invalid tag object'
  raw="$(printf '%s' "$obj" | jq -er '.sha | select(test("^[0-9a-f]{40}$"))')" || fail 'Invalid raw tag object'
  for n in 1 2 3 4 5; do
    type="$(printf '%s' "$obj" | jq -er '.type')" || fail 'Invalid object type'
    sha="$(printf '%s' "$obj" | jq -er '.sha | select(test("^[0-9a-f]{40}$"))')" || fail 'Invalid object SHA'
    if [ "$type" = commit ]; then printf '%s:%s\n' "$raw" "$sha"; return; fi
    [ "$type" = tag ] || fail 'Tag does not resolve to a commit'
    obj="$(api "repos/$repo/git/tags/$sha" | jq -ce '.object | select(type == "object")')" || fail 'Invalid annotated tag'
  done
  fail 'Tag nesting exceeds limit'
}

if [ "${1:-}" = recheck ]; then
  check_rules
  [ "$(resolve_tag "${RELEASE_TAG:?}")" = "${RELEASE_TAG_OBJECT:?}:${RELEASE_SHA:?}" ] || fail 'Tag moved before publication'
  echo 'Tag still points to admitted commit'
  exit 0
fi

request="$(jq -ce '.workflow_run' "${GITHUB_EVENT_PATH:?}")" || fail 'Missing request event'
workflow="$(api "repos/$repo/actions/workflows/release-request.yml")"
workflow_id="$(printf '%s' "$workflow" | jq -er 'select(.path == ".github/workflows/release-request.yml" and .state == "active") | .id | select(type == "number")')" || fail 'Request workflow identity unavailable'
printf '%s' "$request" | jq -e --arg repo "$repo" --argjson id "$workflow_id" '
  .workflow_id == $id and .path == ".github/workflows/release-request.yml" and
  .event == "push" and .status == "completed" and .conclusion == "success" and
  .repository.full_name == $repo and .head_repository.full_name == $repo
' >/dev/null || fail 'Untrusted release request'
tag="$(printf '%s' "$request" | jq -er '.head_branch | select(type == "string")')" || fail 'Missing request ref'
request_sha="$(printf '%s' "$request" | jq -er '.head_sha | select(test("^[0-9a-f]{40}$"))')" || fail 'Missing request SHA'
check_rules
identity="$(resolve_tag "$tag")"
raw="${identity%%:*}"
sha="${identity#*:}"
[ "$sha" = "$request_sha" ] || fail 'Tag moved since request'
[ "$sha" = "${GITHUB_SHA:?}" ] || fail 'Publisher revision differs from admitted source'
git merge-base --is-ancestor "$sha" origin/main || fail 'Tagged commit is not reachable from main'

runs="$(api --paginate --slurp "repos/$repo/actions/workflows/ci.yml/runs?head_sha=$sha&event=push&branch=main&per_page=100")"
run_id="$(printf '%s' "$runs" | jq -er --arg sha "$sha" --arg repo "$repo" '
  [.[].workflow_runs[] | select(.head_sha == $sha and .event == "push" and .head_branch == "main" and .repository.full_name == $repo and .head_repository.full_name == $repo)]
  | sort_by(.created_at, .id) | last | select(.status == "completed" and .conclusion == "success") | .id | select(type == "number")
')" || fail 'Latest exact-SHA main push CI is missing or unsuccessful'
jobs="$(api --paginate --slurp "repos/$repo/actions/runs/$run_id/jobs?filter=latest&per_page=100")"
printf '%s' "$jobs" | jq -e '
  [.[].jobs[]] as $jobs |
  ["boundary", "workflow-lint", "typecheck", "test (ubuntu-latest, 1)", "test (ubuntu-latest, 2)", "test (ubuntu-latest, 3)", "test (ubuntu-latest, 4)", "test (macos-latest, mac)", "pack-verify", "path", "images", "verify"] as $expected |
  ($jobs | length) == ($expected | length) and
  all($expected[]; . as $name | [$jobs[] | select(.name == $name and .status == "completed" and .conclusion == "success")] | length == 1)
' >/dev/null || fail 'CI jobs are missing or unsuccessful'
[ "$(resolve_tag "$tag")" = "$raw:$sha" ] || fail 'Tag moved during admission'
printf 'sha=%s\ntag=%s\ntag_object=%s\n' "$sha" "$tag" "$raw" >> "${GITHUB_OUTPUT:?}"
echo 'CI gate passed'
