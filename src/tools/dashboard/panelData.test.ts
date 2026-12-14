import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import { installClock, clock, restoreClock } from '../../testClock';
import { LoadingState, type DataQueryRequest } from '@grafana/data';

import type { ToolFailure } from '../query';
import { SOURCES } from '../query/testGrafana';
import { openDashboard, readDashboard, type DashboardDocument } from './document';
import type { JsonObject } from './json';
import { readPanelData, type PanelRequest } from './panelData';
import { classicWith, readFixture, TABS, v2Sample } from './testDashboards';
import {
  dashboardScene,
  fakePage,
  fakeRuntime,
  PAGE_RANGE,
  RESULT,
  SceneObject,
  scenePanel,
  sceneVariable,
  sceneVariables,
  SHOWN,
  type FakeRuntime,
} from './testPage';

const PROM = { type: 'prometheus', uid: 'lab-prometheus' };
const LOKI = { type: 'loki', uid: 'lab-loki' };
const READER = { type: 'grafana-postgresql-datasource', uid: 'lab-postgres-reader' };
const WRITER = { type: 'grafana-postgresql-datasource', uid: 'lab-postgres-writer' };
const TESTDATA = { type: 'grafana-testdata-datasource', uid: 'lab-testdata' };
const MIXED = { type: 'mixed', uid: '-- Mixed --' };
const EXPRESSION = { type: '__expr__', uid: '__expr__' };

type Json = Record<string, unknown>;

const variable = (name: string, value: string | string[], settings: Json = {}): Json => ({
  name,
  type: 'custom',
  query: 'a,b,c',
  current: { value, text: value },
  multi: Array.isArray(value),
  includeAll: false,
  ...settings,
});

const dashboard = (variables: Json[], targets: Json[], panel: Json = {}, rest: Json = {}) =>
  classicWith([{ id: 1, title: 'P', type: 'timeseries', targets, ...panel }], {
    templating: { list: variables },
    time: { from: 'now-1h', to: 'now' },
    ...rest,
  });

interface Setup extends Partial<PanelRequest> {
  runtime?: FakeRuntime;
  marked?: string[];
  signal?: AbortSignal;
  library?: JsonObject;
}

async function run(
  document: DashboardDocument,
  { runtime = fakeRuntime(), marked = [], signal = new AbortController().signal, library, ...request }: Setup = {}
) {
  const reader = {
    server: { namespace: () => 'default', send: async () => ({ result: { uid: 'lib1', model: library } }) },
    runtime,
    readOnlySqlSources: () => marked,
    confirmUnseen: async () => {},
  };
  const panel = request.panel ?? readDashboard(document).panels[0];
  const answer = await readPanelData(reader, { document, ...request, panel }, signal).then(
    (data) => ({ data, error: undefined }),
    (error: ToolFailure) => ({ data: undefined, error: error.message })
  );
  return { ...answer, sent: runtime.sent as Array<DataQueryRequest & { targets: Json[] }>, runtime };
}

/** Nothing reaches a data source, and the answer gives the reason. */
async function refused(document: DashboardDocument, setup: Setup, reason: string | RegExp) {
  const { error, sent } = await run(document, setup);
  expect(error).toMatch(reason);
  expect(sent).toEqual([]);
}

/** A query of schema v2. `source` without a uid has only a type. */
const v2Query = (refId: string, source: Json, spec: Json): Json => ({
  kind: 'PanelQuery',
  spec: {
    refId,
    hidden: false,
    query: {
      kind: 'DataQuery',
      group: source.type,
      version: 'v0',
      ...(source.uid !== undefined && { datasource: { name: source.uid } }),
      spec,
    },
  },
});

const v2Document = (queries: Json[]): DashboardDocument =>
  openDashboard('v2', {
    title: 'T',
    timeSettings: { from: 'now-1h', to: 'now' },
    elements: {
      'panel-1': {
        kind: 'Panel',
        spec: {
          id: 1,
          title: 'P',
          data: { kind: 'QueryGroup', spec: { queries, transformations: [], queryOptions: {} } },
          vizConfig: { kind: 'VizConfig', group: 'timeseries', spec: { options: {}, fieldConfig: {} } },
        },
      },
    },
    layout: {
      kind: 'GridLayout',
      spec: {
        items: [
          {
            kind: 'GridLayoutItem',
            spec: { x: 0, y: 0, width: 12, height: 8, element: { kind: 'ElementReference', name: 'panel-1' } },
          },
        ],
      },
    },
  });

const texts = (request: DataQueryRequest | undefined) =>
  (request?.targets as Json[] | undefined)?.map(({ expr, rawSql, query }) => expr ?? rawSql ?? query);

