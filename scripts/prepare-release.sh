#!/usr/bin/env bash
set -euo pipefail

id=$(jq -er '.id' src/plugin.json)
version=${GITHUB_REF_NAME#v}
archive="$RUNNER_TEMP/unsigned/$id-$version.zip"
release="$RUNNER_TEMP/release"
for algorithm in 1 256; do
  sum=$(shasum -a "$algorithm" "$archive")
  if [[ ${sum%% *} != "$(<"$archive.sha$algorithm")" ]]; then
    echo "SHA-$algorithm mismatch for $archive" >&2
    exit 1
  fi
done
unzip -p "$archive" "$id/plugin.json" |
  jq -e --arg id "$id" --arg version "$version" '.id == $id and .info.version == $version' >/dev/null

if [[ -n ${GRAFANA_ACCESS_POLICY_TOKEN:-} ]]; then
  unzip -q "$archive" -d "$RUNNER_TEMP/unpacked"
  mv "$RUNNER_TEMP/unpacked/$id" dist
  bunx --package @grafana/sign-plugin@4.0.0 sign-plugin
  test -s dist/MANIFEST.txt
  scripts/package-release.sh "$release"
else
  mkdir "$release"
  mv "$archive" "$archive.sha1" "$archive.sha256" "$release/"
  printf '\nThis plugin is unsigned.\n' >> "$RUNNER_TEMP/notes.md"
fi
mv "$RUNNER_TEMP/notes.md" "$release/"
