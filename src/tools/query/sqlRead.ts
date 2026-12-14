import type { JsonSchema } from '../../contracts';
import {
  arrayOf,
  ContractError,
  jsonObject,
  object,
  oneOf,
  optional,
  positiveInteger,
  string,
  type Parser,
  type Shape,
} from '../../contracts/parse';
import type { RelationKind } from './sqlCatalog';
import {
  columnSql,
  compile,
  describeColumn,
  identifier,
  isNumeric,
  isoUtc,
  kindOf,
  momentLiteral,
  momentOf,
  operator,
  quote,
  SqlRequestError,
  textLiteral,
  valueLiteral,
  type Compiled,
  type DiscoveredColumn,
  type SqlValue,
} from './sqlText';
import { quotedName } from './text';

export type { Compiled, DiscoveredColumn };

/** Filled from the rows of `listColumnsSql`, never from the arguments of the model. */
export interface DiscoveredTable {
  schema: string;
  name: string;
  kind: RelationKind;
  columns: DiscoveredColumn[];
}

const AGGREGATES = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max'] as const;
const COMPARISONS = ['=', '!=', '<', '<=', '>', '>='] as const;
const OPERATORS = [...COMPARISONS, 'in', 'contains', 'is_null', 'is_not_null'] as const;
const TIME_UNITS = ['seconds', 'milliseconds'] as const;
const DIRECTIONS = ['asc', 'desc'] as const;
const FILTER_MODES = ['all', 'any'] as const;
const VISUALIZATIONS = ['table', 'barchart', 'timeseries'] as const;
const BUCKETS = ['1m', '5m', '15m', '30m', '1h', '6h', '1d'] as const;

type TimeBucket = (typeof BUCKETS)[number];

const BUCKET_SECONDS: Record<TimeBucket, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '6h': 21_600,
  '1d': 86_400,
};

export interface SqlAggregate {
  function: (typeof AGGREGATES)[number];
  column?: string;
}

export interface SqlFilter {
  column: string;
  operator: (typeof OPERATORS)[number];
  value?: SqlValue;
  values?: SqlValue[];
}

export interface SqlReadRequest {
  columns?: string[];
  aggregates?: SqlAggregate[];
  group_by?: string[];
  time_bucket?: TimeBucket;
  filters?: SqlFilter[];
  filter_mode?: (typeof FILTER_MODES)[number];
  visualization?: (typeof VISUALIZATIONS)[number];
  order_by?: string;
  order_direction?: (typeof DIRECTIONS)[number];
  limit?: number;
  time_column?: string;
  time_unit?: (typeof TIME_UNITS)[number];
}

const DEFAULT_ROWS = 100;
const MAX_ROWS = 1000;

const VALUE_TYPES = ['string', 'number', 'boolean'];

/** JSON Schema properties of SqlReadRequest. The tool adds its own fields for the data source and the table. */
export const SQL_READ_PARAMETERS = {
  columns: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Columns to return, with their exact names. With aggregates the rows are grouped by them. For example ["region"].',
  },
  aggregates: {
    type: 'array',
    description: 'Values to compute, for example [{"function":"avg","column":"duration"}].',
    items: {
      type: 'object',
      properties: {
        function: { type: 'string', enum: [...AGGREGATES] },
        column: { type: 'string', description: 'Leave out to count all rows.' },
      },
      required: ['function'],
      additionalProperties: false,
    },
  },
  group_by: {
    type: 'array',
    items: { type: 'string' },
    description: 'Names of the columns to group by, for example ["region"].',
  },
  time_bucket: {
    type: 'string',
    enum: [...BUCKETS],
    description: 'Compute the aggregates for each time step, to show a trend.',
  },
  filters: {
    type: 'array',
    description:
      'Conditions to match. Use in for alternatives on one column. The time range always applies separately.',
    items: {
      type: 'object',
      properties: {
        column: { type: 'string' },
        operator: {
          type: 'string',
          enum: [...OPERATORS],
          description: 'contains finds a piece of text and is case-sensitive.',
        },
        value: { type: VALUE_TYPES, description: 'For every operator except in, is_null and is_not_null.' },
        values: { type: 'array', items: { type: VALUE_TYPES }, description: 'Only for the operator in.' },
      },
      required: ['column', 'operator'],
      additionalProperties: false,
    },
  },
  filter_mode: {
    type: 'string',
    enum: [...FILTER_MODES],
    description: 'Match all filters (AND, default) or any filter (OR).',
  },
  visualization: {
    type: 'string',
    enum: [...VISUALIZATIONS],
    description:
      'Use barchart for grouped numeric aggregates, timeseries for ascending time buckets alone, or table for rows. Default is a trend if possible, otherwise a table.',
  },
  order_by: {
    type: 'string',
    description: 'A column, an aggregate such as "avg(duration)" or "count", or "time_bucket".',
  },
  order_direction: { type: 'string', enum: [...DIRECTIONS] },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_ROWS,
    description: `Maximum number of rows. Default ${DEFAULT_ROWS}.`,
  },
  time_column: {
    type: 'string',
    description:
      'The column that holds the time of a row. Needed only when the table has several or none of a time type.',
  },
  time_unit: {
    type: 'string',
    enum: [...TIME_UNITS],
    description: 'Only when time_column is a number: seconds or milliseconds since 1970.',
  },
} satisfies Record<keyof SqlReadRequest, JsonSchema>;

