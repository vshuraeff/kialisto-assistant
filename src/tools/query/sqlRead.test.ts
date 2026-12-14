import { describe, expect, test } from 'bun:test';
import { listColumnsSql, listTablesSql } from './sqlCatalog';
import { compileSqlRead, SQL_READ_PARAMETERS, type DiscoveredTable, type SqlReadRequest } from './sqlRead';

const RANGE = { fromMs: Date.UTC(2026, 0, 2, 3, 4, 5, 678), toMs: Date.UTC(2026, 0, 2, 9) };
const FROM = '2026-01-02T03:04:05.678Z';
const TO = '2026-01-02T09:00:00.000Z';
const BOUNDS = `t."created_at" >= E'${FROM}'::timestamptz AND t."created_at" <= E'${TO}'::timestamptz`;

function tableOf(columns: Record<string, string>): DiscoveredTable {
  return {
    schema: 'public',
    name: 'requests',
    kind: 'table',
    columns: Object.entries(columns).map(([name, dataType]) => ({ name, dataType, isBuiltIn: true })),
  };
}

const REQUESTS = tableOf({
  id: 'bigint',
  created_at: 'timestamp with time zone',
  path: 'text',
  status: 'integer',
  duration: 'double precision',
  ratio: 'real',
  price: 'numeric',
  ok: 'boolean',
  trace: 'uuid',
  state: 'mood',
  code: 'character',
  payload: 'jsonb',
});
/** Without a time column, so that a test shows only its own conditions. */
const PLAIN = { ...REQUESTS, columns: REQUESTS.columns.filter(({ name }) => name !== 'created_at') };

/** The SQL without the schema of its operators, functions and types, after a check that each of them has it. */
function short(sql: string): string {
  expect(unqualified(lex(sql))).toEqual([]);
  return sql.replace(/OPERATOR\(pg_catalog\.([^)]+)\)/g, '$1').replaceAll('pg_catalog.', '');
}

/** The same for a statement with macros of Grafana, which the check reads as texts. */
function shortWithMacros(sql: string): string {
  short(sql.replace(/\$__\w+\(\)/g, "E''"));
  return sql.replace(/OPERATOR\(pg_catalog\.([^)]+)\)/g, '$1').replaceAll('pg_catalog.', '');
}

function read(table: DiscoveredTable, request: SqlReadRequest) {
  const result = compileSqlRead(table, request, RANGE);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return { ...result, sql: short(result.sql), dashboardSql: shortWithMacros(result.dashboardSql) };
}

/** The message for the model. SQL in its place fails the test that expects a refusal. */
function refusal(table: DiscoveredTable, request: unknown, range = RANGE) {
  const result = compileSqlRead(table, request, range);
  return result.ok ? short(result.sql) : result.message;
}

function condition(filter: unknown, table = PLAIN) {
  const result = compileSqlRead(table, { columns: ['id'], filters: [filter] }, RANGE);
  return result.ok ? /^WHERE (.*)$/m.exec(short(result.sql))?.[1] : result.message;
}

describe('rows', () => {
  test('a monetary word does not make a ratio or quantity a currency field', () => {
    const columns = [
      'profit_margin_percent',
      'sales_quantity',
      'amount',
      'profit_margin',
      'revenue_pct',
      'cost_ratio',
      'fee_rate',
      'sales_qty',
      'sales_units',
      'fee_count',
      'profit_margin_amount',
      'unit_price',
      'salesQuantity',
      'FEE-RATE',
      'counterfeit',
    ];
    const table = tableOf(Object.fromEntries(columns.map((name) => [name, 'numeric'])));
    expect(read(table, { columns }).currencyFields).toEqual(['amount', 'profit_margin_amount', 'unit_price']);
  });

  test('only monetary values carry currency, even when aggregate names repeat', () => {
    const result = read(REQUESTS, {
      aggregates: [
        { function: 'count' },
        { function: 'count_distinct', column: 'price' },
        { function: 'sum', column: 'duration' },
        { function: 'sum', column: 'price' },
      ],
    });
    expect(result.currencyFields).toEqual(['sum_2']);
    expect(read(REQUESTS, { columns: ['price', 'id'] }).currencyFields).toEqual(['price']);
  });

  test('columns are read newest first, within the time range and the default limit', () => {
    expect(read(REQUESTS, { columns: ['created_at', 'path', 'state', 'path'] })).toEqual({
      ok: true,
      readColumns: REQUESTS.columns.filter(({ name }) => ['created_at', 'path', 'state'].includes(name)),
      customColumns: [],
      currencyFields: [],
      sql: [
        'SELECT t."created_at", t."path", t."state"::text',
        'FROM "public"."requests" AS t',
        'WHERE ' + BOUNDS,
        'ORDER BY t."created_at" DESC',
        'LIMIT 100',
      ].join('\n'),
      dashboardSql: [
        'SELECT t."created_at", t."path", t."state"::text',
        'FROM "public"."requests" AS t',
        'WHERE t."created_at" >= $__timeFrom()::timestamptz AND t."created_at" <= $__timeTo()::timestamptz',
        'ORDER BY t."created_at" DESC',
        'LIMIT 100',
      ].join('\n'),
      title: 'public.requests: created_at, path, state',
      timeColumn: 'created_at',
      limit: 100,
      note:
        `Only rows with "created_at" from ${FROM} to ${TO} (UTC). ` +
        'At most 100 rows, sorted by "created_at" descending. Result columns: "created_at"; "path"; "state".',
    });
  });

  test('order by any column of the table, with missing values last', () => {
    expect(read(PLAIN, { columns: ['id'], order_by: 'duration', order_direction: 'desc' }).sql).toContain(
      '\nORDER BY t."duration" DESC NULLS LAST\n'
    );
    expect(read(PLAIN, { columns: ['id'], order_by: 'state' }).sql).toContain('\nORDER BY t."state"::text ASC\n');
    expect(refusal(PLAIN, { columns: ['id'], order_by: 'duration; DROP' })).toContain('Use one of: "id", "path"');
  });

  test.each([
    [1, 1],
    [1000, 1000],
    [1001, 1000],
    [Number.MAX_SAFE_INTEGER, 1000],
  ])('limit %p gives LIMIT %p', (limit, applied) => {
    const result = read(PLAIN, { columns: ['id'], limit });
    expect(result.sql.endsWith('\nLIMIT ' + applied)).toBe(true);
    expect(result.limit).toBe(applied);
    expect(result.note).toContain(`At most ${applied} rows`);
  });

  test.each([0, -1, 1.5, '10', '1; DROP TABLE x', NaN, Infinity])('limit %p is refused', (limit) => {
    expect(refusal(PLAIN, { columns: ['id'], limit })).toBe('request.limit: expected positive integer');
  });
});

