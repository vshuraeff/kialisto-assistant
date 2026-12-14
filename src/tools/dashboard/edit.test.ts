import { describe, expect, test } from 'bun:test';
import type { AutoGridLayoutKind, GridLayoutKind } from '@grafana/schema/apis/dashboard.grafana.app/v2';

import type { PanelDisplay } from '../../contracts';
import { pointLimits } from '../query/request';
import { describeDisplay, describeDroppedSettings } from './description';
import { diffDashboards } from './diff';
import { openDashboard, readDashboard, type DashboardDocument } from './document';
import { applyEdits } from './edit';
import { getIn, setIn, type JsonObject, type JsonPath } from './json';
import { summarizePanel } from './summary';
import {
  AUTO_GRID,
  classicSample,
  classicWith,
  expectNoOverlap,
  freeze,
  GRID,
  resolve,
  ROWS,
  TABS,
  v2Sample,
} from './testDashboards';

const edit = (document: DashboardDocument, ...edits: object[]) => applyEdits(document, edits, resolve);
const update = (panel_id: number, panel: object) => ({ action: 'update_panel', panel_id, panel });
const stat = { title: 'New', visualization: 'stat', datasource: 'prom', queries: [{ query: 'up' }] };
const add = (after_panel_id?: number, panel: object = stat) => ({
  action: 'add_panel',
  panel,
  ...(after_panel_id !== undefined && { after_panel_id }),
});
const text = (document: DashboardDocument) => JSON.stringify(document.spec);

test('switching panel 5 to Geomap preserves the query and layout and binds named coordinates', () => {
  const original = {
    id: 5,
    title: 'Cities',
    type: 'table',
    gridPos: { x: 0, y: 2, w: 12, h: 8 },
    datasource: { uid: 'pg', type: 'grafana-postgresql-datasource' },
    targets: [{ refId: 'A', rawSql: 'SELECT lat_deg, lon_deg FROM cities', format: 'table' }],
    options: { showHeader: true },
  };
  const doc = classicWith([original]);
  const map_coordinates = { latitude: 'lat_deg', longitude: 'lon_deg' };
  const result = edit(doc, update(5, { visualization: 'geomap', map_coordinates }));
  expect(result.spec.panels).toMatchObject([
    {
      ...original,
      type: 'geomap',
      options: { layers: [{ type: 'markers', location: { mode: 'coords', ...map_coordinates } }] },
    },
  ]);
  expect(getIn(result.spec, ['panels', 0, 'options', 'showHeader'])).toBeUndefined();
  expect(() => edit(doc, update(5, { map_coordinates }))).toThrow('has no effect');
  expect(() =>
    edit(doc, update(5, { visualization: 'geomap', map_coordinates: { latitude: 'x', longitude: 'x' } }))
  ).toThrow('distinct field names');
});

/** The edited document is the old one with exactly these values, compared as text so that the order of keys counts. */
function expectOnly(document: DashboardDocument, edits: object[], changes: Array<[JsonPath, unknown]>) {
  const expected = changes.reduce<unknown>((spec, [path, value]) => setIn(spec, path, value), document.spec);
  expect(text(edit(document, ...edits))).toBe(JSON.stringify(expected));
}

