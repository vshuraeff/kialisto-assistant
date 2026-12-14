import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import { installClock, clock, restoreClock } from '../../testClock';
import { createDataFrame, LoadingState, type DataQueryRequest, type PanelData } from '@grafana/data';

import { calls, input, openTestSession, says, toolTexts, until } from '../../agent/testSession';
import type { ApprovalPreview, ToolContext, WriteTool } from '../../contracts';
import { GrafanaError } from '../query';
import { SOURCES, testContext } from '../query/testGrafana';
import type { ServerRequest } from './access';
import { ChangeMemory } from './changeMemory';
import { createDashboardTools } from './index';
import type { JsonObject } from './json';
import { applyPatch, classicWith, readFixture, v2Sample } from './testDashboards';
import { dashboardScene, fakePage, fakeRuntime, UNCHANGED, type FakeRuntime } from './testPage';
import { fakeServer, type FakeServer } from './testServer';

const PROM = { type: 'prometheus', uid: 'lab-prometheus' };
const READER = { type: 'grafana-postgresql-datasource', uid: 'lab-postgres-reader' };
const WRITER = { type: 'grafana-postgresql-datasource', uid: 'lab-postgres-writer' };
const MIXED = { type: 'mixed', uid: '-- Mixed --' };
const INSERT = "INSERT INTO public.settings (key, value)\nVALUES ('probe', 'x')";
const FILE = { 'grafana.app/managedBy': 'classic-file-provisioning' };
const RUNS_ON_OPEN = 'Grafana runs this query when the dashboard opens or reloads';
const OPEN_WARNING = `${RUNS_ON_OPEN}.`;
const LIVE_WARNING =
  "With Grafana Live on, other open pages of this dashboard reload and run their visible panels' queries unless they have unsaved changes.";

const panel = (id: number, settings: JsonObject = {}): JsonObject => ({
  id,
  title: `Panel ${id}`,
  type: 'timeseries',
  datasource: PROM,
  targets: [{ refId: 'A', expr: 'up' }],
  gridPos: { x: 0, y: 8 * id, w: 12, h: 8 },
  ...settings,
});

const shop = (panels: JsonObject[] = [panel(1), panel(2)], rest: JsonObject = {}): JsonObject => ({
  title: 'Shop',
  schemaVersion: 42,
  time: { from: 'now-1h', to: 'now' },
  panels,
  ...rest,
});

type Packet = Partial<PanelData>;
const { Done, Error: Failed } = LoadingState;
const frame = (refId: string, values: number[] = [1]) => createDataFrame({ refId, fields: [{ name: 'v', values }] });
const full = ({ targets }: DataQueryRequest): Packet => ({
  state: Done,
  series: targets.map(({ refId }) => frame(refId)),
});
const failing =
  (message = 'bad "query"') =>
  (): Packet => ({
    state: Failed,
    series: [],
    errors: [{ refId: 'A', message }],
  });

/** Undefined from `answer` stands for a source that never answers. */
function runtimeWith(answer: (request: DataQueryRequest) => Packet | undefined): FakeRuntime {
  const runtime = fakeRuntime();
  runtime.run = (_, request) => {
    runtime.sent.push(request);
    return {
      subscribe: (observer) => {
        const packet = answer(request);
        if (packet) {
          observer.next({ state: Done, series: [], timeRange: request.range, ...packet });
        }
        // grafana ends the stream after the last answer, also when that one is an error
        if (packet && [Done, Failed, undefined].includes(packet.state)) {
          observer.complete();
        }
        return { unsubscribe: runtime.unsubscribe };
      },
    };
  };
  return runtime;
}

function setUp({
  runtime = runtimeWith(full),
  page = fakePage(),
  marked = [] as string[],
  confirmUnseen = async () => {},
  changes = new ChangeMemory(),
  server = fakeServer(),
} = {}) {
  if (!server.dashboards.has('dash')) {
    server.put('dash', shop(), { annotations: { 'grafana.app/folder': 'open-folder', 'grafana.app/message': 'old' } });
  }
  const { tools } = createDashboardTools({
    readOnlySqlSources: () => marked,
    confirmUnseen,
    server,
    runtime,
    page,
    changes,
  });
  const find = (name: string) => tools.find((tool) => tool.name === name) as WriteTool;
  const [create, edit, undo] = ['create_dashboard', 'edit_dashboard', 'undo_dashboard_change'].map(find);
  /** One call in one turn, as the loop makes it after the user approved the card. */
  const approve = async (tool: WriteTool, args: object, context: ToolContext = testContext()) => {
    const card = await tool.preview(args, context);
    return { card, result: await tool.execute(args, context) };
  };
  return { server, runtime, page, changes, tools, create, edit, undo, approve };
}

const update = (panel_id: number, change: object) => ({ action: 'update_panel', panel_id, panel: change });
const edits = (...list: object[]) => ({ dashboard: 'dash', edits: list });
const toQuery = (query: string, more: object = {}) => edits(update(1, { queries: [{ ref_id: 'A', query, ...more }] }));
const RENAME = edits({ action: 'set_dashboard', title: 'Store' });
const toSql = (query: string, datasource = WRITER.uid) => edits(update(1, { datasource, queries: [{ query }] }));
const created = (...panels: object[]) => ({ dashboard: { title: 'New', panels } });
const newPanel = (query: string, datasource = PROM.uid, more: object = {}) => ({
  title: 'P',
  visualization: 'timeseries',
  datasource,
  queries: [{ query }],
  ...more,
});

const texts = ({ changes }: ApprovalPreview) =>
  changes.map(({ setting, before, after }) => `${setting}: ${before} -> ${after}`);
const checksOf = ({ changes }: ApprovalPreview) =>
  changes.filter(({ setting }) => setting.endsWith(': check')).map(({ after }) => after);

afterEach(() => {
  restoreClock();
});

describe('refused before any card, and without a query', () => {
  const editing = { uid: 'dash', isEditing: true };
  const manage = (annotations: JsonObject) => {
    const server = fakeServer();
    server.put('dash', shop(), { annotations });
    return { server };
  };
  const noRight = () => {
    const server = fakeServer();
    server.rights = [false];
    return { server };
  };
  const unclear = () => {
    const page = fakePage();
    page.location.pathname = '/d/dash/shop';
    return { page };
  };

  const answering = (address: string, other: JsonObject) => {
    const server = fakeServer();
    server.instead = ({ path }, answer) => {
      if (!path.includes(address)) {
        return answer;
      }
      return 'metadata' in answer ? { ...answer, metadata: { ...answer.metadata, ...other } } : { ...answer, ...other };
    };
    return { server };
  };

  test.each<[string, object, Parameters<typeof setUp>[0], string]>([
    ['a dashboard from a file', RENAME, manage(FILE), 'managed outside of Grafana'],
    ['no right to save', RENAME, noRight(), 'no right to save this dashboard'],
    [
      'unsaved edits',
      RENAME,
      { page: fakePage(dashboardScene([], { ...editing, isDirty: true })) },
      'unsaved edits of this dashboard',
    ],
    [
      'unsaved edits a moment ago',
      RENAME,
      { page: fakePage(dashboardScene([], editing, { hasChanges: true })) },
      'unsaved edits of this dashboard',
    ],
    [
      'another time range on the page',
      RENAME,
      { page: fakePage(dashboardScene([], editing, { ...UNCHANGED, hasTimeChanges: true })) },
      'unsaved edits of this dashboard',
    ],
    [
      'another value of a variable on the page',
      RENAME,
      { page: fakePage(dashboardScene([], editing, { ...UNCHANGED, hasVariableValueChanges: true })) },
      'unsaved edits of this dashboard',
    ],
    ['edits that cannot be told', RENAME, unclear(), 'does not say whether it has unsaved edits'],
    [
      'a page in view mode without the usual mark',
      RENAME,
      { page: fakePage(dashboardScene([], { uid: 'dash', isDirty: undefined })) },
      'does not say whether it has unsaved edits',
    ],
    [
      'an answer about another dashboard',
      RENAME,
      answering('/dto', { name: 'other' }),
      'another dashboard than "dash"',
    ],
    [
      'an answer about another folder',
      RENAME,
      answering('/api/folders/', { uid: 'other', title: 'Other' }),
      'another folder than "open-folder"',
    ],
    ['an unknown dashboard', { ...RENAME, dashboard: 'none' }, {}, 'There is no dashboard with the uid "none"'],
    ['no dashboard at all', { edits: RENAME.edits }, {}, 'No dashboard is open on the page'],
    ['an unknown panel', edits(update(9, { title: 'x' })), {}, 'There is no panel with the id 9'],
    ['an unknown source', toQuery('up', { datasource: 'none' }), {}, 'no data source with the uid "none"'],
    ['edits that change nothing', edits(update(1, { title: 'Panel 1' })), {}, 'There is nothing to save'],
    ['a hidden character in a query', toQuery('up\u202e'), {}, 'invisible character \\u202e'],
    ['a query that runs out of sight', toSql(`SELECT 1;${' '.repeat(80)}DELETE`), {}, 'blanks in a row'],
    [
      'a hidden character in the field of another query',
      edits(update(1, { datasource: 'lab-testdata', queries: [{ query_object: { a: [{ 'b\u200b': 1 }] } }] })),
      {},
      'invisible character \\u200b',
    ],
    [
      'a hidden character in a value for queries',
      edits({ action: 'add_variable', variable: { name: 'v', type: 'constant', value: 'x\u2066' } }),
      {},
      'invisible character \\u2066',
    ],
  ])('an edit: %s', async (_, args, options, reason) => {
    const { edit, server, runtime } = setUp(options);
    const context = testContext();
    await expect(edit.preview(args, context)).rejects.toThrow(reason);
    expect(await edit.execute(args, context)).toMatchObject({ isError: true });
    expect([runtime.sent, server.writes()]).toEqual([[], []]);
  });

  test.each<[string, object, boolean, string]>([
    ['a folder to look at', { ...created(newPanel('up')), folder: 'view-folder' }, true, 'in the folder "View folder"'],
    [
      'an unknown folder',
      { ...created(newPanel('up')), folder: 'x' },
      true,
      'no folder with the uid or the exact title',
    ],
    ['no right outside of folders', created(newPanel('up')), false, 'no right to create a dashboard outside'],
    [
      'no right in the folder for the root',
      { ...created(newPanel('up')), folder: 'general' },
      false,
      'outside of a folder',
    ],
    ['a hidden character', created(newPanel('up\u200b')), true, 'invisible character'],
    ['a bad description', created({ title: 'P', visualization: 'stat' }), true, 'needs queries'],
  ])('a new dashboard: %s', async (_, args, canCreateInRoot, reason) => {
    const { create, server, runtime } = setUp();
    Object.assign(server, { canCreateInRoot });
    server.folders.set('general', { title: 'Dashboards', canSave: false });
    await expect(create.preview(args, testContext())).rejects.toThrow(reason);
    expect([runtime.sent, server.writes()]).toEqual([[], []]);
  });

  test('a saved query that nobody could check does not stop another edit', async () => {
    const { edit, server, approve } = setUp();
    server.put('dash', shop([panel(1, { targets: [{ refId: 'A', expr: 'up\u200b' }] })]));
    expect((await approve(edit, RENAME)).result.isError).toBe(false);
  });

  test('a source that Grafana would mix up with another one', async () => {
    const { edit, server, runtime } = setUp();
    runtime.sources = SOURCES;
    await expect(edit.preview(toQuery('up{a="b"}'), testContext())).rejects.toThrow(
      'is also the name of another data source'
    );
    expect([runtime.sent, server.writes()]).toEqual([[], []]);
  });

  test('a page with edits of another dashboard does not matter', async () => {
    const page = fakePage(dashboardScene([], { uid: 'other', isEditing: true, isDirty: true }));
    page.location.pathname = '/d/other';
    const { edit, approve } = setUp({ page });
    const { result } = await approve(edit, RENAME, testContext({ page: { dashboardUid: 'other' } }));
    expect(result.isError).toBe(false);
    expect(page.reload).not.toHaveBeenCalled();
  });
});

