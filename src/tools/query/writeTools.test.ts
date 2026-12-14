import { describe, expect, test } from 'bun:test';
import { findMismatch } from '../../agent/schema';
import type { AssistantTool, ToolResult, WriteTool } from '../../contracts';
import { createQueryTools, readReadOnlySqlSources } from './index';
import { fakeGrafana, readExchanges, testContext, testMarks, withoutTimes, type FakeGrafana } from './testGrafana';

function setUp(grafana: FakeGrafana = fakeGrafana(), marked: string[] = []) {
  const { tools, runsWithoutApproval } = createQueryTools({ ...testMarks(() => marked), grafana });
  const find = (name: string) => tools.find((tool) => tool.name === name) as WriteTool;
  return { grafana, tools, runsWithoutApproval, runSql: find('run_sql'), runQuery: find('run_datasource_query') };
}

/** One call in one turn, as the loop makes it after the user approved the card. */
async function approveAndRun(tool: WriteTool, args: object, context = testContext()): Promise<ToolResult> {
  await tool.preview(args, context);
  return tool.execute(args, context);
}

const READER = 'lab-postgres-reader';
const WRITER = 'lab-postgres-writer';
const JOIN = [
  'SELECT r.region, r.orders, count(o.id) AS recent',
  'FROM orders_by_region r JOIN orders o USING (region)',
  'WHERE $__timeFilter(o.created_at)',
  'GROUP BY 1, 2 ORDER BY 1 LIMIT 10',
].join('\n');
const INSERT = "INSERT INTO public.settings (key, value) VALUES ('probe', 'reader')";

test('only the two tools for queries of the model are writes', () => {
  const { tools } = setUp();
  const writes = tools.filter(({ effect }) => effect === 'write').map(({ name }) => name);
  expect(writes).toEqual(['run_sql', 'run_datasource_query']);
  expect(tools.filter(({ effect }) => effect === 'read')).toHaveLength(9);
});

describe('the exception to the approval', () => {
  const sql = 'SELECT 1';

  test('holds for the run_sql object on a marked source', () => {
    const { runsWithoutApproval, runSql } = setUp(fakeGrafana(), [READER]);
    expect(runsWithoutApproval(runSql, { datasource: READER, sql })).toBe(true);
    expect(runsWithoutApproval(runSql, { datasource: 'Postgres reader', sql })).toBe(true);
    expect(runsWithoutApproval(runSql, { datasource: WRITER, sql })).toBe(false);
  });

  test('does not hold for another object, whatever its name', () => {
    const { runsWithoutApproval, runSql, tools } = setUp(fakeGrafana(), [READER, 'lab-testdata', 'lab-prometheus']);
    const args = { datasource: READER, sql };
    expect(runsWithoutApproval({ ...runSql }, args)).toBe(false);
    expect(runsWithoutApproval(setUp().runSql, args)).toBe(false);
    for (const tool of tools.filter((candidate: AssistantTool) => candidate !== runSql)) {
      for (const datasource of [READER, 'lab-testdata', 'lab-prometheus']) {
        expect(runsWithoutApproval(tool, { ...args, datasource })).toBe(false);
      }
    }
  });

  test.each([
    {},
    { datasource: 1 },
    { datasource: [READER] },
    { datasource: 'nope' },
    { datasource: 'lab-prometheus' },
  ])('does not hold for the arguments %j', (args) => {
    const { runsWithoutApproval, runSql } = setUp(fakeGrafana(), [READER, 'lab-prometheus', 'nope']);
    expect(runsWithoutApproval(runSql, args)).toBe(false);
  });

  test('a source whose name is the uid of a marked one is not marked', () => {
    const grafana = fakeGrafana();
    const { runsWithoutApproval, runSql } = setUp(grafana, [READER]);
    grafana.sources = grafana.sources.filter(({ uid }) => uid !== READER);
    expect(grafana.sources.some(({ name }) => name === READER)).toBe(true);
    expect(runsWithoutApproval(runSql, { datasource: READER, sql })).toBe(false);
  });

  test('reads the marks for each call, and a failure there asks', () => {
    const marked: string[] = [];
    const { runsWithoutApproval, runSql } = setUp(fakeGrafana(), marked);
    expect(runsWithoutApproval(runSql, { datasource: READER, sql })).toBe(false);
    marked.push(READER);
    expect(runsWithoutApproval(runSql, { datasource: READER, sql })).toBe(true);
    const broken = createQueryTools({
      ...testMarks(),
      readOnlySqlSources: () => {
        throw new Error('no settings');
      },
      grafana: fakeGrafana(),
    });
    const tool = broken.tools.find(({ name }) => name === 'run_sql') as AssistantTool;
    expect(broken.runsWithoutApproval(tool, { datasource: READER, sql })).toBe(false);
  });
});