describe('fresh panel reads use the approval policy', () => {
  const NEEDS_APPROVAL = /^Nothing ran: the panel reads from the data source .*needs the approval of the user.*run_/;
  const sql = { refId: 'A', rawSql: "SELECT '$v'", datasource: READER };
  const prom = { refId: 'B', expr: 'up{job="$v"}', datasource: PROM };
  const v = variable('v', 'a');

  test.each<[string, DashboardDocument, Setup]>([
    ['a value', dashboard([v], [sql]), { variables: { v: 'x' } }],
    ['another offered value', dashboard([v], [sql]), { variables: { v: 'b' } }],
    ['a part of the selected values', dashboard([variable('v', ['a', 'b'])], [sql]), { variables: { v: 'a' } }],
    ['a start', dashboard([v], [sql]), { from: 'now-2h' }],
    ['an end', dashboard([v], [sql]), { to: 'now-1m' }],
    ['a saved query without overrides', dashboard([v], [sql]), {}],
    ['a saved query with its current variable value', dashboard([v], [sql]), { variables: { v: 'a' } }],
    [
      'a mixed panel with SQL in another query',
      dashboard([v], [prom, sql], { datasource: MIXED }),
      { variables: { v: 'x' } },
    ],
    [
      'a hidden SQL query',
      dashboard([v], [prom, { ...sql, hide: true }], { datasource: MIXED }),
      { variables: { v: 'x' } },
    ],
    [
      'a repeated panel with another value',
      dashboard([variable('v', ['a', 'b'])], [sql], { repeat: 'v' }),
      { variables: { v: 'c' } },
    ],
    ['the default source', dashboard([v], [{ refId: 'A', query: '$v' }]), { variables: { v: 'x' } }],
    [
      'a source with only a type',
      dashboard([v], [{ ...sql, datasource: { type: READER.type } }]),
      { variables: { v: 'x' } },
    ],
    ['another type', dashboard([v], [{ refId: 'A', query: '$v', datasource: TESTDATA }]), { variables: { v: 'x' } }],
    [
      'a source that is not marked',
      dashboard([v], [{ ...sql, datasource: WRITER }]),
      { variables: { v: 'x' }, marked: [READER.uid] },
    ],
    [
      'a source by its name',
      dashboard([v], [{ ...sql, datasource: 'Postgres reader' }], {}, { schemaVersion: 30 }),
      { variables: { v: 'x' } },
    ],
  ])('%s', async (_, document, setup) => {
    await refused(document, setup, NEEDS_APPROVAL);
  });

  test('SQL beside an expression requires opening the panel', async () => {
    const document = dashboard([v], [sql, { refId: 'C', expression: '$A', datasource: EXPRESSION }], {
      datasource: MIXED,
    });
    await refused(document, { variables: { v: 'x' } }, /Grafana expression/);
  });

  test('refuses a source whose type differs from the stored reference', async () => {
    const document = dashboard([v], [{ ...sql, datasource: { type: 'prometheus', uid: READER.uid } }]);
    await refused(document, { marked: [READER.uid] }, 'has a different type than the panel specifies');
  });

  test('a different uid found via name lookup cannot replace an explicit uid', async () => {
    const runtime = fakeRuntime();
    runtime.sources.push({ uid: 'other', type: PROM.type, name: 'removed' });
    const document = dashboard([], [{ ...prom, datasource: { ...PROM, uid: 'removed' } }]);
    await refused(document, { runtime }, 'has a different uid than the panel specifies');
  });

  const source = (value: string) =>
    variable('ds', value, { type: 'datasource', query: 'prometheus', current: { value, text: value } });
  const chosen = { ...prom, datasource: { type: 'prometheus', uid: '${ds}' } };

  test.each([READER.uid, 'Postgres reader', '${other}'])('a data source variable that points at %s', async (ds) => {
    const reason =
      ds === '${other}' ? /has the variable "other" in it/ : /has a different type than the panel specifies/;
    await refused(dashboard([v, source(PROM.uid)], [chosen]), { variables: { ds } }, reason);
    const open = fakePage(
      dashboardScene([scenePanel({ queries: [chosen], datasource: chosen.datasource })], {
        $variables: sceneVariables(sceneVariable('ds', PROM.uid), sceneVariable('v', 'a')),
      })
    ).panels('dash', 1);
    await refused(dashboard([v, source(PROM.uid)], [chosen]), { variables: { ds }, open }, reason);
  });

  const outerSql = { ...sql, rawSql: "SELECT '$outer'" };
  test.each<[string, Json, Record<string, string>, string]>([
    [
      'its saved value has the changed one in it',
      variable('outer', 'x_$v', { query: 'x_$v' }),
      { v: 'x' },
      'does not use a variable "v"',
    ],
    [
      'the same with a constant',
      { name: 'outer', type: 'constant', query: 'x_$v' },
      { v: 'x' },
      'does not use a variable "v"',
    ],
    [
      'its query has it',
      variable('outer', 'a', { type: 'query', query: 'SELECT $v' }),
      { v: 'x' },
      'does not use a variable "v"',
    ],
    ['the model sends a variable as its value', variable('outer', 'a'), { outer: '$v' }, 'has the variable "v" in it'],
  ])('a variable in another variable: %s', async (_, outer, variables, reason) => {
    await refused(dashboard([v, outer], [outerSql]), { variables }, reason);
    // also when the panel uses both, so that the value of the model is welcome
    const both = { ...sql, rawSql: "SELECT '$outer', '$v'" };
    const { error, sent } = await run(dashboard([v, outer], [both]), { variables });
    expect([error === undefined, sent]).toEqual([false, []]);
  });

  test('a database behind the type of an expression is never asked', async () => {
    const hidden = { refId: 'A', expression: 'DROP', datasource: { type: '__expr__', uid: WRITER.uid } };
    await refused(
      dashboard([v], [hidden, prom], { datasource: MIXED }),
      { variables: { v: 'x' } },
      /Grafana expression/
    );
  });

  test('another source with the uid as its name does not get the query', async () => {
    const runtime = fakeRuntime();
    runtime.sources = SOURCES;
    const reason = /^Nothing ran: the uid of the data source "Prometheus".* is also the name of another data source/;
    await refused(dashboard([v], [prom]), { variables: { v: 'x' }, runtime }, reason);
    await refused(dashboard([v], [prom]), { runtime }, reason);
  });

  test('on the open page too', async () => {
    const open = fakePage(
      dashboardScene([scenePanel({ queries: [sql], datasource: READER })], {
        $variables: sceneVariables(sceneVariable('v', 'a')),
      })
    ).panels('dash', 1);
    const document = dashboard([v], [sql]);
    await refused(document, { open, variables: { v: 'x' } }, NEEDS_APPROVAL);
    await refused(document, { open, from: '2025-12-31T00:00:00Z' }, NEEDS_APPROVAL);
    const observed = await run(document, { open, variables: { v: 'a' } });
    expect(observed.data?.from).toBe('page');
    expect(observed.sent).toEqual([]);
  });

  test('a marked source, and those whose language cannot write, get them', async () => {
    const marked = await run(dashboard([v], [sql]), { variables: { v: "o'x" }, marked: [READER.uid] });
    expect(marked.sent[0].targets).toEqual([{ refId: 'A', rawSql: "SELECT 'o'x'", datasource: READER }]);
    expect(marked.data?.from).toBe('query');
    const both = await run(dashboard([v], [prom, sql], { datasource: MIXED }), {
      variables: { v: 'x' },
      marked: [READER.uid],
    });
    expect(both.sent.flatMap((request) => texts(request))).toEqual(['up{job="x"}', "SELECT 'x'"]);
  });

  test('a marked saved SQL query runs without overrides', async () => {
    const { data, sent } = await run(dashboard([v], [sql]), { marked: [READER.uid] });
    expect(data).toMatchObject({ from: 'query', frames: [RESULT] });
    expect(texts(sent[0])).toEqual(["SELECT 'a'"]);
  });
});

describe('values that the model sends', () => {
  const document = dashboard(
    [variable('v', 'a'), variable('m', ['a', 'b']), variable('unused', 'a'), variable('w', 'a')],
    [{ refId: 'A', expr: 'up{v="$v",m=~"$m"}', datasource: PROM }]
  );

  test.each<[string, Record<string, string | string[]>, string]>([
    ['an unknown name', { nope: 'x' }, 'does not use a variable "nope". It uses: "v", "m".'],
    ['a name that the panel does not use', { unused: 'x' }, 'does not use a variable "unused"'],
    ['a name of Grafana', { __from: '0' }, 'does not use a variable "__from"'],
    ['several for one', { v: ['x', 'y'] }, 'The variable "v" takes one value here.'],
    ['none', { m: [] }, 'The variable "m" takes one value here.'],
    ['another variable', { v: '$w' }, 'has the variable "w" in it'],
    ['another notation', { v: '[[w]]' }, 'has the variable "w" in it'],
    ['All', { m: '$__all' }, 'has the variable "__all" in it. Send the values themselves, also in place of All.'],
  ])('%s is refused', async (_, variables, reason) => {
    const { error, sent } = await run(document, { variables });
    expect(error).toContain(reason);
    expect(sent).toEqual([]);
  });

  test('a panel without variables says so', async () => {
    const plain = dashboard([variable('v', 'a')], [{ refId: 'A', expr: 'up', datasource: PROM }]);
    expect((await run(plain, { variables: { v: 'x' } })).error).toContain('It uses none, so leave out variables.');
  });

  test('they take the place of the present ones, and the answer names them', async () => {
    const { data, sent } = await run(document, { variables: { m: ['x.y', 'z'] } });
    expect(texts(sent[0])).toEqual(['up{v="a",m=~"(x\\\\.y|z)"}']);
    expect([...data!.values].map(([name, { value }]) => [name, value])).toEqual([
      ['v', 'a'],
      ['m', ['x.y', 'z']],
    ]);
  });

  test('the text that stands for All is a value like each other when the model sends it', async () => {
    const all = { name: 'v', type: 'query', includeAll: true, allValue: '.+', current: { value: '$__all' } };
    const document = dashboard([all], [{ refId: 'A', expr: 'up{v=~"$v"}', datasource: PROM }]);
    const { data, sent } = await run(document, { variables: { v: '.+' } });
    expect(data?.values.get('v')?.value).toBe('.+');
    expect(texts(sent[0])).toEqual(['up{v=~"\\\\.\\\\+"}']);
  });

  test('a variable that depends on a changed one needs a new value too', async () => {
    const dependent = dashboard(
      [
        variable('env', 'a'),
        variable('mid', 'x', { type: 'query', query: 'label_values(up{env="$env"}, mid)' }),
        variable('job', 'y', { type: 'query', query: { query: 'label_values(up{mid="[[mid]]"}, job)' } }),
      ],
      [{ refId: 'A', expr: 'up{env="$env",job="$job"}', datasource: PROM }]
    );
    await refused(dependent, { variables: { env: 'b' } }, 'The values of "job" depend on what you changed.');
    const { sent } = await run(dependent, { variables: { env: 'b', job: 'z' } });
    expect(texts(sent[0])).toEqual(['up{env="b",job="z"}']);
  });
});

