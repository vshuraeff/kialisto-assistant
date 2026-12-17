#!/usr/bin/env bash
set -euo pipefail

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export GITHUB_REPOSITORY=example/plugin GITHUB_SHA=abc GITHUB_OUTPUT="$tmp/output"
export RUNNER_TEMP="$tmp" GITHUB_REF_NAME=v1.2.3
unset GRAFANA_ACCESS_POLICY_TOKEN

# serve successive api responses without network access or real delays
gh() {
  [[ $1 == api && $2 == 'repos/example/plugin/actions/workflows/ci.yml/runs?event=push&branch=master&head_sha=abc&per_page=1' ]] || return 1
  local response
  read -r response < "$RUNNER_TEMP/runs"
  [[ $response != unavailable ]] || return 1
  echo "$response"
}
sleep() {
  [[ -s "$RUNNER_TEMP/runs" ]] || return 1
  tail -n +2 "$RUNNER_TEMP/runs" > "$RUNNER_TEMP/next"
  mv "$RUNNER_TEMP/next" "$RUNNER_TEMP/runs"
}
export -f gh sleep
success='{"workflow_runs":[{"event":"push","head_branch":"master","head_sha":"abc","id":17,"status":"completed","conclusion":"success"}]}'
printf '%s\n' '{"workflow_runs":[]}' "${success/completed/in_progress}" unavailable "$success" > "$tmp/runs"
bash scripts/wait-for-ci.sh
[[ $(<"$GITHUB_OUTPUT") == run_id=17 && $(<"$tmp/runs") == "$success" ]]

for run in "${success/push/pull_request}" "${success/master/other}" "${success/abc/def}" \
           "${success/success/failure}" "${success/success/cancelled}"; do
  printf '%s\n' "$run" > "$tmp/runs"
  if bash scripts/wait-for-ci.sh 2>/dev/null; then
    echo "Accepted an invalid CI run: $run" >&2
    exit 1
  fi
done

# exercise the same packaging script as ci in an isolated workspace
cp -R scripts "$tmp/"
cd "$tmp"
mkdir src dist
printf '{"id":"example-app"}\n' > src/plugin.json
printf '{"version":"1.2.3"}\n' > package.json
printf '{"id":"example-app","info":{"version":"1.2.3"},"executable":"demo"}\n' > dist/plugin.json
for file in module.js demo_{linux_amd64,linux_arm,linux_arm64,darwin_amd64,darwin_arm64,windows_amd64.exe}; do
  echo fixture > "dist/$file"
done
scripts/package-release.sh unsigned
mv dist original
archive=example-app-1.2.3.zip
cp "unsigned/$archive" original.zip
printf 'changed' >> "unsigned/$archive"
if bash scripts/prepare-release.sh 2>/dev/null; then
  echo 'Accepted a modified archive' >&2
  exit 1
fi
cp original.zip "unsigned/$archive"
echo notes > notes.md
bash scripts/prepare-release.sh
cmp original.zip "release/$archive"
grep -q 'This plugin is unsigned' release/notes.md

bunx() {
  [[ $3 == sign-plugin ]] || return 1
  echo fixture > dist/MANIFEST.txt
}
export -f bunx
mv release/*zip* unsigned/
mv release previous
echo notes > notes.md
GRAFANA_ACCESS_POLICY_TOKEN=fixture bash scripts/prepare-release.sh
[[ $(unzip -p "release/$archive" example-app/MANIFEST.txt) == fixture ]]
[[ $(<release/notes.md) == notes ]]
sum=$(shasum -a 256 "release/$archive")
[[ ${sum%% *} == "$(<"release/$archive.sha256")" ]]
