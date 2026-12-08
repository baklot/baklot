#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
api() { gh api "$@" || fail 'GitHub API read failed'; }
repo="${GITHUB_REPOSITORY:?}"

check_rules() {
  local create_id="${RELEASE_TAG_CREATION_RULESET_ID:?}" immutable_id="${RELEASE_TAG_IMMUTABLE_RULESET_ID:?}"
  # These timestamps must come from an admin readback that verified both bypass lists.
  # GitHub may omit bypass_actors for this read-only token; omission proves nothing.
  local create_updated="${RELEASE_TAG_CREATION_RULESET_UPDATED_AT:?}" immutable_updated="${RELEASE_TAG_IMMUTABLE_RULESET_UPDATED_AT:?}"
  local bypass_type="${RELEASE_TAG_CREATION_BYPASS_TYPE:?}" bypass_id="${RELEASE_TAG_CREATION_BYPASS_ID:?}"
  local create immutable
  [[ "$create_id" =~ ^[1-9][0-9]*$ && "$immutable_id" =~ ^[1-9][0-9]*$ && "$create_id" != "$immutable_id" ]] || fail 'Invalid tag ruleset configuration'
  [[ "$bypass_type" = RepositoryRole || "$bypass_type" = OrganizationAdmin ]] || fail 'Invalid creation bypass role'
  [[ "$bypass_id" = null || "$bypass_id" =~ ^[1-9][0-9]*$ ]] || fail 'Invalid creation bypass ID'
  create="$(api "repos/$repo/rulesets/$create_id")"
  immutable="$(api "repos/$repo/rulesets/$immutable_id")"
  printf '%s' "$create" | jq -e --arg repo "$repo" --arg id "$create_id" --arg updated "$create_updated" \
    --arg bypass_type "$bypass_type" --argjson bypass_id "$bypass_id" '
    (.id | tostring) == $id and .source_type == "Repository" and .source == $repo and
    .updated_at == $updated and .target == "tag" and .enforcement == "active" and
    .conditions.ref_name.include == ["refs/tags/v*.*.*"] and .conditions.ref_name.exclude == [] and
    (.rules | type == "array" and any(.[]; .type == "creation")) and
    (if has("bypass_actors") then
      (.bypass_actors | type == "array" and length == 1 and
        .[0].actor_type == $bypass_type and .[0].actor_id == $bypass_id and .[0].bypass_mode == "always")
    else true end)
  ' >/dev/null || fail 'Tag creation policy missing, changed, or unsafe'
  printf '%s' "$immutable" | jq -e --arg repo "$repo" --arg id "$immutable_id" --arg updated "$immutable_updated" '
    (.id | tostring) == $id and .source_type == "Repository" and .source == $repo and
    .updated_at == $updated and .target == "tag" and .enforcement == "active" and
    .conditions.ref_name.include == ["refs/tags/v*.*.*"] and .conditions.ref_name.exclude == [] and
    (.rules | type == "array" and any(.[]; .type == "update") and any(.[]; .type == "deletion")) and
    (if has("bypass_actors") then .bypass_actors == [] else true end)
  ' >/dev/null || fail 'Tag immutability policy missing, changed, or unsafe'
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

login="${RELEASE_AUTHORIZED_ACTOR_LOGIN:?}"
actor_id="${RELEASE_AUTHORIZED_ACTOR_ID:?}"
[[ "$login" =~ ^[A-Za-z0-9-]+$ && "$actor_id" =~ ^[1-9][0-9]*$ ]] || fail 'Invalid release actor configuration'
[ "${GITHUB_TRIGGERING_ACTOR:?}" = "$login" ] || fail 'Unauthorized publisher rerun'

if [ "${1:-}" = recheck ]; then
  [ "${GITHUB_SHA:?}" = "${RELEASE_SHA:?}" ] || fail 'Publisher revision differs from admitted source'
  check_rules
  [ "$(resolve_tag "${RELEASE_TAG:?}")" = "${RELEASE_TAG_OBJECT:?}:${RELEASE_SHA:?}" ] || fail 'Tag moved before publication'
  exit 0
fi
request="$(jq -ce '.workflow_run | select(type == "object")' "${GITHUB_EVENT_PATH:?}")" || fail 'Missing request event'
workflow="$(api "repos/$repo/actions/workflows/release-request.yml")"
workflow_id="$(printf '%s' "$workflow" | jq -er 'select(.path == ".github/workflows/release-request.yml" and .state == "active") | .id | select(type == "number" and . > 0 and floor == .)')" || fail 'Request workflow identity unavailable'
printf '%s' "$request" | jq -e --arg repo "$repo" --argjson id "$workflow_id" --arg login "$login" --arg actor_id "$actor_id" '
  .workflow_id == $id and .path == ".github/workflows/release-request.yml" and
  .event == "push" and .status == "completed" and .conclusion == "success" and
  .repository.full_name == $repo and .head_repository.full_name == $repo and
  .actor.login == $login and (.actor.id | tostring) == $actor_id and
  .triggering_actor.login == $login and (.triggering_actor.id | tostring) == $actor_id
' >/dev/null || fail 'Untrusted release request'
run_id="$(printf '%s' "$request" | jq -er '.id | select(type == "number" and . > 0 and floor == .)')" || fail 'Missing request run ID'
attempt="$(printf '%s' "$request" | jq -er '.run_attempt | select(type == "number" and . > 0 and floor == .)')" || fail 'Missing request attempt'
tag="$(printf '%s' "$request" | jq -er '.head_branch | select(type == "string")')" || fail 'Missing request ref'
request_sha="$(printf '%s' "$request" | jq -er '.head_sha | select(test("^[0-9a-f]{40}$"))')" || fail 'Missing request SHA'
run="$(api "repos/$repo/actions/runs/$run_id/attempts/$attempt")"
printf '%s' "$run" | jq -e --arg repo "$repo" --argjson id "$run_id" --argjson attempt "$attempt" \
  --argjson workflow "$workflow_id" --arg tag "$tag" --arg sha "$request_sha" --arg login "$login" --arg actor_id "$actor_id" '
  .id == $id and .run_attempt == $attempt and .workflow_id == $workflow and
  .path == ".github/workflows/release-request.yml" and .event == "push" and
  .status == "completed" and .conclusion == "success" and .head_branch == $tag and .head_sha == $sha and
  .repository.full_name == $repo and .head_repository.full_name == $repo and
  .actor.login == $login and (.actor.id | tostring) == $actor_id and
  .triggering_actor.login == $login and (.triggering_actor.id | tostring) == $actor_id
' >/dev/null || fail 'Release request attempt is untrusted'
jobs="$(api --paginate --slurp "repos/$repo/actions/runs/$run_id/attempts/$attempt/jobs?per_page=100")"
printf '%s' "$jobs" | jq -e --argjson id "$run_id" --argjson attempt "$attempt" --arg sha "$request_sha" '
  [.[].jobs[]] as $jobs |
  ($jobs | length) == 1 and
  all($jobs[]; .name == "Authorize release request" and .run_id == $id and .run_attempt == $attempt and
    .head_sha == $sha and .status == "completed" and .conclusion == "success" and
    ([.steps[] | select(.name == "Verify tag creation" and .status == "completed" and .conclusion == "success")] | length) == 1)
' >/dev/null || fail 'Release request authorization job missing or unsuccessful'
check_rules
identity="$(resolve_tag "$tag")"
raw="${identity%%:*}"
sha="${identity#*:}"
[ "$sha" = "$request_sha" ] || fail 'Tag moved since request'
[ "$sha" = "${GITHUB_SHA:?}" ] || fail 'Publisher revision differs from admitted source'
git merge-base --is-ancestor "$sha" origin/main || fail 'Tagged commit is not reachable from main'

runs="$(api --paginate --slurp "repos/$repo/actions/workflows/ci.yml/runs?head_sha=$sha&event=push&branch=main&per_page=100")"
ci_run_id="$(printf '%s' "$runs" | jq -er --arg sha "$sha" --arg repo "$repo" '
  [.[].workflow_runs[] | select(.head_sha == $sha and .event == "push" and .head_branch == "main" and .repository.full_name == $repo and .head_repository.full_name == $repo)]
  | sort_by(.created_at, .id) | last | select(.status == "completed" and .conclusion == "success") | .id | select(type == "number")
')" || fail 'Latest exact-SHA main push CI is missing or unsuccessful'
jobs="$(api --paginate --slurp "repos/$repo/actions/runs/$ci_run_id/jobs?filter=latest&per_page=100")"
printf '%s' "$jobs" | jq -e '
  [.[].jobs[]] as $jobs |
  ["boundary", "workflow-lint", "typecheck", "test (ubuntu-latest, 1)", "test (ubuntu-latest, 2)", "test (ubuntu-latest, 3)", "test (ubuntu-latest, 4)", "test (macos-latest, mac)", "pack-verify", "path", "images", "verify"] as $expected |
  ($jobs | length) == ($expected | length) and
  all($expected[]; . as $name | [$jobs[] | select(.name == $name and .status == "completed" and .conclusion == "success")] | length == 1)
' >/dev/null || fail 'CI jobs are missing or unsuccessful'
[ "$(resolve_tag "$tag")" = "$raw:$sha" ] || fail 'Tag moved during admission'
printf 'sha=%s\ntag=%s\ntag_object=%s\n' "$sha" "$tag" "$raw" >> "${GITHUB_OUTPUT:?}"