describe.each<[string, () => DashboardDocument, (path: JsonPath) => JsonPath, (path: JsonPath) => JsonPath]>([
  ['classic', classicSample, (path) => ['panels', 0, ...path], (path) => ['panels', 0, 'targets', 0, ...path]],
  [
    'v2',
    () => v2Sample(GRID),
    (path) =>
      path[0] === 'title' || path[0] === 'description'
        ? ['elements', 'panel-1', 'spec', ...path]
        : ['elements', 'panel-1', 'spec', 'vizConfig', 'spec', ...path],
    (path) => ['elements', 'panel-1', 'spec', 'data', 'spec', 'queries', 0, 'spec', 'query', 'spec', ...path],
  ],
])('%s', (format, sample, inPanel, inQuery) => {
  test('a setting changes alone', () => {
    const defaults = ['fieldConfig', 'defaults'];
    expectOnly(sample(), [update(1, { unit: 's' })], [[inPanel([...defaults, 'unit']), 's']]);
    expectOnly(
      sample(),
      [update(1, { title: 'A', description: 'B' })],
      [
        [inPanel(['title']), 'A'],
        [inPanel(['description']), 'B'],
      ]
    );
    expectOnly(
      sample(),
      [update(1, { stacking: 'percent' })],
      [[inPanel([...defaults, 'custom', 'stacking']), { group: 'A', mode: 'percent' }]]
    );
    expectOnly(sample(), [update(1, { legend: 'right' })], [[inPanel(['options', 'legend', 'placement']), 'right']]);
    expectOnly(sample(), [update(1, { legend: 'hidden' })], [[inPanel(['options', 'legend', 'showLegend']), false]]);
    expectOnly(
      sample(),
      [update(1, { threshold_style: 'area', thresholds: [{ value: 1, color: 'red' }] })],
      [
        [
          inPanel([...defaults, 'thresholds']),
          {
            mode: 'absolute',
            steps: [
              { color: 'green', value: null },
              { color: 'red', value: 1 },
            ],
          },
        ],
        [inPanel([...defaults, 'custom', 'thresholdsStyle', 'mode']), 'area'],
      ]
    );
  });

  test('a setting goes back to the default', () => {
    const changed = edit(sample(), update(1, { clear: ['unit'] }));
    expect(getIn(sample().spec, inPanel(['fieldConfig', 'defaults', 'unit']))).toBe('short');
    expect(getIn(changed.spec, inPanel(['fieldConfig', 'defaults']))).not.toHaveProperty('unit');
    expect(text(edit(changed, update(1, { clear: ['max', 'description'] })))).toBe(text(changed));
  });

  test('a query changes alone', () => {
    const queries = [{ ref_id: 'A', query: 'up' }];
    expectOnly(sample(), [update(1, { queries })], [[inQuery(['expr']), 'up']]);
    expectOnly(
      sample(),
      [update(1, { queries: [{ ref_id: 'A', series_name: '{{job}}' }] })],
      [[inQuery(['legendFormat']), '{{job}}']]
    );
  });

  test('the settings of the dashboard', () => {
    const time = format === 'classic' ? 'time' : 'timeSettings';
    const edits = [{ action: 'set_dashboard', title: 'T', description: 'D', tags: ['x'], time_from: 'now-1h' }];
    expectOnly(sample(), edits, [
      [['title'], 'T'],
      [['description'], 'D'],
      [['tags'], ['x']],
      [[time, 'from'], 'now-1h'],
    ]);
  });

  test('an update that names the present values changes nothing', () => {
    const same = update(1, {
      title: 'Requests',
      visualization: 'timeseries',
      unit: 'short',
      size: 'half',
      datasource: 'prom',
    });
    expect(text(edit(sample(), same))).toBe(text(sample()));
  });

  test('a panel is added at the end and removed again', () => {
    const added = edit(sample(), add());
    const { panels } = readDashboard(added);
    const highest = Math.max(...readDashboard(sample()).panels.map(({ id }) => id ?? 0));
    expect(panels.find(({ title }) => title === 'New')?.id).toBe(highest + 1);
    expect(text(edit(added, { action: 'remove_panel', panel_id: highest + 1 }))).toBe(text(sample()));
  });

  test('a library panel can only get another title and size', () => {
    const changed = edit(sample(), update(6, { title: 'Mine', size: 'quarter' }));
    expect(readDashboard(changed).panels.find(({ id }) => id === 6)).toMatchObject({
      title: 'Mine',
      box: { width: 6 },
      libraryPanel: { uid: 'lib-1', name: 'Shared CPU' },
    });
    expect(() => edit(sample(), update(6, { unit: 's' }))).toThrow(
      'Edit 1: Panel 6 is the library panel "Shared CPU". Its unit is shared with other dashboards'
    );
  });

  test('a new visualization keeps queries, title, size and what is common to both', () => {
    const changed = edit(sample(), update(1, { visualization: 'stat' }));
    const [before, after] = [sample(), changed].map((document) => readDashboard(document).panels[0]);
    expect({ ...after, visualization: 'timeseries' }).toEqual(before);
    expect(after.visualization).toBe('stat');
    expect(getIn(changed.spec, inPanel(['options']))).toEqual({
      reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
    });
    expect(getIn(changed.spec, inPanel(['fieldConfig', 'defaults']))).toEqual({ unit: 'short', custom: {} });
    const bars = edit(sample(), update(1, { visualization: 'barchart' }));
    expect(getIn(bars.spec, inPanel(['options', 'legend']))).toEqual(
      getIn(sample().spec, inPanel(['options', 'legend']))
    );
    expect(getIn(bars.spec, inPanel(['fieldConfig', 'defaults', 'custom']))).not.toHaveProperty('drawStyle');
  });

  test('variables of each type are added, changed and removed', () => {
    const variables = [
      { name: 'v1', type: 'query', datasource: 'prom', query: 'label_values(up, job)', label: 'One', multi: true },
      { name: 'v2', type: 'custom', values: ['a', 'b,c'], include_all: true },
      { name: 'v3', type: 'constant', value: 'x' },
      { name: 'v4', type: 'interval', values: ['1m', '1h'] },
      { name: 'v5', type: 'datasource', datasource_type: 'loki', regex: '/lab/' },
      { name: 'v6', type: 'query', datasource: 'pg', query: 'SELECT name FROM jobs' },
      { name: 'v7', type: 'query', datasource: 'tempo', query_object: { type: 1, label: 'service.name' } },
    ];
    const added = edit(sample(), ...variables.map((variable) => ({ action: 'add_variable', variable })));
    const all = readDashboard(added).variables.filter(({ name }) => /^v\d$/.test(name));
    expect(all.map(({ name, type }) => [name, type])).toEqual(variables.map(({ name, type }) => [name, type]));
    expect(all[0].query).toMatchObject({
      text: 'label_values(up, job)',
      datasource: { uid: 'prom', type: 'prometheus' },
    });
    expect(all[6].query?.settings).toEqual({ type: 1, label: 'service.name' });

    const base = format === 'classic' ? [] : ['spec'];
    const settings = (document: DashboardDocument, index: number) =>
      getIn(document.spec, [...all[index].path, ...base]);
    expect(settings(added, 1)).toMatchObject({
      query: 'a,b\\,c',
      current: { text: 'a', value: 'a' },
      includeAll: true,
    });

    const changed = edit(
      added,
      { action: 'update_variable', variable: { name: 'v2', values: ['z', 'a'] } },
      { action: 'update_variable', variable: { name: 'v3', value: 'y' } },
      { action: 'update_variable', variable: { name: 'v4', values: ['5m'] } },
      { action: 'update_variable', variable: { name: 'v6', query: 'SELECT 2', regex: 'x' } }
    );
    expect(settings(changed, 1)).toEqual({ ...(settings(added, 1) as object), query: 'z,a' });
    expect(settings(changed, 2)).toMatchObject({ query: 'y', current: { text: 'y', value: 'y' } });
    expect(settings(changed, 3)).toMatchObject({
      query: '5m',
      current: { text: '5m', value: '5m' },
      options: [{ text: '5m', value: '5m', selected: true }],
    });
    expect(settings(changed, 5)).toMatchObject({ regex: 'x', definition: 'SELECT 2' });

    const names = variables.map(({ name }) => ({ action: 'remove_variable', variable: { name } }));
    expect(text(edit(changed, ...names))).toBe(text(sample()));
  });

  test('the input is not changed, and odd parts do not break an edit', () => {
    const odd = JSON.parse('{"__proto__": {"a": 1}, "constructor": 2, "x": null}');
    const document = openDashboard(format as 'classic', freeze({ ...sample().spec, ['__proto__']: odd, odd }));
    const changed = edit(document, update(1, { unit: 's' }), add(), { action: 'set_dashboard', title: 'T' });
    expect(JSON.stringify(Object.getOwnPropertyDescriptor(changed.spec, '__proto__')?.value)).toBe(JSON.stringify(odd));
    expect(JSON.stringify(changed.spec.odd)).toBe(JSON.stringify(odd));
  });
});

