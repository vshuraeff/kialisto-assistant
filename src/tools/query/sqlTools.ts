import { FieldType, type DataFrame } from '@grafana/data';

import { canonicalJson } from '../../agent/schema';
import type { ReadTool } from '../../contracts';
import { isObject } from '../../contracts/parse';
import { rememberCompiledRead } from './compiledReads';
import { findTable, listTables, type SqlTable } from './discovery';
import { describeFrames } from './frames';
import type { DataSource, GrafanaClient } from './grafana';
import { queryRunsWithoutApproval, type SqlMarkPolicy } from './policy';
import { getJson, pathSegment, runQuery, ToolFailure } from './request';
import { findSourceFor } from './sources';
import { sqlQuery } from './sqlQuery';
import { MAX_LISTED_TABLES, type RelationKind } from './sqlCatalog';
import { compileSqlRead, SQL_READ_PARAMETERS, type DiscoveredTable, type SqlRead } from './sqlRead';
import { describeColumn } from './sqlText';
import { fitLines, quoted, quotedName, SourceText } from './text';
import { resolveTimeRange, TIME_PARAMETERS, type ResolvedRange, type TimeArguments } from './timeRange';
import { QUERY_LOOK_PROPERTIES } from '../dashboard/description';
import { lookArguments, LOOK_FIELDS, withLook } from './panelLook';
import { boundedResult, DATASOURCE_PARAMETER, panelFor, reportFailures, TITLE_PARAMETER } from './toolKit';

interface TableArguments extends TimeArguments {
  datasource: string;
  table: string;
  /** Of the panel. */
  title?: string;
  /** The fields of SqlReadRequest. The compiler checks them. */
  [field: string]: unknown;
}

/** Stands in a list behind everything that `read_sql_table` refuses. */
const RUN_SQL_ONLY = ' (run_sql only)';