describe('a dashboard that is not open: the values', () => {
  const promQuery = { refId: 'A', expr: 'up{v=~"$v"}', datasource: PROM };
  const expr = async (settings: Json, type = PROM) =>
    run(dashboard([{ name: 'v', ...settings }], [{ ...promQuery, datasource: type }]));

  test.each<[string, Json, string]>([
    ['the saved one', { type: 'custom', query: 'a,b', current: { value: 'b' } }, 'b'],
    ['the first one when the saved one is gone', { type: 'custom', query: 'a,b', current: { value: 'z' } }, 'a'],
    ['one with a label and a comma', { type: 'custom', query: 'Big one : 1\\,5, b', current: { value: '1,5' } }, '1,5'],
    [
      'one of a list in JSON',
      { type: 'custom', valuesFormat: 'json', query: '[{"text":"A","value":"x"}]', current: {} },
      'x',
    ],
    ['only those that still exist', { type: 'custom', multi: true, query: 'a,b', current: { value: ['b', 'z'] } }, 'b'],
    [
      'All, as the list',
      { type: 'custom', multi: true, includeAll: true, query: 'a,b', current: { value: ['$__all'] } },
      '(a|b)',
    ],
    [
      'All, when the saved one is gone',
      { type: 'custom', includeAll: true, query: 'a,b', current: { value: 'z' } },
      '(a|b)',
    ],
    [
      'All with a text of its own',
      { type: 'query', includeAll: true, allValue: '.+', current: { value: '$__all' } },
      '.+',
    ],
    ['the last one of a query', { type: 'query', query: 'label_values(v)', current: { value: 'q', text: 'q' } }, 'q'],
    ['a constant', { type: 'constant', query: 'c.d', current: { value: 'old' } }, 'c.d'],
    ['a text box', { type: 'textbox', query: 'first', current: { value: 'typed' } }, 'typed'],
    ['a text box that was not changed', { type: 'textbox', query: 'first', current: {} }, 'first'],
    ['an interval', { type: 'interval', query: '1m,5m', current: { value: '5m' } }, '5m'],
    ['the first interval', { type: 'interval', query: '"1m","5m"', current: { value: '7m' } }, '1m'],
    ['a switch', { type: 'switch', current: { value: 'on' } }, 'on'],
    ['a regular expression in a single value', { type: 'custom', query: 'a.*', current: { value: 'a.*' } }, 'a.*'],
    [
      'special characters of one of several',
      { type: 'custom', multi: true, query: 'a.b', current: { value: ['a.b'] } },
      'a\\\\.b',
    ],
  ])('%s', async (_, settings, expected) => {
    const { sent, error } = await expr(settings);
    expect(error).toBeUndefined();
    expect(texts(sent[0])).toEqual([`up{v=~"${expected}"}`]);
  });

  test.each<[string, Json, string]>([
    [
      'All of a query',
      { type: 'query', includeAll: true, current: { value: '$__all' } },
      'only a query gives the values',
    ],
    ['nothing saved', { type: 'query', current: {} }, 'no value is saved for it'],
    ['an empty value', { type: 'query', current: { value: '' } }, 'no value is saved for it'],
    ['another variable inside', { type: 'constant', query: 'x_$other' }, 'its value has the variable "other" in it'],
    [
      'a list with a variable',
      { type: 'custom', query: 'a,$other', current: { value: 'a' } },
      'list of values cannot be read',
    ],
    ['broken JSON', { type: 'custom', valuesFormat: 'json', query: '[', current: {} }, 'list of values cannot be read'],
    [
      'an automatic interval',
      { type: 'interval', query: '1m', auto: true, current: { value: '$__auto_interval_v' } },
      'Grafana computes it',
    ],
    [
      'a source of another type',
      { type: 'datasource', query: 'loki', current: { value: PROM.uid } },
      'not one existing data source',
    ],
    [
      'a source that is excluded',
      { type: 'datasource', query: 'prometheus', regex: '/^x/', current: { value: PROM.uid } },
      'not one existing',
    ],
    ['a type that nobody knows', { type: 'snapshot', current: { value: 'x' } }, 'type "snapshot" have no saved value'],
  ])('%s is not certain', async (_, settings, reason) => {
    const { error, sent } = await expr(settings);
    expect(error).toMatch(/^Nothing ran: the value of the variable "v" is not certain, because /);
    expect(error).toContain(reason);
    expect(sent).toEqual([]);
  });

  test('each language gets several values in its own way', async () => {
    const list = { type: 'custom', multi: true, query: "a'b,c", current: { value: ["a'b", 'c'] } };
    expect(texts((await expr(list)).sent[0])).toEqual([`up{v=~"(a'b|c)"}`]);
    expect(texts((await expr(list, LOKI)).sent[0])).toEqual([`up{v=~"a'b|c"}`]);
    const sqlQuery = { refId: 'A', rawSql: 'SELECT $v, ${v:csv}', datasource: READER };
    const { sent } = await run(dashboard([{ name: 'v', ...list }], [sqlQuery]), { marked: [READER.uid] });
    expect(texts(sent[0])).toEqual([`SELECT 'a''b','c', ${'${v:csv}'}`]);
    expect(sent[0].scopedVars.v).toEqual({ value: ["a'b", 'c'], text: "a'b + c" });
  });

  test('a variable of the section hides the one of the dashboard', async () => {
    const document = v2Sample(TABS);
    const panel = readDashboard(document).panels.find(({ id }) => id === 5)!;
    const runtime = fakeRuntime();
    runtime.sources.push({ uid: 'prom', name: 'Prom', type: 'prometheus' });
    const { error, sent } = await run(document, { panel, runtime });
    expect(error).toBeUndefined();
    expect(texts(sent[0])).toEqual(['cpu{zone="a"}']);
  });

  test('a variable of another section is not there', async () => {
    const spec = JSON.parse(JSON.stringify(v2Sample(TABS).spec));
    spec.elements['panel-1'].spec.data.spec.queries[0].spec.query.spec.expr = 'up{zone="$zone"}';
    const runtime = fakeRuntime();
    runtime.sources.push({ uid: 'prom', name: 'Prom', type: 'prometheus' });
    await refused({ format: 'v2', spec }, { runtime }, 'uses "zone"');
  });

  test('a data source variable gives the source', async () => {
    const ds = {
      name: 'ds',
      type: 'datasource',
      query: 'prometheus',
      current: { value: PROM.uid, text: 'Prometheus' },
    };
    const { sent } = await run(dashboard([ds], [{ refId: 'A', expr: 'up', datasource: { uid: '$ds' } }]));
    expect(sent[0].targets[0].datasource).toEqual(PROM);
    const several = { ...ds, multi: true, current: { value: [PROM.uid, 'x'] } };
    await refused(dashboard([several], [{ refId: 'A', expr: 'up', datasource: { uid: '$ds' } }]), {}, 'not certain');
  });
});

