import { expect, test } from 'bun:test';
import { defaultDashboard, type Dashboard } from '@grafana/schema';
import type { PanelKind } from '@grafana/schema/apis/dashboard.grafana.app/v2';

import { findMismatch } from '../../agent/schema';
import { VISUALIZATIONS } from './description';
import { readDashboard } from './document';
import { applyEdits, createDashboard, SCHEMA_VERSION } from './edit';
import { COLUMNS, packRows } from './layout';
import { expectNoOverlap, GRID, readFixture, resolve, v2Sample } from './testDashboards';
import { DASHBOARD_SCHEMA, EDIT_SCHEMA } from '.';

interface Sample {
  description: { title: string; visualization: string };
  classic: object;
  v2: object;
}

const samples: Sample[] = readFixture('panels.json');

test.each(samples)('$description.visualization becomes exactly this panel in both formats', (sample) => {
  const { spec } = createDashboard({ title: 'Test', panels: [sample.description] }, resolve);
  expect(JSON.stringify(spec.panels)).toBe(JSON.stringify([sample.classic]));

  const empty = v2Sample({ kind: 'GridLayout', spec: { items: [] } });
  const elements = applyEdits({ format: 'v2', spec: { ...empty.spec, elements: {} } }, [add(sample)], resolve).spec
    .elements;
  expect(JSON.stringify(elements)).toBe(JSON.stringify({ 'panel-1': sample.v2 }));
});

const add = ({ description }: Sample) => ({ action: 'add_panel', panel: description });

const additional = [
  'geomap',
  'histogram',
  'status-history',
  'candlestick',
  'trend',
  'xychart',
  'nodeGraph',
  'flamegraph',
  'traces',
  'logstable',
  'canvas',
  'debug',
  'alertlist',
  'annolist',
  'dashlist',
  'news',
  'live',
] as const;

test('the samples cover every visualization, and the schemas accept them', () => {
  expect([...samples.map(({ description }) => description.visualization), ...additional]).toEqual<
    typeof VISUALIZATIONS
  >(VISUALIZATIONS);
  for (const sample of samples) {
    expect(findMismatch({ title: 'x', panels: [sample.description] }, DASHBOARD_SCHEMA)).toBeUndefined();
    expect(findMismatch(add(sample), EDIT_SCHEMA)).toBeUndefined();
  }
});

test.each(additional)('%s can be created and added in both dashboard formats', (visualization) => {
  const noQuery = ['alertlist', 'annolist', 'dashlist', 'news', 'live'].includes(visualization);
  const panel = {
    title: 'Example',
    visualization,
    ...(!noQuery && { datasource: 'pg', queries: [{ query: 'SELECT 41.7 AS latitude, 44.8 AS longitude' }] }),
  };
  const change = { action: 'add_panel', panel };
  expect(findMismatch(change, EDIT_SCHEMA)).toBeUndefined();
  const classic = createDashboard({ title: 'Test', panels: [panel] }, resolve);
  const v2 = applyEdits(v2Sample(GRID), [change], resolve);
  for (const doc of [classic, v2]) {
    const saved = readDashboard(doc).panels.find((p) => p.title === 'Example');
    expect(saved).toMatchObject({ visualization, description: expect.any(String) });
    expect(saved?.queries).toHaveLength(noQuery ? 0 : 1);
  }
  if (noQuery) {
    expect(classic.spec.panels).toEqual([expect.not.objectContaining({ targets: expect.anything() })]);
    expect(() =>
      applyEdits(
        classic,
        [{ action: 'update_panel', panel_id: 1, panel: { datasource: 'pg', queries: [{ query: 'select 1' }] } }],
        resolve
      )
    ).toThrow('has no data source');
  }
});

test('Geomap reads locations as columns and fits markers to the data', () => {
  const panel = { title: 'Sites', visualization: 'geomap', datasource: 'prom', queries: [{ query: 'sites' }] };
  expect(createDashboard({ title: 'Map', panels: [panel] }, resolve).spec.panels).toMatchObject([
    {
      type: 'geomap',
      targets: [{ format: 'table', instant: true, range: false }],
      options: { view: { id: 'fit' }, layers: [{ type: 'markers', location: { mode: 'auto' } }] },
    },
  ]);
});

test('Canvas can start without data', () => {
  expect(() =>
    createDashboard({ title: 'Layout', panels: [{ title: 'Floor plan', visualization: 'canvas' }] }, resolve)
  ).not.toThrow();
});