describe('run_sql', () => {
  test('accepts a title without changing the statement or creating a live panel', async () => {
    const { grafana, runSql } = setUp(fakeGrafana(readExchanges('postgres-sql')));
    const args = { datasource: READER, sql: JOIN, title: 'Recent orders' };
    expect(findMismatch(args, runSql.parameters)).toBeUndefined();
    expect(findMismatch({ ...args, title: 1 }, runSql.parameters)).toContain('arguments.title');
    const result = await approveAndRun(runSql, args);
    expect(result.isError).toBe(false);
    expect(result.display).toBeUndefined();
    expect(grafana.sent).toHaveLength(1);
    expect(grafana.sent[0].body?.queries[0].rawSql).toBe(JOIN);
    expect(grafana.sent[0].body?.queries[0]).not.toHaveProperty('title');
  });

  test('shows the whole query and the source, without a request', async () => {
    const { grafana, runSql } = setUp();
    const preview = await runSql.preview({ datasource: 'Postgres reader', sql: JOIN }, testContext());
    expect(preview.target).toBe(
      'data source "Postgres reader" (type "grafana-postgresql-datasource", uid "lab-postgres-reader")'
    );
    expect(preview.changes).toEqual([
      { setting: 'query', before: null, after: JOIN },
      {
        setting: 'time range',
        before: null,
        after: expect.stringContaining('"now-1h" to "now", counted when it runs'),
      },
      { setting: 'macros', before: null, after: expect.stringContaining('$__') },
    ]);
    expect(grafana.sent).toEqual([]);
  });

  test('shows an absolute range as it runs', async () => {
    const { runSql } = setUp();
    const args = { datasource: READER, sql: 'SELECT 1', from: '2026-01-31T08:00:00Z', to: '1769850000000' };
    const { changes } = await runSql.preview(args, testContext());
    expect(changes[1].after).toBe('2026-01-31T08:00:00Z to 2026-01-31T09:00:00Z');
  });

  test.each([
    ['postgres-sql', JOIN],
    ['postgres-sql', '\n  SELECT 1;\t-- a comment\n\n'],
  ])('%s: sends the approved text unchanged and gives no panel', async (name, sql) => {
    const exchanges = readExchanges(name);
    const { grafana, runSql } = setUp(fakeGrafana(exchanges));
    const result = await approveAndRun(runSql, { datasource: READER, sql });
    expect(result).toEqual(
      expect.objectContaining({ isError: false, text: expect.stringContaining('["region","orders","recent"]') })
    );
    expect(result.display).toBeUndefined();
    expect(grafana.sent).toHaveLength(1);
    expect(grafana.sent[0].body?.queries[0].rawSql).toBe(sql);
    if (sql === JOIN) {
      expect(withoutTimes(grafana.sent[0].body)).toEqual(withoutTimes(exchanges[0].body));
      expect(result.text).toContain('After macros: "SELECT r.region, r.orders, count(o.id) AS recent\\nFROM');
    }
  });

  test.each([
    ['a filter macro', JOIN],
    ['only a grouping macro', "SELECT $__timeGroup(created_at, '1h'), count(*) FROM orders GROUP BY 1 LIMIT 10"],
    ['a literal time condition', "SELECT id FROM orders WHERE created_at > '2026-01-31T08:00:00Z' LIMIT 10"],
  ])('tells the range that was sent and claims nothing about the rows, with %s', async (_, sql) => {
    const { runSql } = setUp(fakeGrafana(readExchanges('postgres-sql')));
    const range = { from: '2026-01-31T08:00:00Z', to: '2026-01-31T09:00:00Z' };
    const { text } = await approveAndRun(runSql, { datasource: READER, sql, ...range });
    expect(text.split('\n')[0]).toBe(
      'The query ran on data source "Postgres reader" (type "grafana-postgresql-datasource", uid "lab-postgres-reader"), ' +
        'time range 2026-01-31T08:00:00Z to 2026-01-31T09:00:00Z. Only $__timeFilter(column) and similar filter macros ' +
        'use the time range. The statement itself decides which rows it covers.'
    );
    expect(JSON.stringify(runSql.parameters)).not.toMatch(/all times|limited/);
  });

  test('says that the text after the macros is shortened', async () => {
    const [exchange] = readExchanges('postgres-sql');
    const long = `${'x'.repeat(490)}${JOIN}`;
    const answer = JSON.parse(
      JSON.stringify(exchange.answer).replace(
        /"executedQueryString":"[^"]*"/,
        () => `"executedQueryString":${JSON.stringify(long)}`
      )
    );
    const { runSql } = setUp(fakeGrafana([{ status: 200, answer }]));
    const result = await approveAndRun(runSql, { datasource: READER, sql: JOIN });
    expect(result).toMatchObject({ isError: false, truncated: true });
    expect(result.text).toContain(`... (+${long.length - 500} characters)"`);
  });

  test('reports what a read-only account refuses', async () => {
    const { runSql } = setUp(fakeGrafana(readExchanges('postgres-insert-reader')));
    const result = await approveAndRun(runSql, { datasource: READER, sql: INSERT });
    expect(result).toEqual(
      expect.objectContaining({ isError: true, text: expect.stringContaining('read-only transaction') })
    );
  });

  test('a statement without rows is not an error', async () => {
    const { runSql } = setUp(fakeGrafana(readExchanges('postgres-insert-writer')));
    const result = await approveAndRun(runSql, { datasource: WRITER, sql: INSERT });
    expect(result).toEqual(
      expect.objectContaining({ isError: false, text: expect.stringContaining('It returned no rows.') })
    );
  });

  test.each([
    ['', 'empty'],
    [' \n', 'empty'],
    ['SELECT 1\u0000', '\\u0000'],
    ['SELECT 1\r\n', '\\u000d'],
    ['SELECT 1 \u001b[8m', '\\u001b'],
    ["SELECT '\u202e'", '\\u202e'],
    ["SELECT '\u2066'", '\\u2066'],
    ['SELECT\u200b 1', '\\u200b'],
    ['SELECT 1\ufeff', '\\ufeff'],
    ['SELECT 1 \u2028DELETE', '\\u2028'],
    ['SELECT \u3164', '\\u3164'],
    ['SELECT \u{e0041}', '\\udb40\\udc41'],
    ['SELECT \ud800', '\\ud800'],
    [`SELECT 1;${' '.repeat(61)}DELETE FROM a`, 'blanks in a row'],
    [`SELECT 1;${'\t'.repeat(8)}DELETE FROM a`, 'blanks in a row'],
    [`SELECT 1;${'\u2800'.repeat(61)}DELETE FROM a`, 'blanks in a row'],
    [`SELECT 1;${'\u00a0 '.repeat(31)}DELETE FROM a`, 'blanks in a row'],
    [`SELECT 1;${'\n'.repeat(5)}DELETE FROM a`, 'empty lines'],
    [`SELECT 1;${'\n  \t'.repeat(5)}DELETE FROM a`, 'empty lines'],
    [`SELECT '${'x'.repeat(20_000)}'`, '20000'],
  ])('refuses %j in the card and in the execution, also on a marked source', async (sql, text) => {
    const { grafana, runSql } = setUp(fakeGrafana(), [READER]);
    const args = { datasource: READER, sql };
    await expect(runSql.preview(args, testContext())).rejects.toThrow(text);
    const result = await runSql.execute(args, testContext());
    expect(result).toEqual(expect.objectContaining({ isError: true, text: expect.stringContaining(text) }));
    expect(grafana.sent).toEqual([]);
  });

  test('accepts ordinary formatting and other alphabets', async () => {
    const { runSql } = setUp();
    const sql = "SELECT 'Grüße', '注文', 'заказ', '🙂'\n\n\n\tFROM a\n" + ' '.repeat(60) + 'WHERE b = 1';
    const { changes } = await runSql.preview({ datasource: READER, sql }, testContext());
    expect(changes[0].after).toBe(sql);
  });

  test.each<[string, (grafana: FakeGrafana) => void]>([
    [
      'the name belongs to another source',
      ({ sources }) => sources.forEach((source) => source.uid === READER && (source.uid = 'new')),
    ],
    [
      'the type is another one',
      ({ sources }) => sources.forEach((source) => source.uid === READER && (source.type = 'mysql')),
    ],
  ])('does not run when %s than in the card', async (_, change) => {
    const grafana = fakeGrafana(readExchanges('postgres-sql'));
    grafana.sources = grafana.sources.map((source) => ({ ...source }));
    const { runSql } = setUp(grafana);
    const args = { datasource: 'Postgres reader', sql: JOIN };
    const context = testContext();
    await runSql.preview(args, context);
    change(grafana);
    const result = await runSql.execute(args, context);
    expect(result).toEqual(expect.objectContaining({ isError: true, text: expect.stringContaining('Nothing ran') }));
    expect(grafana.sent).toEqual([]);
  });
});

