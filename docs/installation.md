# Installation

## Build

Bun 1.4.5 or newer and Go are required. The backend build reads the plugin id from `dist/plugin.json`, so the frontend
goes first.

```sh
bun install --frozen-lockfile
bun run build
bun run build:backend   # linux/amd64
```

`bun run typecheck`, `bun run lint`, `bun run test:ci` and `go test ./pkg/...` check the sources.
Use `bun run dev` to rebuild on changes and `bun run test` to watch tests.
`bun run test:ci` runs the frontend and lab tests in eight isolated Bun workers, starting the slowest files first.
After adding, moving or removing tests, run `bun run test:timings` to refresh `test/timings.json` from a full run.

Bun skips dependency install scripts and waits three days before selecting new releases.
The age limit applies when resolving updates. Frozen installs use the reviewed versions in `bun.lock`.

With Git 2.54 or newer, run `bun run hooks:install` once per clone. The pre-commit hook runs
`bun fmt --staged` on JavaScript, TypeScript, JSON, CSS and SCSS alongside existing Git hooks.
If a file is partially staged, Bun stops the commit to protect the unstaged edits.

## Plugin id and name

Install the contents of `dist` in `<plugins directory>/vshuraeff-kialisto-app`. Kialisto is unsigned.
To load it, add its id to your Grafana configuration.

```ini
[plugins]
allow_loading_unsigned_plugins = vshuraeff-kialisto-app
```

`src/plugin.json` defines the id and display name. To override them for one build, set `PLUGIN_ID`
and `PLUGIN_NAME` before the frontend build. The backend build reads `dist/plugin.json`.
If you change the id, use it in the directory name and configuration too.

## Upgrading from the prototype

The plugin id changed from `selfhosted-assistant-app` to `vshuraeff-kialisto-app`.
The default database path changed from `/var/lib/grafana/selfhosted-assistant/records.db`
to `/var/lib/grafana/kialisto/records.db`. Settings, `[plugin.<id>]` sections in `grafana.ini`,
saved model choices and records do not migrate automatically.