/**
 * Refuses unknown fields, because a dropped `where` would turn a narrow question into a wrong answer.
 * A null field counts as absent: weak models fill in fields they do not use.
 */
function closed<T extends object>(shape: Shape<T>): Parser<T> {
  const parse = object(shape);
  return (value, path = '$') => {
    const fields = Object.entries(jsonObject(value, path));
    const unknown = fields.find(([key]) => !Object.hasOwn(shape, key));
    if (unknown) {
      throw new SqlRequestError(
        `${path} has no field ${quote(unknown[0])}. Its fields: ${Object.keys(shape).join(', ')}.`
      );
    }
    return parse(Object.fromEntries(fields.filter(([, field]) => field !== null)), path);
  };
}

const parseValue: Parser<SqlValue> = (value, path = '$') => {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    throw new ContractError(path, 'string | number | boolean');
  }
  return value;
};

const parseRequest = closed<SqlReadRequest>({
  columns: optional(arrayOf(string)),
  aggregates: optional(arrayOf(closed<SqlAggregate>({ function: oneOf(AGGREGATES), column: optional(string) }))),
  group_by: optional(arrayOf(string)),
  time_bucket: optional(oneOf(BUCKETS)),
  filters: optional(
    arrayOf(
      closed<SqlFilter>({
        column: string,
        operator: oneOf(OPERATORS),
        value: optional(parseValue),
        values: optional(arrayOf(parseValue)),
      })
    )
  ),
  filter_mode: optional(oneOf(FILTER_MODES)),
  visualization: optional(oneOf(VISUALIZATIONS)),
  order_by: optional(string),
  order_direction: optional(oneOf(DIRECTIONS)),
  limit: optional(positiveInteger),
  time_column: optional(string),
  time_unit: optional(oneOf(TIME_UNITS)),
});

function findColumn(table: DiscoveredTable, name: string): DiscoveredColumn {
  const column = table.columns.find((candidate) => candidate.name === name);
  if (!column) {
    throw new SqlRequestError(
      `The table has no column ${quote(name)}. Its columns: ${table.columns.map(describeColumn).join(', ')}.`
    );
  }
  return column;
}

interface TimeSource {
  column: DiscoveredColumn;
  /** Set for a number column. */
  unit?: SqlReadRequest['time_unit'];
}

function findTime(table: DiscoveredTable, { time_column, time_unit }: SqlReadRequest): TimeSource | undefined {
  const candidates = table.columns.filter((column) => kindOf(column) === 'time');
  if (time_column === undefined) {
    if (time_unit) {
      throw new SqlRequestError('time_unit needs time_column: name the number column that holds the time.');
    }
    if (candidates.length > 1) {
      throw new SqlRequestError(
        `The table has several time columns. Send one of them as time_column: ${candidates.map(describeColumn).join(', ')}.`
      );
    }
    return candidates.length === 1 ? { column: candidates[0] } : undefined;
  }
  const column = findColumn(table, time_column);
  if (candidates.includes(column)) {
    return { column };
  }
  if (!isNumeric(column)) {
    throw new SqlRequestError(
      `The column ${describeColumn(column)} cannot hold a time. Use a date, timestamp or number column as time_column.`
    );
  }
  if (!time_unit) {
    throw new SqlRequestError(
      `The time column ${describeColumn(column)} is a number. Send time_unit too: ${TIME_UNITS.join(' or ')}.`
    );
  }
  return { column, unit: time_unit };
}

