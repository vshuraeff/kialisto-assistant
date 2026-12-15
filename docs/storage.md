# Storage and billing

**Version 0.3.0 starts with an empty store.** If you use 0.2.x, follow the [upgrade steps](#upgrade-from-02x) first.

## Choose a store

Kialisto keeps conversations, archived chats, rules, skills, quickstarts, MCP servers, usage, prices and billing data together.
The limits for private records apply to each user in each organization.

| Backend | When to use it | Private conversations | Private records |
| --- | --- | ---: | ---: |
| In-memory (default) | One process, temporary data | 200 | 16 MiB |
| PostgreSQL | Persistent data or multiple replicas. Tested with PostgreSQL 17. | 2,000 | 256 MiB |
| MySQL | Persistent data or multiple replicas. Requires MySQL 8.0.17 or later. Tested with 8.0 and 8.4. | 2,000 | 256 MiB |

In-memory uses SQLite in the plugin process. The entire database has a 64 MiB limit across all organizations.
When the store is full, delete records to free space.
When Grafana or the plugin restarts, you lose the data and the temporary encryption key.
**Do not use In-memory with multiple Grafana replicas.** Each process has a separate store.

For MySQL, set `max_allowed_packet` to at least 32 MiB. The plugin creates InnoDB tables with
`utf8mb4_0900_bin` collation. MariaDB is not supported.
For PostgreSQL, use a UTF-8 database. Leave `PGSERVICE` unset in the Grafana process.

## Set the installation default

For the default In-memory store, omit the storage settings or set `storage = {"kind":"memory"}`.
For SQL, create a database account and [prepare the database](#database-accounts).
Set the following options in `grafana.ini` on each replica. Replace the example address and secret locations.
If you changed the plugin ID, use that ID in the section name.

```ini
[plugin.vshuraeff-kialisto-app]
storage = {"kind":"postgres","host":"db.example.org","port":5432,"database":"assistant","user":"assistant","tls":"verify"}
storage_password = $__file{/run/secrets/kialisto-password}
storage_key = $__file{/run/secrets/kialisto-key}
```

For MySQL, replace the `storage` line with the following line.

```ini
storage = {"kind":"mysql","host":"db.example.org","port":3306,"database":"assistant","user":"assistant","tls":"verify"}
```

Restart each replica. Check that **Storage** shows the selected backend before users save data.
In the lab, Grafana 13.4.0 expanded `$__file{}` in this section and passed the password, key and
multiline PEM certificate to the plugin. Avoid leading and trailing whitespace in secrets.
Grafana also expanded `storage = $__env{KIALISTO_STORAGE}` when the variable contained a JSON address.
The plugin reads the values from its environment. Keep passwords and keys out of logs and command arguments.

| INI key | Backend variable | Value |
| --- | --- | --- |
| `storage` | `GF_PLUGIN_STORAGE` | JSON address. Use a numeric port. An omitted kind with a host selects PostgreSQL. |
| `storage_password` | `GF_PLUGIN_STORAGE_PASSWORD` | Database password |
| `storage_ca` | `GF_PLUGIN_STORAGE_CA` | Optional PEM certificates, for example `$__file{/run/secrets/kialisto-ca}`. These replace the system roots. |
| `storage_key` | `GF_PLUGIN_STORAGE_KEY` | Standard base64 text for 32 random bytes |
| `storage_allowed_hosts` | `GF_PLUGIN_STORAGE_ALLOWED_HOSTS` | Comma-separated destinations for organization connections and tests |
| `storage_plaintext` | `GF_PLUGIN_STORAGE_PLAINTEXT` | Comma-separated exact host and port pairs where the operator permits TLS off |

TLS defaults to `verify`. Keep it on. For an isolated lab, the operator can permit `"tls":"off"`
with an exact entry such as `storage_plaintext = db.example.org:3306`. Omit the CA in this case.
This applies to both installation and organization connections. With TLS off, MySQL can perform the RSA
password exchange over a plaintext connection. The exchange does not protect the rest of the session.

## Protect the storage key

Generate one key for a new SQL database. For example, in a private directory, use
`openssl rand -base64 -out kialisto-key 32` with a `077` umask. Copy the single line of base64 text to your secret manager.
When you supply the key as an environment value, omit the line break.
Use the same key for **every organization and replica that uses that database**. Never generate a new key at startup.
Back up the key separately with restricted access. Anyone with the key and database can decrypt the MCP headers.

The plugin checks the key when it opens the database. A missing or incorrect key makes the store unavailable.
Restore the matching key from backup. A replacement key cannot open that store. In-memory ignores configured keys.
A failed SQL connection does not switch to In-memory.

## Select a store for one organization

The organization setting overrides the installation default. Changing the selection does not move records.
Clear the override to use the default again. Only the operator key applies to an installation database.

The operator must allow organization database addresses before an administrator can test or use them.
For example, add this line to the plugin section.

```ini
storage_allowed_hosts = db.example.org:5432, 192.0.2.0/24:5432
```

List the DNS name and every permitted IP address or CIDR with its port. The backend rejects the entire
DNS answer if any address is outside the list. Address entries also permit direct IP connections.
Use brackets for IPv6, for example `[2001:db8::7]:5432`. Loopback requires an explicit single address.
The installation address is independent of this list.

On **Storage**, select the installation default, In-memory, PostgreSQL or MySQL.
For a separate SQL connection, enter the address, password and optional CA.
For a new organization database, use **Generate** and copy the key to a secure backup before you save.
For an existing database, use its key. Test the connection, then save.
The connection test does not create tables or verify all grants. In Grafana 13.4.0 the lab verified
that you can test, save and reload an organization override for PostgreSQL and MySQL.

- `jsonData.storage` holds the address in the same format as `storage`.
- `secureJsonData.storageCredential` holds JSON text with `storage`, `password` and optional `ca`.
  The two addresses must match after defaults. Enter the password and CA again when you change the address.
- `secureJsonData.storageKey` supplies the organization key. If it is absent, the plugin uses `GF_PLUGIN_STORAGE_KEY`.

## Database accounts

Use a separate account for Kialisto. To share Grafana's database, enter its host, port and database name
with the Kialisto account. The plugin does not read Grafana's database credentials.
Keep the tables in one Grafana installation. Anyone with direct access to these tables can read data
from all organizations. Database-wide access can also expose Grafana sessions and secrets.

### PostgreSQL

Create the login role `assistant` with a password through your database administration tool.
Connect to the target database as its owner. Replace `grafana` if you use a different name.

```sql
GRANT CONNECT ON DATABASE grafana TO assistant;
GRANT USAGE, CREATE ON SCHEMA public TO assistant;
```

The role owns the tables it creates. Keep write access to the schema limited to trusted roles.
Check inherited rights and grants to `PUBLIC`. The role needs no access to Grafana tables.

### MySQL

Create the `assistant` account with a password. Replace `grafana` with the database name.
Replace `%` with the account's restricted client host. Grant access to the 17 tables individually.

```sql
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_installation TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_private_usage TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_conversations TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_rules TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_skills TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_quickstarts TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_mcp_servers TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_chat_digest TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_usage_ledger TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_usage_hour TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_usage_gap TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_price_catalog TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_price_snapshot TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_price_override TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_price_settings TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_billing_sync TO 'assistant'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON grafana.kialisto_billing_cost TO 'assistant'@'%';
```

Keep `DROP` for removal only. If a future version adds tables, check the grants before you upgrade.

### Shared database risks

- Each SQL store can open four connections. Allow for all organizations and replicas. Plugin writes lock
  plugin rows. A shared server also shares CPU, storage and backup capacity.
- The `kialisto_` prefix separates the names. Grafana upgrades with these tables present are **not tested**.
  Test upgrades on a copy first.
- A shared database backup includes the plugin tables. Allow for growth. Restore the database, the storage key
  and the original Grafana users and organizations together. A different Grafana installation can reuse IDs
  and give records to the wrong users. Use a fresh store for a separate installation.

## Record access

In the same plugin section, use these optional identity settings if the defaults do not match your installation.
The lab verified private record access with Grafana 13.4.0 and the default settings.
Custom issuer and signing key URLs are **not tested**.

- `identity_issuer` defaults to the Grafana app URL. Include any trailing slash in the exact token issuer.
- `identity_jwks_url` defaults to `api/signing-keys/keys` under the app URL or issuer override.
  Set the full URL of the signing keys for the same Grafana installation if necessary.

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

## Usage history

The retention periods below apply while the store exists. An In-memory store loses all history on restart.

Select the cost in the chat header to see input tokens, output tokens and the full amount for the
whole conversation. The header can round estimates below one cent to four decimal places.
If prices are missing, a warning explains which charges the subtotal excludes.

Select **View usage** in the details or **Usage** next to **Manage assistant** to see costs and
token counts by chat, provider and model. Select **Back to assistant** to return.

![My usage with daily totals and a breakdown by chat, provider and model](https://raw.githubusercontent.com/vshuraeff/kialisto-assistant/master/docs/img/usage.png)

The selected period includes today and starts at midnight UTC. A chat can make several requests. Model checks count toward
your total but have no chat ID. **≈** marks every estimate, including totals with missing prices.
For example, **≈ $0.24** with **+ 1 request on your Ollama plan (not included)** covers only
the known charges. Notes count requests with unknown prices separately. On the Usage page, hover over an amount
for more decimal places and its price source. OpenRouter’s reported charges and amounts billed
by Anthropic appear without **≈**. The chat details show up to six decimal places for costs below one cent,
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
The title, summary, last model and lifetime cost stay in **Archived**. The owner and organization administrators can see
the title and summary in Usage. **Delete permanently** in the archived chat menu removes
the chat and its summary after confirmation. Usage totals remain.

The backend records each generation request, including summaries, retries, tool follow-ups and the test prompt in model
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
drain over subsequent batches. Hourly totals retain the owner and conversation label for the life of the store.
They keep separate totals by service tier, speed and inference region for direct OpenAI and
Anthropic requests.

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
override. Stored usage and reported charges stay unchanged.

The first successful catalog refresh or request with a saved catalog each UTC day fixes that
day's prices for the installation. Later refreshes update the settings table. Usage and chat
use the snapshot for the day each request started, including after hourly rollup. For a day
without a snapshot, they use the most recent earlier snapshot. Requests that predate all
snapshots use the earliest one available.

When OpenRouter is connected, the plugin uses its public catalog automatically. Otherwise
**Get default prices from OpenRouter** is on by default. The first enabled price lookup starts
background downloads of the public `https://openrouter.ai/api/v1/models` list without credentials.
The operator's `GF_PLUGIN_MODEL_ALLOWED_ORIGINS` policy applies. SQL stores keep the last valid copy
across restarts. Refreshes follow the server's cache lifetime, bounded to one minute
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

## Upgrade from 0.2.x

**Data is not carried over.** Version 0.3.0 creates schema version 1 with the prefix `kialisto_`.
It ignores old `sha_assistant_` tables. There is no import or in-place upgrade.

1. Stop all replicas. Back up Grafana, the old store, settings and key together for rollback.
2. Remove the old INI keys and environment variables in the table below. Clear old organization storage
   overrides and database credentials before you select the new store. If a legacy variable has a value and
   `GF_PLUGIN_STORAGE` is empty, storage is unavailable.
3. Choose In-memory for temporary data or configure a clean SQL store and its key.
   Set the new values on all replicas. Start the plugin and check the selected backend.
   Save and reopen a test conversation. For SQL, check it again after a restart.
4. Keep the old data until you no longer need rollback. Then remove only the old plugin's SQLite database,
   its `-wal` and `-shm` files and its old key, or the verified legacy `sha_assistant_` tables.
   Keep any secrets still in use. Never delete Grafana's own database.

| Remove INI key | Remove variable | Replacement |
| --- | --- | --- |
| `database_path` | `GF_PLUGIN_DATABASE_PATH` | None |
| `postgres` | `GF_PLUGIN_POSTGRES` | `storage` |
| `postgres_password_file` | `GF_PLUGIN_POSTGRES_PASSWORD_FILE` | `storage_password` with the password value |
| `postgres_ca_file` | `GF_PLUGIN_POSTGRES_CA_FILE` | `storage_ca` with PEM text |
| `mcp_key_file` | `GF_PLUGIN_MCP_KEY_FILE` | `storage_key` with base64 text |
| `postgres_allowed_hosts` | `GF_PLUGIN_POSTGRES_ALLOWED_HOSTS` | `storage_allowed_hosts` |
| `postgres_plaintext` | `GF_PLUGIN_POSTGRES_PLAINTEXT` | `storage_plaintext` |

## Remove an installation

**Cleanup permanently removes all 17 plugin tables for every organization in the SQL database.**
For In-memory, stop the plugin process to discard the store.

1. Stop all writers. Back up the database and key. Remove the plugin configuration that would recreate the tables.
2. Run `SELECT id, version FROM kialisto_installation;` on the target. Compare the UUID and version with your backup.
   Use the tool from the matching release. For PostgreSQL, use the table owner. For MySQL, grant
   `DROP` on each of the 17 tables for this operation.
3. Supply `GF_PLUGIN_STORAGE`, `GF_PLUGIN_STORAGE_PASSWORD`, `GF_PLUGIN_STORAGE_KEY` and, if needed,
   `GF_PLUGIN_STORAGE_CA` to the command as values. For TLS off, also set `GF_PLUGIN_STORAGE_PLAINTEXT`.
   Leave `PGSERVICE` unset. The command does not read Grafana settings.
4. From the repository root, run `go build -o assistant-store ./cmd/assistant-store`.
   Replace `UUID` with the verified ID and run `./assistant-store -cleanup UUID`.
5. Verify removal and revoke temporary grants. The command checks the key, ID and schema version before any drop.
   PostgreSQL uses one transaction. MySQL can leave a partial result. If a drop fails, keep writers stopped,
   correct the cause and check the installation row before retrying. The command drops that table last.
