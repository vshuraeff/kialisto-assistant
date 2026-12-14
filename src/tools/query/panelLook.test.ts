import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { toPanelRequest } from '../../chat/panelRequest';
import { restoreClock } from '../../testClock';
import type { PanelDisplay, ToolResult } from '../../contracts';
import { describeDisplay, describeDroppedSettings, PANEL_SCHEMA } from '../dashboard/description';
import { applyEdits, createDashboard } from '../dashboard/edit';
import { readDashboard } from '../dashboard/document';
import { getIn } from '../dashboard/json';
import { classicSample } from '../dashboard/testDashboards';
import { findMismatch } from '../../agent/schema';
import { createQueryTools } from './index';
import {
  fakeGrafana,
  pinRecordedClock,
  readExchanges,
  SOURCES,
  tableAnswer,
  testContext,
  testMarks,
  type Exchange,
} from './testGrafana';

beforeEach(pinRecordedClock);
afterEach(() => restoreClock());

const PROMETHEUS = { datasource: 'lab-prometheus' };
const BY_HANDLER = 'sum by (handler) (rate(prometheus_http_requests_total[$__rate_interval]))';

async function run(
  name: string,
  args: object,
  exchanges: Array<Pick<Exchange, 'status' | 'answer'>>,
  maxResultChars = 4000
) {
  const { tools } = createQueryTools({ ...testMarks(), grafana: fakeGrafana(exchanges) });
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new Error(`no tool ${name}`);
  }
  const result: ToolResult = await tool.execute(args, testContext({ maxResultChars }));
  const display = result.display?.kind === 'panel' ? result.display : undefined;
  return { text: result.text, display };
}

const prometheus = (args: object, maxResultChars?: number) =>
  run(
    'query_prometheus',
    { ...PROMETHEUS, query: BY_HANDLER, ...args },
    readExchanges('prometheus-range'),
    maxResultChars
  );

/** An answer of Prometheus with one series for each set of labels. */
function seriesAnswer(...labelSets: Array<Record<string, string>>) {
  const frames = labelSets.map((labels) => ({
    schema: {
      refId: 'A',
      fields: [
        { name: 'Time', type: 'time' },
        { name: 'Value', type: 'number', labels },
      ],
    },
    data: {
      values: [
        [1, 2],
        [3, 4],
      ],
    },
  }));
  return [{ status: 200, answer: { results: { A: { frames } } } }];
}

const resolveSource = (uid: string) => SOURCES.find((source) => source.uid === uid);

function requireDisplay(display: PanelDisplay | undefined): PanelDisplay {
  if (!display) {
    throw new Error('no panel');
  }
  return display;
}

