# Dashboard fixtures

- `classic.json`: a classic dashboard with the parts that edits have to leave alone: rows, a collapsed row, a repeated
  and a library panel, a mixed data source, an expression, names of data sources from old versions, unknown fields.
- `api.json`: answers of Grafana 13.4.0 about one small dashboard, its folder and a library panel, by the name of the case.
  Accounts and moments are left out.
- `panels.json` holds exact classic and v2 output for the original panel types. The other built-in panels
  have creation and query checks in `src/tools/dashboard/create.test.ts`.

The samples of schema v2 are in `src/tools/dashboard/testDashboards.ts`, where the types of `@grafana/schema` check them.