/** Both ends belong to the range. A day or a second counts when the range touches it. */
function timeCondition({ column, unit }: TimeSource, range: IsoRange): string {
  const bound = (iso: string) =>
    unit ? String(Math.floor(Date.parse(iso) / (unit === 'seconds' ? 1000 : 1))) : momentLiteral(column, iso);
  const time = columnSql(column);
  return `${time} ${operator('>=')} ${bound(range.from)} AND ${time} ${operator('<=')} ${bound(range.to)}`;
}

/**
 * The same condition for a dashboard, whose time range Grafana writes into the statement. The macros take no column,
 * because Grafana would end the argument list at a bracket or comma in its name.
 */
function dashboardTimeCondition(time: TimeSource): string {
  const [from, to] = dashboardBounds(time);
  const column = columnSql(time.column);
  return `${column} ${operator('>=')} ${from} AND ${column} ${operator('<=')} ${to}`;
}

function dashboardBounds({ column, unit }: TimeSource): [string, string] {
  switch (unit) {
    case 'seconds':
      return ['$__unixEpochFrom()', '$__unixEpochTo()'];
    case 'milliseconds':
      // grafana writes the seconds as a 4-byte integer, which a factor of 1000 would overflow. every OPERATOR() binds
      // alike, so the product needs its brackets
      return [
        `($__unixEpochFrom()::pg_catalog.int8 ${operator('*')} 1000)`,
        `($__unixEpochTo()::pg_catalog.int8 ${operator('*')} 1000)`,
      ];
    default:
      return [momentOf(column, '$__timeFrom()'), momentOf(column, '$__timeTo()')];
  }
}

/** Start of the bucket as timestamptz. Counting from 1970 gives the same steps in every session time zone. */
function bucketSql({ column, unit }: TimeSource, bucket: TimeBucket): string {
  const time = columnSql(column);
  const step = BUCKET_SECONDS[bucket];
  // the decimal point keeps the division of whole numbers exact
  const steps = unit
    ? `${time} ${operator('/')} ${unit === 'seconds' ? step : step * 1000}.0`
    : `extract(epoch FROM ${time}) ${operator('/')} ${step}`;
  return `pg_catalog.to_timestamp(pg_catalog.floor(${steps}) ${operator('*')} ${step})`;
}

function filterCondition(table: DiscoveredTable, filter: SqlFilter): string {
  const { operator: comparison, value, values = [] } = filter;
  const column = findColumn(table, filter.column);
  const kind = kindOf(column);
  const sql = columnSql(column);
  const refuse = (problem: string) => new SqlRequestError(`Filter on ${describeColumn(column)}: ${problem}`);

  if (comparison === 'is_null' || comparison === 'is_not_null') {
    return `${sql} IS ${comparison === 'is_null' ? '' : 'NOT '}NULL`;
  }
  if (comparison === 'in') {
    const list = value === undefined ? values : [...values, value];
    if (list.length === 0) {
      throw refuse('the operator in needs values, a list with one or more entries.');
    }
    return `${sql} ${operator('=')} ANY (ARRAY[${list.map((entry) => valueLiteral(column, entry)).join(', ')}])`;
  }
  if (value === undefined || values.length > 0) {
    throw refuse(
      `the operator ${comparison} needs one value in the field value. For a list use in, for missing data use is_null.`
    );
  }
  if (comparison === 'contains') {
    if (!['text', 'other', 'uuid'].includes(kind)) {
      throw refuse('contains works on text only. Use =, <, > or in.');
    }
    if (typeof value !== 'string' || value === '') {
      throw refuse('contains needs a piece of text in the field value.');
    }
    const text = kind === 'uuid' ? `${sql}::pg_catalog.text` : sql;
    return `pg_catalog.strpos(${text}, ${textLiteral(value)}) ${operator('>')} 0`;
  }
  if (comparison !== '=' && comparison !== '!=' && ['boolean', 'uuid', 'other'].includes(kind)) {
    throw refuse(`the operator ${comparison} does not work on this type. Use =, !=, in, is_null or is_not_null.`);
  }
  return `${sql} ${operator(comparison)} ${valueLiteral(column, value)}`;
}

/** One column of the result. */
interface Output {
  sql: string;
  /** The column of the table that it reads. */
  column?: DiscoveredColumn;
  /** Output name, always made from words of this file. A plain column keeps its own name. */
  alias?: string;
  /** What order_by can say to mean this column. */
  names: string[];
  /** For the note to the model. */
  meaning: string;
  descending: boolean;
  isTime: boolean;
}

