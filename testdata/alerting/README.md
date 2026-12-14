# Answers for the alerting and navigation tools

The tests in `src/tools/alerting` and `src/tools/navigation` play these files back. Each file holds the requests of one
call, for a write its preview and its run, in their order, with the status and the body that Grafana 13.4.0 gave.

The tools recorded the responses in a browser with the [lab data stack](../../docs/lab.md#data-stack) enabled.
The recordings omit whole alerts and history rows. The value of `generatorURL` is replaced because it contains
the Grafana address.

`rules-firing.json` and `rules-list.json` use an example plugin ID and title for the plugin-owned rule.
The tests replay this rule from the recordings. The lab provisions only `lab-plain`.

These objects are not a part of the lab and were made before the recording:

- the folder `f-u11` with the group `g1` of two rules, and a rule made through the provisioning API
- a rule whose title, label and annotation hold hostile text (`rules-hostile`)
- a rule in the rule sequence `u11-seq` (`update-sequence`)
- two contact points and a tree of policies (`routing`)
- dashboards with variables and a closed row, and one in the new format
- a dashboard with saved options for its variables (`open-dashboard-choices`)
- a Loki rule that `create_alert_rule` had made before (`update-loki`)

In `update`, `update-grouped`, `update-race`, `delete` and `delete-race` the two requests of the check before the write
were put in the other order by hand. The tools read the list of rule sequences first now, and the rule after it. The
answers are the recorded ones.

For `update-race`, `delete-race` and `silence-race` another client changed the object between the card and the run.
`history-loki` comes from a Grafana that keeps the history of the states in Loki.