test('a query of a classic panel follows the data source of the panel', () => {
  const changed = edit(classicSample(), update(1, { datasource: 'prom-2' }));
  const target = (document: DashboardDocument, index: number) => getIn(document.spec, ['panels', 0, 'targets', index]);
  const source = { type: 'prometheus', uid: 'prom-2' };
  expect(getIn(changed.spec, ['panels', 0, 'datasource'])).toEqual(source);
  expect(target(changed, 0)).toEqual({ ...(target(classicSample(), 0) as object), datasource: source });

  const mixed = edit(classicSample(), update(1, { queries: [{ ref_id: 'B', query: '{a="b"}', datasource: 'loki' }] }));
  expect(getIn(mixed.spec, ['panels', 0, 'datasource'])).toEqual({ type: 'mixed', uid: '-- Mixed --' });
  expect(target(mixed, 0)).toEqual(target(classicSample(), 0));
  expect(target(mixed, 1)).toMatchObject({ refId: 'B', expr: '{a="b"}', hide: true, datasource: { uid: 'loki' } });
});

test('a legacy name of a data source stays when only the query changes', () => {
  const sample = classicSample();
  expectOnly(
    sample,
    [update(2, { queries: [{ query: 'SELECT 2' }] })],
    [[['panels', 1, 'targets', 0, 'rawSql'], 'SELECT 2']]
  );
  const changed = edit(sample, update(2, { queries: [{ ref_id: 'B', query: 'up', datasource: 'prom' }] }));
  expect(getIn(changed.spec, ['panels', 1, 'targets'])).toMatchObject([
    { refId: 'A', datasource: 'Orders DB' },
    { refId: 'B', datasource: { uid: 'prom' } },
  ]);
});

test.each(['Orders DB', { uid: 'pg' }])(
  'another query leaves the data source %j of the panel as it is',
  (datasource) => {
    const targets = [{ refId: 'A', rawSql: 'SELECT 1' }];
    const document = classicWith([{ id: 1, type: 'table', datasource, targets }]);
    const changed = edit(document, update(1, { queries: [{ ref_id: 'B', query: 'SELECT 2' }] }));
    expect(getIn(changed.spec, ['panels', 0, 'datasource'])).toEqual(datasource);
    expect(getIn(changed.spec, ['panels', 0, 'targets'])).toEqual([
      targets[0],
      expect.objectContaining({ refId: 'B', rawSql: 'SELECT 2' }),
    ]);
  }
);

test('mixed panels and expressions keep every query that is not named', () => {
  const sample = classicSample();
  expectOnly(
    sample,
    [update(3, { queries: [{ ref_id: 'C', query_object: { expression: '$A * 2' } }] })],
    [[['panels', 2, 'targets', 2, 'expression'], '$A * 2']]
  );
  const removed = edit(sample, update(3, { remove_queries: ['B'] }));
  expect(readDashboard(removed).panels[2].queries.map(({ refId }) => refId)).toEqual(['A', 'C']);
});

test('a builder query turns into code, so that the editor does not write over it', () => {
  const target = { refId: 'A', rawSql: 'SELECT 1', rawQuery: false, editorMode: 'builder', sql: { columns: [] } };
  const document = classicWith([{ id: 1, type: 'table', datasource: { type: 'mysql', uid: 'my' }, targets: [target] }]);
  expect(
    getIn(edit(document, update(1, { queries: [{ query: 'SELECT 2' }] })).spec, ['panels', 0, 'targets', 0])
  ).toEqual({ ...target, rawSql: 'SELECT 2', rawQuery: true, editorMode: 'code' });
});

test('overrides lose only what belongs to the old visualization', () => {
  const changed = edit(classicSample(), update(1, { visualization: 'stat' }));
  expect(getIn(changed.spec, ['panels', 0, 'fieldConfig', 'overrides'])).toEqual([
    { matcher: { id: 'byName', options: 'a' }, properties: [{ id: 'unit', value: 's' }] },
  ]);
});

