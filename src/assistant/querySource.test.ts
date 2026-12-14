import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { installClock, clock, restoreClock } from '../testClock';
import { config } from '@grafana/runtime';

import { deferred } from '../chat/scriptedSession';
import type { WriteTool } from '../contracts';
import { fakeAlerting, readRecorded, withoutAlerting } from '../tools/alerting/testAlerting';
import { GrafanaError, type GrafanaClient } from '../tools/query';
import { testContext } from '../tools/query/testGrafana';
import { createQuerySource } from './querySource';

const POSTGRES = { uid: 'pg', name: 'Orders', type: 'grafana-postgresql-datasource' };
const PROMETHEUS = { uid: 'prom', name: 'Metrics', type: 'prometheus' };
const SETTINGS = '/api/plugins/vshuraeff-kialisto-app/settings';
const marked = { jsonData: { readOnlySqlSources: ['pg'] } };
const UNREADABLE = expect.stringContaining('asks before every SQL query');
const { signal } = new AbortController();

function setup(sources = [POSTGRES, PROMETHEUS]) {
  const get = vi.fn<(...args: [string, AbortSignal]) => Promise<unknown>>(async (path) =>
    path === '/api/user' ? { id: 3, orgId: 1 } : marked
  );
  const post = vi.fn(() => Promise.reject(new GrafanaError(403, {})));
  const grafana: GrafanaClient = { listDataSources: () => sources, get, post };
  const source = createQuerySource(withoutAlerting(grafana));
  const tool = source.tools!().find(({ name }) => name === 'run_sql')!;
  return {
    get,
    post,
    source,
    tool,
    isFree: (datasource = 'pg') => source.runsWithoutApproval!(tool, { datasource, sql: 'SELECT 1' }),
  };
}

beforeEach(() => {
  Object.assign(config.bootData.user, { isSignedIn: true, id: 3, orgId: 1, orgRole: 'Editor' });
});
afterEach(() => restoreClock());

it('gives the same tools each time and requests nothing before the first refresh', () => {
  const { source, get, isFree } = setup();
  expect(source.tools!()).toBe(source.tools!());
  expect(isFree()).toBe(false);
  expect(get).not.toHaveBeenCalled();
});

it('frees only its own tool object, and only on a marked source', async () => {
  const { source, tool, get, isFree } = setup();
  await source.refresh(signal);
  expect(get.mock.calls.map(([path]) => path)).toEqual([SETTINGS]);
  expect(isFree()).toBe(true);
  expect(isFree('prom')).toBe(false);
  expect(source.runsWithoutApproval!({ ...tool }, { datasource: 'pg', sql: 'SELECT 1' })).toBe(false);
  expect(source.problem!()).toBeUndefined();
});

it('has no mark while it reads', async () => {
  const { source, get, isFree } = setup();
  await source.refresh(signal);
  const answer = deferred<unknown>();
  get.mockReturnValueOnce(answer.promise);
  const reading = source.refresh(signal);
  expect(isFree()).toBe(false);
  answer.resolve(marked);
  await reading;
  expect(isFree()).toBe(true);
});

// the user of the page comes from its boot data, which a sign-in elsewhere does not change: only the session does
it.each([{ id: 4, orgId: 1 }, { id: 3, orgId: 2 }, {}])(
  'the marks end when the session has another user, also between the question and the execution (%j)',
  async (sessionUser) => {
    const { source, tool, post, get, isFree } = setup();
    const run = () => (tool as WriteTool).execute({ datasource: 'pg', sql: 'SELECT 1' }, testContext());
    await source.refresh(signal);
    expect(isFree()).toBe(true);
    get.mockImplementation(async (path) => (path === '/api/user' ? sessionUser : marked));
    expect(await run()).toMatchObject({ isError: true, text: expect.stringContaining('Nothing ran') });
    expect(post).not.toHaveBeenCalled();
    expect(isFree()).toBe(false);
    get.mockImplementation(async (path) => (path === '/api/user' ? { id: 3, orgId: 1 } : marked));
    await source.refresh(signal);
    await run();
    expect(post).toHaveBeenCalledTimes(1);
  }
);

