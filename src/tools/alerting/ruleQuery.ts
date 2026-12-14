import type { PanelQuery } from '../../contracts';
import { canonicalJson } from '../../agent/schema';
import { arrayOf, isObject, jsonObject, nullable, object } from '../../contracts/parse';
import { requireVisible } from '../query/approvedText';
import type { DataSource } from '../query/grafana';
import { queryRunsWithoutApproval, SQL_SOURCE_TYPES, type SqlMarkPolicy } from '../query/policy';
import { refuseVariables } from '../query/readTools';
import { send, ToolFailure } from '../query/request';
import { findDataSource } from '../query/sources';
import { sqlQuery } from '../query/sqlQuery';
import { quoted } from '../query/text';
import { number, readAnswer } from './answers';
import type { AlertingClient } from './client';
import { normalDuration, toSeconds } from './duration';
import type { MergePatch } from './ruleApi';

export const REDUCERS = ['last', 'mean', 'max', 'min', 'sum', 'count'];

const EVALUATORS = new Map([
  ['>', 'gt'],
  ['>=', 'gte'],
  ['<', 'lt'],
  ['<=', 'lte'],
  ['==', 'eq'],
  ['!=', 'ne'],
]);
export const OPERATORS = [...EVALUATORS.keys()];

/** The only structure that the tools write: a query, one value for each of its series, and a comparison. */
export interface Condition {
  source: DataSource;
  query: string;
  /** How much data before each evaluation the query reads. */
  window: string;
  reducer: string;
  operator: string;
  threshold: number;
}

type Expressions = Record<string, Record<string, unknown>>;

/** What Grafana adds to a stored expression. Written by us, so that it stores what it got. */
const LIMITS = { intervalMs: 1000, maxDataPoints: 43_200 };

export function findRuleSource(client: AlertingClient, uidOrName: string): DataSource {
  const source = findDataSource(client, uidOrName);
  if (!buildQuery(source, '')) {
    throw new ToolFailure(
      `These tools write alert queries only for Prometheus, Loki and SQL data sources, not for the type ${quoted(source.type)}. The user can create such a rule in the alerting pages of Grafana.`
    );
  }
  return source;
}

function buildQuery(source: DataSource, text: string): PanelQuery | undefined {
  const { uid, type } = source;
  const common = { refId: 'A', datasource: { uid, type }, editorMode: 'code' };
  switch (type) {
    case 'prometheus':
      return { ...common, expr: text, range: true, instant: false };
    case 'loki':
      return { ...common, expr: text, queryType: 'range' };
    default:
      return SQL_SOURCE_TYPES.includes(type) ? sqlQuery(source, text) : undefined;
  }
}

/** The text that the user reads as the query, and the rest of the settings. */
export function splitModel(model: Record<string, unknown>): { text?: string; others: Record<string, unknown> } {
  const { refId, datasource, ...settings } = model;
  const field = ['expr', 'rawSql', 'query'].find((name) => typeof settings[name] === 'string');
  if (!field) {
    return { others: settings };
  }
  const { [field]: text, ...others } = settings;
  return { text: String(text), others };
}

export function requireQuery({ source, query }: Condition): void {
  if (query.trim() === '') {
    throw new ToolFailure('The query is empty.');
  }
  requireVisible(query);
  if (!SQL_SOURCE_TYPES.includes(source.type)) {
    refuseVariables(query, source);
  }
}

export function buildExpressions({ source, query, window, reducer, operator, threshold }: Condition): Expressions {
  const panelQuery = buildQuery(source, query);
  return {
    A: {
      datasourceUID: source.uid,
      // grafana copies it from the model, but its dry run does not show that
      ...(panelQuery?.queryType !== undefined && { queryType: panelQuery.queryType }),
      relativeTimeRange: { from: window, to: '0s' },
      model: { ...panelQuery, ...LIMITS },
    },
    B: { model: { refId: 'B', type: 'reduce', expression: 'A', reducer, ...LIMITS } },
    C: {
      source: true,
      model: {
        refId: 'C',
        type: 'threshold',
        expression: 'B',
        conditions: [{ evaluator: { type: EVALUATORS.get(operator), params: [threshold] } }],
        ...LIMITS,
      },
    },
  };
}

/** Undefined for every rule that `buildExpressions` would not write in exactly this way. */
export function readCondition(expressions: unknown, sources: DataSource[]): Condition | undefined {
  const { A, B, C } = isObject(expressions) ? expressions : {};
  if (!isObject(A) || !isObject(A.model) || !isObject(A.relativeTimeRange) || !isObject(B) || !isObject(C)) {
    return undefined;
  }
  const source = sources.find(({ uid }) => uid === A.datasourceUID);
  const { text } = splitModel(A.model);
  const reducer = isObject(B.model) ? B.model.reducer : undefined;
  const conditions = isObject(C.model) && Array.isArray(C.model.conditions) ? C.model.conditions : [];
  const evaluator = isObject(conditions[0]) && isObject(conditions[0].evaluator) ? conditions[0].evaluator : {};
  const [threshold] = Array.isArray(evaluator.params) ? evaluator.params : [];
  const operator = OPERATORS.find((name) => EVALUATORS.get(name) === evaluator.type);
  if (!source || text === undefined || typeof reducer !== 'string' || !operator || typeof threshold !== 'number') {
    return undefined;
  }
  const range = { from: normalDuration(A.relativeTimeRange.from), to: normalDuration(A.relativeTimeRange.to) };
  const condition = { source, query: text, window: range.from, reducer, operator, threshold };
  const isOurs =
    REDUCERS.includes(reducer) &&
    canonicalJson({ ...Object(expressions), A: { ...A, relativeTimeRange: range } }) ===
      canonicalJson(buildExpressions(condition));
  return isOurs ? condition : undefined;
}

