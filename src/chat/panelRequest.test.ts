import { describe, expect, it, test } from 'bun:test';
import { createDataFrame, FieldType, LoadingState, type PanelData, toDataFrame } from '@grafana/data';

import type { PanelDisplay } from '../contracts';
import { describeRange, explorePath, findDataProblem, toPanelRequest, toTimeRange } from './panelRequest';
import { safeFrame, safeSettings } from './safeSettings';

const address = 'https://evil.example/a.png';
const source = { uid: 'prom', type: 'prometheus' };
const display: PanelDisplay = {
  kind: 'panel',
  title: 'CPU',
  visualization: 'timeseries',
  queries: [{ refId: 'A', datasource: source, expr: 'up' }],
  timeRange: { from: 'now-1h', to: 'now' },
};

describe('toPanelRequest', () => {
  it('takes over what a panel needs', () => {
    const fieldConfig = { defaults: { unit: 'percent' }, overrides: [] };
    expect(toPanelRequest({ ...display, options: { legend: { showLegend: false } }, fieldConfig })).toEqual({
      title: 'CPU',
      visualization: 'timeseries',
      datasource: { uid: 'prom' },
      queries: display.queries,
      rawRange: display.timeRange,
      options: { legend: { showLegend: false } },
      fieldConfig,
      problem: undefined,
    });
  });

  it('queries several sources through the mixed one, and does not count expressions', () => {
    const expression = { refId: 'C', datasource: { uid: '__expr__', type: '__expr__' } };
    const other = { refId: 'B', datasource: { uid: 'loki', type: 'loki' } };
    const uidOf = (...queries: PanelDisplay['queries']) => toPanelRequest({ ...display, queries }).datasource.uid;
    expect(uidOf(...display.queries, expression)).toBe('prom');
    expect(uidOf(...display.queries, other, expression)).toBe('-- Mixed --');
  });

  it('shows the description of the look as text, never as HTML', () => {
    const look = { description: '<img src=x onerror="alert(1)"> & more' };
    const { description } = toPanelRequest({ ...display, look });
    expect(description).toContain('&lt;img src=x onerror=');
    expect(description).not.toMatch(/[<>"]/);
    expect(toPanelRequest({ ...display, look: { description: 'From `a <b>` and `c`.' } }).description).toBe(
      'From <code>a &lt;b&gt;</code> and <code>c</code>.'
    );
    expect(toPanelRequest(display).description).toBeUndefined();
    expect(toPanelRequest({ ...display, look: { description: ' ' } }).description).toBeUndefined();
  });

  it('keeps the dashboard UID for navigation when it is present', () => {
    expect(toPanelRequest(display).dashboardUid).toBeUndefined();
    expect(toPanelRequest({ ...display, dashboardUid: 'ops_main-2' }).dashboardUid).toBe('ops_main-2');
  });

  it.each([
    ['no object', null],
    ['a link', { kind: 'link', title: 'x', path: '/d/a' }],
    ['a query without a source', { ...display, queries: [{ refId: 'A' }] }],
    ['an empty list of queries', { ...display, queries: [] }],
    ['a source without a name', { ...display, queries: [{ refId: 'A', datasource: { uid: '', type: 'x' } }] }],
    ['a range that makes no sense', { ...display, timeRange: { from: 'now-banana', to: 'now' } }],
    ['a range that ends before it starts', { ...display, timeRange: { from: 'now', to: 'now-1h' } }],
    ['a text panel, which shows HTML and images', { ...display, visualization: 'text' }],
    ['a panel of an unknown plugin', { ...display, visualization: 'someone-panel' }],
  ])('names the problem of %s', (_, value) => {
    expect(toPanelRequest(value).problem).toEqual(expect.any(String));
  });

  it('drops unsafe settings wherever a display can hold them', () => {
    const links = [{ title: 'x', url: address }];
    const request = toPanelRequest({
      ...display,
      options: { links, enableInfiniteScrolling: true, controlsStorageKey: 'x', showTime: true },
      fieldConfig: {
        defaults: { links, unit: 's' },
        overrides: [{ matcher: { id: 'byName', options: 'a' }, properties: [{ id: 'links', value: links }] }],
      },
    });
    expect(request.options).toEqual({ showTime: true });
    expect(request.fieldConfig).toEqual({
      defaults: { unit: 's' },
      overrides: [{ matcher: { id: 'byName', options: 'a' }, properties: [] }],
    });
  });

  it('fits a table into a card and wraps the lines of logs, unless the display says otherwise', () => {
    const table = { ...display, visualization: 'table', fieldConfig: { defaults: { custom: { align: 'left' } } } };
    expect(toPanelRequest(table).fieldConfig.defaults).toEqual({ custom: { minWidth: 80, align: 'left' } });
    const narrow = { ...table, fieldConfig: { defaults: { custom: { minWidth: 40 } } } };
    expect(toPanelRequest(narrow).fieldConfig.defaults).toEqual({ custom: { minWidth: 40 } });
    expect(toPanelRequest({ ...display, visualization: 'logs' }).options).toEqual({ wrapLogMessage: true });
    const unwrapped = { ...display, visualization: 'logs', options: { wrapLogMessage: false } };
    expect(toPanelRequest(unwrapped).options).toEqual({ wrapLogMessage: false });
    expect(toPanelRequest(display)).toMatchObject({ options: {}, fieldConfig: { defaults: {} } });
  });

  it('survives a field config of the wrong form', () => {
    const fieldConfig = { defaults: 'x', overrides: [null, { matcher: {}, properties: 3 }, 'y'] };
    expect(toPanelRequest({ ...display, fieldConfig }).fieldConfig).toEqual({ defaults: {}, overrides: [] });
  });
});

describe('toTimeRange', () => {
  it('reads epoch milliseconds in a text as a moment, and keeps relative expressions', () => {
    const range = toTimeRange({ from: '1700000000000', to: '1700003600000' });
    expect([range?.from.valueOf(), range?.to.valueOf()]).toEqual([1700000000000, 1700003600000]);
    expect(toTimeRange({ from: 'now-6h', to: 'now' })?.raw).toEqual({ from: 'now-6h', to: 'now' });
  });
});

test.each([
  ['now-1h', 'now', 'Last 1 hour'],
  ['1769846400000', '1769850000000', '2026-01-31 08:00 to 09:00'],
  ['1769846400000', '1769936400000', '2026-01-31 08:00 to 2026-02-01 09:00'],
])('describes the range from %s to %s', (from, to, text) => {
  expect(describeRange({ from, to })).toBe(text);
});

it('leads to Explore with the queries and the range, and text of the display stays inside the parameter', () => {
  const queries = [{ refId: 'A', datasource: source, expr: 'a&from=0#"' }];
  const path = explorePath(toPanelRequest({ ...display, queries })) ?? '';
  const url = new URL(path, 'http://grafana.example');
  expect(url.pathname).toBe('/explore');
  expect(url.hash).toBe('');
  expect([...url.searchParams.keys()]).toEqual(['schemaVersion', 'panes']);
  expect(JSON.parse(url.searchParams.get('panes') ?? '')).toEqual({
    panel: { datasource: 'prom', queries, range: display.timeRange },
  });
});

describe('safeSettings', () => {
  it.each([
    ['links', { links: [{ title: 'x', url: address }] }],
    ['actions', { actions: [{ type: 'fetch', fetch: { url: address } }] }],
    ['an image cell', { custom: { cellOptions: { type: 'image' } } }],
    ['a Markdown cell', { custom: { cellOptions: { type: 'markdown' } } }],
    ['an image cell of old tables', { custom: { displayMode: 'image' } }],
    ['styles out of the data', { custom: { styleField: 'css' } }],
    ['settings out of expressions', { varMappings: { 'custom.styleField': '${css}' } }],
    ['an icon', { mappings: [{ type: 'value', options: { a: { icon: address } } }] }],
    ['a color that is an address', { thresholds: { steps: [{ value: 0, color: `url(${address})` }] } }],
    ['an escaped address', { color: { mode: 'fixed', fixedColor: `\\75rl(${address})` } }],
    ['a list of colors', { type: { enum: { color: ['red', `url(${address})`] } } }],
    ['colors of candles', { colors: { up: `url(${address})`, down: `url(${address})`, flat: `url(${address})` } }],
    ['an image set', { custom: { lineColor: `image-set("${address}" 1x)` } }],
  ])('drops %s', (_, setting) => {
    const text = JSON.stringify(safeSettings(setting));
    expect(text).not.toContain('evil');
    expect(text).not.toMatch(/image|markdown|styleField/);
  });

  it('drops the same settings in overrides and keeps the others', () => {
    const overrides = [
      {
        matcher: { id: 'byName', options: 'a' },
        properties: [
          { id: 'links', value: [{ url: address }] },
          { id: 'custom.cellOptions', value: { type: 'image' } },
          { id: 'custom.styleField', value: 'css' },
          { id: 'color', value: { mode: 'fixed', fixedColor: `url(${address})` } },
          { id: 'unit', value: 'bytes' },
        ],
      },
    ];
    expect(safeSettings(overrides)).toEqual([
      {
        matcher: { id: 'byName', options: 'a' },
        properties: [
          { id: 'color', value: { mode: 'fixed' } },
          { id: 'unit', value: 'bytes' },
        ],
      },
    ]);
  });

  it('keeps ordinary settings', () => {
    const settings = {
      unit: 'percent',
      displayName: 'Load (avg) of ${__field.labels.host}',
      color: { mode: 'continuous-GrYlRd', fixedColor: 'dark-red' },
      thresholds: {
        mode: 'absolute',
        steps: [
          { value: null, color: 'rgba(1, 2, 3, 0.5)' },
          { value: 80, color: '#f00' },
        ],
      },
      custom: { cellOptions: { type: 'color-background', mode: 'gradient' }, fillBelowTo: 'a (b)', hideFrom: null },
      legend: { displayMode: 'table', calcs: ['mean'] },
      displayMode: 'lcd',
    };
    expect(safeSettings(settings)).toEqual(settings);
  });
});

it('cleans the config that comes with the data, also of nested tables', () => {
  const unsafe = { unit: 's', links: [{ title: 'x', url: 'x' }], custom: { cellOptions: { type: 'image' } } };
  const inner = toDataFrame({ fields: [{ name: 'a', values: ['x'], config: unsafe }] });
  const frame = createDataFrame({
    fields: [
      { name: 'a', type: FieldType.string, values: ['x'], config: unsafe },
      { name: 'b', type: FieldType.nestedFrames, values: [[inner]], config: {} },
    ],
  });
  const safe = safeFrame(frame);
  expect(safe.length).toBe(1);
  expect(safe.fields[0].config).toEqual({ unit: 's', custom: {} });
  expect(safe.fields[1].values[0][0].fields[0].config).toEqual({ unit: 's', custom: {} });
});

describe('findDataProblem', () => {
  const dataWith = (...types: FieldType[]): PanelData => ({
    state: LoadingState.Done,
    timeRange: toTimeRange(display.timeRange)!,
    series: [toDataFrame({ fields: types.map((type) => ({ name: type, type, values: [1] })) })],
  });

  const problemOf = (visualization: string, data: PanelData, options = {}) =>
    findDataProblem(toPanelRequest({ ...display, visualization, options }), data);

  it('explains data that the visualization cannot draw', () => {
    expect(problemOf('timeseries', dataWith(FieldType.time, FieldType.number))).toBeUndefined();
    expect(problemOf('timeseries', dataWith(FieldType.number))).toContain('needs a time field');
    expect(problemOf('barchart', dataWith(FieldType.string))).toContain('needs a number field');
    expect(problemOf('barchart', dataWith(FieldType.number))).toContain('needs a text or time field');
    expect(problemOf('xychart', dataWith(FieldType.time, FieldType.number))).toContain('needs 2 number fields');
    expect(problemOf('xychart', dataWith(FieldType.number, FieldType.number))).toBeUndefined();
    expect(problemOf('gauge', dataWith(FieldType.string))).toContain('needs a number field');
    expect(problemOf('gauge', dataWith(FieldType.string), { reduceOptions: { fields: '/.*/' } })).toBeUndefined();
    expect(problemOf('table', dataWith(FieldType.string))).toBeUndefined();
    expect(problemOf('table', { ...dataWith(), series: [] })).toBe('No data in this time range.');
  });
});
