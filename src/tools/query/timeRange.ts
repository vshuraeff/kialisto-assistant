import { dateMath } from '@grafana/data';

import type { TimeRange } from '../../contracts';
import { ToolFailure } from './request';
import { quoted } from './text';

/** Both ends in milliseconds since 1970. */
export interface ResolvedRange {
  fromMs: number;
  toMs: number;
}

export interface TimeArguments {
  from?: string;
  to?: string;
}

export const TIME_PARAMETERS = {
  from: {
    type: 'string',
    description:
      'Start, for example now-1h or 2026-01-31T08:00:00Z. Leave out to use the time range of the user, never send an empty text.',
  },
  to: {
    type: 'string',
    description: 'End, for example now. Leave out to use the time range of the user, never send an empty text.',
  },
};

/** Resolves the range once, so that the request and the panel use the same two moments. */
export function resolveTimeRange({ from, to }: TimeArguments, fallback: TimeRange): ResolvedRange {
  const now = Date.now();
  const fromMs = parseTime('from', from ?? fallback.from, now, false);
  const toMs = parseTime('to', to ?? fallback.to, now, true);
  if (fromMs >= toMs) {
    throw new ToolFailure(
      `The time range is empty: it starts at ${isoTime(fromMs)} and ends at ${isoTime(toMs)}. Send both from and to.`
    );
  }
  return { fromMs, toMs };
}

export function parseTime(field: string, text: string, now: number, roundUp: boolean): number {
  const ms = toMilliseconds(text.trim(), now, roundUp);
  // the largest moment that Date can hold
  if (ms === undefined || !(ms >= 0 && ms <= 8.64e15)) {
    throw new ToolFailure(
      `${field} is not a time: ${quoted(text, 60)}. Leave it out to use the time range of the user, or send now, now-6h, now/d, 2026-01-31T08:00:00Z or milliseconds since 1970.`
    );
  }
  return ms;
}

function toMilliseconds(text: string, now: number, roundUp: boolean): number | undefined {
  // shorter numbers are seconds or a year. reading them as milliseconds gives a moment in 1970
  if (/^\d{12,}$/.test(text)) {
    return Number(text);
  }
  if (/^now([-+/]|$)/.test(text)) {
    const moment = dateMath.toDateTime(text, { roundUp, now });
    return moment?.isValid() ? moment.valueOf() : undefined;
  }
  const match = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)(Z|[+-]\d\d:\d\d)?)?$/i.exec(text);
  // without a zone it is UTC, like every time that the tools print
  return match ? Date.parse(`${match[1]}T${match[2] ?? '00:00'}${match[3] ?? 'Z'}`) : undefined;
}

/** `2026-01-31T08:00:00Z`, with milliseconds only when there are some. A database can hold years that Date cannot. */
export function isoTime(ms: number): string {
  const date = new Date(ms);
  // a source can send a text in place of the number
  return Number.isNaN(date.getTime()) ? String(Number(ms)) : date.toISOString().replace('.000Z', 'Z');
}

export function rangeText({ fromMs, toMs }: ResolvedRange): string {
  return `${isoTime(fromMs)} to ${isoTime(toMs)}`;
}

/** For a panel and for the request: absolute, so that both cover the same data. */
export function absoluteRange({ fromMs, toMs }: ResolvedRange): TimeRange {
  return { from: String(fromMs), to: String(toMs) };
}