describe('the defaults of a live panel', () => {
  test('several series are named by the labels that tell them apart, with a legend table of their values', async () => {
    const { text, display } = await prometheus({});
    expect(display?.queries[0].legendFormat).toBe('{{handler}}');
    expect(display?.options).toMatchObject({
      legend: { showLegend: true, displayMode: 'table', placement: 'bottom', calcs: ['mean', 'max', 'lastNotNull'] },
      tooltip: { mode: 'multi', sort: 'desc' },
    });
    expect(display?.look).toMatchObject({
      legend_mode: 'table',
      legend_values: ['mean', 'max', 'last'],
      description: 'Each line is one handler. Values are per second.',
    });
    const line = text.split('\n').find((candidate) => candidate.startsWith('The panel shows'));
    expect(line).toMatch(
      /^The panel shows series "\/", .* \(series_name "\{\{handler\}\}"\); legend table at the bottom with mean, max, last; description \(made by the tool, send description for a better one\) "Each line is one handler\. Values are per second\."\.$/
    );
  });

  test('one series is named after the title and shows its values in a list', async () => {
    const { display } = await run(
      'query_prometheus',
      { ...PROMETHEUS, query: 'sum(up)', title: 'Targets {up}' },
      seriesAnswer({ job: 'api' })
    );
    expect(display?.queries[0].legendFormat).toBe('Targets up');
    expect(display?.look).toMatchObject({ legend_mode: 'list', legend_values: ['mean', 'max', 'last'] });
  });

  test.each<[string, Array<Record<string, string>>]>([
    ['labels that only some series have', [{ job: 'api', pod: 'a' }, { job: 'api' }, { job: 'worker' }]],
    ['labels that no two series share', [{ job: 'a' }, { pod: 'b' }]],
  ])('series told apart only by %s get the Auto names of Prometheus', async (_, labelSets) => {
    const { text, display } = await run('query_prometheus', { ...PROMETHEUS, query: 'up' }, seriesAnswer(...labelSets));
    expect(display?.queries[0].legendFormat).toBe('__auto');
    // labels that some series lack do not say what each line is
    expect(display?.look?.description).toBe('Shows the result of the query.');
    const names: unknown = JSON.parse(`[${/series (.*) \(series_name/.exec(text)?.[1] ?? ''}]`);
    expect(Array.isArray(names) && new Set(names).size).toBe(labelSets.length);
    // a dashboard panel gets the same names
    const panel = describeDisplay(requireDisplay(display));
    const document = applyEdits(classicSample(), [{ action: 'add_panel', panel }], resolveSource);
    const added = readDashboard(document).panels.find(({ title }) => title === display?.title);
    expect(getIn(document.spec, [...(added?.path ?? []), 'targets', 0, 'legendFormat'])).toBe('__auto');
  });

  test('a grouping that the series do not follow does not name them', async () => {
    const { display } = await run(
      'query_prometheus',
      { ...PROMETHEUS, query: 'sum by (job) (up) or up' },
      seriesAnswer({ job: 'a' }, { instance: 'b' })
    );
    expect(display?.queries[0].legendFormat).toBe('__auto');
  });

  test('a grouped query keeps its grouping with one series now, because it can return more later', async () => {
    const { display } = await run(
      'query_prometheus',
      { ...PROMETHEUS, query: 'sum by (job) (rate(up[5m]))', title: 'Targets' },
      seriesAnswer({ job: 'api' })
    );
    expect(display?.queries[0].legendFormat).toBe('{{job}}');
    expect(display?.look?.description).toBe('Each line is one job. Values are per second.');
    const panel = describeDisplay(requireDisplay(display));
    const document = applyEdits(classicSample(), [{ action: 'add_panel', panel }], resolveSource);
    const added = readDashboard(document).panels.find(({ title }) => title === 'Targets');
    expect(getIn(document.spec, [...(added?.path ?? []), 'targets', 0, 'legendFormat'])).toBe('{{job}}');
  });

  // the grouping of these only splits the candidates or the labels change: one series now can be several of a job later
  describe.each([
    ['query_prometheus', 'lab-prometheus', 'topk by (job) (3, up)'],
    ['query_prometheus', 'lab-prometheus', 'bottomk by (job) (3, up)'],
    ['query_prometheus', 'lab-prometheus', 'limitk by (job) (3, up)'],
    ['query_prometheus', 'lab-prometheus', 'limit_ratio by (job) (0.5, up)'],
    ['query_prometheus', 'lab-prometheus', 'count_values by (job) ("value", up)'],
    ['query_prometheus', 'lab-prometheus', 'label_replace(sum by (job) (up), "x", "$1", "job", "(.*)")'],
    ['query_prometheus', 'lab-prometheus', 'label_join(sum by (job) (up), "x", ",", "job")'],
    ['query_prometheus', 'lab-prometheus', 'sum without (instance) (up)'],
    ['query_prometheus', 'lab-prometheus', 'sum by (job) (a) / on (job) group_left sum by (job) (b)'],
    ['query_prometheus', 'lab-prometheus', 'sum by (job) (a) * ignoring (env) sum by (job) (b)'],
    ['query_prometheus', 'lab-prometheus', 'delta(temperature[5m])'],
    ['query_prometheus', 'lab-prometheus', 'quantile_over_time(0.9, up[5m])'],
    ['query_prometheus', 'lab-prometheus', 'up'],
    ['query_loki', 'lab-loki', 'topk by (job) (3, sum by (job, instance) (count_over_time({a="b"}[5m])))'],
    ['query_loki', 'lab-loki', 'bottomk by (job) (3, sum by (job, instance) (count_over_time({a="b"}[5m])))'],
  ])('%s of %s', (tool, datasource, query) => {
    const auto = tool === 'query_prometheus' ? '__auto' : '';
    test.each<[string, Array<Record<string, string>>, string, string]>([
      ['one series', [{ job: 'api', instance: 'a' }], auto, 'Shows the result of the query.'],
      [
        'several series of one job',
        [
          { job: 'api', instance: 'a' },
          { job: 'api', instance: 'b' },
        ],
        '{{instance}}',
        'Each line is one instance.',
      ],
    ])(
      'with %s is named by the labels that tell the series apart, on a dashboard too',
      async (_, labelSets, name, about) => {
        const { display } = await run(tool, { datasource, query, title: 'Top' }, seriesAnswer(...labelSets));
        expect(display?.queries[0].legendFormat).toBe(name);
        expect(display?.look?.description).toBe(about);
        const panel = describeDisplay(requireDisplay(display));
        const document = applyEdits(classicSample(), [{ action: 'add_panel', panel }], resolveSource);
        const added = readDashboard(document).panels.find(({ title }) => title === 'Top');
        expect(getIn(document.spec, [...(added?.path ?? []), 'targets', 0, 'legendFormat'])).toBe(name);
        expect(getIn(document.spec, [...(added?.path ?? []), 'description'])).toBe(about);
      }
    );
  });

  test.each(['sum(up)', 'quantile(0.9, up)'])(
    '%s always gives one series, which is named after the title',
    async (query) => {
      const { display } = await run('query_prometheus', { ...PROMETHEUS, query, title: 'Targets' }, seriesAnswer({}));
      expect(display?.queries[0].legendFormat).toBe('Targets');
    }
  );

  test('labels that do not tell the series apart do not say what a line is, also with a name of the model', async () => {
    const { display } = await run(
      'query_prometheus',
      { ...PROMETHEUS, query: 'up', series_name: '{{job}}' },
      seriesAnswer({ job: 'api', pod: 'a' }, { job: 'api' }, { job: 'web' })
    );
    expect(display?.look?.description).toBe('Shows the result of the query.');
  });

  test.each([
    ['a ratio of two rates', 'sum(rate(bad_total[5m])) / sum(rate(all_total[5m]))', 'Shows the result of the query.'],
    ['a rate times 60', 'rate(x[5m]) * 60', 'Shows the result of the query.'],
    ['a summed rate', 'sum(rate(x[5m]))', 'Values are per second.'],
  ])('the description of %s says only what the whole query proves', async (_, query, about) => {
    const { display } = await run('query_prometheus', { ...PROMETHEUS, query }, seriesAnswer({}));
    expect(display?.look?.description).toBe(about);
  });

  test('Loki series that its grouping does not tell apart keep the names of Loki, also on a dashboard', async () => {
    const query = 'sum by (level) (count_over_time({app="api"}[5m]))';
    const { display } = await run(
      'query_loki',
      { datasource: 'lab-loki', query, title: 'Lines' },
      seriesAnswer({ level: 'error' }, { app: 'api' })
    );
    expect(display?.queries[0].legendFormat).toBe('');
    const panel = describeDisplay(requireDisplay(display));
    const document = applyEdits(classicSample(), [{ action: 'add_panel', panel }], resolveSource);
    const added = readDashboard(document).panels.find(({ title }) => title === 'Lines');
    expect(getIn(document.spec, [...(added?.path ?? []), 'targets', 0, 'legendFormat'])).toBe('');
  });

  test('a description of only spaces counts as none', async () => {
    const { text, display } = await prometheus({ description: '  ' });
    expect(display?.look?.description).toBe('Each line is one handler. Values are per second.');
    expect(text).toContain('description (made by the tool');
  });

  test('the series name and the description of the model win', async () => {
    const { display } = await prometheus({ series_name: 'Handler {{handler}}', description: 'Requests by handler.' });
    expect(display?.queries[0].legendFormat).toBe('Handler {{handler}}');
    expect(display?.look?.description).toBe('Requests by handler.');
  });

  test('a look field of dashboards only is left out with a note, and the query runs', async () => {
    const { text, display } = await prometheus({
      display_name: '${__field.labels.handler}',
      overrides: [{ match: 'name', pattern: 'a', color: 'red' }],
    });
    expect(display?.queries[0].legendFormat).toBe('{{handler}}');
    expect(display?.fieldConfig).not.toHaveProperty(['defaults', 'displayName']);
    expect(display?.fieldConfig).toMatchObject({ overrides: [] });
    expect(display?.look).not.toHaveProperty('overrides');
    expect(text).toContain(
      'Left out of the look: "display_name", "overrides" work only in add_panel and update_panel.'
    );
    expect(text).toContain('4 series.');
  });
});

