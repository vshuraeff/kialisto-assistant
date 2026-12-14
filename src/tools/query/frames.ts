import { FieldType, type DataFrame, type DataFrameJSON, type Field } from '@grafana/data';

import { isObject } from '../../contracts/parse';
import { isFrame } from './request';
import { canFit, fitLines, quoted, SourceText, type BoundedText } from './text';
import { isoTime } from './timeRange';

const SAMPLES = 5;
const MAX_TABLES = 5;
const MAX_NESTED_ROWS = 3;
const MAX_NOTICES = 3;
const MAX_STATISTICS = 5;
const NARROW = 'Ask for less, for example with a filter or an aggregation.';

interface DescribeOptions {
  maxChars: number;
  /** Lines that go before the data. */
  head?: string[];
  /** Stands for the data when there is none. */
  empty?: string;
  /** What the model can do when not everything fits. */
  narrow?: string;
  /** Print rows also when the data could be read as time series. */
  asTable?: boolean;
}

/**
 * Describes the data of a query as text for the model: series with their statistics, log lines, or rows. Text from the
 * source stands in JSON strings. The result never has more than `maxChars` characters, and `truncated` is true when
 * any part of the data is missing, also inside a cell.
 */
export function describeFrames(frames: DataFrame[], options: DescribeOptions): BoundedText {
  const { maxChars, head = [], empty = 'The result is empty.', narrow = NARROW, asTable = false } = options;
  const source = new SourceText();
  const start = [...head, ...noticeLines(frames, source)];
  const filled = frames.filter(({ length, fields }) => length > 0 && fields.length > 0);
  const logs = filled.filter(isLogFrame);
  const series = filled.filter((frame) => !asTable && !isLogFrame(frame) && isSeriesFrame(frame));
  const tables = filled.filter((frame) => !logs.includes(frame) && !series.includes(frame));

  const sections = [
    ...(series.length > 0 ? [(room: number) => describeSeries(series, room, narrow, source)] : []),
    ...(logs.length > 0 ? [(room: number) => describeLogs(logs.flatMap(readLogs), room, narrow, source)] : []),
    ...tables.slice(0, MAX_TABLES).map((frame) => (room: number) => describeTable(frame, room, narrow, source)),
  ];
  if (tables.length > MAX_TABLES) {
    source.truncated = true;
    start.push(`${tables.length - MAX_TABLES} more tables are not shown.`);
  }
  if (sections.length === 0) {
    start.push(empty);
  }

  const parts = [fitLines(start, [], maxChars, () => '')];
  for (const [index, describe] of sections.entries()) {
    const used = parts.reduce((sum, { text }) => sum + text.length + 1, 0);
    parts.push(describe(Math.max(0, Math.floor((maxChars - used) / (sections.length - index)) - 1)));
  }
  const text = parts
    .map((part) => part.text)
    .filter(Boolean)
    .join('\n');
  return source.finish({ text, truncated: parts.some(({ truncated }) => truncated) });
}

const NOTICE_LEVELS = ['Error', 'Warning', 'Notice'] as const;

/** Notices of the source, for example about a result that it cut. An error or a warning comes before the others. */
function noticeLines(frames: DataFrame[], source: SourceText): string[] {
  // a text that comes with two severities counts once, with the higher one
  const levels = new Map<string, number>();
  for (const { severity, text } of frames.flatMap(({ meta }) => meta?.notices ?? [])) {
    const level = severity === 'error' ? 0 : severity === 'warning' ? 1 : 2;
    levels.set(text, Math.min(levels.get(text) ?? level, level));
  }
  const notices = [...levels].sort(([, a], [, b]) => a - b);
  const lines = notices
    .slice(0, MAX_NOTICES)
    .map(([text, level]) => `${NOTICE_LEVELS[level]} of the data source: ${source.quoted(text)}`);
  if (notices.length > MAX_NOTICES) {
    source.truncated = true;
    lines.push(`${notices.length - MAX_NOTICES} more notices are not shown.`);
  }
  return lines;
}

/** One object for each row, by field name. */
export function frameRows({ fields, length }: DataFrame): Array<Record<string, unknown>> {
  return Array.from({ length }, (_, row) => Object.fromEntries(fields.map(({ name, values }) => [name, values[row]])));
}

// ---- series

interface Series {
  title: string;
  times: number[];
  values: unknown[];
}

const isTime = ({ type }: Field) => type === FieldType.time;
const isNumber = ({ type }: Field) => type === FieldType.number;

export function isSeriesFrame({ fields }: DataFrame): boolean {
  return (
    fields.length > 1 && fields.filter(isTime).length === 1 && fields.every((field) => isTime(field) || isNumber(field))
  );
}