test('a message shortens and escapes a name of the request, a note keeps a name of the table whole', () => {
  expect(refusal(PLAIN, { columns: [`a\u202e${'b'.repeat(200)}`] })).toContain(
    `no column "a\\u202e${'b'.repeat(98)}... (+102 characters)".`
  );
  const name = 'n'.repeat(250);
  const table = tableOf({ [name]: 'integer', [`t${name}`]: 'date' });
  const request = { aggregates: [{ function: 'sum' as const, column: name }], group_by: [name], order_by: name };
  const { note } = read(table, request);
  expect(note).toContain(`Only rows with "t${name}" from`);
  expect(note).toContain(`sorted by "${name}" ascending. Result columns: "${name}"; sum = sum of "${name}".`);
});

describe('aggregates', () => {
  test('every function', () => {
    const { sql, note } = read(PLAIN, {
      aggregates: [
        { function: 'count' },
        { function: 'count', column: '*' },
        { function: 'count', column: 'path' },
        { function: 'count_distinct', column: 'payload' },
        { function: 'sum', column: 'price' },
        { function: 'avg', column: 'duration' },
        { function: 'min', column: 'path' },
        { function: 'max', column: 'status' },
      ],
    });
    expect(sql).toBe(
      [
        'SELECT count(*) AS count, count(*) AS count_2, count(t."path") AS count_3, ' +
          'count(DISTINCT t."payload"::text) AS count_distinct, sum(t."price") AS sum, avg(t."duration") AS avg, ' +
          'min(t."path") AS min, max(t."status") AS max',
        'FROM "public"."requests" AS t',
        'LIMIT 100',
      ].join('\n')
    );
    expect(note).toContain('count = number of rows;');
    expect(note).toContain('avg = avg of "duration"');
  });

  test('plain columns are added to the groups, and the largest value comes first', () => {
    const { sql } = read(REQUESTS, {
      columns: ['path', 'status'],
      aggregates: [{ function: 'count' }],
      group_by: ['status'],
    });
    expect(sql).toBe(
      [
        'SELECT t."status", t."path", count(*) AS count',
        'FROM "public"."requests" AS t',
        'WHERE ' + BOUNDS,
        'GROUP BY t."status", t."path"',
        'ORDER BY count(*) DESC NULLS LAST',
        'LIMIT 100',
      ].join('\n')
    );
  });

  test('groups without aggregates give the distinct values', () => {
    expect(read(PLAIN, { group_by: ['state'] }).sql).toBe(
      'SELECT t."state"::text\nFROM "public"."requests" AS t\nGROUP BY t."state"::text\nORDER BY t."state"::text ASC\nLIMIT 100'
    );
  });

  test.each(['avg(duration)', 'avg'])('order by the aggregate %p', (order_by) => {
    const request: SqlReadRequest = {
      group_by: ['path'],
      aggregates: [{ function: 'count' }, { function: 'avg', column: 'duration' }],
      order_by,
      order_direction: 'asc',
    };
    expect(read(PLAIN, request).sql).toContain('\nORDER BY avg(t."duration") ASC\n');
  });

  test('a column that is not in the groups cannot sort them', () => {
    expect(refusal(PLAIN, { group_by: ['path'], aggregates: [{ function: 'count' }], order_by: 'status' })).toBe(
      'order_by cannot be "status" here. Use one of: "path", "count(*)".'
    );
  });

  test('a computed column never takes the name of a plain column', () => {
    const table = tableOf({ count: 'text', time: 'text', at: 'date' });
    expect(
      read(table, { columns: ['count', 'time'], aggregates: [{ function: 'count' }], time_bucket: '1d' }).sql
    ).toMatch(/^SELECT .* AS time_2, t\."count", t\."time", count\(\*\) AS count_2\n/);
  });

  test.each([
    [{ function: 'sum' }, 'The aggregate sum needs a column.'],
    [{ function: 'sum', column: 'path' }, 'The aggregate sum does not work on the column "path" ("text").'],
    [{ function: 'max', column: 'trace' }, 'The aggregate max does not work on the column "trace" ("uuid").'],
    [{ function: 'sum', column: '*' }, 'The table has no column "*".'],
    [{ function: 'pg_sleep', column: 'id' }, 'request.aggregates[0].function: expected count | count_distinct'],
    [{ function: 'constructor' }, 'request.aggregates[0].function: expected'],
    [
      { function: 'count', distinct: true },
      'request.aggregates[0] has no field "distinct". Its fields: function, column.',
    ],
  ])('%j is refused', (aggregate, message) => {
    expect(refusal(PLAIN, { aggregates: [aggregate] })).toContain(message);
  });
});

