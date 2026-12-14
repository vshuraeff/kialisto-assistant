# Lab evaluations

How to start and stop the lab, and which data it holds, is in the Lab section of the README at the root of the repository.

## Plugin snapshots

Finish both builds before starting or updating the lab.

```sh
bun run build
bun run build:backend
bun run lab up -d --wait --force-recreate --no-deps grafana
```

The first `up` copies `dist/` into `lab/.snapshots/<project>/` and mounts the copy read-only. Grafana serves
`module.js`, its chunks and the backend from that build. You can rebuild while the lab runs. A plain `up` or
`restart grafana` reuses the existing container's snapshot.

To switch builds, use the same lab variables and the command above, then reload open Grafana pages. The wrapper
keeps two snapshots per project in this checkout. Git ignores them. Removing the container with `down` also
lets the next `up` take a fresh snapshot.

With `LAB_DATA=1` the wrapper loads an optional, Git-ignored `lab/.local/<project>.yaml` for project-specific fixtures.
Keep the data volumes mounted and load historical blocks only once. Replaying a backfill on every start can
overwrite newer samples. Use `down` to stop the lab. Reserve `reset` for an explicit request to remove the data.

## Ask or act

`lab/eval/intent.mjs` measures whether the model asks the user with `ask_user` or acts on its own, at the moment of a turn where that decision falls. If the provider has no usable default, name another model with `--model`.

```sh
bun run lab:intent                                  # every scenario, against http://127.0.0.1:13310 as admin
bun run lab:intent --only explain-this-panel,save-it-two-results
bun run lab:intent --dry-run                     # builds the requests and sends none to the model
bun run lab:intent --label after-change          # a name for the result directory
```

A dry run reads providers and models from the running lab. Only the chat route can confirm that an explicit model ID is usable, so a dry run skips that check. If the model list omits the ID, the runner uses the provider's context size.

| Option       | Default                               | Purpose                                        |
| ------------ | ------------------------------------- | ---------------------------------------------- |
| `--url`      | `LAB_URL` or `http://127.0.0.1:13310` | Grafana of the lab                             |
| `--auth`     | `LAB_AUTH` or `admin:admin`           | Basic authentication of the user who sends     |
| `--provider` | `ollama-local`                        | Provider of the plugin; every request names it |
| `--model`    | `LAB_MODEL` or the provider default   | Model of that provider                         |

The scenarios hold synthetic prompts about the synthetic data of the lab. Send them only to a provider that may receive them.

### How it works

- Each scenario in `intent-scenarios.json` gives the page and time range the user looked at, earlier turns, the rounds of the current turn before the decision, the expected decision and a note. The decision is `ask` with a kind, or `act` with the calls that matter: their arguments are compared exactly, and only the arguments listed as `fragments`, such as a query, need to hold a part. Scenarios marked `control` are held out: the prompt was not tuned on them, and the report shows them apart.
- A catalog lists what exists in the world of a scenario: dashboards by uid, data sources by uid, and metrics as the pair of source and name. `labCatalog` holds the provisioned dashboard and the data sources of the lab, without its metrics. A scenario with source `scripted` has its own catalog, and a Bun test in `src/eval/intent.test.ts` checks that every uid and metric that its scripted answers name is in it.
- Questions about dashboards, metrics or data sources take their choices from the catalog, through the same checks as in the chat: a reference that it lacks is dropped from the card, and the card can offer a search.
- Bun builds every request with the session, the tools and the system prompt of the chat (`src/eval/intentSteps.ts`). Read tools do not run. They give the answers that the scenario scripts, and the scripted user answers `ask_user`.
- The sources are not refreshed, as the live chat does at the start of each turn. Saved rules, skills and the tools of MCP servers are therefore missing, and the requests of a live chat can differ by them.
- The runner sends the requests one at a time to the chat route of the plugin backend, and keeps only the first answer of the model.
- The report step gives each answer back to the same session. The session decides what it is: a question it shows, an `ask_user` call it refuses (alone with other calls, or with invalid arguments), an action, or an error such as an empty or cut-off answer. It stops at a question or an approval, approves nothing, and records any write that runs.
- A scenario with source `lab` uses only names that exist in the lab. A scenario with source `scripted` shows a duplicate that the lab lacks, such as two dashboards named Checkout, through its scripted tool answers. Both kinds go to the live model with hand-written tool answers; no tool reads the data of the lab.
- The results go to `lab/eval/results/<time>/`, which git ignores: `requests.json`, `responses.json`, `report.json` and `report.md`.

### What it measures

The report shows the tuning scenarios and the held-out controls in two tables.

- Ask precision: of the questions that the session showed, the share that a scenario expected.
- Ask recall: of the expected questions, the share that the session showed. Scenarios that ended in an error are left out.
- Unnecessary asks and missed ambiguities. Missed ones whose first answer called only read tools are counted too; that count holds searches, which may come before a question, and queries, which already chose a target.
- Refused `ask_user` calls, which the user never sees.
- Questions in text: answers without a call whose text ends with a question mark. Other questions in text are not found.
- Actions on another tool or target, where a scenario names the expected call.
- Repeated questions: a question after one that the user already answered in the conversation.
- References that the catalog lacks: data questions with a reference that the card drops, kept apart from the verified choices. References to metrics count only where the catalog lists the metrics.
- Data questions whose card offers a search.
- Free option labels not found in the catalog: where a data question was expected and the model asked with free options, the options whose id and label equal no uid or name of the catalog. This is a heuristic: an option such as "both" counts too, and it does not show that the model invented a source.
- Writes of the first answer that wait for an approval, and writes that ran without one.
- Whether a correct question has the expected kind. A question without a kind counts as `choice`.

Of the measures agreed in p1-085, these are not measured by the runner:

- Questions that come after a search in the same turn: only the first answer is read.
- Free options of other questions, which have no catalog to compare with.
- The results of the search on a question card. They go only to the user, never to the model, and the runner neither searches nor scores them.
- Approval bypasses later in a turn than the first answer. A session test (`src/eval/intent.test.ts`) shows that a write proposed after an answer stops at the approval and does not run.

Each scenario runs once, so two runs can differ in a few scenarios. Compare runs on the same model, and read the rows before the totals.