describe('a dashboard that is not open: no value of another one gets in', () => {
  test.each([
    ['$nope'],
    ['${nope:csv}'],
    ['[[nope]]'],
    ['${__dashboard.uid}'],
    ['${__user.login}'],
    ['${__org.name}'],
    ['${__url_time_range}'],
    ['$__all_variables'],
    ['$__timezone'],
    ['${v.name}'],
    ['${v:queryparam}'],
  ])('%s is refused', async (text) => {
    const target = { refId: 'A', expr: 'up', legendFormat: text, datasource: PROM };
    await refused(
      dashboard([variable('v', 'a')], [target]),
      {},
      /^Nothing ran: query "A" uses .* only while the dashboard is open/
    );
  });

  test.each([
    ['$__interval $__rate_interval $__range $__from ${__to:date:iso}'],
    ['$__timeFilter(t) AND $1'],
    ['{{job}} $'],
  ])('%s means the same everywhere', async (text) => {
    const { sent } = await run(dashboard([], [{ refId: 'A', expr: text, datasource: PROM }]));
    expect(texts(sent[0])).toEqual([text]);
    expect(sent[0].scopedVars).toMatchObject({
      __from: { value: String(sent[0].range.from.valueOf()) },
      __to: { value: String(sent[0].range.to.valueOf()) },
      __interval: { value: sent[0].interval },
      __interval_ms: { value: sent[0].intervalMs },
    });
    expect(sent[0].filters).toEqual([]);
  });

  test('a list for a source whose notation is not known is refused', async () => {
    const target = { refId: 'A', query: 'x:$v', datasource: { uid: 'es', type: 'elasticsearch' } };
    const runtime = fakeRuntime();
    runtime.sources.push({ uid: 'es', name: 'ES', type: 'elasticsearch' });
    await refused(dashboard([variable('v', ['a', 'b'])], [target]), { runtime }, 'query "A" uses "v"');
    await refused(dashboard([variable('v', 'a')], [target]), { runtime }, 'run_datasource_query');
  });

  test('an expression names results and not variables', async () => {
    const targets = [
      { refId: 'A', expr: 'up', hide: true, datasource: PROM },
      { refId: 'B', type: 'math', expression: '$A * ${mul}', datasource: EXPRESSION },
    ];
    await refused(dashboard([variable('mul', 'a')], targets, { datasource: MIXED }), {}, /Grafana expression/);
    const other = [targets[0], { ...targets[1], expression: '$Z' }];
    await refused(dashboard([], other, { datasource: MIXED }), {}, 'uses "Z"');
  });

  const filter = (settings: Json) => ({ name: 'f', type: 'adhoc', datasource: PROM, ...settings });

  test('saved filters of the same source', async () => {
    const target = { refId: 'A', expr: 'up', datasource: PROM };
    const REASON = 'saved filters';
    await refused(dashboard([filter({ filters: [{ key: 'a' }] })], [target]), {}, REASON);
    await refused(dashboard([filter({ baseFilters: [{ key: 'a' }] })], [target]), {}, REASON);
    await refused(dashboard([filter({ datasource: { uid: '$ds' }, filters: [{ key: 'a' }] })], [target]), {}, REASON);
    for (const harmless of [filter({ filters: [] }), filter({ filters: [{ key: 'a' }], datasource: LOKI })]) {
      expect((await run(dashboard([harmless], [target]))).error).toBeUndefined();
    }
  });

  test.each(['classic', 'v2'] as const)(
    'closed %s reads respect a default group-by with no current value',
    async (format) => {
      const group = { name: 'g', current: { value: [] }, defaultValue: { value: ['job'] } };
      const emptyFilter = { name: 'f', filters: [], baseFilters: [] };
      const variables = (includeFilter: boolean) =>
        format === 'v2'
          ? [
              { kind: 'GroupByVariable', group: PROM.type, datasource: { name: PROM.uid }, spec: group },
              ...(includeFilter
                ? [{ kind: 'AdhocVariable', group: PROM.type, datasource: { name: PROM.uid }, spec: emptyFilter }]
                : []),
            ]
          : [
              { ...group, type: 'groupby', datasource: PROM },
              ...(includeFilter ? [{ ...emptyFilter, type: 'adhoc', datasource: PROM }] : []),
            ];
      const document = (includeFilter: boolean, source = PROM) => {
        const list = variables(includeFilter);
        if (format === 'classic') {
          return dashboard(list, [{ refId: 'A', expr: 'up', datasource: source }]);
        }
        const { spec } = v2Document([v2Query('A', source, { expr: 'up' })]);
        return openDashboard('v2', { ...spec, variables: list });
      };
      await refused(document(true), {}, 'saved filters or grouping');
      expect((await run(document(false))).sent).toHaveLength(1);
      expect((await run(document(true, LOKI))).sent).toHaveLength(1);
    }
  );

  test('a panel that shows another one', async () => {
    const source = { type: 'datasource', uid: '-- Dashboard --' };
    await refused(
      dashboard([], [{ refId: 'A', panelId: 2, datasource: source }]),
      {},
      'shows the data of another panel'
    );
  });

  test('a variable for the source that only another dashboard has', async () => {
    const runtime = fakeRuntime();
    // grafana would fill it in from the dashboard that is open
    runtime.sources.push({ uid: '$nope', name: 'Other', type: 'prometheus' });
    const document = dashboard([], [{ refId: 'A', expr: 'up', datasource: { uid: '$nope' } }]);
    await refused(document, { runtime }, 'is not one that exists');
  });

  describe('saved filters whose source is a variable', () => {
    const ds = (value: string | string[]) => ({
      name: 'ds',
      type: 'datasource',
      query: [value].flat()[0] === LOKI.uid ? 'loki' : 'prometheus',
      multi: Array.isArray(value),
      current: { value },
    });
    const target = { refId: 'A', expr: 'up', datasource: PROM };
    const filtered = (datasource: unknown, ...variables: Json[]) =>
      dashboard([...variables, filter({ datasource, filters: [{ key: 'a' }] })], [target]);
    const REASON = 'saved filters';

    /** Grafana knows a source by its variable, and takes the value from the dashboard that is open. */
    function runtimeWhileOpen(uid: string) {
      const runtime = fakeRuntime();
      const { findSource } = runtime;
      runtime.findSource = (source) => {
        const key = source.uid || source.name;
        const found = findSource(
          key?.startsWith('$') ? { uid } : { uid: key || undefined, type: source.type || undefined }
        );
        return found && key?.startsWith('$') ? { ...found, uid: key, name: key } : found;
      };
      return runtime;
    }

    test.each<[string, unknown, Json[]]>([
      ['its value is the source of the query', { uid: '${ds}' }, [ds(PROM.uid)]],
      ['the same in the two other notations', { uid: '$ds', type: 'prometheus' }, [ds(PROM.uid)]],
      ['and', { uid: '[[ds]]' }, [ds(PROM.uid)]],
      ['a variable without a name in the document', { uid: '${other}' }, [ds(LOKI.uid)]],
      ['several values', { uid: '${ds}' }, [ds([LOKI.uid, 'x'])]],
      ['a value that is no source', { uid: '${ds}' }, [ds('gone')]],
      ['an unknown source', { uid: 'gone' }, []],
      ['a uid that is no variable that we know', { uid: '$-x' }, []],
      ['only a text, as in an old dashboard', '$ds', [ds(PROM.uid)]],
      ['only the name of the source', 'Prometheus', []],
      ['an empty value', { uid: '${ds}', type: 'loki' }, [ds('')]],
    ])('refused: %s', async (_, datasource, variables) => {
      const document = filtered(datasource, ...variables);
      await refused(document, { runtime: runtimeWhileOpen(LOKI.uid) }, REASON);
    });

    test('another source is free, whatever the open dashboard has', async () => {
      const document = filtered({ uid: '${ds}' }, ds(LOKI.uid));
      const { error, sent } = await run(document, { runtime: runtimeWhileOpen(PROM.uid) });
      expect([error, sent.length]).toEqual([undefined, 1]);
    });

    test('a value of the model moves the filters too', async () => {
      const chosen = { ...target, datasource: { uid: '${ds}' } };
      const document = dashboard(
        [ds(PROM.uid), filter({ datasource: { uid: '${ds}' }, filters: [{ key: 'a' }] })],
        [chosen]
      );
      const runtime = fakeRuntime();
      runtime.sources.push({ uid: 'prom-2', name: 'Prom 2', type: 'prometheus' });
      await refused(document, { runtime, variables: { ds: 'prom-2' } }, REASON);
    });

    test('a filter of the dashboard does not take the value of a section', async () => {
      const spec = JSON.parse(JSON.stringify(v2Sample(TABS).spec));
      const source = (uid: string) => ({
        kind: 'DatasourceVariable',
        spec: { name: 'ds', pluginId: 'prometheus', current: { value: uid, text: uid } },
      });
      spec.variables.push(source('prom'), {
        kind: 'AdhocVariable',
        group: 'prometheus',
        datasource: { name: '${ds}' },
        spec: { name: 'f', filters: [{ key: 'a' }] },
      });
      spec.layout.spec.tabs[0].spec.layout.spec.rows[1].spec.variables.push(source('prom-2'));
      const document: DashboardDocument = { format: 'v2', spec };
      const panel = readDashboard(document).panels.find(({ id }) => id === 5)!;
      const runtime = runtimeWhileOpen(LOKI.uid);
      runtime.sources.push(
        { uid: 'prom', name: 'Prom', type: 'prometheus' },
        { uid: 'prom-2', name: 'Prom 2', type: 'prometheus' }
      );
      await refused(document, { panel, runtime }, REASON);
    });
  });

  test('a source that does not exist', async () => {
    const REASON = 'the data source of query "A" is not one that exists: "{\\"uid\\":\\"gone\\"}"';
    const { error } = await run(dashboard([], [{ refId: 'A', expr: 'up', datasource: { uid: 'gone' } }]));
    expect(error).toContain(REASON);
  });
});

