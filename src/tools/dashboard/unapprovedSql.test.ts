import { describe, expect, test } from 'bun:test';
import type { ReadTool, WriteTool } from '../../contracts';
import { testContext } from '../query/testGrafana';
import { ChangeMemory } from './changeMemory';
import { VISUALIZATIONS } from './description';
import { QUERYLESS } from './visualizations';
import { openDashboard, readDashboard, type DashboardDocument } from './document';
import { createDashboardTools } from './index';
import type { JsonObject } from './json';
import { AUTO_GRID, classicSample, ROWS, TABS, v2Sample } from './testDashboards';
import { dashboardScene, fakePage, fakeRuntime, scenePanel } from './testPage';
import { fakeServer } from './testServer';

// walks over every query that the descriptions of the model can bring into a dashboard, through every step of the
// tools, and looks at what leaves the page

/** In each text of the model and of the saved SQL. */
const SQL = 'DELETE FROM walked';
const SOURCES = [
  { uid: 'pg', name: 'Orders DB', type: 'grafana-postgresql-datasource' },
  { uid: 'my', name: 'My', type: 'mysql' },
  { uid: 'ms', name: 'Ms', type: 'mssql' },
  { uid: 'test', name: 'Test', type: 'grafana-testdata-datasource' },
];
const OTHERS = [
  { uid: 'prom', name: 'Prom', type: 'prometheus' },
  { uid: 'prom-2', name: 'Prom 2', type: 'prometheus' },
  { uid: 'loki', name: 'Loki', type: 'loki' },
  { uid: 'tempo', name: 'Tempo', type: 'tempo' },
];

/** A query in the language of the source, as a panel and a variable take it. */
const written = (uid: string) => (uid === 'test' ? { query_object: { sql: `${SQL} $v` } } : { query: `${SQL} $v` });

const panelOf = (visualization: string, uid: string) =>
  visualization === 'text'
    ? { title: 'T', visualization, text: SQL }
    : QUERYLESS.has(visualization)
      ? { title: visualization, visualization }
      : {
          title: visualization,
          visualization,
          datasource: uid,
          queries: [
            { ref_id: 'A', ...written(uid) },
            { ref_id: 'B', hidden: true, ...written(uid) },
            { ref_id: 'C', datasource: 'prom', query: 'up' },
          ],
        };

const variablesOf = (uid: string) => [
  { name: 'v', type: 'constant', value: SQL },
  { name: 'q', type: 'query', datasource: uid, ...written(uid) },
  { name: 'c', type: 'custom', values: [SQL, 'other'] },
  { name: 'ds', type: 'datasource', datasource_type: SOURCES.find((source) => source.uid === uid)!.type },
];

/** With an annotation and a panel that use the variable v, and the variable itself. */
function withSaved(document: DashboardDocument, uid: string): DashboardDocument {
  const { type } = SOURCES.find((source) => source.uid === uid)!;
  const { format, spec } = JSON.parse(JSON.stringify(document)) as { format: 'classic' | 'v2'; spec: any };
  const query = {
    kind: 'DataQuery',
    group: type,
    version: 'v0',
    datasource: { name: uid },
    spec: { rawSql: `${SQL} $v` },
  };
  if (format === 'v2') {
    spec.annotations = [{ kind: 'AnnotationQuery', spec: { name: 'deploys', enable: true, query } }];
    spec.variables.push({ kind: 'ConstantVariable', spec: { name: 'v', query: 'old', current: { value: 'old' } } });
    spec.elements['panel-1'].spec.data.spec.queries[0].spec.query = query;
  } else {
    const datasource = { uid, type };
    spec.annotations = { list: [{ name: 'deploys', enable: true, datasource, rawQuery: `${SQL} $v` }] };
    spec.templating.list.push({ name: 'v', type: 'constant', query: 'old' });
    const saved = spec.panels.find((panel: JsonObject) => panel.id === 1);
    Object.assign(saved, { datasource, targets: [{ refId: 'A', rawSql: `${SQL} $v` }] });
  }
  return openDashboard(format, spec);
}

