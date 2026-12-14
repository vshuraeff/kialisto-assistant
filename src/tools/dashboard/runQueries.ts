import { LoadingState, type DataFrame, type DataQueryError, type PanelData } from '@grafana/data';

import { ToolFailure, type SqlMarkPolicy } from '../query';
import { DEADLINE_TEXT, withDeadline } from './deadline';
import { dispatchPanelQueries, type QueryRuntime, type RunRequest } from './panelDispatch';

export { defaultQueryRuntime, NothingRan, openSource, type QueryRuntime, type RunRequest } from './panelDispatch';
export type SqlMarks = SqlMarkPolicy;

export interface QueryFailure {
  /** Undefined when Grafana does not say which query failed. */
  refId?: string;
  /** Text of the data source, as it came. */
  message: string;
}

export interface RunResult {
  frames: DataFrame[];
  /** The other queries can still have data. */
  errors: QueryFailure[];
  /** The source was still sending when the deadline came. */
  isPartial: boolean;
}

/** Reading more frames blocks the page for seconds. */
const MAX_FRAMES = 2000;

export async function runPanelQueries(
  runtime: QueryRuntime,
  marks: SqlMarks,
  request: RunRequest,
  signal: AbortSignal
): Promise<RunResult> {
  const { endsAt } = request;
  const reading = new AbortController();
  let last: PanelData | undefined;
  let errors: QueryFailure[] = [];
  const isPartial = await withDeadline<boolean>(
    (deadline) =>
      new Promise((resolve, reject) => {
        dispatchPanelQueries(runtime, marks, request, AbortSignal.any([deadline, reading.signal]), {
          next: (packet) => {
            last = packet;
            errors = withFailures(errors, packet);
            // after an error grafana says Error for each packet until the stream ends, and more data can still come
            if (packet.state === LoadingState.Done) {
              resolve(false);
            }
          },
          error: () => reject(new ToolFailure('The queries failed, and Grafana did not say why.')),
          complete: () =>
            hasAnswer() || last?.state === LoadingState.Streaming
              ? resolve(false)
              : reject(new ToolFailure('The queries ended without an answer of the data source.')),
        }).catch(reject);
      }),
    signal,
    () => (hasAnswer() || endsAt !== undefined ? true : new ToolFailure(`${DEADLINE_TEXT} Use a shorter time range.`)),
    endsAt === undefined ? undefined : Math.max(0, endsAt - Date.now())
  ).finally(() => reading.abort());
  return { frames: requireReadable(last?.series ?? []), errors, isPartial };

  function hasAnswer(): boolean {
    return errors.length > 0 || (last !== undefined && last.series.length > 0);
  }
}

export function requireReadable(frames: DataFrame[]): DataFrame[] {
  if (frames.length > MAX_FRAMES) {
    throw new ToolFailure(
      `The data is too large to read: ${frames.length} series or tables, and the limit is ${MAX_FRAMES}.`
    );
  }
  return frames;
}

export const NO_REASON = 'no reason given';

/** The failures so far and some more, each once. */
export function addFailures(known: QueryFailure[], more: QueryFailure[]): QueryFailure[] {
  const all = [...known];
  for (const failure of more) {
    // the single one can repeat another without its refId
    const isKnown = ({ refId, message }: QueryFailure) =>
      message === failure.message && (failure.refId === undefined || failure.refId === refId);
    if (!all.some(isKnown)) {
      all.push(failure);
    }
  }
  return all;
}

/** The failures so far and those of one more packet, each once. */
function withFailures(known: QueryFailure[], packet: PanelData): QueryFailure[] {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- for a source that throws, Grafana still sets only this one
  const { state, error, errors = [] } = packet;
  const all = addFailures(known, [...errors, ...(error ? [error] : [])].map(readFailure));
  return all.length === 0 && state === LoadingState.Error ? [{ message: NO_REASON }] : all;
}

const readFailure = ({ refId, message, data }: DataQueryError): QueryFailure => ({
  ...(refId && { refId }),
  message: message || data?.message || data?.error || NO_REASON,
});
