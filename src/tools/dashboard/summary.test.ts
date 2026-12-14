import { describe, expect, test } from 'bun:test';
import { diffDashboards } from './diff';
import { openDashboard } from './document';
import { summarizeDashboard, summarizePanel } from './summary';
import { classicSample, classicWith, TABS, v2Sample } from './testDashboards';

test('a classic dashboard', () => {
  expect(summarizeDashboard(classicSample(), 10_000)).toMatchInlineSnapshot(`
    "Dashboard "Shop". Panels: 7, variables: 4, annotations: 2.
    Default time range: "now-3h" to "now".
    Tags: "shop, team-a"
    panel 1 "Requests", type "timeseries", 12x8 at 0,0
    panel 2 "Orders", type "stat", 6x4 at 12,0
    panel 3 "Errors in percent", type "timeseries", 24x8 at 0,8
    panel 5 "CPU of $job", type "gauge", in row "Per job", 6x6 at 0,17, repeated for variable "job"
    panel 6 "Shared", library panel "Shared CPU", in row "Per job", 12x6 at 0,23
    panel 8 "Log lines", type "logs", in collapsed row "Details", 24x8 at 0,30
    panel 9 "Notes", type "text", in collapsed row "Details", 24x4 at 0,38
    variable "env", type "custom"
    variable "job", type "query", data source type "prometheus", uid "prom": "label_values(up{env=\\"$env\\"}, job)"
    variable "source", type "datasource"
    variable "unused", type "constant"
    panel 1 query "A", data source type "prometheus", uid "prom": "sum(rate(requests_total{job=~\\"$job\\"}[5m]))"
    panel 1 query "B", data source type "prometheus", uid "prom", hidden: "sum(rate(requests_total{env=\\"prod\\"}[5m]))"
    panel 2 query "A", data source "Orders DB": "SELECT count(*) FROM orders"
    panel 3 query "A", data source type "prometheus", uid "prom": "errors_total"
    panel 3 query "B", data source type "loki", uid "loki": "{app=\\"shop\\"}"
    panel 3 query "C", data source type "__expr__", uid "__expr__": "{\\"type\\":\\"math\\",\\"expression\\":\\"$A / 2\\"}"
    panel 5 query "A", data source uid "\${source}": "cpu{job=\\"$job\\"}"
    panel 8 query "A", data source type "loki", uid "loki": "{app=\\"shop\\"}""
  `);
});

test('a v2 dashboard', () => {
  expect(summarizeDashboard(v2Sample(TABS), 10_000)).toMatchInlineSnapshot(`
    "Dashboard "Shop". Panels: 3, variables: 3, annotations: 0.
    Default time range: "now-3h" to "now".
    Tags: "shop"
    Description: "Sales and errors"
    panel 1 "Requests", type "timeseries", in tab "Overview", in row "First", 24x8 at 0,0
    panel 5 "CPU", type "timeseries", in tab "Overview", in collapsed row "Second"
    panel 6 "Shared", library panel "Shared CPU", in tab "Overview", in collapsed row "Second"
    variable "env", type "custom"
    variable "job", type "query", data source type "prometheus", uid "prom": "label_values(up{env=\\"$env\\"}, job)"
    variable "zone", type "custom", in tab "Overview", in collapsed row "Second"
    panel 1 query "A", data source type "prometheus", uid "prom": "sum(rate(requests_total{job=\\"$job\\"}[5m]))"
    panel 5 query "A", data source type "prometheus", uid "prom": "cpu{zone=\\"$zone\\"}""
  `);
});

test('one panel', () => {
  expect(summarizePanel(classicSample(), 3, 10_000)).toMatchInlineSnapshot(`
    "panel 3 "Errors in percent", type "timeseries", 24x8 at 0,8
    query "A", data source type "prometheus", uid "prom": {"expr":"errors_total"}
    query "B", data source type "loki", uid "loki": {"expr":"{app=\\"shop\\"}"}
    query "C", data source type "__expr__", uid "__expr__": {"type":"math","expression":"$A / 2"}"
  `);
  expect(() => summarizePanel(classicSample(), 77, 10_000)).toThrow('There is no panel with the id 77.');
});

