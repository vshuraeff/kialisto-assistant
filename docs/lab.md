# Lab

A Grafana 13.4.0 with the built plugin, reachable only from this machine:

```sh
bun run lab up -d --wait   # http://127.0.0.1:13310, admin / admin
bun run lab down
```

Named volumes keep Grafana settings, encrypted API keys, dashboards and the data stack across restarts
and `down`. The default In-memory store loses conversations when the plugin stops.
Use a [storage lab](#check-shared-storage-in-the-lab) to test persistence.
The startup script skips plugin provisioning when it finds the local Grafana database.
The MySQL lab uses a separate database service, so Grafana can reapply provisioned settings on restart.

The lab serves a [snapshot of the plugin](../lab/README.md#plugin-snapshots). Rebuilding `dist/` leaves the running lab unchanged. To load a new build, run `bun run lab up -d --wait --force-recreate --no-deps grafana` with the same lab variables, then reload the page. A restart keeps the previous build.

The wrapper rejects `down -v`. Only use `bun run lab reset` on an explicit request to erase the lab. It removes the containers and volumes for the selected project and enabled services. Use the same lab variables as for startup, including `LAB_DATA=1` to include the data stack.

| Variable                   | Default                  | Meaning                                     |
| -------------------------- | ------------------------ | ------------------------------------------- |
| `LAB_PORT`                 | `13310`                  | Port on 127.0.0.1                           |
| `LAB_PROJECT`              | `shassist-lab`           | Compose project name                        |
| `GRAFANA_VERSION`          | `13.4.0`                 | Tag of the `grafana/grafana` image          |
| `LAB_MUTATION_API_PLUGINS` | the built plugin ID      | IDs that may use the dashboard mutation API |
| `LAB_DATA`                 | unset                    | `1` adds the data stack described below     |
| `LAB_MODEL`                | none                     | Model for the chat, see below               |
| `LAB_ONLINE`               | unset                    | `1` lets Grafana reach the hosted providers |
| `LAB_MCP`                  | unset                    | `1` adds the MCP server described below     |

## Data stack

`LAB_DATA=1` adds a second compose file with Prometheus, Loki, Tempo and PostgreSQL, filled with small synthetic data. Use the variable for `down` too:

```sh
LAB_DATA=1 bun run lab up -d --wait   # ready after about a minute
LAB_DATA=1 bun run lab down
```

- Only Grafana publishes a port. PostgreSQL, Prometheus, Loki and Tempo each use a named volume. Prometheus and Tempo retain 35 days of history.
- Data sources, by uid: `lab-prometheus`, `lab-loki`, `lab-tempo`, `lab-postgres-reader` (read only) and `lab-postgres-writer`, next to `lab-testdata`. Their definitions are in `lab/data/datasources/`.
  The plugin settings of the lab mark `lab-postgres-reader` as read-only, so SQL on it runs without an approval card. SQL on `lab-postgres-writer` always asks.
- The database `lab` trusts the compose network, so the roles `lab_reader` and `lab_writer` have no passwords. Its tables are in `lab/data/postgres/`.
  `lab_reader` can only read the lab tables. It cannot call the large object functions, `pg_notify`, `set_config` or `pg_sleep`. It can still use the SQL commands `NOTIFY` and `SET`, including turning off its read-only default.
- On each data stack startup, `refresh-orders` sets the times of sample orders 1 through 2000 to the last 24 hours. It restores missing sample rows and keeps other fields of existing rows. To refresh a running lab without removing the volume, run `LAB_DATA=1 bun run lab run --rm refresh-orders` with the same project settings.
- The seed service pushes about 300 log lines and 20 traces when the lab starts. The traces are minutes old at most, and the logs span the last hour, so a lab that has run longer than that shows less.

If startup reports that `seed` exited with code 22, run `LAB_DATA=1 bun run lab logs seed loki` with the same project settings. If Loki reports disk throttling, check free space inside the container VM. After you free space, repeat the startup command. You do not need to reset the volumes.

## With a model

The lab can use a model server on this machine that listens on port 11434 and has an OpenAI-compatible
`/v1`, such as Ollama. Name one of its models:

```sh
export LAB_MODEL=your-model:tag
bun run lab up -d --wait
bun run lab down        # with the same LAB_MODEL, or the two services below stay
```

This adds two small nginx services. On a fresh database it sets Ollama (local) at the relay as the default provider with that
model in the plugin settings.
Some servers answer a model that their list does not contain, and the plugin offers only listed models. So the relay answers
`/v1/models` itself with `LAB_MODEL` as the only model and does not ask the server. Only the lab does this.
`model-relay` passes every request under `/v1/` to port 11434 of this machine and answers 404 to all others. The
model management of Ollama is outside of this path. Check that of another server before you use it here.
Grafana is then in a network without a route out: it reaches the relay, and neither the internet nor this
machine. `front-door` publishes Grafana on `LAB_PORT`.

A model server may itself send the questions to a hosted service. Use only invented text with such a model.

The options work together. With `LAB_DATA=1` the data services are in the closed network too.

## With the hosted providers

With `LAB_MODEL` Grafana has no route out, so a key of a hosted provider (Claude API, OpenAI, OpenRouter, Ollama
Cloud) cannot work there: its check says that the host name was not found. To try such a key, add `LAB_ONLINE=1`:

```sh
LAB_MODEL=your-model:tag LAB_ONLINE=1 bun run lab up -d --wait
LAB_MODEL=your-model:tag LAB_ONLINE=1 bun run lab down
```

Grafana then joins a second network with a route to the internet and publishes `LAB_PORT` itself, and `front-door`
does not start. It still reaches the model relay. Everything that the chat sends, prompts and tool results with them,
then goes to the providers that an administrator enabled in the settings, under the terms of those providers. Use only
invented text there, and leave `LAB_ONLINE` unset for all other work: the lab stays closed by default. The lab sets no
`model_allowed_origins`, so the outbound policy lets the fixed providers through. Take the lab down before you
switch between the closed and the open network, since compose does not change the network of a running container.
Without `LAB_MODEL` the lab already has a route out, and `LAB_ONLINE` changes nothing that matters.

## With an MCP server

`LAB_MCP=1` builds the server in `lab/mcp` with Go 1.27.5 or later.
It starts the server in the lab network and allows its origin for the plugin.
Use the variable for `down` too. Register the server in the workspace under **Manage assistant** with the URL
`http://mcp:8080/mcp`. It has two tools: `get_on_call` tells who is on call for an invented service, and `set_on_call`
changes that in the memory of the server. `bun run lab logs mcp` shows each change that arrived.

## Check shared storage in the lab

Build the plugin first. Use synthetic data only. The passwords and the storage key are public fixtures.
Only Grafana publishes a port. Use the same `LAB_STORAGE` value for startup and shutdown.

| Value | Compose project | Grafana URL | Database |
| --- | --- | --- | --- |
| `postgres` or `1` | `shassist-storage` | http://127.0.0.1:13316 | PostgreSQL 17 for the plugin |
| `mysql` | `shassist-mysql` | http://127.0.0.1:13317 | MySQL 8.4 for Grafana and a separate plugin account |

```sh
LAB_STORAGE=postgres bun run lab up -d --wait
LAB_STORAGE=postgres bun run lab down
LAB_STORAGE=mysql bun run lab up -d --wait
LAB_STORAGE=mysql bun run lab down
```

On Grafana 13.4.0, both stacks kept conversations, rules, skills, MCP headers and usage through a Grafana restart.
To check this, save a conversation, restart the Grafana service and reopen the conversation.
Add `LAB_MCP=1` to the startup and shutdown commands to test tool discovery with stored headers.
For MySQL, check that the plugin account has rights only on the 17 [plugin tables](storage.md#mysql).

To test a storage outage, stop the separate PostgreSQL service. Expect unavailable storage and a failed save.
Start PostgreSQL again and check the saved records without restarting Grafana. In the MySQL lab, Grafana
also needs the database for authentication. A database outage can return HTTP 401 before the plugin runs.

For a two-replica test (**not tested**), use two Grafana processes with the same Grafana database,
signing configuration, plugin settings and storage key. Route requests to each under the same public URL.
Create a private conversation and a shared rule on the first. Read them on the second.
Update the same version on both and check for one conflict. Switch organizations and check that neither
record appears. With a separate plugin database, stop that database and check both replicas for an error.
Restart the database and check that the record IDs are the same.
