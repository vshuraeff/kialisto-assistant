import { describe, expect, test } from 'bun:test';
import {
  createTheme,
  FieldMatcherID,
  fieldMatchers,
  FieldType,
  getDisplayProcessor,
  toDataFrame,
  type ValueMapping,
} from '@grafana/data';

import { diffDashboards } from './diff';
import { readDashboard, type DashboardDocument } from './document';
import { applyEdits, createDashboard } from './edit';
import { getIn } from './json';
import { resolve, v2Sample } from './testDashboards';

// the settings of PanelLook that build on the data: names from labels, overrides, value mappings and links

const QUERY = [{ query: 'sum by (job) (up)' }];

function panelOf(look: object, visualization = 'timeseries') {
  const [panel] = createDashboard(
    { title: 'Test', panels: [{ title: 'Up', visualization, datasource: 'prom', queries: QUERY, ...look }] },
    resolve
  ).spec.panels as object[];
  return panel;
}

test('a new timeseries shows a legend table with mean, max and last, beside the chart when it fills the width', () => {
  // a lone panel fills the row
  expect(panelOf({})).toMatchObject({
    gridPos: { w: 24 },
    options: { legend: { displayMode: 'table', placement: 'right', calcs: ['mean', 'max', 'lastNotNull'] } },
  });
  expect(panelOf({ legend: 'bottom' })).toMatchObject({ options: { legend: { placement: 'bottom' } } });
  const half = { title: 'Up', visualization: 'timeseries', datasource: 'prom', queries: QUERY };
  const panels = createDashboard({ title: 'Test', panels: [half, half] }, resolve).spec.panels as object[];
  expect(panels).toMatchObject(
    [1, 2].map(() => ({ gridPos: { w: 12 }, options: { legend: { placement: 'bottom' } } }))
  );
});

test.each([
  ['the labels of the outermost aggregation', 'sum by (job, instance) (rate(x[5m]))', 'prom', '{{job}} {{instance}}'],
  ['the labels of a grouping at the end', 'sum(rate(x[5m])) by (le)', 'prom', '{{le}}'],
  ['the Auto legend of Prometheus without a grouping', 'rate(x[5m])', 'prom', '__auto'],
  ['the Auto legend for labels that a name cannot hold', 'sum by (`a b`) (x)', 'prom', '__auto'],
  ['the labels of a LogQL aggregation', 'sum by (level) (count_over_time({app="a"}[5m]))', 'loki', '{{level}}'],
  ['nothing for LogQL without a grouping', 'count_over_time({app="a"}[5m])', 'loki', undefined],
])('without a series name of the model, a dashboard series is named by %s', (_, query, datasource, legendFormat) => {
  const [panel] = createDashboard(
    { title: 'Test', panels: [{ title: 'Up', visualization: 'timeseries', datasource, queries: [{ query }] }] },
    resolve
  ).spec.panels as Array<{ targets: object[] }>;
  expect(panel.targets[0]).toEqual(
    legendFormat === undefined
      ? expect.not.objectContaining({ legendFormat: expect.anything() })
      : expect.objectContaining({ legendFormat })
  );
});

// constructs whose series are not one for each group of their grouping, see src/tools/query/queryShape.test.ts
test.each([
  ['prom', 'topk by (job) (3, up)'],
  ['prom', 'bottomk by (job) (3, up)'],
  ['prom', 'limitk by (job) (3, up)'],
  ['prom', 'limit_ratio by (job) (0.5, up)'],
  ['prom', 'count_values by (job) ("value", up)'],
  ['prom', 'label_replace(sum by (job) (up), "x", "$1", "job", "(.*)")'],
  ['prom', 'label_join(sum by (job) (up), "x", ",", "job")'],
  ['prom', 'sum without (instance) (up)'],
  ['prom', 'sum by (job) (a) / on (job) group_left sum by (job) (b)'],
  ['prom', 'sum by (job) (a) * ignoring (env) sum by (job) (b)'],
  ['prom', 'sum by (job) (rate(x[5m])) or rate(x[5m])'],
  ['prom', 'rate(x[5m])'],
  ['loki', 'topk by (app) (3, sum by (app, pod) (count_over_time({a="b"}[5m])))'],
  ['loki', 'bottomk by (app) (3, sum by (app, pod) (count_over_time({a="b"}[5m])))'],
])('a dashboard series of %s %s is not named by the grouping, nor is a line one group', (datasource, query) => {
  const [panel] = createDashboard(
    { title: 'Test', panels: [{ title: 'Top', visualization: 'timeseries', datasource, queries: [{ query }] }] },
    resolve
  ).spec.panels as Array<{ targets: object[]; description: string }>;
  expect(panel.targets[0]).toEqual(
    datasource === 'prom'
      ? expect.objectContaining({ legendFormat: '__auto' })
      : expect.not.objectContaining({ legendFormat: expect.anything() })
  );
  expect(panel.description).not.toMatch(/Each line/);
});

