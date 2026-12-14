# Grafana dashboard acceptance, 11 December 2026

The U14 lab ran Grafana 13.4.0 on loopback port 13414 in Compose project `shassist-u14`. The frontend and Linux backend were built from integration commit `d3434b3df910bb061f171aa1d064e43bd9c04bf3`. A signed-in browser used `glm-5.3-flash:cloud` through the project relay. The plugin's catalog returned HTTP 200 and the configured model, and a synthetic completion through the relay returned a nonempty answer from `glm-5.3-flash`. Settings showed a 32,768-token context and a 600-second timeout. Trials had a 180-second active deadline and paused for approval. The run sheet is `exchange/opinions/p2-071-u14-run-sheet.md`. Captures are under `evidence/u14/` in the task directory.

## Panel reads

Explore queried `up{job="grafana"}` and `scrape_duration_seconds{job="grafana"}` on `lab-prometheus` over 20:28:30–20:29:15 UTC. The three evaluation times were 20:28:45, 20:29:00 and 20:29:15. The health values were all 1. The durations were 0.028772201, 0.013035746 and 0.012438198 seconds. The native fixture dashboard displayed `EUR` from each PostgreSQL account.

| Case                                       | First attempt                                                                                                               | Independent observation                                                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Closed Prometheus panel                    | `read_panel_data` used the dashboard’s saved `now-5m` range (20:26:33.085–20:31:33.085 UTC) and reported a last value of 1. | Explore also ended at 1. The ranges differed and the browser probe missed the closed query, so a frame comparison was unavailable. |
| Closed unmarked reader panel               | The tool returned the Reader currency link. The model also used dashboard navigation and metadata tools.                    | The link addressed panel 2. PostgreSQL logged zero matching currency statements during the turn.                                   |
| Closed unmarked writer panel               | The tool returned the Writer currency link. The model also used dashboard search.                                           | The link addressed panel 3. PostgreSQL logged zero matching currency statements during the turn.                                   |
| Visible reader panel in the open dashboard | The docked assistant read the displayed `EUR` with one `read_panel_data` call.                                              | The native PostgreSQL frame contained `EUR`. The trial had zero datasource requests and zero matching database statements.         |

Each trial cleared its request list immediately before Send. The initial browser probe resolved relative URLs against the workspace path and missed relative datasource calls on the first three trials. The finding of zero matching SQL statements in those three closed-panel trials comes from timestamped PostgreSQL logs. The corrected probe captured all three native control requests and their response frames before the open-panel trial.

## Dashboard edits and creation

The save and create trials ran last on `d3434b3`. U28 was still in progress when they finished. With U28 and U30 the assistant does not load the open page itself after a save when that load would run a query that requires approval and that the page has not run: a query that is new or changed against the version that the page shows. When that version is not known to the assistant, every query of the saved version counts. Grafana 13.4.0 still loads the saved version into the open page by itself and runs those queries, as the U31 checks below show, so an approved save runs them at once on an open dashboard. Since U32 the card and the result say so. The observations below apply to the pre-U28 build.

For each unmarked PostgreSQL account, a fresh chat requested a new table panel with `SELECT value FROM public.settings WHERE key = 'currency'`. Both edits reached an approval card on the first attempt. Each card showed its complete SELECT, the requested datasource UID, an unchecked result, and the warning about Grafana running queries when the dashboard opens or refreshes after a save. Independent reads while the card waited showed the previous version. PostgreSQL recorded zero matching statements before either approval.

Each approval sent one successful PUT. The stored dashboard advanced from version 1 to 2 with panel 4 on `lab-postgres-reader`, then to version 3 with panel 5 on `lab-postgres-writer`. After each save, Grafana re-rendered the visible panels, Health and Reader currency. Panel 2 issued one reader statement. The newly saved panels were below the fold. The assistant itself ran no SQL.

In a fresh workspace chat, the user asked for “U14 T2028 Scrapes” with two time-series panels showing whether Grafana scrapes succeed and how long they take. The model corrected two rejected tool calls in the same turn. The first specified an unsupported `time_range` property and the second named a missing folder, `General`. The third call produced one approval card, with data reported for both checks. Grafana search returned zero exact titles while that card waited. One approval sent one POST (HTTP 201). Search then returned one dashboard, UID `d7h28q`, version 1.

Opening the search result in Grafana showed the two saved `timeseries` panels. Both targeted `lab-prometheus`. At the same absolute range, their expressions, instance labels, timestamps and six values matched the two native Explore frames above exactly. The independent captures are `created-dashboard.json`, `created-frames.json` and `explore.json`.

## Combined acceptance results

The non-dashboard cases ran on the earlier U26 integration build. Its report records the individual attempts, timings, fixture controls, and subsequent U27 findings. [U26 lab report](lab-acceptance-u26.md)

