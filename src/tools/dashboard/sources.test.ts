import { describe, expect, test } from 'bun:test';
import { diffDashboards } from './diff';
import { readDashboard, type DashboardDocument } from './document';
import { applyEdits, createDashboard } from './edit';
import { getIn, setIn, type JsonObject, type JsonPath } from './json';
import { summarizeDashboard, summarizePanel } from './summary';
import { classicWith, freeze, resolve, v2Sample } from './testDashboards';

const PROM = { type: 'prometheus', uid: 'prom' };
const OTHER = { type: 'prometheus', uid: 'prom-2' };
const LOKI = { type: 'loki', uid: 'loki' };
const MIXED = { type: 'mixed', uid: '-- Mixed --' };
const EXPRESSION = { type: '__expr__', uid: '__expr__' };
const BUILT_IN = { type: 'datasource', uid: 'grafana' };
const NOT_SENT = 'not sent';

/** A panel with the queries A, B and so on. Undefined leaves the data source out. */
function classicPanel(datasource: unknown, sources: unknown[], rest: JsonObject = {}): DashboardDocument {
  const targets = sources.map((source, index) => ({
    refId: 'ABC'[index],
    expr: 'up',
    ...(source !== undefined && { datasource: source }),
  }));
  return classicWith(
    [{ id: 1, title: 'P', type: 'stat', ...(datasource !== undefined && { datasource }), targets }],
    rest
  );
}

const V2_QUERIES: JsonPath = ['elements', 'panel-1', 'spec', 'data', 'spec', 'queries'];

function v2Panel(...sources: Array<{ group?: string; name?: string }>): DashboardDocument {
  const queries = sources.map(({ group, name }, index) => ({
    kind: 'PanelQuery',
    spec: {
      refId: 'ABC'[index],
      hidden: false,
      query: {
        kind: 'DataQuery',
        version: 'v0',
        ...(group !== undefined && { group }),
        ...(name !== undefined && { datasource: { name } }),
        spec: { expr: 'up' },
      },
    },
  }));
  return { format: 'v2', spec: freeze(setIn(v2Sample().spec, V2_QUERIES, queries)) as JsonObject };
}

const queriesOf = (document: DashboardDocument) => readDashboard(document).panels[0].queries;
const asked = (document: DashboardDocument) =>
  queriesOf(document).map(({ datasource, notSent }) => (notSent ? NOT_SENT : datasource));
const edit = (document: DashboardDocument, ...edits: object[]) => applyEdits(document, edits, resolve);
const update = (panel: object) => ({ action: 'update_panel', panel_id: 1, panel });