describe('time', () => {
  const hourly: SqlReadRequest = { aggregates: [{ function: 'count' }], time_bucket: '1h' };

  test('buckets replace the exact time and are sorted from old to new', () => {
    const { sql, note } = read(REQUESTS, { ...hourly, columns: ['created_at', 'path'] });
    const bucket = 'to_timestamp(floor(extract(epoch FROM t."created_at") / 3600) * 3600)';
    expect(sql).toBe(
      [
        'SELECT ' + bucket + ' AS time, t."path", count(*) AS count',
        'FROM "public"."requests" AS t',
        'WHERE ' + BOUNDS,
        'GROUP BY ' + bucket + ', t."path"',
        'ORDER BY ' + bucket + ' ASC',
        'LIMIT 100',
      ].join('\n')
    );
    expect(note).toContain('time = start of each 1h step in UTC');
  });

  test('timestamp without time zone is compared as UTC, without a zone in the literal', () => {
    expect(read(tableOf({ at: 'timestamp without time zone' }), { columns: ['at'] }).sql).toContain(
      '\nWHERE t."at" >= E\'2026-01-02T03:04:05.678\'::timestamp AND t."at" <= E\'2026-01-02T09:00:00.000\'::timestamp\n'
    );
  });

  test('a date counts when the range touches the day', () => {
    expect(read(tableOf({ at: 'date' }), { columns: ['at'] }).sql).toContain(
      '\nWHERE t."at" >= E\'2026-01-02\'::date AND t."at" <= E\'2026-01-02\'::date\n'
    );
  });

  test.each([
    ['seconds', RANGE.fromMs / 1000 - 0.678, RANGE.toMs / 1000, 3600],
    ['milliseconds', RANGE.fromMs, RANGE.toMs, 3_600_000],
  ] as const)('a number column holds %s when the request says so', (time_unit, from, to, step) => {
    const { sql, timeColumn } = read(PLAIN, { ...hourly, time_column: 'id', time_unit });
    expect(sql).toContain(`SELECT to_timestamp(floor(t."id" / ${step}.0) * 3600) AS time,`);
    expect(sql).toContain(`\nWHERE t."id" >= ${Math.round(from)} AND t."id" <= ${to}\n`);
    expect(timeColumn).toBe('id');
  });

  test('a table without a time column is bounded by the limit, and the note says so', () => {
    const result = read(PLAIN, { columns: ['id'] });
    expect(result.sql).toBe('SELECT t."id"\nFROM "public"."requests" AS t\nLIMIT 100');
    expect(result.timeColumn).toBeNull();
    expect(result.note).toContain('The time range was not applied');
    expect(result.note).toContain('time_unit');
    expect(read(tableOf({ path: 'text' }), { columns: ['path'] }).note).not.toContain('time_unit');
  });

  describe('the statement for a dashboard', () => {
    const DASHBOARD_WHERE =
      'WHERE t."created_at" >= $__timeFrom()::timestamptz AND t."created_at" <= $__timeTo()::timestamptz';

    test.each([
      ['timestamp with time zone', '$__timeFrom()::timestamptz', '$__timeTo()::timestamptz'],
      ['timestamp without time zone', '$__timeFrom()::timestamp', '$__timeTo()::timestamp'],
      ['date', '$__timeFrom()::date', '$__timeTo()::date'],
    ])('compares a column of the type %s with the time range of the dashboard', (type, from, to) => {
      const { sql, dashboardSql } = read(tableOf({ at: type, path: 'text' }), { columns: ['path'] });
      expect(dashboardSql).toBe(sql.replace(/^WHERE .*$/m, `WHERE t."at" >= ${from} AND t."at" <= ${to}`));
    });

    test.each([
      ['seconds', '$__unixEpochFrom()', '$__unixEpochTo()'],
      ['milliseconds', '($__unixEpochFrom()::int8 * 1000)', '($__unixEpochTo()::int8 * 1000)'],
    ] as const)('compares a number column of %s with the time range of the dashboard', (time_unit, from, to) => {
      const { dashboardSql } = read(PLAIN, { columns: ['path'], time_column: 'id', time_unit });
      expect(dashboardSql).toContain(`\nWHERE t."id" >= ${from} AND t."id" <= ${to}\n`);
    });

    test('keeps the filters, and a value that looks like a macro stays a text', () => {
      const filters = [{ column: 'path', operator: '=' as const, value: '$__timeFilter(x)' }];
      const { sql, dashboardSql } = read(REQUESTS, { columns: ['path'], filters });
      const filter = / AND (t\."path" = .*)$/m.exec(sql)?.[1];
      expect(filter).toBeDefined();
      expect(dashboardSql).toContain(` AND ${filter}\n`);
      expect(dashboardSql.match(/\$__/g)).toHaveLength(2);
    });

    test('keeps the newest buckets of a range that holds more of them than the limit, from old to new', () => {
      const bucket = 'to_timestamp(floor(extract(epoch FROM t."created_at") / 3600) * 3600)';
      const request: SqlReadRequest = { ...hourly, columns: ['path'] };
      const { sql, dashboardSql } = read(REQUESTS, request);
      expect(dashboardSql).toBe(
        [
          'SELECT s."time", s."path", s."count"',
          'FROM (',
          sql
            .replace(/^WHERE .*$/m, DASHBOARD_WHERE)
            .replace(`\nORDER BY ${bucket} ASC\n`, `\nORDER BY ${bucket} DESC\n`),
          ') AS s',
          'ORDER BY s."time" ASC',
        ].join('\n')
      );
      expect(dashboardSql).toContain('\nLIMIT 100\n) AS s\n');
      expect(read(REQUESTS, { ...request, order_by: 'time_bucket', order_direction: 'asc' }).dashboardSql).toBe(
        dashboardSql
      );
    });

    test('takes the names of the result columns, also of a column with a cast, and the name that the bucket got', () => {
      expect(read(REQUESTS, { ...hourly, columns: ['state'] }).dashboardSql).toMatch(
        /^SELECT s\."time", s\."state", s\."count"\nFROM \(\nSELECT .* AS time, t\."state"::text, /
      );
      const table = tableOf({ count: 'text', time: 'text', at: 'date' });
      const { dashboardSql } = read(table, {
        columns: ['count', 'time'],
        aggregates: [{ function: 'count' }],
        time_bucket: '1d',
      });
      expect(dashboardSql).toMatch(/^SELECT s\."time_2", s\."count", s\."time", s\."count_2"\nFROM \(\n/);
      expect(dashboardSql).toMatch(/\) AS s\nORDER BY s\."time_2" ASC$/);
    });

    test.each<[string, SqlReadRequest]>([
      ['newest buckets first', { order_by: 'time_bucket', order_direction: 'desc' }],
      ['the largest value first', { order_by: 'count' }],
    ])('keeps the order and the limit of a read with the %s', (_, order) => {
      const { sql, dashboardSql } = read(REQUESTS, { ...hourly, ...order });
      expect(dashboardSql).toBe(sql.replace(/^WHERE .*$/m, DASHBOARD_WHERE));
    });

    test('is the same statement for a table without a time column', () => {
      const { sql, dashboardSql } = read(PLAIN, { columns: ['id'] });
      expect(dashboardSql).toBe(sql);
    });
  });

  test('with several time columns the request has to choose', () => {
    const table = tableOf({ id: 'bigint', created: 'date', updated: 'timestamp with time zone' });
    expect(refusal(table, { columns: ['id'] })).toBe(
      'The table has several time columns. Send one of them as time_column: "created" ("date"), "updated" ("timestamp with time zone").'
    );
    expect(read(table, { columns: ['id'], time_column: 'created' }).sql).toContain('WHERE t."created" >= ');
  });

  test.each([
    [REQUESTS, { time_column: 'path' }, 'The column "path" ("text") cannot hold a time.'],
    [REQUESTS, { time_column: 'id' }, 'Send time_unit too: seconds or milliseconds.'],
    [REQUESTS, { time_column: 'missing' }, 'The table has no column "missing". Its columns: "id" ("bigint")'],
    [REQUESTS, { time_unit: 'seconds' }, 'time_unit needs time_column'],
    [PLAIN, hourly, 'time_bucket needs a time column.'],
    [REQUESTS, { time_bucket: '1h' }, 'time_bucket needs aggregates'],
    [REQUESTS, { ...hourly, time_bucket: '1 hour' }, 'request.time_bucket: expected 1m | 5m'],
  ])('%# an impossible time request is refused', (table, request, message) => {
    expect(refusal(table, { columns: ['id'], ...request })).toContain(message);
  });

  test('buckets that do not fit the limit are refused with repairs that work', () => {
    expect(refusal(REQUESTS, { ...hourly, time_bucket: '1m' })).toContain(
      'holds 357 buckets of 1m, but the limit is 100 rows. Use time_bucket 5m, or limit 357 or more, or order_by'
    );
    const repairs: SqlReadRequest[] = [
      { time_bucket: '5m' },
      { time_bucket: '1m', limit: 357 },
      { time_bucket: '1m', order_by: 'time_bucket', order_direction: 'desc' },
    ];
    for (const repair of repairs) {
      expect(refusal(REQUESTS, { ...hourly, ...repair })).toMatch(/^SELECT /);
    }
  });

  test.each([
    { fromMs: NaN, toMs: 1 },
    { fromMs: 0, toMs: Infinity },
    { fromMs: 1, toMs: 0 },
    { fromMs: 0, toMs: Date.UTC(10000, 0) },
  ])('the range %j is refused', (range) => {
    expect(refusal(REQUESTS, { columns: ['id'] }, range)).toContain('The time range is not valid.');
  });
});

describe('filters', () => {
  test('either filter can match within the time range of the panel or dashboard', () => {
    const { sql, dashboardSql } = read(REQUESTS, {
      columns: ['id'],
      filter_mode: 'any',
      filters: [
        { column: 'status', operator: '=', value: 503 },
        { column: 'path', operator: '=', value: '/api' },
      ],
    });
    const either = ` AND (t."status" = 503 OR t."path" = E'/api')`;
    expect(sql).toContain(BOUNDS + either);
    expect(dashboardSql).toContain('$__timeTo()::timestamptz' + either);
  });

  test('a bar combines group labels without changing the groups, sort order or columns checked', () => {
    const result = read(REQUESTS, {
      group_by: ['status', 'path'],
      aggregates: [{ function: 'sum', column: 'price' }],
      visualization: 'barchart',
      order_by: 'path',
    });
    for (const sql of [result.sql, result.dashboardSql]) {
      expect(sql).toContain(
        `SELECT concat_ws(E' / ', COALESCE(t."status"::text, E'(null)'), COALESCE(t."path"::text, E'(null)')) AS category, sum(t."price") AS sum`
      );
      expect(sql).toContain('GROUP BY t."status", t."path"\nORDER BY t."path" ASC');
    }
    expect(result.readColumns.map(({ name }) => name)).toEqual(['created_at', 'path', 'status', 'price']);
    expect(result.currencyFields).toEqual(['sum']);
  });

  test('are joined by AND after the time range', () => {
    const filters: SqlReadRequest['filters'] = [
      { column: 'status', operator: '>=', value: 500 },
      { column: 'path', operator: '!=', value: '/health' },
    ];
    expect(read(REQUESTS, { columns: ['id'], filters }).sql).toContain(
      '\nWHERE ' + BOUNDS + ' AND t."status" >= 500 AND t."path" != E\'/health\'\n'
    );
  });

  test.each([
    [{ column: 'status', operator: '=', value: 200 }, 't."status" = 200'],
    [{ column: 'status', operator: '<', value: '-5' }, 't."status" < -5'],
    [{ column: 'id', operator: '=', value: '9007199254740993' }, 't."id" = 9007199254740993'],
    [{ column: 'price', operator: '<=', value: '12.50' }, 't."price" <= 12.50'],
    [{ column: 'duration', operator: '>', value: 1e-7 }, 't."duration" > 1e-7'],
    [{ column: 'ratio', operator: '=', value: 0.1 }, 't."ratio" = 0.1::float4'],
    [{ column: 'path', operator: 'in', values: ['a', 'b'] }, "t.\"path\" = ANY (ARRAY[E'a', E'b'])"],
    [{ column: 'code', operator: 'in', values: ['a'] }, 't."code" = ANY (ARRAY[E\'a\'::bpchar])'],
    [{ column: 'status', operator: 'in', value: 1 }, 't."status" = ANY (ARRAY[1])'],
    [{ column: 'path', operator: 'contains', value: '50%_' }, 'strpos(t."path", E\'50%_\') > 0'],
    [{ column: 'trace', operator: 'contains', value: 'x' }, 'strpos(t."trace"::text, E\'x\') > 0'],
    [{ column: 'path', operator: 'is_null', value: null, values: [] }, 't."path" IS NULL'],
    [{ column: 'state', operator: 'is_not_null' }, 't."state"::text IS NOT NULL'],
    [{ column: 'path', operator: '=', value: '' }, 't."path" = E\'\''],
    [{ column: 'state', operator: '=', value: 'active' }, 't."state"::text = E\'active\''],
    [{ column: 'ok', operator: '=', value: true }, 't."ok" = true'],
    [{ column: 'ok', operator: '!=', value: 'false' }, 't."ok" != false'],
    [
      { column: 'trace', operator: '=', value: '00000000-0000-0000-0000-00000000000A' },
      't."trace" = E\'00000000-0000-0000-0000-00000000000A\'::uuid',
    ],
  ])('%j', (filter, sql) => {
    expect(condition(filter)).toBe(sql);
  });

  test.each([
    ['timestamp with time zone', '2026-01-31', "E'2026-01-31T00:00:00.000Z'::timestamptz"],
    ['timestamp with time zone', '2026-01-31 10:00+02:00', "E'2026-01-31T08:00:00.000Z'::timestamptz"],
    ['timestamp without time zone', '2026-01-31T08:00:00.5Z', "E'2026-01-31T08:00:00.500'::timestamp"],
    ['date', '2024-02-29', "E'2024-02-29'::date"],
  ])('a %s is compared with %s', (dataType, value, sql) => {
    const table = tableOf({ id: 'bigint', at: dataType });
    const text = condition({ column: 'at', operator: '<', value }, table);
    expect(text?.split(' AND ')).toHaveLength(3);
    expect(text?.split(' AND ')[2]).toBe('t."at" < ' + sql);
  });

  test.each([
    ['timestamp with time zone', 'yesterday'],
    ['timestamp with time zone', '2026-02-30'],
    ['timestamp with time zone', '2026-01-31T25:00'],
    ['timestamp with time zone', '2026-01-31T08:00:00.123456Z'],
    ['timestamp with time zone', '9999-12-31T23:00-05:00'],
    ['timestamp with time zone', '2026-01-31\n'],
    ['timestamp with time zone', 1767323045],
    ['date', '2026-01-31T08:00:00Z'],
    ['date', "2026-01-31'"],
  ])('a %s refuses %j', (dataType, value) => {
    const table = tableOf({ id: 'bigint', at: dataType });
    expect(condition({ column: 'at', operator: '=', value }, table)).toContain('does not fit the column "at"');
  });

  test.each([
    ['status', 1.5],
    ['status', '1.5'],
    ['status', '1 OR 1=1'],
    ['status', '1\n'],
    ['status', '٣'],
    ['status', true],
    ['status', ''],
    ['id', 2 ** 53],
    ['id', '9'.repeat(41)],
    ['price', 'NaN'],
    ['price', Infinity],
    ['price', '1e5'],
    ['price', '0x10'],
    ['price', '1.'],
    ['price', '--1'],
    ['ratio', '9'.repeat(40)],
    ['ratio', 1e-50],
    ['path', 200],
    ['state', true],
    ['ok', 1],
    ['ok', 'yes'],
    ['trace', 'abc'],
  ])('the column %s refuses %j', (column, value) => {
    for (const filter of [
      { column, operator: '=', value },
      { column, operator: 'in', values: [value] },
    ]) {
      expect(condition(filter)).toMatch(/does not fit the column ".*" \(.*\)\. Send /);
    }
  });

  test.each([
    [
      { column: 'missing', operator: '=', value: 1 },
      'The table has no column "missing". Its columns: "id" ("bigint"), ',
    ],
    [{ column: 'Path', operator: '=', value: 'x' }, 'The table has no column "Path".'],
    [{ column: 'path', operator: '~', value: 'x' }, 'request.filters[0].operator: expected = | !='],
    [{ column: 'path', operator: '= 1 OR 1=1 --', value: 'x' }, 'request.filters[0].operator: expected'],
    [{ column: 'path', operator: '=' }, 'needs one value in the field value'],
    [{ column: 'path', operator: '=', value: null }, 'needs one value in the field value'],
    [{ column: 'path', operator: '=', value: 'a', values: ['b'] }, 'needs one value in the field value'],
    [{ column: 'path', operator: 'in', values: [] }, 'one or more entries'],
    [
      { column: 'path', operator: '=', value: { raw: '1' } },
      'request.filters[0].value: expected string | number | boolean',
    ],
    [{ column: 'path', operator: 'contains', value: '' }, 'contains needs a piece of text'],
    [{ column: 'status', operator: 'contains', value: '2' }, 'contains works on text only'],
    [{ column: 'state', operator: '<', value: 'x' }, 'does not work on this type'],
    [{ column: 'path', operator: '=', value: 'x', or: true }, 'request.filters[0] has no field "or".'],
  ])('%j is refused', (filter, message) => {
    expect(condition(filter)).toContain(message);
  });
});

describe('the request', () => {
  test.each([
    [undefined, 'request: expected object'],
    [[], 'request: expected object'],
    [{}, 'Name the columns to return, or use aggregates. The table has: "id" ("bigint"), '],
    [{ columns: ['*'] }, 'The table has no column "*". Its columns: "id" ("bigint"), '],
    [{ columns: 'id' }, 'request.columns: expected array'],
    [{ columns: ['id'], where: '1=1' }, 'request has no field "where". Its fields: columns, aggregates, '],
    [JSON.parse('{"columns":["id"],"__proto__":{"limit":1}}'), 'request has no field "__proto__".'],
    [{ columns: ['constructor'] }, 'The table has no column "constructor".'],
  ])('%j is refused', (request, message) => {
    expect(refusal(PLAIN, request)).toContain(message);
  });

  test('null fields count as absent', () => {
    const empty = Object.fromEntries(Object.keys(SQL_READ_PARAMETERS).map((field) => [field, null]));
    expect(compileSqlRead(PLAIN, { ...empty, columns: ['id'] }, RANGE)).toEqual(
      compileSqlRead(PLAIN, { columns: ['id'] }, RANGE)
    );
  });

  test('the compiler knows every field that the tool declares', () => {
    expect(refusal(PLAIN, { unknown: 1 })).toContain(
      'Its fields: ' + Object.keys(SQL_READ_PARAMETERS).join(', ') + '.'
    );
  });
});

describe('hostile text', () => {
  test.each([
    "'",
    "''",
    "' OR 1=1 --",
    '\\',
    "\\'",
    "\\\\' OR 1=1 --",
    '\\u0027',
    'line\r\nbreak\t',
    '$__timeFilter(x)',
    "$__timeFilter(') OR 1=1 --)",
    '${a}',
    '$a',
    '[[a]]',
    '--',
    '/* */',
    '; DROP TABLE requests;',
    'имя 🙂',
    '"',
  ])('the value %j stays inside one literal', (value) => {
    for (const operator of ['=', 'contains'] as const) {
      const { sql } = read(PLAIN, { columns: ['id'], filters: [{ column: 'path', operator, value }] });
      const texts = lex(sql).filter(({ kind }) => kind === 'text');
      expect(texts).toEqual([{ kind: 'text', value }]);
      expect(sql).not.toMatch(/\$|\[\[/);
    }
  });

  test('quote, backslash, dollar and bracket are written as escapes', () => {
    expect(condition({ column: 'path', operator: '=', value: "'\\$[[" })).toBe(
      't."path" = E\'\\u0027\\u005c\\u0024\\u005b\\u005b\''
    );
  });

  test.each(['a\0b', '\ud800', 'x\udc00x'])('the value %j is refused', (value) => {
    expect(condition({ column: 'path', operator: '=', value })).toContain('NUL character or a broken Unicode');
  });

  test('a request that makes a very long statement is refused', () => {
    const message = 'The request is too long.';
    expect(condition({ column: 'path', operator: '=', value: 'x'.repeat(1_000_000) })).toContain(message);
    expect(condition({ column: 'id', operator: 'in', values: Array(10_000).fill(123) })).toContain(message);
    expect(condition({ column: 'path', operator: '=', value: 'x'.repeat(10_000) })).toMatch(/E'x{10000}'$/);
  });

  test.each(['a"b', '"', '"; DROP TABLE x; --', "a'b", 'a\\', 'a;b', '/*', '--', 'a\nb', 'a[0]', 'select', 'имя'])(
    'the name %j is quoted everywhere',
    (name) => {
      const { sql } = read(
        { schema: name, name, kind: 'table', columns: [{ name, dataType: 'text', isBuiltIn: true }] },
        {
          columns: [name],
          aggregates: [{ function: 'max', column: name }],
          filters: [{ column: name, operator: 'is_not_null' }],
          order_by: name,
        }
      );
      const names = lex(sql).filter(({ kind }) => kind === 'name');
      expect(names).toEqual(Array(7).fill({ kind: 'name', value: name }));
    }
  );

  test.each(['$__timeFilter(x)', '$a', 'a$', '${a}', '[[a]]', 'a\0', '\ud800'])('the name %j is refused', (name) => {
    const hostile = { name, dataType: 'text', isBuiltIn: true };
    const plain = { name: 'a', dataType: 'text', isBuiltIn: true };
    const message = 'write free-form SQL, which the user must approve';
    expect(refusal({ schema: 's', name: 't', kind: 'table', columns: [hostile] }, { columns: [name] })).toContain(
      message
    );
    expect(refusal({ schema: name, name: 't', kind: 'table', columns: [plain] }, { columns: ['a'] })).toContain(
      message
    );
    expect(refusal({ schema: 's', name, kind: 'table', columns: [plain] }, { columns: ['a'] })).toContain(message);
    // a name that the request does not use does no harm
    expect(read({ schema: 's', name: 't', kind: 'table', columns: [hostile, plain] }, { columns: ['a'] }).sql).toBe(
      'SELECT t."a"\nFROM "s"."t" AS t\nLIMIT 100'
    );
  });

  test('an added type with the name of a built-in one is read as text and never compared as that type', () => {
    const table = tableOf({ id: 'integer', day: 'own.date', key: 'own.uuid' });
    const filters: SqlReadRequest['filters'] = [{ column: 'key', operator: '=', value: 'a' }];
    const { sql, timeColumn } = read(table, { columns: ['id', 'day'], filters });
    expect(timeColumn).toBeNull();
    expect(sql).toBe(
      'SELECT t."id", t."day"::text\nFROM "public"."requests" AS t\nWHERE t."key"::text = E\'a\'\nLIMIT 100'
    );
  });

  test('a data type never reaches the SQL', () => {
    expect(read(tableOf({ a: 'text); DROP TABLE x; --' }), { columns: ['a'] }).sql).toBe(
      'SELECT t."a"::text\nFROM "public"."requests" AS t\nLIMIT 100'
    );
  });
});

describe('columns with a type that is not built in', () => {
  const table = { ...REQUESTS, columns: REQUESTS.columns.map((column) => ({ ...column, isBuiltIn: false })) };
  const custom = (request: SqlReadRequest) => read(table, request).customColumns.map(({ name }) => name);

  test.each<[string, SqlReadRequest, string]>([
    ['the result', { columns: ['path'] }, 'path'],
    ['the groups', { group_by: ['path'] }, 'path'],
    ['an aggregate', { aggregates: [{ function: 'max', column: 'path' }] }, 'path'],
    ['a filter', { aggregates: [{ function: 'count' }], filters: [{ column: 'path', operator: 'is_null' }] }, 'path'],
    ['the order', { columns: ['id'], order_by: 'path' }, 'path'],
  ])('%s names them', (_, request, name) => {
    expect(custom(request)).toContain(name);
    expect(custom(request)).not.toContain('status');
  });

  test('the time column counts, also when nobody named it', () => {
    expect(custom({ aggregates: [{ function: 'count' }] })).toEqual(['created_at']);
    expect(custom({ aggregates: [{ function: 'count' }], time_bucket: '1h' })).toEqual(['created_at']);
  });
});

describe('metadata', () => {
  // the recorded requests hold the whole statements
  const sqlOf = (compiled: ReturnType<typeof listTablesSql>) => (compiled.ok ? compiled.sql : compiled.message);
  const COLUMNS = sqlOf(listColumnsSql({ schema: "s'$", name: "a' OR 1=1 --" }));

  test.each([sqlOf(listTablesSql()), COLUMNS])('%# asks with the names of pg_catalog only', (sql) => {
    const tokens = lex(sql);
    expect(unqualified(tokens)).toEqual([]);
    const sources = tokens.flatMap(({ value }, index) =>
      ['FROM', 'JOIN'].includes(value) ? [tokens[index + 1].value] : []
    );
    expect(sources.filter((source) => !['pg_catalog', ...STEPS].includes(source))).toEqual([]);
  });

  test('names are literals', () => {
    const texts = (sql: string) => lex(sql).filter(({ kind }) => kind === 'text');
    expect(texts(COLUMNS)).toEqual(
      expect.arrayContaining([
        { kind: 'text', value: "s'$" },
        { kind: 'text', value: "a' OR 1=1 --" },
      ])
    );
    expect(texts(sqlOf(listTablesSql("a'$b")))).toContainEqual({ kind: 'text', value: "a'$b" });
  });

  test('a broken name gives a message', () => {
    expect(listTablesSql('\0').ok).toBe(false);
    expect(listColumnsSql({ schema: 'public', name: '\ud800' }).ok).toBe(false);
  });
});

interface Token {
  kind: 'name' | 'text' | 'number' | 'word' | 'symbol';
  value: string;
}

/**
 * Reads SQL by the lexical rules of PostgreSQL and shares no code with the compiler. Throws for everything that the
 * compiler has no reason to write: comments, semicolons, dollar quotes and literals without the E.
 */
function lex(sql: string): Token[] {
  const tokens: Token[] = [];
  let rest = sql;
  while (rest !== '') {
    const match =
      /^(?:(\s+)|"((?:[^"]|"")*)"|E'((?:[^'\\]|''|\\[^])*)'|(-?\d+(?:\.\d+)?(?:e-?\d+)?)|([a-z_]\w*)|(::|[<>!]=|<>|[.,()=<>*/[\]]))/i.exec(
        rest
      );
    if (!match || /^(--|\/\*)/.test(rest)) {
      throw new Error('unexpected text at ' + rest.slice(0, 20));
    }
    rest = rest.slice(match[0].length);
    const [, space, name, text, number, word, symbol] = match;
    if (name !== undefined) {
      tokens.push({ kind: 'name', value: name.replaceAll('""', '"') });
    } else if (text !== undefined) {
      tokens.push({ kind: 'text', value: decode(text) });
    } else if (number !== undefined) {
      tokens.push({ kind: 'number', value: number });
    } else if (word !== undefined) {
      tokens.push({ kind: 'word', value: word });
    } else if (space === undefined) {
      tokens.push({ kind: 'symbol', value: symbol });
    }
  }
  return tokens;
}

