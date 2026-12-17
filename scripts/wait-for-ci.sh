#!/usr/bin/env bash
set -euo pipefail

# a tag can arrive before the push workflow appears in the api
runs="repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?event=push&branch=master&head_sha=$GITHUB_SHA&per_page=1"
for attempt in {1..120}; do
  if ! response=$(gh api "$runs"); then
    sleep 15
    response=$(gh api "$runs")
  fi
  run=$(jq -cer --arg sha "$GITHUB_SHA" '
    .workflow_runs[0] |
    if . == null then "missing"
    elif .head_sha == $sha and .head_branch == "master" and .event == "push" then .
    else error("Unexpected CI run") end' <<< "$response")
  if [[ $run == missing ]]; then
    if (( attempt >= 8 )); then
      echo "No master push CI found for $GITHUB_SHA" >&2
      exit 1
    fi
  elif [[ $(jq -r .status <<< "$run") == completed ]]; then
    id=$(jq -er '.id | numbers' <<< "$run")
    conclusion=$(jq -r .conclusion <<< "$run")
    if [[ $conclusion != success ]]; then
      echo "CI run $id for $GITHUB_SHA ended with $conclusion" >&2
      exit 1
    fi
    echo "run_id=$id" >> "$GITHUB_OUTPUT"
    exit 0
  fi
  sleep 15
done
echo "Timed out waiting for master CI for $GITHUB_SHA" >&2
exit 1
