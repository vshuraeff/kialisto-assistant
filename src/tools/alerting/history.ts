import { dataFrameFromJSON } from '@grafana/data';

import { arrayOf, jsonObject, object, string, type Parser } from '../../contracts/parse';
import { frameRows } from '../query/frames';
import { getJson, isFrame, ToolFailure } from '../query/request';
import { isoTime, type ResolvedRange } from '../query/timeRange';
import type { SourceText } from '../query/text';
import { list, number, readAnswer, readItems } from './answers';
import type { AlertingClient } from './client';

/** One change of state of one alert. */
interface StateChange {
  timeMs: number;
  from: string;
  to: string;
  /** The alert and its values, in the words of the store that Grafana uses. */
  details: string;
}

export const MAX_CHANGES = 1000;

const parseData = object<{ data: { values: unknown[][] } }>({
  data: object<{ values: unknown[][] }>({ values: arrayOf(list) }),
});

/** Newest first. `unreadable` counts the changes in a form that is not known. */
export async function listStateChanges(
  client: AlertingClient,
  ruleUid: string,
  { fromMs, toMs }: ResolvedRange,
  signal: AbortSignal
): Promise<{ changes: StateChange[]; unreadable: number }> {
  const parameters = new URLSearchParams({
    ruleUID: ruleUid,
    from: String(Math.floor(fromMs / 1000)),
    to: String(Math.ceil(toMs / 1000)),
    limit: String(MAX_CHANGES),
  });
  const answer = await getJson(client, `/api/v1/rules/history?${parameters}`, signal);
  const { values } = readAnswer(parseData, answer, 'the history').data;
  if (!isFrame(answer) || values.length !== answer.schema?.fields.length) {
    throw new ToolFailure('Grafana sent the history in a form that this tool does not know.');
  }
  const { known, unreadable } = readItems(parseChange, frameRows(dataFrameFromJSON(answer)));
  return { changes: known.sort((a, b) => b.timeMs - a.timeMs), unreadable };
}

interface LokiLine {
  previous: string;
  current: string;
}

const parseLine = object<LokiLine>({ previous: string, current: string });
const parseRow = object<{ text: string; prev: string; next: string }>({ text: string, prev: string, next: string });

const parseChange: Parser<StateChange> = (value, path) => {
  const { time, line, ...row } = jsonObject(value, path);
  const stored = number(time, path);
  // the annotation store counts microseconds
  const timeMs = stored > 1e14 ? Math.floor(stored / 1000) : stored;
  if (line !== undefined) {
    const { previous, current } = parseLine(line, path);
    const { labels, values, error } = jsonObject(line, path);
    return { timeMs, from: previous, to: current, details: JSON.stringify({ labels, values, error }) };
  }
  const { text, prev, next } = parseRow(row, path);
  return { timeMs, from: prev, to: next, details: text };
};

export function changeLine({ timeMs, from, to, details }: StateChange, text: SourceText): string {
  return `${isoTime(timeMs)} ${text.quoted(from, 60)} to ${text.quoted(to, 60)}: ${text.quoted(details)}`;
}