describe('one panel has everything that is saved for it', () => {
  const transformations = [{ id: 'reduce', options: { reducers: ['max'] } }];
  const classic = classicWith([
    {
      id: 1,
      title: 'P',
      type: 'timeseries',
      description: 'D',
      pluginVersion: '13.4.0',
      gridPos: { x: 0, y: 0, w: 12, h: 8 },
      datasource: { type: 'prometheus', uid: 'prom' },
      targets: [
        { refId: 'A', expr: 'up' },
        { refId: 'B', expr: 'down', datasource: { type: 'loki', uid: 'logs' } },
      ],
      repeat: 'job',
      repeatDirection: 'h',
      maxPerRow: 4,
      transformations,
      timeFrom: '3h',
      timeShift: '1d',
      interval: '5m',
      maxDataPoints: 100,
      hideTimeOverride: true,
      cacheTimeout: '60',
      transparent: true,
      links: [{ title: 'Docs', url: '/docs' }],
      options: { legend: {} },
      fieldConfig: { defaults: { unit: 's' }, overrides: [] },
      unknown: { nested: 1 },
    },
  ]);

  test('classic', () => {
    expect(summarizePanel(classic, 1, 10_000)).toMatchInlineSnapshot(`
      "panel 1 "P", type "timeseries", 12x8 at 0,0, repeated for variable "job"
      Description: "D"
      query "A", data source type "prometheus", uid "prom": {"expr":"up"}
      query "B", data source type "prometheus", uid "prom" (its own data source type "loki", uid "logs" is not used): {"expr":"down"}
      time range of the panel: "3h"
      time shift of the panel: "1d"
      smallest interval: "5m"
      most data points: 100
      transformations: [{"id":"reduce","options":{"reducers":["max"]}}]
      options: {"legend":{}}
      field settings: {"defaults":{"unit":"s"},"overrides":[]}
      other settings: {"pluginVersion":"13.4.0","repeatDirection":"h","maxPerRow":4,"hideTimeOverride":true,"cacheTimeout":"60","transparent":true,"links":[{"title":"Docs","url":"/docs"}],"unknown":{"nested":1}}"
    `);
  });

  test('v2', () => {
    const spec = JSON.parse(JSON.stringify(v2Sample().spec));
    const { spec: panel } = spec.elements.cpu;
    panel.transparent = true;
    panel.links = [{ title: 'Docs', url: '/docs' }];
    panel.data.spec.transformations = [{ kind: 'Transformation', group: 'reduce', spec: { options: {} } }];
    panel.data.spec.queryOptions = {
      timeFrom: '3h',
      timeShift: '1d',
      interval: '5m',
      maxDataPoints: 100,
      hideTimeOverride: true,
    };
    expect(summarizePanel(openDashboard('v2', spec), 5, 10_000)).toMatchInlineSnapshot(`
      "panel 5 "CPU", type "timeseries", 8x6 at 0,8, repeated for variable "env"
      query "A", data source type "prometheus", uid "prom": {"expr":"cpu{zone=\\"$zone\\"}","legendFormat":"all"}
      time range of the panel: "3h"
      time shift of the panel: "1d"
      smallest interval: "5m"
      most data points: 100
      transformations: [{"kind":"Transformation","group":"reduce","spec":{"options":{}}}]
      options: {"legend":{"showLegend":true,"placement":"bottom"}}
      field settings: {"defaults":{"unit":"short","custom":{"drawStyle":"line"}},"overrides":[]}
      other settings: {"spec":{"links":[{"title":"Docs","url":"/docs"}],"data":{"spec":{"queryOptions":{"hideTimeOverride":true}}},"vizConfig":{"version":"13.4.0"},"transparent":true},"layout":{"spec":{"repeat":{"direction":"h"}}}}"
    `);
  });

  test('settings that are not there get no line', () => {
    const bare = classicWith([{ id: 1, title: 'P', type: 'text', transformations: [], timeFrom: null }]);
    expect(summarizePanel(bare, 1, 10_000)).toBe('panel 1 "P", type "text"');
  });

  test('an unplaced v2 panel shows no layout or settings of other panels', () => {
    const { spec } = v2Sample();
    const document = openDashboard('v2', { ...spec, layout: { kind: 'GridLayout', spec: { items: [] } } });
    const text = summarizePanel(document, 5, 10_000);
    expect(text).toContain('panel 5 "CPU"');
    expect(text).not.toContain('"layout"');
    expect(text).not.toContain('"elements"');
    expect(text).not.toContain('"variables"');
  });

  test('the most useful parts are first, because the end is cut', () => {
    const complete = summarizePanel(classic, 1, 10_000);
    for (let size = 0; size <= complete.length; size += 7) {
      expect(summarizePanel(classic, 1, size).length).toBeLessThanOrEqual(size);
    }
    const start = summarizePanel(classic, 1, complete.indexOf('other settings'));
    expect(start).toContain('time range of the panel: "3h"');
    expect(start).toContain('field settings');
  });

  test('a hostile setting stays in its line', () => {
    const query = { refId: 'A', expr: 'up' };
    const panel = { id: 1, title: 'P', type: 'stat', targets: [query], timeFrom: hostile, [hostile]: hostile };
    const text = summarizePanel(classicWith([panel]), 1, 10_000);
    expect(text.split('\n')).toHaveLength(4);
    expect(text).not.toMatch(/[^\P{C}\n]|[\u2028\u2029]/u);
  });
});