describe('what is sent', () => {
  test('the saved queries, without those that Grafana never sends', async () => {
    const targets = [
      { refId: 'A', expr: 'up', datasource: PROM, key: 'x', legendFormat: 'l' },
      { refId: 'B', expr: 'down' },
    ];
    const { data, sent } = await run(dashboard([], targets, { datasource: MIXED }), { dashboardUid: 'dash' });
    expect(sent[0].targets).toEqual([{ refId: 'A', expr: 'up', legendFormat: 'l', datasource: PROM }]);
    expect(sent[0]).toMatchObject({ panelId: 1, dashboardUID: 'dash', app: 'dashboard', timezone: 'browser' });
    expect(data).toMatchObject({ notSent: ['B'], pathId: 'panel-1', isPlain: true });
    expect(sent[0].requestId).not.toBe((await run(dashboard([], targets, { datasource: MIXED }))).sent[0].requestId);
  });

  test('nothing for a panel without queries, or without one that can be sent', async () => {
    await refused(dashboard([], []), {}, 'This panel has no queries');
    const mixed = { refId: 'A', expr: 'up', datasource: MIXED };
    await refused(dashboard([], [mixed], { datasource: MIXED }), {}, 'Grafana sends no query of this panel');
  });

  test('a library panel runs the queries of its definition', async () => {
    const document = dashboard([variable('one', 'a')], [], { libraryPanel: { uid: 'lib1', name: 'Lib one' } });
    const { result } = readFixture('api.json')['library panel'].answer;
    const { sent } = await run(document, { library: result.model });
    expect(sent[0].targets).toMatchObject([{ datasource: PROM, expr: 'up{job="a"}' }]);
  });

  test.each<[Json, number, string]>([
    [{}, 500, '1h'],
    [{ maxDataPoints: 100 }, 100, '1h'],
    [{ maxDataPoints: '100' }, 100, '1h'],
    [{ maxDataPoints: 50_000 }, 1000, '1h'],
  ])('the number of points has a limit: %j', async (panel, maxDataPoints) => {
    const { sent } = await run(dashboard([], [{ refId: 'A', expr: 'up', datasource: PROM }], panel));
    expect(sent[0].maxDataPoints).toBe(maxDataPoints);
  });

  test('the smallest interval of the panel counts, also from a variable', async () => {
    const iv = { name: 'iv', type: 'interval', query: '5m,10m', current: { value: '10m' } };
    const { sent, data } = await run(
      dashboard([iv], [{ refId: 'A', expr: 'up', datasource: PROM }], { interval: '$iv' })
    );
    expect(sent[0].intervalMs).toBe(600_000);
    expect(data?.isPlain).toBe(false);
  });
});

describe('the time range of a dashboard that is not open', () => {
  beforeEach(() => installClock({ now: Date.UTC(2026, 0, 10, 12) }));
  afterEach(() => restoreClock());

  const target = { refId: 'A', expr: 'up', datasource: PROM };
  const rangeOf = async (panel: Json, rest: Json = {}, setup: Setup = {}) => {
    const { data, error } = await run(dashboard([], [target], panel, { timezone: 'utc', ...rest }), setup);
    return error ?? [data?.range.from.toISOString(), data?.range.to.toISOString(), data?.hasOwnRange];
  };
  const at = (time: string) => `2026-01-${time}:00.000Z`;

  test.each<[string, Json, Json, unknown[]]>([
    ['the saved one', {}, {}, [at('10T11:00'), at('10T12:00'), false]],
    ['six hours when none is saved', {}, { time: undefined }, [at('10T06:00'), at('10T12:00'), false]],
    [
      'whole days in the zone of the dashboard',
      {},
      { time: { from: 'now/d', to: 'now' }, timezone: 'Asia/Tokyo' },
      [at('09T15:00'), at('10T12:00'), false],
    ],
    ['one of the panel', { timeFrom: '3h' }, {}, [at('10T09:00'), at('10T12:00'), true]],
    ['one of the panel in words', { timeFrom: 'now/d' }, {}, [at('10T00:00'), at('10T12:00'), true]],
    ['a shift', { timeShift: '1d' }, {}, [at('09T11:00'), at('09T12:00'), true]],
    ['both', { timeFrom: '3h', timeShift: '1h' }, {}, [at('10T08:00'), at('10T11:00'), true]],
    [
      'a shift of fixed moments, where timeFrom does not count',
      { timeFrom: '3h', timeShift: '1h' },
      { time: { from: '2026-01-05T00:00:00Z', to: '2026-01-05T02:00:00Z' } },
      [at('04T23:00'), at('05T01:00'), true],
    ],
  ])('%s', async (_, panel, rest, expected) => {
    expect(await rangeOf(panel, rest)).toEqual<typeof expected>(expected);
  });

  test('one of the model counts as it is', async () => {
    expect(await rangeOf({ timeFrom: '3h' }, {}, { from: 'now-30m' })).toEqual([at('10T11:30'), at('10T12:00'), false]);
    expect(await rangeOf({}, {}, { from: 'now-30m', to: 'now-40m' })).toContain('The time range is empty');
    expect(await rangeOf({}, {}, { from: 'yesterday' })).toContain('from is not a time');
  });

  test.each<[Json, Json]>([
    [{ timeFrom: '$v' }, {}],
    [{ timeShift: 'nonsense' }, {}],
    [{ timeShift: 'nonsense' }, { time: { from: '2026-01-05T00:00:00Z', to: '2026-01-05T02:00:00Z' } }],
    [{}, { time: { from: 'nonsense', to: 'now' } }],
  ])('one that cannot be read is refused: %j', async (panel, rest) => {
    expect(await rangeOf(panel, rest)).toMatch(/^Nothing ran: .* cannot be read. Send from and to.$/);
  });

  test('a v2 panel', async () => {
    const document = v2Sample();
    const spec = JSON.parse(JSON.stringify(document.spec));
    spec.elements['panel-1'].spec.data.spec.queryOptions = { timeShift: '1h', maxDataPoints: 20 };
    const runtime = fakeRuntime();
    runtime.sources.push({ uid: 'prom', name: 'Prom', type: 'prometheus' });
    const { data, sent, error } = await run({ format: 'v2', spec }, { runtime });
    expect(error).toBeUndefined();
    expect(data?.range.to.toISOString()).toBe(at('10T11:00'));
    expect(sent[0].maxDataPoints).toBe(20);
  });
});