function readSeries({ fields }: DataFrame, source: SourceText): Series[] {
  const times = fields.find(isTime)?.values ?? [];
  return fields.filter(isNumber).map((field) => ({ title: fieldTitle(field, source), times, values: field.values }));
}

function fieldTitle({ name, labels = {} }: Field, source: SourceText): string {
  const { __name__: metric, ...others } = labels;
  // Value is the name that Grafana gives to a result without one
  const title = metric ?? (name === 'Value' && Object.keys(labels).length > 0 ? '' : name);
  return (title && source.name(title)) + (Object.keys(others).length > 0 ? source.labels(others) : '');
}

interface Summary {
  title: string;
  max: number;
  text: string;
  /** Empty when there are no times, or when one value says it all. */
  samples: string;
}

function summarize({ title, times, values }: Series): Summary {
  const points = values
    .map((value, index) => ({ time: times[index], value }))
    .filter(({ value }) => value !== null && value !== undefined)
    .map(({ time, value }) => ({ time, value: Number(value) }));
  const known = points.map(({ value }) => value).filter((value) => !Number.isNaN(value));
  const [min, max, sum] = known.reduce(
    ([low, high, total], value) => [Math.min(low, value), Math.max(high, value), total + value],
    [Infinity, -Infinity, 0]
  );
  const sample = ({ time, value }: (typeof points)[number]) => `${isoTime(time)}=${short(value)}`;
  const summary = (text: string, samples = '') => ({ title, max, text, samples });
  if (known.length === 0) {
    return summary(points.length > 0 ? 'only NaN' : 'no values');
  }
  if (points.length === 1) {
    return summary(`= ${short(points[0].value)}${times.length > 0 ? ` at ${isoTime(points[0].time)}` : ''}`);
  }
  if (min === max && known.length === points.length) {
    return summary(`points=${points.length} all=${short(min)}`);
  }
  const statistics = [
    `points=${points.length}`,
    ...(known.length < points.length ? [`NaN=${points.length - known.length}`] : []),
    `min=${short(min)}`,
    `max=${short(max)}`,
    `avg=${short(sum / known.length)}`,
    `first=${short(points[0].value)}`,
    `last=${short(points[points.length - 1].value)}`,
  ];
  const count = Math.min(SAMPLES, points.length);
  const picked = Array.from(
    { length: times.length > 0 ? count : 0 },
    (_, index) => points[Math.round((index * (points.length - 1)) / (count - 1))]
  );
  return summary(statistics.join(' '), picked.length > 0 ? ` samples: ${picked.map(sample).join(', ')}` : '');
}

function short(value: number): string {
  return String(Number.isInteger(value) ? value : Number(value.toPrecision(6)));
}

function describeSeries(frames: DataFrame[], maxChars: number, narrow: string, source: SourceText): BoundedText {
  const series = frames.flatMap((frame) => readSeries(frame, source));
  const summaries = series.map(summarize);
  const head = [`${series.length} series.`];
  const line = ({ title, text }: Summary) => `${title} ${text}`;
  const leftOut = (shown: number) =>
    `Only the ${shown} series with the largest maximum are shown, ${series.length - shown} are left out. ${narrow}`;

  const detailed = fitLines(
    head,
    summaries.map((summary) => line(summary) + summary.samples),
    maxChars,
    leftOut
  );
  if (!detailed.truncated) {
    return detailed;
  }
  const plainHead = [`${head[0]} Their samples are left out.`];
  const plain = fitLines(plainHead, summaries.map(line), maxChars, leftOut);
  return plain.truncated
    ? fitLines(
        plainHead,
        [...summaries].sort((a, b) => Number(a.max < b.max) - Number(a.max > b.max)).map(line),
        maxChars,
        leftOut
      )
    : { ...plain, truncated: true };
}

// ---- logs

interface LogLine {
  time: number;
  line: string;
  labels: Record<string, unknown>;
}

export function isLogFrame({ fields, meta }: DataFrame): boolean {
  return (
    (meta?.custom?.frameType === 'LabeledTimeValues' || meta?.type === 'log-lines') &&
    fields.some(isTime) &&
    fields.some(({ type }) => type === FieldType.string)
  );
}

function readLogs(frame: DataFrame): LogLine[] {
  const times = frame.fields.find(isTime)?.values ?? [];
  const lines = frame.fields.find(({ type }) => type === FieldType.string)?.values ?? [];
  const labels = frame.fields.find(({ name }) => name === 'labels')?.values ?? [];
  return lines.map((line, index) => ({
    time: times[index],
    line: String(line),
    labels: isObject(labels[index]) ? labels[index] : {},
  }));
}

