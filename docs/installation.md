# Installation

## Select storage before the first start

Kialisto keeps data in memory by default. A plugin restart removes it.
For persistent history or multiple replicas, [configure PostgreSQL or MySQL](storage.md) before you start.
If you use 0.2.x, [back up and replace the old settings](storage.md#upgrade-from-02x) first.
Version 0.3.0 starts with an empty store.

## Releases

Download the plugin ZIP and its `.sha1` and `.sha256` checksums from
[GitHub Releases](https://github.com/vshuraeff/kialisto-assistant/releases). Verify the ZIP with
`shasum -a 256 vshuraeff-kialisto-app-X.Y.Z.zip` against the `.sha256` file, then extract it into the Grafana plugins directory.

Maintainers update `version` in `package.json` and add the release notes under `## X.Y.Z (YYYY-MM-DD)` in
`CHANGELOG.md`. After merging the pull request, tag the merge commit on `master` with
`git tag -a vX.Y.Z -m "vX.Y.Z" <merge-commit>`, then run `git push origin vX.Y.Z`.

CI runs the checks and builds the plugin on pull requests and pushes to `master`.
The release waits for the `master` push run for the exact tagged commit to succeed.
It downloads that run's `release` artifact and checks both checksums and the plugin ID and version.
Without signing, it publishes the validated ZIP unchanged. With `GRAFANA_ACCESS_POLICY_TOKEN`
configured, it signs the plugin, packages it again and validates the signed ZIP before publication.

If the artifact is missing, GitHub allows [reruns for 30 days](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)
after the original run. Within that window, rerun all jobs of the `master` CI run, then rerun Release.
If the run is no longer available for a rerun, merge a new release commit with a new version
and tag that commit after CI succeeds.

The Grafana plugin validator job downloads the built ZIP and checks the package, required links,
compatibility, signature and organization. Its summary lists each finding by analyzer, severity and title.
Warnings appear in the summary and do not block publication. Errors block publication.
Until signing is set up, the only allowed exception is `unsigned-plugin`.
The `plugin-validator` artifact contains the raw JSON reports.

## Build

Use Bun 1.4.5 or later and Go 1.27.5 or later.
Build the frontend first because the backend build reads the plugin id from `dist/plugin.json`.

```sh
bun install --frozen-lockfile
bun run build
bun run build:backend   # linux/amd64
```

`bun run typecheck`, `bun run lint`, `bun run test:ci` and `go test ./pkg/...` check the sources.
Use `bun run dev` to rebuild on changes and `bun run test` to watch tests.
`bun run test:ci` starts the slowest frontend and lab test files first. It uses eight isolated Bun workers
locally. GitHub Actions sets `KIALISTO_TEST_WORKERS=4` to match the runner's four CPUs.
After adding, moving or removing tests, run `bun run test:timings` to refresh `test/timings.json` from a full run.

Bun skips dependency install scripts and waits three days before selecting new releases.
The age limit applies when resolving updates. Frozen installs use the reviewed versions in `bun.lock`.

With Git 2.54 or newer, run `bun run hooks:install` once per clone. The pre-commit hook runs
`bun fmt --staged` on JavaScript, TypeScript, JSON, CSS and SCSS alongside existing Git hooks.
If a file is partially staged, Bun stops the commit to protect the unstaged edits.

For a local release ZIP, run `go tool mage -v` after the frontend build, then
`scripts/package-release.sh release` to create a new `release` directory with the ZIP and checksums.
Packaging requires Bash, `jq`, `zip` and `shasum`.

## Plugin id and name

For a source build, install the contents of `dist` in `<plugins directory>/vshuraeff-kialisto-app`.
For an unsigned build, add the plugin id to your Grafana configuration.

```ini
[plugins]
allow_loading_unsigned_plugins = vshuraeff-kialisto-app
```

`src/plugin.json` defines the id and display name. To override them for one build, set `PLUGIN_ID`
and `PLUGIN_NAME` before the frontend build. The backend build reads `dist/plugin.json`.
If you change the id, use it in the directory name and configuration too.
