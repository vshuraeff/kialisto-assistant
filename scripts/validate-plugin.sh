#!/usr/bin/env bash
set -euo pipefail

# the validator uses git clone --branch for tree urls, which cannot resolve a commit sha
source_dir="$RUNNER_TEMP/source"
mkdir "$source_dir" "$RUNNER_TEMP/validator"
git archive "$GITHUB_SHA" | tar -x -C "$source_dir"
echo "## Grafana plugin validation ([source]($GITHUB_SERVER_URL/$GITHUB_REPOSITORY/tree/$GITHUB_SHA))" >> "$GITHUB_STEP_SUMMARY"

image=grafana/plugin-validator-cli@sha256:af17afd0a443422f8f32815222b26e1c41c3b14443991ca2069739757b7f70b3 # v0.57.5
archive=("$RUNNER_TEMP"/release/*.zip)
[[ ${#archive[@]} == 1 && -s ${archive[0]} ]]
failed=0
validate() {
  local report="$RUNNER_TEMP/validator/$1.json" status=0
  printf '\n### %s\n\n' "$1" >> "$GITHUB_STEP_SUMMARY"
  shift
  docker run --rm -v "$source_dir:/source:ro" -v "${archive[0]}:/plugin.zip:ro" \
    "$image" -jsonOutput -sourceCodeUri file:///source "$@" /plugin.zip > "$report" || status=$?
  jq -c '.["plugin-validator"]' "$report" || failed=1
  jq -ers --argjson status "$status" -f scripts/validator-report.jq "$report" |
    tee -a "$GITHUB_STEP_SUMMARY" || failed=1
}

checksum=$(cat "${archive[0]}.sha1")
[[ $checksum =~ ^[0-9a-f]{40}$ ]]
validate package -config /source/.github/plugin-validator.yaml -checksum "$checksum"
# the validator stops at the first failed lookup, so check registration separately
validate organization -analyzer org
exit "$failed"