describe('the data source that Grafana asks', () => {
  test.each<[string, unknown, unknown[], unknown[]]>([
    ['the one of the panel, not that of the query', PROM, [LOKI], [PROM]],
    ['the one of the panel, for a query with none', LOKI, [undefined], [LOKI]],
    ['the one of the panel, for a query with null', LOKI, [null], [LOKI]],
    ['the one of the panel, for a query with only a type', LOKI, [{ type: 'prometheus' }], [LOKI]],
    ['the one of the query, when the panel has none', undefined, [LOKI], [LOKI]],
    ['the default one, when nothing is written', undefined, [undefined], [{}]],
    ['the one of the panel by its name', 'Orders DB', [PROM], [{ name: 'Orders DB' }]],
    ['the one that a variable chooses', { uid: '${ds}' }, [LOKI], [{ uid: '${ds}' }]],
    ['the one of the panel, beside an expression', PROM, [LOKI, undefined, EXPRESSION], [PROM, PROM, EXPRESSION]],
    ['the one of the query, when the panel has only a type', { type: 'prometheus' }, [OTHER], [OTHER]],
    ['none for a query without one in a mixed panel', MIXED, [LOKI, undefined], [LOKI, NOT_SENT]],
    ['none for a query without one beside another, panel with null', null, [undefined, LOKI], [NOT_SENT, LOKI]],
    // the rest is from the source of grafana and not measured
    ['its own for each query, when the panel has none', null, [PROM, LOKI], [PROM, LOKI]],
    ['the default one, for the only query of a mixed panel', MIXED, [undefined], [{}]],
    ['the default one, beside an expression', undefined, [undefined, EXPRESSION], [{}, EXPRESSION]],
    [
      'none, when the panel has only a type and another query a uid',
      { type: 'loki' },
      [undefined, PROM],
      [NOT_SENT, PROM],
    ],
    ['none for a query that names the mixed one', MIXED, [PROM, MIXED], [PROM, NOT_SENT]],
    // measured: a type `datasource` alone stands for the source that is built into grafana
    [
      'the built-in one, also when the query names another',
      { type: 'datasource' },
      [LOKI, undefined],
      [BUILT_IN, BUILT_IN],
    ],
    ['the built-in one for a query, beside another', MIXED, [{ type: 'datasource' }, PROM], [BUILT_IN, PROM]],
    ['the one with that uid, without a type', { uid: 'loki' }, [PROM], [{ uid: 'loki' }]],
  ])('classic: %s', (_, datasource, sources, expected) => {
    expect(asked(classicPanel(datasource, sources))).toEqual<typeof expected>(expected);
  });

  test.each<[string, Array<{ group?: string; name?: string }>, unknown[]]>([
    ['the one of that type, for a group without a name', [{ group: 'loki' }], [{ type: 'loki' }]],
    ['the default one, for the only query without both', [{}], [{}]],
    ['none without both beside a query with a name', [{}, { group: 'loki', name: 'loki' }], [NOT_SENT, LOKI]],
    [
      'the one of its type beside another',
      [{ group: 'prometheus' }, { group: 'loki', name: 'loki' }],
      [{ type: 'prometheus' }, LOKI],
    ],
    ['an unknown one as it is written', [{ group: 'loki', name: 'gone' }], [{ type: 'loki', uid: 'gone' }]],
    ['the one that a variable chooses', [{ group: 'loki', name: '${ds}' }], [{ type: 'loki', uid: '${ds}' }]],
    ['the default one, beside an expression', [{}, { group: '__expr__' }], [{}, { type: '__expr__' }]],
    ['the built-in one', [{ group: 'datasource' }], [BUILT_IN]],
  ])('v2: %s', (_, sources, expected) => {
    expect(asked(v2Panel(...sources))).toEqual<typeof expected>(expected);
  });

  // measured with the API version v0alpha1: the migration to schema version 36 writes a data source to every query
  test.each<[string, unknown, unknown[], unknown[]]>([
    ['the last one counts for all', null, [undefined, PROM, LOKI], [LOKI, LOKI, LOKI]],
    ['a mixed panel asks the default one', MIXED, [LOKI, undefined], [LOKI, {}]],
    ['without a panel source a type alone does not count', undefined, [{ type: 'loki' }], [{}]],
    [
      'a panel with only a type gives it to a query without one',
      { type: 'loki' },
      [undefined, PROM],
      [{ type: 'loki' }, PROM],
    ],
  ])('an old classic dashboard: %s', (_, datasource, sources, expected) => {
    expect(asked(classicPanel(datasource, sources, { schemaVersion: 35 }))).toEqual<typeof expected>(expected);
    expect(asked(classicPanel(datasource, sources, { schemaVersion: 36 }))).not.toEqual(expected);
  });
});

// measured: only a type makes Grafana look for the data source of a classic annotation
test.each<[string, unknown, unknown, unknown]>([
  ['uid and type', PROM, PROM, PROM],
  ['only a type', { type: 'prometheus' }, { type: 'prometheus' }, { type: 'prometheus' }],
  ['only a uid', { uid: 'prom' }, {}, {}],
  ['only a name', 'Orders DB', {}, { name: 'Orders DB' }],
  ['the name of a built-in source', '-- Grafana --', {}, {}],
  ['nothing', undefined, {}, {}],
])('the data source of a classic annotation with %s', (_name, datasource, expected, expectedInOld) => {
  const annotations = { list: [{ name: 'Deploys', datasource, expr: 'up' }] };
  const read = (schemaVersion: number) =>
    readDashboard(classicWith([], { annotations, schemaVersion })).annotations[0].query;
  expect(read(36).datasource).toEqual<typeof expected>(expected);
  expect(read(35).datasource).toEqual<typeof expectedInOld>(expectedInOld);
});