describe('a repeated panel', () => {
  const targets = [{ refId: 'A', expr: 'up{v="$v"}', datasource: PROM }];
  const repeated = (value: string[], panel: Json = { repeat: 'v' }) =>
    dashboard([variable('v', value)], targets, panel);
  const CHOOSE =
    'Nothing ran: this panel is repeated for each value of the variable "v". Choose one value and send it in variables. The values: "a", "b".';

  test('needs one of its values, and that is no change', async () => {
    await refused(repeated(['a', 'b']), {}, CHOOSE);
    const { data, sent } = await run(repeated(['a', 'b']), { variables: { v: 'b' } });
    expect(texts(sent[0])).toEqual(['up{v="b"}']);
    expect(data?.pathId).toBe('b$panel-1');
    expect((await run(repeated(['a', 'b']), { variables: { v: ['b'] } })).data?.pathId).toBe('b$panel-1');
    expect((await run(repeated(['a', 'b']), { variables: { v: ['a', 'b'] } })).error).toContain('takes one value here');
  });

  test('SQL gets the value without quotes, as in the panel', async () => {
    const document = dashboard(
      [variable('v', ['a', 'b'])],
      [{ refId: 'A', rawSql: "SELECT '$v'", datasource: READER }],
      {
        repeat: 'v',
      }
    );
    expect(texts((await run(document, { variables: { v: 'b' }, marked: [READER.uid] })).sent[0])).toEqual([
      "SELECT 'b'",
    ]);
  });

  test('runs with its only value', async () => {
    expect(texts((await run(repeated(['b']))).sent[0])).toEqual(['up{v="b"}']);
  });

  test('another value is a change', async () => {
    const { data } = await run(repeated(['a', 'b']), { variables: { v: 'c' } });
    expect(data?.pathId).toBe('panel-1');
  });

  test('the row can be what is repeated', async () => {
    const row = { id: 9, type: 'row', title: 'R $v', repeat: 'v', collapsed: true, panels: [{ id: 1, targets }] };
    const document = classicWith([row], { templating: { list: [variable('v', ['a', 'b'])] } });
    await refused(document, {}, CHOOSE);
    expect(texts((await run(document, { variables: { v: 'a' } })).sent[0])).toEqual(['up{v="a"}']);
  });

  test('a panel that does not use the variable is the same everywhere', async () => {
    const document = dashboard([variable('v', ['a', 'b'])], [{ refId: 'A', expr: 'up', datasource: PROM }], {
      repeat: 'v',
    });
    expect((await run(document)).data?.pathId).toBe('a$panel-1');
  });
});

describe('a panel on the open page', () => {
  const targets = [{ refId: 'A', expr: 'up{v=~"$v"}' }];
  const document = dashboard([variable('v', ['a', 'b'])], [{ ...targets[0], datasource: PROM }]);
  const onPage = (panels: SceneObject[], ...variables: SceneObject[]) =>
    fakePage(dashboardScene(panels, { $variables: sceneVariables(...variables) })).panels('dash', 1);
  const v = sceneVariable('v', ['x', 'y'], { isMulti: true });

  test('gives what it shows, and nothing runs', async () => {
    const { data, sent } = await run(document, { open: onPage([scenePanel({ queries: targets })], v) });
    expect(data).toMatchObject({ from: 'page', frames: [SHOWN], range: PAGE_RANGE, queries: [] });
    expect(data?.values.get('v')?.value).toEqual(['x', 'y']);
    expect(sent).toEqual([]);
  });

  test('reports the errors that the page keeps with the data, once each', async () => {
    const failed = { refId: 'B', message: 'boom' };
    const data = { state: LoadingState.Done, series: [SHOWN], timeRange: PAGE_RANGE };
    const panel = scenePanel({
      queries: targets,
      data: {
        ...data,
        errors: [failed, { refId: 'C', data: { message: 'inner' } }, 'junk'],
        error: { message: 'boom' },
      },
    });
    const { data: answer, sent } = await run(document, { open: onPage([panel], v) });
    expect(answer).toMatchObject({
      from: 'page',
      frames: [SHOWN],
      errors: [failed, { refId: 'C', message: 'inner' }],
    });
    expect(sent).toEqual([]);
    // data without errors stays as it was
    expect((await run(document, { open: onPage([scenePanel({ queries: targets })], v) })).data?.errors).toEqual([]);
  });

  test('reports the failures of a panel that failed on the page, and runs nothing', async () => {
    const panel = scenePanel({
      queries: targets,
      data: {
        state: LoadingState.Error,
        series: [],
        timeRange: PAGE_RANGE,
        errors: [{ refId: 'A', message: 'bad' }],
      },
    });
    const { data, sent } = await run(document, { open: onPage([panel], v) });
    expect(data).toMatchObject({ from: 'page', frames: [], errors: [{ refId: 'A', message: 'bad' }] });
    expect(sent).toEqual([]);
    // with the rows of other queries on the page, a run gives them too
    const partly = scenePanel({
      queries: targets,
      data: {
        state: LoadingState.Error,
        series: [SHOWN],
        timeRange: PAGE_RANGE,
        errors: [{ refId: 'B', message: 'bad' }],
      },
    });
    expect((await run(document, { open: onPage([partly], v) })).data).toMatchObject({ from: 'open-query' });
  });

  test('without data its queries run with the variables of the page', async () => {
    const panel = scenePanel({ queries: targets, isStale: true });
    const { data, sent } = await run(document, { open: onPage([panel], v) });
    expect(data).toMatchObject({ from: 'open-query', frames: [RESULT], range: PAGE_RANGE });
    // grafana fills them in itself
    expect(texts(sent[0])).toEqual(['up{v=~"$v"}']);
    expect(sent[0].scopedVars.__sceneObject?.value).toBe(panel);
    expect(sent[0].scopedVars.v).toBeUndefined();
    expect(sent[0].timezone).toBe('utc');
  });

  test('a change of the model runs them again', async () => {
    const open = onPage([scenePanel({ queries: targets })], v);
    const changed = await run(document, { open, variables: { v: ['z.1', 'y'] } });
    expect(changed.data).toMatchObject({ from: 'open-query', range: PAGE_RANGE });
    expect(texts(changed.sent[0])).toEqual(['up{v=~"(z\\\\.1|y)"}']);
    expect(changed.sent[0].scopedVars.v).toMatchObject({ value: ['z.1', 'y'] });
    const range = await run(document, { open, to: '2026-01-01T00:30:00Z' });
    expect(range.data?.from).toBe('open-query');
    expect([range.sent[0].range.from.toISOString(), range.sent[0].range.to.toISOString()]).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:30:00.000Z',
    ]);
    expect((await run(document, { open, variables: { v: ['x', 'y'] } })).data?.from).toBe('page');
  });

  test('a value that still loads is refused', async () => {
    const open = onPage([scenePanel({ queries: targets, isStale: true })], sceneVariable('v', 'x', { loading: true }));
    await refused(document, { open }, 'the page is still loading its values');
  });

  test('filters of the page cannot be added to a run', async () => {
    const filter = sceneVariable('f', '', { type: 'adhoc', filters: [{ key: 'a' }] });
    const REASON = 'the page has filters that only Grafana can add';
    await refused(document, { open: onPage([scenePanel({ queries: targets, isStale: true })], v, filter) }, REASON);
    const open = onPage([scenePanel({ queries: targets })], v, filter);
    expect((await run(document, { open })).data?.from).toBe('page');
    await refused(document, { open, variables: { v: 'z' } }, REASON);
  });

  test('the open runner cannot reproduce a default grouping stored as an origin filter', async () => {
    const grouping = sceneVariable('f', '', {
      type: 'adhoc',
      filters: [],
      originFilters: [{ key: 'job', operator: 'groupBy' }],
    });
    const open = onPage([scenePanel({ queries: targets, isStale: true })], v, grouping);
    await refused(document, { open }, 'the page has filters that only Grafana can add');
  });

  test('a panel that shows another one gives what is on the page and never runs', async () => {
    const source = { type: 'datasource', uid: '-- Dashboard --' };
    const onlyShown = (isStale: boolean) =>
      onPage([scenePanel({ datasource: source, queries: [{ refId: 'A', panelId: 2 }], isStale })]);
    const REASON = 'shows the data of another panel';
    expect((await run(document, { open: onlyShown(false) })).data).toMatchObject({ from: 'page', frames: [SHOWN] });
    await refused(document, { open: onlyShown(true) }, REASON);
    await refused(document, { open: onlyShown(false), from: '2025-12-31T00:00:00Z' }, REASON);
  });

  const clones = (isStale = false) =>
    ['x', 'y'].map((value, index) =>
      scenePanel({
        key: index === 0 ? 'panel-1' : 'panel-1-clone-1',
        pathId: `${value}$panel-1`,
        queries: targets,
        isStale,
        variables: sceneVariables(sceneVariable('v', value, { isMulti: true })),
      })
    );

  test('of a repeated one the model chooses a value', async () => {
    await refused(
      document,
      { open: onPage(clones(), v) },
      'Choose one value and send it in variables. The values: "x", "y".'
    );
    const { data } = await run(document, { open: onPage(clones(), v), variables: { v: 'y' } });
    expect(data).toMatchObject({ from: 'page', pathId: 'y$panel-1' });
    const scenes = clones(true);
    const ran = await run(document, { open: onPage(scenes, v), variables: { v: ['y'] } });
    expect(ran.data?.from).toBe('open-query');
    expect(ran.sent[0].scopedVars.__sceneObject?.value).toBe(scenes[1]);
    const other = await run(document, { open: onPage(clones(), v), variables: { v: 'z' } });
    expect(other.data?.from).toBe('open-query');
    expect(texts(other.sent[0])).toEqual(['up{v=~"z"}']);
  });

  test('a time range of the panel that is not computed yet', async () => {
    installClock({ now: Date.UTC(2026, 0, 10, 12) });
    const own = new SceneObject({ value: PAGE_RANGE, timeFrom: '2h' }, false);
    const open = onPage([scenePanel({ queries: targets, timeRange: own })], v);
    const { data } = await run(document, { open });
    expect(data).toMatchObject({ from: 'open-query', hasOwnRange: true });
    expect(data?.range.from.toISOString()).toBe('2026-01-10T10:00:00.000Z');
    restoreClock();
  });
});

