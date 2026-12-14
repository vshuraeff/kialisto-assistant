import { FieldType, type DataFrame } from '@grafana/data';

import { isObject } from '../../contracts/parse';
import { frameRows } from './frames';

type Span = Record<string, unknown>;

const STATUS_ERROR = 2;

/** The spans of one trace with the columns that explain it: spans with an error first, then the longest. */
export function spanTable(frame: DataFrame): DataFrame {
  const spans = frameRows(frame);
  const failed = (span: Span) => span.statusCode === STATUS_ERROR;
  const start = spans.reduce((first, { startTime }) => Math.min(first, Number(startTime)), Infinity);
  spans.sort((a, b) => Number(failed(b)) - Number(failed(a)) || Number(b.duration) - Number(a.duration));
  const columns: Record<string, (span: Span) => unknown> = {
    span: ({ spanID }) => spanID,
    parent: ({ parentSpanID }) => parentSpanID,
    service: ({ serviceName }) => serviceName,
    operation: ({ operationName }) => operationName,
    start_ms: ({ startTime }) => Math.round(Number(startTime) - start),
    duration_ms: ({ duration }) => duration,
    error: (span) => (failed(span) ? span.statusMessage || true : false),
    attributes: ({ tags }) =>
      Object.fromEntries((Array.isArray(tags) ? tags : []).filter(isObject).map(({ key, value }) => [key, value])),
  };
  return {
    ...frame,
    fields: Object.entries(columns).map(([name, read]) => ({
      name,
      type: FieldType.other,
      config: {},
      values: spans.map(read),
    })),
  };
}