describe('the look of the model', () => {
  const look = {
    description: 'Requests per second of each handler.',
    unit: 'reqps',
    decimals: 1,
    thresholds: [{ color: 'green' }, { value: 80, color: 'red' }],
    legend: 'right',
    legend_mode: 'table',
    legend_values: ['max', 'last'],
  };

  test('goes into the panel in one call, and the model reads what the panel got', async () => {
    const { text, display } = await prometheus(look);
    expect(display?.look).toEqual(look);
    expect(display?.options).toMatchObject({
      legend: { placement: 'right', displayMode: 'table', calcs: ['max', 'lastNotNull'] },
    });
    expect(display?.fieldConfig).toMatchObject({
      defaults: { unit: 'reqps', decimals: 1, thresholds: { mode: 'absolute' } },
    });
    expect(text).toContain(
      'legend table at the right with max, last; unit "reqps"; thresholds set; description "Requests per second of each handler."'
    );
    expect(text).not.toContain('Left out');
  });

  test('keeps the look on the way to a dashboard: add_panel and create_dashboard build the same settings', async () => {
    const display = requireDisplay((await prometheus(look)).display);
    expect(describeDroppedSettings(display)).toEqual([]);
    const panel = describeDisplay(display);
    expect(findMismatch(panel, PANEL_SCHEMA)).toBeUndefined();
    const resolve = (uid: string) => SOURCES.find((source) => source.uid === uid);
    const [created] = createDashboard({ title: 'New', panels: [panel] }, resolve).spec.panels as unknown[];
    const document = applyEdits(classicSample(), [{ action: 'add_panel', panel }], resolve);
    const added = readDashboard(document).panels.find(({ title }) => title === display.title);
    for (const built of [created, getIn(document.spec, added?.path ?? [])]) {
      expect(built).toMatchObject({
        description: look.description,
        options: display.options,
        fieldConfig: display.fieldConfig,
        targets: [{ expr: BY_HANDLER, legendFormat: '{{handler}}' }],
      });
    }
  });

  test('each field of the look survives add_panel', async () => {
    const display = requireDisplay((await prometheus(look)).display);
    expect(Object.keys(look).filter((field) => !Object.hasOwn(describeDisplay(display) ?? {}, field))).toEqual([]);
    expect(describeDroppedSettings(display)).toEqual([]);
  });

  test('the default look also reaches a dashboard panel of the same width unchanged', async () => {
    const display = requireDisplay((await prometheus({})).display);
    const resolve = (uid: string) => SOURCES.find((source) => source.uid === uid);
    const document = applyEdits(classicSample(), [{ action: 'add_panel', panel: describeDisplay(display) }], resolve);
    const added = readDashboard(document).panels.find(({ title }) => title === display.title);
    expect(getIn(document.spec, added?.path ?? [])).toMatchObject({
      gridPos: { w: 12 },
      description: display.look?.description,
      options: display.options,
      fieldConfig: display.fieldConfig,
      targets: [{ legendFormat: '{{handler}}' }],
    });
  });

  test('a mistake in one field leaves that field out with a note, and the query still runs', async () => {
    const { text, display } = await prometheus({
      legend: 'right',
      legend_mode: 'tabel',
      unit: 'furlongs',
      decimals: 20,
      thresholds: [],
    });
    expect(display?.look).toMatchObject({ legend: 'right', legend_mode: 'table' });
    expect(display?.look).not.toHaveProperty('unit');
    expect(display?.look).not.toHaveProperty('decimals');
    expect(display?.look).not.toHaveProperty('thresholds');
    expect(text).toContain('Left out of the look: unit is not a Grafana unit id: "furlongs".');
    expect(text).toContain('; decimals must be at most 10; thresholds is empty.');
    expect(text).toContain(' and 1 more.\n');
    expect(text).toContain('4 series.');
  });

  test('a field without effect on the visualization is left out with a note', async () => {
    const { text, display } = await run(
      'query_prometheus',
      { ...PROMETHEUS, query: 'up', instant: true, legend: 'right', legend_values: ['max'], unit: 'short' },
      readExchanges('prometheus-instant')
    );
    const panel = requireDisplay(display);
    expect(panel.look).toMatchObject({ unit: 'short', description: 'Each row is one instance and job.' });
    expect(panel.fieldConfig?.overrides).toEqual([
      {
        matcher: { id: 'byName', options: '__name__' },
        properties: [{ id: 'custom.hideFrom.viz', value: true }],
      },
      { matcher: { id: 'byName', options: 'Time' }, properties: [{ id: 'custom.hideFrom.viz', value: true }] },
      { matcher: { id: 'byName', options: 'instance' }, properties: [{ id: 'displayName', value: 'Instance' }] },
      { matcher: { id: 'byName', options: 'job' }, properties: [{ id: 'displayName', value: 'Job' }] },
    ]);
    expect(describeDroppedSettings(panel)).toEqual([]);
    const document = applyEdits(
      classicSample(),
      [{ action: 'add_panel', panel: describeDisplay(panel) }],
      resolveSource
    );
    const added = readDashboard(document).panels.find(({ title }) => title === panel.title);
    expect(getIn(document.spec, [...(added?.path ?? []), 'fieldConfig', 'overrides'])).toEqual(
      panel.fieldConfig?.overrides
    );
    expect(text).toContain('legend has no effect on a panel of type "table"');
    expect(text).toContain('legend_values has no effect on a panel of type "table"');
  });

  test('a live instant table for one series hides the metric name and the common timestamp', async () => {
    const query = 'lab_kafka_consumer_lag';
    const answer = seriesAnswer({
      __name__: query,
      env: 'lab',
      group: 'billing',
      job: 'checkout',
      synthetic: 'true',
      topic: 'payments',
    });
    answer[0].answer.results.A.frames[0].data.values = [[1797002268226], [50]];
    const { display } = await run('query_prometheus', { ...PROMETHEUS, query, instant: true }, answer);
    const panel = requireDisplay(display);
    const request = toPanelRequest(panel);
    expect(request.visualization).toBe('table');
    expect(request.queries).toMatchObject([{ expr: query, instant: true, range: false, format: 'table' }]);
    expect(request.fieldConfig.overrides).toEqual([
      ...['__name__', 'Time'].map((options) => ({
        matcher: { id: 'byName', options },
        properties: [{ id: 'custom.hideFrom.viz', value: true }],
      })),
      ...['Env', 'Group', 'Job', 'Synthetic', 'Topic'].map((value) => ({
        matcher: { id: 'byName', options: value.toLowerCase() },
        properties: [{ id: 'displayName', value }],
      })),
    ]);
    expect(describeDroppedSettings(panel)).toEqual([]);
  });

  test('an instant table distinguishes metrics and gives label columns readable headers', async () => {
    const { display } = await run(
      'query_prometheus',
      { ...PROMETHEUS, query: 'a or b', instant: true },
      seriesAnswer({ __name__: 'a', service_name: 'api' }, { __name__: 'b', service_name: 'api' })
    );
    expect(display?.look?.overrides).toEqual([
      { match: 'name', pattern: '__name__', display_name: 'Metric' },
      { match: 'name', pattern: 'Time', hidden: true },
      { match: 'name', pattern: 'service_name', display_name: 'Service name' },
    ]);
  });

  test('the line about the look stays within the size of the result', async () => {
    const description = 'x'.repeat(1000);
    const { text } = await prometheus({ description }, 700);
    expect(text.length).toBeLessThanOrEqual(700);
    expect(text).toMatch(/The panel shows .*description "x{200}\.\.\. \(\+800 characters\)"\./);
  });
});