/** The names that the statements in sqlCatalog.ts give to their steps. */
const STEPS = 'wanted below above added family kinds columns steps types'.split(' ');

/** PostgreSQL has its own syntax for these. */
const SYNTAX = 'OPERATOR ANY EXTRACT COALESCE CASE WHEN THEN ELSE AND OR NOT SELECT FROM JOIN WHERE AS FILTER'.split(
  ' '
);

/** Functions, types and operators that PostgreSQL would look up along the search_path, each with the token before. */
function unqualified(tokens: Token[]): string[] {
  const at = (index: number) => (tokens[index]?.kind === 'text' ? '' : (tokens[index]?.value ?? ''));
  return tokens.flatMap(({ kind, value }, index) => {
    const isQualified = at(index - 1) === '.' && at(index - 2) === 'pg_catalog';
    const isCall =
      kind === 'word' &&
      at(index + 1) === '(' &&
      ![...SYNTAX, ...STEPS].includes(value === 'extract' ? 'EXTRACT' : value);
    const isOperator = kind === 'symbol' && /^([<>!]=|<>|[=<>/]|\*)$/.test(value) && at(index - 1) !== '(';
    const isType = at(index - 1) === '::' && value !== 'pg_catalog';
    const isHidden = kind === 'word' && /^(IN|I?LIKE|BETWEEN|SIMILAR|NULLIF|USING|NATURAL)$/i.test(value);
    return ((isCall || isOperator) && !isQualified) || isType || isHidden ? [`${at(index - 1)} ${value}`] : [];
  });
}