describe('the place of a new classic panel', () => {
  const place = (document: DashboardDocument, title = 'New') => {
    const { box, place: around } = readDashboard(document).panels.find((panel) => panel.title === title)!;
    return [box?.x, box?.y, ...around.map((row) => row.title)];
  };

  test('is beside the named panel when there is room, and nothing moves', () => {
    const changed = edit(classicSample(), add(2));
    expect(place(changed)).toEqual([18, 0]);
    expect(text(edit(changed, { action: 'remove_panel', panel_id: 10 }))).toBe(text(classicSample()));
  });

  test('is else on a new line, and what is below moves by its height', () => {
    const changed = edit(classicSample(), add(3));
    expect(place(changed)).toEqual([0, 16]);
    expect(place(changed, 'Requests')).toEqual([0, 0]);
    expect(place(changed, 'Shared')).toEqual([0, 28, 'Per job']);
    expect(getIn(changed.spec, ['panels', 4, 'gridPos', 'y'])).toBe(21);
    expect(readDashboard(changed).panels.map(({ title }) => title)).toEqual([
      ...['Requests', 'Orders', 'Errors in percent', 'New', 'CPU of $job', 'Shared', 'Log lines', 'Notes'],
    ]);
  });

  test('is inside a collapsed row when the named panel is there', () => {
    const changed = edit(classicSample(), add(8));
    expect(place(changed)).toEqual([0, 38, 'Details']);
    expect(place(changed, 'Notes')).toEqual([0, 43, 'Details']);
    expect(JSON.stringify((changed.spec.panels as object[]).slice(0, 6))).toBe(
      JSON.stringify((classicSample().spec.panels as object[]).slice(0, 6))
    );
  });

  test('is below a repeated panel, which can fill its lines', () => {
    expect(place(edit(classicSample(), add(5)))).toEqual([0, 23, 'Per job']);
  });

  test('keeps the order of several new panels', () => {
    const changed = edit(
      classicSample(),
      add(3, { ...stat, title: 'First' }),
      add(3, { ...stat, title: 'Second' }),
      add(undefined, { ...stat, title: 'Third' }),
      add(undefined, { ...stat, title: 'Fourth' })
    );
    expect(['First', 'Second', 'Third', 'Fourth'].map((title) => place(changed, title))).toEqual([
      [0, 16],
      [6, 16],
      [12, 28, 'Per job'],
      [18, 28, 'Per job'],
    ]);
  });
});

test.each<[string, () => DashboardDocument, number]>([
  [
    'a query that shows the data of another panel',
    () => {
      const datasource = { type: 'datasource', uid: '-- Dashboard --' };
      const targets = [{ refId: 'A', datasource, panelId: 2 }];
      return classicWith([
        { id: 1, title: 'A', type: 'stat', datasource, targets },
        { id: 2, title: 'B', type: 'stat' },
      ]);
    },
    2,
  ],
  [
    'a query of v2 that shows the data of another panel',
    () => {
      const datasource = { name: '-- Dashboard --' };
      const query = { kind: 'DataQuery', group: 'datasource', datasource, spec: { panelId: 6 } };
      const queries = [{ kind: 'PanelQuery', spec: { refId: 'A', hidden: false, query } }];
      const spec = setIn(v2Sample(GRID).spec, ['elements', 'cpu', 'spec', 'data', 'spec', 'queries'], queries);
      return openDashboard('v2', freeze(spec));
    },
    6,
  ],
  [
    'an annotation of some panels',
    () => {
      const list = [{ name: 'x', filter: { exclude: false, ids: [1, 2] } }];
      const panels = [1, 2].map((id) => ({ id, title: 'A', type: 'stat' }));
      return classicWith(panels, { annotations: { list } });
    },
    2,
  ],
  [
    'an annotation of v2',
    () => {
      const annotations = [{ kind: 'AnnotationQuery', spec: { name: 'x', filter: { exclude: true, ids: [6] } } }];
      return openDashboard('v2', freeze({ ...v2Sample(GRID).spec, annotations }));
    },
    6,
  ],
])('a new panel does not get the id of a removed one that is still named by %s', (_, document, removed) => {
  const changed = edit(document(), { action: 'remove_panel', panel_id: removed }, add());
  expect(readDashboard(changed).panels.find(({ title }) => title === 'New')?.id).toBe(removed + 1);
});

test('no panel overlaps after many random insertions and sizes', () => {
  const sizes = ['quarter', 'third', 'half', 'full'];
  for (let seed = 1; seed <= 30; seed++) {
    let document = classicWith([]);
    for (let step = 1; step <= 15; step++) {
      const size = sizes[(seed * step + 1) % 4];
      const visualization = step % 2 ? 'stat' : 'timeseries';
      const target = ((seed * step) % (step - 1 || 1)) + 1;
      document = edit(document, add(step > 1 && step % 3 ? target : undefined, { ...stat, visualization, size }));
      document = edit(document, update(((seed + step) % step) + 1, { size: sizes[(seed + step * step) % 4] }));
    }
    expectNoOverlap(readDashboard(document).panels.map(({ box }) => box!));
  }
});

test('a panel that grows over its neighbor gets a line of its own', () => {
  const box = (document: DashboardDocument, id: number) =>
    readDashboard(document).panels.find((panel) => panel.id === id)?.box;
  const left = edit(classicSample(), update(1, { size: 'full' }));
  expect(box(left, 1)).toEqual({ x: 0, y: 0, width: 24, height: 8 });
  expect(box(left, 2)).toEqual({ x: 12, y: 8, width: 6, height: 4 });
  const right = edit(classicSample(), update(2, { size: 'full' }));
  expect(box(right, 1)).toEqual({ x: 0, y: 0, width: 12, height: 8 });
  expect(box(right, 2)).toEqual({ x: 0, y: 8, width: 24, height: 4 });
  expect(box(right, 3)).toEqual({ x: 0, y: 12, width: 24, height: 8 });
});