test.each([
  ['sum by (job) (rate(a[5m])) / sum by (job) (rate(b[5m]))', '{{job}}', 'Each line is one job.'],
  ['quantile by (job) (0.9, up)', '{{job}}', 'Each line is one job.'],
  ['sum by (job) (up) * 100', '{{job}}', 'Each line is one job.'],
  ['quantile(0.9, up)', '__auto', 'Shows the result of the query.'],
])('%s keeps one series for each group, named %s', (query, legendFormat, description) => {
  expect(panelOf({ queries: [{ query }] })).toMatchObject({ targets: [{ legendFormat }], description });
});

test.each([
  ['histogram_quantile(0.95, rate(x_bucket[5m]))', 'Values are percentile 95.'],
  ['histogram_quantile(-0.95, rate(x_bucket[5m]))', 'Shows the result of the query.'],
  ['-histogram_quantile(0.95, rate(x_bucket[5m]))', 'Shows the result of the query.'],
  ['-rate(x[5m])', 'Values are per second.'],
])('the description of %s is %s', (query, description) => {
  expect(panelOf({ queries: [{ query }] })).toMatchObject({ description });
});

test('a new query in update_panel gets a new series name when the old one came from a grouping it no longer has', () => {
  const document = createDashboard(
    { title: 'Test', panels: [{ title: 'Up', visualization: 'timeseries', datasource: 'prom', queries: QUERY }] },
    resolve
  );
  const legendAfter = (query: object) => {
    const changed = applyEdits(
      document,
      [{ action: 'update_panel', panel_id: 1, panel: { queries: [query] } }],
      resolve
    );
    const [panel] = readDashboard(changed).panels;
    return getIn(changed.spec, [...(panel?.path ?? []), 'targets', 0, 'legendFormat']);
  };
  expect(legendAfter({ ref_id: 'A', query: 'topk by (job) (3, up)' })).toBe('__auto');
  expect(legendAfter({ ref_id: 'A', query: 'max by (job) (up)' })).toBe('{{job}}');
  expect(legendAfter({ ref_id: 'A', query: 'topk by (job) (3, up)', series_name: '{{instance}}' })).toBe(
    '{{instance}}'
  );
  // a name of the user stays
  const named = applyEdits(
    document,
    [{ action: 'update_panel', panel_id: 1, panel: { queries: [{ ref_id: 'A', series_name: 'Job {{job}}' }] } }],
    resolve
  );
  const [panel] = readDashboard(named).panels;
  const renamed = applyEdits(
    named,
    [{ action: 'update_panel', panel_id: 1, panel: { queries: [{ ref_id: 'A', query: 'topk by (job) (3, up)' }] } }],
    resolve
  );
  expect(getIn(renamed.spec, [...(panel?.path ?? []), 'targets', 0, 'legendFormat'])).toBe('Job {{job}}');
});

test('the series name of the model wins, and a table keeps its labels as columns', () => {
  expect(panelOf({ queries: [{ query: 'sum by (job) (up)', series_name: 'Job {{job}}' }] })).toMatchObject({
    targets: [{ legendFormat: 'Job {{job}}' }],
  });
  expect(panelOf({}, 'table')).toMatchObject({
    targets: [expect.not.objectContaining({ legendFormat: expect.anything() })],
  });
});

test('a panel without a description of the model gets a plain one, and one of only spaces counts as none', () => {
  expect(panelOf({})).toMatchObject({ description: 'Each line is one job.' });
  expect(panelOf({ description: ' \n ' })).toMatchObject({ description: 'Each line is one job.' });
  expect(panelOf({ description: 'Targets that answer.' })).toMatchObject({ description: 'Targets that answer.' });
  const queries = [{ query: 'sum by (job) (rate(a[5m]))' }, { query: 'c' }];
  const [panel] = createDashboard(
    { title: 'Up', panels: [{ title: 'Up', visualization: 'stat', datasource: 'prom', queries }] },
    resolve
  ).spec.panels as object[];
  expect(panel).toMatchObject({ description: 'Shows the results of 2 queries.' });
});

