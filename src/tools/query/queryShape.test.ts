import { expect, test } from 'bun:test';
import { findPromqlUnit } from './promqlUnit';
import { seriesShape, valueKind } from './queryShape';

// https://prometheus.io/docs/prometheus/latest/querying/operators/#aggregation-operators: topk, bottomk, limitk and
// limit_ratio return input samples "including the original labels", and "by and without are only used to bucket the
// input vector". count_values gives each series "an additional label".
test.each([
  ['sum by (job) (rate(x[5m]))', ['job']],
  ['sum(rate(x[5m])) by (job, instance)', ['job', 'instance']],
  ['(avg by (job) (up))', ['job']],
  ['quantile by (job) (0.9, up)', ['job']],
  ['count by (job) (up) * 100', ['job']],
  ['-max by (job) (up)', ['job']],
  ['-(sum by (job) (up))', ['job']],
  ['sum by (job) (rate(a[5m])) / sum by (job) (rate(b[5m]))', ['job']],
  ['sum by (job, env) (a) - sum by (env, job) (b)', ['job', 'env']],
  ['sum by (level) (count_over_time({app="a"} |= "x" [5m]))', ['level']],
  ['avg_over_time({app="a"} | unwrap latency [5m]) by (path)', ['path']],
])('%s gives one series for each value of its grouping', (query, labels) => {
  expect(seriesShape(query)).toEqual({ kind: 'grouped', labels });
});

test.each([
  'sum(up)',
  'quantile(0.9, up)',
  'sum by () (up)',
  'sum(rate(bad_total[5m])) / sum(rate(all_total[5m]))',
  'count(up) > 3',
  '42',
])('%s gives at most one series', (query) => {
  expect(seriesShape(query)).toEqual({ kind: 'single' });
});

test.each([
  ['topk by (job) (3, up)'],
  ['bottomk by (job) (3, up)'],
  ['limitk by (job) (3, up)'],
  ['limit_ratio by (job) (0.5, up)'],
  ['count_values by (job) ("value", up)'],
  ['label_replace(sum by (job) (up), "x", "$1", "job", "(.*)")'],
  ['label_join(sum by (job) (up), "x", ",", "job")'],
  ['sum without (instance) (up)'],
  ['sum by (job) (a) / on (job) group_left sum by (job) (b)'],
  ['sum by (job) (a) / ignoring (env) sum by (job) (b)'],
  ['sum by (job) (a) / sum by (instance) (b)'],
  ['sum by (job) (up) or up'],
  ['sum by (job) (a) / sum(b)'],
  ['sum(a) / sum(b) by (job)'],
  ['up'],
  ['rate(x[5m])'],
  ['quantile_over_time(0.9, x[5m])'],
  ['avg_over_time({app="a"} | unwrap latency [5m])'],
  ['topk by (app) (3, sum by (app, pod) (count_over_time({a="b"}[5m])))'],
  ['bottomk(3, count_over_time({a="b"}[5m]))'],
  ['{app="api"} |= "error"'],
  ['sum by (`a b`) (up)'],
  ['sum by (job) (up) offset 5m'],
  ['SELECT time, sum(value) FROM metrics GROUP BY time'],
  ['sum by (job (up)'],
  ['sum by (job) (a) / on (job b'],
  ['sum by (job) (a) / ignoring (job b'],
  ['sum by (job) (a) / on (job) group_left (env b'],
  ['sum by (job) (a) / on (job) group_right (env b'],
  [`sum by (job) (up)${' '.repeat(4000)}`],
])('%s gives series that its text does not name', (query) => {
  expect(seriesShape(query)).toEqual({ kind: 'open' });
});

test.each([
  ['sum(rate(x[5m]))', true],
  ['rate(x[5m])', true],
  ['sum by (job) (irate(x{a="b"}[5m]))', true],
  ['topk(3, rate(x[5m]))', true],
  ['deriv(temperature[10m])', true],
  ['rate(a[5m]) - rate(b[5m])', true],
  ['(rate(a[5m]) + rate(b[5m])) or rate(c[5m])', true],
  ['sum(rate(bad_total[5m])) / sum(rate(all_total[5m]))', false],
  ['rate(x[5m]) * 60', false],
  ['60 * rate(x[5m])', false],
  ['rate(a[5m]) - 1', false],
  ['rate(a[5m]) > bool rate(b[5m])', false],
  ['increase(x[1h])', false],
  ['count(rate(x[5m]))', false],
  ['label_replace(rate(x[5m]), "a", "b", "c", "d")', false],
  ['histogram_quantile(0.95, sum by (le) (rate(x_bucket[5m])))', false],
  ['rate(x[5m])[30m:1m]', false],
  ['SELECT rate(x) FROM t', false],
  ['rate(a[5m], b[5m])', false],
  ['sum(rate(x[5m]), rate(y[5m]))', false],
  ['rate(a[5m]) / on (job b', false],
  // a minus keeps the unit
  ['-rate(x[5m])', true],
  ['-(sum(rate(x[5m])))', true],
])('%s has values per second: %s', (query, isPerSecond) => {
  expect(valueKind(query).isPerSecond).toBe(isPerSecond);
});

test.each([
  ['histogram_quantile(0.95, sum by (le) (rate(x_bucket[5m])))', 0.95],
  ['(histogram_quantile(.5, rate(x_bucket[5m])))', 0.5],
  ['histogram_quantile(0.95, sum by (le) (rate(x_bucket[5m]))) / 1000', undefined],
  ['histogram_quantile(0.95, a) - histogram_quantile(0.95, b)', undefined],
  ['max(histogram_quantile(0.95, rate(x_bucket[5m])))', undefined],
  ['histogram_quantile(2, rate(x_bucket[5m]))', undefined],
  ['histogram_quantile(0.9, a, b)', undefined],
  ['histogram_quantile($q, rate(x_bucket[5m]))', undefined],
  // a negative fraction gives -Inf, and a minus before the function turns the percentile around
  ['histogram_quantile(-0.95, rate(x_bucket[5m]))', undefined],
  ['histogram_quantile(-(0.95), rate(x_bucket[5m]))', undefined],
  ['histogram_quantile((-0.5), rate(x_bucket[5m]))', undefined],
  ['histogram_quantile(+0.95, rate(x_bucket[5m]))', 0.95],
  ['-histogram_quantile(0.95, rate(x_bucket[5m]))', undefined],
  ['-(histogram_quantile(0.95, rate(x_bucket[5m])))', undefined],
])('%s is the quantile %s', (query, quantile) => {
  expect(valueKind(query).quantile).toBe(quantile);
});

test.each([
  'sum(rate(sent_bytes_total[5m])) / sum(rate(received_bytes_total[5m]))',
  'rate(sent_bytes_total[5m]) * 60',
  'rate(sent_bytes_total[5m]) - rate(received_bytes_total[5m])',
  'histogram_quantile(0.95, rate(duration_seconds_bucket[5m])) / 1000',
])('the unit of the live panel of %s comes from the whole query, so it has none', (query) => {
  expect(findPromqlUnit(query)).toBeUndefined();
});