test('a classic annotation says which data source it names in vain', () => {
  const annotations = { list: [{ name: 'Deploys', datasource: { uid: 'prom' } }] };
  expect(readDashboard(classicWith([], { annotations })).annotations[0].query).toMatchObject({
    datasource: {},
    ignoredDatasource: { uid: 'prom' },
  });
});

test.each([
  ['a mixed panel', classicPanel(MIXED, [PROM, undefined], { schemaVersion: 35 })],
  ['a panel without a data source', classicPanel(null, [undefined, PROM], { schemaVersion: 35 })],
])('a query that only an old dashboard sends does not stop a change of another one: %s', (_, document) => {
  const [index] = queriesOf(document).flatMap(({ datasource, ignoredDatasource }, position) =>
    datasource.uid === 'prom' && !ignoredDatasource ? [position] : []
  );
  const changed = edit(document, update({ queries: [{ ref_id: 'AB'[index], query: 'down' }] }));
  expect(changed.spec).toEqual<unknown>(setIn(document.spec, ['panels', 0, 'targets', index, 'expr'], 'down'));
});

const WHY =
  'none (Grafana does not send this query, because other queries of the panel name their data source and this one does not)';

describe.each([
  ['classic', classicPanel(MIXED, [LOKI, undefined])],
  ['v2', v2Panel({ group: 'loki', name: 'loki' }, {})],
])('a query that Grafana never sends, in %s', (_, document) => {
  const interval = document.format === 'v2' ? '\nminimum interval: "1m"' : '';
  test('is in the summary, the diff and the queries to check, with the reason', () => {
    expect(summarizeDashboard(document, 10_000)).toContain(`panel 1 query "B", data source ${WHY}: "up"`);
    expect(summarizePanel(document, 1, 10_000)).toContain(`query "B", data source ${WHY}: {"expr":"up"}`);
    const { changes, queries } = diffDashboards(null, document);
    expect(changes.find(({ setting }) => setting.endsWith('query B'))?.after).toBe(
      `data source: ${WHY}${interval}\nexpr:\nup`
    );
    expect(queries.filter(({ kind, panelId }) => kind === 'panel' && panelId === 1)).toMatchObject([
      { query: { refId: 'A', datasource: LOKI } },
      { query: { refId: 'B', datasource: {}, notSent: true } },
    ]);
  });

  test('is sent again without the other one, and the diff says it', () => {
    const changed = edit(document, update({ remove_queries: ['A'] }));
    expect(asked(changed)).toEqual([{}]);
    expect(diffDashboards(document, changed).changes).toContainEqual(
      expect.objectContaining({
        before: `data source: ${WHY}${interval}\nexpr:\nup`,
        after: `data source: the default${interval}\nexpr:\nup`,
      })
    );
  });

  test('does not stop a change of the other one, and can be repaired', () => {
    const changed = edit(document, update({ queries: [{ ref_id: 'A', query: '{a="b"}' }] }));
    const path = document.format === 'classic' ? ['panels', 0, 'targets', 1] : [...V2_QUERIES, 1];
    expect(getIn(changed.spec, path)).toBe(getIn(document.spec, path));
    expect(asked(changed)).toEqual([LOKI, NOT_SENT]);
    expect(() => edit(document, update({ queries: [{ ref_id: 'B', query: 'down' }] }))).toThrow(
      'The data source of query "B" is not known. Send datasource too.'
    );
    const repaired = edit(document, update({ queries: [{ ref_id: 'B', query: 'down', datasource: 'prom' }] }));
    expect(asked(repaired)).toEqual([LOKI, PROM]);
  });

  test('a new query beside it reads from the data source of the others', () => {
    const changed = edit(document, update({ queries: [{ ref_id: 'C', query: '{a="b"}' }] }));
    expect(asked(changed)).toEqual([LOKI, NOT_SENT, LOKI]);
  });
});