test.each([
  [
    'sum by (handler) (rate(x[5m]))',
    'timeseries',
    'reqps',
    'Each line is one handler. Values are in requests/sec (rps).',
  ],
  ['sum by (handler) (rate(x[5m]))', 'timeseries', undefined, 'Each line is one handler. Values are per second.'],
  ['sum(rate(x[5m])) by (pod, job)', 'bargauge', undefined, 'Each bar is one pod and job. Values are per second.'],
  [
    'histogram_quantile(0.95, sum by (le) (rate(x[5m])))',
    'timeseries',
    's',
    'Values are percentile 95, in seconds (s).',
  ],
  ['sum by (job) (up)', 'piechart', 'short', 'Each slice is one job.'],
  ['rate(x[5m]) * 100', 'stat', 'suffix:req', 'Values are in req.'],
  // only what the whole expression proves
  ['sum(rate(bad_total[5m])) / sum(rate(all_total[5m]))', 'timeseries', undefined, 'Shows the result of the query.'],
  ['sum(rate(x[5m]))', 'stat', undefined, 'Values are per second.'],
  ['rate(x[5m]) * 60', 'timeseries', undefined, 'Shows the result of the query.'],
  ['rate(a[5m]) - rate(b[5m])', 'timeseries', undefined, 'Values are per second.'],
  ['histogram_quantile(0.9, rate(x_bucket[5m]))', 'timeseries', undefined, 'Values are percentile 90.'],
  ['histogram_quantile(0.9, rate(x_bucket[5m])) * 1000', 'timeseries', 'ms', 'Values are in milliseconds (ms).'],
  ['increase(x[1h])', 'stat', undefined, 'Shows the result of the query.'],
  ['up', 'stat', undefined, 'Shows the result of the query.'],
  ['{app="api"} |= "error"', 'logs', undefined, 'Shows the log lines that the query finds.'],
])('the plain description of %s in a %s with unit %s', (query, visualization, unit, description) => {
  const [panel] = createDashboard(
    {
      title: 'Test',
      panels: [{ title: 'Up', visualization, datasource: 'prom', queries: [{ query }], ...(unit && { unit }) }],
    },
    resolve
  ).spec.panels as object[];
  expect(panel).toMatchObject({ description });
});

test('legend values and a display name build on the labels of the series', () => {
  expect(
    panelOf({ legend_mode: 'list', legend_values: ['min', 'sum'], display_name: '${__field.labels.job}' })
  ).toMatchObject({
    options: { legend: { displayMode: 'list', calcs: ['min', 'sum'] } },
    fieldConfig: { defaults: { displayName: '${__field.labels.job}' } },
  });
});

test('overrides find series by name, regex or query, and hide a helper series everywhere', () => {
  const overrides = [
    { match: 'name', pattern: 'limit', draw: 'dashed', color: 'orange' },
    { match: 'query', pattern: 'B', hidden: true },
  ];
  expect(panelOf({ overrides })).toMatchObject({
    fieldConfig: {
      overrides: [
        {
          matcher: { id: 'byName', options: 'limit' },
          properties: [{ id: 'color' }, { id: 'custom.drawStyle' }, { id: 'custom.lineStyle' }],
        },
        {
          matcher: { id: 'byFrameRefID', options: 'B' },
          properties: [{ id: 'custom.hideFrom', value: { legend: true, tooltip: true, viz: true } }],
        },
      ],
    },
  });
});

