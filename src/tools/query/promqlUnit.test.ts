import { expect, test } from 'bun:test';
import { formattedValueToString, getValueFormat } from '@grafana/data';

import { findPromqlUnit } from './promqlUnit';

test.each([
  ['node_memory_MemFree_bytes', 'bytes'],
  [String.raw` process_resident_memory_bytes{job="a",x=~"}) / {",y!='\'}'} `, 'bytes'],
  ['http_response_size_bytes_sum', 'bytes'],
  ['process_cpu_seconds_total', 's'],
  ['cache_hit_ratio', 'percentunit'],
  ['sum(node_filesystem_size_bytes)', 'bytes'],
  ['sum by (job, env) (node_filesystem_size_bytes{a="b"})', 'bytes'],
  ['avg(node_filesystem_size_bytes) without (job)', 'bytes'],
  ['max(sum(node_filesystem_size_bytes) by (job))', 'bytes'],
  ['topk(5, sum by (job) (go_memstats_alloc_bytes))', 'bytes'],
  ['quantile(0.95, request_duration_seconds)', 's'],
  ['max_over_time(go_memstats_alloc_bytes{job="a"}[$__range])', 'bytes'],
  ['quantile_over_time(.9, request_duration_seconds[5m])', 's'],
  ['rate(network_receive_bytes_total[$__rate_interval])', 'binBps'],
  ['sum by (job) (\n  irate(network_receive_bytes_total{job="a"}[5m])\n)', 'binBps'],
  ['histogram_quantile(0.99, sum by (le) (rate(request_duration_seconds_bucket{a="b"}[5m])))', 's'],
  ['histogram_quantile(0.5, increase(response_size_bytes_bucket[1h]))', 'bytes'],
])('%s has the unit %s', (query, unit) => {
  expect(findPromqlUnit(query)).toBe<typeof unit>(unit);
});

test.each([
  ['memory_bytes', 270_000_000, '257 MiB'],
  ['rate(sent_bytes_total[5m])', 2048, '2 KiB/s'],
  ['uptime_seconds', 90, '1.50 mins'],
  ['hit_ratio', 0.25, '25%'],
])('Grafana knows the unit of %s', (query, value, text) => {
  expect(formattedValueToString(getValueFormat(findPromqlUnit(query))(value))).toBe(text);
});

test.each([
  // not a unit, or not certain
  'up',
  'http_requests_total',
  'disk_kilobytes',
  'request_duration_milliseconds',
  'bytes_received',
  'job:memory_bytes',
  'job:memory_bytes:sum',
  'process_start_time_seconds',
  'last_backup_timestamp_seconds',
  '{__name__="memory_bytes"}',
  // numbers of observations
  'request_duration_seconds_count',
  'response_size_bytes_bucket',
  'sum by (le) (rate(request_duration_seconds_bucket[5m]))',
  'histogram_quantile(0.9, request_duration_seconds)',
  // functions that change the unit, or are not known here
  'count(memory_bytes)',
  'count_over_time(memory_bytes[5m])',
  'present_over_time(memory_bytes[5m])',
  'stdvar_over_time(memory_bytes[5m])',
  'rate(process_cpu_seconds_total[5m])',
  'increase(network_receive_bytes_total[5m])',
  'deriv(memory_bytes[5m])',
  'sum(count(memory_bytes))',
  'label_replace(memory_bytes, "a", "$1", "b", "(.*)")',
  // arithmetic and more than one metric
  'memory_bytes / 1024',
  '1 - memory_bytes',
  'memory_free_bytes / memory_total_bytes',
  'sum(memory_free_bytes) / sum(memory_total_bytes)',
  'sum(rate(request_duration_seconds_sum[5m])) / sum(rate(request_duration_seconds_count[5m]))',
  'sum(memory_bytes) by (job) > 5',
  'sum(memory_bytes + disk_bytes)',
  'memory_bytes or disk_bytes',
  // forms that this reader does not know
  'memory_bytes offset 5m',
  'memory_bytes[5m]',
  'max_over_time(memory_bytes[1h:5m])',
  'max_over_time(rate(network_receive_bytes_total[5m])[1h:5m])',
  'memory_bytes # / 1024',
  'topk(memory_bytes)',
  'sum(memory_bytes',
  '',
  `sum(${') '.repeat(900)}`,
  `sum(memory_bytes)${' '.repeat(3000)}`,
])('%s has no unit', (query) => {
  expect(findPromqlUnit(query)).toBeUndefined();
});
