# Navigation tools

`createNavigationTools` gives the assistant `open_dashboard` and `open_explore`. Both build the address from checked
parts and answer with a link. They also go to the page by themselves, except from the workspace page of this plugin, which
would be lost. When a dashboard has unsaved changes, Grafana asks the user, and the tools leave that alone.

The address has no sub-path of Grafana in it. Who shows the link has to add it.

## Limits

- A value for a variable is one of its saved options or its saved current value. `$__all` needs the choice "All", and
  several values need a variable that takes several. A panel can put the value into SQL as it is, also as the name of a
  table, and runs when the page opens, so any other text would be a query without an approval.
- Many dashboards hold no options: Grafana fills those of a query variable when the page opens, and can leave them out for
  a custom one too. Then only the current value can be set. The tool does not read the choices out of `query`. For any
  other value it tells the model to leave the variable out, and the user chooses on the dashboard.
- Explore runs its query at once, so `open_explore` takes only Prometheus, Loki and Tempo. A SQL source that the operator
  marked as read-only is refused too, because the link stays in the conversation after the mark was removed.
- A user without the right to open Explore gets no link to it, because Grafana would show the home page.