describe('no query is built that Grafana does not send', () => {
  const REFUSED = 'The panel would read from several data sources. Send datasource inside each query.';
  const second = update({ queries: [{ ref_id: 'B', query: '{a="b"}', datasource: 'loki' }] });

  test.each([
    ['classic', classicPanel(undefined, [undefined])],
    ['classic with a type', classicPanel({ type: 'prometheus' }, [undefined])],
    ['classic and mixed already', classicPanel(MIXED, [undefined])],
    ['v2', v2Panel({})],
  ])('a second data source beside a query with none is refused: %s', (_, document) => {
    expect(() => edit(document, second)).toThrow(`${REFUSED} Grafana does not send query "A" without one.`);
  });

  test.each([
    ['classic', classicPanel(PROM, [undefined])],
    ['classic with the data source in the query', classicPanel(undefined, [PROM])],
    ['classic and mixed already', classicPanel(MIXED, [PROM])],
    ['v2', v2Panel({ group: 'prometheus', name: 'prom' })],
  ])('one data source becomes two: %s', (_, document) => {
    expect(asked(edit(document, second))).toEqual([PROM, LOKI]);
  });

  test('a query with only a type keeps the default one of that type', () => {
    const changed = edit(classicPanel(undefined, [{ type: 'prometheus' }]), second);
    expect(asked(changed)).toEqual([{ type: 'prometheus' }, LOKI]);
  });

  test('a panel that only lacks the mixed mark is not given one by another change', () => {
    for (const other of [LOKI, undefined]) {
      const document = classicPanel(null, [PROM, other]);
      const changed = edit(document, update({ queries: [{ ref_id: 'A', query: 'down' }] }));
      expect(changed.spec).toEqual<unknown>(setIn(document.spec, ['panels', 0, 'targets', 0, 'expr'], 'down'));
    }
  });

  test.each([undefined, PROM])('a panel source without a uid stays as it is, with %j in the query', (source) => {
    const document = classicPanel({ type: 'prometheus' }, [source]);
    const changed = edit(document, update({ queries: [{ ref_id: 'A', hidden: true }] }));
    expect(changed.spec).toEqual<unknown>(setIn(document.spec, ['panels', 0, 'targets', 0, 'hide'], true));
  });

  test('a source with only a type is not called the default one', () => {
    expect(summarizeDashboard(v2Panel({ group: 'loki' }), 10_000)).toContain(
      'data source the one of type "loki": "up"'
    );
  });

  const panel = (datasource: string) => ({
    title: 'New',
    visualization: 'stat',
    datasource,
    queries: [{ query: 'up' }, { query: '{a="b"}', datasource: 'loki' }],
  });

  test('a new panel with several data sources names each', () => {
    const add = { action: 'add_panel', panel: panel('prom') };
    for (const document of [
      createDashboard({ title: 'T', panels: [panel('prom')] }, resolve),
      edit(classicWith([]), add),
      edit(v2Sample(), add),
    ]) {
      const { queries } = readDashboard(document).panels.find(({ title }) => title === 'New')!;
      expect(queries.map(({ datasource, notSent }) => [datasource, notSent])).toEqual([
        [PROM, undefined],
        [LOKI, undefined],
      ]);
    }
  });

  test('the mixed data source is no data source of a query', () => {
    const withMixed = (uid: string) => (uid === MIXED.uid ? { uid, type: 'prometheus' } : resolve(uid));
    const add = { action: 'add_panel', panel: panel(MIXED.uid) };
    for (const build of [
      () => createDashboard({ title: 'T', panels: [panel(MIXED.uid)] }, withMixed),
      () => applyEdits(v2Sample(), [add], withMixed),
    ]) {
      expect(build).toThrow(REFUSED);
    }
  });
});