test.each([
  [
    'a link that runs code',
    { links: [{ title: 'x', url: 'javascript:alert(1)' }] },
    'timeseries',
    /no path in Grafana/,
  ],
  [
    'a link to another host without a scheme',
    { links: [{ title: 'x', url: '//evil.example/a' }] },
    'timeseries',
    /no path in Grafana/,
  ],
  ['a link with a backslash', { links: [{ title: 'x', url: '/\\evil.example' }] }, 'timeseries', /no path in Grafana/],
  ...[
    'https://${__field.labels.host}/a',
    'https://grafana.example@evil.example/',
    '/${__value.raw}',
    'https://',
    'ftp://files.example/a',
    '/d/a b',
    '${__url_time_range}',
    'https:///${__value.raw}',
  ].map((url): [string, object, string, RegExp] => [
    `the link ${url}`,
    { links: [{ title: 'x', url }] },
    'timeseries',
    /no path in Grafana/,
  ]),
  ['a link without a title', { links: [{ title: ' ', url: '/d/a' }] }, 'timeseries', /needs a title/],
  [
    'a regex that does not compile',
    { overrides: [{ match: 'regex', pattern: '(', color: 'red' }] },
    'timeseries',
    /not a valid regex/,
  ],
  [
    'an override that changes nothing',
    { overrides: [{ match: 'name', pattern: 'a' }] },
    'timeseries',
    /changes nothing/,
  ],
  [
    'an empty pattern',
    { overrides: [{ match: 'name', pattern: '', color: 'red' }] },
    'timeseries',
    /pattern of an override is empty/,
  ],
  [
    'an axis on a stat',
    { overrides: [{ match: 'name', pattern: 'a', axis: 'right' }] },
    'stat',
    /only with timeseries/,
  ],
  [
    'a draw style on a bar chart',
    { overrides: [{ match: 'name', pattern: 'a', draw: 'points' }] },
    'barchart',
    /only with timeseries/,
  ],
  [
    'a hidden field of a stat',
    { overrides: [{ match: 'name', pattern: 'a', hidden: true }] },
    'stat',
    /hidden of an override/,
  ],
  ['a mapping of two kinds', { mappings: [{ value: '1', from: 0, text: 'x' }] }, 'stat', /exactly one of/],
  ['a mapping of no kind', { mappings: [{ empty: false, text: 'x' }] }, 'stat', /exactly one of/],
  ['a range that ends before it starts', { mappings: [{ from: 2, to: 1, text: 'x' }] }, 'stat', /from above to/],
  ['a mapping regex that does not compile', { mappings: [{ pattern: '[', text: 'x' }] }, 'stat', /not a valid regex/],
  [
    'a mapping regex that closes the group around it',
    { mappings: [{ pattern: 'a)|(b', text: 'x' }] },
    'stat',
    /not a valid regex/,
  ],
  [
    'a regex with a line break, which Grafana cannot read between slashes',
    { overrides: [{ match: 'regex', pattern: 'a\nb', color: 'red' }] },
    'timeseries',
    /not a valid regex/,
  ],
  ['percent thresholds without thresholds', { threshold_mode: 'percentage' }, 'stat', /needs thresholds/],
  ['a display name for every column of a table', { display_name: 'x' }, 'table', /display_name has no effect/],
  ['legend values of a pie', { legend_values: ['mean'] }, 'piechart', /legend_values has no effect/],
  [
    'an override of a heatmap',
    { overrides: [{ match: 'name', pattern: 'a', color: 'red' }] },
    'heatmap',
    /overrides has no effect/,
  ],
])('%s is refused', (_, look, visualization, message) => {
  expect(() => panelOf(look, visualization)).toThrow(message);
});

test.each([
  '/d/abc?${__url_time_range}&var-job=${__field.labels.job}',
  '/?orgId=1',
  'https://runbooks.example/api',
  'https://runbooks.example/${__field.labels.job}?value=${__value.raw}',
  'HTTP://wiki/a',
])('the link %s is taken', (url) => {
  expect(panelOf({ links: [{ title: 'More', url }] })).toMatchObject({
    fieldConfig: { defaults: { links: [{ title: 'More', url }] } },
  });
});

/** The display name of each series that the override of the panel finds, as Grafana 13.4 matches it. */
function matchedBy(pattern: string, names: string[]): string[] {
  const panel = panelOf({ overrides: [{ match: 'regex', pattern, color: 'red' }] });
  const options = getIn(panel, ['fieldConfig', 'overrides', 0, 'matcher', 'options']);
  const matches = fieldMatchers.get(FieldMatcherID.byRegexp).get(options);
  const frame = toDataFrame({ fields: names.map((name) => ({ name, values: [1] })) });
  return frame.fields.filter((field) => matches(field, frame, [frame])).map(({ name }) => name);
}

test.each([
  ['^/api', ['/api/orders', '/api', 'x/api', '/web/api'], ['/api/orders', '/api']],
  ['5xx', ['http 5xx errors', '5xx', '4xx'], ['http 5xx errors', '5xx']],
  ['a/b$', ['xa/b', 'a/bc', '/a/b'], ['xa/b', '/a/b']],
  ['/api/', ['GET /api/orders', '/apix'], ['GET /api/orders']],
])('an override regex %s is found anywhere in the series name, as written', (pattern, names, found) => {
  expect(matchedBy(pattern, names)).toEqual(found);
});

test.each([
  ['^err', 'error', 'Failed'],
  ['^err', 'an error', 'an error'],
  ['timeout', 'read timeout after 5s', 'Failed'],
  ['/v1/', 'GET /v1/items', 'Failed'],
  ['/v1/', 'GET /v2/items', 'GET /v2/items'],
])('a mapping regex %s on %s shows the text of the mapping for the whole value', (pattern, value, text) => {
  const panel = panelOf({ mappings: [{ pattern, text: 'Failed' }] }, 'stat');
  const mappings = getIn(panel, ['fieldConfig', 'defaults', 'mappings']);
  const display = getDisplayProcessor({
    field: {
      type: FieldType.string,
      config: { mappings: Array.isArray(mappings) ? (mappings as ValueMapping[]) : [] },
    },
    theme: createTheme(),
  });
  expect(display(value).text).toBe(text);
});

