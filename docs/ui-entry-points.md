# UI entry points open to the plugin

Which places in Grafana's interface show something from a plugin whose id is not on core's own lists.

Measured on 2026-12-11 on `grafana/grafana:13.4.0` in the lab of this repository: unsigned plugin, production mode,
admin user, headless Chrome, 1440x900. "Gate" explains a result and comes from reading the 13.4.0 source, not from a
measurement. Sections that differ from this setup say so.

## Conclusions

1. Core has no extension point for a top bar button or a docked panel that is open to our id. The plugin mounts its own
   React root, and this works: the button and the panel stay on every page that was checked and survive client-side
   navigation.
2. Links are enough to open the panel from the command palette, the dashboard panel menu, the dashboard sidebar and
   the Explore toolbar.
3. The dashboard mutation API is closed to our id by default. An administrator can open it with one setting. Even then
   our own React root does not get it: a component that core renders has to take it and hand it over.
4. A resource route streams to the browser chunk by chunk, and the backend sees when the browser gives up.

## Extension points

Every point was tried with a link and a component registered by the lab plugin `shassist-extension-probe-app`
(`lab/extension-probe`). The four points the product uses were also checked with the product's own link, and each of them opened the panel.

### Render

| Extension point                       | Kind      | What shows up                                                        | Gate                                                     | Screenshot                         |
| ------------------------------------- | --------- | -------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------- |
| `grafana/commandpalette/action`       | link      | Entry in the group "Extensions"; choosing it opens the panel         | none                                                     | [palette](img/command-palette.png) |
| `grafana/dashboard/panel/menu`        | link      | Entry in the submenu "Extensions"                                    | 3 links per plugin; hidden while the dashboard is edited | [panel menu](img/panel-menu.png)   |
| `grafana/dashboard/sidebar/v1`        | link      | Icon button in the dashboard's right rail, in view and edit mode     | 1 link per plugin                                        | [rail](img/panel-dark.png)         |
| `grafana/explore/toolbar/action`      | link      | Entry in the "Add" menu                                              | 3 links per plugin                                       | [Explore](img/explore-toolbar.png) |
| `grafana/query-editor-row/actions/v1` | component | Dashed box in the query row, in Explore and in the panel editor      | 1 component per plugin                                   | [Explore](img/explore-toolbar.png) |
| `grafana/alerting/home`               | component | Card on the Alerting start page                                      | 1 component per plugin                                   | [Alerting](img/alerting-home.png)  |
| `grafana/user/profile/tab`            | component | Tab on the profile page                                              | none                                                     | [profile](img/profile-tab.png)     |
| App page and navigation entry         | page      | `/a/<id>`, listed under "More apps" and in the palette under "Pages" | none                                                     | [palette](img/command-palette.png) |

### Render only under a condition

| Extension point                        | Kind      | Condition                                                                                                                                                                                | Screenshot                                                                               |
| -------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `grafana/alerting/alertingrule/action` | link      | Only on rules that carry the label `__grafana_origin: plugin/<our id>`. On any other rule the link is missing                                                                            | [own rule](img/alert-rule-of-the-plugin.png), [other rule](img/alert-rule-of-others.png) |
| `grafana/dashboard/controls/v1`        | component | The experimental flag `grafana.dashboardQuestions` is on (off by default) and the dashboard has a saved question with text. Measured with `GF_FEATURE_TOGGLES_ENABLE` and a v2 dashboard | [controls](img/dashboard-controls.png)                                                   |

`grafana/alerting/recordingrule/action` goes through the same origin check in the source. It was not measured, because
the lab has no recording rule.

### Do not render

| Extension point                                    | Gate                                                                                               | Screenshot                               |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `grafana/dashboard/empty`                          | one setup guide plugin                                                                             | [new dashboard](img/dashboard-empty.png) |
| `grafana/homepage/extra/v1`                        | one setup guide plugin                                                                             | [home](img/home.png)                     |
| `grafana/homepage/assistant/v1`                    | the official assistant id                                                                          | [home](img/home.png)                     |
| `grafana/megamenu/action`                          | one setup guide plugin                                                                             | [home](img/home.png)                     |
| `grafana/megamenu/section/v0-alpha`                | the official assistant id                                                                          | [home](img/home.png)                     |
| `grafana/singletopbar/action`                      | one setup guide plugin                                                                             | [home](img/home.png)                     |
| `grafana/singletopbar/nav-right-button/v1`         | one setup guide plugin                                                                             | [home](img/home.png)                     |
| `grafana/app/chrome/v1`                            | one setup guide plugin                                                                             | [home](img/home.png)                     |
| `grafana/page-canvas/v0-alpha`                     | the official assistant id                                                                          | [home](img/home.png)                     |
| `grafana/extension-sidebar/v0-alpha`               | fixed list of six plugin ids. Core's open and toggle events for our component had no effect either | [home](img/home.png)                     |
| `grafana/user/profile/menu/v1`                     | one setup guide plugin                                                                             | [profile menu](img/profile-menu.png)     |
| `grafana/admin/user-list/tab/v1`                   | one setup guide plugin                                                                             | [users](img/user-list.png)               |
| `grafana/datasources/config`                       | fixed list of plugin ids                                                                           | [data source](img/data-source.png)       |
| `grafana/datasources/config/actions`, `.../status` | fixed list of Grafana plugins                                                                      | [data source](img/data-source.png)       |
| `grafana/alerting/alertingrule/queryeditor`        | fixed list of drilldown apps                                                                       | [rule editor](img/rule-editor.png)       |
| `grafana/alerting/instance/action`                 | declared in the API, but nothing in core uses it                                                   | none                                     |

The ids are constants in core, so configuration does not open these points.

### Practical consequence