test('a hidden legend is named as hidden', async () => {
  const { text } = await prometheus({ legend: 'hidden' });
  expect(text).toContain('; legend hidden; description');
});

test('label names that a legendFormat cannot hold do not name the series', async () => {
  const { display } = await run(
    'query_prometheus',
    { ...PROMETHEUS, query: 'up' },
    seriesAnswer({ 'odd}} name': 'a', job: 'x' }, { 'odd}} name': 'b', job: 'y' })
  );
  expect(display?.queries[0].legendFormat).toBe('{{job}}');
  expect(display?.look?.description).toBe('Each line is one job.');
});

test('a trace search gets a description and the model hears of it', async () => {
  const { text, display } = await run(
    'query_tempo',
    { datasource: 'lab-tempo', query: '{}', description: 'Slow requests of the API.' },
    readExchanges('tempo-search')
  );
  expect(display?.look).toEqual({ description: 'Slow requests of the API.' });
  expect(text).toContain('The panel shows description "Slow requests of the API."');
});

test('SQL currency follows the amount aggregate through add_panel and leaves counts unformatted', async () => {
  const { display } = await run(
    'read_sql_table',
    {
      datasource: 'lab-postgres-reader',
      table: 'orders',
      time_column: 'created_at',
      group_by: ['region'],
      aggregates: [{ function: 'count' }, { function: 'avg', column: 'amount' }],
      unit: 'currencyUSD',
    },
    readExchanges('postgres-read')
  );
  const panel = requireDisplay(display);
  expect(panel.fieldConfig?.defaults).not.toHaveProperty('unit');
  expect(panel.fieldConfig?.overrides).toEqual([
    { matcher: { id: 'byName', options: 'avg' }, properties: [{ id: 'unit', value: 'currencyUSD' }] },
  ]);
  expect(describeDroppedSettings(panel)).toEqual([]);
  expect(describeDisplay(panel)?.overrides).toEqual([{ match: 'name', pattern: 'avg', unit: 'currencyUSD' }]);
});