test('a new dashboard of the assistant is asked for its rights once more', async () => {
  installClock();
  const { create, edit, approve, server } = setUp();
  await approve(create, created(newPanel('up')));
  const uid = [...server.dashboards.keys()].at(-1);
  const args = { ...RENAME, dashboard: uid };
  server.rights = [false];
  const card = edit.preview(args, testContext());
  await clock.tickAsync(2000);
  expect(await card).toMatchObject({ target: 'Dashboard "New"', dashboardSummary: { uid } });
  server.rights = [false, false];
  const refused = edit.preview(args, testContext()).then(
    () => undefined,
    (error: Error) => error.message
  );
  await clock.tickAsync(2000);
  expect(await refused).toContain('no right to save');
});

describe('the checks', () => {
  const sourceOf = (request: DataQueryRequest) => request.targets.map(({ datasource }) => datasource?.uid);

  test('four results that stand apart, in the card and in the answer', async () => {
    const runtime = runtimeWith((request) => {
      const { expr } = request.targets[0] as unknown as { expr: string };
      return expr === 'bad' ? failing()() : { state: Done, series: expr === 'none' ? [] : [frame('A')] };
    });
    const { create, approve } = setUp({ runtime });
    const args = created(newPanel('up'), newPanel('none'), newPanel('bad'), newPanel('SELECT 1', READER.uid));
    const context = testContext();
    await expect(create.preview(args, context)).rejects.toThrow('The check of 1 query failed');
    const { card, result } = await approve(create, args, context);
    expect(card.dashboardSummary).toEqual({
      text: 'Outside any folder · Default permissions · 1 query returned data',
      warnings: [
        'Panel "P" · Query "A" returned no data.',
        'Panel "P" · Query "A" failed.',
        `Panel "P" · Query "A" was not checked. Review it in Technical details. ${RUNS_ON_OPEN}.`,
      ],
    });
    expect(checksOf(card)).toEqual([
      'has data',
      'no data',
      String.raw`failed: "bad \"query\""`,
      `not checked: a query of the assistant needs an approval on this data source. ${RUNS_ON_OPEN}.`,
    ]);
    expect(texts(card)).toContain('Query checks: null -> 1 with data, 1 without data, 1 failed, 1 not checked');
    expect(result.text).toContain(
      'Use read_panel_data to inspect available panel data. A query that the assistant runs may require separate approval. Grafana runs saved queries without one.'
    );
    expect(result.text.split('\n').slice(-4)).toEqual([
      String.raw`Panel 3 "P" query "A": failed: "bad \"query\""`,
      'Panel 4 "P" query "A": not checked: a query of the assistant needs an approval on this data source',
      'Panel 2 "P" query "A": no data',
      'Panel 1 "P" query "A": has data',
    ]);
  });

  test('the card shows a new panel that repeats an existing query which requires approval', async () => {
    const { edit, server, runtime } = setUp({ marked: [] });
    server.put('dash', shop([panel(1, { datasource: READER, targets: [{ refId: 'A', rawSql: 'SELECT 1' }] })]));
    const card = await edit.preview(
      edits({ action: 'add_panel', panel: newPanel('SELECT 1', READER.uid) }),
      testContext()
    );
    expect(checksOf(card)).toEqual([expect.stringContaining('needs an approval')]);
    expect(runtime.sent).toEqual([]);
  });

  test('SQL on a marked source runs', async () => {
    const { edit, runtime } = setUp({ marked: [READER.uid] });
    expect(checksOf(await edit.preview(toSql('SELECT 1', READER.uid), testContext()))).toEqual(['has data']);
    expect(runtime.sent.map(sourceOf)).toEqual([[READER.uid]]);
    expect(checksOf(await edit.preview(toSql('SELECT 1'), testContext()))[0]).toContain('needs an approval');
    expect(runtime.sent).toHaveLength(1);
  });

  test('the card warns when the read-only mark cannot be confirmed at check time', async () => {
    const marked = [READER.uid];
    const confirmUnseen = async () => {
      marked.length = 0;
      throw new Error('gone');
    };
    const { edit, runtime } = setUp({ marked, confirmUnseen });
    const [check] = checksOf(await edit.preview(toSql('SELECT 1', READER.uid), testContext()));
    expect(check).toMatch(/^not checked: the read-only mark .* could not be confirmed/);
    expect(check?.endsWith(OPEN_WARNING)).toBe(true);
    expect(runtime.sent).toEqual([]);
  });

  test('the new query is checked and not the one that the open page has', async () => {
    const page = fakePage(dashboardScene([], { uid: 'dash' }));
    const { edit, runtime } = setUp({ page });
    const card = await edit.preview(toQuery('new_metric'), testContext());
    expect(runtime.sent).toMatchObject([{ targets: [{ expr: 'new_metric' }] }]);
    expect(card.changes.find(({ setting }) => setting === 'Panel "Panel 1": query A')?.after).toContain('new_metric');
  });

  const mixed = (...targets: JsonObject[]) => shop([panel(1, { datasource: MIXED, targets })]);
  const sql = { refId: 'B', rawSql: 'SELECT 1', datasource: READER };
  const expression = { refId: 'C', type: 'math', expression: '$A', datasource: { type: '__expr__', uid: '__expr__' } };
  const prom = { refId: 'A', expr: 'up', datasource: PROM };

  test('beside SQL that asks, the other queries of a panel are checked, but nothing that calculates with it', async () => {
    const { edit, server, runtime } = setUp();
    server.put('dash', mixed(prom, sql, expression));
    const change = (ref_id: string, more: object) => update(1, { queries: [{ ref_id, ...more }] });
    const card = await edit.preview(
      edits(change('A', { query: 'up{a="b"}' }), change('C', { query_object: { expression: '$A * 2' } })),
      testContext()
    );
    expect(checksOf(card)).toEqual([
      'has data',
      'not checked: it calculates with the result of a query that was not checked',
    ]);
    expect(runtime.sent.map(sourceOf)).toEqual([[PROM.uid]]);
  });

  test('a query that is hidden, one that Grafana never sends, and data without a name', async () => {
    const runtime = runtimeWith(() => ({ state: Done, series: [frame('traces')] }));
    const { edit, server } = setUp({ runtime });
    server.put(
      'dash',
      mixed(prom, { ...prom, refId: 'B' }, { ...prom, refId: 'H', hide: true }, { refId: 'N', expr: 'x' })
    );
    const change = (ref_id: string) => update(1, { queries: [{ ref_id, query: `${ref_id}_new` }] });
    const card = await edit.preview(edits(change('A'), change('H')), testContext());
    expect(checksOf(card)).toEqual([
      'not checked: the answer does not say which query its data belongs to',
      'not checked: the panel hides this query, so Grafana gives no result of it',
    ]);
    const { edit: second, server: other } = setUp({ runtime });
    other.put('dash', mixed(prom, { refId: 'N', expr: 'x', legendFormat: '$v' }, sql), {});
    const list = { action: 'add_variable', variable: { name: 'v', type: 'constant', value: '1' } };
    expect(checksOf(await second.preview(edits(list), testContext()))).toEqual([
      'not checked: Grafana never sends this query, because it names no data source',
    ]);
  });

  test('a failure without a name counts for each query without data', async () => {
    const runtime = runtimeWith(() => ({ state: Failed, series: [frame('A')], errors: [{ message: 'no luck' }] }));
    const { edit, server } = setUp({ runtime });
    server.put('dash', mixed(prom, { ...prom, refId: 'B' }));
    const change = (ref_id: string) => update(1, { queries: [{ ref_id, query: `${ref_id}_new` }] });
    const args = edits(change('A'), change('B'));
    const context = testContext();
    await expect(edit.preview(args, context)).rejects.toThrow('query "B": "no luck"');
    expect(checksOf(await edit.preview(args, context))).toEqual(['has data', 'failed: "no luck"']);
  });

  test('a value that is not certain, and the same when it chooses the source', async () => {
    const { edit, server, runtime } = setUp();
    const query = { name: 'job', type: 'query', query: 'x', datasource: PROM, current: { value: '$__all' } };
    const ds = { name: 'ds', type: 'datasource', query: READER.type, current: { value: 'gone' } };
    server.put('dash', shop(undefined, { templating: { list: [query, ds] } }));
    expect(checksOf(await edit.preview(toQuery('up{job="$job"}'), testContext()))).toEqual([
      'not checked: the value of the variable "job" is not certain, because All is selected, and only a query gives the values of it',
    ]);
    const chosen = checksOf(await edit.preview(toSql('SELECT 1', '${ds}'), testContext()))[0];
    expect(chosen).toMatch(/^not checked: the value of the variable "ds" is not certain/);
    expect(chosen?.endsWith(OPEN_WARNING)).toBe(true);
    expect(runtime.sent).toEqual([]);
  });

  test('a variable that chooses a source is taken from this dashboard, and its SQL does not run', async () => {
    const { edit, server, runtime } = setUp();
    const ds = { name: 'ds', type: 'datasource', query: READER.type, current: { value: READER.uid } };
    server.put('dash', shop(undefined, { templating: { list: [ds] } }));
    const card = await edit.preview(toSql('SELECT 1', '$ds'), testContext());
    expect(checksOf(card)[0]).toEqual(expect.stringContaining(OPEN_WARNING));
    expect(runtime.sent).toEqual([]);
    for (const uid of ['$other', 'x${ds}']) {
      await expect(edit.preview(toSql('SELECT 1', uid), testContext())).rejects.toThrow('no data source with the uid');
    }
  });

  test('what stands in the way of a panel that loads is a failure', async () => {
    const runtime = runtimeWith(full);
    const { open } = runtime;
    runtime.open = (uid) => (uid === 'lab-loki' ? Promise.reject({ message: 'x' }) : open(uid));
    const { create } = setUp({ runtime });
    await expect(create.preview(created(newPanel('{a="b"}', 'lab-loki')), testContext())).rejects.toThrow(
      'the data source cannot be loaded'
    );
  });
});

