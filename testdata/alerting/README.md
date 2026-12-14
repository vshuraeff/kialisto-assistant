# Answers for the alerting and navigation tools

The tests in `src/tools/alerting` and `src/tools/navigation` play these files back. Each file holds the requests of one
call, for a write its preview and its run, in their order, with the status and the body that Grafana 13.4.0 gave.

They were recorded from the lab with its data stack (`LAB_DATA=1`, see the main README), by the tools themselves in a
browser. They are shortened only by whole alerts and by whole rows of the history. In the answers about alerts the value
of `generatorURL` is replaced, because it holds the address of Grafana.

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