test('a grouped SQL bar chart keeps its categories, legend, units and time range on a dashboard', async () => {
  const exchanges = readExchanges('postgres-read');
  exchanges[1].answer = tableAnswer({
    category: { type: 'string', values: ['east / new', 'west / paid'] },
    count: { type: 'number', values: [10, 20] },
    sum: { type: 'number', values: [120, 240] },
    avg: { type: 'number', values: [12, 12] },
  });
  const { display, text } = await run(
    'read_sql_table',
    {
      datasource: 'lab-postgres-reader',
      table: 'orders',
      time_column: 'created_at',
      visualization: 'barchart',
      group_by: ['region', 'status'],
      aggregates: [{ function: 'count' }, { function: 'sum', column: 'amount' }, { function: 'avg', column: 'amount' }],
      unit: 'currencyUSD',
    },
    exchanges
  );
  const panel = requireDisplay(display);
  expect(text).toContain('Panel: barchart.');
  expect(panel.visualization).toBe('barchart');
  expect(panel.look?.description).toBe('Each bar is one region and status.');
  expect(panel.look?.overrides).toEqual([
    { match: 'name', pattern: 'count', display_name: 'Row count' },
    { match: 'name', pattern: 'sum', display_name: 'Sum of amount', unit: 'currencyUSD', axis: 'right' },
    { match: 'name', pattern: 'avg', display_name: 'Avg of amount', unit: 'currencyUSD', axis: 'right' },
  ]);
  expect(panel.options?.legend).toMatchObject({ displayMode: 'table', calcs: ['mean', 'max', 'lastNotNull'] });
  expect(describeDroppedSettings(panel)).toEqual([]);
  const document = applyEdits(classicSample(), [{ action: 'add_panel', panel: describeDisplay(panel) }], resolveSource);
  const added = readDashboard(document).panels.find(({ title }) => title === panel.title);
  expect(getIn(document.spec, added?.path ?? [])).toMatchObject({
    type: 'barchart',
    fieldConfig: panel.fieldConfig,
    options: panel.options,
    targets: [{ rawSql: expect.stringContaining('$__timeFrom()'), format: 'table' }],
  });
});

