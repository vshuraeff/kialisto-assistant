import { toolResult, type AssistantTool, type PanelQuery, type ToolContext, type WriteTool } from '../../contracts';
import { requireVisible } from './approvedText';
import { describeFrames } from './frames';
import type { DataSource, GrafanaClient } from './grafana';
import { queryRunsWithoutApproval, type SqlMarkPolicy } from './policy';
import { pointLimits, runQuery, ToolFailure } from './request';
import { ShownCards } from './shownCards';
import { describeSource, findSourceFor } from './sources';
import { sqlQuery } from './sqlQuery';
import { quoted, SourceText } from './text';
import { rangeText, resolveTimeRange, TIME_PARAMETERS, type ResolvedRange, type TimeArguments } from './timeRange';
import { boundedResult, DATASOURCE_PARAMETER } from './toolKit';

/** For the model. Nothing is said about the rows, because a macro can only group and a date can be written out. */
const SQL_RANGE =
  'Only $__timeFilter(column) and similar filter macros use the time range. The statement itself decides which rows it covers.';

interface Prepared {
  source: DataSource;
  range: ResolvedRange;
  /** Exactly what is sent. */
  query: PanelQuery;
  /** The text of the model as the card shows it. */
  shown: string;
}

interface Definition<Args extends TimeArguments> extends Pick<WriteTool<Args>, 'name' | 'description' | 'parameters'> {
  title: string;
  /** For the model, after a query that failed. */
  hint: string;
  /** Throws a ToolFailure for a call that must not run. */
  prepare(args: Args, range: ResolvedRange): Omit<Prepared, 'range'>;
  confirmUnseen?: SqlMarkPolicy['confirmUnseen'];
}

/**
 * A tool for a query that the model wrote. The card and the execution build the request with the same `prepare`, and
 * an execution after a card runs only when both requests are equal: the sources can change while the user decides.
 */
function writeTool<Args extends TimeArguments>(
  grafana: GrafanaClient,
  { name, description, parameters, title, hint, prepare, confirmUnseen }: Definition<Args>
): WriteTool<Args> {
  const cards = new ShownCards<string>();
  const build = (args: Args, context: ToolContext): Prepared => {
    const range = resolveTimeRange(args, context.timeRange);
    return { ...prepare(args, range), range };
  };
  return {
    name,
    effect: 'write',
    description,
    parameters,
    preview: async (args, context) => {
      cards.forget(context.signal);
      const { source, query, shown, range } = build(args, context);
      cards.keep(context.signal, args, JSON.stringify(query));
      const { from = context.timeRange.from, to = context.timeRange.to } = args;
      const isRelative = [from, to].some((time) => time.includes('now'));
      const changes = [
        { setting: 'query', after: shown },
        {
          setting: 'time range',
          after: isRelative
            ? `${quoted(from)} to ${quoted(to)}, counted when it runs. Now this is ${rangeText(range)}`
            : rangeText(range),
        },
        // the sql data sources replace macros everywhere in the text, also inside strings
        ...(shown.includes('$__')
          ? [{ setting: 'macros', after: 'Grafana replaces each $__ macro, for example by the time range.' }]
          : []),
      ];
      return { title, target: describeSource(source), changes: changes.map((change) => ({ ...change, before: null })) };
    },
    execute: async (args, context) => {
      const agreed = cards.take(context.signal, args);
      try {
        return await run(build(args, context), context, agreed);
      } catch (error) {
        // the loop records a rejected write as unknown, so that it is not repeated blindly
        if (error instanceof ToolFailure && !error.outcomeUnknown) {
          return toolResult(error.message, { maxChars: context.maxResultChars, isError: true });
        }
        throw error;
      }
    },
  };

  async function run({ source, query, range }: Prepared, context: ToolContext, agreed: string | undefined) {
    if (agreed === undefined) {
      if (!confirmUnseen) {
        throw new ToolFailure('Nothing ran: the user has not seen this query. Make the call again.');
      }
      await confirmUnseen(source, context.signal);
    }
    if (agreed !== undefined && agreed !== JSON.stringify(query)) {
      throw new ToolFailure(
        'Nothing ran: the data source or the query changed after the approval. Make the call again.'
      );
    }
    const frames = await runQuery(grafana, query, range, context.signal, hint);
    const executed = frames[0]?.meta?.executedQueryString;
    const hasMacro = String(query.rawSql ?? '').includes('$__');
    const maxChars = context.maxResultChars;
    const head = new SourceText();
    const text = describeFrames(frames, {
      maxChars,
      head: [
        `The query ran on ${describeSource(source)}, time range ${rangeText(range)}.${
          query.rawSql === undefined ? '' : ` ${SQL_RANGE}`
        }`,
        ...(executed && hasMacro ? [`After macros: ${head.quoted(executed, 500)}`] : []),
      ],
      empty: 'It returned no rows. The number of changed rows is not known.',
      narrow: 'Ask for fewer rows or columns.',
      asTable: query.rawSql !== undefined,
    });
    // no display: a panel would run the query again, and an approval is for one execution
    return boundedResult(head.finish(text), maxChars);
  }
}