test('a new dashboard is complete classic JSON without id and uid', () => {
  const panel = { title: 'Up', visualization: 'stat', datasource: 'prom', queries: [{ query: 'up' }] };
  const { format, spec } = createDashboard({ title: 'New', panels: [panel] }, resolve);
  expect(format).toBe('classic');
  expect(Object.keys(spec)).toEqual(['title', 'tags', 'schemaVersion', 'time', 'templating', 'panels']);
  expect(spec).toMatchObject({ title: 'New', time: { from: 'now-6h', to: 'now' } });
  expect(SCHEMA_VERSION).toBe((defaultDashboard as Dashboard).schemaVersion);
  expect(createDashboard({ title: 'New', panels: [panel] }, resolve, 'my-uid').spec.uid).toBe('my-uid');
});

test('a new v2 panel has the type of the published schema', () => {
  const panel = { title: 'Up', visualization: 'table', datasource: 'pg', queries: [{ query: 'SELECT 1' }] };
  const { elements } = applyEdits(v2Sample(GRID), [{ action: 'add_panel', panel }], resolve).spec;
  const expected: PanelKind = {
    kind: 'Panel',
    spec: {
      id: 7,
      title: 'Up',
      description: 'Shows the result of the query.',
      links: [],
      data: {
        kind: 'QueryGroup',
        spec: {
          queries: [
            {
              kind: 'PanelQuery',
              spec: {
                refId: 'A',
                hidden: false,
                query: {
                  kind: 'DataQuery',
                  group: 'grafana-postgresql-datasource',
                  version: 'v0',
                  datasource: { name: 'pg' },
                  spec: { rawSql: 'SELECT 1', rawQuery: true, editorMode: 'code', format: 'table' },
                },
              },
            },
          ],
          transformations: [],
          queryOptions: {},
        },
      },
      vizConfig: {
        kind: 'VizConfig',
        group: 'table',
        version: '13.4.0',
        spec: { options: { showHeader: true }, fieldConfig: { defaults: {}, overrides: [] } },
      },
    },
  };
  expect(elements).toHaveProperty('panel-7', expected);
});

test('several queries, also from several data sources', () => {
  const panel = {
    title: 'Both',
    visualization: 'timeseries',
    datasource: 'prom',
    queries: [
      { query: 'up' },
      { ref_id: 'A', query: 'down', hidden: true },
      { query: 'SELECT now() AS time, 1', datasource: 'my' },
    ],
  };
  const [built] = createDashboard({ title: 'x', panels: [panel] }, resolve).spec.panels as object[];
  expect(built).toMatchObject({
    datasource: { type: 'mixed', uid: '-- Mixed --' },
    targets: [
      { refId: 'B', expr: 'up', datasource: { uid: 'prom', type: 'prometheus' } },
      { refId: 'A', expr: 'down', hide: true, datasource: { uid: 'prom', type: 'prometheus' } },
      {
        refId: 'C',
        rawSql: 'SELECT now() AS time, 1',
        format: 'time_series',
        datasource: { uid: 'my', type: 'mysql' },
      },
    ],
  });
});

test('the layout has full rows without overlap, whatever the panels are', () => {
  const sizes = ['quarter', 'third', 'half', 'full'];
  for (let count = 1; count <= 40; count++) {
    const panels = Array.from({ length: count }, (_, i) => ({
      ...samples[(i * 7 + count) % samples.length].description,
      ...(count % 3 === 0 && { size: sizes[(i * i + count) % sizes.length] }),
    }));
    const boxes = readDashboard(createDashboard({ title: 'x', panels }, resolve)).panels.map(({ box }) => box!);
    expect(boxes).toHaveLength(count);
    expectNoOverlap(boxes);
    if (count % 3 !== 0) {
      const widths = new Map<number, number>();
      boxes.forEach(({ y, width }) => widths.set(y, (widths.get(y) ?? 0) + width));
      expect([...widths.values()].every((width) => width === COLUMNS)).toBe(true);
    }
  }
});

test('a given size is kept, and the others fill the row', () => {
  const item = (width: number, isFixed: boolean) => ({ width, height: width, isFixed });
  expect(packRows([item(6, true), item(6, false), item(6, false)]).map(({ width }) => width)).toEqual([6, 9, 9]);
  expect(packRows([item(6, true), item(8, true)]).map(({ x, width, height }) => [x, width, height])).toEqual([
    [0, 6, 8],
    [6, 8, 8],
  ]);
  expect(packRows([])).toEqual([]);
});