const DOCUMENTS: Array<[string, () => DashboardDocument]> = [
  ['classic', classicSample],
  ['v2 grid', () => v2Sample()],
  ['v2 auto grid', () => v2Sample(AUTO_GRID)],
  ['v2 rows', () => v2Sample(ROWS)],
  ['v2 tabs', () => v2Sample(TABS)],
];

function editsFor(document: DashboardDocument, uid: string): object[][] {
  const panels = readDashboard(document).panels.filter(
    ({ libraryPanel, queries }) => !libraryPanel && queries.length > 0
  );
  const [, query, custom, ds] = variablesOf(uid);
  return [
    [{ action: 'update_variable', variable: { name: 'v', value: SQL } }],
    [
      { action: 'add_variable', variable: query },
      { action: 'add_variable', variable: custom },
      { action: 'add_variable', variable: ds },
    ],
    [{ action: 'update_variable', variable: { name: 'job', datasource: uid, ...written(uid) } }],
    [
      { action: 'set_dashboard', title: SQL, time_from: 'now-2d' },
      { action: 'remove_panel', panel_id: panels[0].id },
    ],
    VISUALIZATIONS.map((visualization) => ({ action: 'add_panel', panel: panelOf(visualization, uid) })),
    ...panels.map(({ id, queries }) => [
      {
        action: 'update_panel',
        panel_id: id,
        panel: {
          queries: [
            ...queries.map(({ refId }) => ({ ref_id: refId, datasource: uid, ...written(uid) })),
            { ref_id: 'NEW', datasource: uid, hidden: true, ...written(uid) },
          ],
        },
      },
    ]),
  ];
}

function setUp(
  uid: string,
  marked: string[],
  panel = scenePanel({ datasource: { uid }, queries: [{ refId: 'A', rawSql: SQL }] })
) {
  const runtime = fakeRuntime();
  runtime.sources = [...SOURCES, ...OTHERS];
  const server = fakeServer();
  // the library panel of the samples
  const datasource = { uid, type: SOURCES.find((source) => source.uid === uid)!.type };
  server.library.set('lib-1', { datasource, targets: [{ refId: 'LIB', rawSql: `${SQL} $v`, datasource }] });
  const page = fakePage(dashboardScene([panel], { version: 1e9 }));
  const { tools } = createDashboardTools({
    readOnlySqlSources: () => marked,
    confirmUnseen: async () => {},
    server,
    runtime,
    page,
    changes: new ChangeMemory(),
  });
  const cards: string[] = [];
  /** Every path of one call: the card, the same call again, the save, the undo and the card of the undo. */
  const walk = async (name: string, args: object, dashboard?: string) => {
    const context = testContext();
    const find = (wanted: string) => tools.find((tool) => tool.name === wanted) as WriteTool;
    for (const _ of ['card', 'the same call again']) {
      const { changes } = await find(name).preview(args, context);
      cards.push(...changes.map(({ setting, after }) => `${setting} = ${after}`));
    }
    expect((await find(name).execute(args, context)).isError).toBe(false);
    const undone = { dashboard: dashboard ?? [...server.dashboards.keys()].at(-1) };
    await find('undo_dashboard_change').preview(undone, context);
    expect((await find('undo_dashboard_change').execute(undone, context)).isError).toBe(false);
  };
  return { runtime, server, page, tools, walk, cards };
}

/** Panels, variables and annotations that were walked, as the diff names them. */
const checked = (cards: string[]) =>
  new Set(cards.filter((line) => /: check = not checked/.test(line)).map((line) => line.split(' ')[0]));