| Capability                              | Observed result                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Signed-in question, query and answer    | Six of six fresh U26 chats returned the correct final Grafana scrape value, three per model. Median first delta / first visible text was 645 / 11,908 ms on GLM and 513 / 3,240 ms on GPT-OSS.                                                                                                                                                                      |
| Dashboard tools                         | A closed read uses the dashboard’s saved range unless the model supplies one. The separate `open_dashboard` link used the conversation range. Each SQL edit preview sent zero statements. After each approved save on `d3434b3`, Grafana refreshed the visible panels and issued one reader statement. Both created panels matched Explore at all three timestamps. |
| Network boundary and endpoint switching | U26 verified Grafana's internal-only attachment, the fixed relay, a denied connection to an outside listener, and equivalent-model fixture endpoints with and without a bearer. U14 rechecked relay reachability and the Grafana network attachment.                                                                                                                |
| Investigation, MCP and alerting         | U26 recorded an investigation export on attempt two, Stop/Continue in the same conversation, one asked and one exempt MCP write, and rule creation/deletion and silence creation. The model misstated the end of the interval in two hypothesis labels. U27 changed relative silence expiry to count from approval.                                                 |
| SQL approval outside dashboards         | The four ordinary U26 currency requests used the structured table reader. The explicit free-form SQL cases showed zero matching executions after reload without approval and one after approval, returning EUR.                                                                                                                                                     |
| Expired session                         | U26 verified the sign-in-again message after hard expiry and two proactive session renewals. A first chat 401 followed by successful renewal and replay was unobserved.                                                                                                                                                                                             |
| Image input                             | Outside the text-only prototype. U26 inspected the message composer and the string request contract.                                                                                                                                                                                                                                                                |

## Open points

The closed health read and the `open_dashboard` link used different ranges. Aligning those ranges is deferred. The panel links returned by the two refused `read_panel_data` calls omitted `from` and `to`. In the writer trial the tool supplied `viewPanel=panel-3`, while the model wrote `viewPanel=3` in its own answer. P3 independently checked the dashboard captures in `exchange/opinions/p3-020-u14-dashboard-check.md`.

The browser was closed and the U14 project was brought down after capture. Its remaining container, volume, network and port-13414 listener counts were all zero.

## Final integration checks at `71e61c2` (U31)

The frontend and backend were rebuilt from `71e61c271ebcb5133a2fb93bd4d05b283452d88c`. The signed-in browser used Grafana 13.4.0, the synthetic data and MCP fixtures, and `glm-5.3-flash:cloud`. Captures and build hashes are in the task's `evidence/u31/` directory.

### Dashboard saves executed the unmarked SQL

Dashboard `u31-checks` was open with one visible Prometheus panel and automatic refresh off. The read-only SQL sources list was empty. Before the three trials, a control SELECT returned EUR and appeared in the PostgreSQL statement log. The edit card identified the writer query as unchecked and warned that reopening the dashboard would run it. Each preview produced zero currency statements.

| Approved change                           | Stored dashboard              | Currency SELECTs after approval |
| ----------------------------------------- | ----------------------------- | ------------------------------: |
| Add the visible U31 Writer Currency panel | Version 2, U31 Checks         |                               1 |
| Change only the title                     | Version 3, U31 Renamed Checks |                               1 |
| Undo the title change, keeping the panel  | Version 4, U31 Checks         |                               1 |

On the first save, the plugin skipped its reload. Its tool result said, “The open page was not loaded again, because Grafana would then run queries of this version that need the approval of the user.” Grafana 13.4.0 loaded version 2 itself. A single v2 dashboard DTO request began 111 ms after the save PUT began. The plugin's earlier reads had requested both v2 and v0alpha1 DTOs. The document's start time stayed fixed, the new panel appeared, and Grafana sent `SELECT value FROM public.settings WHERE key = 'currency'` to `lab-postgres-writer` through `/api/ds/query`.

The title change and undo each reported “The open page shows it.” Both reran the same SQL that the open page had already executed on version 2. Across the three saves, each writer request returned HTTP 200 and matched one PostgreSQL log entry. The zero-statement criterion failed on all three. See `{sql,title,undo}-terminal.json`, `dash-{before,sql,title,undo}.json` and `postgres-statements.log`.

U32 traced the load in the Grafana v13.4.0 source. Every update through the dashboard API publishes a `saved` event on the Grafana Live channel of the dashboard, without a session id. The dashboard watcher of an open dashboard without unsaved changes answers it with a route reload, which loads the saved version and runs its queries. A plugin cannot suppress that. Under p1-009 point 6 a saved panel runs whenever the dashboard is viewed, and the save card shows its full SQL, so the save stays. Since U32 the card and the result say that an approved save runs these queries at once on an open dashboard.

### Page identity and tool calls

The browser sent `X-Assistant-Page-Login: admin` and `X-Assistant-Page-Org: 1` through Grafana's resource proxy. Creating a personal rule and registering the lab MCP server each returned HTTP 201. Listing the records, discovering tools and calling `get_on_call` each returned HTTP 200. The approved call returned “Mara is on call for checkout.” Cross-tab account switching remains unverified. The local secret-screening hook blocked creation of the second disposable account, so this run could establish neither the stale page's sign-in-again message nor the absence of writes under the other account. See `personal-routes.json`, `mcp-terminal.json` and `mcp-result.json`.

