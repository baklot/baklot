#!/usr/bin/env bash
set -euo pipefail

sha="$(git rev-parse HEAD)"
git merge-base --is-ancestor "$sha" origin/main || { echo 'Tagged commit is not reachable from main' >&2; exit 1; }

runs="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$sha&per_page=100")" || { echo 'Could not fetch CI runs' >&2; exit 1; }
suite="$(printf '%s' "$runs" | jq -er --arg sha "$sha" '[.workflow_runs[] | select(.head_sha == $sha)] | sort_by(.created_at, .id) | last | select(.status == "completed" and .conclusion == "success") | .check_suite_id | select(type == "number")')" || { echo 'Latest CI run is missing or unsuccessful' >&2; exit 1; }
checks="$(gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/commits/$sha/check-runs?per_page=100")" || { echo 'Could not fetch check runs' >&2; exit 1; }
printf '%s' "$checks" | jq -e --argjson suite "$suite" '
  [.[].check_runs[] | select(.check_suite.id == $suite)] |
  length > 0 and any(.[]; .name == "verify" and .status == "completed" and .conclusion == "success") and
  all(.[]; .status == "completed" and .conclusion == "success")
' >/dev/null || { echo 'CI checks are missing or unsuccessful' >&2; exit 1; }
echo 'CI gate passed'