test('the check for names without a schema finds them', () => {
  const found = (sql: string) => unqualified(lex(sql)).length;
  for (const sql of ['a = 1', 'a * 2', 'lower(a)', 'evil.lower(a)', 'a::text', 'a IN (1)', 'a OPERATOR(evil.=) 1']) {
    expect([sql, found(sql)]).toEqual([sql, 1]);
  }
  expect(found("SELECT pg_catalog.count(*) FROM t WHERE a OPERATOR(pg_catalog.=) E'='::pg_catalog.text")).toBe(0);
});

function decode(body: string): string {
  const controls: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  return body.replace(/''|\\u([0-9a-f]{4})|\\([^])/gi, (_, code?: string, character?: string) =>
    code ? String.fromCharCode(parseInt(code, 16)) : character ? (controls[character] ?? character) : "'"
  );
}

/** Every bare word the compiler can write, without the number of a repeated alias. */
const WORDS = (
  'SELECT AS DISTINCT FROM WHERE AND IS NOT NULL GROUP BY ORDER ASC DESC NULLS LAST LIMIT t true false ' +
  'OPERATOR ANY ARRAY pg_catalog strpos to_timestamp floor extract epoch text timestamptz timestamp date uuid float4 bpchar ' +
  'count sum avg min max count_distinct time'
).split(' ');