describe.each(SOURCES.map(({ uid }) => uid))('nothing is sent to the source %s without a mark', (uid) => {
  const expectSilence = ({ runtime, server }: ReturnType<typeof setUp>) => {
    const asked = runtime.sent.flatMap(({ targets }) => targets.map(({ datasource }) => datasource?.uid));
    expect(asked.filter((source) => SOURCES.some((item) => item.uid === source))).toEqual([]);
    expect(JSON.stringify(runtime.sent.map(({ targets }) => targets))).not.toContain(SQL);
    for (const { method, path, body } of server.requests) {
      expect(path).not.toMatch(/ds\/query|resources|datasources/);
      const isSave = (method === 'PUT' || method === 'POST') && /\/dashboards(\/\w+)?$/.test(path);
      expect(isSave || !JSON.stringify([path, body]).includes('walked')).toBe(true);
    }
  };

  test('a new dashboard with every visualization and variable', async () => {
    const tools = setUp(uid, []);
    const panels = VISUALIZATIONS.map((visualization) => panelOf(visualization, uid));
    await tools.walk('create_dashboard', { dashboard: { title: SQL, variables: variablesOf(uid), panels } });
    expectSilence(tools);
    expect(checked(tools.cards)).toEqual(new Set(['Panel', 'Variable']));
    // the queries beside them ran, so the runtime of this test does see what is sent
    expect(tools.runtime.sent).toHaveLength(2 * (VISUALIZATIONS.length - QUERYLESS.size));
  });

  test.each(DOCUMENTS)('every edit of a dashboard: %s', async (_, sample) => {
    const tools = setUp(uid, []);
    const document = withSaved(sample(), uid);
    const version = document.format === 'v2' ? 'v2' : 'v1';
    for (const edits of editsFor(document, uid)) {
      tools.server.put('dash', document.spec, { version });
      await tools.walk('edit_dashboard', { dashboard: 'dash', edits }, 'dash');
      expectSilence(tools);
    }
    expect(checked(tools.cards)).toEqual(new Set(['Panel', 'Variable', 'Annotation']));
    const sentences = tools.cards.filter(
      (line) => /: check = /.test(line) && line.includes('Grafana runs this query when the dashboard opens or reloads')
    );
    expect(sentences.length).toBeGreaterThan(20);
    const shared = tools.cards.filter((line) =>
      line.startsWith('Panel "Shared": query LIB (uses the changed variable "v")')
    );
    expect(shared.filter((line) => line.endsWith(`rawSql:\n${SQL} $v`)).length).toBeGreaterThan(0);
  });

  test.each(DOCUMENTS)('open and closed reads of saved SQL send nothing: %s', async (_, sample) => {
    const document = withSaved(sample(), uid);
    const edited = scenePanel({ datasource: { uid }, queries: [{ refId: 'A', rawSql: SQL }], isStale: true });
    const setup = setUp(uid, [], edited);
    const { tools, server, page, runtime } = setup;
    server.put('dash', document.spec, { version: document.format === 'v2' ? 'v2' : 'v1' });
    const read = (name: string) =>
      (tools.find((tool) => tool.name === name) as ReadTool).execute({ dashboard: 'dash', panel: 1 }, testContext());
    for (const name of ['read_dashboard', 'read_panel_data', 'read_panel_data']) {
      const { isError, display } = await read(name);
      expect([isError, display?.kind]).toEqual(name === 'read_panel_data' ? [true, 'link'] : [false, undefined]);
    }
    expectSilence(setup);
    page.scene = undefined;
    const { isError, display } = await read('read_panel_data');
    expect([isError, display?.kind, runtime.sent.length]).toEqual([true, 'link', 0]);
  });

  test('with a mark the panels are checked, and still no query of a variable or an annotation', async () => {
    const tools = setUp(uid, [uid]);
    const document = withSaved(v2Sample(), uid);
    tools.server.put('dash', document.spec, { version: 'v2' });
    const edits = [
      { action: 'update_variable', variable: { name: 'v', value: 'new' } },
      { action: 'add_variable', variable: variablesOf(uid)[1] },
    ];
    await tools.walk('edit_dashboard', { dashboard: 'dash', edits }, 'dash');
    // only SQL sources can be marked
    const sent = tools.runtime.sent.map(({ targets }) => targets.map(({ refId }) => refId));
    expect(sent).toEqual(uid === 'test' ? [] : [['A'], ['LIB'], ['A'], ['LIB']]);
    expect(checked(tools.cards)).toEqual(
      new Set(uid === 'test' ? ['Panel', 'Variable', 'Annotation'] : ['Variable', 'Annotation'])
    );
  });
});
