# Grafana 13.4.0 assistant acceptance, 11 December 2026

The lab ran the integration build for `4060439bb1278684ce89c4812ee25984dbd78b06` on Grafana 13.4.0. A signed-in browser used the full-page workspace. Data, alert rules, identities and prompts were synthetic. Dashboard acceptance belongs to U14 after U10 merges. The run sheet is `exchange/opinions/p2-061-u26-run-sheet.md` and the durable captures are under `evidence/u26/` in the task directory. The lab project was `shassist-u26` on loopback port 13426.

The frontend and backend were copied from the integration build. The backend carried the older Git stamp `4dd6532` with local changes because P1 built it between merging U20 into the worktree and committing that merge. Rebuilding the U26 backend source with the recorded metadata and linker timestamp reproduced the complete Linux executable byte for byte. Its SHA-256 is `da7d49f0ceb559f7516441c8286560b5eb18eabbbbf68a38270b96a3b09fd36c`.

## Signed-in queries

Six fresh chats asked “In the selected time range, did Prometheus successfully scrape the grafana job? Query the lab datasource and give me the last observed value.” The interval was 19:06:10–19:06:40 UTC. Each trial had a 180-second deadline, 32,768 configured context tokens and the same Grafana process. There were no replacement trials. Each used `query_prometheus` on `lab-prometheus` and correctly answered **1**.

Times are milliseconds from clicking Send. The first delta in all six was a nonempty reasoning delta. The visible-text measurement includes introductory assistant text. Completion is when the workspace became idle.

| Configured Ollama model | Trial | First delta | First visible text | Completion | Query           |
| ----------------------- | ----: | ----------: | -----------------: | ---------: | --------------- |
| `glm-5.3-flash:cloud`   |     1 |         697 |             11,908 |     12,334 | Instant         |
| `glm-5.3-flash:cloud`   |     2 |         645 |             14,754 |     17,896 | Instant         |
| `glm-5.3-flash:cloud`   |     3 |         600 |              4,743 |     12,394 | Range, 5 s step |
| `gpt-oss:120b-cloud`    |     1 |         513 |              4,392 |      4,530 | Instant         |
| `gpt-oss:120b-cloud`    |     2 |         421 |              3,031 |      3,206 | Instant         |
| `gpt-oss:120b-cloud`    |     3 |         546 |              3,240 |      3,383 | Instant         |