test('regional revenue and row count use separate axes in new and stored workspace panels', async () => {
  const exchanges = readExchanges('postgres-read');
  exchanges[1].answer = tableAnswer({
    category: { type: 'string', values: ['south', 'west', 'north', 'east'] },
    sum: { type: 'number', values: [106955, 35640, 35540, 35450] },
    count: { type: 'number', values: [496, 166, 165, 165] },
  });
  const { display } = await run(
    'read_sql_table',
    {
      datasource: 'lab-postgres-reader',
      table: 'orders',
      time_column: 'created_at',
      visualization: 'barchart',
      group_by: ['region'],
      aggregates: [{ function: 'sum', column: 'amount' }, { function: 'count' }],
      unit: 'currencyUSD',
      decimals: 0,
    },
    exchanges
  );
  const panel = requireDisplay(display);
  const amount = {
    matcher: { id: 'byName', options: 'sum' },
    properties: [
      { id: 'displayName', value: 'Sum of amount' },
      { id: 'unit', value: 'currencyUSD' },
    ],
  };
  const count = {
    matcher: { id: 'byName', options: 'count' },
    properties: [{ id: 'displayName', value: 'Row count' }],
  };
  const series = [
    { match: 'name', pattern: 'sum', display_name: 'Sum of amount', unit: 'currencyUSD' },
    { match: 'name', pattern: 'count', display_name: 'Row count' },
  ] as const;
  const stored = {
    ...panel,
    look: { ...panel.look, overrides: series },
    fieldConfig: { ...panel.fieldConfig, overrides: [amount, count] },
  };
  for (const display of [panel, stored]) {
    const request = toPanelRequest(display);
    expect(request.visualization).toBe('barchart');
    expect(request.fieldConfig.overrides).toEqual([
      amount,
      {
        ...count,
        properties: [...count.properties, { id: 'custom.axisPlacement', value: 'right' }],
      },
    ]);
    expect(describeDisplay(display)?.overrides).toEqual([series[0], { ...series[1], axis: 'right' }]);
    expect(describeDroppedSettings(display)).toEqual([]);
  }
  const left = { ...count, properties: [...count.properties, { id: 'custom.axisPlacement', value: 'left' }] };
  const explicit = {
    ...stored,
    look: { ...stored.look, overrides: [series[0], { ...series[1], axis: 'left' as const }] },
    fieldConfig: { ...stored.fieldConfig, overrides: [amount, left] },
  };
  expect(toPanelRequest(explicit).fieldConfig.overrides).toEqual([amount, left]);
  expect(toPanelRequest({ ...stored, fieldConfig: explicit.fieldConfig }).fieldConfig.overrides).toEqual([
    amount,
    left,
  ]);
  expect(toPanelRequest({ ...stored, dashboardUid: 'saved' }).fieldConfig.overrides).toEqual([amount, count]);
  expect(describeDisplay(explicit)?.overrides).toEqual(explicit.look.overrides);
  expect(stored.fieldConfig.overrides).toEqual([amount, count]);
});