describe('a call that the user did not see', () => {
  const args = { datasource: READER, sql: JOIN };
  const NOT_SEEN = { isError: true, text: expect.stringContaining('Make the call again') };
  const toAnotherSource = (grafana: FakeGrafana) => {
    grafana.sources = grafana.sources.map((source) =>
      source.name === 'Postgres reader' ? { ...source, uid: 'moved' } : source
    );
  };

  test('two sessions with one tool and the same call compare with their own card', async () => {
    const grafana = fakeGrafana(readExchanges('postgres-sql'));
    const { runSql } = setUp(grafana);
    const call = { datasource: 'Postgres reader', sql: JOIN };
    const [first, second] = [testContext(), testContext()];
    await runSql.preview(call, first);
    toAnotherSource(grafana);
    await runSql.preview(call, second);
    expect(await runSql.execute(call, first)).toEqual(
      expect.objectContaining({ isError: true, text: expect.stringContaining('changed after the approval') })
    );
    expect(grafana.sent).toEqual([]);
    expect(await runSql.execute(call, second)).toMatchObject({ isError: false });
    expect(grafana.sent[0].body?.queries[0].datasource).toMatchObject({ uid: 'moved' });
  });

  test('a declined card is of no use in the next turn', async () => {
    const { grafana, runSql } = setUp(fakeGrafana(readExchanges('postgres-sql')));
    await runSql.preview(args, testContext());
    const next = testContext();
    expect(await runSql.execute(args, next)).toMatchObject(NOT_SEEN);
    expect(grafana.sent).toEqual([]);
    expect(await approveAndRun(runSql, args, next)).toMatchObject({ isError: false });
  });

  test('a card counts for one execution, for its own call, and only until the next card', async () => {
    const { grafana, runSql } = setUp(fakeGrafana(readExchanges('postgres-sql')));
    const context = testContext();
    await approveAndRun(runSql, args, context);
    expect(await runSql.execute(args, context)).toMatchObject(NOT_SEEN);
    await runSql.preview(args, context);
    expect(await runSql.execute({ ...args, sql: 'SELECT 1' }, context)).toMatchObject(NOT_SEEN);
    await runSql.preview(args, context);
    await expect(runSql.preview({ ...args, sql: '' }, context)).rejects.toThrow('empty');
    expect(await runSql.execute(args, context)).toMatchObject(NOT_SEEN);
    expect(grafana.sent).toHaveLength(1);
  });

  test('runs on a source that is marked at that moment, also after another card was declined', async () => {
    const marked = [READER];
    const exchanges = readExchanges('postgres-sql');
    const { grafana, runSql } = setUp(fakeGrafana([...exchanges, ...exchanges]), marked);
    const context = testContext();
    expect(await runSql.execute(args, context)).toMatchObject({ isError: false });
    await runSql.preview({ datasource: WRITER, sql: INSERT }, context);
    expect(await runSql.execute(args, context)).toMatchObject({ isError: false });
    marked.pop();
    expect(await runSql.execute(args, context)).toMatchObject(NOT_SEEN);
    expect(grafana.sent).toHaveLength(2);
  });

  test('never runs on a type without a tool of its own', async () => {
    const { grafana, runQuery } = setUp(fakeGrafana(), ['lab-testdata']);
    const call = { datasource: 'lab-testdata', query: { scenarioId: 'random_walk' } };
    expect(await runQuery.execute(call, testContext())).toMatchObject(NOT_SEEN);
    expect(grafana.sent).toEqual([]);
  });
});