describe('the place of a new v2 panel', () => {
  const reference = { kind: 'ElementReference', name: 'panel-7' };

  test('in a grid', () => {
    const [end, after] = [add(), add(1)].map((change) => edit(v2Sample(GRID), change));
    const items = (document: DashboardDocument) => getIn(document.spec, ['layout', 'spec', 'items']);
    expect(items(end)).toEqual([
      ...GRID.spec.items,
      { kind: 'GridLayoutItem', spec: { x: 12, y: 14, width: 6, height: 5, element: reference } },
    ]);
    const expected: GridLayoutKind['spec']['items'] = [...GRID.spec.items];
    expected.splice(1, 0, {
      kind: 'GridLayoutItem',
      spec: { x: 12, y: 0, width: 6, height: 5, element: { kind: 'ElementReference', name: 'panel-7' } },
    });
    expect(items(after)).toEqual(expected);
  });

  test('in an auto grid, without a size', () => {
    const changed = edit(v2Sample(AUTO_GRID), add(1), add());
    const names = (getIn(changed.spec, ['layout', 'spec', 'items']) as AutoGridLayoutKind['spec']['items']).map(
      ({ kind, spec }) => [kind, spec.element.name]
    );
    expect(names).toEqual(
      ['panel-1', 'panel-7', 'cpu', 'shared', 'panel-8'].map((name) => ['AutoGridLayoutItem', name])
    );
    expect(() => edit(v2Sample(AUTO_GRID), update(1, { size: 'full' }))).toThrow('size has no effect here');
  });

  test.each([
    ['rows, the last one that is open', ROWS, undefined, ['First']],
    ['rows, after a panel of another row', ROWS, 1, ['First']],
    ['tabs', TABS, undefined, ['Empty', 'New row']],
    ['tabs, after a panel in a row of a tab', TABS, 5, ['Overview', 'Second']],
    ['no tabs', { kind: 'TabsLayout' as const, spec: { tabs: [] } }, undefined, ['New tab']],
  ])('in %s', (_, layout, after, place) => {
    const changed = edit(v2Sample(layout), add(after));
    const panel = readDashboard(changed).panels.find(({ id }) => id === 7);
    expect(panel?.place.map(({ title }) => title)).toEqual(place);
    const others = (document: DashboardDocument) =>
      readDashboard(document).panels.filter(({ id, itemPath }) => id !== 7 && itemPath);
    expect(others(changed).map(({ id, place: around }) => [id, around])).toEqual(
      others(v2Sample(layout)).map(({ id, place: around }) => [id, around])
    );
  });

  test.each([
    ['a grid', GRID],
    ['an auto grid', AUTO_GRID],
    ['a row', ROWS],
    ['a row of a tab', TABS],
  ])('is not where %s still names an element that is gone', (_, layout) => {
    const left = JSON.parse(JSON.stringify(layout).replaceAll('"cpu"', '"panel-7"'));
    const changed = edit(v2Sample(left), add());
    expect(changed.spec.elements).not.toHaveProperty('panel-7');
    expect(changed.spec.elements).toHaveProperty('panel-7-new.spec.title', 'New');
    expect(
      JSON.stringify(changed.spec.layout)
        .match(/"panel-7[^"]*"/g)
        ?.sort()
    ).toEqual(['"panel-7"', '"panel-7-new"']);
  });

  test('a removed panel leaves no reference behind', () => {
    const changed = edit(v2Sample(TABS), { action: 'remove_panel', panel_id: 5 });
    expect(Object.keys(changed.spec.elements as object)).toEqual(['panel-1', 'shared']);
    expect(text(changed)).not.toContain('"cpu"');
  });

  test('an unknown layout is refused', () => {
    const document = openDashboard('v2', { ...v2Sample(GRID).spec, layout: { kind: 'Spiral', spec: {} } });
    expect(() => edit(document, add())).toThrow('This dashboard has a layout that cannot be changed here.');
    expect(() => edit(document, add(1))).toThrow('The layout does not show panel 1.');
  });
});