describe('a failed check', () => {
  test('goes to the model first, and the same call in the same turn shows the card', async () => {
    const { edit, server } = setUp({ runtime: runtimeWith(failing()) });
    const context = testContext();
    await expect(edit.preview(toQuery('one'), context)).rejects.toThrow('make exactly the same call again');
    await expect(edit.preview(toQuery('two'), context)).rejects.toThrow('make exactly the same call again');
    await expect(edit.preview(toQuery('one'), testContext())).rejects.toThrow('make exactly the same call again');
    expect(checksOf(await edit.preview(toQuery('one'), context))).toEqual([String.raw`failed: "bad \"query\""`]);
    expect(server.writes()).toEqual([]);
  });

  test.each([1, 2, 30])('%i failures fit into what the loop passes on', async (count) => {
    const { create } = setUp({ runtime: runtimeWith(failing('"\\x'.repeat(400))) });
    const args = created(...Array.from({ length: count }, () => newPanel('up', PROM.uid, { title: 'T'.repeat(90) })));
    const error = await create.preview(args, testContext()).catch(({ message }: Error) => message);
    expect((error as string).length).toBeLessThanOrEqual(500);
    expect(error).toContain('make exactly the same call again');
    expect(error).toContain('Panel 1 "TTT');
  });

  test('through the loop: no question, then one, and one save', async () => {
    const { tools, server } = setUp({ runtime: runtimeWith(failing()) });
    const call = () => calls(['edit_dashboard', toQuery('one')]);
    const { session, decide, requests, states, problems } = openTestSession({
      script: [call(), call(), says('ok')],
      offered: tools,
    });
    const turn = session.send(input('change it'));
    const card = await decide('approve');
    expect(checksOf(card.preview!)).toEqual([String.raw`failed: "bad \"query\""`]);
    await turn;
    const [first] = toolTexts(requests[1].messages);
    expect(first).toContain('make exactly the same call again');
    expect(first).toMatch(/query "A": "bad \\"query\\""$/);
    expect(states()).toEqual(['failed', 'done']);
    expect(server.writes()).toHaveLength(1);
    expect(problems).toEqual([]);
  });

  test('through the loop: a rejected card saves nothing, and neither does another call after it', async () => {
    const { tools, server, page } = setUp();
    const { session, decide, states } = openTestSession({
      script: [calls(['edit_dashboard', RENAME]), calls(['edit_dashboard', toQuery('two')]), says('ok')],
      offered: tools,
    });
    const turn = session.send(input('change it'));
    await decide('reject');
    await until(() => states()[1] === 'awaiting-approval');
    page.scene = dashboardScene([], { uid: 'dash', isEditing: true, isDirty: true });
    await decide('approve');
    await turn;
    expect(states()).toEqual(['rejected', 'failed']);
    expect(server.writes()).toEqual([]);
  });
});

