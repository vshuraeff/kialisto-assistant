import { describe, expect, test, vi } from 'bun:test';
import { installClock, clock, restoreClock } from '../../testClock';
import { LoadingState, type DataFrame } from '@grafana/data';

import type { PanelQuery } from '../../contracts';
import { runPanelQueries, type RunRequest, type SqlMarks } from './runQueries';
import { fakeRuntime, PAGE_RANGE, RESULT, SHOWN } from './testPage';

// the last check before a request leaves the browser, also for queries that another check has let through

const PROM = { type: 'prometheus', uid: 'lab-prometheus' };
const READER = { type: 'grafana-postgresql-datasource', uid: 'lab-postgres-reader' };

const run = (
  queries: PanelQuery[],
  request: Partial<RunRequest> = {},
  marked: string[] = [],
  runtime = fakeRuntime(),
  confirmUnseen: SqlMarks['confirmUnseen'] = async () => {},
  { signal } = new AbortController()
) =>
  runPanelQueries(
    runtime,
    { readOnlySqlSources: () => marked, confirmUnseen },
    { queries, range: PAGE_RANGE, timeZone: 'utc', scopedVars: {}, ...request },
    signal
  ).then(
    () => runtime.sent,
    (error: Error) => {
      expect(runtime.sent).toEqual([]);
      return error.message;
    }
  );

test.each<[string, PanelQuery['datasource'], RegExp]>([
  ['a database', READER, /needs the approval of the user/],
  ['a database under the type of another source', { ...READER, type: 'prometheus' }, /is not known/],
  ['a variable', { ...PROM, uid: '${ds}' }, /is not known/],
  ['a name in place of the uid', { ...PROM, uid: 'Prometheus' }, /is not known/],
  ['a source that does not exist', { ...PROM, uid: 'gone' }, /is not known/],
])('nothing runs when one query names %s', async (_, datasource, reason) => {
  const queries = [
    { refId: 'A', expr: 'up', datasource: PROM },
    { refId: 'B', expr: 'up', datasource },
  ];
  expect(await run(queries)).toMatch(reason);
});

test('a variable is refused also when Grafana can tell its present value', async () => {
  const runtime = fakeRuntime();
  runtime.sources.push({ uid: '${ds}', name: 'x', type: 'prometheus' });
  expect(await run([{ refId: 'A', datasource: { ...PROM, uid: '${ds}' } }], {}, [], runtime)).toMatch(/is not known/);
});

test('a Grafana expression cannot be replayed as an approved query type', async () => {
  expect(await run([{ refId: 'A', datasource: { type: '__expr__', uid: '__expr__' } }])).toMatch(
    /Grafana expression that needs approval/
  );
});

test('SQL requires a confirmed read-only mark', async () => {
  const queries = [{ refId: 'A', rawSql: 'SELECT 1', datasource: READER }];
  expect(await run(queries, {}, [READER.uid])).toHaveLength(1);
  expect(await run(queries)).toMatch(/approval.*run_sql/);
});

test.each<[string, PanelQuery['datasource'] | undefined]>([
  ['a different UID', { ...PROM, uid: 'other' }],
  ['a changed source type', { ...PROM, type: READER.type }],
  ['a missing source', undefined],
])('refuses a previously known query when Grafana replies with %s', async (_, source) => {
  const runtime = fakeRuntime();
  runtime.refreshSource = async () => source && { ...source, name: 'Metrics' };
  expect(await run([{ refId: 'A', datasource: PROM, expr: 'up' }], {}, [], runtime)).toMatch(/is not known/);
});

test('refuses when the plugin instance differs from the current UID and type', async () => {
  const runtime = fakeRuntime();
  runtime.sources.push({ ...READER, uid: 'another', name: PROM.uid });
  expect(await run([{ refId: 'A', datasource: PROM, expr: 'up' }], {}, [], runtime)).toMatch(
    /name of another data source/
  );
});

test('refuses non-SQL types with no read-only policy', async () => {
  const datasource = { uid: 'custom', type: 'grafana-testdata-datasource', name: 'Test Data' };
  const runtime = fakeRuntime();
  runtime.sources.push(datasource);
  expect(await run([{ refId: 'A', datasource }], {}, [], runtime)).toMatch(/approval.*run_datasource_query/);
});

