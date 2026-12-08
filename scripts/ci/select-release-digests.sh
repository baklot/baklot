#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
repo="${GITHUB_REPOSITORY:?}"
repo_id="${GITHUB_REPOSITORY_ID:?}"
run_id="${GITHUB_RUN_ID:?}"
sha="${RELEASE_SHA:?}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail 'Invalid repository'
[[ "$repo_id" =~ ^[1-9][0-9]*$ && "$run_id" =~ ^[1-9][0-9]*$ ]] || fail 'Invalid workflow identity'
[[ "$sha" =~ ^[0-9a-f]{40}$ && "${GITHUB_SHA:?}" = "$sha" ]] || fail 'Publisher revision differs from admitted source'
pages="$(gh api --paginate --slurp "repos/$repo/actions/runs/$run_id/artifacts?per_page=100")" || fail 'Cannot list staged artifacts'
artifacts="$(printf '%s' "$pages" | jq -ec --argjson run "$run_id" --argjson repo "$repo_id" --arg sha "$sha" '
  if type != "array" or length == 0 or any(.[]; (.artifacts | type) != "array" or (.total_count | type) != "number") then
    error("invalid artifact pages")
  else
    [.[].artifacts[]] as $artifacts |
    if any(.[]; .total_count != ($artifacts | length)) then error("incomplete artifact list") else
      ["studio", "inspection-worker", "render-worker", "assembly-worker", "media-fetch-broker"] |
      map(. as $name | [$artifacts[] | select(.name == "release-digest-" + $name)] |
        if length != 1 then error("missing or duplicate staged digest") else .[0] end |
        select(.expired == false and .workflow_run.id == $run and .workflow_run.repository_id == $repo and
          .workflow_run.head_repository_id == $repo and .workflow_run.head_sha == $sha and
          (.digest | type == "string" and test("^sha256:[0-9a-f]{64}$"))) |
        select(.id | type == "number" and . > 0 and floor == .) |
        {id, name, digest}) |
      if length == 5 and ([.[].id] | unique | length) == 5 then . else error("untrusted staged artifact") end
    end
  end
')" || fail 'Staged digests are missing, duplicated, or untrusted'
printf 'artifacts=%s\n' "$artifacts" >> "${GITHUB_OUTPUT:?}"
