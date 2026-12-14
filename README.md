# Kialisto

![Kialisto](https://raw.githubusercontent.com/vshuraeff/kialisto-assistant/master/src/img/banner.png)

Kialisto is an AI-driven incident investigation engine for self-managed Grafana. Ask in plain language
to triage an incident, investigate its root cause, write a query, build a dashboard or manage alerts.
Kialisto sends prompts and answers only to model providers that an administrator enables in the plugin settings.

The name means “the why specialist” in Esperanto, from *kial* (“why”) and *-isto* (“specialist”).

Kialisto contains no code, prompts, text or artwork from the proprietary Grafana Assistant plugin.
It runs without Grafana Cloud.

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

### Upgrading from the prototype

The plugin id changed from `selfhosted-assistant-app` to `vshuraeff-kialisto-app`.
The default database path changed from `/var/lib/grafana/selfhosted-assistant/records.db`
to `/var/lib/grafana/kialisto/records.db`. Settings, `[plugin.<id>]` sections in `grafana.ini`,
saved model choices and records do not migrate automatically.

## Model providers

In Grafana, open the app’s **Model** settings tab. An administrator enables one or more providers and chooses the
default one. Each user picks a provider and a model of the enabled ones beside the chat input. The chat sends the
conversation to that provider only. Nothing goes to a provider that is not enabled.

| Provider                 | Where the backend sends requests                                                                                   | API key  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | -------- |
| Claude API (Anthropic)   | `https://api.anthropic.com`                                                                                        | Required |
| OpenAI API               | `https://api.openai.com/v1`                                                                                        | Required |
| OpenRouter               | `https://openrouter.ai/api/v1`                                                                                     | Required |
| Ollama Cloud             | `https://ollama.com/v1`                                                                                            | Required |
| Ollama (local)           | The address that the administrator sets, by default `http://localhost:11434`, with `/v1` added when it has no path | Optional |
| Custom OpenAI-compatible | The URL that the administrator sets                                                                                | Optional |

Use the pay-as-you-go API key of each provider. There is no sign-in with a subscription, such as a claude.ai or
ChatGPT account. Grafana stores each key encrypted in the secure settings of the plugin. Only the backend reads it,
and it never reaches the browser. The backend sends a key only to the scheme, hostname and port that it was saved
for.

Set a **Default model** for each provider. Under **Advanced settings**, choose **Models available in chat** and
set the **Context window (tokens)**. If a model is missing, enter its exact ID in **Default model**.
Choose one of two modes per provider. **All models except** hides checked IDs and includes new compatible models
automatically. **Only selected models** allows just the checked IDs. Each mode remembers its own selection.
Save stores both lists and applies only the active mode to chat. Search by name or ID.
Use **Refresh models** to retrieve the full catalog when the saved list is restricted.
The default and summary models must both be permitted.

The plugin leaves out models that cannot answer a
chat with tools: by the model list of OpenRouter, which says what a model reads and writes, whether it takes tools and
which API paths serve it, so that a model served only for batches is left out of the list, and so is a model that
writes images or sound besides text when the list also serves it on the API for images, sound or video (such as
`/api/v1/images`). For the other providers the plugin goes by words in the id, such as embedding, tts, whisper, image
or moderation; these words also keep an OpenRouter model that writes sound or images besides text, such as
`openai/gpt-audio`, out of the suggestions, while it stays in the list. For OpenAI it also leaves out the realtime,
voice, search, Codex, deep research, computer use and healthcare models, by a list of id words in
`pkg/plugin/model.go`. A model of the allowed list and the default model are offered anyway. The settings and the chat
show the name that the provider gives a model (Anthropic and OpenRouter), or a name made of its id, with the id in
small text or in the tooltip. A name with hidden characters, such as a bidi override, is not shown, and a list shows
at most 1000 models; the default model and a picked model count as offered when they come later in the list of the
provider. The lists show the newest models first, each dated snapshot after its general model, with its date
written out, such as GPT 5.5 (23 Apr 2026). When a provider no longer offers its default model, users can still pick
another of its models in the chat. For Ollama (local) and Custom, a private CA certificate can be added to system
trust.

The backend keeps the model list of each enabled provider, for its address, key and CA certificate, until the
settings are saved again. It follows the caching headers of the provider as
[RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2.2) describes them:

- `max-age`, or `Expires` less `Date`, is the lifetime of the list, less its age when the response came: the
  larger of the time since its `Date` and its `Age` plus the time the request took
  ([§4.2.3](https://www.rfc-editor.org/rfc/rfc9111.html#section-4.2.3)). The list ages from its response, not from
  when the backend starts to use it. What is left is kept within 1 minute and 24 hours; a `must-revalidate` list can
  live less than a minute, or be stale at once.
- A `no-store` list goes only to the requests that wait for its read; the next request reads the list again in full.
- A `no-cache` list is asked for again before each use, and a `must-revalidate` list once it expires. When that
  request fails, the caller gets the failure and not the old list.
- The backend asks again with `ETag` or `Last-Modified`, so that an unchanged list comes back as a 304. The caching
  headers of the 304 replace those of the list, and a 304 without them keeps them. A list of several pages (Claude
  API) is read again in full, with the strictest headers of its pages, and goes stale when the first of its pages does.

Without such headers the list of a hosted provider lasts 1 hour, and that of Ollama (local) or Custom, which changes
when someone pulls a model, 1 minute. A model pulled into a working local Ollama is read with the first look at the
list after that minute, and the picker shows it from the look after that read. Any other expired list is still used while one request in the background reads it again. When that read
fails, the last list stays, the failure goes to the Grafana log once for the whole run of failures, and the read is
tried again after a minute. After a failed read of the providers, **Reload models** in the picker reads every list
again. A check with the saved key, address and CA certificate makes the next look at the list read it again. For
Ollama, the details of a model that could not be read are asked for again after 15 seconds, also while its list is
fresh.

Leaving the API key field after entering a key loads the model catalog. For a remote server using unencrypted
HTTP, use the **Refresh models** icon beside **Default model** to send the key explicitly. Refreshing the catalog
never sends a chat request or selects a model.
Choose a **Default model**, then press **Check** beside the API key. Each check can incur a charge from the provider.
**Check again** repeats the test for the current selection.

The provider switch keeps your settings when you turn it off. **Reset** turns the provider off, clears the
cached list of models and discards its draft settings. Saving removes its settings and API key. If it was the
default, the first remaining enabled provider becomes the default. If it supplied the summary model, summaries
return to Automatic. Reset keeps usage history, price snapshots, overrides and the separate Anthropic billing
connection. After an OpenRouter reset, the **Get default prices from OpenRouter** setting controls catalog estimates.

Both `POST /v1/providers/models` and `POST /v1/providers/test` require an organization Admin.
Only the test route can ask the explicitly selected model to call `check_tools` with no arguments.
The check never executes the tool. Without a model ID the backend only reads the catalog.

Check each provider you enable and repeat the check if you change its key, address, certificate or default model.
You can edit chat model lists for several providers and save them together without repeating the check.
The model must call the test tool or have a
positive tools flag in the model list. A text reply alone can clear “model not found” but cannot prove tool
support. After a tools refusal, check again for positive evidence or choose another model. If a retry is
inconclusive, the previous result for the same settings still applies. Wait for checks to finish.
You can save unrelated edits without checking unchanged providers again. If you change a default, check it
before switching the provider off to save that choice.

If you choose **Only selected models**, include the default model. **Check** flags any selected models the provider
reports as incompatible. It checks up to 1000 IDs of at most 512 characters each. If the list exceeds either limit,
shorten it and check again. If the provider’s model list cannot be read, try again later. For Custom, you
can enter a model ID and check it directly. If the model calls the test tool, you can save it. When the list
is unavailable, chat uses the configured allowed ids or, without an allowed list, just the configured default.

Without a typed key, the stored key is used under the same origin rule as in a chat. A typed
key goes only to the origin of the provider, or of the address in the form for Ollama (local) and Custom, through the
same outbound policy as the chat. The answer names no URL and no key, and one check of a provider runs at a time in an
organization. Each check costs the few tokens of that short chat, and writes one line to the Grafana log with the
organization, the user, the provider and the host, never the key or the path. The Claude API is used through its own
Messages API. Its thinking is kept between the turns of a conversation while the system prompt and the tools stay the
same: a change of the mode, of the rules or skills, or the last tool round of a turn starts without it. The system
prompt is cached. The structured reasoning of OpenRouter models (`reasoning_details`) is not replayed between tool
rounds. A refusal of the model and a stop by the content filter of the provider end the turn with a message that says
so.

Settings from before the providers, with one endpoint, mean the Custom provider, enabled and the default, until the
next save of the settings. Their stored key stays the key of Custom until a new key is saved for it or it is reset. The default chat timeout is ten minutes and the maximum is thirty minutes. It is the same
for every provider.

Set a comma-separated list of allowed origins in Grafana's configuration to restrict which model providers an
organization administrator can use. Operators should set it: without it, the check of a provider lets an
organization administrator try any address that the outbound policy permits. Each origin is a scheme, hostname and optional port. The list applies to every
provider, so add the origin of each provider from the table that you want to allow.

```ini
[plugin.vshuraeff-kialisto-app]
model_allowed_origins = https://models.example.com, http://model.internal:8080
```

Use the installed plugin ID in the section name. With an empty list, the outbound policy checks the origin of each
enabled provider.

The endpoint must resolve to an address the outbound policy permits. In this project's OrbStack lab,
`host.docker.internal` resolved within `0.0.0.0/8`, which the policy rejects.

Anyone with access to the app can read the URLs, CA certificates, default models and model lists from public plugin
settings. The status and provider lists of the chat name no URL and no key. Changing the scheme, hostname or effective
port of a URL clears its key. A change to the path or CA certificate preserves it.

## Use

Open Kialisto from the top bar of Grafana to chat beside any page, or from **More apps** for a full page.
Both views show the same conversation.

- The answer appears while the model writes it. **Stop** ends it, **Retry** repeats a turn that failed or
  was stopped.
- The assistant finds and reads metrics, logs, traces and PostgreSQL tables by itself and shows the result as a live
  panel. It asks with **Approve** and **Reject** before it changes something, runs SQL that it wrote, queries a data
  source of another type, or uses a tool of an MCP server. There are two exceptions: SQL on a data source that an
  administrator marked as read-only, and a tool that the manager of its MCP server exempted.
- To investigate an incident with profiles, Kialisto sends a query to the profiling data source
  after you approve it. It uses the general data source query tool.
- It also tells which alerts fire and what their history is, and creates, changes and deletes alert rules and silences of
  Grafana, each with such a question. In the docked panel it opens dashboards and Explore for you. On the full page it
  gives a link to them.
- Type `@` to name a data source, a dashboard, a metric or a label. Metrics and labels are searched in the first five
  Prometheus data sources, from two characters on. Type `/` for the saved skills.
- An empty chat shows the saved quickstarts. One of them sets the mode and fills the text field, and you send it.
- Drag the edge of the chat list to resize it or double-click to reset it. Choose **Archive chat** in an open
  personal chat or select several personal chats in **History**. **Undo** cancels the whole batch for five seconds.
  Shared chats cannot be archived. An organization admin can choose **Delete permanently** in
  **History** and confirm to remove a shared chat for everyone. Usage totals remain.
  The shared chat DELETE request requires both the current `version` and `permanent=true`.
  When history is off, the list says why, and the chat still works.
- The panels area of the full page shows the query results as live panels, and below them links to the dashboards and
  panels that the assistant changed or read. **Add to dashboard** under a live panel puts a short request into the text
  field and attaches the panel to it like an `@` mention. You name the dashboard and send it, and the assistant makes the
  change with the usual approval. On the dashboard the panel follows the time range of the dashboard: the statement of
  a SQL read filters with Grafana's time macros instead of the moments of the live panel.
  After a turn ends, **Remove** or **Remove all panels** stops the live queries and clears the results and panel
  attachments from your personal conversation. Investigation findings stay in the report, with **removed result**
  in place of each missing source. Earlier chat text and saved dashboards stay as they were.
  If another tab saved changes first, retrying the save can create a separate conversation. The original can
  still contain the removed panels.
  **Back** in its toolbar returns to the page of Grafana from which you came, or to the Grafana home page when you
  opened the full page directly.
- A conversation that could not be saved stays open in the browser tab. The chat offers to try again, and
  the browser asks before the tab closes.
- Without a usable model the chat says what is missing and nothing can be sent. Administrators get a link
  to the settings. **Check again** reads the state anew.
- The numbers beside Send compare the latest request or an estimate for the next one (~) with the chat’s
  context limit. Point to, focus or tap the numbers to see where the size comes from. When a provider reports
  the model’s limit after an oversized request, the assistant uses it for one hour. Otherwise it uses the model list,
  then a published OpenAI input limit, then a fallback of 32,768 tokens. The administrator’s setting is a cap.
  It can shorten the window but cannot increase it.
  Older settings that saved 32,768 automatically count as empty. Enter and save that value again to keep it as a cap.
- A line above the input names the limits of the moment, for example rules that could not be loaded.
  Descriptions of tools from MCP servers may take a quarter of the context of the model. Tools that do not
  fit are left out, and the line says how many.

## Saved records

By default the backend stores conversations, rules, skills, quickstarts and MCP server registrations in
`/var/lib/grafana/kialisto/records.db`. Keep this directory on the Grafana data volume across
restarts and plugin updates. The backend creates its directory with mode `0700` and the database with
mode `0600`. For a different location, use an absolute path in a directory writable by the Grafana process.
Group permissions are supported for volumes with a trusted group, including Kubernetes `fsGroup`. Access
for others must be disabled on the directory and the database.

These optional keys belong in the same plugin section of the Grafana ini file. Restart Grafana after editing them.

| Key                 | Default and purpose                                                                                                                                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `database_path`     | Overrides the SQLite file path above.                                                                                                                                                                                   |
| `identity_issuer`   | Defaults to Grafana's configured app URL. Its exact value, including any trailing slash, must match the issuer of Grafana's signed user tokens. A change to Grafana's root URL preserves ownership of existing records. |
| `identity_jwks_url` | Defaults to `api/signing-keys/keys` below the app URL or issuer override. Set the full URL of the same Grafana installation's signing keys when the backend needs a different address to reach them.                    |

Personal records require a verified user in the active organization. When verification is unavailable,
chat can continue without saved history. A signed-in organization member can still list shared records by
adding `?scope=org` to a collection URL such as `/v1/rules`. Only an organization Admin can change shared records.
Every request of records, of MCP tools and of `/v1/status` also names the user and the organization of the page in
`X-Assistant-Page-Login` (percent-encoded) and `X-Assistant-Page-Org`. When these headers are missing or another
user or organization is signed in, as after a sign-in as someone else in another tab, the backend refuses a request of
records or MCP tools with `identity_changed`, and `/v1/status` reports that code as the problem of the storage. The
chat then asks to sign in again as the user of the page.
MCP tools in chat also require a verified Grafana user. When verification is unavailable, shared servers can still
be discovered in MCP settings. A Grafana administrator can check the identity configuration above.
Each user may keep up to 2000 private conversations and 256 MiB of private records per organization.
After reaching either limit, delete old records to free space. The backend admits four concurrent record
writes across organizations, including at most two per caller. A busy client can retry after a write finishes.

Use SQLite on one Grafana instance with a persistent disk. The first start upgrades schema versions
1 through 8 to version 9 in one transaction. Upgrades from versions 1 and 2 copy the records to tables with the prefix
`sha_assistant_` and include the organization in each record key. Allow space for the copy and the
write-ahead log. Stop old plugin instances before upgrading. Older versions need a pre-upgrade snapshot
to roll back.

Before an upgrade, take a consistent SQLite snapshot. With the database open, run `VACUUM INTO` through
SQLite using a new destination in a private directory and a `077` umask. This includes committed changes
from the write-ahead log. Verify the snapshot with `PRAGMA integrity_check`, `PRAGMA user_version` and
representative record versions. To restore, stop Grafana, retain the old database and its `-wal` and
`-shm` files together, then put the verified snapshot in a clean directory with the appropriate permissions.
Restore the plugin store, its credential key when configured, and the original Grafana user and organization
database as one installation. Ownership uses Grafana's internal account and organization IDs, which an
independently initialized Grafana database may reuse. Start a fresh plugin store for a separate installation.
Start Grafana and check the saved records.

### PostgreSQL for shared storage

For several Grafana replicas, create a separate UTF-8 database beside Grafana's database. Give the
plugin its own role with permission to create tables and indexes in `public`. You can use Grafana's
database with a separate role. Keep the schema writable only by trusted operators. All organizations
that share one database must belong to the same Grafana installation. The plugin filters by organization
and owner. People with direct SQL access to the tables can read records across organizations, so keep
shared database credentials with the operator.

Mount the same random 32-byte binary MCP key read-only on every replica before using PostgreSQL.
Restrict access to Grafana and back up the key separately. The plugin checks the key when opening
the database. A missing or different key prevents opening it. For an import use the existing SQLite
key if headers have been saved. Never generate a key at pod startup.

Set the installation default in Grafana's ini file and restart each replica. Replace the plugin ID
and the example host, database, role and file paths.

```ini
[plugin.vshuraeff-kialisto-app]
postgres = {"host":"db.example.org","port":5432,"database":"assistant","user":"assistant"}
postgres_password_file = /run/secrets/assistant-login
mcp_key_file = /run/secrets/assistant-key
```

Grafana passes these keys to the backend as `GF_PLUGIN_POSTGRES`, `GF_PLUGIN_POSTGRES_PASSWORD_FILE`
and `GF_PLUGIN_MCP_KEY_FILE`. For environment overrides, declare each corresponding key in the plugin
section. For an organization-only connection, set `mcp_key_file` and `postgres_allowed_hosts` there.
By default, connections check the server name and certificate against system roots. Set
`postgres_ca_file` (`GF_PLUGIN_POSTGRES_CA_FILE`) to a PEM file to trust only those certificates for
the operator connection. All connections check every resolved address against the outbound policy.
The isolated lab uses `postgres_plaintext` for one exact host and port. Leave it unset in production.

Organization connections and tests are off until the operator sets `postgres_allowed_hosts`
(`GF_PLUGIN_POSTGRES_ALLOWED_HOSTS`). **Before upgrading**, allow any existing overrides or they
will become unavailable. The operator default is independent of this list. For example, to allow
`db.example.org` on port 5432 with addresses in a private subnet, add this to the plugin section.

```ini
postgres_allowed_hosts = db.example.org:5432, 10.20.30.0/24:5432
```

List the exact DNS name and every permitted IP address or CIDR, each with its port. The plugin rejects
the entire DNS answer if any address falls outside those entries. Address entries also allow direct
IP connections on that port. Use brackets for IPv6, for example `[fd00::7]:5432`. Loopback requires
an explicit single address. Use the narrowest ranges possible.

An organization administrator can open the plugin's **Storage** tab, choose a separate connection,
enter the details under **Advanced**, then **Test connection** and save. The test rolls back schema
creation. Grafana stores the address in `jsonData.storage`. It binds the password and optional PEM CA
to that address in `secureJsonData.storageCredential`. Re-enter both when editing. An organization CA
replaces system roots for that connection. Clearing the override restores the installation default.
Switching connections moves no records. If the selected database
fails, `/v1/status` reports unavailable storage. Chat can continue without history. The plugin never
redirects failed PostgreSQL writes to SQLite.

### Usage history

Select **Usage** next to **Manage assistant** or select the token count above the chat box
to see costs and token counts by chat, provider and model. Select **Back to assistant** to return.
The selected period includes today and starts at midnight UTC. The counter above the chat box
covers the whole conversation. A chat can make several requests. Model checks count toward
your total but have no chat ID. **≈** marks every estimate, including totals with missing prices.
For example, **≈ $0.24** with **+ 1 request on your Ollama plan (not included)** covers only
the known charges. Notes count requests with unknown prices separately. Hover over an amount
for more decimal places and its price source. OpenRouter’s reported charges and amounts billed
by Anthropic appear without **≈**. Chat costs below one cent show up to six decimal places,
for example **≈ $0.004** for an estimate or **$0.0042** for a reported charge.

In **My usage**, select a chat title to open it from History. **Chat without a saved record**
means the request label has no matching chat or retained summary. Organization administrators
can choose **All users**, then select a user in their organization to see daily totals and chat titles.
This view shows no messages or links to open another user’s chats. Chats without a title appear by
number and start date. A user who has left the organization keeps a stable label.

After the undo period, the plugin sends excerpts of that chat’s user and assistant messages to
the **Summary model** selected in model settings. This can be a different provider from the one
used for the chat. **Automatic** prefers local Ollama, then compares available catalog prices
for 1,500 input and 256 output tokens plus the request fee. If no price is available, it prefers
the configured default. The summary request counts toward the same chat’s usage. If generation
fails or takes more than three seconds, the plugin uses recorded source and dashboard actions
when available. If the archive cannot be saved, the chat stays in the list.

Open **Archived** to read a chat or **Restore** it. Messages count toward your storage limit
until removed. The detailed usage retention period (90 days by default) starts at archiving.
After it ends, the chat opens as a summary and the next usage rollups remove the messages.
The title, summary, last model and lifetime cost stay in **Archived**. Summaries from earlier
versions appear there without messages. The owner and organization administrators can see
the title and summary in Usage. **Delete permanently** in the archived chat menu removes
the chat and its summary after confirmation. Usage totals remain.

The first start upgrades PostgreSQL and SQLite stores to version 9. The backend records each
generation request, including summaries, retries, tool follow-ups and the test prompt in model
settings. Model discovery and tool execution do not count. The organization and owner come from
Grafana. A conversation label groups requests and grants no access. Deleting a conversation or
user leaves usage totals in place.

Input is split into uncached, cache read and cache write tokens. Output already includes reasoning.
A missing count stays unknown. Interrupted requests may have partial counts. OpenRouter's reported
charge takes precedence over estimates and is rounded once to micro-USD. Each usage report reads
prices, individual requests and hourly totals from the same database snapshot. The model breakdown
keeps each price used and the number of requests it covers.
The backend stores at most 16 KiB of usage evidence per request. It keeps recognized counters and
billing labels for service tier, speed and inference geography. The ledger does not store prompts,
replies, credentials or headers.

For direct Anthropic requests the estimate uses the reported five-minute and one-hour cache writes.
If the breakdown is missing, individual requests use the five-minute lifetime the plugin requested.
If the counts disagree or hourly totals lack a required breakdown, Usage and chat explain why the
write cost is unknown. Responses cache writes count separately when the provider reports them.
When a provider reports a special tier or fast mode, the estimate needs matching catalog prices.
For Anthropic, US inference adds 10% to token rates. Unknown web search or fetch fees leave the
known charges in the estimate. The note explains which charges are missing.

Under **Storage**, an organization administrator can change **Request retention (days)**
from the default of 90. After a successful batch, the writer moves up to 256 expired requests into
hourly UTC totals in one transaction. Only complete hours older than the cutoff qualify. Backlogs
drain over subsequent batches. Hourly totals retain the owner and conversation label indefinitely.
They keep separate totals by service tier, speed and inference region for direct OpenAI and
Anthropic requests. When the plugin rolls up individual requests recorded before the upgrade,
it recovers these details from the saved usage data. Hours already rolled up before the upgrade
lack these details and count as unpriced because the standard rate can exceed a discounted rate.

Chat continues if identity verification or accounting fails. A bounded queue buffers completed
turns in memory. A full queue or failed write opens an approximate gap in `/v1/status` on that
instance. The next successful write records the interval for the organization. A crash can lose
pending rows or a gap that has not yet been recorded.

### Anthropic billing

An organization administrator can enter a dedicated Anthropic Admin API key in **Model settings**.
Select **Test** to list keys and workspaces. A unique match with the saved model key is preselected.
Check the selection before saving. Selecting both keys and workspaces takes their intersection.
Selecting workspaces alone includes all their charges, even those from other applications.
Grafana stores the Admin API key in secure settings. The backend contacts only `https://api.anthropic.com`
for this sync. The operator’s model origin list must allow it.

Open **Usage** and choose **All users** to compare the selected charges with the plugin’s estimates
by UTC day and model. Both the estimate and its difference from the billed amount carry **≈**.
Charges include discounts before credits. They cannot be divided by Grafana user.
After the first plugin request, one replica refreshes the previous 35 full UTC days every six hours
plus up to ten minutes. A successful refresh replaces the window, including corrections.
**Disconnect billing** removes the key and stops sync. It does not erase the last stored window.

The [Analytics API](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api)
can lag by a day. Incomplete days have no difference. If Analytics is unavailable for the organization,
the [legacy report](https://platform.claude.com/docs/en/manage-claude/usage-cost-api) works only for
whole workspaces. It has no list prices or refresh timestamp, so the latest full day stays pending.
The discount offer requires at least three complete days with the same discount to two decimal places
in the selected period. Review the rates and UTC start date before applying them. Only models with
one complete set of catalog rates and no override can use the automatic price.
The comparison and discount use the model ID Anthropic reports. If you requested an alias,
an override for that alias takes precedence once it takes effect. Otherwise the plugin uses
the reported model’s active override before falling back to catalog prices.

### Model prices

Under **Model prices**, organization administrators can set prices for a provider and model.
Enter USD per million tokens for uncached input, output, cache reads and cache writes. Use zero
for a free category. **Advanced** shows the OpenRouter model ID and whether prices can vary by request.
**Applies from** defaults to today in UTC. Choose an earlier date to reprice past requests.
Saving replaces the organization's override for that model. It applies from midnight UTC on
the selected date. Earlier requests skip that override. **Reset** removes the
override. Stored usage and reported charges stay unchanged. Overrides from version 5 keep
their original coverage from January 1, 1970.

The first successful catalog refresh or request with a saved catalog each UTC day fixes that
day's prices for the installation. Later refreshes update the settings table. Usage and chat
use the snapshot for the day each request started, including after hourly rollup. For a day
without a snapshot, they use the most recent earlier snapshot. Requests that predate all
snapshots use the earliest one available. Upgrading or importing version 5 preserves the
last saved catalog as the first snapshot, dated by its download time.

When OpenRouter is connected, the plugin uses its public catalog automatically. Otherwise
**Get default prices from OpenRouter** is on by default. The first enabled price lookup starts
background downloads of the public `https://openrouter.ai/api/v1/models` list without credentials.
The operator's `GF_PLUGIN_MODEL_ALLOWED_ORIGINS` policy applies. Each installation keeps its last
valid copy across restarts. Refreshes follow the server's cache lifetime, bounded to one minute
through 24 hours, with an hour as the default. A failed download retries after one minute.
With OpenRouter disconnected, turning off the option disables catalog estimates for your organization. Other organizations
can still refresh the shared copy.

Only models served locally by Ollama are free. Ollama Cloud, endpoints on `ollama.com` or its
subdomains, requested or reported model IDs ending in `:cloud` or `-cloud`, and models Ollama
identifies as remote show **Billed by your Ollama plan** until an administrator sets a price.
An organization override takes precedence over catalog rates. Otherwise
the plugin matches OpenAI, Anthropic and OpenRouter model IDs and applies eligible pricing tiers
at request time. An unmatched model or insufficient usage detail leaves the estimate unknown.
For example, hourly totals can lose the individual prompt lengths needed to select a tier.

### Move or remove a store

Stop writers first. Back up the store and key. Run the commands from the repository root. For PostgreSQL
set the three backend environment variables above in the command's environment. The tool reads the
password and key from the mounted files.

1. Upgrade SQLite to version 9 and take a private offline `VACUUM INTO` snapshot as described above.
   Keep the original database and key for rollback. Leave the target database uninitialized by the plugin.
2. Run `go run ./cmd/assistant-store -import /absolute/path/snapshot.db`. This imports **all organizations**
   together. It reads the snapshot without writing sidecars, checks integrity and preserves the installation
   ID, ownership, versions, timestamps and quotas. It checks table counts and decrypts stored headers
   before committing. A failed import rolls back. Resolve the cause and rerun against an empty target.
3. Point replicas at PostgreSQL and check history and an MCP server before resuming writes.
   To roll back, stop the replicas and restore the original settings and SQLite files on a single node.
   Writes made after cutover remain in PostgreSQL.

For permanent removal, stop every replica and verify the installation ID and schema version against
your backup. Read `SELECT id,version FROM sha_assistant_installation` on PostgreSQL, or
`SELECT id FROM sha_assistant_installation` and `PRAGMA user_version` on SQLite.
Run `go run ./cmd/assistant-store -cleanup UUID -version 9`, adding `-sqlite /absolute/path/records.db`
for SQLite. This deletes records for **every organization** in the store. The transaction checks both
values and drops only the tables with prefix `sha_assistant_` and suffixes `conversations`, `rules`,
`skills`, `quickstarts`, `mcp_servers`, `private_usage`, `installation`, `usage_ledger`, `usage_hour`, `usage_gap`,
`price_catalog`, `price_snapshot`, `price_override`, `price_settings`, `billing_sync`, `billing_cost` and `chat_digest`.
It leaves the key files in place. Pass the matching `-version` for older stores.
Cleanup omits `chat_digest` before version 8, the billing tables before version 7,
`price_snapshot` before version 6, all price tables before version 5 and the usage tables for version 3.
Import accepts snapshots of versions 3 through 9 and creates a version 9 target.

### Check shared storage in the lab

Use `LAB_STORAGE=1 bun run lab up -d --wait` after building. This uses the separate project
`shassist-storage` and loopback port 13316. The PostgreSQL service has no published port. Use only
synthetic data because the lab credentials and MCP key are public fixtures. Stop with
`LAB_STORAGE=1 bun run lab down`. To run the Go integration test, set `ASSISTANT_TEST_POSTGRES_PORT`
to the port of a disposable local PostgreSQL cluster with the role `assistant`, database `postgres`
and local trust authentication, then run `go test -count=1 ./pkg/plugin -run '^TestPostgresStorage$'`.

For a two-replica deployment test, use two Grafana processes sharing Grafana's own database, signing
configuration, plugin settings and mounted key. Route requests to each process in turn under the same
public URL. Create a private conversation and shared rule on the first and read them on the second.
Update the same version through both and expect one conflict. Switch organizations and verify neither
record appears. Stop PostgreSQL and check storage status on both, then restart it and check the same IDs.

## MCP servers

To permit Streamable HTTP endpoints, set their exact origins in the plugin's Grafana ini section and restart Grafana.

```ini
[plugin.vshuraeff-kialisto-app]
mcp_allowed_origins = https://metrics.example.com, https://inventory.example.com:8443
```

An empty list disables outbound MCP traffic. Allow only services whose tools, paths and authentication
you trust. An origin entry permits paths on that scheme, host and port. The backend uses system TLS trust.
Each user may register eight personal servers per organization. An organization Admin may register eight
shared servers. Members can discover and call enabled shared servers with their configured credentials.

Calls require approval by default, including tools the server describes as read-only. The owner of a personal
server or an organization Admin for a shared server may grant named exceptions in `autoApprovedTools`, with
**Skip approval** in the editor of the server. The assistant then runs such a tool without a question, with any
arguments that the model chooses, also when it changes something. After a lost answer it asks before it repeats the
call. When an exception is taken away, the backend refuses the calls of pages that still know the old list. It also
refuses a call when another user has signed in since the page read the list of tools.
Changing the scheme, host or effective port clears the exceptions and existing header values. Enter fresh
values for the new origin and save a second update to grant new exceptions.

With SQLite the backend creates `<database_path>.key` with mode `0600` when a header value is first saved. Back up
this file separately under restricted access. Restore it beside the database under the corresponding
name. Anyone with both files can decrypt the headers. When the key is missing or incorrect, the server
record remains editable and discovery reports which server needs new header values. Restore the matching
key before re-entering values. Restoring an older key afterward makes headers encrypted with the replacement
key unreadable. A file of the wrong size or with permissions for others needs the Grafana operator to repair
its permissions or restore the 32-byte key. Key creation requires a filesystem that supports hard links.

Initialization, discovery and the registration check share 15 seconds per server. The tool then has
60 seconds to return its result, subject to the caller's deadline. Each HTTP response is limited to
512 KiB. The backend admits 16 simultaneous discovery requests and 16 tool calls, with up to two per
caller in each pool. Each discovery request checks up to four servers at once.

The call response includes up to 32 KiB of UTF-8 text, including inline text from embedded resources.
It reports omitted items and truncation. Grafana panel displays and resource links are never executed.
The plugin replaces exact configured header values and bearer tokens of at least 16 bytes in result text.
Shorter values pass through unchanged. Use long random credentials and avoid putting secrets in tool output.
If communication or decoding fails during a tool call, check the result on the MCP server before calling
again. The server may already have completed the operation.

## Settings of the query tools

The assistant asks the user before it runs SQL that it wrote itself. The Queries tab of the plugin settings holds the
exceptions. On an SQL data source that is marked there, such SQL runs without a question. This holds for every user who
can query the source. The marks are read again at the start of each turn. When they cannot be read in time, the assistant
asks and a line above the input says why.

The mark also decides whether the assistant tests a new alert rule with SQL. The card of the rule appears in any case. On a
source without a mark, or when the check below fails, the query is not tested and the card says why.

Immediately before sending a query that depends on a mark, the assistant checks the current Grafana user and
organization against the page and reads the mark again. If either check fails, the query does not run and the next
free-form SQL call asks for approval. The checks and the query are separate requests. A change after the checks
and before Grafana receives the query can still take effect too late to prevent that query.

Without a mark the assistant reads a PostgreSQL table without a question only when nothing that the database owner wrote
can run with the read. The mark opens the rest too, because a read of it can run code of the owner or of an extension:

- views, foreign tables, and tables with a foreign child or partition
- tables with row-level security
- tables and materialized views with an added function or operator in an index, a check, a partition key or a statistics
  object, or with an added access method
- columns whose type comes from an extension or a user. Enums, and arrays and domains of built-in types, are open unless
  an added cast turns them into text

An index with an operator class of an extension, for example `pg_trgm`, does not close a table, so the code of that
extension can run without a question.

About the mark:

- Mark a source only when its database account has read rights and nothing else. Neither Grafana nor the plugin checks
  that.
- The mark belongs to the uid of the source. After a change of the database account or the address of a marked source,
  check the mark again.
- When two administrators save plugin settings at the same moment, one can overwrite the other. A mark that was just
  removed can then come back. Look at the list again after such a change.

The plugin limits what it reads and shows, but not the work of a data source. Set the limits of the sources too:

- Prometheus: the flag `--query.max-samples`, the most samples that one query loads into memory.
- Loki: `max_query_series` in `limits_config`, the most series that a metric query returns.
- PostgreSQL: `statement_timeout`, the longest time of one statement. Its default is no limit. Set it for the role of the
  data source: `ALTER ROLE grafana_reader SET statement_timeout = '30s'`.

## Dashboards

The assistant finds and reads dashboards, reads the data of a panel, creates a dashboard, edits a saved one, and undoes
its last change. It works with the rights of the signed-in user.

Dashboard edits accept all 28 panel types shipped with Grafana 13.4. Debug and Live require alpha plugins.
Grafana hides Logs Table from the picker. Some panels, including Geomap and News, can load external content
and are shown only on the dashboard. Review the proposed changes before saving.

For a map, ask for **Geomap** and specify the location columns. For example, “Change panel 5 to a map.
Use lat_deg for latitude and lon_deg for longitude.” If the query already returns numeric latitude and longitude
columns with standard names, Grafana can detect them. Changing the type alone keeps the query and panel position.

Each save asks the user first. The card shows the folder, every change with the full text of each query, and the
complete difference of the stored JSON. Before the card comes, the assistant runs the new and changed panel queries and
writes the result beside them: has data, no data, failed, or not checked.

"Not checked" means that nobody knows yet whether the query works. The card gives the reason, for example:

- The query is SQL on a data source without the mark of the Queries tab, or the data source is not Prometheus, Loki,
  Tempo or SQL. The assistant never runs such a query to check it.
- The query belongs to a variable or an annotation.
- The value of a variable is not certain, or the time for the checks was over.

Read such a query before you approve the save. Grafana runs it whenever someone opens the dashboard, and at once on a
page that shows the dashboard: after every save Grafana loads the saved version there by itself. The assistant can read data already visible on the page. Whenever it runs a panel
query itself, including from a stored conversation, the usual query approval rules apply. For free-form SQL on an
unmarked source, use `run_sql` to review and approve the query.

Before you approve a change, also know this:

- The assistant does not save over a version that it has not read, and not while the open dashboard has unsaved edits.
  The page of Grafana has no such check. When somebody is editing an older version there and chooses "Continue editing",
  the save of that person overwrites the change of the assistant.
- A classic dashboard stays classic when the assistant saves it. The first save in the page of Grafana turns it into
  schema v2.
- Dashboards that come from files or from another tool cannot be changed here.
- A dashboard that is stored as `v2alpha1` cannot be read. Save it once in Grafana.

To undo, ask the assistant. It can take back its last change of a dashboard until the page is loaded again, and only
when nobody has saved the dashboard since. Undoing a new dashboard deletes it. Everything else is in the version history
of Grafana: in the edit mode of the dashboard, open Settings and then Versions.

## Lab

A Grafana 13.4.0 with the built plugin, reachable only from this machine:

```sh
bun run lab up -d --wait   # http://127.0.0.1:13310, admin / admin
bun run lab down
```

Named Docker volumes keep Grafana settings, encrypted API keys, conversations, dashboards and the data stack across restarts, container replacement and `down`. Plugin provisioning runs only when the Grafana database is new. Change providers and default models in the UI after that.

The lab serves a [snapshot of the plugin](lab/README.md#plugin-snapshots). Rebuilding `dist/` leaves the running lab unchanged. To load a new build, run `bun run lab up -d --wait --force-recreate --no-deps grafana` with the same lab variables, then reload the page. A restart keeps the previous build.

The wrapper rejects `down -v`. Only use `bun run lab reset` on an explicit request to erase the lab. It removes the containers and volumes for the selected project and enabled services. Use the same lab variables as for startup, including `LAB_DATA=1` to include the data stack.

| Variable                   | Default                  | Meaning                                     |
| -------------------------- | ------------------------ | ------------------------------------------- |
| `LAB_PORT`                 | `13310`                  | Port on 127.0.0.1                           |
| `LAB_PROJECT`              | `shassist-lab`           | Compose project name                        |
| `GRAFANA_VERSION`          | `13.4.0`                 | Tag of the `grafana/grafana` image          |
| `LAB_MUTATION_API_PLUGINS` | the plugin and the probe | Ids that may use the dashboard mutation API |
| `LAB_DATA`                 | unset                    | `1` adds the data stack described below     |
| `LAB_MODEL`                | none                     | Model for the chat, see below               |
| `LAB_ONLINE`               | unset                    | `1` lets Grafana reach the hosted providers |
| `LAB_MCP`                  | unset                    | `1` adds the MCP server described below     |

### Data stack

`LAB_DATA=1` adds a second compose file with Prometheus, Loki, Tempo and PostgreSQL, filled with small synthetic data. Use the variable for `down` too:

```sh
LAB_DATA=1 bun run lab up -d --wait   # ready after about a minute
LAB_DATA=1 bun run lab down
```

- Only Grafana publishes a port. PostgreSQL, Prometheus, Loki and Tempo each use a named volume. Prometheus and Tempo retain 35 days of history.
- Data sources, by uid: `lab-prometheus`, `lab-loki`, `lab-tempo`, `lab-postgres-reader` (read only) and `lab-postgres-writer`, next to `lab-testdata`. Their definitions are in `lab/data/datasources/`.
  The plugin settings of the lab mark `lab-postgres-reader` as read-only, so SQL on it runs without an approval card. SQL on `lab-postgres-writer` always asks.
- The database `lab` trusts the compose network, so the roles `lab_reader` and `lab_writer` have no passwords. Its tables are in `lab/data/postgres/`, and the data of the last 24 hours is made relative to the start.
  `lab_reader` can only read the lab tables. It cannot call the large object functions, `pg_notify`, `set_config` or `pg_sleep`. It can still use the SQL commands `NOTIFY` and `SET`, including turning off its read-only default.
- The seed service pushes about 300 log lines and 20 traces when the lab starts. The traces are minutes old at most, and the logs span the last hour, so a lab that has run longer than that shows less.

### With a model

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

### With the hosted providers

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

### With an MCP server

`LAB_MCP=1` builds the small server in `lab/mcp` with Go, starts it in the network of the lab and allows its origin for the
plugin. Use the variable for `down` too. Register it in the workspace under **Manage assistant** with the URL
`http://mcp:8080/mcp`. It has two tools: `get_on_call` tells who is on call for an invented service, and `set_on_call`
changes that in the memory of the server. `bun run lab logs mcp` shows each change that arrived.

[docs/ui-entry-points.md](docs/ui-entry-points.md) lists where in Grafana the plugin can appear.
[docs/parity.md](docs/parity.md) compares the prototype with the public features of the Grafana Cloud assistant and lists its known limits.

## License

[MIT](LICENSE)

## Trademarks

Grafana is a trademark of Grafana Labs. Kialisto is an independent project and is not affiliated with, endorsed or sponsored by Grafana Labs.

The names and logos of Anthropic, Claude, OpenAI, OpenRouter and Ollama are trademarks of their owners: Anthropic PBC, OpenAI, OpenRouter, Inc. and Ollama Inc. The plugin shows them only to identify which provider a model comes from. It is not affiliated with or endorsed by them.