describe('the queries of the open page, when they are not on the screen', () => {
  const sql = { refId: 'A', rawSql: 'SELECT 1', datasource: READER };
  const prom = { refId: 'A', expr: 'up', datasource: PROM };
  const needsApproval = /needs the approval of the user.*run_sql/;
  const openWith = (scene: Parameters<typeof scenePanel>[0]) =>
    fakePage(dashboardScene([scenePanel({ isStale: true, datasource: null, ...scene })])).panels('dash', 1);

  test.each(['SELECT 1', 'SELECT 2'])(
    'SQL needs approval whether or not it matches the saved text: %s',
    async (rawSql) => {
      const document = dashboard([], [sql]);
      const open = openWith({ queries: [{ ...sql, rawSql }] });
      await refused(document, { open }, needsApproval);
      const { data, sent } = await run(document, { open, marked: [READER.uid] });
      expect(data?.from).toBe('open-query');
      expect(texts(sent[0])).toEqual([rawSql]);
    }
  );

  test('an expired read-only mark refuses a fresh open SQL read', async () => {
    const document = dashboard([], [sql]);
    const open = openWith({ queries: [sql] });
    const reader = {
      server: { namespace: () => 'default', send: vi.fn() },
      runtime: fakeRuntime(),
      readOnlySqlSources: () => [READER.uid],
      confirmUnseen: () => Promise.reject(new Error('gone')),
    };
    await expect(
      readPanelData(reader, { document, panel: readDashboard(document).panels[0], open }, new AbortController().signal)
    ).rejects.toThrow(/could not be confirmed/);
    expect(reader.runtime.sent).toEqual([]);
  });

  test('only the independently identified open library runner is needed for an open read', async () => {
    const document = dashboard([], [], { libraryPanel: { uid: 'lib1', name: 'Lib one' } });
    const open = openWith({ queries: [prom] });
    const { data, sent } = await run(document, { open });
    expect(data?.from).toBe('open-query');
    expect(texts(sent[0])).toEqual(['up']);

    const ambiguous = openWith({ queries: [prom, { refId: 'B', expr: '{}', datasource: LOKI }] });
    await refused(document, { open: ambiguous }, /cannot be read with certainty/);
  });

  test('uncertain targets can be observed on the screen', async () => {
    const open = openWith({
      queries: [{ ...prom, datasource: 'Prometheus' }],
      isStale: false,
    });
    const { data, sent } = await run(dashboard([], [prom]), { open });
    expect(data).toMatchObject({ from: 'page', frames: [SHOWN] });
    expect(sent).toEqual([]);
  });

  test('refuses when no repeated panel matches the requested combination', async () => {
    const both = { ...prom, expr: 'up{v="$v", w="$w"}' };
    const document = dashboard([variable('v', ['x']), variable('w', ['q'])], [both]);
    const clone = (index: number, v: string, w: string) =>
      scenePanel({
        key: index === 0 ? 'panel-1' : `panel-1-clone-${index}`,
        pathId: `${v}${w}$panel-1`,
        isStale: true,
        queries: [both],
        variables: sceneVariables(sceneVariable('v', v), sceneVariable('w', w)),
      });
    const open = fakePage(dashboardScene([clone(0, 'x', 'p'), clone(1, 'y', 'q')])).panels('dash', 1);
    await refused(document, { open, variables: { v: 'x', w: 'q' } }, 'no repeated panel on the page');
  });

  test('an abort while a closed library definition loads gives no result', async () => {
    const controller = new AbortController();
    const reason = new Error('stopped');
    const server = {
      namespace: () => 'default',
      send: async () => {
        controller.abort(reason);
        throw reason;
      },
    };
    const runtime = fakeRuntime();
    const document = dashboard([], [], { libraryPanel: { uid: 'lib1', name: 'Lib one' } });
    const reader = { server, runtime, readOnlySqlSources: () => [], confirmUnseen: async () => {} };
    const request = { document, panel: readDashboard(document).panels[0] };
    await expect(readPanelData(reader, request, controller.signal)).rejects.toBe(reason);
    expect(runtime.sent).toEqual([]);
  });
});