it('aborting the dispatch check cancels both reads and late answers cannot restore the exemption', async () => {
  const { source, tool, get, post, isFree } = setup();
  await source.refresh(signal);
  const user = deferred<unknown>();
  const settings = deferred<unknown>();
  get.mockReturnValueOnce(user.promise).mockReturnValueOnce(settings.promise);
  const controller = new AbortController();
  const run = tool.execute({ datasource: 'pg', sql: 'SELECT 1' }, { ...testContext(), signal: controller.signal });
  const checks = get.mock.calls.slice(1);
  expect(checks.map(([path]) => path)).toEqual(['/api/user', SETTINGS]);
  controller.abort();
  expect(checks.every(([, request]) => request.aborted)).toBe(true);
  expect(await run).toMatchObject({ isError: true, text: expect.stringContaining('Nothing ran') });
  user.resolve({ id: 3, orgId: 1 });
  settings.resolve(marked);
  expect(isFree()).toBe(false);
  expect(post).not.toHaveBeenCalled();
});

it.each([
  { ...POSTGRES, uid: 'other' },
  { ...POSTGRES, type: 'unknown' },
])(
  'the exported check requires an eligible source in this turn, even if its current mark exists (%j)',
  async (candidate) => {
    const { source, get, isFree } = setup();
    await source.refresh(signal);
    get.mockImplementation(async (path) =>
      path === '/api/user' ? { id: 3, orgId: 1 } : { jsonData: { readOnlySqlSources: [candidate.uid] } }
    );
    await expect(source.confirmUnseen(candidate, signal)).rejects.toThrow('Nothing ran');
    expect(isFree()).toBe(false);
  }
);

describe('the test run of an alert rule with SQL', () => {
  const RULE = {
    title: 'Orders by region',
    folder: 'f-u11',
    datasource: 'lab-postgres-reader',
    query: 'SELECT region, count(*) AS orders\nFROM public.orders\nGROUP BY 1',
    operator: '>=',
    threshold: 100,
    reducer: 'max',
  };
  const user = async (): Promise<unknown> => ({ id: 3, orgId: 1 });
  const marks = async (): Promise<unknown> => ({ jsonData: { readOnlySqlSources: [RULE.datasource] } });

  /** In the state after the start of a turn, with the recorded answers of Grafana for a new rule. */
  async function startTurn() {
    const client = fakeAlerting([...readRecorded('create-sql'), readRecorded('create')[2]]);
    const answers = { user: vi.fn(user), marks: vi.fn(marks) };
    const { get } = client;
    client.get = (path, request) =>
      path === '/api/user' ? answers.user() : path === SETTINGS ? answers.marks() : get(path, request);
    const source = createQuerySource(client);
    await source.refresh(signal);
    expect(answers.marks).toHaveBeenCalledTimes(1);
    const find = (name: string) => source.tools!().find((tool) => tool.name === name) as WriteTool;
    const isFree = () => source.runsWithoutApproval!(find('run_sql'), { datasource: RULE.datasource, sql: 'SELECT 1' });
    return {
      answers,
      isFree,
      queries: () => client.sent.filter(({ path }) => path === '/api/v1/eval' || path === '/api/ds/query'),
      readCard: async () => {
        const { changes } = await find('create_alert_rule').preview(RULE, testContext());
        return changes.find(({ setting }) => setting === 'test')?.after;
      },
    };
  }

  it('uses the marks of the query tools, which were read once for the turn, and proves them again', async () => {
    const { answers, isFree, queries, readCard } = await startTurn();
    expect(isFree()).toBe(true);
    expect(await readCard()).toContain('In a test run');
    expect(queries()).toHaveLength(1);
    expect(answers.marks).toHaveBeenCalledTimes(2);
    expect(answers.user).toHaveBeenCalledTimes(1);
  });

  it.each<[string, 'user' | 'marks', () => Promise<unknown>]>([
    ['a removed mark', 'marks', async () => ({ jsonData: { readOnlySqlSources: [] } })],
    ['another user', 'user', async () => ({ id: 4, orgId: 1 })],
    ['another organization', 'user', async () => ({ id: 3, orgId: 2 })],
    ['a failed check', 'marks', () => Promise.reject(new TypeError('network'))],
  ])('sends no query after %s, shows the card, and the next SQL asks too', async (_, endpoint, answer) => {
    const { answers, isFree, queries, readCard } = await startTurn();
    answers[endpoint].mockImplementationOnce(answer);
    expect(await readCard()).toContain('was not tested');
    expect(queries()).toEqual([]);
    expect(isFree()).toBe(false);
  });
});

