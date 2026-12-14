import { expect, test } from 'bun:test';
import { logqlTitle, promqlTitle, queryTitle, traceqlTitle } from './panelTitles';

test.each([undefined, '   '])('uses the fallback for %j', (title) => {
  expect(queryTitle(title, '{app="api"}', 'Logs')).toBe('Logs');
});

test.each([
  'Errors by service, env=prod',
  'Logs for {app="api"}',
  'Errors (by service) {app="api"}',
  'env=prod errors',
  'Targets {up}',
  `Example: 'rate(up{job="api"}[5m])'`,
])('keeps the human title %j', (title) => {
  expect(queryTitle(title, '{app="api"}', 'Logs')).toBe(title);
});

test.each(['service_name=~.+', 'app=api, env=prod', '{app="api"}', '{app="api", msg="a,b"}'])(
  'replaces a whole selector title %j',
  (title) => expect(queryTitle(title, '{job="other"}', 'Logs')).toBe('Logs')
);

test.each([
  [" up { job = 'api' } == 0 ", 'up{job="api"}==0'],
  ['sum ( rate ( x [5m] ) )', 'sum(rate(x[5m]))'],
  ['{app=`api`}  |=  "a + b"', '{app="api"} |= "a + b"'],
  ['up   offset\n1h', 'up offset 1h'],
  ['abcdef', 'abcdefghij'],
  ['up{job="api"}', 'sum(rate(up{job="api"}[5m])) by (job)'],
  ['up{job=~"api{2}"}', 'sum(rate(up{job=~"api{2}"}[5m])) by (job)'],
  ['>>{status=error}', '{resource.service.name="checkout"} >> {status=error}'],
])('replaces the copy %j of %j', (title, query) => {
  expect(queryTitle(title, query, 'Fallback')).toBe('Fallback');
});

test.each([
  ['abcde', 'abcdefghij'],
  ['rate(up[5m])', 'rate(other[5m])'],
  ['up==0', 'ready==0'],
  ['Error{code}', '{app="api"} |= "Error{code}"'],
  ['Error{status=error}', '{status=error} || {name="Error{status=error}"}'],
  ['up{}', 'sum(rate(up{}[5m])) by (job)'],
  ['"{app=api}"', '{job="api"} |= "{app=api}"'],
  ['up{job="api"}', 'sum(rate(up{job="web"}[5m])) by (job)'],
  ['{app="api"} |= "a + b"', '{app="api"} |= "a+b"'],
])('keeps %j for the query %j', (title, query) => {
  expect(queryTitle(title, query, 'Fallback')).toBe(title);
});

function checkTitle(query: string, fallback: string, expected: string) {
  expect(fallback).toBe(expected);
  expect(queryTitle(query, query, fallback)).toBe(expected);
  for (const title of ['Errors ({app="api"})', 'Errors (production) {app="api"} (last hour)']) {
    expect(queryTitle(title, query, fallback)).toBe(title);
  }
}

test.each([
  ['up', 'up'],
  ['up{job="api"} == 0', 'up'],
  ['up{job="api"} != 1', 'up'],
  ['node_load1{instance="x"} > 2', 'node_load1'],
  ['mem_bytes{job="x"} / 1024', 'mem_bytes'],
  ['up{job="api"} * 2', 'up'],
  ['up{job="api"} + 2', 'up'],
  ['up{job="api"} - 2', 'up'],
  ['up{job="api"} and ready', 'up, ready'],
  ['up{job="api"} or ready', 'up, ready'],
  ['up{job="api"} offset 1h', 'up'],
  ['up{job="api"} @ 1234', 'up'],
  ['(sum(rate(x{a="b"}[5m])))', 'x'],
  ['-up{job="api"}', 'up'],
  ['rate(http_requests_total[5m])', 'http_requests_total'],
  ['up[5m]', 'up'],
  ['histogram_quantile(0.99, sum(rate(x_bucket[5m])) by (le))', 'x_bucket'],
  ['up{job="api"}', 'up'],
  ['up{job="api"}[5m]', 'up'],
  ['sum(up{job="api"})', 'up'],
  ['rate(http_requests_total{job="api"}[5m])', 'http_requests_total'],
  ['sum by (job, instance) (rate(http_requests_total{path="/a b"}[5m] offset 1h))', 'http_requests_total'],
  ['histogram_quantile(0.99, sum(rate(req_seconds_bucket[5m])) by (le))', 'req_seconds_bucket'],
  ['a / on(job) group_left(team) b > bool 1e3 and c unless d', 'a, b, c, d'],
  ['label_replace(up, "dst", "$1", "src", "(.*)") # by hand', 'up'],
  ['topk(5, node:cpu:rate5m) or Inf', 'node:cpu:rate5m'],
  ['vector(1)', 'Prometheus metrics'],
  ['{job=~".+"}', 'Prometheus metrics'],
])('the title of the PromQL %j is %j', (query, title) => {
  checkTitle(query, promqlTitle(query), title);
});

test.each([
  ['{service_name="checkout", level="error"} |= "timeout"', 'Logs for checkout'],
  ['{app="api", msg="a,b"}', 'Logs for api'],
  ['{app="api"} |= "timeout"', 'Logs for api'],
  ['avg by (pod) (rate({app="api"}[5m]))', 'Log rate for api'],
  ['sum(rate({app="api"}[5m])) * 60', 'Log rate for api'],
  ['{service_name=~".+"}', 'Logs'],
  ['rate({job=`api`}[5m])', 'Log rate for api'],
  ['sum by (level) (count_over_time({app=~`api|web`, msg!="a}b"}[5m]))', 'Log count'],
  ['count_over_time({}[5m])', 'Log count'],
  ['{app="api"} |= "count_over_time("', 'Logs for api'],
  ['{msg=`x, app="api"`}', 'Logs'],
  ['rate({app="api"}[5m]) / rate({app="web"}[5m])', 'Logs'],
  ['count_over_time({app="api"}[5m]) > bool 0', 'Log count for api'],
])('the title of the LogQL %j is %j', (query, title) => {
  checkTitle(query, logqlTitle(query), title);
});

test.each([
  ['{}', 'All traces'],
  ['{a="x"} >> {b="y"}', 'Matching traces'],
  ['{a="x"} > {b="y"}', 'Matching traces'],
  ['{a="x"} ~ {b="y"}', 'Matching traces'],
  ['{status=error}', 'Traces with errors'],
  ['{resource.service.name="api" && status=error && duration>100ms}', 'Traces with errors'],
  ['{status=error} && {status=error && duration>1s}', 'Traces with errors'],
  ['{ status=error } || { duration>1s }', 'Matching traces'],
  ['{ status=error && duration>1s || name="api" }', 'Matching traces'],
  ['{ duration>1s && status=error }', 'Traces with errors'],
  ['{ status=error && name!="health" }', 'Traces with errors'],
  ['{ status=error } && { status=error && duration>1s }', 'Traces with errors'],
  ['{ status=error } && { duration>1s }', 'Matching traces'],
  ['{ name="a && status=error" }', 'Matching traces'],
  [' { status=error && duration>1s } ', 'Traces with errors'],
  ['{a=1} && {b=2}', 'Matching traces'],
])('the title of the TraceQL %j is %j', (query, title) => {
  checkTitle(query, traceqlTitle(query), title);
});
