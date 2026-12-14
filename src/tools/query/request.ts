import { dataFrameFromJSON, rangeUtil, type DataFrame, type DataFrameJSON } from '@grafana/data';

import type { PanelQuery } from '../../contracts';
import { isObject } from '../../contracts/parse';
import { withoutAddresses } from '../alerting/contactPoints';
import { GrafanaError, type DataSource, type GrafanaClient } from './grafana';
import { quoted } from './text';
import type { ResolvedRange } from './timeRange';

const DEADLINE_MS = 60_000;

/** Most points of one series in an answer. The usual step gives between 100 and 300. */
export const MAX_POINTS = 1000;

/** A frame is one series or one table. Reading more of them blocks the page for seconds. */
const MAX_FRAMES = 2000;

/** The message tells the model what went wrong and how to repair it. */
export class ToolFailure extends Error {
  constructor(
    message: string,
    /** The request was sent, and no answer says whether it took effect. */
    readonly outcomeUnknown = false
  ) {
    super(message);
  }
}

/** Runs one request under the deadline. An abort rejects with the reason of `signal`, the rest with a ToolFailure. */
export async function send(
  request: (signal: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
  resourceSource?: DataSource
): Promise<unknown> {
  if (signal.aborted) {
    throw signal.reason;
  }
  const controller = new AbortController();
  const stop = () => controller.abort(signal.reason);
  signal.addEventListener('abort', stop);
  const timer = setTimeout(
    () =>
      controller.abort(
        new ToolFailure(`No answer within ${DEADLINE_MS / 1000} s. Use a shorter time range or a narrower query.`, true)
      ),
    DEADLINE_MS
  );
  try {
    return await Promise.race([
      request(controller.signal),
      // a client can be slow to notice the abort
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason));
      }),
    ]);
  } catch (error) {
    throw controller.signal.aborted ? controller.signal.reason : toFailure(error, resourceSource);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

function toFailure(error: unknown, resourceSource?: DataSource): ToolFailure {
  if (!(error instanceof GrafanaError)) {
    return new ToolFailure('The connection failed before an answer came back.', true);
  }
  const { status, body } = error;
  let detail = isObject(body) ? [body.message, body.error].find((text) => typeof text === 'string' && text) : body;
  // a Prometheus API error means Grafana reached the source, even when the status is 500
  if (resourceSource?.type === 'prometheus' && status === 500) {
    if (!isObject(body) || body.status !== 'error' || typeof body.error !== 'string' || !body.error.trim()) {
      return new ToolFailure(
        'The query failed (status 500). Check that Grafana can reach the Prometheus data source.',
        true
      );
    }
    detail = withoutAddresses(body.error);
  }
  // a gateway answers with a page
  const shown = typeof detail === 'string' && !detail.trimStart().startsWith('<') ? `: ${quoted(detail, 500)}` : '';
  const hint = status === 401 || status === 403 ? ' The user may not have the right to do this.' : '';
  // a timeout or a fault on the way says nothing about the request itself
  return new ToolFailure(
    `The request failed with status ${status}${shown}.${hint}`,
    status >= 500 || isTimeout(status)
  );
}

function isTimeout(status: unknown): boolean {
  return status === 408 || status === 499 || status === 504;
}

/** One part of a path. What cannot be a name there is refused, so no text can lead to another path. */
export function pathSegment(name: string): string {
  if (/^\.*$|[/\\%]/.test(name)) {
    throw new ToolFailure(`${quoted(name)} is not a valid name here.`);
  }
  return encodeURIComponent(name);
}

/** Asks a resource route of a data source. `path` is ours; a name from outside in it went through `pathSegment`. */
export async function getResource(
  grafana: GrafanaClient,
  source: DataSource,
  path: string,
  parameters: Record<string, string | undefined>,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  const given = Object.entries(parameters).filter((entry): entry is [string, string] => Boolean(entry[1]));
  const url = `/api/datasources/uid/${pathSegment(source.uid)}/resources/${path}?${new URLSearchParams(given)}`;
  const answer = await send((deadline) => grafana.get(url, deadline), signal, source);
  if (!isObject(answer)) {
    throw new ToolFailure('The data source sent an answer that is not JSON.');
  }
  return answer;
}

/** `GET` for Grafana itself. */
export function getJson(grafana: GrafanaClient, path: string, signal: AbortSignal): Promise<unknown> {
  return send((deadline) => grafana.get(path, deadline), signal);
}

/** The fields that limit the number of points. */
export function pointLimits({ fromMs, toMs }: ResolvedRange): { intervalMs: number; maxDataPoints: number } {
  return { intervalMs: Math.max(1000, rangeUtil.roundInterval((toMs - fromMs) / 200)), maxDataPoints: MAX_POINTS };
}

export type QueryAnswer =
  { ok: true; frames: DataFrame[] } | { ok: false; message: string; /** See ToolFailure. */ outcomeUnknown: boolean };

/**
 * Runs queries of any origin and gives an answer for each refId. It does not ask for approval: the caller decides
 * that with `queryRunsWithoutApproval` first. Rejects when there is no answer at all.
 */
export async function runQueries(
  grafana: GrafanaClient,
  queries: PanelQuery[],
  range: ResolvedRange,
  signal: AbortSignal
): Promise<Map<string, QueryAnswer>> {
  const body = {
    queries: queries.map((query) => ({ ...pointLimits(range), ...query })),
    from: String(range.fromMs),
    to: String(range.toMs),
  };
  const post = async (deadline: AbortSignal) => {
    try {
      return await grafana.post('/api/ds/query', body, deadline);
    } catch (error) {
      // a failed query gives an error status, with the answer of every query in the body
      if (error instanceof GrafanaError && isObject(error.body) && isObject(error.body.results)) {
        return error.body;
      }
      throw error;
    }
  };
  const answer = await send(post, signal);
  if (!isObject(answer) || !isObject(answer.results)) {
    throw new ToolFailure('The answer holds no query result.', true);
  }
  const { results } = answer;
  const total = Object.values(results).reduce<number>((sum, result) => sum + framesOf(result).length, 0);
  return new Map(
    queries.map(({ refId }) => [refId, readAnswer(Object.hasOwn(results, refId) && results[refId], total)])
  );
}

const framesOf = (result: unknown): unknown[] =>
  isObject(result) && Array.isArray(result.frames) ? result.frames : [];

/** `total` is the number of frames in the whole answer, because the page has to read all of them. */
function readAnswer(result: unknown, total: number): QueryAnswer {
  if (!isObject(result)) {
    return { ok: false, message: 'Grafana gave no result for this query.', outcomeUnknown: true };
  }
  if (result.error) {
    const message = `The query failed: ${quoted(String(result.error), 500)}.`;
    return { ok: false, message, outcomeUnknown: isTimeout(result.status) };
  }
  if (total > MAX_FRAMES) {
    const message =
      `The query ran, but its result is too large to read: ${total} series or tables, and the limit is ${MAX_FRAMES}. ` +
      'Aggregate, or add a filter.';
    return { ok: false, message, outcomeUnknown: false };
  }
  return {
    ok: true,
    frames: framesOf(result)
      .filter(isFrame)
      .map((frame) => dataFrameFromJSON(frame)),
  };
}

export function isFrame(value: unknown): value is DataFrameJSON {
  return isObject(value) && isObject(value.schema) && Array.isArray(value.schema.fields);
}

/** For one query. `hint` tells the model what to do about a query that failed. */
export async function runQuery(
  grafana: GrafanaClient,
  query: PanelQuery,
  range: ResolvedRange,
  signal: AbortSignal,
  hint: string
): Promise<DataFrame[]> {
  const answer = (await runQueries(grafana, [query], range, signal)).get(query.refId);
  if (!answer?.ok) {
    throw new ToolFailure(`${answer?.message} ${hint}`, answer?.outcomeUnknown);
  }
  return answer.frames;
}