describe('the mark of a database is confirmed right before the queries go out', () => {
  const sql = (refId: string) => ({ refId, rawSql: 'SELECT 1', datasource: READER });
  const prom = { refId: 'P', expr: 'up', datasource: PROM };

  test('once for each database, after everything else', async () => {
    const runtime = fakeRuntime();
    const confirm = vi.fn(async () => {
      expect(runtime.sent).toEqual([]);
    });
    const sent = await run([sql('A'), sql('B'), prom], {}, [READER.uid], runtime, confirm);
    expect(sent).toMatchObject([{ targets: [sql('A'), sql('B')] }, { targets: [prom] }]);
    expect(confirm.mock.calls).toEqual<unknown>([[expect.objectContaining(READER), expect.any(AbortSignal)]]);
  });

  test('a changed destination refuses the whole panel before any mark is confirmed', async () => {
    const runtime = fakeRuntime();
    const lookup = runtime.refreshSource;
    runtime.refreshSource = async (uid, signal) => {
      const found = await lookup(uid, signal);
      return found && uid === PROM.uid ? { ...found, type: READER.type } : found;
    };
    const confirm = vi.fn(async () => {});
    expect(await run([sql('A'), prom], {}, [READER.uid], runtime, confirm)).toMatch(/is not known/);
    expect(confirm).not.toHaveBeenCalled();
  });

  test('a mark that Grafana withdraws during the final destination lookup sends nothing', async () => {
    const runtime = fakeRuntime();
    const granted = new Set([READER.uid]);
    const lookup = runtime.refreshSource;
    runtime.refreshSource = (uid, signal) => {
      granted.clear();
      return lookup(uid, signal);
    };
    const confirm = async ({ uid }: { uid: string }) => {
      if (!granted.has(uid)) {
        throw new Error('gone');
      }
    };
    expect(await run([sql('A'), prom], {}, [READER.uid], runtime, confirm)).toMatch(
      /^Nothing ran: the read-only mark of .* could not be confirmed/
    );
    expect(runtime.sent).toEqual([]);
  });

  test('refuses a withdrawn turn mark while the final destination lookup is in progress', async () => {
    const runtime = fakeRuntime();
    const marked = [READER.uid];
    const lookup = runtime.refreshSource;
    runtime.refreshSource = (uid, signal) => {
      marked.length = 0;
      return lookup(uid, signal);
    };
    expect(await run([sql('A'), prom], {}, marked, runtime)).toMatch(/approval.*run_sql/);
  });

  test('no mark is needed for PromQL', async () => {
    const confirm = vi.fn(() => Promise.reject(new Error('gone')));
    expect(await run([prom], {}, [], fakeRuntime(), confirm)).toHaveLength(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  test('nothing runs when the mark is gone', async () => {
    const confirm = () => Promise.reject(new Error('gone'));
    expect(await run([sql('A'), prom], {}, [READER.uid], fakeRuntime(), confirm)).toMatch(
      /^Nothing ran: the read-only mark of .* could not be confirmed/
    );
  });

  test.each(['resolves', 'rejects'])('nothing runs after an abort, also when the proof %s', async (end) => {
    const controller = new AbortController();
    const confirm = async () => {
      controller.abort(new Error('stopped'));
      if (end === 'rejects') {
        throw new Error('cancelled');
      }
    };
    expect(await run([sql('A')], {}, [READER.uid], fakeRuntime(), confirm, controller)).toBe('stopped');
  });
});

test('a run that ends without an answer is a failure', async () => {
  const runtime = fakeRuntime([{ state: LoadingState.Loading }]);
  const query = { refId: 'A', datasource: PROM };
  runtime.run = () => ({
    subscribe: (observer) => {
      observer.complete();
      return { unsubscribe: () => {} };
    },
  });
  expect(await run([query], {}, [], runtime)).toMatch(/ended without an answer/);
  runtime.run = () => ({
    subscribe: (observer) => {
      observer.error(new Error('x'));
      return { unsubscribe: () => {} };
    },
  });
  expect(await run([query], {}, [], runtime)).toMatch(/did not say why/);
});

describe('what a panel with several data sources gives', () => {
  const { Done, Error: Failed, Loading, Streaming } = LoadingState;
  const LOKI = { type: 'loki', uid: 'lab-loki' };
  const queries = [
    { refId: 'A', expr: 'up', datasource: PROM },
    { refId: 'B', expr: '{}', datasource: LOKI },
  ];
  const failed = (refId: string, message = `${refId} is wrong`) => ({ refId, message });
  const read = (packets: NonNullable<ReturnType<typeof fakeRuntime>['packets']>, targets = [queries[0]]) =>
    runPanelQueries(
      fakeRuntime(packets),
      { readOnlySqlSources: () => [], confirmUnseen: async () => {} },
      { queries: targets, range: PAGE_RANGE, timeZone: 'utc', scopedVars: {} },
      new AbortController().signal
    );

  test('the data that comes after the error of another source', async () => {
    const errors = [failed('B')];
    const runtime = fakeRuntime();
    runtime.run = (instance, request) => ({
      subscribe: (observer) => {
        const send = (series: DataFrame[]) => observer.next({ state: Done, series, timeRange: request.range });
        if (instance.uid === LOKI.uid) {
          observer.next({ state: Failed, errors, series: [], timeRange: request.range });
          observer.complete();
        } else {
          setTimeout(() => {
            send([RESULT]);
            observer.complete();
          });
        }
        return { unsubscribe: () => {} };
      },
    });
    const marks = { readOnlySqlSources: () => [], confirmUnseen: async () => {} };
    const request = { queries, range: PAGE_RANGE, timeZone: 'utc', scopedVars: {} };
    expect(await runPanelQueries(runtime, marks, request, new AbortController().signal)).toEqual({
      frames: [RESULT],
      errors: [failed('B')],
      isPartial: false,
    });
  });

  test('every error once, also one that a later packet does not repeat', async () => {
    const result = await read([
      { state: Failed, errors: [failed('A')] },
      // grafana names only the errors of the last source that failed, and a source that throws has only this one
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- grafana still sends it
      { state: Failed, errors: [failed('B')], error: { message: 'Loki: gone' } },
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- grafana still sends it
      { state: Failed, errors: [failed('B')], error: { message: 'B is wrong' } },
      { state: Done, series: [RESULT] },
    ]);
    expect(result).toEqual({
      frames: [RESULT],
      errors: [failed('A'), failed('B'), { message: 'Loki: gone' }],
      isPartial: false,
    });
  });

  test('a thrown error in one source keeps the answer from the other one', async () => {
    const runtime = fakeRuntime();
    const send = runtime.run;
    runtime.run = (instance, request) => {
      if (instance.uid === LOKI.uid) {
        throw new Error('Loki unavailable');
      }
      return send(instance, request);
    };
    const request = { queries, range: PAGE_RANGE, timeZone: 'utc', scopedVars: {} };
    const marks = { readOnlySqlSources: () => [], confirmUnseen: async () => {} };
    const result = await runPanelQueries(runtime, marks, request, new AbortController().signal);
    expect(result).toMatchObject({ frames: [RESULT], errors: [failed('B', 'Loki unavailable')], isPartial: false });
  });

  test.each<[string, Parameters<typeof read>[0], object]>([
    [
      'the data with the errors',
      [
        { state: Failed, errors: [failed('B')], series: [SHOWN] },
        { state: Loading, series: [SHOWN] },
      ],
      { frames: [SHOWN], errors: [failed('B')], isPartial: true },
    ],
    [
      'the error alone',
      [{ state: Failed, errors: [failed('B')] }, { state: Loading }],
      { frames: [], errors: [failed('B')], isPartial: true },
    ],
    ['the data alone', [{ state: Streaming, series: [SHOWN] }], { frames: [SHOWN], errors: [], isPartial: true }],
  ])('at the deadline: %s', async (_, packets, expected) => {
    installClock();
    const result = read(packets);
    await clock.tickAsync(60_000);
    expect(await result).toEqual<typeof expected>(expected);
    restoreClock();
  });

  test('a stream that ends has sent everything, and one without an answer is a failure', async () => {
    const end = async (packet: object) => {
      const runtime = fakeRuntime();
      runtime.run = (_, request) => ({
        subscribe: (observer) => {
          observer.next({ state: Loading, series: [], timeRange: request.range, ...packet });
          observer.complete();
          return { unsubscribe: () => {} };
        },
      });
      const signal = new AbortController().signal;
      const marks = { readOnlySqlSources: () => [], confirmUnseen: async () => {} };
      return runPanelQueries(
        runtime,
        marks,
        { queries: [queries[0]], range: PAGE_RANGE, timeZone: 'utc', scopedVars: {} },
        signal
      );
    };
    expect(await end({ state: Streaming, series: [RESULT] })).toMatchObject({ frames: [RESULT], isPartial: false });
    await expect(end({})).rejects.toThrow('ended without an answer');
  });

  test('one source that sends more after an error is read to the end of its stream', async () => {
    const runtime = fakeRuntime();
    runtime.run = (_, request) => ({
      subscribe: (observer) => {
        // grafana keeps the state Error for each packet after the first one that failed
        const send = (series: DataFrame[]) =>
          observer.next({ state: Failed, series, timeRange: request.range, errors: [failed('A')] });
        send([]);
        setTimeout(() => {
          send([RESULT]);
          observer.complete();
        });
        return { unsubscribe: () => {} };
      },
    });
    const marks = { readOnlySqlSources: () => [], confirmUnseen: async () => {} };
    const both = [queries[0], { ...queries[0], refId: 'C' }];
    const request = { queries: both, range: PAGE_RANGE, timeZone: 'utc', scopedVars: {} };
    expect(await runPanelQueries(runtime, marks, request, new AbortController().signal)).toEqual({
      frames: [RESULT],
      errors: [failed('A')],
      isPartial: false,
    });
  });
});