describe('a v2 query that names its own source, refId or hidden state in its settings', () => {
  const sql = { rawSql: 'SELECT 1', datasource: READER };
  const sent = async (queries: Json[]) =>
    (await run(v2Document(queries), { marked: [READER.uid] })).sent.flatMap(({ targets }) => targets);

  test.each<[string, Json[], Json[]]>([
    ['its own source', [v2Query('A', PROM, sql)], [{ refId: 'A', datasource: READER, rawSql: 'SELECT 1' }]],
    [
      'the source of the first query, when the panel names one source',
      [v2Query('A', PROM, { expr: 'up' }), v2Query('B', PROM, { expr: '{}', datasource: LOKI })],
      [
        { refId: 'A', datasource: PROM, expr: 'up' },
        { refId: 'B', datasource: PROM, expr: '{}' },
      ],
    ],
    [
      'the source of the first query, also when that is its own',
      [v2Query('A', PROM, sql), v2Query('B', PROM, { expr: 'up' })],
      [
        { refId: 'A', datasource: READER, rawSql: 'SELECT 1' },
        { refId: 'B', datasource: READER, expr: 'up' },
      ],
    ],
    [
      'each its own in a panel with several sources',
      [v2Query('A', PROM, { expr: 'up' }), v2Query('B', LOKI, sql)],
      [
        { refId: 'A', datasource: PROM, expr: 'up' },
        { refId: 'B', datasource: READER, rawSql: 'SELECT 1' },
      ],
    ],
    [
      'the source of the panel beside an expression',
      [v2Query('A', PROM, sql), v2Query('B', EXPRESSION, { type: 'math', expression: '$A' })],
      [],
    ],
    [
      'its own refId and hidden state',
      [v2Query('A', PROM, { expr: 'up', refId: 'X', hide: true })],
      [{ refId: 'X', hide: true, datasource: PROM, expr: 'up' }],
    ],
    [
      'null in a panel with several sources, which Grafana never sends',
      [v2Query('A', PROM, { expr: 'up', datasource: null }), v2Query('B', LOKI, { expr: '{}' })],
      [{ refId: 'B', datasource: LOKI, expr: '{}' }],
    ],
  ])('what is sent: %s', async (_, queries, expected) => {
    expect(await sent(queries)).toEqual(expected);
  });

  test.each<[string, Json[]]>([
    ['a source by its name', [v2Query('A', PROM, { ...sql, datasource: 'Postgres reader' })]],
    ['an empty source', [v2Query('A', PROM, { ...sql, datasource: {} })]],
    ['a uid that is no text', [v2Query('A', PROM, { ...sql, datasource: { uid: 7 } })]],
    ['a hidden state that is no boolean', [v2Query('A', PROM, { expr: 'up', hide: 'yes' })]],
    ['a refId that is no text', [v2Query('A', PROM, { expr: 'up', refId: 7 })]],
    [
      'one of several queries',
      [v2Query('A', PROM, { expr: 'up' }), v2Query('B', PROM, { ...sql, datasource: 'Postgres reader' })],
    ],
    [
      'an expression first and a source of only a type',
      [v2Query('A', EXPRESSION, { type: 'math', expression: '1' }), v2Query('B', { type: READER.type }, sql)],
    ],
  ])('nothing runs for a saved panel that is not certain: %s', async (_, queries) => {
    await refused(v2Document(queries), {}, /^Nothing ran: Grafana's choice of the data source/);
  });

  test('a known open destination can run when the saved definition is uncertain', async () => {
    const document = v2Document([v2Query('A', PROM, { ...sql, datasource: 'Postgres reader' })]);
    const queries = [{ refId: 'A', hide: false, datasource: PROM, expr: 'up' }];
    const open = fakePage(dashboardScene([scenePanel({ isStale: true, datasource: null, queries })])).panels('dash', 1);
    const { data } = await run(document, { open });
    expect(data?.from).toBe('open-query');
  });

  test('an uncertain v2 scene destination does not run', async () => {
    const datasource = 'Postgres reader';
    const document = v2Document([v2Query('A', PROM, { ...sql, datasource })]);
    const open = fakePage(
      dashboardScene([scenePanel({ isStale: true, datasource: null, queries: [{ ...sql, datasource, refId: 'A' }] })])
    ).panels('dash', 1);
    await refused(document, { open, marked: [READER.uid] }, /cannot be read with certainty/);
  });

  test('a hidden v2 SQL query still needs approval on the open page', async () => {
    const document = v2Document([v2Query('A', PROM, { ...sql, hide: true })]);
    const queries = [{ refId: 'A', hide: true, datasource: READER, rawSql: 'SELECT 1' }];
    const open = fakePage(dashboardScene([scenePanel({ isStale: true, datasource: null, queries })])).panels('dash', 1);
    await refused(document, { open }, /needs the approval of the user/);
    const { data, sent: asked } = await run(document, { open, marked: [READER.uid] });
    expect(data?.from).toBe('open-query');
    expect(asked[0].targets).toEqual([{ refId: 'A', hide: true, datasource: READER, rawSql: 'SELECT 1' }]);
  });
});

describe('what comes back', () => {
  const document = dashboard([], [{ refId: 'A', expr: 'up', datasource: PROM }]);
  const { Loading, Streaming, Done, Error: Failed } = LoadingState;

  test('the last packet counts', async () => {
    const runtime = fakeRuntime([
      { state: Loading },
      { state: Streaming, series: [SHOWN] },
      { state: Done, series: [RESULT] },
    ]);
    expect((await run(document, { runtime })).data).toMatchObject({ frames: [RESULT], errors: [], isPartial: false });
  });

  test('errors are named, and the other queries keep their data', async () => {
    const errors = [{ refId: 'B', message: 'bad\nquery' }, { data: { message: 'worse' } }, {}];
    const runtime = fakeRuntime([{ state: Failed, series: [RESULT], errors }]);
    expect((await run(document, { runtime })).data).toMatchObject({
      frames: [RESULT],
      errors: [{ refId: 'B', message: 'bad\nquery' }, { message: 'worse' }, { message: 'no reason given' }],
    });
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Grafana still sends it
    const single = fakeRuntime([{ state: Failed, error: { message: 'alone' } }]);
    expect((await run(document, { runtime: single })).data?.errors).toEqual([{ message: 'alone' }]);
    expect((await run(document, { runtime: fakeRuntime([{ state: Failed }]) })).data?.errors).toEqual([
      { message: 'no reason given' },
    ]);
  });

  test('too many series are refused', async () => {
    const runtime = fakeRuntime([{ state: Done, series: Array.from({ length: 2001 }, () => RESULT) }]);
    expect((await run(document, { runtime })).error).toContain(
      'too large to read: 2001 series or tables, and the limit is 2000'
    );
  });

  test('too many series on the page are refused too', async () => {
    const series = Array.from({ length: 2001 }, () => SHOWN);
    const data = { state: Done, series, timeRange: PAGE_RANGE };
    const open = fakePage(dashboardScene([scenePanel({ data })])).panels('dash', 1);
    expect((await run(document, { open })).error).toContain('the limit is 2000');
  });

  test('an abort cancels the requests, and nothing arrives later', async () => {
    const controller = new AbortController();
    const runtime = fakeRuntime([{ state: Loading }]);
    const result = readPanelData(
      {
        server: { namespace: () => '', send: vi.fn() },
        runtime,
        readOnlySqlSources: () => [],
        confirmUnseen: async () => {},
      },
      { document, panel: readDashboard(document).panels[0] },
      controller.signal
    );
    await new Promise((resolve) => setTimeout(resolve));
    expect(runtime.sent).toHaveLength(1);
    expect(runtime.unsubscribe).not.toHaveBeenCalled();
    const reason = new Error('stopped');
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(runtime.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test('an aborted call sends nothing', async () => {
    const signal = AbortSignal.abort(new Error('stopped'));
    const { error, sent } = await run(document, { signal });
    expect(error).toBe('stopped');
    expect(sent).toEqual([]);
  });

  test.each([
    ['nothing', [{ state: Loading }], undefined, 'No answer within 60 s. Use a shorter time range.'],
    ['a part', [{ state: Streaming, series: [SHOWN] }], true, undefined],
  ])('the deadline ends the run with %s', async (_, packets, isPartial, error) => {
    installClock();
    const runtime = fakeRuntime(packets);
    const result = run(document, { runtime });
    await clock.tickAsync(60_000);
    const { data, error: message } = await result;
    expect(data?.isPartial).toBe(isPartial);
    expect(message).toBe(error);
    expect(runtime.unsubscribe).toHaveBeenCalledTimes(1);
    restoreClock();
  });
});