An "ask about this alert" action cannot sit in the menu of ordinary alert rules. The closest open places are the
palette, the Alerting start page and our own panel, which can read the current page from the URL.

## Dashboard mutation API

`useRestrictedGrafanaApis().dashboardMutationAPI` edits the open dashboard in place. Core gives it only to the plugin
ids in this setting, and the default value is the official assistant id:

```ini
[plugins.restricted_apis_allowlist]
dashboardMutationAPI = <our id>
```

The environment form is `GF_PLUGINS_RESTRICTED_APIS_ALLOWLIST_DASHBOARDMUTATIONAPI`. The value is a list of ids
separated by commas or spaces and replaces the default, so ids that still need the API must be listed again. Found in
`conf/defaults.ini` and `pkg/setting/setting_plugins.go` of 13.4.0.

| Where the hook is called                  | Id in the setting | Id not in the setting |
| ----------------------------------------- | ----------------- | --------------------- |
| Component on an extension point           | available         | not available         |
| Our app page                              | available         | not available         |
| Modal opened from a link with `openModal` | available         | not measured          |
| Our own React root (button and panel)     | **not available** | not measured          |

The object keeps working after the component that received it is gone. With an object taken on the Alerting start page,
`GET_DASHBOARD_INFO` succeeded on a dashboard that was opened later, and `getAvailableCommands()` listed 38 commands,
among them `ADD_PANEL`, `GET_SPEC` and `APPLY_SPEC`. No command that changes a dashboard was run.

So the panel needs a bridge, and no open component point is rendered on every dashboard. Two options for the unit that
edits dashboards:

- take the object in a modal that a link opens, for example a confirmation "Apply to the dashboard";
- save through the dashboard HTTP API, which needs no setting but works on the saved dashboard and not on unsaved
  edits.

## Own button and panel

![Panel next to a dashboard](img/panel-dark.png)

| Check                                             | Result                                                                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Opening narrows the page                          | Page ends at 1040 px of 1440, the panel takes the rest, no horizontal page scroll                                                                |
| Client-side navigation with the panel open        | 14 pages: home, dashboards, Explore, alerting, data sources, users, profile, app pages. Button and panel stayed, no reload                       |
| Dashboard edit mode, panel editor, inspect drawer | The panel stays; the drawer covers it and gives it back                                                                                          |
| Kiosk mode and `/d-solo/`                         | No button and no panel; both return after leaving kiosk mode                                                                                     |
| Login page                                        | Nothing is mounted                                                                                                                               |
| Top bar rebuilt without the button group          | After 3 s a [floating button](img/floating-button.png) opens the same panel                                                                      |
| [Light theme](img/panel-light.png) and dark theme | Both, including a switch without a reload                                                                                                        |
| Keyboard                                          | Tab reaches the button; Enter and Space open the panel and move the focus into it; Escape or the close button closes it and gives the focus back |
| axe-core on the button and the panel              | 0 violations                                                                                                                                     |
| Width below 544 px                                | The panel covers the page                                                                                                                        |
| Grafana 13.3.3 and 13.2.2                         | Same build: button, panel and narrowing work on a dashboard and in Explore. Nothing else was checked there                                       |

### Limits

- **Core markup.** The button depends on the structure of `.main-view > header`, and the narrowing depends on
  `#pageContent`. Neither is a public contract. If the first changes, the floating button appears. If the second changes,
  the panel covers part of the page instead of narrowing it.
- **No core contexts.** The own root has no extension registry, plugin context or restricted APIs. Hooks such as
  `usePluginComponents` throw there. The theme is passed in by hand.
- **Media queries see the window, not the page.** On 1440 px the open panel leaves 720 px next to a docked menu, and
  dense pages such as the panel editor become tight.
- **Anonymous access.** Visitors who are not signed in get no button, panel or extension links. This is our choice, not a
  limit of Grafana.
- **Two sidebars.** If a plugin from core's fixed list opens the extension sidebar, it uses the same place as our panel.
  This was read from the source and not measured, because the lab has no such plugin.

## Streaming

`/api/plugins/<id>/resources/v1/stream-probe` writes five server-sent events one second apart and flushes after each.
Read in the browser with `fetch` and `response.body.getReader()`, time since the request in ms:

| Method | Chunk 1 | Chunk 2 | Chunk 3 | Chunk 4 | Chunk 5 | End  |
| ------ | ------- | ------- | ------- | ------- | ------- | ---- |
| GET    | 106     | 1104    | 2105    | 3104    | 4106    | 4106 |
| POST   | 7       | 1008    | 2008    | 3007    | 4008    | 4008 |

Each chunk arrived 0 to 3 ms after the backend wrote it. The response has no `Content-Encoding`.

- The handler must call `Flush` after every event; without it the plugin SDK keeps the body until the handler returns.
- When the browser aborted the request after the second chunk, the request context in the backend was cancelled at once
  and Grafana logged status 499. The chat can stop a model call this way.
- This is the direct path from the browser to Grafana. A reverse proxy in front of Grafana can still buffer the
  response.

The route exists only for this measurement and goes away when the chat route replaces it.

## Repeat the measurements

```sh
bun run build && bun run build:backend
bun run lab up -d --wait
```

Open <http://127.0.0.1:13310> and sign in as `admin` / `admin`. The probe plugin marks its places with "Extension
probe" and with dashed boxes that list the restricted APIs they get. `LAB_MUTATION_API_PLUGINS=none` shows the result
without the setting, `GRAFANA_VERSION` picks another release.

The dashboard controls row needs a setup that the lab does not contain: `GF_FEATURE_TOGGLES_ENABLE` set to
`grafana.dashboardQuestions` on the container, and a dashboard created through the `dashboard.grafana.app/v2` API with
`spec.prompts` set to `[{ "title": "...", "text": "..." }]`.