test.each<[object | object[], string]>([
  [[], 'edits must be a list with one or more changes.'],
  [{ action: 'move_panel' }, 'Edit 1: edit.action must be one of ["add_panel"'],
  [{ action: 'update_panel', panel: { unit: 's' } }, 'update_panel needs panel_id.'],
  [{ action: 'remove_panel', panel_id: 1, title: 'x' }, 'title does not belong to remove_panel. Its fields: panel_id.'],
  [{ action: 'set_dashboard' }, 'set_dashboard needs one or more of: title, description, tags, time_from, time_to.'],
  [{ action: 'add_panel', panel: { title: 'x' } }, 'panel.visualization is required. Fields of panel: title,'],
  [add(undefined, { ...stat, remove_queries: ['A'] }), 'panel.remove_queries is not a known property'],
  [
    update(1, { panel_id: 1, unit: 's' }),
    'panel.panel_id is not a known property. panel_id is a property of edit, not of edit.panel',
  ],
  // add_panel takes no panel_id, so the message must not send it beside the action
  [
    add(undefined, { ...stat, panel_id: 1 }),
    'panel.panel_id is not a known property. panel_id is a property of edit, not of edit.panel',
  ],
  [add(99), 'There is no panel with the id 99. Panels: 1 "Requests", 2 "Orders"'],
  [update(99, { unit: 's' }), 'There is no panel with the id 99.'],
  [update(4, { title: 'x' }), 'There is no panel with the id 4.'],
  [update(1, {}), 'panel is empty. Send the settings to change.'],
  [
    update(1, { queries: [{ query: 'up' }] }),
    'Give each query a ref_id: an existing one changes that query, a new letter adds a query. Queries of the panel: "A", "B".',
  ],
  [update(1, { remove_queries: ['Z'] }), 'There is no query "Z" to remove. Queries of the panel: "A", "B".'],
  [
    update(1, { datasource: 'loki' }),
    'Query "A" is written for the type "prometheus", and "loki" has the type "loki". Send the query again',
  ],
  [update(3, { datasource: 'prom' }), 'The queries of this panel read from several data sources.'],
  [update(9, { datasource: 'prom' }), 'A text panel has no data source and no queries.'],
  [update(9, { unit: 's' }), 'unit has no effect on a panel of type "text".'],
  [
    { action: 'add_variable', variable: { name: 'a b', type: 'constant', value: '1' } },
    '"a b" is not a variable name.',
  ],
  [
    { action: 'add_variable', variable: { name: 'env', type: 'constant', value: '1' } },
    'There is already a variable "env".',
  ],
  [{ action: 'add_variable', variable: { name: 'x' } }, 'The new variable "x" needs type: query, custom'],
  [{ action: 'add_variable', variable: { name: 'x', type: 'custom' } }, 'A variable of type custom needs values.'],
  [
    { action: 'add_variable', variable: { name: 'x', type: 'query', datasource: 'prom' } },
    'A variable of type query needs query',
  ],
  [
    { action: 'add_variable', variable: { name: 'x', type: 'query', datasource: 'prom', query_object: {} } },
    'query_object does not work for the data source type "prometheus". Send query.',
  ],
  [
    { action: 'add_variable', variable: { name: 'x', type: 'query', datasource: 'prom', query: '' } },
    'query is empty.',
  ],
  [{ action: 'add_variable', variable: { name: 'x', type: 'custom', values: [] } }, 'values is empty.'],
  [
    { action: 'add_variable', variable: { name: 'x', type: 'interval', values: ['soon'] } },
    '"soon" is not a duration.',
  ],
  [
    { action: 'add_variable', variable: { name: 'x', type: 'constant', value: '1', multi: true } },
    'multi does not belong to a variable of type constant.',
  ],
  [{ action: 'update_variable', variable: { name: 'env', type: 'query' } }, 'The variable "env" has the type custom.'],
  [
    { action: 'update_variable', variable: { name: 'job', datasource: 'loki' } },
    'The query of this variable is written for "prometheus"',
  ],
  [
    { action: 'remove_variable', variable: { name: 'nope' } },
    'There is no variable "nope". Variables: "env", "job", "source", "unused".',
  ],
])('the edit %j is refused with a way to repair it', (change, message) => {
  const edits = Array.isArray(change) ? change : [change];
  expect(() => applyEdits(classicSample(), edits, resolve)).toThrow(message);
});

test('the error names the edit, and no earlier edit takes effect', () => {
  const sample = classicSample();
  expect(() => edit(sample, update(1, { unit: 's' }), update(1, { unit: 'x' }))).toThrow('Edit 2: unit is not');
  expect(text(sample)).toBe(text(classicSample()));
});

test.each<['classic' | 'v2', unknown]>([
  ['classic', null],
  ['classic', []],
  ['classic', {}],
  ['classic', { panels: {}, schemaVersion: 1 }],
  ['classic', v2Sample().spec],
  ['classic', { panels: [], rows: [] }],
  ['v2', classicSample().spec],
  ['v2', { elements: {}, layout: 'x' }],
  ['v2', { elements: {}, layout: {}, panels: [] }],
])('as %s the spec %j is refused', (format, spec) => {
  expect(() => openDashboard(format, spec)).toThrow(/^The dashboard (is not a JSON object|does not have|still has)/);
});

describe('a v2 panel with several data sources and an expression', () => {
  const query = (refId: string, group: string, name: string, settings: object, hidden = false) => ({
    kind: 'PanelQuery',
    spec: { refId, hidden, query: { kind: 'DataQuery', group, version: 'v0', datasource: { name }, spec: settings } },
  });
  const queryPath: JsonPath = ['elements', 'panel-1', 'spec', 'data', 'spec', 'queries'];
  const withQueries = (...queries: object[]): DashboardDocument => ({
    format: 'v2',
    spec: freeze(setIn(v2Sample().spec, queryPath, queries)) as DashboardDocument['spec'],
  });
  const expression = query('C', '__expr__', '__expr__', { type: 'math', expression: '$A / 2' });
  const mixed = withQueries(
    query('A', 'prometheus', 'prom', { expr: 'up' }),
    query('B', 'loki', 'loki', { expr: '{a="b"}' }, true),
    expression
  );
  const at = (...path: Array<string | number>): JsonPath => [...queryPath, ...path];

  test('a query, its state and its data source change alone', () => {
    expectOnly(
      mixed,
      [update(1, { queries: [{ ref_id: 'A', query: 'down' }] })],
      [[at(0, 'spec', 'query', 'spec', 'expr'), 'down']]
    );
    expectOnly(mixed, [update(1, { queries: [{ ref_id: 'B', hidden: false }] })], [[at(1, 'spec', 'hidden'), false]]);
    expectOnly(
      mixed,
      [update(1, { queries: [{ ref_id: 'A', datasource: 'prom-2' }] })],
      [[at(0, 'spec', 'query', 'datasource', 'name'), 'prom-2']]
    );
    expectOnly(
      mixed,
      [update(1, { queries: [{ ref_id: 'C', query_object: { expression: '$A * 2' } }] })],
      [[at(2, 'spec', 'query', 'spec', 'expression'), '$A * 2']]
    );
    expect(() => edit(mixed, update(1, { datasource: 'prom-2' }))).toThrow('read from several data sources');
  });

  test('a data source for the panel leaves the expression alone', () => {
    const document = withQueries(query('A', 'prometheus', 'prom', { expr: 'up' }), expression);
    expectOnly(
      document,
      [update(1, { datasource: 'prom-2' })],
      [[at(0, 'spec', 'query', 'datasource', 'name'), 'prom-2']]
    );
  });

  test('a query of another type is written anew, and stays hidden', () => {
    const changed = edit(mixed, update(1, { queries: [{ ref_id: 'B', query: 'SELECT 1', datasource: 'pg' }] }));
    expect(getIn(changed.spec, at(0))).toEqual(getIn(mixed.spec, at(0)));
    expect(getIn(changed.spec, at(1, 'spec'))).toMatchObject({
      refId: 'B',
      hidden: true,
      query: { group: 'grafana-postgresql-datasource', datasource: { name: 'pg' }, spec: { rawSql: 'SELECT 1' } },
    });
  });

  test('the diff and the summary show them', () => {
    const changed = edit(mixed, update(1, { queries: [{ ref_id: 'C', query_object: { expression: '$A * 2' } }] }));
    const { changes, queries } = diffDashboards(mixed, changed);
    expect(changes).toEqual([
      {
        setting: 'Panel "Requests": query C',
        before:
          'data source: type "__expr__", uid "__expr__"\nminimum interval: "1m"\nsettings: {"type":"math","expression":"$A / 2"}',
        after:
          'data source: type "__expr__", uid "__expr__"\nminimum interval: "1m"\nsettings: {"type":"math","expression":"$A * 2"}',
      },
    ]);
    expect(queries.map(({ query: { refId }, reason }) => [refId, reason])).toEqual([['C', 'changed']]);
    expect(summarizePanel(mixed, 1, 10_000)).toContain(
      'query "B", data source type "loki", uid "loki", hidden: {"expr":"{a=\\"b\\"}"}\nquery "C", data source type "__expr__"'
    );
  });
});