it.each(['turn', 'viewer'])(
  'refuses an older dispatch check when the %s changes while its reads run',
  async (change) => {
    const { source, tool, get, post, isFree } = setup();
    await source.refresh(signal);
    const user = deferred<unknown>();
    get.mockReturnValueOnce(user.promise);
    const run = tool.execute({ datasource: 'pg', sql: 'SELECT 1' }, testContext());
    if (change === 'turn') {
      await source.refresh(signal);
    } else {
      config.bootData.user.id = 4;
    }
    user.resolve({ id: 3, orgId: 1 });
    expect(await run).toMatchObject({ isError: true, text: expect.stringContaining('Nothing ran') });
    expect(post).not.toHaveBeenCalled();
    expect(isFree()).toBe(change === 'turn');
  }
);

it.each([
  ['an error status', () => Promise.reject(new GrafanaError(403, {}))],
  ['no connection', () => Promise.reject(new TypeError('network'))],
  ['an answer that is no object', async () => '<html>'],
])('%s leaves no mark and says so until a read succeeds', async (_, answer) => {
  const { source, get, isFree } = setup();
  await source.refresh(signal);
  get.mockImplementationOnce(answer);
  await source.refresh(signal);
  expect(isFree()).toBe(false);
  expect(source.problem!()).toEqual(UNREADABLE);
  await source.refresh(signal);
  expect(isFree()).toBe(true);
  expect(source.problem!()).toBeUndefined();
});

it('says nothing about a failed read where no SQL source exists', async () => {
  const { source, get } = setup([PROMETHEUS]);
  get.mockRejectedValue(new TypeError('network'));
  await source.refresh(signal);
  expect(source.problem!()).toBeUndefined();
});

it('a late answer leaves no mark, also when it comes after the limit', async () => {
  installClock();
  const { source, get, isFree } = setup();
  const answer = deferred<unknown>();
  get.mockReturnValueOnce(answer.promise);
  const reading = source.refresh(signal);
  await clock.tickAsync(2900);
  await reading;
  expect(source.problem!()).toEqual(UNREADABLE);
  answer.resolve(marked);
  await clock.tickAsync(0);
  expect(isFree()).toBe(false);
});

it('an older refresh that ends late never fills the marks of a newer one', async () => {
  const { source, get, isFree } = setup();
  const older = deferred<unknown>();
  get.mockReturnValueOnce(older.promise).mockResolvedValueOnce({ jsonData: { readOnlySqlSources: [] } });
  const first = source.refresh(signal);
  await source.refresh(signal);
  older.resolve(marked);
  await first;
  expect(isFree()).toBe(false);
  expect(source.problem!()).toBeUndefined();
});

it('a read that the user stopped is no failure', async () => {
  const { source, get, isFree } = setup();
  const controller = new AbortController();
  get.mockReturnValueOnce(new Promise(() => {}));
  const reading = source.refresh(controller.signal);
  controller.abort(new Error('stopped'));
  await reading;
  expect(isFree()).toBe(false);
  expect(source.problem!()).toBeUndefined();
});
