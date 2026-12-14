import { ToolFailure } from '../query/request';
import { quoted } from '../query/text';

const UNITS: Array<[unit: string, seconds: number]> = [
  ['d', 86_400],
  ['h', 3600],
  ['m', 60],
  ['s', 1],
];

/** Undefined for what is not a whole number of seconds in the notation of Grafana, such as 1h30m. */
export function toSeconds(text: unknown): number | undefined {
  if (typeof text !== 'string' || !/^(?:\d{1,9}[wdhms])+$/.test(text)) {
    return undefined;
  }
  return Array.from(text.matchAll(/(\d+)([wdhms])/g)).reduce(
    (sum, [, count, unit]) => sum + Number(count) * (unit === 'w' ? 7 * 86_400 : (new Map(UNITS).get(unit) ?? 0)),
    0
  );
}

/** Grafana writes 1m as 1m0s, and 90s as 1m30s. This gives one text for equal durations. */
export function normalDuration(text: unknown): string {
  const seconds = toSeconds(text);
  if (seconds === undefined) {
    return typeof text === 'string' ? text : JSON.stringify(text ?? null);
  }
  let rest = seconds;
  const parts = UNITS.map(([unit, size]) => {
    const count = Math.floor(rest / size);
    rest -= count * size;
    return count > 0 ? `${count}${unit}` : '';
  });
  return parts.join('') || '0s';
}

export function readDuration(field: string, text: string, minSeconds: number): string {
  const written = text.trim() === '0' ? '0s' : text.trim();
  const seconds = toSeconds(written);
  if (seconds === undefined || seconds < minSeconds) {
    throw new ToolFailure(
      `${field} is not a duration of ${minSeconds}s or longer: ${quoted(text, 60)}. Use a value such as 30s, 5m or 1h30m.`
    );
  }
  return normalDuration(written);
}