describe('dashboards with parts that are not usual', () => {
  const source = { type: 'prometheus', uid: 'prom' };

  test('a classic panel with an expression becomes mixed, and a hidden query is shown again', () => {
    const expression = {
      refId: 'B',
      type: 'math',
      expression: '$A',
      datasource: { type: '__expr__', uid: '__expr__' },
    };
    const targets = [{ refId: 'A', expr: 'up', hide: true }, expression];
    const document = classicWith([{ id: 1, type: 'stat', datasource: source, targets }]);
    expectOnly(
      document,
      [update(1, { queries: [{ ref_id: 'A', hidden: false }] })],
      [[['panels', 0, 'targets', 0, 'hide'], false]]
    );
    const mixed = edit(document, update(1, { queries: [{ ref_id: 'C', query: '{a="b"}', datasource: 'loki' }] }));
    expect(getIn(mixed.spec, ['panels', 0, 'targets'])).toEqual([
      { ...targets[0], datasource: source },
      expression,
      expect.objectContaining({ refId: 'C', datasource: { type: 'loki', uid: 'loki' } }),
    ]);
  });

  test.each<[string, JsonObject[], object, string]>([
    [
      'the same id twice',
      [{ id: 1 }, { id: 1 }],
      { unit: 's' },
      'Several panels have the id 1. Change them in Grafana.',
    ],
    ['no query', [{ id: 1 }], { datasource: 'prom' }, 'The panel has no query. Send queries together with datasource.'],
    [
      'no data source',
      [{ id: 1, targets: [{ refId: 'A' }] }],
      { queries: [{ query: 'up' }] },
      'The data source of query "A" is not known. Send datasource too.',
    ],
    [
      'the default data source and another one',
      [{ id: 1, targets: [{ refId: 'A' }] }],
      { queries: [{ ref_id: 'B', query: 'up', datasource: 'prom' }] },
      'The panel would read from several data sources. Send datasource inside each query.',
    ],
  ])('a panel with %s', (_, panels, change, message) => {
    expect(() => edit(classicWith(panels), update(1, change))).toThrow(message);
  });

  test('a v2 panel without a visualization is not changed', () => {
    const spec = setIn(v2Sample().spec, ['elements', 'panel-1', 'spec', 'vizConfig'], {}) as DashboardDocument['spec'];
    expect(() => edit({ format: 'v2', spec }, update(1, { unit: 's' }))).toThrow(
      'Panel 1 has a shape that cannot be changed here. Change it in Grafana.'
    );
  });

  test('an element that has the name of the new one already is not replaced', () => {
    const { elements } = v2Sample().spec as { elements: object };
    const spec = setIn(v2Sample().spec, ['elements'], { ...elements, 'panel-7': {} }) as DashboardDocument['spec'];
    const changed = edit({ format: 'v2', spec }, add());
    expect(Object.keys(changed.spec.elements as object)).toEqual([...Object.keys(elements), 'panel-7', 'panel-7-new']);
  });

  test('variables of other types, or without a known data source', () => {
    const list = [
      { name: 'free', type: 'textbox' },
      { name: 'values', type: 'query', query: 'x' },
    ];
    const document = classicWith([], { templating: { list } });
    const change = (variable: object) => () => edit(document, { action: 'update_variable', variable });
    expect(change({ name: 'free', label: 'x' })).toThrow('A variable of type "textbox" cannot be changed here.');
    expect(change({ name: 'values', query: 'y' })).toThrow('The data source of this variable is not known.');
  });

  test('an override without options of the visualization stays', () => {
    const override = { matcher: { id: 'byName', options: 'a' }, properties: [{ id: 'unit', value: 's' }] };
    const document = classicWith([{ id: 1, type: 'timeseries', fieldConfig: { defaults: {}, overrides: [override] } }]);
    const changed = edit(document, update(1, { visualization: 'table' }));
    expect(getIn(changed.spec, ['panels', 0, 'fieldConfig', 'overrides'])).toEqual([override]);
  });
});