function plainOutput(column: DiscoveredColumn, isTime: boolean): Output {
  return {
    sql: columnSql(column),
    column,
    names: [column.name],
    meaning: quotedName(column.name),
    descending: isTime,
    isTime,
  };
}

/** Gives an alias that no other result column has: avg, then avg_2. */
function uniqueNames(taken: string[]): (word: string) => string {
  const used = new Set(taken);
  return (word) => {
    let name = word;
    for (let suffix = 2; used.has(name); suffix++) {
      name = `${word}_${suffix}`;
    }
    used.add(name);
    return name;
  };
}

function bucketOutput(time: TimeSource | undefined, bucket: TimeBucket, freeName: (word: string) => string): Output {
  if (!time) {
    throw new SqlRequestError('time_bucket needs a time column. This table has none of a time type: send time_column.');
  }
  // Grafana draws a series over the result column with this name
  const alias = freeName('time');
  return {
    sql: bucketSql(time, bucket),
    alias,
    names: ['time_bucket', alias, time.column.name],
    meaning: `${alias} = start of each ${bucket} step in UTC`,
    descending: false,
    isTime: true,
  };
}

function aggregateOutput(table: DiscoveredTable, aggregate: SqlAggregate, freeName: (word: string) => string): Output {
  const name = aggregate.function;
  // models write count(*) as a column named *
  const countsRows =
    name === 'count' &&
    (aggregate.column === undefined ||
      (aggregate.column === '*' && !table.columns.some((column) => column.name === '*')));
  const alias = freeName(name);
  const shared = { alias, descending: true, isTime: false };
  if (countsRows) {
    return { ...shared, sql: 'pg_catalog.count(*)', names: ['count(*)', alias], meaning: `${alias} = number of rows` };
  }
  if (aggregate.column === undefined) {
    throw new SqlRequestError(`The aggregate ${name} needs a column.`);
  }
  const column = findColumn(table, aggregate.column);
  const fits =
    name === 'count' ||
    name === 'count_distinct' ||
    isNumeric(column) ||
    ((name === 'min' || name === 'max') && ['text', 'time'].includes(kindOf(column)));
  if (!fits) {
    throw new SqlRequestError(
      `The aggregate ${name} does not work on the column ${describeColumn(column)}. Use count or count_distinct, or another column.`
    );
  }
  return {
    ...shared,
    sql:
      name === 'count_distinct'
        ? `pg_catalog.count(DISTINCT ${columnSql(column)})`
        : `pg_catalog.${name}(${columnSql(column)})`,
    column,
    names: [`${name}(${column.name})`, alias],
    meaning: `${alias} = ${name} of ${quotedName(column.name)}`,
  };
}

/** The name of the result column, which PostgreSQL gives a plain column, also with a cast. */
function outputName({ alias, names: [name] }: Output): string {
  return alias ?? name;
}

function monetaryName(name: string): boolean {
  const words = name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[ _-]+/);
  if (words.some((word) => /^(percent|percentage|pct|ratio|rate|quantity|qty|units|counts?)$/.test(word))) {
    return false;
  }
  // a margin can be a ratio unless its name specifies an amount or currency
  return (
    words.some((word) => /^(amount|usd|eur|gbp)$/.test(word)) ||
    (!words.includes('margin') && words.some((word) => /^(price|revenue|cost|sales|profit|fee|balance)$/.test(word)))
  );
}

function findOutput(outputs: Output[], name: string): Output {
  const output = outputs.find(({ names }) => names.includes(name));
  if (!output) {
    throw new SqlRequestError(
      `order_by cannot be ${quote(name)} here. Use one of: ${outputs.map(({ names }) => quote(names[0])).join(', ')}.`
    );
  }
  return output;
}

type IsoRange = Record<'from' | 'to', string>;

/**
 * A trend is read from old to new, so a limit that is too low would drop the newest buckets without a word.
 * This counts one row for each bucket. Further groups need more rows, and how many is not known before the read.
 */
function requireRoomForBuckets(bucket: TimeBucket, limit: number, range: IsoRange): void {
  const count = (candidate: TimeBucket) => {
    const step = BUCKET_SECONDS[candidate] * 1000;
    return Math.floor(Date.parse(range.to) / step) - Math.floor(Date.parse(range.from) / step) + 1;
  };
  const needed = count(bucket);
  if (needed <= limit) {
    return;
  }
  const larger = BUCKETS.find((candidate) => count(candidate) <= limit);
  const repairs = [
    ...(larger ? [`time_bucket ${larger}`] : []),
    ...(needed <= MAX_ROWS ? [`limit ${needed} or more`] : []),
    'order_by time_bucket with order_direction desc, to get the newest only',
  ];
  throw new SqlRequestError(
    `The time range holds ${needed} buckets of ${bucket}, but the limit is ${limit} rows. Use ${repairs.join(', or ')}.`
  );
}

