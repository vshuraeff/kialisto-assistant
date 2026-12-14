#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "$1" >&2
  exit 1
}

output=${1:?usage: scripts/package-release.sh NEW_OUTPUT_DIRECTORY}
id=$(jq -er '.id | select(test("^[a-z0-9]+(-[a-z0-9]+)+$"))' src/plugin.json) ||
  fail "Invalid id in src/plugin.json. Use lowercase letters and digits in hyphen-separated parts."
version=$(jq -er '.version | select(test("^[0-9]+[.][0-9]+[.][0-9]+$"))' package.json) ||
  fail "Invalid version in package.json. Expected X.Y.Z."
if ! jq -e --arg id "$id" --arg version "$version" \
    '.id == $id and .info.version == $version' dist/plugin.json >/dev/null || [[ ! -s dist/module.js ]]; then
  fail "Rebuild dist with bun run build before packaging."
fi

executable=$(jq -er '.executable | select(test("^[a-zA-Z0-9_-]+$"))' dist/plugin.json) ||
  fail "Invalid executable in dist/plugin.json. Use letters, digits, underscores or hyphens."
for platform in linux_amd64 linux_arm linux_arm64 darwin_amd64 darwin_arm64 windows_amd64.exe; do
  binary="dist/${executable}_$platform"
  if [[ ! -s "$binary" ]]; then
    fail "Missing $binary. Run go tool mage -v before packaging."
  fi
done

# a new directory prevents zip from retaining files from an earlier build
mkdir "$output"
cp -R dist "$output/$id"
cd "$output"
chmod 755 "$id/${executable}_"*
archive="$id-$version.zip"
zip -qr "$archive" "$id"
rm -r "$id"
for algorithm in 1 256; do
  sum=$(shasum -a "$algorithm" "$archive")
  printf '%s\n' "${sum%% *}" > "$archive.sha$algorithm"
done
