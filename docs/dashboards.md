# Dashboards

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