describe('a description equal to the generated default follows update_panel', () => {
  const created = (description?: string) =>
    createDashboard(
      {
        title: 'Test',
        panels: [
          {
            title: 'Errors',
            visualization: 'timeseries',
            datasource: 'prom',
            queries: [{ query: 'sum by (job) (rate(bad_total[5m]))' }],
            ...(description !== undefined && { description }),
          },
        ],
      },
      resolve
    );
  const changed = (before: DashboardDocument, panel: object) => {
    const after = applyEdits(before, [{ action: 'update_panel', panel_id: 1, panel }], resolve);
    const lines = diffDashboards(before, after).changes.map(
      ({ setting, before, after }) => `${setting}: ${before} -> ${after}`
    );
    return { description: readDashboard(after).panels[0]?.description, lines };
  };
  const GENERATED = 'Each line is one job. Values are per second.';

  test.each([
    ['topk by (job) (3, up)', 'Shows the result of the query.'],
    ['sum(rate(bad_total[5m])) / sum(rate(all_total[5m]))', 'Shows the result of the query.'],
    ['sum by (instance) (up)', 'Each line is one instance.'],
  ])('a new query %s makes it %s, and the approval shows it', (query, next) => {
    const before = created();
    expect(readDashboard(before).panels[0]?.description).toBe(GENERATED);
    const { description, lines } = changed(before, { queries: [{ ref_id: 'A', query }] });
    expect(description).toBe(next);
    expect(lines).toContain(`Panel "Errors": description: ${GENERATED} -> ${next}`);
  });

  test('a description of the user stays, as do a description sent along and a cleared one', () => {
    const query = { queries: [{ ref_id: 'A', query: 'sum by (instance) (up)' }] };
    const own = changed(created('Errors of each job, per second.'), query);
    expect(own.description).toBe('Errors of each job, per second.');
    expect(own.lines).not.toContainEqual(expect.stringContaining('description'));
    expect(changed(created(), { ...query, description: 'Mine.' }).description).toBe('Mine.');
    expect(changed(created(), { ...query, clear: ['description'] }).description).toBe('');
  });

  test('removing the last query clears the generated description, custom prose stays', () => {
    const cleared = changed(created(), { remove_queries: ['A'] });
    expect(cleared.description).toBe('');
    expect(cleared.lines).toContainEqual(expect.stringContaining(`Panel "Errors": description: ${GENERATED} -> `));
    const own = changed(created('Errors of each job, per second.'), { remove_queries: ['A'] });
    expect(own.description).toBe('Errors of each job, per second.');
    expect(own.lines).not.toContainEqual(expect.stringContaining('description'));
  });

  test('a query added after the last one was removed leaves no old claim', () => {
    const before = created();
    const emptied = applyEdits(
      before,
      [{ action: 'update_panel', panel_id: 1, panel: { remove_queries: ['A'] } }],
      resolve
    );
    expect(readDashboard(emptied).panels[0]?.description).toBe('');
    const after = applyEdits(
      emptied,
      [
        {
          action: 'update_panel',
          panel_id: 1,
          panel: { datasource: 'prom', queries: [{ query: 'sum by (instance) (up)' }] },
        },
      ],
      resolve
    );
    expect(after.spec.panels).toMatchObject([{ targets: [{ legendFormat: '{{instance}}' }] }]);
    expect(readDashboard(after).panels[0]?.description ?? '').not.toMatch(/job|per second/);
  });

  test('in schema v2 as well', () => {
    const panel = {
      title: 'Errors',
      visualization: 'timeseries',
      datasource: 'prom',
      queries: [{ query: 'sum by (job) (up)' }],
    };
    const before = applyEdits(v2Sample(), [{ action: 'add_panel', panel }], resolve);
    const id = readDashboard(before).panels.find(({ title }) => title === 'Errors')?.id;
    const after = applyEdits(
      before,
      [
        {
          action: 'update_panel',
          panel_id: id,
          panel: { queries: [{ ref_id: 'A', query: 'sum by (instance) (up)' }] },
        },
      ],
      resolve
    );
    expect(readDashboard(after).panels.find(({ id: own }) => own === id)?.description).toBe(
      'Each line is one instance.'
    );
  });

  test('a new unit changes a generated description too', () => {
    expect(changed(created(), { unit: 'reqps' }).description).toBe(
      'Each line is one job. Values are in requests/sec (rps).'
    );
  });
});
