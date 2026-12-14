# Saved records

By default the backend stores conversations, rules, skills, quickstarts and MCP server registrations in
`/var/lib/grafana/kialisto/records.db`. Keep this directory on the Grafana data volume across
restarts and plugin updates. The backend creates its directory with mode `0700` and the database with
mode `0600`. For a different location, use an absolute path in a directory writable by the Grafana process.
Group permissions are supported for volumes with a trusted group, including Kubernetes `fsGroup`. Access
for others must be disabled on the directory and the database.

These optional keys belong in the same [plugin section](#postgresql-for-shared-storage) of the Grafana ini file. Restart Grafana after editing them.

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

## PostgreSQL for shared storage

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

## Usage history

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

## Anthropic billing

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

## Model prices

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

## Move or remove a store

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