export function describeCondition({ reducer, operator, threshold }: Condition): string {
  return `the ${reducer} value of a series is ${operator} ${threshold}`;
}

/** The parts of `after` that differ, as a merge patch. Both come from `buildExpressions`, so they have the same keys. */
export function changedParts(before: Record<string, unknown>, after: Record<string, unknown>): MergePatch {
  return Object.fromEntries(
    Object.entries(after)
      .filter(([key, value]) => canonicalJson(value) !== canonicalJson(before[key]))
      .map(([key, value]) => {
        const old = before[key];
        return [key, isObject(value) && isObject(old) ? changedParts(old, value) : value];
      })
  );
}

interface ConditionResult {
  frames: Array<{ data: { values: Array<Array<number | null>> } }>;
}

const parseResult = object<ConditionResult>({
  frames: arrayOf(
    object<ConditionResult['frames'][number]>({
      data: object<{ values: Array<Array<number | null>> }>({ values: arrayOf(arrayOf(nullable(number))) }),
    })
  ),
});

/**
 * Runs the query and the condition once, without saving anything. This happens before the user sees the card, so SQL of
 * the model runs only on a marked source, with a fresh proof of the mark right before the request. A query that fails
 * throws, because the user should not be asked about a rule that cannot work.
 */
export async function testCondition(
  client: AlertingClient,
  condition: Condition,
  { readOnlySqlSources, confirmUnseen }: SqlMarkPolicy,
  signal: AbortSignal
): Promise<string> {
  const mayRun = (marks: readonly string[]) =>
    queryRunsWithoutApproval({ origin: 'model', datasource: condition.source }, marks);
  if (!mayRun(readOnlySqlSources())) {
    return 'The query was not tested: this session could not confirm a current read-only mark of this data source, so the assistant runs no SQL of its own there without an approval. The saved rule runs the query by itself.';
  }
  const data = Object.entries(buildExpressions(condition)).map(([refId, { datasourceUID, model }]) => ({
    refId,
    queryType: '',
    relativeTimeRange: { from: refId === 'A' ? toSeconds(condition.window) : 0, to: 0 },
    datasourceUid: datasourceUID ?? '__expr__',
    model,
  }));
  const body = { condition: 'C', now: new Date().toISOString(), data };
  if (!mayRun([])) {
    try {
      await confirmUnseen(condition.source, signal);
    } catch {
      signal.throwIfAborted();
      return 'The query was not tested: just before the test run it could not be confirmed that this is still the same user and that the data source is still marked as read-only.';
    }
  }
  const answer = await send((deadline) => client.post('/api/v1/eval', body, deadline), signal);
  const { results } = readAnswer(
    object<{ results: Record<string, unknown> }>({ results: jsonObject }),
    answer,
    'the test run'
  );
  // each one by itself, because a missing result must not hide the error of another one
  const problems = data.flatMap(({ refId }) => {
    const result = Object.hasOwn(results, refId) ? results[refId] : undefined;
    if (!isObject(result)) {
      return [`${refId} has no result that can be read`];
    }
    if (result.error !== undefined) {
      return [`${refId}: ${quoted(String(result.error), 500)}`];
    }
    if (!Array.isArray(result.frames)) {
      return [`${refId} has no result frames`];
    }
    if (result.status !== 200) {
      return [
        typeof result.status === 'number'
          ? `${refId} returned status ${result.status}`
          : `${refId} has no valid status`,
      ];
    }
    if (
      !result.frames.every(
        (frame: unknown) => isObject(frame) && isObject(frame.schema) && frame.schema.refId === refId
      )
    ) {
      return [`${refId} has a frame without the expected refId`];
    }
    return [];
  });
  if (problems.length > 0) {
    throw new ToolFailure(
      `The query failed in a test run: ${problems.join('; ')}. It has to give numbers. Correct it and make the call again.`
    );
  }
  const { frames } = readAnswer(parseResult, results.C, 'the result of the test run');
  const values = frames.flatMap(({ data: columns }) => columns.values.flat());
  const fitting = values.filter((value) => value !== 0 && value !== null).length;
  return values.length === 0
    ? 'A test run found no data, so check the query: the rule would report that there is no data.'
    : `In a test run the condition was true for ${fitting} of ${values.length} series.`;
}