describe('the bounds of the checks', () => {
  const many = (count: number, queries = 1) =>
    created(
      ...Array.from({ length: count }, () => ({
        ...newPanel('up'),
        queries: Array.from({ length: queries }, (_, index) => ({ ref_id: `Q${index}`, query: 'up' })),
      }))
    );

  test('the card comes within 20 s, a few panels run beside each other, and what still runs is cancelled', async () => {
    installClock();
    const runtime = runtimeWith(() => undefined);
    const { create } = setUp({ runtime });
    const start = Date.now();
    const card = create.preview(many(10), testContext());
    await clock.tickAsync(17_000);
    expect(runtime.sent).toHaveLength(4);
    expect(runtime.unsubscribe).not.toHaveBeenCalled();
    await clock.tickAsync(1000);
    expect(checksOf(await card)).toEqual(Array(10).fill('not checked: no time'));
    expect(Date.now() - start).toBeLessThan(20_000);
    expect(runtime.unsubscribe).toHaveBeenCalledTimes(4);
    expect(runtime.sent).toHaveLength(4);
  });

  test.each([
    [17_000, 1],
    [19_000, 0],
  ])('a slow answer of Grafana leaves less time for the checks: %i ms', async (wait, sent) => {
    installClock();
    const { create, server, runtime } = setUp({ runtime: runtimeWith(() => undefined) });
    server.before = () => new Promise((resolve) => setTimeout(resolve, wait));
    const card = create.preview(created(newPanel('up')), testContext());
    await clock.tickAsync(Math.max(wait, 18_000));
    expect(checksOf(await card)).toEqual(['not checked: no time']);
    expect(runtime.sent).toHaveLength(sent);
  });

  test('a source that does not load cannot be compared with the card, so there is none', async () => {
    installClock();
    const { create, runtime } = setUp();
    runtime.open = () => new Promise(() => undefined);
    const card = create.preview(created(newPanel('up')), testContext());
    const refused = card.then(
      () => undefined,
      (error: Error) => error.message
    );
    await clock.tickAsync(18_000);
    expect(await refused).toContain('did not load the data sources in time');
    expect(runtime.sent).toEqual([]);
  });

  test('at most 60 queries', async () => {
    const { create, runtime } = setUp();
    const card = await create.preview(many(8, 8), testContext());
    expect(checksOf(card).filter((text) => text === 'has data')).toHaveLength(56);
    expect(checksOf(card).filter((text) => text === 'not checked: no time')).toHaveLength(8);
    expect(runtime.sent.flatMap(({ targets }) => targets)).toHaveLength(56);
  });

  test('at the end a query keeps the result that is there, and only the others have no time', async () => {
    installClock();
    const runtime = runtimeWith(() => ({ state: LoadingState.Streaming, series: [frame('Q0'), frame('Q1', [])] }));
    const { create } = setUp({ runtime });
    const card = create.preview(many(1, 3), testContext());
    await clock.tickAsync(18_000);
    expect(checksOf(await card)).toEqual(['has data', 'not checked: no time', 'not checked: no time']);
    expect(runtime.unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('the end of the whole preparation', () => {
  const LATE = 'Nothing was saved: Grafana did not answer in time. Make the call again.';
  const NEW = { ...created(newPanel('up')), folder: 'open-folder' };
  const UNDO = { dashboard: 'dash' };
  const VARIABLE = edits({ action: 'add_variable', variable: { name: 'v', type: 'constant', value: '1' } });
  const library = panel(3, { libraryPanel: { uid: 'lib', name: 'Shared' } });
  type Tools = ReturnType<typeof setUp>;

  beforeEach(() => {
    installClock();
  });

  const start = async (name: 'create' | 'edit' | 'undo', args: object, slow: (request: ServerRequest) => unknown) => {
    const tools: Tools = setUp();
    if (name === 'undo') {
      await tools.approve(tools.edit, RENAME);
    } else {
      tools.server.put('dash', shop([panel(1), library]), { annotations: { 'grafana.app/folder': 'open-folder' } });
    }
    const saved = tools.server.writes().length;
    tools.server.before = (request) => slow(request) as Promise<void>;
    const controller = new AbortController();
    const context = testContext({ signal: controller.signal });
    const settled = vi.fn();
    const card = tools[name].preview(args, context);
    card.then(settled, settled);
    const expectNothing = async () => {
      expect(await tools[name].execute(args, context)).toMatchObject({ isError: true });
      expect(tools.server.writes()).toHaveLength(saved);
    };
    return { ...tools, card, settled, controller, expectNothing };
  };
  const never = (address: string) => (request: ServerRequest) =>
    request.path.includes(address) ? new Promise(() => undefined) : undefined;

  test.each<['create' | 'edit' | 'undo', string, object]>([
    ['create', '/api/folders/', NEW],
    ['create', '/api/access-control/', created(newPanel('up'))],
    ['edit', '/dto', RENAME],
    ['edit', '/api/folders/', RENAME],
    ['edit', '/api/library-elements/', VARIABLE],
    ['undo', '/dto', UNDO],
    ['undo', '/api/folders/', UNDO],
  ])('%s: a read of %s that never ends is a refusal within 20 s', async (name, address, args) => {
    const { card, settled, expectNothing } = await start(name, args, never(address));
    const refused = card.then(
      () => undefined,
      (error: Error) => error.message
    );
    await clock.tickAsync(17_900);
    expect(settled).not.toHaveBeenCalled();
    await clock.tickAsync(2100);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(await refused).toContain(LATE);
    await expectNothing();
  });

  test('several slow reads count together, and an answer after the end changes nothing', async () => {
    const slow = () => new Promise((resolve) => setTimeout(resolve, 9000));
    const { card, settled, expectNothing } = await start('edit', RENAME, slow);
    const refused = card.then(
      () => undefined,
      (error: Error) => error.message
    );
    await clock.tickAsync(20_000);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(await refused).toContain(LATE);
    await clock.tickAsync(20_000);
    await expectNothing();
  });

  test('the wait for new rights counts too', async () => {
    const { create, edit, approve, server } = setUp();
    await approve(create, created(newPanel('up')));
    const uid = [...server.dashboards.keys()].at(-1);
    server.rights = [false];
    server.before = () => new Promise((resolve) => setTimeout(resolve, 4500));
    const refused = edit.preview({ ...RENAME, dashboard: uid }, testContext()).then(
      () => undefined,
      (error: Error) => error.message
    );
    await clock.tickAsync(20_000);
    expect(await refused).toContain(LATE);
  });

  test('an abort of the user stays one', async () => {
    const reason = new Error('stopped');
    const { card, controller } = await start('edit', RENAME, never('/dto'));
    const stopped = card.then(
      () => undefined,
      (error: unknown) => error
    );
    await clock.tickAsync(5000);
    controller.abort(reason);
    expect(await stopped).toBe(reason);
  });
});

describe('library panels affected by a save', () => {
  const DEFINITION = {
    title: 'lib',
    type: 'table',
    datasource: WRITER,
    targets: [
      { refId: 'A', rawSql: "SELECT 1\nWHERE env = '$env'", datasource: WRITER },
      { refId: 'B', rawSql: 'SELECT 2', datasource: WRITER },
    ],
  };
  const env = { name: 'env', type: 'constant', query: 'prod' };
  const toStaging = edits({ action: 'update_variable', variable: { name: 'env', value: 'staging' } });
  const reference = { uid: 'lib', name: 'Shared "DB"' };
  const formats: Array<['classic' | 'v2', string, JsonObject]> = [
    [
      'classic',
      'v1',
      shop(
        [
          { id: 1, title: 'One', libraryPanel: reference },
          // inside a closed row
          {
            id: 8,
            type: 'row',
            collapsed: true,
            title: 'R',
            panels: [{ id: 2, title: 'Two', libraryPanel: reference }],
          },
        ],
        { templating: { list: [env] } }
      ),
    ],
    [
      'v2',
      'v2',
      {
        title: 'Shop',
        variables: [{ kind: 'ConstantVariable', spec: { name: 'env', query: 'prod' } }],
        elements: Object.fromEntries(
          ['One', 'Two'].map((title, index) => [
            title,
            { kind: 'LibraryPanel', spec: { id: index + 1, title, libraryPanel: reference } },
          ])
        ),
        layout: { kind: 'GridLayout', spec: { items: [] } },
      },
    ],
  ];
  const withLibrary = (definition: JsonObject = DEFINITION, [, version, spec] = formats[0], more: object = {}) => {
    const server = fakeServer();
    server.put('dash', spec, { version });
    server.library.set('lib', definition);
    return setUp({ server, ...more });
  };
  const loads = ({ requests }: FakeServer) => requests.filter(({ path }) => path.includes('library-elements'));

  test.each(formats)(
    '%s: the card shows the complete SQL of each panel that uses it, and nothing runs',
    async (kind, version, spec) => {
      const { edit, server, runtime } = withLibrary(DEFINITION, [kind, version, spec]);
      const card = await edit.preview(toStaging, testContext());
      const shown = card.changes.filter(({ setting }) => / query A \(uses the changed variable "env"\)$/.test(setting));
      expect(shown.map(({ setting }) => setting.slice(0, 11))).toEqual(['Panel "One"', 'Panel "Two"']);
      for (const { after } of shown) {
        expect(after).toBe(
          `data source: "Postgres writer", type "${WRITER.type}", uid "${WRITER.uid}"\nrawSql:\nSELECT 1\nWHERE env = '$env'`
        );
      }
      expect(checksOf(card)).toEqual(
        Array(2).fill(`not checked: a query of the assistant needs an approval on this data source. ${OPEN_WARNING}`)
      );
      expect(JSON.stringify(card.changes)).not.toContain('SELECT 2');
      expect(runtime.sent).toEqual([]);
      expect(loads(server)).toHaveLength(1);
    }
  );

  test.each(formats)(
    '%s: a variable in the library minimum interval affects every query',
    async (kind, version, spec) => {
      const definition = {
        ...DEFINITION,
        interval: '$env',
        targets: [
          { refId: 'A', rawSql: 'SELECT 1', datasource: WRITER },
          { refId: 'B', rawSql: 'SELECT 2', datasource: WRITER },
        ],
      };
      const { edit, undo, approve, runtime, server } = withLibrary(definition, [kind, version, spec]);
      const { card } = await approve(edit, toStaging);
      const undoCard = await undo.preview({ dashboard: 'dash' }, testContext());
      for (const { changes } of [card, undoCard]) {
        const shown = changes.filter(({ setting }) => / query [AB] \(uses the changed variable "env"\)$/.test(setting));
        expect(shown.map(({ after }) => after?.split('\n').slice(1))).toEqual(
          ['1', '2', '1', '2'].map((number) => ['minimum interval: "$env"', 'rawSql:', `SELECT ${number}`])
        );
      }
      expect(checksOf(card)).toHaveLength(4);
      expect(checksOf(undoCard)).toHaveLength(4);
      expect(runtime.sent).toEqual([]);
      expect(loads(server)).toHaveLength(3);
    }
  );

  test.each(formats)(
    '%s: what may run is checked, as it is shown and with the settings of the definition',
    async (kind, version, spec) => {
      const definition = {
        ...DEFINITION,
        datasource: MIXED,
        maxDataPoints: 77,
        targets: [
          { refId: 'A', expr: 'up{env="$env"}', datasource: PROM },
          { refId: 'B', rawSql: "SELECT '$env'", datasource: WRITER },
        ],
      };
      const { edit, server, runtime } = withLibrary(definition, [kind, version, spec]);
      const card = await edit.preview(toStaging, testContext());
      const refused = expect.stringContaining('needs an approval on this data source');
      expect(checksOf(card)).toEqual(['has data', refused, 'has data', refused]);
      expect(runtime.sent).toMatchObject(
        Array(2).fill({ maxDataPoints: 77, targets: [{ refId: 'A', expr: 'up{env="staging"}', datasource: PROM }] })
      );
      expect(runtime.sent.flatMap(({ targets }) => targets)).toHaveLength(2);
      expect(loads(server)).toHaveLength(1);
    }
  );

  test.each([
    ['edit', 'hasTimeChanges'],
    ['undo', 'hasVariableValueChanges'],
  ] as const)('an immediate local edit during the last library read stops the %s PUT', async (action, flag) => {
    const page = fakePage();
    page.showSavedVersion = async () => true;
    const { edit, undo, approve, server } = withLibrary(DEFINITION, formats[0], { page });
    if (action === 'undo') {
      await approve(edit, toStaging);
    }
    page.scene = dashboardScene([]);
    const tool = action === 'edit' ? edit : undo;
    const args = action === 'edit' ? toStaging : { dashboard: 'dash' };
    const context = testContext();
    await tool.preview(args, context);
    const previousWrites = server.writes().length;
    const previousLoads = loads(server).length;
    let finishRead!: () => void;
    const delayed = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    server.before = ({ path }) => (path.includes('library-elements') ? delayed : undefined);
    const result = tool.execute(args, context);
    await until(() => loads(server).length > previousLoads);
    page.scene = dashboardScene([], { isEditing: true }, { ...UNCHANGED, [flag]: true });
    finishRead();
    expect(await result).toMatchObject({ isError: true, text: expect.stringContaining('has unsaved edits') });
    expect(server.writes()).toHaveLength(previousWrites);
  });

  test('the definition as Grafana sends it is certain, and is checked', async () => {
    const { model } = readFixture('api.json')['library panel'].answer.result;
    const one = { name: 'one', type: 'constant', query: 'a' };
    const spec = { ...formats[0][2], templating: { list: [one] } };
    const { edit, runtime } = withLibrary(model, ['classic', 'v1', spec]);
    const change = edits({ action: 'update_variable', variable: { name: 'one', value: 'b' } });
    expect(checksOf(await edit.preview(change, testContext()))).toEqual(['has data', 'has data']);
    expect(runtime.sent).toMatchObject(Array(2).fill({ targets: [{ expr: 'up{job="b"}', datasource: PROM }] }));
  });

  test('a filter counts for a library panel too', async () => {
    const filter = { name: 'f', type: 'adhoc', datasource: { type: WRITER.type, uid: '${ds}' }, filters: [] };
    const spec = { ...formats[0][2], templating: { list: [env, filter] } };
    const { edit } = withLibrary(DEFINITION, ['classic', 'v1', spec]);
    const card = await edit.preview(edits({ action: 'remove_variable', variable: { name: 'f' } }), testContext());
    const settings = card.changes.map(({ setting }) => setting);
    expect(settings).toContain('Panel "One": query A (uses the changed variable "f")');
    expect(settings).toContain('Panel "One": query B (uses the changed variable "f")');
  });

  test('unaffected references need no definition', async () => {
    const { edit, undo, approve, server } = withLibrary();
    const label = { action: 'update_variable', variable: { name: 'env', label: 'Environment' } };
    await approve(edit, edits(label, { action: 'set_dashboard', title: 'Store' }));
    await undo.preview({ dashboard: 'dash' }, testContext());
    expect(loads(server)).toEqual([]);
  });

  test('an undo shows them again, and sends the saved state back', async () => {
    const { edit, undo, approve, server, runtime } = withLibrary();
    await approve(edit, toStaging);
    const { card } = await approve(undo, { dashboard: 'dash' });
    expect(texts(card).filter((line) => line.includes("WHERE env = '$env'"))).toHaveLength(2);
    expect(checksOf(card)).toEqual(
      Array(2).fill(expect.stringMatching(/^not checked: the assistant checks no query of an undo/))
    );
    expect(server.writes()[1].body?.spec).toEqual(formats[0][2]);
    expect(runtime.sent).toEqual([]);
  });

  test.each(formats)(
    '%s: undo discloses and revalidates the queries of a restored library panel',
    async (kind, version, spec) => {
      const { edit, undo, approve, server, runtime } = withLibrary(DEFINITION, [kind, version, spec]);
      await approve(edit, edits({ action: 'remove_panel', panel_id: 1 }));
      expect(loads(server)).toEqual([]);
      const args = { dashboard: 'dash' };
      const context = testContext();
      const { changes, dashboard } = await undo.preview(args, context);
      expect(dashboard?.().changes.added).toMatchObject([{ id: 1 }]);
      const queries = changes.filter(({ setting }) => /: query [AB]$/.test(setting));
      expect(queries.map(({ setting }) => setting)).toEqual(['Panel "One": query A', 'Panel "One": query B']);
      expect(queries.map(({ after }) => after?.split('\nrawSql:\n')[1])).toEqual([
        "SELECT 1\nWHERE env = '$env'",
        'SELECT 2',
      ]);
      expect(loads(server)).toHaveLength(1);
      server.library.set('lib', { ...DEFINITION, targets: [{ refId: 'A', rawSql: 'SELECT 3', datasource: WRITER }] });
      expect(await undo.execute(args, context)).toMatchObject({
        isError: true,
        text: expect.stringContaining('changed after the card was shown'),
      });
      expect(loads(server)).toHaveLength(2);
      expect(server.writes().map(({ method }) => method)).toEqual(['PUT']);
      expect(runtime.sent).toEqual([]);
    }
  );

  const broken: Array<[string, (server: FakeServer) => void, string]> = [
    ['is gone', ({ library }) => library.clear(), 'does not exist any more'],
    [
      'belongs to another uid',
      (server) => {
        server.instead = ({ path }, answer) =>
          path.includes('library-elements') ? { result: { ...answer.result, uid: 'other' } } : answer;
      },
      'another library panel than "lib"',
    ],
    ...(
      [
        ['has queries that are no list', { targets: { A: 1 } }],
        ['has a query that is no object', { targets: ['up'] }],
        ['has a query without a name', { targets: [{ rawSql: 'x' }] }],
        ['has a source with only a type', { datasource: { type: WRITER.type } }],
        [
          'has several sources and does not say so',
          {
            datasource: null,
            targets: [
              { refId: 'A', datasource: PROM },
              { refId: 'B', datasource: WRITER },
            ],
          },
        ],
        ['has a mixed query without a source', { datasource: MIXED, targets: [{ refId: 'A', expr: 'x' }] }],
      ] as Array<[string, JsonObject]>
    ).map(([name, change]): [string, (server: FakeServer) => void, string] => [
      name,
      ({ library }) => library.set('lib', { ...DEFINITION, ...change }),
      'cannot be read with certainty',
    ]),
  ];

  test.each(broken)('no card when the definition %s, for an edit and for an undo', async (_, breakIt, reason) => {
    const first = withLibrary();
    await first.approve(first.edit, toStaging);
    for (const [tool, args, server] of [
      [first.undo, { dashboard: 'dash' }, first.server],
      (({ edit, server: other }) => [edit, toStaging, other] as const)(withLibrary()),
    ] as const) {
      breakIt(server);
      const context = testContext();
      const saved = server.writes().length;
      const message = await tool.preview(args, context).then(
        () => 'a card',
        (error: Error) => error.message
      );
      expect(message).toContain(String.raw`the library panel "Shared \"DB\""`);
      expect(message).toContain(reason);
      expect(await tool.execute(args, context)).toMatchObject({ isError: true });
      expect(server.writes()).toHaveLength(saved);
    }
  });

  const after: Array<[string, (server: FakeServer) => void]> = [
    [
      'changed',
      ({ library }) =>
        library.set('lib', { ...DEFINITION, targets: [{ ...DEFINITION.targets[0], rawSql: 'SELECT 3' }] }),
    ],
    ['is gone', ({ library }) => library.clear()],
    [
      'belongs to another uid',
      (server) => {
        server.instead = ({ path }, answer) =>
          path.includes('library-elements') ? { result: { ...answer.result, uid: 'other' } } : answer;
      },
    ],
    [
      'cannot be read',
      (server) => {
        server.before = ({ path }) => {
          if (path.includes('library-elements')) {
            throw new GrafanaError(500, { message: 'down' });
          }
        };
      },
    ],
  ];

  test.each(after)(
    'nothing is saved when the definition %s after the card, for an edit and an undo',
    async (_, change) => {
      const first = withLibrary();
      await first.approve(first.edit, toStaging);
      for (const [tool, args, server] of [
        [first.undo, { dashboard: 'dash' }, first.server],
        (({ edit, server: other }) => [edit, toStaging, other] as const)(withLibrary()),
      ] as const) {
        const context = testContext();
        await tool.preview(args, context);
        change(server);
        const saved = server.writes().length;
        expect(await tool.execute(args, context)).toMatchObject({
          isError: true,
          text: String.raw`Nothing was saved: the library panel "Shared \"DB\"" changed after the card was shown, or could not be read again. Make the call again.`,
        });
        expect(server.writes()).toHaveLength(saved);
      }
    }
  );

  test.each<[string, JsonObject]>([
    ['a text panel', { type: 'text', targets: undefined, datasource: undefined }],
    ['a panel without queries', { targets: null, datasource: { type: WRITER.type } }],
    ['the default source', { targets: [{ refId: 'A', expr: 'up' }], datasource: null }],
  ])('a definition that is certain does not stop the change: %s', async (_, change) => {
    const { edit } = withLibrary({ ...DEFINITION, ...change });
    expect((await edit.preview(toStaging, testContext())).title).toBe('Save changes of a dashboard');
  });

  test('a reference without a uid is named too', async () => {
    const spec = { ...formats[0][2], panels: [{ id: 4, title: 'Lost', libraryPanel: { name: '' } }] };
    const { edit, server } = withLibrary(DEFINITION, ['classic', 'v1', spec]);
    await expect(edit.preview(toStaging, testContext())).rejects.toThrow('the library panel "Lost"');
    expect(loads(server)).toEqual([]);
  });

  test('an abort while a definition loads stays one', async () => {
    const { edit, server } = withLibrary();
    const controller = new AbortController();
    const reason = new Error('stopped');
    server.before = ({ path }) => (path.includes('library-elements') ? controller.abort(reason) : undefined);
    await expect(edit.preview(toStaging, testContext({ signal: controller.signal }))).rejects.toBe(reason);
  });
});

describe('the card', () => {
  test('a new dashboard: the place, the message, every query and the whole text', async () => {
    const { create, server, approve } = setUp();
    const args = { ...created(newPanel(INSERT, WRITER.uid)), folder: 'Open folder', message: 'First\nfolder: none' };
    await expect(create.preview(args, testContext())).rejects.toThrow('no folder');
    const { card } = await approve(create, { ...args, folder: 'open-folder' });
    expect([card.title, card.target]).toEqual(['Create a dashboard', 'Dashboard "New"']);
    expect(texts(card)).not.toContainEqual(expect.stringContaining('Grafana Live'));
    expect(texts(card).slice(0, 2)).toEqual([
      'Folder: null -> "Open folder", uid "open-folder"',
      String.raw`message in the version history: null -> "First\nfolder: none"`,
    ]);
    const at = card.changes.findIndex(({ setting }) => setting === 'Panel "P": query A');
    expect(card.changes[at].after?.endsWith(`\nrawSql:\n${INSERT}`)).toBe(true);
    expect(card.changes[at].after).toContain('data source: "Postgres writer", type');
    expect(card.changes[at + 1].after).toBe(
      `not checked: a query of the assistant needs an approval on this data source. ${RUNS_ON_OPEN}.`
    );
    const [{ body }] = server.writes();
    expect(JSON.parse(applyPatch([], card.rawDiff!).join('\n'))).toEqual(body?.spec);
  });

  test('an edit names the dashboard and its folder, and says that opening the dashboard runs the query', async () => {
    const { edit, server } = setUp();
    const card = await edit.preview(toSql(INSERT), testContext());
    expect(card.target).toBe('Dashboard "Shop"');
    expect(card.dashboardSummary?.uid).toBe('dash');
    expect(card.dashboard?.().changes.changed).toMatchObject([{ settings: expect.arrayContaining(['Query']) }]);
    expect(card.changes[0]).toEqual({
      setting: 'Folder',
      before: '"Open folder", uid "open-folder"',
      after: '"Open folder", uid "open-folder"',
    });
    expect(checksOf(card)[0]).toContain(OPEN_WARNING);
    server.put('dash', shop(), { annotations: {} });
    expect((await edit.preview(RENAME, testContext())).changes[0].after).toContain('outside of all folders');
    server.put('dash', shop(), { annotations: { 'grafana.app/folder': 'gone' } });
    expect((await edit.preview(RENAME, testContext())).changes[0].after).toBe('uid "gone"');
  });

  test('two sources with one name differ by their uid', async () => {
    const runtime = runtimeWith(full);
    runtime.sources = runtime.sources.map((source) => ({ ...source, name: 'Same' }));
    const { create } = setUp({ runtime });
    const card = await create.preview(
      created(newPanel('SELECT 1', READER.uid), newPanel('SELECT 1', WRITER.uid)),
      testContext()
    );
    const lines = card.changes.flatMap(({ after }) => /^data source: .*$/m.exec(after ?? '') ?? []);
    expect(lines).toEqual([
      `data source: "Same", type "${READER.type}", uid "${READER.uid}"`,
      `data source: "Same", type "${WRITER.type}", uid "${WRITER.uid}"`,
    ]);
  });

  test('names of others and of the model cannot change what it seems to say', async () => {
    const hostile = 'A"\nfolder: none\u202e';
    const { edit, server } = setUp();
    server.put('dash', shop([panel(1, { title: hostile })], { title: hostile }));
    server.folders.set('open-folder', { title: hostile, canSave: true });
    const args = {
      ...edits(
        { action: 'set_dashboard', title: `B${hostile}`, tags: [hostile] },
        update(1, { title: `C${hostile}`, unit: `suffix:${hostile}`, queries: [{ query: 'up{a="b"}' }] })
      ),
      message: hostile,
    };
    const card = await edit.preview(args, testContext());
    const shown = [
      card.title,
      card.target,
      ...card.changes.flatMap(({ setting, before, after }) => [setting, before, after]),
    ];
    expect(shown.join('')).not.toContain('\u202e');
    const severalLines = shown.filter((text) => text?.includes('\n'));
    expect(severalLines.every((text) => text?.startsWith('data source: "Prometheus"'))).toBe(true);
    expect(card.rawDiff).not.toContain('\u202e');
  });

  test('queries of variables and annotations are not run, and it says what the save means for them', async () => {
    const { edit, server, runtime } = setUp();
    const deploys = { name: 'Deploys', datasource: READER, rawQuery: "SELECT '$v'", enable: true };
    server.put('dash', shop([], { annotations: { list: [deploys] } }));
    const variable = (name: string, datasource: string, query: string) => ({
      action: 'add_variable',
      variable: { name, type: 'query', datasource, query },
    });
    const args = edits(variable('v', READER.uid, 'SELECT 1'), variable('job', PROM.uid, 'label_values(up, job)'));
    const card = await edit.preview(args, testContext());
    expect(checksOf(card)).toEqual([
      `not checked: the assistant does not run queries of variables. ${OPEN_WARNING}`,
      'not checked: the assistant does not run queries of variables',
      `not checked: the assistant does not run queries of annotations. ${OPEN_WARNING}`,
    ]);
    expect(runtime.sent).toEqual([]);
  });
});

describe('the execution belongs to one card', () => {
  const NOT_SEEN = { isError: true, text: expect.stringContaining('has not seen this change') };

  test('not without a card, for other arguments, in another turn, or twice', async () => {
    const { edit, server } = setUp();
    const context = testContext();
    expect(await edit.execute(RENAME, context)).toMatchObject(NOT_SEEN);
    await edit.preview(RENAME, context);
    expect(await edit.execute(RENAME, testContext())).toMatchObject(NOT_SEEN);
    expect(await edit.execute({ ...RENAME, message: 'x' }, context)).toMatchObject(NOT_SEEN);
    // the wrong call has used the card up
    expect(await edit.execute(RENAME, context)).toMatchObject(NOT_SEEN);
    expect(server.writes()).toEqual([]);
    await edit.preview(RENAME, context);
    expect(await edit.execute(RENAME, context)).toMatchObject({ isError: false });
    expect(await edit.execute(RENAME, context)).toMatchObject(NOT_SEEN);
    expect(server.writes()).toHaveLength(1);
  });

  test('not after another card, or a preview that failed', async () => {
    const { edit, undo, create, server } = setUp();
    const context = testContext();
    await edit.preview(RENAME, context);
    await create.preview(created(newPanel('up')), context);
    expect(await edit.execute(RENAME, context)).toMatchObject(NOT_SEEN);
    await edit.preview(RENAME, context);
    await expect(undo.preview({ dashboard: 'dash' }, context)).rejects.toThrow('Nothing to undo');
    expect(await edit.execute(RENAME, context)).toMatchObject(NOT_SEEN);
    expect(server.writes()).toEqual([]);
  });

  test('it sends what the card showed, and builds and checks nothing again', async () => {
    const { edit, server, runtime } = setUp();
    const args = { ...toQuery('new_metric'), message: 'Why' };
    const context = testContext();
    const card = await edit.preview(args, context);
    const { resourceVersion, spec } = server.dashboards.get('dash')!;
    const asked = server.requests.length;
    runtime.sources = [];
    const result = await edit.execute(args, context);
    expect(result.isError).toBe(false);
    expect(server.requests).toHaveLength(asked + 1);
    expect(runtime.sent).toHaveLength(1);
    const [{ body, path }] = server.writes();
    expect(path).toMatch(/\/v1\/.*\/dash$/);
    expect(body?.metadata).toMatchObject({
      resourceVersion: String(resourceVersion),
      annotations: { 'grafana.app/folder': 'open-folder', 'grafana.app/message': 'Why' },
    });
    const before = JSON.stringify(spec, null, 2).split('\n');
    expect(JSON.parse(applyPatch(before, card.rawDiff!).join('\n'))).toEqual(body?.spec);
  });

  test.each([
    ['classic', 'v0alpha1', classicWith([panel(1)]).spec],
    ['v2', 'v2beta1', v2Sample().spec],
  ])('a %s dashboard stays in the version it is stored with', async (_, version, spec) => {
    const server = fakeServer();
    server.put('dash', spec, { version });
    const { edit, approve } = setUp({ server });
    await approve(edit, RENAME);
    expect(server.writes()[0].path).toContain(`/${version}/`);
    expect(server.dashboards.get('dash')?.version).toBe(version);
  });

  test.each(['hasChanges', 'hasTimeChanges', 'hasVariableValueChanges'])(
    'an edit of the user that begins while the card waits: %s',
    async (flag) => {
      const page = fakePage(dashboardScene([], { uid: 'dash' }));
      const { edit, server } = setUp({ page });
      const context = testContext();
      await edit.preview(RENAME, context);
      page.scene = dashboardScene([], { uid: 'dash', isEditing: true }, { ...UNCHANGED, [flag]: true });
      expect(await edit.execute(RENAME, context)).toMatchObject({
        isError: true,
        text: expect.stringContaining('Nothing was saved: the user has unsaved edits'),
      });
      expect(server.writes()).toEqual([]);
    }
  );

  test.each<[string, JsonObject]>([
    ['another dashboard', { name: 'other' }],
    ['an object that was made anew', { uid: 'object-other' }],
  ])('an answer about %s is no proof of the save, and nothing is kept for an undo', async (_, other) => {
    const { edit, undo, server, changes, approve } = setUp();
    const answerWith = (change?: JsonObject) => {
      server.instead = ({ method }, answer) =>
        change && method === 'PUT' ? { ...answer, metadata: { ...answer.metadata, ...change } } : answer;
    };
    const context = testContext();
    await edit.preview(RENAME, context);
    answerWith(other);
    await expect(edit.execute(RENAME, context)).rejects.toMatchObject({
      message: expect.stringContaining('it is not certain what was saved'),
      outcomeUnknown: true,
    });
    expect([changes.find('dash'), changes.find('other')]).toEqual([undefined, undefined]);

    answerWith();
    await approve(edit, edits({ action: 'set_dashboard', title: 'Third' }));
    await undo.preview({ dashboard: 'dash' }, context);
    answerWith(other);
    await expect(undo.execute({ dashboard: 'dash' }, context)).rejects.toThrow('it is not certain what was saved');
    await expect(undo.preview({ dashboard: 'dash' }, testContext())).rejects.toThrow('was saved again after');
  });

  test('a new dashboard that comes back as another one cannot be deleted by an undo', async () => {
    const { create, undo, server, changes } = setUp();
    server.instead = ({ method }, answer) =>
      method === 'POST' ? { ...answer, metadata: { ...answer.metadata, name: 'dash' }, spec: shop() } : answer;
    const context = testContext();
    const args = created(newPanel('up'));
    await create.preview(args, context);
    await expect(create.execute(args, context)).rejects.toMatchObject({ outcomeUnknown: true });
    expect(changes.find('dash')).toBeUndefined();
    await expect(undo.preview({ dashboard: 'dash' }, context)).rejects.toThrow('Nothing to undo');
  });

  test('a save by somebody else while the card waits', async () => {
    const { edit, server } = setUp();
    const context = testContext();
    await edit.preview(RENAME, context);
    server.put('dash', shop([], { title: 'Of somebody else' }));
    expect(await edit.execute(RENAME, context)).toMatchObject({
      isError: true,
      text: 'Nothing was saved: the dashboard was changed or deleted after it was read. Read it again and repeat the change.',
    });
    expect(server.dashboards.get('dash')?.spec.title).toBe('Of somebody else');
  });

  test.each<[Error, string, boolean]>([
    [new GrafanaError(500, { message: 'disk full' }), 'Grafana answered with status 500: "disk full".', true],
    [new TypeError('gone'), 'The connection failed before an answer came back.', true],
    [new GrafanaError(403, { message: '' }), 'no right to save this dashboard', false],
    [new GrafanaError(422, { message: 'wrong' }), 'status 422: "wrong"', false],
  ])('%s: an unknown outcome rejects, a certain one is an answer', async (error, text, isUnknown) => {
    const { edit, create, server, changes } = setUp();
    server.before = ({ method }) => {
      if (method !== 'GET') {
        throw error;
      }
    };
    for (const [tool, args] of [
      [edit, RENAME],
      [create, created(newPanel('up'))],
    ] as const) {
      const context = testContext();
      await tool.preview(args, context);
      const run = tool.execute(args, context);
      if (isUnknown) {
        await expect(run).rejects.toThrow(text);
      } else {
        expect(await run).toMatchObject({ isError: true, text: expect.stringMatching(/^Nothing was saved/) });
      }
    }
    expect(changes.find('dash')).toBeUndefined();
  });
});

describe('an abort', () => {
  const reason = new Error('stopped');

  test.each<[string, (request: ServerRequest) => boolean]>([
    ['while the dashboard loads', ({ path }) => path.endsWith('/dto')],
    ['while the folder loads', ({ path }) => path.includes('/api/folders/')],
  ])('%s', async (_, isPhase) => {
    const { edit, server, runtime } = setUp();
    const controller = new AbortController();
    server.before = (request) => (isPhase(request) ? controller.abort(reason) : undefined);
    await expect(edit.preview(toQuery('x'), testContext({ signal: controller.signal }))).rejects.toBe(reason);
    expect([runtime.sent, server.writes()]).toEqual([[], []]);
  });

  test('while the checks run: they are cancelled and no other one starts', async () => {
    const controller = new AbortController();
    const runtime = runtimeWith(({ targets }) => {
      if ((targets[0] as unknown as { expr: string }).expr === 'last') {
        setTimeout(() => controller.abort(reason));
      }
      return undefined;
    });
    const { create } = setUp({ runtime });
    const panels = ['a', 'b', 'c', 'last', 'never'].map((query) => newPanel(query));
    await expect(create.preview(created(...panels), testContext({ signal: controller.signal }))).rejects.toBe(reason);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(runtime.sent).toHaveLength(4);
    expect(runtime.unsubscribe).toHaveBeenCalledTimes(4);
  });

  test('before the save and during it', async () => {
    const { edit, server } = setUp();
    const controller = new AbortController();
    const context = testContext({ signal: controller.signal });
    await edit.preview(RENAME, context);
    server.before = ({ method }) => (method === 'PUT' ? controller.abort(reason) : undefined);
    await expect(edit.execute(RENAME, context)).rejects.toBe(reason);
    await edit.preview(RENAME, testContext());
    const aborted = testContext({ signal: AbortSignal.abort(reason) });
    const sent = server.writes().length;
    await expect(edit.preview(RENAME, aborted)).rejects.toBe(reason);
    expect(await edit.execute(RENAME, aborted)).toMatchObject({ isError: true });
    expect(server.writes()).toHaveLength(sent);
  });

  test('after the save the undo is kept, also while the page is still behind', async () => {
    const page = fakePage(dashboardScene([], { uid: 'dash', version: 1 }));
    page.showSavedVersion = () => new Promise(() => undefined);
    const { edit, changes, server } = setUp({ page });
    const context = testContext();
    await edit.preview(RENAME, context);
    void edit.execute(RENAME, context);
    await until(() => changes.find('dash'));
    expect(changes.find('dash')?.before?.document.spec.title).toBe('Shop');
    expect(server.writes()).toHaveLength(1);
  });
});

describe('after the save', () => {
  test('the answer has the uid, the version and a link', async () => {
    const { create, edit, approve, server } = setUp();
    const { result } = await approve(create, created(newPanel('up')));
    const uid = [...server.dashboards.keys()].at(-1);
    expect(result).toMatchObject({
      isError: false,
      truncated: false,
      text: `Created the dashboard "New", uid "${uid}", version 1.\nThe checks before the save:\nPanel 1 "P" query "A": has data`,
      display: { kind: 'link', title: 'New', path: `/d/${uid}` },
    });
    expect((await approve(edit, RENAME)).result.text).toBe('Saved the dashboard "Store", uid "dash", version 2.');
  });

  test.each([
    [true, 'The open page shows it.'],
    [false, 'The open page still shows an older version, so tell the user to reload the page.'],
  ])('the open page: %s', async (shown, text) => {
    const scene = dashboardScene([], { uid: 'dash' });
    const page = fakePage(scene);
    const show = vi.spyOn(page, 'showSavedVersion').mockResolvedValue(shown);
    const { edit, undo, approve, server } = setUp({ page });
    // Grafana can take the old version off the page before the save answers
    server.before = ({ method }) => {
      page.scene = method === 'GET' ? scene : undefined;
    };
    expect((await approve(edit, RENAME)).result.text).toContain(text);
    expect(show).toHaveBeenLastCalledWith('dash', 2, true);
    page.scene = scene;
    expect((await approve(undo, { dashboard: 'dash' })).result.text).toContain(text);
    expect(show).toHaveBeenLastCalledWith('dash', 3, true);
  });

  test('a long list of checks is cut, with what needs attention first', async () => {
    const { create, approve } = setUp();
    const panels = [...Array.from({ length: 20 }, () => newPanel('up')), newPanel('SELECT 1', READER.uid)];
    const { result } = await approve(create, created(...panels), testContext({ maxResultChars: 800 }));
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(800);
    expect(result.text).toMatch(/Only \d+ of 21 are shown\.\nPanel 21 "P" query "A": not checked/);
  });
});

describe('undo', () => {
  const args = { dashboard: 'dash' };

  test('an edit goes back to the spec, the folder and the version of before', async () => {
    const { edit, undo, approve, server, runtime } = setUp();
    const { spec, annotations } = server.dashboards.get('dash')!;
    await approve(edit, { ...toSql(INSERT), message: 'Add it' });
    const { resourceVersion } = server.dashboards.get('dash')!;
    const { card, result } = await approve(undo, args);
    expect(card).toMatchObject({
      title: 'Undo the last change of the assistant',
      target: 'Dashboard "Shop"',
      dashboardSummary: { uid: 'dash' },
    });
    const lines = texts(card);
    expect(lines[0]).toMatch(
      /^undoes: null -> version 2, saved by the assistant at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\. .* Its message: "Add it"$/
    );
    expect(lines.find((line) => line.startsWith('to get the change back'))).toContain('version history');
    expect(lines.some((line) => line.includes(INSERT))).toBe(true);
    const put = server.writes()[1];
    expect(put.body?.spec).toEqual(spec);
    expect(put.body?.metadata).toMatchObject({
      resourceVersion: String(resourceVersion),
      annotations: { ...annotations, 'grafana.app/message': 'Undo of version 2' },
    });
    expect(result).toMatchObject({
      isError: false,
      text: expect.stringContaining('/d/dash?editview=versions'),
      display: { kind: 'link', path: '/d/dash' },
    });
    expect(runtime.sent).toEqual([]);
  });

  test('an undo sends the folder that its card shows', async () => {
    const { edit, undo, approve, server } = setUp();
    await approve(edit, RENAME);
    // the same state, as a server that does not count a move
    server.folders.set('new', { title: 'New place', canSave: true });
    server.dashboards.get('dash')!.annotations = { 'grafana.app/folder': 'new' };
    const { card } = await approve(undo, args);
    expect(texts(card)).toContain('Folder: "New place", uid "new" -> "New place", uid "new"');
    expect(server.dashboards.get('dash')?.annotations).toMatchObject({ 'grafana.app/folder': 'new' });
  });

  test('SQL that comes back with an undo is named too', async () => {
    const { edit, undo, approve, server, runtime } = setUp();
    server.put('dash', shop([panel(1, { datasource: WRITER, targets: [{ refId: 'A', rawSql: INSERT }] })]));
    await approve(edit, edits({ action: 'remove_panel', panel_id: 1 }));
    expect(checksOf(await undo.preview(args, testContext()))).toEqual([
      `not checked: the assistant checks no query of an undo. ${OPEN_WARNING}`,
    ]);
    expect(runtime.sent).toEqual([]);
  });

  test('a created dashboard is deleted, only as the object and the version that was saved', async () => {
    const { create, undo, approve, server } = setUp();
    await approve(create, created(newPanel('up')));
    const uid = [...server.dashboards.keys()].at(-1)!;
    const { objectUid, resourceVersion, spec } = server.dashboards.get(uid)!;
    const { card, result } = await approve(undo, { dashboard: uid });
    expect(card.title).toBe('Delete the dashboard that the assistant created');
    expect(card.target).toBe('Dashboard "New"');
    expect(card.dashboardSummary?.uid).toBe(uid);
    expect(card.dashboardSummary?.note).toBeUndefined();
    expect(card.dashboardSummary?.warnings).toEqual(['The assistant cannot restore a deleted dashboard.']);
    expect(card.dashboard?.().changes.removed).toMatchObject([{ title: 'P' }]);
    expect(texts(card)).not.toContainEqual(expect.stringContaining('Grafana Live'));
    expect(texts(card)[0]).toBe('Dashboard: "New" with 1 panel -> deleted');
    expect(applyPatch(JSON.stringify(spec, null, 2).split('\n'), card.rawDiff!)).toEqual([]);
    expect(server.writes().at(-1)).toMatchObject({
      method: 'DELETE',
      body: { preconditions: { uid: objectUid, resourceVersion: String(resourceVersion) } },
    });
    expect(result).toMatchObject({ isError: false, text: expect.stringContaining('is deleted.') });
    expect(server.dashboards.has(uid)).toBe(false);
  });

  test('no created dashboard is deleted under the edits of the user', async () => {
    const page = fakePage();
    const { create, undo, approve, server } = setUp({ page });
    await approve(create, created(newPanel('up')));
    const uid = [...server.dashboards.keys()].at(-1)!;
    const context = testContext();
    await undo.preview({ dashboard: uid }, context);
    page.scene = dashboardScene([], { uid, isEditing: true, isDirty: true });
    expect(await undo.execute({ dashboard: uid }, context)).toMatchObject({ isError: true });
    expect(server.dashboards.has(uid)).toBe(true);
  });

  test('not twice, and not without a change of this page', async () => {
    const { edit, undo, approve } = setUp();
    await expect(undo.preview(args, testContext())).rejects.toThrow('/d/dash?editview=versions');
    await approve(edit, RENAME);
    await approve(undo, args);
    await expect(undo.preview(args, testContext())).rejects.toThrow('only the last change');
  });

  test('not after a save by somebody else, before the card or while it waits', async () => {
    const { edit, undo, approve, server } = setUp();
    await approve(edit, RENAME);
    const context = testContext();
    await undo.preview(args, context);
    server.put('dash', shop([], { title: 'Of somebody else' }));
    expect(await undo.execute(args, context)).toMatchObject({
      isError: true,
      text: expect.stringContaining('was changed or deleted'),
    });
    await expect(undo.preview(args, testContext())).rejects.toThrow('was saved again after the last change');
    expect(server.dashboards.get('dash')?.spec.title).toBe('Of somebody else');
  });

  test('not over edits of the user, and not without the right', async () => {
    const page = fakePage();
    const { edit, undo, approve, server } = setUp({ page });
    await approve(edit, RENAME);
    const context = testContext();
    await undo.preview(args, context);
    page.scene = dashboardScene([], { uid: 'dash', isEditing: true, isDirty: true });
    expect(await undo.execute(args, context)).toMatchObject({ isError: true });
    await expect(undo.preview(args, testContext())).rejects.toThrow('unsaved edits');
    page.scene = undefined;
    server.rights = [false];
    await expect(undo.preview(args, testContext())).rejects.toThrow('no right to save');
    expect(server.writes()).toHaveLength(1);
  });

  test('the conversations of one page share it, and a new page has nothing', async () => {
    const first = setUp();
    await first.approve(first.edit, RENAME);
    const { server, changes } = first;
    const second = setUp({ server, changes });
    expect((await second.undo.preview(args, testContext())).title).toContain('Undo');
    await expect(setUp({ server }).undo.preview(args, testContext())).rejects.toThrow('Nothing to undo');
  });

  test('of two edits only the last one', async () => {
    const { edit, undo, approve, server } = setUp();
    await approve(edit, RENAME);
    await approve(edit, edits({ action: 'set_dashboard', title: 'Third' }));
    await approve(undo, args);
    expect(server.dashboards.get('dash')?.spec.title).toBe('Store');
  });
});

describe('a v2 query that names its own source in its settings', () => {
  const query = (spec: JsonObject) => ({
    kind: 'PanelQuery',
    spec: {
      refId: 'A',
      hidden: false,
      query: { kind: 'DataQuery', group: PROM.type, version: 'v0', datasource: { name: PROM.uid }, spec },
    },
  });
  const v2With = (spec: JsonObject) => {
    const server = fakeServer();
    const dashboard = JSON.parse(JSON.stringify(v2Sample().spec));
    dashboard.elements['panel-1'].spec.data.spec.queries = [query(spec)];
    server.put('dash', dashboard, { version: 'v2' });
    return setUp({ server });
  };
  const own = { rawSql: 'SELECT 1', datasource: READER, hide: false };

  test('the card names the source that Grafana asks, and its SQL does not run', async () => {
    const { edit, runtime } = v2With(own);
    const card = await edit.preview(toQuery('SELECT 2'), testContext());
    const shown = card.changes.find(({ setting }) => setting.endsWith('query A'))?.after;
    expect(shown).toContain(`type "${READER.type}", uid "${READER.uid}"`);
    expect(shown).toContain(`not used, but written in the query: "Prometheus", type "prometheus", uid "${PROM.uid}"`);
    expect(shown).toContain('rawSql:\nSELECT 2');
    expect(checksOf(card)).toEqual([expect.stringMatching(/^not checked: a query of the assistant needs an approval/)]);
    expect(runtime.sent).toEqual([]);
  });

  test.each([
    ['its source', update(1, { datasource: WRITER.uid })],
    ['its hidden state', update(1, { queries: [{ ref_id: 'A', hidden: true }] })],
  ])('a change of %s there is refused, because Grafana would not take it', async (_, change) => {
    const { edit, runtime } = v2With(own);
    await expect(edit.preview(edits(change), testContext())).rejects.toThrow('inside its settings');
    expect(runtime.sent).toEqual([]);
  });

  test('a variable whose settings name a source gets no card for its query', async () => {
    const server = fakeServer();
    const dashboard = JSON.parse(JSON.stringify(v2Sample().spec));
    dashboard.variables[1].spec.query.spec = { rawSql: "SELECT '$env'", datasource: READER };
    server.put('dash', dashboard, { version: 'v2' });
    server.library.set('lib-1', {
      title: 'L',
      type: 'timeseries',
      datasource: PROM,
      targets: [{ refId: 'A', expr: 'up' }],
    });
    const { edit } = setUp({ server });
    const change = edits({ action: 'update_variable', variable: { name: 'env', values: ['prod', 'test'] } });
    await expect(edit.preview(change, testContext())).rejects.toThrow(
      'Nothing was saved: Grafana\'s choice of the data source of Variable "job" cannot be read with certainty from the saved dashboard, so the card cannot show it. Ask the user to correct that query in Grafana.'
    );
  });

  test('an undo that brings back a panel that is not certain gets no card', async () => {
    const { edit, undo, approve, server } = v2With({ ...own, datasource: 'Postgres reader' });
    const loki = update(1, { datasource: 'lab-loki', queries: [{ ref_id: 'A', query: '{job="a"}' }] });
    await approve(edit, edits(loki));
    await expect(undo.preview({ dashboard: 'dash' }, testContext())).rejects.toThrow('cannot be read with certainty');
    expect(server.writes()).toHaveLength(1);
  });

  test('a panel that is not certain gets no card, but another change does', async () => {
    const { edit, runtime } = v2With({ ...own, datasource: 'Postgres reader' });
    await expect(edit.preview(toQuery('SELECT 2'), testContext())).rejects.toThrow(
      /^Nothing was saved: Grafana's choice of the data source of Panel 1 .* query "A" cannot be read with certainty/
    );
    expect((await edit.preview(RENAME, testContext())).title).toBe('Save changes of a dashboard');
    expect(runtime.sent).toEqual([]);
  });
});

describe('the open page after a save', () => {
  const NOT_LOADED = 'The assistant did not load it';
  /** A page that shows the dashboard, and the new version after one load. */
  const openPage = () => {
    const page = fakePage(dashboardScene([], { version: 1 }));
    page.reload.mockImplementation(() => {
      page.scene = dashboardScene([], { version: 1e9 });
    });
    return page;
  };
  const pageLine = ({ changes }: ApprovalPreview) => changes.find(({ setting }) => setting === 'open page')?.after;
  const sqlPanel = (datasource = WRITER) => panel(1, { datasource, targets: [{ refId: 'A', rawSql: 'SELECT 1' }] });

  /** The card and the result of one approved call, with the time that the page needs to show a version. */
  async function approveOpen(setup: ReturnType<typeof setUp>, tool: WriteTool, args: object) {
    installClock();
    const done = setup.approve(tool, args);
    await clock.tickAsync(10_000);
    return done;
  }

  test.each([
    ['SQL that needs an approval', toSql('SELECT 1'), 0],
    ['PromQL', toQuery('up{a="b"}'), 1],
  ])('an edit with %s', async (_, args, reloads) => {
    const page = openPage();
    const setup = setUp({ page });
    const { card, result } = await approveOpen(setup, setup.edit, args);
    expect(page.reload).toHaveBeenCalledTimes(reloads);
    expect(result.isError).toBe(false);
    expect(result.text.includes(NOT_LOADED)).toBe(reloads === 0);
    expect(pageLine(card) !== undefined).toBe(reloads === 0);
    expect(result.text.includes('The open page shows it')).toBe(reloads === 1);
  });

  test.each([
    ['SQL that needs an approval', [sqlPanel()], edits({ action: 'remove_panel', panel_id: 1 }), 0],
    ['PromQL', [panel(1)], toQuery('up{a="b"}'), 1],
  ])('an undo that brings back %s', async (_, panels, args, reloads) => {
    const page = openPage();
    const server = fakeServer();
    server.put('dash', shop(panels));
    const setup = setUp({ page, server });
    page.scene = undefined;
    expect((await setup.approve(setup.edit, args)).result.isError).toBe(false);
    page.scene = dashboardScene([], { version: 1 });
    const { card, result } = await approveOpen(setup, setup.undo, { dashboard: 'dash' });
    expect(page.reload).toHaveBeenCalledTimes(reloads);
    expect(result.isError).toBe(false);
    expect(result.text.includes(NOT_LOADED)).toBe(reloads === 0);
    expect(pageLine(card) !== undefined).toBe(reloads === 0);
  });

  test('an undo that brings back SQL on a marked source, whose mark nothing proves', async () => {
    const page = openPage();
    const server = fakeServer();
    server.put('dash', shop([sqlPanel(READER)]));
    const setup = setUp({ page, server, marked: [READER.uid] });
    page.scene = undefined;
    expect((await setup.approve(setup.edit, edits({ action: 'remove_panel', panel_id: 1 }))).result.isError).toBe(
      false
    );
    page.scene = dashboardScene([], { version: 1 });
    const { card, result } = await approveOpen(setup, setup.undo, { dashboard: 'dash' });
    expect(pageLine(card)).toContain('Grafana reloads this page');
    expect(texts(card)).toContainEqual(expect.stringContaining(LIVE_WARNING));
    expect(page.reload).not.toHaveBeenCalled();
    expect(result.text).toContain(NOT_LOADED);
  });

  test('SQL on a marked source whose mark the check could not prove', async () => {
    const page = openPage();
    const confirmUnseen = () => Promise.reject(new Error('gone'));
    const setup = setUp({ page, marked: [READER.uid], confirmUnseen });
    const { card, result } = await approveOpen(setup, setup.edit, toSql('SELECT 1', READER.uid));
    expect(checksOf(card)[0]).toMatch(
      /could not be confirmed.*Grafana runs this query when the dashboard opens or reloads/
    );
    expect(page.reload).not.toHaveBeenCalled();
    expect(result.text).toContain(NOT_LOADED);
  });

  // grafana 13.4 loads the saved version into an open dashboard by itself after every save, as in the u31 lab run
  test('Grafana loads the saved version by itself: the card and the answer say that its queries run', async () => {
    const page = fakePage();
    const server = fakeServer();
    server.put('dash', shop());
    Object.defineProperty(page, 'scene', {
      get: () => dashboardScene([], { version: server.dashboards.get('dash')?.generation }),
    });
    const setup = setUp({ page, server });
    const { card, result } = await approveOpen(setup, setup.edit, toSql('SELECT 1'));
    expect(pageLine(card)).toContain(
      'With Grafana Live on (the default), Grafana reloads this page as soon as you save. Visible panels run their queries immediately, including those that need approval.'
    );
    expect(card.dashboardSummary?.warnings).toContain(
      'This page can run queries immediately after saving, including those that need approval.'
    );
    expect(page.reload).not.toHaveBeenCalled();
    expect(result.text).toContain(
      'Grafana loaded this version into the open page by itself, and that runs its queries there'
    );
    expect(result.text).not.toContain(NOT_LOADED);
  });

  test('the workspace warns about other open pages without claiming this page will reload', async () => {
    const setup = setUp();
    const { card, result } = await setup.approve(setup.edit, toSql('SELECT 1'));
    expect(texts(card)).toContainEqual(expect.stringContaining(LIVE_WARNING));
    expect(pageLine(card)).toBeUndefined();
    expect(result.text).not.toContain(NOT_LOADED);
  });

  test('even a rename and its undo can reload other open pages', async () => {
    const { approve, edit, undo } = setUp();
    const saved = await approve(edit, RENAME);
    const restored = await approve(undo, { dashboard: 'dash' });
    expect(saved.card.dashboardSummary?.warnings).toEqual([]);
    expect(restored.card.dashboardSummary?.warnings).toEqual(['Use Grafana version history to reverse this undo.']);
    for (const { card } of [saved, restored]) {
      expect(card.dashboardSummary?.note).toBe('People who have this dashboard open will see the change right away.');
      expect(texts(card)).toContainEqual(expect.stringContaining(LIVE_WARNING));
    }
  });

  // only the queries that the card shows count: the page has already run the others when it was opened
  test('an edit that leaves an older SQL panel as it is loads the page', async () => {
    const page = openPage();
    const server = fakeServer();
    server.put('dash', shop([sqlPanel(), panel(2)]));
    const setup = setUp({ page, server });
    const { card } = await approveOpen(setup, setup.edit, RENAME);
    expect(pageLine(card)).toBeUndefined();
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  // the page still shows the version from before the first save, so a load would run its SQL for the first time
  test('an edit that shows no query, after an edit that kept the page, keeps it too', async () => {
    const page = openPage();
    const setup = setUp({ page });
    expect((await approveOpen(setup, setup.edit, toSql('SELECT 1'))).result.text).toContain(NOT_LOADED);
    const { card, result } = await approveOpen(setup, setup.edit, RENAME);
    expect(checksOf(card)).toEqual([]);
    expect(page.reload).not.toHaveBeenCalled();
    expect(result.text).toContain(NOT_LOADED);
    expect(pageLine(card)).toBeDefined();
  });

  test('an undo that shows no query, after two edits that kept the page, keeps it too', async () => {
    const page = openPage();
    const setup = setUp({ page });
    await approveOpen(setup, setup.edit, toSql('SELECT 1'));
    const second = edits(update(2, { datasource: WRITER.uid, queries: [{ query: 'SELECT 2' }] }));
    expect((await approveOpen(setup, setup.edit, second)).result.text).toContain(NOT_LOADED);
    const { card, result } = await approveOpen(setup, setup.undo, { dashboard: 'dash' });
    // panel 2 goes back to PromQL. the SQL of panel 1 stays as it is and is not on the card
    expect(checksOf(card).some((check) => check?.includes(RUNS_ON_OPEN))).toBe(false);
    expect(page.reload).not.toHaveBeenCalled();
    expect(result.text).toContain(NOT_LOADED);
    expect(pageLine(card)).toBeDefined();
  });

  test('an undo of an edit that kept the page loads it: the page already shows what comes back', async () => {
    const page = openPage();
    const setup = setUp({ page });
    await approveOpen(setup, setup.edit, toSql('SELECT 1'));
    const { card } = await approveOpen(setup, setup.undo, { dashboard: 'dash' });
    expect(pageLine(card)).toBeUndefined();
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  test('a page behind the saved version, whose queries need no approval, is loaded', async () => {
    const page = openPage();
    const setup = setUp({ page });
    page.scene = undefined;
    await setup.approve(setup.edit, toQuery('up{a="b"}'));
    page.scene = dashboardScene([], { version: 1 });
    const { card } = await approveOpen(setup, setup.edit, RENAME);
    expect(pageLine(card)).toBeUndefined();
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['an unknown version', { version: undefined }],
    ['a version that the assistant has not seen', { version: 0 }],
  ])('a page with %s counts every query of the saved version', async (_, state) => {
    const page = openPage();
    page.scene = dashboardScene([], state);
    const server = fakeServer();
    server.put('dash', shop([sqlPanel(), panel(2)]));
    const setup = setUp({ page, server });
    const { card, result } = await approveOpen(setup, setup.edit, RENAME);
    expect(pageLine(card)).toBeDefined();
    expect(page.reload).not.toHaveBeenCalled();
    expect(result.text).toContain(NOT_LOADED);
  });

  test.each([
    ['SQL that needs an approval', { targets: [{ refId: 'A', rawSql: 'SELECT 1', datasource: WRITER }] }, 0],
    ['PromQL', { datasource: PROM, targets: [{ refId: 'A', expr: 'up', datasource: PROM }] }, 1],
    ['a definition that cannot be read', undefined, 0],
  ])('a page behind the saved version, with a library panel of %s', async (_, definition, reloads) => {
    const page = openPage();
    // older than the version in Grafana, and not one that the assistant has seen
    page.scene = dashboardScene([], { version: 0 });
    const server = fakeServer();
    server.put('dash', shop([panel(1, { libraryPanel: { uid: 'lib', name: 'Shared' } })]));
    if (definition) {
      server.library.set('lib', { title: 'lib', type: 'table', datasource: WRITER, ...definition });
    }
    const setup = setUp({ page, server });
    const { result } = await approveOpen(setup, setup.edit, RENAME);
    expect(result.isError).toBe(false);
    expect(page.reload).toHaveBeenCalledTimes(reloads);
  });

  const REFUSED = 'the save would now run queries there that need the approval of the user, which the card did not say';

  /** Executes after the page changed under a card without the line of the open page, which saves nothing. */
  async function refusedAfter(setup: ReturnType<typeof setUp>, tool: WriteTool, args: object, change: () => void) {
    const context = testContext();
    const card = await tool.preview(args, context);
    expect(pageLine(card)).toBeUndefined();
    change();
    const writes = setup.server.writes().length;
    installClock();
    const done = tool.execute(args, context);
    await clock.tickAsync(10_000);
    expect(await done).toMatchObject({ isError: true, text: expect.stringContaining(REFUSED) });
    expect(setup.server.writes()).toHaveLength(writes);
    expect(setup.page.reload).not.toHaveBeenCalled();
  }

  // the save runs SQL queries all the same, but the card had no line of the open page, because the page was closed then
  describe.each([
    [
      'an edit',
      async () => {
        const page = openPage();
        const setup = setUp({ page });
        page.scene = undefined;
        return { page, setup, tool: setup.edit, args: toSql('SELECT 1') as object };
      },
    ],
    [
      'an undo',
      async () => {
        const page = openPage();
        const server = fakeServer();
        server.put('dash', shop([sqlPanel(), panel(2)]));
        const setup = setUp({ page, server });
        page.scene = undefined;
        await setup.approve(setup.edit, edits({ action: 'remove_panel', panel_id: 1 }));
        return { page, setup, tool: setup.undo, args: { dashboard: 'dash' } as object };
      },
    ],
  ])('%s with a page that was closed when the card was shown', (_, prepare) => {
    async function executeAfter(opens: boolean) {
      const { page, setup, tool, args } = await prepare();
      const context = testContext();
      const card = await tool.preview(args, context);
      expect(pageLine(card)).toBeUndefined();
      if (opens) {
        page.scene = dashboardScene([], { version: 1 });
      }
      const writes = setup.server.writes().length;
      installClock();
      const done = tool.execute(args, context);
      await clock.tickAsync(10_000);
      return { result: await done, written: setup.server.writes().length - writes };
    }

    test('the page opened before the approval: nothing is saved', async () => {
      const { result, written } = await executeAfter(true);
      expect(result).toMatchObject({ isError: true, text: expect.stringContaining(REFUSED) });
      expect(written).toBe(0);
    });

    test('the page still closed at the approval: it is saved', async () => {
      const { result, written } = await executeAfter(false);
      expect(result.isError).toBe(false);
      expect(written).toBe(1);
    });
  });

  test('an undo whose page was opened behind the saved version after the card was shown saves nothing', async () => {
    const page = openPage();
    const server = fakeServer();
    server.put('dash', shop([sqlPanel(), panel(2)]));
    const setup = setUp({ page, server });
    page.scene = undefined;
    await setup.approve(setup.edit, RENAME);
    await refusedAfter(setup, setup.undo, { dashboard: 'dash' }, () => {
      page.scene = dashboardScene([], { version: 0 });
    });
    restoreClock();
    // a new card says what the save runs, and its approval undoes the change that is still kept
    const { card, result } = await approveOpen(setup, setup.undo, { dashboard: 'dash' });
    expect(pageLine(card)).toBeDefined();
    expect(result.isError).toBe(false);
    expect(result.text).toContain('is undone');
  });

  test('an undo whose open page moved to a version that it has not seen after the card was shown saves nothing', async () => {
    const page = openPage();
    const server = fakeServer();
    server.put('dash', shop([sqlPanel(), panel(2)]));
    const setup = setUp({ page, server });
    page.scene = undefined;
    await setup.approve(setup.edit, RENAME);
    page.scene = dashboardScene([], { version: server.dashboards.get('dash')!.generation });
    await refusedAfter(setup, setup.undo, { dashboard: 'dash' }, () => {
      page.scene = dashboardScene([], { version: undefined });
    });
  });

  test('a page that was opened behind the saved version after the card was shown saves nothing', async () => {
    const page = openPage();
    const server = fakeServer();
    server.put('dash', shop([sqlPanel(), panel(2)]));
    const setup = setUp({ page, server });
    page.scene = undefined;
    await refusedAfter(setup, setup.edit, RENAME, () => {
      page.scene = dashboardScene([], { version: 0 });
    });
    restoreClock();
    const { card, result } = await approveOpen(setup, setup.edit, RENAME);
    expect(pageLine(card)).toBeDefined();
    expect(result.isError).toBe(false);
    expect(result.text).toContain(NOT_LOADED);
  });
});

test.each([
  ['outside of all folders', {}, true],
  ['in a folder', { folder: 'open-folder' }, false],
])('a new dashboard %s: the card names the permissions exactly when the grant is sent', async (_, place, grants) => {
  const { create, approve, server } = setUp();
  const { card } = await approve(create, { ...created(newPanel('up')), ...place });
  const line = card.changes.find(({ setting }) => setting === 'Permissions');
  expect(card.dashboardSummary?.text).toContain(grants ? 'Default permissions' : 'In folder "Open folder"');
  const [post] = server.writes().filter(({ method }) => method === 'POST');
  const annotations = (post.body?.metadata as JsonObject).annotations as JsonObject;
  expect('grafana.app/grant-permissions' in annotations).toBe(grants);
  expect(annotations['grafana.app/grant-permissions']).toBe(grants ? 'default' : undefined);
  expect(line?.after).toBe(
    grants ? 'The default permissions that Grafana gives a dashboard outside of all folders.' : undefined
  );
});