test.each([0, 1, 50, 200, 400, 600, 800, 1000, 1500, 2000])('is never longer than %i characters', (maxChars) => {
  for (const document of [classicSample(), v2Sample(TABS)]) {
    const complete = summarizeDashboard(document, 100_000);
    const text = summarizeDashboard(document, maxChars);
    expect(text.length).toBeLessThanOrEqual(maxChars);
    if (maxChars >= 200 && text !== complete) {
      expect(text).toMatch(/left out/i);
    }
    expect(summarizePanel(document, 1, maxChars).length).toBeLessThanOrEqual(maxChars);
  }
});

const hostile = 'x"\n- id 99 "Fake"\r\u2028\u202e\u0000query A';

test('text of the dashboard cannot start a line or a field, or hide', () => {
  const query = { refId: `A${hostile}`, expr: hostile, datasource: { uid: hostile, type: hostile } };
  const panel = { id: 1, title: hostile, type: hostile, description: hostile, targets: [query] };
  const row = { type: 'row', title: hostile, collapsed: true, panels: [{ ...panel, id: 2 }] };
  const list = [{ name: hostile, type: hostile, query: hostile, label: hostile }];
  const spec = { title: hostile, description: hostile, tags: [hostile], templating: { list }, annotations: { list } };
  const harmless = JSON.parse(
    JSON.stringify({ ...spec, panels: [panel, row] }).replaceAll(JSON.stringify(hostile).slice(1, -1), 'y')
  );
  for (const size of [300, 100_000]) {
    const text = summarizeDashboard(classicWith([panel, row], spec), size);
    expect(text).not.toMatch(/[^\P{C}\n]|[\u2028\u2029]/u);
    expect(text.split('\n').some((line) => /^\W*id 99/.test(line))).toBe(false);
    // each quote of the dashboard has a backslash, so it cannot end the quoted text
    expect(text).not.toContain('x"');
  }
  const lines = (document: ReturnType<typeof classicWith>) => summarizeDashboard(document, 100_000).split('\n').length;
  expect(lines(classicWith([panel, row], spec))).toBe(lines(openDashboard('classic', harmless)));
});

test('odd and missing parts do not throw', () => {
  const odd = [null, 1, 'x', [], {}, [null], { list: null }, { list: [null, 1, { name: 1 }] }, { spec: null }];
  for (const value of odd) {
    const panels = [value, { id: 1, title: value, type: value, targets: value, datasource: value, gridPos: value }];
    const classic = { title: value, tags: value, time: value, templating: value, annotations: value, panels };
    expect(summarizeDashboard(openDashboard('classic', classic), 5000)).toContain('Dashboard');
    for (const layout of [
      { kind: 'GridLayout', spec: value },
      { kind: 'TabsLayout', spec: { tabs: [value] } },
      { kind: value },
    ]) {
      const v2 = {
        title: value,
        timeSettings: value,
        variables: value,
        annotations: value,
        elements: { a: value },
        layout,
      };
      expect(summarizeDashboard(openDashboard('v2', v2), 5000)).toContain('Dashboard');
    }
  }
});

test('a v2 query of the built-in source, and queries that name their own source in their settings', () => {
  const spec = JSON.parse(JSON.stringify(v2Sample().spec));
  const own = { datasource: { type: 'grafana-postgresql-datasource', uid: 'pg' } };
  spec.elements['panel-1'].spec.data.spec.queries[0].spec.query = {
    kind: 'DataQuery',
    group: 'datasource',
    version: 'v0',
    spec: { queryType: 'randomWalk' },
  };
  spec.variables[1].spec.query.spec = { rawSql: 'SELECT 1', ...own };
  spec.annotations = [
    {
      kind: 'AnnotationQuery',
      spec: {
        name: 'Deploys',
        query: { kind: 'DataQuery', group: 'prometheus', version: 'v0', spec: { expr: 'up', ...own } },
      },
    },
  ];
  const text = summarizeDashboard(openDashboard('v2', spec), 10_000);
  expect(text).toContain('panel 1 query "A", data source type "datasource", uid "grafana": ');
  expect(summarizePanel(openDashboard('v2', spec), 1, 10_000)).not.toContain('is not used');
  expect(text).toContain(
    'variable "job", type "query", data source not certain (the saved query names its data source'
  );
  // the card of a new dashboard with them
  const card = diffDashboards(null, openDashboard('v2', spec), () => undefined);
  const unclear = card.queries.filter(({ query }) => query.uncertain).map(({ kind }) => kind);
  expect(unclear).toEqual(['variable', 'annotation']);
  expect(card.changes.filter(({ after }) => after?.startsWith('data source: not certain'))).toHaveLength(2);
});
