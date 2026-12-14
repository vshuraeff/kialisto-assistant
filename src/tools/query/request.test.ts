import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import { installClock, clock, restoreClock } from '../../testClock';
import type { AssistantTool } from '../../contracts';
import { createQueryTools, runQueries, ToolFailure, type GrafanaClient } from './index';
import { fakeGrafana, SOURCES, testContext, testMarks } from './testGrafana';

const RANGE = { fromMs: 1_800_000_000_000, toMs: 1_800_003_600_000 };
const query = (refId: string) => ({ refId, datasource: { uid: 'lab-prometheus', type: 'prometheus' }, expr: 'up' });
const { signal } = new AbortController();

/** Never answers, and notes the signals it got. */
function silentGrafana() {
  const signals: AbortSignal[] = [];
  const wait = (requestSignal: AbortSignal) => {
    signals.push(requestSignal);
    return new Promise<never>(() => undefined);
  };
  const client: GrafanaClient = {
    listDataSources: () => SOURCES,
    get: (_, requestSignal) => wait(requestSignal),
    post: (_, __, requestSignal) => wait(requestSignal),
  };
  return { client, signals };
}

const CALLS: Array<[string, object]> = [
  ['find_metrics', { datasource: 'lab-prometheus', search: 'up' }],
  ['list_labels', { datasource: 'lab-loki' }],
  ['list_log_streams', { datasource: 'lab-loki', selector: '{a="b"}' }],
  ['query_prometheus', { datasource: 'lab-prometheus', query: 'up' }],
  ['query_loki', { datasource: 'lab-loki', query: '{a="b"}' }],
  ['query_tempo', { datasource: 'lab-tempo', query: '{}' }],
  ['list_sql_tables', { datasource: 'lab-postgres-reader' }],
  ['read_sql_table', { datasource: 'lab-postgres-reader', table: 'a' }],
  ['run_sql', { datasource: 'lab-postgres-reader', sql: 'SELECT 1' }],
  ['run_datasource_query', { datasource: 'lab-testdata', query: { a: 1 } }],
];

/** Starts a call as the loop does: a write after its card, in the same turn. */
async function start(tool: AssistantTool, args: object, context = testContext()) {
  if (tool.effect === 'write') {
    await tool.preview(args, context);
  }
  // wrapped, so that the caller does not wait for the end
  return { result: tool.execute(args, context) };
}

function findTool(grafana: GrafanaClient, name: string): AssistantTool {
  const { tools } = createQueryTools({ ...testMarks(), grafana });
  return tools.find((tool) => tool.name === name) as AssistantTool;
}

test.each(CALLS)('an abort of %s rejects with its reason and cancels the request', async (name, args) => {
  const { client, signals } = silentGrafana();
  const controller = new AbortController();
  const reason = new Error('the turn was stopped');
  const { result } = await start(findTool(client, name), args, testContext({ signal: controller.signal }));
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
  expect(signals.length).toBeGreaterThan(0);
  expect(signals.every(({ aborted }) => aborted)).toBe(true);

  const later = silentGrafana();
  const context = testContext({ signal: controller.signal });
  await expect((await start(findTool(later.client, name), args, context)).result).rejects.toBe(reason);
  expect(later.signals).toEqual([]);
});

describe('the deadline', () => {
  beforeEach(() => installClock());
  afterEach(() => restoreClock());

  test.each(CALLS)('ends %s after 60 seconds', async (name, args) => {
    const { client, signals } = silentGrafana();
    const tool = findTool(client, name);
    const { result } = await start(tool, args);
    const outcome = result.then(
      ({ isError, text }) => ({ isError, text }),
      (error: Error) => `rejected: ${error.message}`
    );
    await clock.tickAsync(59_000);
    expect(signals.some(({ aborted }) => aborted)).toBe(false);
    await clock.tickAsync(1000);
    expect(await outcome).toEqual(
      tool.effect === 'write'
        ? expect.stringContaining('rejected: No answer within 60 s')
        : { isError: true, text: expect.stringContaining('No answer within 60 s') }
    );
    expect(signals.every(({ aborted }) => aborted)).toBe(true);
    expect(clock.countTimers()).toBe(0);
  });
});

describe('runQueries', () => {
  const frame = {
    schema: { fields: [{ name: 'a', type: 'number' }] },
    data: { values: [[null, 2]], entities: [{ NaN: [0] }] },
  };

  test('gives frames or an error for each refId', async () => {
    const results = { A: { status: 200, frames: [frame] }, B: { status: 400, error: 'no such metric' } };
    const grafana = fakeGrafana([{ status: 400, answer: { results } }]);
    const answers = await runQueries(grafana, [query('A'), query('B'), query('constructor')], RANGE, signal);
    expect(answers.get('A')).toMatchObject({ ok: true, frames: [{ length: 2, fields: [{ values: [NaN, 2] }] }] });
    expect(answers.get('B')).toMatchObject({ ok: false, message: expect.stringContaining('no such metric') });
    expect(answers.get('constructor')).toMatchObject({ ok: false });
  });

  test('refuses more than 2000 frames in one answer before it reads one', async () => {
    const read = vi.fn();
    const counted = {
      get schema() {
        read();
        return frame.schema;
      },
      data: frame.data,
    };
    const answerOf = (sizes: Record<string, number>) => {
      const results = Object.fromEntries(
        Object.entries(sizes).map(([refId, length]) => [refId, { frames: Array(length).fill(counted) }])
      );
      return runQueries(fakeGrafana([{ status: 200, answer: { results } }]), [query('A'), query('B')], RANGE, signal);
    };
    const tooLarge = {
      ok: false,
      message: expect.stringMatching(/2001 series or tables, and the limit is 2000\. Aggregate/),
      outcomeUnknown: false,
    };
    expect([...(await answerOf({ A: 1001, B: 1000 }))]).toEqual<unknown>([
      ['A', tooLarge],
      ['B', tooLarge],
    ]);
    expect(read).not.toHaveBeenCalled();
    expect((await answerOf({ A: 1000, B: 1000 })).get('A')).toMatchObject({ ok: true });
  });

  test('limits the points unless the query does', async () => {
    const grafana = fakeGrafana([{ status: 200, answer: { results: {} } }]);
    await runQueries(grafana, [query('A'), { ...query('B'), maxDataPoints: 10 }], RANGE, signal);
    expect(grafana.sent[0]).toMatchObject({
      path: '/api/ds/query',
      body: {
        from: '1800000000000',
        to: '1800003600000',
        queries: [{ ...query('A'), intervalMs: 20_000, maxDataPoints: 1000 }, { maxDataPoints: 10 }],
      },
    });
  });

  test('leaves the outcome unknown when Grafana returns HTTP 499', async () => {
    const grafana = fakeGrafana([{ status: 499, answer: {} }]);
    await expect(runQueries(grafana, [query('A')], RANGE, signal)).rejects.toMatchObject({ outcomeUnknown: true });
  });

  test('rejects when there is no answer at all', async () => {
    const grafana = fakeGrafana([{ status: 403, answer: { message: 'Access denied' } }]);
    const failure = await runQueries(grafana, [query('A')], RANGE, signal).catch((error) => error);
    expect(failure).toBeInstanceOf(ToolFailure);
    expect(failure.message).toContain('"Access denied". The user may not have the right');
  });
});