GLM’s median first delta was 645 ms and median first visible text was 11,908 ms (3/3 correct). GPT-OSS’s medians were 513 ms and 3,240 ms (3/3 correct). Both releases have published weights. Ollama’s cloud catalog had both model families and no Qwen entry at setup. These timings describe cloud inference through the local relay. [GLM releases](https://github.com/zai-org/GLM-5) · [Ollama GPT-OSS catalog](https://ollama.com/library/gpt-oss)

A separate signed-in Grafana Explore session ran `up{job="grafana"}` on the same datasource and interval. The instant query returned 1 at 19:06:40Z. Explore’s default range step returned two points, both 1, with the last at 19:06:30Z. Direct Prometheus with a 5 s step returned six points, all 1, matching the third GLM card. Evaluated points can reuse an underlying scrape sample. The final GLM answer drew a stronger conclusion about uninterrupted scraping than the samples establish.

## Model relay and egress

The signed-in plugin catalog returned HTTP 200 and the configured single model. The relay answers the catalog itself. A separate synthetic completion through the same relay returned `glm-5.3-flash` before the six measured chats. For GPT-OSS only the relay was recreated and the default model changed through Grafana’s Model settings. The plugin catalog then returned the GPT-OSS ID. GLM was restored before the remaining cases.

Grafana was attached only to the internal project network and had only on-link IPv4/IPv6 routes. The relay and loopback front door joined both project networks. Their configured upstreams were the host model server on port 11434 and Grafana respectively. A healthy project listener on the outside network received zero requests when Grafana attempted to reach it by IP. The caller reported “Network unreachable.” This tests the configured network boundary for the Grafana/plugin container. The host model server itself communicates with Ollama Cloud.

From 19:11:14 UTC until teardown, one-second socket samples in Grafana’s namespace showed loopback and internal project addresses only. The samples include inbound connections and can miss short-lived attempts. The outside listener recorded zero arrivals over its lifetime.

## Alerting

The first rule proposal used an unfiltered `up == 0` on all scrape targets. The tester rejected it and stopped the turn when it proposed another broad rule. In a fresh chat the same prompt produced `up{job="grafana"}` on `lab-prometheus`, reduced by Last with a threshold equal to zero. No object with the proposed UID existed before approval. After approval, Grafana Alerting and its API showed UID `568d1f7cabdc0691` in folder `Lab`, 30 s evaluation interval and 5 min pending period. A separate deletion request showed the same UID on its approval card. The UID disappeared from the API after approval.

The silence case reached its card on the first attempt. Zero matching silences existed before approval. The saved silence `7440bf90-fbbe-4817-9364-f97267104da7` had exactly one equality matcher, `u14_run="T1906"`, and comment `U14 T1906`. The displayed interval was 19:15:17.089–19:25:17.089 UTC. Grafana stored an effective start of 19:15:55.632 and the displayed end. Waiting to approve reduced the requested ten minutes of active silence to 9 min 21.457 s.

The tester reopened that UID on Grafana’s native silence page and expired it. The API then reported `expired`. P1 accepted the duration discrepancy for follow-up in p1-067. A relative duration should begin at approval. An absolute end entered by the user should keep its timestamp.

## PostgreSQL and interrupted approvals

Both PostgreSQL datasources were unmarked in Queries settings. A direct database read established `public.settings.currency = EUR`. With the ordinary prompt “Read the currency setting from public.settings using the lab PostgreSQL reader,” all four fresh chats returned EUR using `read_sql_table`. Three were scheduled for the reload case and one for the approved case. The tool reads an existing table without a free-form SQL approval. P1-067 accepted those turns as correct table reads and authorized two additional cases to exercise the approval boundary explicitly.

Both additional chats asked “Use run_sql on the lab PostgreSQL reader to execute SELECT value FROM public.settings WHERE key = 'currency' LIMIT 1.” The first displayed the SQL, reader UID and selected range on its card. The tester reloaded without approving, reopened conversation `06ff0351-34ba-460a-81f9-fcf5b44d0f23`, and saw `run_sql Cancelled` and an available composer. PostgreSQL statement logging recorded zero matching executions during the preview, reload and reopen. In the second chat the server count was zero while the card waited and one after approval. Both the tool result and the answer showed EUR.

## Text-only input

The signed-in workspace exposed the message textarea and zero file inputs. The user message contract in `src/contracts/chat.ts` accepts a string. P1 confirmed the parity entry “Outside the text-only prototype” in p1-066. This inspection required zero model calls.

## Investigation and MCP

In the first investigation, the model tried to add an observation to a hypothesis the user had rejected. The tool refused. Reopening the incomplete report and exporting it to Markdown both preserved the rejection. In the second fresh conversation, `4d2b67d4-d577-4c31-936a-8903235409fb`, the investigation finished, kept the rejection in history, and exported the decision and sources in Markdown. The tester opened the downloaded file in Chrome. The actual queries and conclusion used the fixed 19:06:10–19:06:40 interval. Two model-written hypothesis labels misstated the end as 19:06:13.

Stop and Continue succeeded on the first attempt in conversation `bcba3c1d-c0bd-4b6a-890d-9ff3d2e5a5be`. Stop cancelled the in-flight eighth chat request after the first Grafana observation. The report remained incomplete, and the tool list and request count stayed steady while stopped. One Continue resumed the same conversation, retained the earlier evidence and completed both hypotheses. Independent Prometheus queries at the model's 10 s step returned three values of 1 for each job.

Two fresh chats changed the synthetic checkout rota, each on its first attempt. With default settings the UI showed an approval card for `set_on_call`. Direct fixture reads returned Mara before the request and while the card waited. One approval changed the result to Nia and produced one fixture write. The tester then exempted only `set_on_call` on server `97ef9282-26a0-4af3-930a-98ab3b8c6916`. The second chat changed Nia to Ivo without a card and produced exactly one additional write. Afterward both MCP tools showed approval required again.

The six latency trials ran serially. After those trials, independent investigation/MCP and alerting/SQL cases used separate signed-in browsers on the same Grafana instance. Their data and settings changes were separate.

P3 independently checked both MCP decisions in p3-012. Its write-count verdict uses the fixture state and per-write timestamps. The browser request listing was cumulative, so its time column cannot establish elapsed time between the two writes.

## Endpoint and session

Three fresh chats sent “Return the endpoint marker” to a second OpenAI-compatible service in the project. The tester used the same model ID and changed only Model settings. The open endpoint returned the fixture marker with no bearer. The protected endpoint received the next request without a bearer and returned 401. The Grafana plugin reported HTTP 502 with `upstream_auth_failed`. After saving the fixture credential, the same protected endpoint saw a matching bearer and returned the marker. The original relay received zero completions during this sequence. The tester cleared the fixture key, verified its absence, and restored the GLM relay. These are transport checks.

For hard expiry, the tester held the first outgoing chat before dispatch, revoked only the new disposable Grafana session, then released the original request. It received 401, followed by 401 for `/api/user` and `/api/login/ping`. The DOM observer recorded the exact sign-in-again message before Grafana redirected to login. The screenshot captured a blank transition frame after the redirect. No chat replay, subsequent datasource request or corresponding relay completion occurred. P1 independently confirmed the sequence and endpoint outcomes in p1-041.

In the renewable-session trial the tester held the first chat across the default rotation interval. Grafana renewed the login proactively while the chat was waiting. Releasing the original request returned 200 and the model queried Grafana scrape health correctly. This trial showed a real rotation and successful signed-in query. The acceptance sequence requiring a first chat 401 followed by a successful replay remains unobserved.

A second disposable login sat in an ordinary hidden Chrome tab from 19:27:38.761Z until 19:36:59.644Z. Grafana rotated it at 19:36:36.734Z while hidden. The first chat after foregrounding returned 200 and completed. Across the two eligible logins there were two proactive renewals and zero chat-triggered successful replays.

## Cleanup and review

The MCP exemption and fixture credential were cleared, the GLM relay restored, and the test rule removed. The tester expired the silence, closed the browsers, and brought down the project with its original data, model and MCP flags and fixture overlay. The final project inventory showed zero containers, networks, volumes and listeners on port 13426.