function describeLogs(logs: LogLine[], maxChars: number, narrow: string, source: SourceText): BoundedText {
  const newest = [...logs].sort((a, b) => b.time - a.time);
  const isCommon = ([name, value]: [string, unknown]) => newest.every(({ labels }) => labels[name] === value);
  const common = Object.fromEntries(Object.entries(newest[0].labels).filter(isCommon));
  const items = canFit(newest, maxChars).map(({ time, line, labels }) => {
    const own = Object.entries(labels).filter(([name]) => !Object.hasOwn(common, name));
    const ownText = own.length > 0 ? [source.labels(Object.fromEntries(own))] : [];
    return [isoTime(time), ...ownText, source.quoted(line, 500)].join(' ');
  });
  const head = [
    `${logs.length} log lines, newest first: time, labels that differ, line.`,
    ...(Object.keys(common).length > 0 ? [`Labels of every line: ${source.labels(common)}`] : []),
  ];
  return fitLines(
    head,
    items,
    maxChars,
    (shown) => `Only the newest ${shown} are shown, ${logs.length - shown} are left out. ${narrow}`
  );
}

// ---- tables

/** One value as JSON. */
function cell(value: unknown, field: Field, source: SourceText): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (isTime(field) && typeof value === 'number') {
    return quoted(isoTime(value));
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return quoted(String(value));
    }
    // JSON has already rounded such a number, so it must not pass for an exact id
    return Number.isInteger(value) && !Number.isSafeInteger(value) ? quoted(`about ${value}`) : String(value);
  }
  if (typeof value === 'string') {
    return source.quoted(value);
  }
  const isNested = Array.isArray(value) && value.length > 0 && value.every(isFrame);
  return source.json(isNested ? value.flatMap((frame) => nestedRows(frame, source)) : value);
}

/** The matched spans of a trace arrive as a table inside a cell. */
function nestedRows({ schema, data }: DataFrameJSON, source: SourceText): unknown[] {
  const fields = schema?.fields ?? [];
  const values = data?.values ?? [];
  const read = (column: number, row: number) =>
    fields[column].type === FieldType.time ? isoTime(Number(values[column][row])) : values[column][row];
  const { length } = values[0] ?? [];
  const rows = Array.from({ length: Math.min(length, MAX_NESTED_ROWS) }, (_, row) =>
    Object.fromEntries(
      fields
        .map((field, column) => [columnTitle(field), read(column, row)])
        .filter(([title, value]) => title !== 'traceIdHidden' && value !== '' && value !== null)
    )
  );
  if (length <= MAX_NESTED_ROWS) {
    return rows;
  }
  source.truncated = true;
  // before the rows, because a long cell loses its end
  return [`first ${MAX_NESTED_ROWS} of ${length} rows`, ...rows];
}

/** The name with its unit, as in "duration (ms)". */
function columnTitle({ name, config }: Pick<Field, 'name'> & { config?: Field['config'] }): string {
  return config?.unit && config.unit !== 'string' ? `${name} (${config.unit})` : name;
}

function describeTable(
  { fields, length }: DataFrame,
  maxChars: number,
  narrow: string,
  source: SourceText
): BoundedText {
  const rows = Array.from(
    // a row takes at least three characters, so the rest of a huge answer cannot fit
    { length: Math.min(length, Math.ceil(maxChars / 3)) },
    (_, row) => `[${fields.map((field) => cell(field.values[row], field, source)).join(',')}]`
  );
  const titles = fields.map((field) =>
    source.quoted(Object.keys(field.labels ?? {}).length > 0 ? fieldTitle(field, source) : columnTitle(field), 100)
  );
  const head = [`${length} rows. Columns: [${titles.join(',')}]`];
  const complete = fitLines(head, rows, maxChars, () => '');
  if (!complete.truncated) {
    return complete;
  }
  // the rows that are left out still count in the statistics
  const numbers = fields.filter(isNumber);
  const statistics = numbers.slice(0, MAX_STATISTICS).map((field) => {
    const { title, text } = summarize({ title: quoted(field.name, 60), times: [], values: field.values });
    return `All ${length} rows, column ${title}: ${text}`;
  });
  if (numbers.length > MAX_STATISTICS) {
    statistics.push(`${numbers.length - MAX_STATISTICS} more number columns have no statistics here.`);
  }
  return fitLines(
    [...head, ...(length > 1 ? statistics : [])],
    rows,
    maxChars,
    (shown) => `Only the first ${shown} rows are shown, ${length - shown} are left out. ${narrow}`
  );
}