function timeNote(table: DiscoveredTable, time: TimeSource | undefined, { from, to }: IsoRange): string {
  if (time) {
    return `Only rows with ${quotedName(time.column.name)} from ${from} to ${to} (UTC).`;
  }
  const hint = table.columns.some(isNumeric)
    ? ' If a number column holds the time, send it as time_column together with time_unit.'
    : '';
  return `The time range was not applied, because the table has no column of a time type.${hint}`;
}

export interface SqlRead {
  sql: string;
  /** The same statement with a time filter that follows the time range of a dashboard. */
  dashboardSql: string;
  /** For the title of a panel: the table, the aggregates and the groups. */
  title: string;
  /** Result names of monetary columns, including their aggregate aliases. */
  currencyFields: string[];
  visualization?: SqlReadRequest['visualization'];
  /** The fields of the category axis and the names of the bar series. */
  bars?: { groups: string[]; series: Array<{ pattern: string; display_name: string }> };
  /** The columns of the table in every place of the statement, with their types. */
  readColumns: DiscoveredColumn[];
  /** The columns whose type is not built in, in every place of the statement. Reading them can run other code. */
  customColumns: DiscoveredColumn[];
  /** The column that the time range was applied to, or null when there is none. */
  timeColumn: string | null;
  /** When the result has this many rows, more can exist. */
  limit: number;
  /** For the model, next to the rows: what was applied and what the result columns mean. */
  note: string;
}

/**
 * Compiles a request of the model into one SELECT for PostgreSQL. Only discovered names, encoded literals and words
 * of our code reach the text. `request` holds the fields of SqlReadRequest and nothing else.
 */
