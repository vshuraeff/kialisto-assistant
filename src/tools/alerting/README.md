# Alerting tools

`createAlertingTools` gives the assistant tools for the rules, silences and routing of the alerting in Grafana itself.
All requests run in the browser session of the user. The query source of a chat session creates the tools, so they share
the marks of the read-only SQL sources with the query tools. Grafana 13.4.0 was used to measure what is written here.

## How a change is made

1. The preview reads the object, refuses what must not change, lets Grafana check the change where a dry run exists, and
   builds the card. It changes nothing.
2. The user approves the card.
3. Right before the write the tool repeats the refusals and compares the object with the one of the card. For a rule it
   reads the list of rule sequences first, and the rule itself as the last request before the write. A silence must still
   end in the future, and its start can only move while it is pending.
4. The tool sends the request that was fixed with the card. Nothing in it is read or computed again.

A write without an answer rejects, so the loop records its outcome as unknown.

## Answers that cannot be read

An answer in an unknown form never counts as an empty one, as zero or as success. `answers.ts` holds the rules:

- A field can be missing when Grafana leaves it out. A field with another type is an error.
- When an answer decides about a write, the tool refuses the write.
- A rule or silence read must return the requested ID. The rule evaluation must return numeric status 200 for A, B
  and C. Each returned frame must name the expression that produced it.
- When it is the answer to a write, the call rejects, and the outcome is unknown. The answer has to name the same rule or
  the id of a silence.
- A list for the model shows what can be read and says how many items cannot.

## What Grafana stores

Grafana can answer with success and store something else. So `storedRule.ts` compares the folder, the labels of the
metadata and the whole settings with what was asked, first in the dry run and then in the answer to the write. Any
difference in the dry run gives no card. After the write it gives an error that tells the model to read the rule.

These differences are known, and the only ones that pass:

- Durations have another notation, for example `10m0s` for `10m`. They are compared by their length, in the interval,
  `for` and the time ranges of the queries.
- `for: "0s"`, `paused: false` and empty `labels` are left out.

For a Loki query Grafana repeats `queryType` beside the model when it stores the rule, but not in the dry run. The tools
send it in both places.

## Where another change can slip in between

Between step 3 and step 4 another person or program can change the same object. The time is that of one request.

| Write                              | What happens then                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `update_alert_rule`                | Nothing is lost. The patch holds the version of the card, and Grafana answers 409.   |
| `delete_alert_rule`                | The rule is deleted, with the change that nobody saw. The route compares no version. |
| `update_silence`, `expire_silence` | The last write wins. The routes compare nothing.                                     |

`delete_alert_rule` can also delete a replacement with the same name in that time. The tool checks the immutable UID
and version in the deletion response and tells the user which rule Grafana deleted if it differs from the approval.

A rule can also become a member of a rule sequence, which does not change its version. The list of sequences is read
before the rule, so for this change the time is that of two requests or more, and `update_alert_rule` does not notice it
either.

## Rules that cannot be changed

Grafana accepts a change of a provisioned rule on the route for single rules, so `ruleGuard.ts` is the only check. It
refuses a rule with a provenance, a manager, a label that starts with two underscores (such as `__grafana_origin`), a
place in a rule sequence, or any label, annotation or field of the metadata that it does not know. A new version of
Grafana can add a harmless one. Then the tools refuse every rule until it stands in the list there.

When the list of rule sequences cannot be read, the rule is refused too.

## Limits

- A new rule stands in no evaluation group and has its own interval.
- The interval of a rule in a group cannot be changed. Grafana answers with success and keeps the old one, even when the
  rule is alone in its group.
- Grafana does not store a change of `paused` when nothing else in the rule changes. It answers with success and keeps
  the old state. So `update_alert_rule` takes `paused` only together with another change.
- The tools write one structure: a query, one value for each series, and a comparison with a number. The queries of
  other rules can be read but not changed. Their other settings can.
- A matcher such as `alertname=~".+"` fits every alert. The card shows how many alerts it covers now.
- Rule queries are written for Prometheus, Loki and the SQL sources.
- SQL runs in the preview only on a source that the operator marked as read-only. Right before the test run the tool
  proves again that the user is the same and that the mark still exists. Without the mark or the proof no query runs, and
  the card says that the query was not tested and why.
- A user without the right to delete a rule, or to change a silence, sees the card first and gets the refusal of Grafana
  after the approval, because these routes have no dry run.
- Recording rules are listed, but not read or changed.
- The alert managers and rules of data sources are not supported, and no request goes to them.
- `list_alert_routing` reads the names of the contact points and the types of their integrations. It never asks for the
  settings, which hold addresses and tokens.
- A contact point can have an address as its name. The card shows the real name to the user, and the model gets a text in
  its place. The model cannot choose such a contact point by the list, and the user has to give it the name. The rules for
  an address are those of `src/investigation/addresses.ts`: a public host name without a scheme, such as
  `hooks.example.com/in`, is not recognised.