/** Fields that Grafana reads to find the source, the time or the limits. Their names are compared without case. */
const OWN_FIELDS = ['refid', 'datasource', 'datasourceid', 'timerange', 'intervalms', 'maxdatapoints', 'hide'];

export interface QueryTools {
  tools: AssistantTool[];
  /** An exception to the default approval policy: combine the two with "or". Give it the registered tool object. */
  runsWithoutApproval(tool: AssistantTool, args: object): boolean;
}

export function createWriteTools(
  grafana: GrafanaClient,
  { readOnlySqlSources, confirmUnseen }: SqlMarkPolicy
): QueryTools {
  const isMarked = (datasource: DataSource) =>
    queryRunsWithoutApproval({ origin: 'model', datasource }, readOnlySqlSources());

  const runSql = writeTool<TimeArguments & { datasource: string; sql: string; title?: string }>(grafana, {
    name: 'run_sql',
    title: 'Run an SQL query',
    description:
      'Runs an SQL statement that you write on a PostgreSQL, MySQL or SQL Server source. The user may have to approve it first. Use it only when read_sql_table cannot answer, for example for a join or a view. Always add a LIMIT. In PostgreSQL quote the schema and the table each alone: public."Order Items".',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        sql: {
          type: 'string',
          description: `One complete statement. ${SQL_RANGE}`,
        },
        title: { type: 'string', description: 'Ignored. This tool returns rows without a live panel.' },
        ...TIME_PARAMETERS,
      },
      required: ['datasource', 'sql'],
      additionalProperties: false,
    },
    hint: 'Correct the SQL. Check tables and columns with list_sql_tables where the source has it.',
    confirmUnseen,
    prepare: ({ datasource, sql }, range) => {
      const source = findSourceFor(grafana, datasource, 'run_sql');
      if (sql.trim() === '') {
        throw new ToolFailure('The SQL is empty. Write one complete statement.');
      }
      requireVisible(sql);
      return { source, query: { ...sqlQuery(source, sql), ...pointLimits(range) }, shown: sql };
    },
  });

  const runDatasourceQuery = writeTool<TimeArguments & { datasource: string; query: Record<string, unknown> }>(
    grafana,
    {
      name: 'run_datasource_query',
      title: 'Run a data source query',
      description:
        'Runs a query on a data source that has no tool of its own in list_datasources. The user has to approve it first.',
      parameters: {
        type: 'object',
        properties: {
          datasource: DATASOURCE_PARAMETER,
          query: {
            type: 'object',
            description:
              'The query object of this data source type, with the same fields as a target in the JSON of a dashboard panel. Leave out refId and datasource.',
          },
          ...TIME_PARAMETERS,
        },
        required: ['datasource', 'query'],
        additionalProperties: false,
      },
      hint: 'Correct the fields of the query for this data source type.',
      prepare: ({ datasource, query: written }, range) => {
        const source = findSourceFor(grafana, datasource, 'run_datasource_query');
        const fields = Object.entries(written).filter(([field]) => !OWN_FIELDS.includes(field.toLowerCase()));
        if (fields.length === 0) {
          throw new ToolFailure('The query is empty. Send the fields that this data source type needs.');
        }
        const query: PanelQuery = {
          ...Object.fromEntries(fields),
          refId: 'A',
          datasource: { uid: source.uid, type: source.type },
          ...pointLimits(range),
        };
        const shown = JSON.stringify(query, null, 2);
        requireVisible(shown);
        // JSON shows a control character as an escape, but the source gets the character
        visitTexts(written, requireVisible);
        return { source, query, shown };
      },
    }
  );

  return {
    tools: [runSql, runDatasourceQuery],
    // compared by identity, because an MCP server can offer a tool with the same name
    runsWithoutApproval: (tool, args) => {
      if (tool !== runSql || !('datasource' in args) || typeof args.datasource !== 'string') {
        return false;
      }
      try {
        return isMarked(findSourceFor(grafana, args.datasource, runSql.name));
      } catch {
        return false;
      }
    },
  };
}

function visitTexts(value: unknown, visit: (text: string) => void): void {
  if (typeof value === 'string') {
    visit(value);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      visit(key);
      visitTexts(item, visit);
    }
  }
}