/** Reads whose SQL our code compiles from names that the database gave. */
export function createSqlTools(
  grafana: GrafanaClient,
  { readOnlySqlSources, confirmUnseen }: SqlMarkPolicy
): ReadTool[] {
  const mayRead = (datasource: DataSource, relation?: RelationKind, marks = readOnlySqlSources()) =>
    queryRunsWithoutApproval({ origin: 'compiled', relation, datasource }, marks);

  const listSqlTables: ReadTool<{ datasource: string; table?: string; search?: string }> = {
    name: 'list_sql_tables',
    effect: 'read',
    description:
      'Lists the tables and views of a PostgreSQL source with their kind. With table it lists the columns of that one. read_sql_table cannot use what is marked "run_sql only".',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        table: { type: 'string', description: 'A table from an earlier answer, to get its columns.' },
        search: { type: 'string', description: 'Only tables with this text in their name.' },
      },
      required: ['datasource'],
      additionalProperties: false,
    },
    execute: ({ datasource, table, search }, context) =>
      reportFailures(context, async () => {
        const source = findSourceFor(grafana, datasource, 'list_sql_tables');
        const range = resolveTimeRange({}, context.timeRange);
        if (table) {
          const found = await requireTable(grafana, source, table, range, context.signal);
          const lines = found.columns.map(
            ({ name, dataType, isBuiltIn }) =>
              `${quotedName(name)} ${quotedName(dataType)}${isBuiltIn || mayRead(source) ? '' : RUN_SQL_ONLY}`
          );
          const head = [
            `${tableText(found)} is of the kind "${found.kind}" and has ${lines.length} columns.` +
              (mayRead(source, found.kind)
                ? ''
                : ' Read it with run_sql, because read_sql_table does not take this kind.'),
          ];
          const narrow = (shown: number) => `Only the first ${shown} columns are shown.`;
          return boundedResult(fitLines(head, lines, context.maxResultChars, narrow), context.maxResultChars);
        }
        const tables = await listTables(grafana, source, { search, range }, context.signal);
        const isFull = tables.length >= MAX_LISTED_TABLES;
        const text = new SourceText(isFull);
        const head = [
          tables.length > 0
            ? `${isFull ? '≥ ' : ''}${tables.length} tables. Send one as table to get its columns.`
            : `The database account of this source sees no table${search ? ` with ${text.quoted(search, 60)} in its name` : ''}.`,
        ];
        const lines = tables.map(
          (found) => `${tableText(found)} "${found.kind}"${mayRead(source, found.kind) ? '' : RUN_SQL_ONLY}`
        );
        const narrow = (shown: number) => `Only ${shown} are shown. Send search to see others.`;
        return boundedResult(
          text.finish(fitLines(head, lines, context.maxResultChars, narrow)),
          context.maxResultChars
        );
      }),
  };

  const readSqlTable: ReadTool<TableArguments> = {
    name: 'read_sql_table',
    effect: 'read',
    description:
      'Reads or aggregates one PostgreSQL table without writing SQL. Get the names with list_sql_tables first. For a comparison chart send visualization "barchart", group_by and numeric aggregates. For OR send filter_mode "any". Leave out unused parameters. ' +
      'When the currency of an amount column is known, pass the same unit on every read of that column in this conversation.',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        table: { type: 'string', description: 'Exact name from list_sql_tables, for example public.orders.' },
        ...SQL_READ_PARAMETERS,
        title: TITLE_PARAMETER,
        ...QUERY_LOOK_PROPERTIES,
        ...TIME_PARAMETERS,
      },
      required: ['datasource', 'table'],
      additionalProperties: false,
    },
    checksOwnParameters: LOOK_FIELDS,
    execute: ({ datasource, table, from, to, title, ...rest }, context) =>
      reportFailures(context, async () => {
        const request = Object.fromEntries(Object.entries(rest).filter(([name]) => !LOOK_FIELDS.includes(name)));
        const source = findSourceFor(grafana, datasource, 'read_sql_table');
        const range = resolveTimeRange({ from, to }, context.timeRange);
        const found = await requireTable(grafana, source, table, range, context.signal);
        if (!mayRead(source, found.kind)) {
          throw new ToolFailure(
            `Nothing was read: ${tableText(found)} is of the kind "${found.kind}", and reading it can run code in the ` +
              'database. Use run_sql, which asks the user.'
          );
        }
        const read = compileSqlRead(found, request, range);
        if (!read.ok) {
          throw new ToolFailure(read.message);
        }
        // a column with code of its own counts like a relation that nobody named
        const relation = read.customColumns.length > 0 ? undefined : found.kind;
        if (!mayRead(source, relation)) {
          const names = read.customColumns.map(describeColumn).join(', ');
          throw new ToolFailure(
            `Nothing was read: the type of ${names} has parts that were added to PostgreSQL, and reading it can run ` +
              'code in the database. Leave such columns out, or use run_sql, which asks the user.'
          );
        }
        const query = sqlQuery(source, read.sql);
        const requiresMark = !mayRead(source, relation, []);
        if (requiresMark) {
          await confirmUnseen(source, context.signal);
        }
        const frames = await runQuery(grafana, query, range, context.signal, 'Check the columns with list_sql_tables.');
        const rows = frames[0]?.length ?? 0;
        const head = [
          `${tableText(found)}, kind "${found.kind}". ${read.note}`,
          ...(rows >= read.limit ? [`The limit of ${read.limit} rows was reached, so more can exist.`] : []),
        ];
        const visualization = sqlVisualization(read, frames);
        const panel = {
          ...panelFor(title?.trim() || read.title, visualization, query, range),
          // the statement of the panel holds the moments of its range, and a dashboard has a range of its own
          ...(read.timeColumn !== null && { dashboardQueries: [sqlQuery(source, read.dashboardSql)] }),
        };
        // a panel runs the query again, also after the mark of the source was removed, so no mark counts here
        // the panel may run this statement again, and nothing else, without the mark, while these checks hold
        const destination =
          rows > 0 && !requiresMark
            ? await readDestination(grafana, source, context.signal).catch(() => undefined)
            : undefined;
        const isUnchanged = async (signal: AbortSignal) => {
          const [now, current] = await Promise.all([
            findTable(grafana, source, { name: table, range }, signal),
            readDestination(grafana, source, signal),
          ]);
          if (current !== destination || !now || !mayRead(source, now.kind, [])) {
            return false;
          }
          const again = compileSqlRead(now, request, range);
          // a column of another built-in type gives the same statement, and another field type in the panel
          return (
            again.ok &&
            again.sql === read.sql &&
            again.customColumns.length === 0 &&
            canonicalJson(again.readColumns) === canonicalJson(read.readColumns)
          );
        };
        const isDrawn = destination !== undefined && rememberCompiledRead(query, range, isUnchanged);
        const shown = isDrawn
          ? withLook(panel, {
              given: lookArguments(rest),
              currencyFields: read.currencyFields,
              bars: visualization === 'barchart' ? read.bars : undefined,
              frames,
              queryText: read.timeColumn === null ? read.sql : read.dashboardSql,
            })
          : undefined;
        if (shown && read.visualization) {
          head.push(
            visualization === read.visualization
              ? `Panel: ${visualization}.`
              : read.visualization === 'barchart'
                ? 'Panel: table. For bars group numeric aggregates by category without time_bucket. To show all values, every aggregate must be numeric.'
                : 'Panel: table. For a trend use increasing time buckets with only numeric values.'
          );
        }
        const text = describeFrames(frames, {
          maxChars: context.maxResultChars,
          head: shown?.line ? [...head, shown.line] : head,
          empty: 'No rows. Check the filters, or use a longer time range.',
          narrow: 'Use fewer columns, filters, aggregates or a lower limit.',
          asTable: true,
        });
        return boundedResult(text, context.maxResultChars, shown?.panel);
      }),
  };

  return [listSqlTables, readSqlTable];
}

