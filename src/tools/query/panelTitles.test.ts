import { expect, test } from 'bun:test';
import { logqlTitle, promqlTitle, traceqlTitle } from './panelTitles';

test.each([
  ['up', 'up'],
  ['sum by (job, instance) (rate(http_requests_total{path="/a b"}[5m] offset 1h))', 'http_requests_total'],
  ['histogram_quantile(0.99, sum(rate(req_seconds_bucket[5m])) by (le))', 'req_seconds_bucket'],
  ['a / on(job) group_left(team) b > bool 1e3 and c unless d', 'a, b, c, d'],
  ['label_replace(up, "dst", "$1", "src", "(.*)") # by hand', 'up'],
  ['topk(5, node:cpu:rate5m) or Inf', 'node:cpu:rate5m'],
  ['vector(1)', 'vector(1)'],
])('the title of the PromQL %j is %j', (query, title) => {
  expect(promqlTitle(query)).toBe(title);
});

test.each([
  ['{service_name="checkout", level="error"} |= "timeout"', 'service_name=checkout, level=error'],
  ['sum by (level) (count_over_time({app=~`api|web`, msg!="a}b"}[5m]))', 'app=~api|web, msg!=a}b'],
  ['count_over_time({}[5m])', 'count_over_time({}[5m])'],
])('the title of the LogQL %j is %j', (query, title) => {
  expect(logqlTitle(query)).toBe(title);
});

test.each([
  ['{}', 'Traces: all'],
  [' { status=error && duration>1s } ', 'Traces: status=error && duration>1s'],
  ['{a=1} && {b=2}', 'Traces: {a=1} && {b=2}'],
])('the title of the TraceQL %j is %j', (query, title) => {
  expect(traceqlTitle(query)).toBe(title);
});