test.each<[string, string, string | number]>([
  ['status', 'string', 'shipped'],
  ['created_at', 'time', 1797002268226],
])('a maximum of %s next to a numeric sum needs a table', async (column, type, value) => {
  const exchanges = readExchanges('postgres-read');
  exchanges[1].answer = tableAnswer({
    category: { type: 'string', values: ['east'] },
    sum: { type: 'number', values: [120] },
    max: { type, values: [value] },
  });
  const { display, text } = await run(
    'read_sql_table',
    {
      datasource: 'lab-postgres-reader',
      table: 'orders',
      time_column: 'created_at',
      visualization: 'barchart',
      group_by: ['region'],
      aggregates: [
        { function: 'sum', column: 'amount' },
        { function: 'max', column },
      ],
    },
    exchanges
  );
  expect(display?.visualization).toBe('table');
  expect(text).toContain('Panel: table.');
  expect(text).toContain('every aggregate must be numeric');
  expect(text).toContain('["category","sum","max"]');
});

test('a bar request without groups returns the data as a table and tells the model why', async () => {
  const { display, text } = await run(
    'read_sql_table',
    {
      datasource: 'lab-postgres-reader',
      table: 'orders',
      time_column: 'created_at',
      visualization: 'barchart',
      columns: ['id', 'created_at', 'note'],
      limit: 5,
    },
    readExchanges('postgres-limit')
  );
  expect(display?.visualization).toBe('table');
  expect(text).toContain('For bars group numeric aggregates');
});

describe('a stored look', () => {
  const display: PanelDisplay = {
    kind: 'panel',
    title: 'Up',
    visualization: 'stat',
    queries: [{ refId: 'A', datasource: { uid: 'lab-prometheus', type: 'prometheus' }, expr: 'up' }],
    timeRange: { from: '1', to: '2' },
    look: {
      description: 'Targets.',
      links: [{ title: 'More', url: '/d/abc?${__url_time_range}' }],
      legend_mode: 'table',
      colour: 'red',
    },
  };

  test('goes to add_panel with the valid fields of a query tool, and the rest is named as dropped', () => {
    expect(describeDisplay(display)).toEqual(expect.objectContaining({ description: 'Targets.' }));
    expect(describeDisplay(display)).not.toHaveProperty('links');
    expect(describeDisplay(display)).not.toHaveProperty('legend_mode');
    expect(describeDroppedSettings(display)).toEqual([
      '"colour" are no look fields',
      '"links" work only in add_panel and update_panel',
      expect.stringContaining('legend_mode has no effect on a panel of type "stat"'),
    ]);
  });
});