async function requireTable(
  grafana: GrafanaClient,
  source: DataSource,
  name: string,
  range: ResolvedRange,
  signal: AbortSignal
): Promise<DiscoveredTable> {
  const found = await findTable(grafana, source, { name, range }, signal);
  if (found) {
    return found;
  }
  const last = name.slice(name.lastIndexOf('.') + 1).replaceAll('"', '');
  const similar = await listTables(grafana, source, { search: last, range }, signal);
  const names = similar.slice(0, 5).map(tableText).join(', ');
  throw new ToolFailure(
    `The database account of this source sees no table ${quoted(name, 100)}. ` +
      (names ? `Similar names: ${names}.` : 'Call list_sql_tables for the names.')
  );
}

/**
 * What decides where a statement goes and as whom, besides the version. A changed secret is not in the answer.
 */
async function readDestination(grafana: GrafanaClient, source: DataSource, signal: AbortSignal): Promise<string> {
  const found = await getJson(grafana, `/api/datasources/uid/${pathSegment(source.uid)}`, signal);
  if (!isObject(found)) {
    throw new ToolFailure('The data source could not be read.');
  }
  const { id, version, type, url, user, database, jsonData } = found;
  return canonicalJson([id, version, type, url, user, database, jsonData]);
}

function tableText({ schema, name }: Pick<SqlTable, 'schema' | 'name'>): string {
  return quotedName(`${schema}.${name}`);
}

function sqlVisualization(read: SqlRead, frames: DataFrame[]) {
  const fields = frames.length === 1 ? frames[0].fields : [];
  if (read.visualization === 'table' || !fields.some(({ type }) => type === FieldType.number)) {
    return 'table';
  }
  if (read.visualization === 'barchart') {
    const [category, ...values] = fields;
    return read.bars && category.type === FieldType.string && values.every(({ type }) => type === FieldType.number)
      ? 'barchart'
      : 'table';
  }
  // a trend needs rising times and only numbers beside them
  const times = fields.find(({ type }) => type === FieldType.time)?.values ?? [];
  const trend =
    times.length > 1 &&
    times.every((time, index) => index === 0 || time > times[index - 1]) &&
    fields.filter(({ type }) => type !== FieldType.number).length === 1;
  return trend ? 'timeseries' : 'table';
}