export function compileSqlRead(
  table: DiscoveredTable,
  request: unknown,
  range: { fromMs: number; toMs: number }
): Compiled<SqlRead> {
  return compile(() => {
    const read = parseRequest(request, 'request');
    const { columns = [], aggregates = [], group_by = [], filters = [], time_bucket } = read;
    const from = isoUtc(range.fromMs);
    const to = isoUtc(range.toMs);
    if (!from || !to || from > to) {
      throw new SqlRequestError('The time range is not valid. It must start before it ends.');
    }
    const time = findTime(table, read);
    const limit = Math.min(read.limit ?? DEFAULT_ROWS, MAX_ROWS);

    const plain = [...new Set([...group_by, ...columns])]
      .map((name) => findColumn(table, name))
      // a bucket stands for the time column: grouping by the exact time too would split it again
      .filter((column) => !(time_bucket && column === time?.column))
      .map((column) => plainOutput(column, column === time?.column));
    const freeName = uniqueNames(plain.flatMap(({ names }) => names));
    const bucket = time_bucket && bucketOutput(time, time_bucket, freeName);
    const groups = bucket ? [bucket, ...plain] : plain;
    const values = aggregates.map((aggregate) => aggregateOutput(table, aggregate, freeName));
    if (bucket && values.length === 0) {
      throw new SqlRequestError('time_bucket needs aggregates, for example [{"function":"count"}].');
    }
    const outputs = [...groups, ...values];
    if (outputs.length === 0) {
      throw new SqlRequestError(
        `Name the columns to return, or use aggregates. The table has: ${table.columns.map(describeColumn).join(', ')}.`
      );
    }

    const grouped = group_by.length > 0 || values.length > 0;
    const sortable = grouped ? outputs : table.columns.map((column) => plainOutput(column, column === time?.column));
    // the limit cuts rows, so there is always an order: oldest bucket, largest value or newest row first.
    // aggregates without groups give a single row
    const groupedOrder = bucket ?? (groups.length > 0 ? (values[0] ?? groups[0]) : undefined);
    const order =
      read.order_by === undefined
        ? grouped
          ? groupedOrder
          : sortable.find(({ isTime }) => isTime)
        : findOutput(sortable, read.order_by);
    const descending = read.order_direction ? read.order_direction === 'desc' : order?.descending;
    // a trend from old to new: every bucket of the range has to fit
    const trend = order === bucket && !descending ? bucket : undefined;
    if (time_bucket && trend) {
      requireRoomForBuckets(time_bucket, limit, { from, to });
    }

    const filterConditions = filters.map((filter) => filterCondition(table, filter));
    const conditions =
      read.filter_mode === 'any' && filterConditions.length > 1
        ? [`(${filterConditions.join(' OR ')})`]
        : filterConditions;
    // keep the original group expressions for sorting and grouping. a bar has one category label.
    let selected = outputs;
    let bars: SqlRead['bars'];
    if (read.visualization === 'barchart' && !bucket && plain.length > 0 && values.length > 0) {
      const names = plain.map(outputName);
      const parts = plain.map(({ sql }) => `COALESCE(${sql}::pg_catalog.text, E'(null)')`);
      const category: Output = {
        sql: `pg_catalog.concat_ws(E' / ', ${parts.join(', ')})`,
        alias: 'category',
        names: ['category'],
        meaning: `category = ${names.map(quotedName).join(' / ')}`,
        descending: false,
        isTime: false,
      };
      selected = [category, ...values];
      bars = {
        groups: names,
        series: values.map((value, index) => {
          const aggregate = aggregates[index].function.replace('_', ' ');
          const label = aggregate.charAt(0).toUpperCase() + aggregate.slice(1);
          return {
            pattern: outputName(value),
            display_name: value.column ? `${label} of ${value.column.name}` : 'Row count',
          };
        }),
      };
    }
    const statement = (timeFilter: string | undefined, isDescending = descending) => {
      const where = [...(timeFilter ? [timeFilter] : []), ...conditions];
      return [
        `SELECT ${selected.map((output) => (output.alias ? `${output.sql} AS ${output.alias}` : output.sql)).join(', ')}`,
        `FROM ${identifier(table.schema)}.${identifier(table.name)} AS t`,
        ...(where.length > 0 ? [`WHERE ${where.join(' AND ')}`] : []),
        ...(grouped && groups.length > 0 ? [`GROUP BY ${groups.map((group) => group.sql).join(', ')}`] : []),
        // postgres puts missing values first in a descending order. the time column has none inside the range
        ...(order
          ? [`ORDER BY ${order.sql} ${isDescending ? (order.isTime ? 'DESC' : 'DESC NULLS LAST') : 'ASC'}`]
          : []),
        `LIMIT ${limit}`,
      ].join('\n');
    };
    const sql = statement(time && timeCondition(time, { from, to }));
    // a dashboard can show a longer range than the tool checked. It shows the newest buckets that fit, from old to new
    const dashboardFilter = time && dashboardTimeCondition(time);
    const dashboardSql = trend
      ? [
          `SELECT ${outputs.map((output) => `s.${identifier(outputName(output))}`).join(', ')}`,
          'FROM (',
          statement(dashboardFilter, true),
          ') AS s',
          `ORDER BY s.${identifier(outputName(trend))} ASC`,
        ].join('\n')
      : statement(dashboardFilter);

    const nameOf = ({ names: [name] }: Output) => (name === 'count(*)' ? 'count' : name);
    const by = values.length > 0 && plain.length > 0 ? ` by ${plain.map(nameOf).join(', ')}` : '';
    const title =
      `${table.schema}.${table.name}: ${(values.length > 0 ? values : plain).map(nameOf).join(', ')}${by}` +
      (time_bucket ? ` per ${time_bucket}` : '');

    const sorted = order
      ? `, sorted by ${order.alias ?? quotedName(order.names[0])} ${descending ? 'descending' : 'ascending'}`
      : '';
    const note = [
      timeNote(table, time, { from, to }),
      `At most ${limit} rows${sorted}.`,
      `Result columns: ${selected.map(({ meaning }) => meaning).join('; ')}.`,
    ].join(' ');
    const used = new Set([
      time?.column,
      order?.column,
      ...outputs.map(({ column }) => column),
      ...filters.map(({ column }) => findColumn(table, column)),
    ]);
    const readColumns = table.columns.filter((column) => used.has(column));
    const customColumns = readColumns.filter(({ isBuiltIn }) => !isBuiltIn);
    const currencyFields = selected
      .filter(
        ({ column, alias }) =>
          column && isNumeric(column) && alias?.split('_')[0] !== 'count' && monetaryName(column.name)
      )
      .map(outputName);
    return {
      sql,
      dashboardSql,
      title,
      currencyFields,
      ...(read.visualization && { visualization: read.visualization }),
      ...(bars && { bars }),
      readColumns,
      customColumns,
      timeColumn: time?.column.name ?? null,
      limit,
      note,
    };
  });
}