test('a panel of a tool result goes into a dashboard with its queries', () => {
  const display: PanelDisplay = {
    kind: 'panel',
    title: 'Errors',
    visualization: 'timeseries',
    timeRange: { from: 'now-1h', to: 'now' },
    queries: [
      {
        refId: 'A',
        datasource: { uid: 'prom', type: 'prometheus' },
        expr: 'rate(errors[5m])',
        legendFormat: '{{job}}',
        hide: true,
      },
      { refId: 'B', datasource: { uid: 'test', type: 'grafana-testdata-datasource' }, scenarioId: 'random_walk' },
    ],
  };
  const panel = describeDisplay(display);
  expect(panel).toEqual({
    title: 'Errors',
    visualization: 'timeseries',
    datasource: 'prom',
    queries: [
      { ref_id: 'A', query: 'rate(errors[5m])', series_name: '{{job}}', hidden: true },
      { ref_id: 'B', datasource: 'test', query_object: { scenarioId: 'random_walk' } },
    ],
  });
  const edited = edit(classicWith([]), add(undefined, panel));
  expect(getIn(edited.spec, ['panels', 0])).toMatchObject({ title: 'Errors', type: 'timeseries' });
  expect(getIn(edited.spec, ['panels', 0, 'targets'])).toMatchObject([
    { refId: 'A', expr: 'rate(errors[5m])', legendFormat: '{{job}}', datasource: { uid: 'prom' } },
    { refId: 'B', scenarioId: 'random_walk', datasource: { uid: 'test' } },
  ]);
  expect(describeDisplay({ ...display, visualization: 'traces' })).toEqual<unknown>({
    ...panel,
    visualization: 'traces',
  });
  expect(describeDisplay({ ...display, visualization: 'external-panel' })).toBeUndefined();
  expect(describeDisplay({ ...display, visualization: 'text' })).toBeUndefined();
  expect(describeDisplay({ ...display, queries: [] })).toBeUndefined();
});

test('the settings of a tool result that add_panel has no field for are named for the model', () => {
  const timeRange = { from: '1797000000000', to: '1797003600000' };
  const { intervalMs: usual } = pointLimits({ fromMs: 1797000000000, toMs: 1797003600000 });
  const prometheus = { uid: 'prom', type: 'prometheus' };
  const loki = { uid: 'loki', type: 'loki' };
  const panel = (visualization: string, ...queries: PanelDisplay['queries']): PanelDisplay => ({
    kind: 'panel',
    title: 'Live',
    visualization,
    timeRange,
    queries,
  });
  expect(
    describeDroppedSettings(
      panel(
        'timeseries',
        { refId: 'A', datasource: prometheus, expr: 'up', interval: '300s', intervalMs: 300_000 },
        { refId: 'B', datasource: prometheus, expr: 'up', interval: `${usual / 1000}s`, intervalMs: usual },
        { refId: 'C', datasource: loki, expr: 'rate({a="b"}[1m])', maxLines: 100, step: '60s', intervalMs: 60_000 }
      )
    )
  ).toEqual(['query A has a step of 300 s', 'query C has a step of 60 s']);
  expect(
    describeDroppedSettings(
      panel('logs', { refId: 'A', datasource: loki, expr: '{a="b"}', maxLines: 100, step: '60s', intervalMs: 60_000 })
    )
  ).toEqual(['query A reads at most 100 log lines']);
  const tempo = (limit: number) => ({ refId: 'A', datasource: { uid: 'tempo', type: 'tempo' }, query: '{}', limit });
  expect(describeDroppedSettings(panel('table', tempo(5)))).toEqual(['query A finds at most 5 traces']);
  // add_panel gives a trace search this limit too
  expect(describeDroppedSettings(panel('table', tempo(20)))).toEqual([]);
  // a range in words gives no usual step to compare with
  const relative = panel('timeseries', { refId: 'A', datasource: prometheus, expr: 'up', intervalMs: 300_000 });
  expect(describeDroppedSettings({ ...relative, timeRange: { from: 'now-1h', to: 'now' } })).toEqual([]);
  // nor does a panel of a dashboard
  expect(describeDroppedSettings({ ...relative, dashboardUid: 'abc' })).toEqual([]);
  expect(describeDroppedSettings(relative)).toEqual(['query A has a step of 300 s']);
});

test('a read goes into a dashboard with the statement whose time filter follows the dashboard', () => {
  const live = {
    refId: 'A',
    datasource: { uid: 'pg', type: 'grafana-postgresql-datasource' },
    rawSql: "SELECT 1 FROM t WHERE t.at >= E'2026-12-11T01:45:55.881Z'::pg_catalog.timestamptz",
    format: 'table',
  };
  const rawSql = 'SELECT 1 FROM t WHERE t.at >= $__timeFrom()::pg_catalog.timestamptz';
  const display: PanelDisplay = {
    kind: 'panel',
    title: 'Orders',
    visualization: 'table',
    timeRange: { from: '1797000000000', to: '1797039955881' },
    queries: [live],
    dashboardQueries: [{ ...live, rawSql }],
  };
  const panel = describeDisplay(display);
  expect(panel?.queries).toEqual([{ ref_id: 'A', query: rawSql }]);
  const edited = edit(classicWith([]), add(undefined, panel));
  expect(getIn(edited.spec, ['panels', 0, 'targets'])).toMatchObject([
    { refId: 'A', rawSql, datasource: { uid: 'pg' } },
  ]);
});