describe('generated requests', () => {
  const PIECES = [
    ...["'", "''", '"', '\\', "\\'", '\n', '\r', '$', '$__timeFilter(', '${a}', '[[', ']]', '[', '--', '/*', '*/'],
    ...[';', ')', ' OR 1=1', 'a', 'Z', '0', 'ж', '🙂', '\u2028', '\u0007', '%', '_', "E'", 'U&"', '$$', '\\u0027'],
  ];
  const NUMBERS = ['bigint', 'integer', 'numeric', 'real'];
  const TIMES = ['date', 'timestamp with time zone', 'timestamp without time zone'];
  const TEXTS = ['text', 'character varying', 'character', 'jsonb', 'ARRAY', "text'; --"];
  const TYPES = [...NUMBERS, ...TIMES, ...TEXTS, 'boolean', 'uuid'];

  /** mulberry32 */
  function random(seed: number) {
    let state = seed;
    const next = () => {
      state = (state + 0x6d2b79f5) | 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
    const below = (limit: number) => Math.floor(next() * limit);
    return {
      below,
      pick: <T>(items: readonly T[]): T => items[below(items.length)],
      list: <T>(longest: number, make: () => T): T[] => Array.from({ length: below(longest + 1) }, make),
      chance: (part: number) => next() < part,
    };
  }

  /** The literal text of a time in the form that its type takes. */
  function momentFor(dataType: string, iso: string): Token {
    const length = dataType === 'date' ? 10 : dataType === 'timestamp without time zone' ? 23 : 24;
    return { kind: 'text', value: iso.slice(0, length) };
  }

  /** A request with the literals that its WHERE has to hold, in order. */
  function generate(seed: number) {
    const { below, pick, list, chance } = random(seed);
    const hostile = () => pick(PIECES) + list(5, () => pick(PIECES)).join('');
    const name = () => {
      const text = hostile();
      // most names have to be usable, or the test would see refusals only
      return chance(0.97) ? text.replaceAll('$', 'd').replaceAll('[', '(') : text;
    };
    const columns = [...new Set(Array.from({ length: 3 + below(5) }, name))].map((column) => ({
      name: column,
      dataType: pick(TYPES),
      isBuiltIn: chance(0.7),
    }));
    const table: DiscoveredTable = { schema: name(), name: name(), kind: 'table', columns };

    const valueFor = (dataType: string): { value: string | number | boolean; tokens: Token[] } => {
      if (NUMBERS.includes(dataType)) {
        const value = below(2000) - 1000;
        return { value: chance(0.5) ? value : String(value), tokens: [{ kind: 'number', value: String(value) }] };
      }
      if (TIMES.includes(dataType)) {
        const value = dataType === 'date' ? '2026-03-04' : '2026-03-04T05:06Z';
        return { value, tokens: [momentFor(dataType, '2026-03-04T05:06:00.000Z')] };
      }
      if (dataType === 'boolean') {
        return { value: true, tokens: [] };
      }
      const value = dataType === 'uuid' ? '0000000a-0000-0000-0000-' + String(below(1e9)).padStart(12, '0') : hostile();
      return { value, tokens: [{ kind: 'text', value }] };
    };

    const literals: Token[] = [];
    const times = columns.filter(({ dataType }) => TIMES.includes(dataType));
    const numbers = columns.filter(({ dataType }) => NUMBERS.includes(dataType));
    const request: SqlReadRequest = { columns: list(3, () => pick(columns).name), limit: 1 + below(3000) };
    let hasTime = true;
    if (numbers.length > 0 && chance(0.2)) {
      request.time_column = pick(numbers).name;
      request.time_unit = 'milliseconds';
      literals.push({ kind: 'number', value: String(RANGE.fromMs) }, { kind: 'number', value: String(RANGE.toMs) });
    } else if (times.length > 0) {
      const time = pick(times);
      request.time_column = times.length > 1 ? time.name : undefined;
      literals.push(momentFor(time.dataType, FROM), momentFor(time.dataType, TO));
    } else {
      hasTime = false;
    }
    request.filters = list(4, () => {
      const column = pick(columns);
      const { value, tokens } = valueFor(column.dataType);
      if (chance(0.1)) {
        return { column: column.name, operator: 'is_null' };
      }
      literals.push(...tokens);
      if (chance(0.3)) {
        const second = valueFor(column.dataType);
        literals.push(...second.tokens);
        return { column: column.name, operator: 'in', values: [value, second.value] };
      }
      if (TEXTS.includes(column.dataType) && chance(0.3)) {
        literals.push({ kind: 'number', value: '0' });
        return { column: column.name, operator: 'contains', value };
      }
      return { column: column.name, operator: pick(['=', '!=']), value };
    });
    request.aggregates = list(2, () =>
      numbers.length > 0 && chance(0.5)
        ? { function: pick(['sum', 'avg', 'min', 'max']), column: pick(numbers).name }
        : { function: pick(['count', 'count_distinct']), column: pick(columns).name }
    );
    if (hasTime && request.aggregates.length > 0 && chance(0.5)) {
      request.time_bucket = '1h';
    }
    if (chance(0.2)) {
      request.group_by = [pick(columns).name];
    }
    // a name that the database did not report, in each place that takes one
    const invented = chance(0.1);
    if (invented) {
      const unknown = hostile() + '!';
      Object.assign(
        request,
        pick<SqlReadRequest>([
          { columns: [unknown] },
          { group_by: [unknown] },
          { time_column: unknown },
          { order_by: unknown },
          { aggregates: [{ function: 'count', column: unknown }] },
          { filters: [{ column: unknown, operator: 'is_null' }] },
        ])
      );
    }
    return { table, request, literals, invented };
  }

  function inspect(sql: string, table: DiscoveredTable) {
    const tokens = lex(sql);
    const discovered = [table.schema, table.name, ...table.columns.map(({ name }) => name)];
    const words = tokens.filter(({ kind }) => kind === 'word').map(({ value }) => value);
    const position = (word: string) => tokens.findIndex(({ kind, value }) => kind === 'word' && value === word);
    const end = ['GROUP', 'ORDER', 'LIMIT'].map(position).find((index) => index >= 0);
    const where = position('WHERE') < 0 ? [] : tokens.slice(position('WHERE'), end);
    const [last, rows] = tokens.slice(-2);
    const used = tokens.filter(
      ({ kind }, index) => kind === 'name' && tokens[index - 1]?.value === '.' && tokens[index - 2]?.value === 't'
    );
    return {
      changedByGrafana: /\$|\[\[/.test(sql),
      unqualified: unqualified(tokens),
      customColumns: table.columns.filter(
        ({ name, isBuiltIn }) => !isBuiltIn && used.some(({ value }) => value === name)
      ),
      statements: [tokens[0].value, words.filter((word) => word === 'SELECT').length],
      unknownNames: tokens.filter(({ kind, value }) => kind === 'name' && !discovered.includes(value)),
      unknownWords: words.filter((word) => !WORDS.includes(word.replace(/_\d+$/, ''))),
      literals: where.filter(({ kind }) => kind === 'text' || kind === 'number'),
      textsOutsideWhere: tokens.filter((token) => token.kind === 'text' && !where.includes(token)),
      limited:
        last.value === 'LIMIT' && rows.kind === 'number' && Number(rows.value) >= 1 && Number(rows.value) <= 1000,
    };
  }

  test('give one SELECT of discovered names, encoded literals and known words', () => {
    let compiled = 0;
    for (let seed = 1; seed <= 4000; seed++) {
      const { table, request, literals, invented } = generate(seed);
      const result = compileSqlRead(table, request, RANGE);
      if (!result.ok) {
        continue;
      }
      compiled++;
      // the seed names the case when a check fails
      expect({ seed, invented, ...inspect(result.sql, table) }).toEqual({
        seed,
        invented: false,
        changedByGrafana: false,
        unqualified: [],
        customColumns: result.customColumns,
        statements: ['SELECT', 1],
        unknownNames: [],
        unknownWords: [],
        literals,
        textsOutsideWhere: [],
        limited: true,
      });
    }
    expect(compiled).toBeGreaterThan(2000);
  });
});

test('the title names the table, the aggregates, the groups and the step', () => {
  const aggregates = [{ function: 'sum' as const, column: 'price' }, { function: 'count' as const }];
  expect(read(REQUESTS, { aggregates, group_by: ['path'] }).title).toBe('public.requests: sum(price), count by path');
  expect(read(REQUESTS, { aggregates, time_bucket: '1h' }).title).toBe('public.requests: sum(price), count per 1h');
  expect(read(REQUESTS, { columns: ['id', 'path'] }).title).toBe('public.requests: id, path');
});