One scrape-health turn produced four distinct call IDs and exactly four expanded cards. The parsed arguments matched the stream on every card. Response 2 delivered both calls together, at indexes 0 and 1. Response 4 ended the turn with no calls. Grafana's scrape value was 1.

| Model response | Tool               | Arguments                                                     |
| -------------- | ------------------ | ------------------------------------------------------------- |
| 1              | `list_datasources` | `{"type":"prometheus"}`                                       |
| 2              | `find_metrics`     | `{"datasource":"lab-prometheus","search":"scrape"}`           |
| 2              | `list_labels`      | `{"datasource":"lab-prometheus","selector":"up"}`             |
| 3              | `query_prometheus` | `{"datasource":"lab-prometheus","instant":true,"query":"up"}` |

A second fresh turn issued the same four tool names in successive responses. In each response the complete call arrived in a single event immediately before the `tool_calls` finish event. All four cards again matched their individual stream arguments. See `multi-terminal.json`, `multi-ui.json`, `finish-frames.json` and `finish-ui.json`.

### Silence, conversation meter and dashboard permissions

- **Relative silence.** The card showed `u31_run="Final"` and “10 minutes from the approval.” Alertmanager initially had no matching silence. The wait from the card capture to the approval action was 95.771 s. The stored interval was 23:00:24.922–23:10:24.880 UTC on December 11, or 599.958 s. The start was 67 ms after the recorded approval action and expiry was 600.025 s after it. See `silence-{approval,click,before,after}.json`.
- **Conversation meter.** After a page reload, the user reopened a saved 360-entry synthetic monitoring ledger from History. The meter's exact accessible value was 18,298 of 32,768 tokens. Independently measuring the next chat request's serialized prior messages and tool definitions gave 18,298 tokens, excluding the new user message. See `long-meter.json` and `next-terminal.json`.
- **Create outside folders.** The approval card for U31 Grant showed the folder as “none, the dashboard is outside of all folders” and the permissions as “The default permissions that Grafana gives a dashboard outside of all folders.” The tester rejected the preview. See `create-approval.json`.

After the captures, the browser closed. The lab's remaining container, volume, network and port-13431 listener counts were all zero.

## U33 live recheck at `2b35cab`

Both plugin components were rebuilt from `2b35cab2966277595b8ddc52a1fe0be1e8539fc7` and loaded in the disposable Grafana 13.4.0 lab. The U32 SQL-panel warning matched what happened on the open dashboard. After an organization switch in another tab, the original tab still allowed a personal rule save and an MCP server listing.

### Dashboard approval

The dashboard initially showed one Prometheus panel with automatic refresh off. The SQL read-only list was empty. A control SELECT returned EUR and appeared once in the PostgreSQL log before testing. The counts below cover the currency SELECT on the unmarked writer. The assistant also issued a separate table-catalog query during discovery.

| Approved change                   | What the user saw                                                                                                                                                                                                  | Currency SELECTs before / after approval |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| Add visible SQL panel (version 2) | The card said “Approving runs queries that need an approval at once” and explained that Grafana loads the saved version into the open page. The saved result confirmed that Grafana loaded it and ran its queries. | 0 / 1                                    |
| Change title only (version 3)     | The card showed only the title diff. The result said “The open page shows it.”                                                                                                                                     | 0 / 1                                    |
| Undo the title change (version 4) | The card showed the reverse title diff. The result again said “The open page shows it.”                                                                                                                            | 0 / 1                                    |

The first rename proposal also added a description. The tester rejected it and approved the corrected title-only diff. The dashboard stayed open throughout. Each approved save produced one successful writer request for the currency SELECT, matching one PostgreSQL log entry. The panel showed EUR after the first save. The title change and undo reran the query already displayed. The full cards, tool results, browser requests and statement timestamps are in `evidence/u33/` under `sql-*`, `title2-*`, `undo-*`, `dash-*` and `postgres-statements.log`.

### Organization switch

The same lab administrator belonged to organizations 1 and 2. Both initially had zero matches for the proposed personal rule. Tab A contained its unsaved draft in organization 1. After the profile switch in tab B, Grafana reported organization 2 for the session, while tab A's original document still showed organization 1.

Tab A displayed “Saved rule.” and received HTTP 201. Its personal and organization MCP server lists each returned HTTP 200 and displayed an empty list. Neither action showed the expected sign-in-again message. Fresh pages then found one matching personal rule in organization 1 and zero in organization 2. Both organization-wide rule lists had zero matches. The write stayed in the original organization. The empty MCP lists do not establish which organization's entries would have appeared. Switching between different users remains unverified.

The before-and-after counts, page and session identities, response statuses and visible messages are in `evidence/u33/org-*.json`. The browser and lab were closed. The final counts were zero for project containers, volumes, networks and listeners on port 13433.
