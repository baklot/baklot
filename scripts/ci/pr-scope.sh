#!/usr/bin/env bash
set -euo pipefail
: "${GITHUB_OUTPUT:?missing step output file}"

full() {
  echo "CI scope: full ($1)"
  echo 'scope=full' >> "$GITHUB_OUTPUT"
  exit 0
}

# Only this workflow's own test merge can reuse its first parent's proof.
repo=${GITHUB_REPOSITORY:-}
ref=${GITHUB_REF:-}
[[ ${GITHUB_EVENT_NAME:-} == pull_request && $ref =~ ^refs/pull/[0-9]+/merge$ && -n $repo &&
   ${GITHUB_WORKFLOW_REF:-} == "$repo/.github/workflows/ci.yml@$ref" ]] || full 'not a direct PR merge'
parents=$(jq -er --arg repo "$repo" '
  .pull_request | select(.base.ref == "main" and .base.repo.full_name == $repo)
  | [.base.sha, .head.sha] | select(all(.[]; test("^[0-9a-f]{40}$"))) | join(" ")
' "${GITHUB_EVENT_PATH:-}") || full 'unknown PR parents'
actual=$(git rev-list --parents -1 HEAD) || full 'merge history unavailable'
[[ $actual == "${GITHUB_SHA:-} $parents" ]] || full 'merge parents changed'
base=${parents%% *}

# Read raw NUL-delimited records, not a paginated file list. Adds, deletions,
# renames, mode changes and nested names all need the full suite.
if ! git diff-tree -r --raw -z --no-abbrev --no-renames --ignore-submodules=none "$base" HEAD -- |
  jq -Rse '
    select(endswith("\u0000")) | split("\u0000")[:-1] |
    (length == 2 or length == 4) and
    all(range(0; length; 2) as $i | [ .[$i], .[$i + 1] ];
      (.[0] | test("^:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M$")) and
      (.[1] == "LICENSE" or .[1] == "NOTICE"))
  ' >/dev/null; then
  full 'not solely root license edits'
fi

# A green workflow alone is insufficient. Require the latest push and every
# job of the same attempt, including the platform matrix used for releases.
run=$(gh api "repos/$repo/actions/workflows/ci.yml/runs?head_sha=$base&event=push&branch=main&per_page=100" |
  jq -ce --arg sha "$base" --arg repo "$repo" '
    select(.total_count == (.workflow_runs | length) and .total_count > 0)
    | .workflow_runs | select(all(.[]; .head_sha == $sha and .event == "push" and .head_branch == "main"
      and .repository.full_name == $repo and .head_repository.full_name == $repo
      and .path == ".github/workflows/ci.yml" and (.created_at | type == "string") and (.id | type == "number")))
    | max_by(.created_at, .id) | select(.status == "completed" and .conclusion == "success" and (.run_attempt | type == "number"))
    | {id, run_attempt}
  ') || full 'no verified main push for the base'
id=$(jq -er '.id | select(. > 0 and . == floor)' <<< "$run") || full 'unusable run ID'
if ! gh api "repos/$repo/actions/runs/$id/jobs?filter=latest&per_page=100" |
  jq -e --argjson run "$run" --arg sha "$base" '
    ["boundary", "workflow-lint", "typecheck", "test (ubuntu-latest, 1)", "test (ubuntu-latest, 2)", "test (ubuntu-latest, 3)", "test (ubuntu-latest, 4)", "test (macos-latest, mac)", "pack-verify", "path", "images", "verify"] as $expected |
    .total_count == ($expected | length) and (.jobs | map(.name) | sort) == ($expected | sort) and
    all(.jobs[]; .run_id == $run.id and .run_attempt == $run.run_attempt and .head_sha == $sha and .status == "completed" and .conclusion == "success")
  ' >/dev/null; then
  full 'base jobs incomplete or unsuccessful'
fi

echo "CI scope: license-only (base $base, run $id); skipping typecheck, test, pack-verify, path and images"
echo 'scope=license-only' >> "$GITHUB_OUTPUT"