const good = { title: 'x', visualization: 'timeseries', datasource: 'prom', queries: [{ query: 'up' }] };

test.each<[string, object, string]>([
  ['an unknown field', { colour: 'red' }, 'dashboard.panels[0].colour is not a known property. Fields of dashboard: '],
  [
    'a wrong visualization',
    { visualization: 'graph' },
    'dashboard.panels[0].visualization must be one of ["timeseries"',
  ],
  ['a wrong type', { min: '0' }, 'dashboard.panels[0].min must be of type number'],
  ['no queries', { queries: [] }, 'Panel 1: A timeseries panel needs queries with one or more entries.'],
  [
    'an unknown data source',
    { datasource: 'Main' },
    'There is no data source with the uid "Main". Send a uid from list_datasources.',
  ],
  ['no data source', { datasource: undefined }, 'A query has no data source. Send datasource with a uid'],
  ['an empty query', { queries: [{ query: ' ' }] }, 'A query is empty. Write the complete query text.'],
  ['a query without text', { queries: [{}] }, 'A query is empty. Send query for the data source type "prometheus".'],
  [
    'an object for a text type',
    { queries: [{ query_object: { expr: 'up' } }] },
    'query_object does not work for the data source type "prometheus". Send query as text.',
  ],
  [
    'a text for another type',
    { datasource: 'test' },
    'query does not work for the data source type "grafana-testdata-datasource". Send query_object',
  ],
  [
    'an object with nothing but own fields',
    { datasource: 'test', queries: [{ query_object: { RefId: 'A' } }] },
    'A query is empty. Send query_object',
  ],
  [
    'a series name for SQL',
    { datasource: 'pg', queries: [{ query: 'SELECT 1', series_name: 'x' }] },
    'series_name works only with Prometheus and Loki',
  ],
  [
    'a wrong ref_id',
    { queries: [{ query: 'up', ref_id: 'my query' }] },
    '"my query" is not a ref_id. Use a letter such as A.',
  ],
  [
    'a ref_id twice',
    {
      queries: [
        { query: 'up', ref_id: 'A' },
        { query: 'up', ref_id: 'A' },
      ],
    },
    'There are several queries with the ref_id "A".',
  ],
  [
    'an unknown unit',
    { unit: 'seconds' },
    'unit is not a Grafana unit id: "seconds". Examples: s, ms, percent (0 to 100)',
  ],
  [
    'a setting without effect',
    { visualization: 'stat', stacking: 'normal' },
    'stacking has no effect on a panel of type "stat". Leave it out. It works with: timeseries, barchart.',
  ],
  ['no thresholds', { thresholds: [] }, 'thresholds is empty.'],
  [
    'thresholds in a wrong order',
    {
      thresholds: [
        { value: 9, color: 'red' },
        { value: 1, color: 'green' },
      ],
    },
    'thresholds must go from the lowest value to the highest',
  ],
  ['two base colors', { thresholds: [{ color: 'red' }, { color: 'green' }] }, 'only the first one can have no value'],
  ['a text panel without text', { visualization: 'text', queries: undefined }, 'A text panel needs text.'],
  [
    'a text panel with queries',
    { visualization: 'text', text: 'x' },
    'A text panel has no data source and no queries. Send only text.',
  ],
  ['an update field', { clear: ['unit'] }, 'dashboard.panels[0].clear is not a known property'],
])('%s is refused with a way to repair it', (_, change, message) => {
  // undefined stands for a field that the model left out
  const panel = JSON.parse(JSON.stringify({ ...good, ...change }));
  expect(() => createDashboard({ title: 'x', panels: [panel] }, resolve)).toThrow(message);
});

test.each<[object, string]>([
  [{ panels: [] }, 'dashboard.title is required. Fields of dashboard: title, description, tags, time_from'],
  [{ title: ' ', panels: [] }, 'title is empty. Write a title.'],
  [
    { title: 'x', panels: [], time_from: '6 hours ago' },
    'time_from is not a time: "6 hours ago". Use for example now-6h',
  ],
  [{ title: 'x', panels: [], time_to: '1700000000000' }, 'time_to is not a time'],
])('a wrong dashboard %j is refused', (description, message) => {
  expect(() => createDashboard(description, resolve)).toThrow(message);
});

test.each(['suffix:req', 'si:mF', 'none', 'currencyEUR'])('the unit %s is accepted', (unit) => {
  expect(() => createDashboard({ title: 'x', panels: [{ ...good, unit }] }, resolve)).not.toThrow();
});