describe('run_datasource_query', () => {
  const datasource = 'lab-testdata';

  test.each([
    ['testdata-query', { scenarioId: 'random_walk', seriesCount: 2 }, '2 series.'],
    ['testdata-csv', { scenarioId: 'csv_content', csvContent: 'name,value\na,1\n"b ""q""",2' }, '["b \\"q\\"",2]'],
  ])('%s: sends what the card shows and gives no panel', async (name, query, text) => {
    const exchanges = readExchanges(name);
    const { grafana, runQuery } = setUp(fakeGrafana(exchanges));
    const context = testContext();
    const { changes } = await runQuery.preview({ datasource, query }, context);
    const result = await runQuery.execute({ datasource, query }, context);
    expect(grafana.sent[0].body?.queries).toEqual([JSON.parse(String(changes[0].after))]);
    expect(withoutTimes(grafana.sent[0].body)).toEqual(withoutTimes(exchanges[0].body));
    expect(result).toEqual(expect.objectContaining({ isError: false, text: expect.stringContaining(text) }));
    expect(result.display).toBeUndefined();
  });

  test('the model cannot choose the source, the id, the time or the limits inside the query', async () => {
    const { grafana, runQuery } = setUp(fakeGrafana(readExchanges('testdata-query')));
    const query = {
      scenarioId: 'random_walk',
      refId: 'Z',
      RefID: 'Z',
      datasource: { uid: WRITER, type: 'grafana-postgresql-datasource' },
      datasourceId: 6,
      timeRange: { from: 'now-30d', to: 'now' },
      intervalMs: 1,
      maxDataPoints: 1e9,
      hide: true,
    };
    const context = testContext();
    const { changes } = await runQuery.preview({ datasource, query }, context);
    await runQuery.execute({ datasource, query }, context);
    const expected = {
      scenarioId: 'random_walk',
      refId: 'A',
      datasource: { uid: datasource, type: 'grafana-testdata-datasource' },
      intervalMs: 20_000,
      maxDataPoints: 1000,
    };
    expect(grafana.sent[0].body?.queries).toEqual([expected]);
    expect(JSON.parse(String(changes[0].after))).toEqual(expected);
  });

  test.each(['lab-prometheus', 'lab-loki', 'lab-tempo', READER, 'other-decoy'])(
    'refuses %s, which has a tool of its own',
    async (uid) => {
      const { grafana, runQuery } = setUp(fakeGrafana(), [READER]);
      const args = { datasource: uid, query: { rawSql: 'DELETE FROM a' } };
      await expect(runQuery.preview(args, testContext())).rejects.toThrow('does not work on');
      expect(await runQuery.execute(args, testContext())).toMatchObject({ isError: true });
      expect(grafana.sent).toEqual([]);
    }
  );

  const deep = JSON.parse('{"a":'.repeat(40) + '1' + '}'.repeat(40));
  test.each([
    [{}, 'empty'],
    [{ refId: 'A' }, 'empty'],
    [{ text: 'a\u202eb' }, '\\u202e'],
    [{ text: 'a\u0007b' }, '\\u0007'],
    [{ list: [{ ['a\u200b']: 1 }] }, '\\u200b'],
    [{ text: ' '.repeat(100) }, 'blanks'],
    [{ text: `a${'\n'.repeat(9)}b` }, 'empty lines'],
    [{ text: 'x'.repeat(20_000) }, '20000'],
    [deep, 'blanks'],
  ])('refuses %j', async (query, text) => {
    const { grafana, runQuery } = setUp();
    await expect(runQuery.preview({ datasource, query }, testContext())).rejects.toThrow(text);
    expect(await runQuery.execute({ datasource, query }, testContext())).toMatchObject({ isError: true });
    expect(grafana.sent).toEqual([]);
  });
});

