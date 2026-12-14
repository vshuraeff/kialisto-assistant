import { afterEach, beforeEach, expect, test } from 'bun:test';
import { installClock, restoreClock } from '../../testClock';
import { resolveTimeRange } from './timeRange';

const NOW = Date.parse('2026-12-11T10:30:15.500Z');
const CONTEXT = { from: 'now-6h', to: 'now' };

beforeEach(() => {
  installClock({ now: NOW });
});
afterEach(() => {
  restoreClock();
});

const at = (text: string) => Date.parse(text);

test.each([
  [{}, NOW - 6 * 3_600_000, NOW],
  [{ from: 'now-1h' }, NOW - 3_600_000, NOW],
  [{ from: 'now/d', to: 'now/d' }, at('2026-12-11T00:00Z'), at('2026-12-11T23:59:59.999Z')],
  [{ from: '2026-12-11T08:00:00Z', to: '2026-12-11T10:00:00+01:00' }, at('2026-12-11T08:00Z'), at('2026-12-11T09:00Z')],
  [{ from: '2026-12-10', to: '2026-12-11 08:30' }, at('2026-12-10T00:00Z'), at('2026-12-11T08:30Z')],
  [{ from: '1796990000000', to: ' 1796993600000 ' }, 1_796_990_000_000, 1_796_993_600_000],
])('resolves %j', (args, fromMs, toMs) => {
  expect(resolveTimeRange(args, CONTEXT)).toEqual({ fromMs, toMs });
});

test('takes milliseconds from the context', () => {
  const context = { from: '1796990000000', to: '1796993600000' };
  expect(resolveTimeRange({}, context)).toEqual({ fromMs: 1_796_990_000_000, toMs: 1_796_993_600_000 });
});

test.each(['', 'yesterday', '1h', 'now-', 'now-1x', 'nowadays', '1796990000', '2026', '2026-13-45', '9'.repeat(20)])(
  'refuses %j as a time',
  (from) => {
    expect(() => resolveTimeRange({ from }, CONTEXT)).toThrow('from is not a time');
  }
);

test.each([[{ from: 'now', to: 'now' }], [{ to: 'now-7h' }]])('refuses the empty range %j', (args) => {
  expect(() => resolveTimeRange(args, CONTEXT)).toThrow('The time range is empty');
});

test('reports the start and end of a reversed range in the order given', () => {
  expect(() => resolveTimeRange({ from: '2026-01-02', to: '2026-01-01' }, CONTEXT)).toThrow(
    'starts at 2026-01-02T00:00:00Z and ends at 2026-01-01T00:00:00Z'
  );
});