describe('an answer that did not arrive', () => {
  const args = { datasource: WRITER, sql: INSERT };
  const page = '<html><body>502 Bad Gateway</body></html>';

  test.each([
    ['a lost connection', new TypeError('Failed to fetch')],
    ['a gateway page', { status: 502, answer: page }],
    ['a gateway timeout', { status: 504, answer: { message: 'timeout' } }],
    ['a fault of Grafana without a query result', { status: 500, answer: { message: 'Internal Server Error' } }],
    ['a sign-in page', { status: 200, answer: page }],
    ['an answer without the query', { status: 200, answer: { results: {} } }],
    ['a source that ran out of time', { status: 400, answer: { results: { A: { error: 'timeout', status: 504 } } } }],
  ])('%s rejects, because the write can have run', async (_, outcome) => {
    const { grafana, runSql } = setUp(fakeGrafana(outcome instanceof Error ? [] : [outcome]));
    await expect(approveAndRun(runSql, args)).rejects.toThrow();
    expect(grafana.sent).toHaveLength(1);
  });

  test.each([
    ['a refusal of Grafana', { status: 403, answer: { message: 'Access denied' } }, 'Access denied'],
    ['a request that is not valid', { status: 400, answer: { message: 'No queries found' } }, 'No queries found'],
    ['an error of the database', { status: 500, answer: { results: { A: { error: 'db', status: 500 } } } }, '"db"'],
  ])('%s is an error result', async (_, outcome, text) => {
    const { runSql } = setUp(fakeGrafana([outcome]));
    const result = await approveAndRun(runSql, args);
    expect(result).toEqual(expect.objectContaining({ isError: true, text: expect.stringContaining(text) }));
  });

  test('a result that is too large to read says that the write ran', async () => {
    const frames = Array.from({ length: 2001 }, () => ({ schema: { fields: [] }, data: { values: [] } }));
    const { runQuery } = setUp(fakeGrafana([{ status: 200, answer: { results: { A: { frames } } } }]));
    const result = await approveAndRun(runQuery, { datasource: 'lab-testdata', query: { a: 1 } });
    expect(result).toEqual(
      expect.objectContaining({ isError: true, text: expect.stringContaining('The query ran, but') })
    );
  });

  test('a read reports the same as an error result', async () => {
    const { tools } = setUp(fakeGrafana([{ status: 502, answer: page }]));
    const query = tools.find(({ name }) => name === 'query_prometheus') as AssistantTool;
    const result = await query.execute({ datasource: 'lab-prometheus', query: 'up' }, testContext());
    expect(result).toEqual(expect.objectContaining({ isError: true, text: expect.stringContaining('status 502') }));
    expect(result.text).not.toContain('html');
  });
});

describe('readReadOnlySqlSources', () => {
  const { signal } = new AbortController();

  test('reads the settings of this plugin', async () => {
    const answer = { jsonData: { readOnlySqlSources: [READER], other: 1 } };
    const grafana = fakeGrafana([{ status: 200, answer }]);
    expect(await readReadOnlySqlSources(grafana, signal)).toEqual([READER]);
    expect(grafana.sent).toEqual([{ method: 'GET', path: '/api/plugins/vshuraeff-kialisto-app/settings' }]);
  });

  test.each([{ jsonData: null }, { jsonData: { readOnlySqlSources: 'all' } }])(
    'gives nothing for %j',
    async (answer) => {
      expect(await readReadOnlySqlSources(fakeGrafana([{ status: 200, answer }]), signal)).toEqual([]);
    }
  );

  test.each([
    { status: 403, answer: {} },
    { status: 200, answer: '<html>' },
  ])('rejects for %j, so that the caller can say it', async (outcome) => {
    await expect(readReadOnlySqlSources(fakeGrafana([outcome]), signal)).rejects.toThrow();
  });
});
