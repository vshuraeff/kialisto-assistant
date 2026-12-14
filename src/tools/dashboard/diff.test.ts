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

import { affectedLibraryPanels, diffDashboards, formatSpec, type DashboardDiff } from './diff';
import { openDashboard, PATHS, readDashboard, type DashboardDocument } from './document';
import { applyEdits, createDashboard } from './edit';
import { getIn, removeIn, setIn, type JsonObject, type JsonPath } from './json';
import { applyPatch, classicSample, classicWith, resolve, ROWS, TABS, v2Sample } from './testDashboards';

const edit = (document: DashboardDocument, ...edits: object[]) => applyEdits(document, edits, resolve);
const update = (panel_id: number, panel: object) => ({ action: 'update_panel', panel_id, panel });
const withValue = ({ format, spec }: DashboardDocument, path: JsonPath, value: unknown): DashboardDocument => ({
  format,
  spec: setIn(spec, path, value) as JsonObject,
});
const asText = ({ changes }: DashboardDiff) =>
  changes.map(({ setting, before, after }) => `${setting}: ${before} -> ${after}`);
const queries = (diff: DashboardDiff) =>
  diff.queries.map(({ reason, kind, owner, panelId, query }) =>
    [reason, kind, owner, panelId, query.refId, query.datasource.uid ?? query.datasource.name].filter(Boolean).join(' ')
  );

test.each([
  ['classic', classicSample()],
  ['v2', v2Sample()],
])('no difference in %s', (_, document) => {
  const copy = { ...document, spec: JSON.parse(JSON.stringify(document.spec)) };
  expect(diffDashboards(document, copy)).toEqual({ isEmpty: true, changes: [], rawDiff: '', queries: [] });
});

test.each([
  ['classic', classicSample()],
  ['v2', v2Sample()],
])('a setting in %s, before and after', (_, document) => {
  const diff = diffDashboards(document, edit(document, update(1, { unit: 'reqps', title: 'All requests' })));
  expect(asText(diff)).toEqual([
    'Panel "Requests": title: Requests -> All requests',
    'Panel "Requests": unit: short -> reqps',
  ]);
  expect(diff.queries).toEqual([]);
  expect(diff.rawDiff).toMatch(/\n- +"unit": "short",\n\+ +"unit": "reqps",\n/);
});

describe.each([
  ['classic', classicSample()],
  ['v2', v2Sample()],
])('the lists of a panel in %s', (_, document) => {
  const lists = {
    links: [{ title: 'Runbook', url: 'https://runbooks.example/requests' }],
    mappings: [
      { value: '0', text: 'Idle' },
      { pattern: '^err', text: 'Failed', color: 'red' },
    ],
    overrides: [{ match: 'name', pattern: 'limit', draw: 'dashed' }],
    legend_values: ['mean', 'last'],
  };
  const before = edit(document, update(1, lists));

  test('a list left out stays as it is, and the summary does not name it', () => {
    const diff = diffDashboards(before, edit(before, update(1, { unit: 's' })));
    expect(asText(diff)).toEqual(['Panel "Requests": unit: short -> s']);
  });

  test('a list sent replaces the whole list, and the summary shows both', () => {
    const changed = {
      links: [{ title: 'Details', url: '/d/abc?${__url_time_range}' }],
      mappings: [{ empty: true, text: 'No data' }],
    };
    const diff = diffDashboards(before, edit(before, update(1, changed)));
    expect(asText(diff)).toEqual([
      'Panel "Requests": value texts: "0" shows "Idle"; text that fits "^err" anywhere shows "Failed" in red -> no value shows "No data"',
      'Panel "Requests": links: "Runbook" opens "https://runbooks.example/requests" -> "Details" opens "/d/abc?${__url_time_range}"',
    ]);
  });

  test('an empty list removes every item, and the summary says what goes', () => {
    const diff = diffDashboards(before, edit(before, update(1, { links: [], mappings: [], overrides: [] })));
    expect(asText(diff)).toEqual([
      'Panel "Requests": value texts: "0" shows "Idle"; text that fits "^err" anywhere shows "Failed" in red -> none',
      'Panel "Requests": links: "Runbook" opens "https://runbooks.example/requests" -> none',
      'Panel "Requests": overrides: series "limit": drawn as line, dashed -> none',
    ]);
  });

  test('empty legend values leave the legend without values', () => {
    const diff = diffDashboards(before, edit(before, update(1, { legend_values: [] })));
    expect(asText(diff)).toEqual(['Panel "Requests": legend values: mean; last -> none']);
  });

  test('the legend and the series name are named settings', () => {
    const diff = diffDashboards(
      before,
      edit(
        before,
        update(1, { legend_mode: 'list', legend_values: ['min'], display_name: 'Requests of ${__field.labels.job}' })
      )
    );
    expect(asText(diff)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Panel "Requests": legend mode: .+ -> list$/),
        'Panel "Requests": legend values: mean; last -> min',
        'Panel "Requests": series name: null -> Requests of ${__field.labels.job}',
      ])
    );
  });
});

/** The names of fields that the byRegexp matcher of Grafana 13.4 finds, tested one after the other. */
function grafanaMatches(options: unknown, names: string[]): string[] {
  const matches = fieldMatchers.get(FieldMatcherID.byRegexp).get(options);
  const frame = toDataFrame({ fields: names.map((name) => ({ name, values: [1] })) });
  return frame.fields.filter((field) => matches(field, frame, [frame])).map(({ name }) => name);
}

const isMappingList = (value: unknown): value is ValueMapping[] => Array.isArray(value);

/** The text that the display processor of Grafana 13.4 shows for a value. */
function grafanaText(mappings: unknown, value: string): string {
  const config = { mappings: isMappingList(mappings) ? mappings : [] };
  return getDisplayProcessor({ field: { type: FieldType.string, config }, theme: createTheme() })(value).text;
}

describe.each([
  ['classic', classicSample()],
  ['v2', v2Sample()],
])('patterns that a panel in %s already has', (_, document) => {
  const seeded = edit(
    document,
    update(1, {
      overrides: [{ match: 'regex', pattern: 'x', color: 'red' }],
      mappings: [{ pattern: 'x', text: 'Error' }],
    })
  );
  const fieldConfig = [
    ...(readDashboard(seeded).panels.find(({ id }) => id === 1)?.path ?? []),
    ...PATHS[seeded.format].panel.fieldConfig,
  ];
  const overridePath = [...fieldConfig, 'overrides', 0, 'matcher', 'options'];
  const mappingsPath = [...fieldConfig, 'defaults', 'mappings'];
  /** The panel with patterns as Grafana or another tool stored them, and with them sent again in update_panel. */
  const sides = (override: string, mapping: string, sent: { override: string; mapping: string }) => {
    const before = withValue(
      withValue(seeded, overridePath, override),
      [...mappingsPath, 0, 'options', 'pattern'],
      mapping
    );
    const after = edit(
      before,
      update(1, {
        overrides: [{ match: 'regex', pattern: sent.override, color: 'blue' }],
        mappings: [{ pattern: sent.mapping, text: 'Failed' }],
      })
    );
    return { before, after, lines: asText(diffDashboards(before, after)) };
  };

  test.each([
    ['api', 'api', 'series whose whole name fits "api"', ['api', '/api/orders'], ['api'], ['api', '/api/orders']],
    ['/api/', 'api', 'series whose name fits "api" anywhere', ['api', '/api/orders'], ['api', '/api/orders'], null],
    [
      '/API/i',
      'API',
      'series whose name fits "API" anywhere, ignoring case',
      ['/api/x', 'API'],
      ['/api/x', 'API'],
      ['API'],
    ],
    // the regex of the matcher keeps its place between two names
    ['/api/g', 'api', 'series that fit the regex "/api/g"', ['api', '/api/orders'], ['api'], ['api', '/api/orders']],
    [
      'api|web',
      'api|web',
      'series that fit the regex "/^api|web$/"',
      ['api-x', 'x-web', 'web-x'],
      ['api-x', 'x-web'],
      ['api-x', 'x-web', 'web-x'],
    ],
    ['/api/ig', 'api', 'series that fit the regex "/api/ig" (Grafana cannot read it)', ['api'], [], ['api']],
    ['', 'api', 'series that fit the regex "" (Grafana cannot read it)', ['api', ''], [], ['api']],
    [
      String.raw`/^[\s\S]*?(?:api)[\s\S]*$/`,
      'api',
      String.raw`series whose name fits "^[\\s\\S]*?(?:api)[\\s\\S]*$" anywhere`,
      ['/api/orders', 'web'],
      ['/api/orders'],
      null,
    ],
  ])(
    'the override %s, sent again as %s with another color, reads as %s',
    (stored, sent, words, names, found, foundAfter) => {
      const { before, after, lines } = sides(stored, 'x', { override: sent, mapping: 'x' });
      expect(lines).toContain(
        `Panel "Requests": overrides: ${words}: color red -> series whose name fits ${JSON.stringify(sent)} anywhere: color blue`
      );
      expect(grafanaMatches(getIn(before.spec, overridePath), names)).toEqual(found);
      expect(grafanaMatches(getIn(after.spec, overridePath), names)).toEqual(foundAfter ?? found);
    }
  );

  test.each([
    [
      'err',
      'err',
      'text that fits "err" as a whole shows "Error"',
      ['err', 'error'],
      ['Error', 'error'],
      ['Failed', 'Failed'],
    ],
    [
      '/err/',
      'err',
      'the first part of a text that fits "err" turns into "Error"',
      ['an error'],
      ['an Erroror'],
      ['Failed'],
    ],
    [
      '/ERR/i',
      'ERR',
      'the first part of a text that fits "ERR" ignoring case turns into "Error"',
      ['an err'],
      ['an Error'],
      ['an err'],
    ],
    [
      String.raw`/^[\s\S]*?(?:err)[\s\S]*$/`,
      'err',
      'text that fits "err" anywhere shows "Error"',
      ['an error'],
      ['Error'],
      ['Failed'],
    ],
    // the group around a|b would not be the one that the tool writes
    [
      String.raw`/^[\s\S]*?(?:a)|(?:b)[\s\S]*$/`,
      'b',
      String.raw`the first part of a text that fits "^[\\s\\S]*?(?:a)|(?:b)[\\s\\S]*$" turns into "Error"`,
      ['xb'],
      ['xError'],
      ['Failed'],
    ],
    [
      '/err/g',
      'err',
      'text where the regex "/err/g" fits has what fits replaced by "Error"',
      ['err err'],
      ['Error Error'],
      ['Failed'],
    ],
    ['', 'x', 'text that fits "" as a whole shows "Error"', ['', 'a'], ['Error', 'a'], ['', 'a']],
    [
      'a|b',
      'a|b',
      'text where the regex "/^a|b$/" fits has what fits replaced by "Error"',
      ['ax'],
      ['Errorx'],
      ['Failed'],
    ],
  ])(
    'the value text %s, sent again as %s with another text, reads as %s',
    (stored, sent, words, values, shown, shownAfter) => {
      const { before, after, lines } = sides('/x/', stored, { override: 'x', mapping: sent });
      expect(lines).toContain(
        `Panel "Requests": value texts: ${words} -> text that fits ${JSON.stringify(sent)} anywhere shows "Failed"`
      );
      expect(values.map((value) => grafanaText(getIn(before.spec, mappingsPath), value))).toEqual(shown);
      expect(values.map((value) => grafanaText(getIn(after.spec, mappingsPath), value))).toEqual(shownAfter);
    }
  );

  test.each([
    ['error', '$&', 'error-12', 'Grafana fills $& from the match', 'error-12'],
    ['error-(.*)', 'Cost $1', 'error-12', 'Grafana fills $1 from the match', 'Cost 12'],
    ['error', 'Cost $$5', 'error-12', '$$ shows as $', 'Cost $5'],
    ['(e)(r)', '$12 $`|', 'error-12', 'Grafana fills $1, $` from the match', 'e2 |'],
    ['(?<code>\\d+)', 'Code $<code>', 'error-12', 'Grafana fills $<code> from the match', 'Code 12'],
    ['(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)', '$12', 'error-123456', 'Grafana fills $12 from the match', '6'],
    // without a group, without a named group, and with a lone $, String.replace keeps the text
    ['error', 'Cost $1 $<a> $', 'error-12', undefined, 'Cost $1 $<a> $'],
    ['error', 'Failed', 'error-12', undefined, 'Failed'],
  ])('a new value text for %s of %s reads as Grafana shows it', (pattern, text, value, template, shown) => {
    const after = edit(seeded, update(1, { mappings: [{ pattern, text }] }));
    const words = `text that fits ${JSON.stringify(pattern)} anywhere shows ${JSON.stringify(text)}`;
    expect(asText(diffDashboards(seeded, after))).toEqual([
      `Panel "Requests": value texts: text that fits "x" anywhere shows "Error" -> ${words}${
        template === undefined ? '' : ` (a replacement template: ${template})`
      }`,
    ]);
    expect(grafanaText(getIn(after.spec, mappingsPath), value)).toBe(shown);
  });

  test.each([
    [
      String.raw`/err-(\d+)/`,
      'Cost $1',
      String.raw`the first part of a text that fits "err-(\\d+)" turns into "Cost $1" (a replacement template: Grafana fills $1 from the match)`,
      'an err-12 x',
      'an Cost 12 x',
    ],
    [
      'err',
      '$&!',
      'text that fits "err" as a whole shows "$&!" (a replacement template: Grafana fills $& from the match)',
      'err',
      'err!',
    ],
    ['err', 'Cost $1', 'text that fits "err" as a whole shows "Cost $1"', 'err', 'Cost $1'],
  ])('a stored value text for %s of %s reads as Grafana shows it', (pattern, text, words, value, shown) => {
    const result = [...mappingsPath, 0, 'options'];
    const before = withValue(withValue(seeded, [...result, 'pattern'], pattern), [...result, 'result', 'text'], text);
    expect(asText(diffDashboards(before, edit(before, update(1, { mappings: [] }))))).toEqual([
      `Panel "Requests": value texts: ${words} -> none`,
    ]);
    expect(grafanaText(getIn(before.spec, mappingsPath), value)).toBe(shown);
  });

  test('a value text of an unreadable regex or of a value mapping has no replacement tokens', () => {
    const result = [...mappingsPath, 0, 'options'];
    const unreadable = withValue(
      withValue(seeded, [...result, 'pattern'], '/err/ig'),
      [...result, 'result', 'text'],
      '$&'
    );
    expect(asText(diffDashboards(unreadable, edit(unreadable, update(1, { mappings: [] }))))).toEqual([
      'Panel "Requests": value texts: text where the regex "/err/ig" (Grafana cannot read it) fits has what fits replaced by "$&" -> none',
    ]);
    expect(() => grafanaText(getIn(unreadable.spec, mappingsPath), 'err')).toThrow('not a valid regular expression');
    const after = edit(seeded, update(1, { mappings: [{ value: 'err', text: '$&' }] }));
    expect(asText(diffDashboards(seeded, after))).toEqual([
      'Panel "Requests": value texts: text that fits "x" anywhere shows "Error" -> "err" shows "$&"',
    ]);
    expect(grafanaText(getIn(after.spec, mappingsPath), 'err')).toBe('$&');
  });

  test('a matcher with the name of an object property is shown as it is stored', () => {
    const before = withValue(seeded, [...fieldConfig, 'overrides', 0, 'matcher', 'id'], 'toString');
    const lines = asText(diffDashboards(before, edit(before, update(1, { overrides: [] }))));
    expect(lines).toEqual([expect.stringContaining('"id":"toString"')]);
  });
});

test('the raw diff is a unified diff with a few lines of context', () => {
  const before = classicWith([{ id: 1, title: 'A', type: 'stat', fieldConfig: { defaults: { unit: 's' } } }]);
  expect(diffDashboards(before, edit(before, update(1, { unit: 'ms' }))).rawDiff).toBe(
    `@@ -8,7 +8,7 @@
       "type": "stat",
       "fieldConfig": {
         "defaults": {
-          "unit": "s"
+          "unit": "ms"
         }
       }
     }`
  );
});

const longSql = `SELECT *\nFROM orders\nWHERE note <> '${'x'.repeat(30_000)}'\n  AND id > 1`;

test.each([
  ['classic', classicWith([])],
  ['v2', v2Sample(ROWS)],
])('a new panel in %s shows its complete query', (format, document) => {
  const panel = { title: 'Orders', visualization: 'table', datasource: 'pg', queries: [{ query: longSql }] };
  const diff = diffDashboards(document, edit(document, { action: 'add_panel', panel }), () => 'Orders DB');
  const change = diff.changes.find(({ setting }) => setting === 'Panel "Orders": query A');
  expect(change).toEqual({
    setting: 'Panel "Orders": query A',
    before: null,
    after: `data source: "Orders DB", type "grafana-postgresql-datasource", uid "pg"
settings: {"rawQuery":true,"editorMode":"code","format":"table"}
rawSql:
${longSql}`,
  });
  expect(diff.changes[0]).toEqual({
    setting: 'Panel "Orders"',
    before: null,
    after: format === 'v2' ? 'table panel in row "First"' : 'table panel',
  });
  expect(diff.changes.at(-1)?.after).toMatch(/^\d+ more differences, shown in the raw diff only$/);
  expect(queries(diff)).toEqual([`new panel Orders ${format === 'v2' ? 7 : 1} A pg`]);
});

test('a changed query shows both sides completely', () => {
  const before = edit(classicSample(), update(2, { queries: [{ query: longSql }] }));
  const diff = diffDashboards(before, edit(before, update(2, { queries: [{ query: `${longSql} -- ` }] })));
  expect(diff.changes).toHaveLength(1);
  const { setting, before: old, after } = diff.changes[0];
  expect(setting).toBe('Panel "Orders": query A');
  expect(old).toBe(`data source: "Orders DB"\nsettings: {"format":"table","rawQuery":true}\nrawSql:\n${longSql}`);
  expect(after).toBe(`${old} -- `);
  expect(queries(diff)).toEqual(['changed panel Orders 2 A Orders DB']);
});

test.each([
  ['classic', classicSample()],
  ['v2', v2Sample(TABS)],
])('a removed panel in %s is named with its queries', (_, document) => {
  const diff = diffDashboards(document, edit(document, { action: 'remove_panel', panel_id: 1 }));
  expect(diff.changes[0]).toMatchObject({ setting: 'Panel "Requests"', after: null });
  expect(diff.changes[0].before).toMatch(/^timeseries panel/);
  expect(diff.changes[1]).toMatchObject({ setting: 'Panel "Requests": query A', after: null });
  expect(diff.changes[1].before).toContain('sum(rate(requests_total{job');
  expect(diff.changes.some(({ setting }) => setting === 'Other settings')).toBe(false);
  expect(diff.queries).toEqual([]);
});

test('a changed data source of an unchanged query counts as changed', () => {
  for (const document of [classicSample(), v2Sample()]) {
    const diff = diffDashboards(document, edit(document, update(1, { datasource: 'prom-2' })));
    expect(queries(diff)[0]).toBe('changed panel Requests 1 A prom-2');
    expect(diff.changes.find(({ setting }) => setting.endsWith('query A'))?.after).toContain('uid "prom-2"');
  }
});

test('a changed library binding shows the query even when both definitions use the same text', () => {
  const binding = (uid: string) => ({ uid, name: 'Shared' });
  const before = classicWith([{ id: 1, title: 'Requests', libraryPanel: binding('old') }]);
  const after = withValue(before, ['panels', 0, 'libraryPanel'], binding('next'));
  const datasource = { type: 'grafana-postgresql-datasource', uid: 'pg' };
  const definition = { datasource, targets: [{ refId: 'A', rawSql: 'SELECT 1', datasource }] };
  const library = new Map([
    ['old', definition],
    ['next', definition],
  ]);
  expect(affectedLibraryPanels(before, after).map(({ libraryPanel }) => libraryPanel?.uid)).toEqual(['next']);
  const diff = diffDashboards(before, after, undefined, library);
  expect(queries(diff)).toEqual(['changed panel Requests 1 A pg']);
  expect(diff.changes[diff.queries[0].change].after).toContain('rawSql:\nSELECT 1');
});

test('a classic query shows the data source that Grafana asks, not the one that it ignores', () => {
  const panel = { id: 1, title: 'A', type: 'table', datasource: { uid: 'my', type: 'mysql' } };
  const target = { refId: 'A', rawSql: 'DELETE', datasource: { uid: 'pg', type: 'grafana-postgresql-datasource' } };
  const diff = diffDashboards(classicWith([]), classicWith([{ ...panel, targets: [target] }]));
  expect(diff.changes.find(({ setting }) => setting === 'Panel "A": query A')?.after).toBe(
    'data source: type "mysql", uid "my"\nnot used, but written in the query: type "grafana-postgresql-datasource", uid "pg"\nrawSql:\nDELETE'
  );
  expect(queries(diff)).toEqual(['new panel A 1 A my']);

  // without a data source of the panel each query has its own
  const targets = [
    { refId: 'A', expr: 'up', datasource: { uid: 'prom' } },
    { refId: 'B', rawSql: 'x', datasource: { uid: 'pg' } },
  ];
  const second = diffDashboards(classicWith([]), classicWith([{ id: 1, title: 'A', type: 'table', targets }]));
  expect(queries(second)).toEqual(['new panel A 1 A prom', 'new panel A 1 B pg']);
});

describe('a changed variable', () => {
  const change = { action: 'update_variable', variable: { name: 'env', values: ['dev'] } };

  test('marks the queries that use it, directly or through another variable', () => {
    const diff = diffDashboards(classicSample(), edit(classicSample(), change));
    expect(queries(diff)).toEqual([
      'variable variable job prom',
      'variable panel Requests 1 A prom',
      'variable panel CPU of $job 5 A ${source}',
      'variable annotation Deploys prom',
    ]);
    const shown = diff.changes.find(({ setting }) => setting.startsWith('Panel "Requests": query A'));
    expect(shown?.setting).toBe('Panel "Requests": query A (uses the changed variable "job")');
    expect(shown?.before).toBe(shown?.after);
    expect(shown?.after).toContain('sum(rate(requests_total{job=~"$job"}[5m]))');
  });

  test.each(['$step', '${alias}'])('finds a changed dependency in the minimum interval %s', (interval) => {
    const list = [
      { name: 'step', type: 'constant', query: '5m' },
      { name: 'alias', type: 'constant', query: '$step' },
    ];
    const targets = [{ refId: 'A', expr: 'up' }];
    const classic = classicWith(
      [
        { id: 1, title: 'Requests', interval, targets },
        { id: 2, title: 'Other', targets },
      ],
      { templating: { list } }
    );
    const variables = list.map(({ name, query }) => ({ kind: 'ConstantVariable', spec: { name, query } }));
    const intervalPath = ['elements', 'panel-1', 'spec', 'data', 'spec', 'queryOptions', 'interval'];
    const v2 = withValue(withValue(v2Sample(), ['variables'], variables), intervalPath, interval);
    const updateStep = { action: 'update_variable', variable: { name: 'step', value: '10m' } };
    for (const before of [classic, v2]) {
      const diff = diffDashboards(before, edit(before, updateStep));
      expect(diff.queries).toMatchObject([{ reason: 'variable', kind: 'panel', panelId: 1, query: { refId: 'A' } }]);
      const shown = diff.changes[diff.queries[0].change];
      expect(shown.setting).toContain(`uses the changed variable "${interval === '$step' ? 'step' : 'alias'}"`);
      expect(shown.after).toContain(`minimum interval: "${interval}"\n`);
      expect(shown.before).toBe(shown.after);
    }
  });

  test('an edited minimum interval shows both intervals beside the affected query', () => {
    const before = v2Sample();
    const after = withValue(before, ['elements', 'panel-1', 'spec', 'data', 'spec', 'queryOptions', 'interval'], '2m');
    const diff = diffDashboards(before, after);
    expect(queries(diff)).toEqual(['changed panel Requests 1 A prom']);
    const shown = diff.changes[diff.queries[0].change];
    expect(shown.before).toContain('minimum interval: "1m"\n');
    expect(shown.after).toContain('minimum interval: "2m"\n');
  });

  test('in a row or tab of v2 counts too', () => {
    const changed = withValue(
      v2Sample(ROWS),
      ['layout', 'spec', 'rows', 1, 'spec', 'variables', 0, 'spec', 'query'],
      'c'
    );
    const diff = diffDashboards(v2Sample(ROWS), changed);
    expect(asText(diff)[0]).toBe('Variable "zone" in collapsed row "Second": values: a,b -> c');
    expect(queries(diff)).toEqual(['variable panel CPU 5 A prom']);
  });

  test('in a row that is closed now is not taken for another variable', () => {
    const opened = withValue(v2Sample(ROWS), ['layout', 'spec', 'rows', 1, 'spec', 'collapse'], false);
    const diff = diffDashboards(v2Sample(ROWS), opened);
    expect(diff.changes.filter(({ setting }) => setting.startsWith('Variable'))).toEqual([]);
    expect(diff.queries).toEqual([]);
  });

  test.each(['$env', '${env}', '${env:csv}', '${env.text}', '[[env]]', '[[env:raw]]'])('is found as %s', (use) => {
    const before = classicWith([{ id: 1, title: 'A', targets: [{ refId: 'A', expr: `up{env="${use}"}` }] }], {
      templating: { list: [{ name: 'env', type: 'constant', query: '1' }] },
    });
    const after = edit(before, { action: 'remove_variable', variable: { name: 'env' } });
    expect(queries(diffDashboards(before, after))).toEqual(['variable panel A 1 A']);
  });

  test('that chooses the data source counts, one that only looks different does not', () => {
    const before = classicSample();
    const source = withValue(before, ['templating', 'list', 2, 'current'], { text: 'B', value: 'prom-2' });
    expect(queries(diffDashboards(before, source))).toEqual(['variable panel CPU of $job 5 A ${source}']);
    const label = edit(before, { action: 'update_variable', variable: { name: 'env', label: 'Environment' } });
    expect(diffDashboards(before, label).queries).toEqual([]);
  });

  test('that filters a data source changes each of its queries', () => {
    const filter = { name: 'f', type: 'adhoc', datasource: { uid: 'loki', type: 'loki' }, filters: [] };
    const before = withValue(classicSample(), ['templating', 'list', 4], filter);
    const after = withValue(before, ['templating', 'list', 4, 'filters'], [{ key: 'a', operator: '=', value: 'b' }]);
    expect(queries(diffDashboards(before, after))).toEqual([
      // its data source has only a name, so nothing says that the filter is not for it
      'variable panel Orders 2 A Orders DB',
      'variable panel Errors in percent 3 B loki',
      // a variable chooses its source, and that can be the one of the filter
      'variable panel CPU of $job 5 A ${source}',
      'variable panel Log lines 8 A loki',
    ]);
  });

  test.each([
    ['of the filter', '${ds}', 'loki'],
    ['of the query', 'loki', '${ds}'],
    ['of both, in two notations', '$ds', '[[ds]]'],
  ])('that filters a data source counts also where a variable is the source %s', (_, ofFilter, ofQuery) => {
    const query = {
      kind: 'PanelQuery',
      spec: {
        refId: 'A',
        query: { kind: 'DataQuery', group: 'loki', datasource: { name: ofQuery }, spec: { expr: 'x' } },
      },
    };
    const filter = {
      kind: 'AdhocVariable',
      group: 'loki',
      datasource: { name: ofFilter },
      spec: { name: 'f', filters: [] },
    };
    const v2 = withValue(
      withValue(v2Sample(), ['elements', 'cpu', 'spec', 'data', 'spec', 'queries'], [query]),
      ['variables'],
      [filter]
    );
    const datasource = { type: 'loki', uid: ofQuery };
    const classic = classicWith([{ id: 5, title: 'CPU', datasource, targets: [{ refId: 'A', expr: 'x' }] }], {
      templating: { list: [{ name: 'f', type: 'adhoc', datasource: { type: 'loki', uid: ofFilter }, filters: [] }] },
    });
    for (const before of [v2, classic]) {
      const after = edit(before, { action: 'remove_variable', variable: { name: 'f' } });
      expect(queries(diffDashboards(before, after))).toContain(`variable panel CPU 5 A ${ofQuery}`);
    }
  });

  test.each([
    ['classic', classicSample()],
    ['v2', v2Sample()],
  ])('marks the queries of a library panel in %s, when its definition is given', (_, before) => {
    const datasource = { type: 'grafana-postgresql-datasource', uid: 'pg' };
    const definition = {
      datasource,
      targets: [
        { refId: 'A', rawSql: "SELECT '$env'", datasource },
        { refId: 'B', rawSql: 'SELECT 1', datasource },
      ],
    };
    const diff = diffDashboards(before, edit(before, change), undefined, new Map([['lib-1', definition]]));
    expect(queries(diff)).toContain('variable panel Shared 6 A pg');
    expect(queries(diff)).not.toContain('variable panel Shared 6 B pg');
    const shown = diff.changes.find(({ setting }) => setting.startsWith('Panel "Shared"'));
    expect(shown?.setting).toBe('Panel "Shared": query A (uses the changed variable "env")');
    expect(shown?.after).toBe('data source: type "grafana-postgresql-datasource", uid "pg"\nrawSql:\nSELECT \'$env\'');
    expect(shown?.before).toBe(shown?.after);
  });

  test('that refers to itself ends', () => {
    const list = [
      { name: 'a', type: 'custom', query: '$b' },
      { name: 'b', type: 'custom', query: '$a' },
    ];
    const before = classicWith([], { templating: { list } });
    expect(diffDashboards(before, withValue(before, ['templating', 'list', 0, 'query'], '$b,1')).isEmpty).toBe(false);
  });
});

test('a new SQL variable is shown with its query, because it runs on every view too', () => {
  const variable = { name: 'shop', type: 'query', datasource: 'pg', query: 'SELECT name\nFROM shops' };
  for (const document of [classicSample(), v2Sample()]) {
    const diff = diffDashboards(document, edit(document, { action: 'add_variable', variable }));
    expect(queries(diff)).toEqual(['new variable shop pg']);
    expect(asText(diff)).toContainEqual(
      'Variable "shop": query: null -> data source: type "grafana-postgresql-datasource", uid "pg"\n' +
        `${document.format === 'v2' ? '__legacyStringValue' : 'query'}:\nSELECT name\nFROM shops`
    );
  }
});

test('a new visualization shows the options that go and come', () => {
  for (const document of [classicSample(), v2Sample()]) {
    const diff = diffDashboards(document, edit(document, update(1, { visualization: 'stat' })));
    const options = diff.changes.find(({ setting }) => setting === 'Panel "Requests": options of the visualization');
    expect(options?.before).toContain('"legend": {"showLegend":true');
    expect(options?.before).toContain('custom "drawStyle": "line"');
    expect(options?.after).toContain('"reduceOptions": {"calcs":["lastNotNull"],"fields":"","values":false}');
    expect(diff.queries).toEqual([]);
  }
});

test('panels that move are one entry', () => {
  const panel = { title: 'New', visualization: 'logs', datasource: 'loki', queries: [{ query: '{a="b"}' }] };
  const diff = diffDashboards(
    classicSample(),
    edit(classicSample(), { action: 'add_panel', after_panel_id: 3, panel })
  );
  expect(diff.changes.find(({ setting }) => setting.startsWith('Position'))).toEqual({
    setting: 'Position of 6 panels',
    before:
      'Panel "CPU of $job": column 0, line 17\nPanel "Shared": column 0, line 23\nPanel "Log lines": column 0, line 30\nPanel "Notes": column 0, line 38\nRow "Per job": column 0, line 16\nRow "Details": column 0, line 29',
    after:
      'Panel "CPU of $job": column 0, line 27\nPanel "Shared": column 0, line 33\nPanel "Log lines": column 0, line 40\nPanel "Notes": column 0, line 48\nRow "Per job": column 0, line 26\nRow "Details": column 0, line 39',
  });
});

test('panels with the same title are told apart', () => {
  const same = (id: number) => ({ id, title: 'Same', type: 'stat' });
  const before = classicWith([same(1), same(2)]);
  expect(asText(diffDashboards(before, edit(before, update(2, { unit: 's' }))))).toEqual([
    'Panel "Same" (id 2): unit: null -> s',
  ]);
});

test('hidden characters are escapes in the settings, the queries and the raw diff', () => {
  const hidden = [
    '\u202e',
    '\u200b',
    '\u0000',
    '\u001b',
    '\u00a0',
    '\u2028',
    '\ufeff',
    '\u3164',
    '\r',
    '\t',
    '\ud800',
    '\u{e0001}',
  ];
  const value = `a${hidden.join('')}b`;
  const document = createDashboard(
    {
      title: value,
      tags: [value],
      variables: [{ name: 'v', type: 'constant', value }],
      panels: [{ title: value, visualization: 'stat', datasource: 'pg', queries: [{ query: `SELECT\n${value}` }] }],
    },
    resolve
  );
  const { changes, rawDiff } = diffDashboards(null, document, () => value);
  const shown = JSON.stringify(changes.map(({ setting, after }) => [setting, after]).flat()) + rawDiff;
  expect(shown).not.toMatch(/(?![\n ])[\p{C}\p{Z}\u3164\ufeff]/u);
  expect(changes.find(({ setting }) => setting === 'Dashboard: title')?.after).toBe(
    'a\\u202e\\u200b\\u0000\\u001b\\u00a0\\u2028\\ufeff\\u3164\\u000d\\u0009\\ud800\\udb40\\udc01b'
  );
  expect(changes.find(({ setting }) => setting.endsWith('query A'))?.after).toContain('rawSql:\nSELECT\na\\u202e');
  expect(JSON.parse(applyPatch([], rawDiff).join('\n'))).toEqual(document.spec);
});

test('a hidden character and its escape written out look different', () => {
  const title = (text: string) => ({ format: 'classic' as const, spec: { ...classicWith([]).spec, title: text } });
  const shown = ['\u202e', '\\u202e', '\\\\u202e', '\\\u202e', '\\d+ \\n'].map(
    (text) => diffDashboards(classicWith([]), title(text)).changes[0].after
  );
  expect(new Set(shown).size).toBe(5);
  expect(shown[4]).toBe('\\d+ \\n');
});

test('text of the dashboard cannot look like another line of a query', () => {
  const forged = 'SELECT 1\ndata source: "Safe DB"';
  const panel = { title: 'x": query B', visualization: 'table', datasource: 'pg', queries: [{ query: forged }] };
  const diff = diffDashboards(null, createDashboard({ title: 'T', panels: [panel] }, resolve), () => 'a"\ntype "x');
  const change = diff.changes.find(({ setting }) => setting.endsWith('query A'));
  expect(change?.setting).toBe('Panel "x\\": query B": query A');
  expect(change?.after?.split('\n')[0]).toBe(
    'data source: "a\\"\\ntype \\"x", type "grafana-postgresql-datasource", uid "pg"'
  );
  expect(change?.after?.endsWith(`\nrawSql:\n${forged}`)).toBe(true);
});

test('a line break stays only where several lines are normal, and is an escape everywhere else', () => {
  const lines = 'One\nfolder: none';
  const description = {
    title: lines,
    description: lines,
    panels: [{ title: lines, description: lines, visualization: 'text', text: lines }],
  };
  const { changes } = diffDashboards(null, createDashboard(description, resolve));
  const shown = changes.filter(({ after }) => after?.includes('One'));
  expect(shown.map(({ setting, after }) => [setting, after])).toEqual([
    ['Dashboard: title', String.raw`"One\nfolder: none"`],
    ['Dashboard: description', lines],
    [String.raw`Panel "One\nfolder: none": description`, lines],
    [String.raw`Panel "One\nfolder: none": text`, lines],
  ]);
});

test('another order of keys or panels is a difference too', () => {
  const [first, second] = [
    { id: 1, title: 'A' },
    { id: 2, title: 'B' },
  ];
  for (const panels of [
    [second, first],
    [{ title: 'A', id: 1 }, second],
  ]) {
    const diff = diffDashboards(classicWith([first, second]), classicWith(panels));
    expect(diff.isEmpty).toBe(false);
    expect(asText(diff)).toEqual(['Other settings: null -> 1 more difference, shown in the raw diff only']);
  }
});

test('thresholds are shown in words, unless the words would leave something out', () => {
  const panel = (thresholds: object) => classicWith([{ id: 1, title: 'A', fieldConfig: { defaults: { thresholds } } }]);
  const steps = [
    { color: 'green', value: null },
    { color: 'red', value: 80 },
  ];
  const diff = diffDashboards(panel({ mode: 'absolute', steps }), panel({ mode: 'percentage', steps }));
  expect(asText(diff)).toEqual([
    'Panel "A": thresholds: "green" as the base, "red" from 80 -> {"mode":"percentage","steps":[{"color":"green","value":null},{"color":"red","value":80}]}',
  ]);
});

test('a changed annotation query of v2 is shown', () => {
  const query = { kind: 'DataQuery', group: 'prometheus', datasource: { name: 'prom' }, spec: { expr: 'up' } };
  const annotation = { kind: 'AnnotationQuery', spec: { name: 'Deploys', query } };
  const before = withValue(v2Sample(), ['annotations'], [annotation]);
  const after = withValue(before, ['annotations', 0, 'spec', 'query', 'spec', 'expr'], 'down');
  const diff = diffDashboards(before, after);
  expect(queries(diff)).toEqual(['changed annotation Deploys prom']);
  expect(diff.changes).toHaveLength(1);
  expect(diff.changes[0]).toMatchObject({ setting: 'Annotation "Deploys": query' });
});

test('values that print alike are shown as JSON', () => {
  const titled = (title: unknown) => classicWith([{ id: 1, title: 'A', description: title }]);
  expect(asText(diffDashboards(titled('5'), titled(5)))).toEqual(['Panel "A": description: "5" -> 5']);
});

test('dashboards of different formats are not compared', () => {
  expect(() => diffDashboards(classicSample(), v2Sample())).toThrow('The two dashboards have different formats.');
});

const samples: Array<[string, DashboardDocument]> = [
  ['classic', classicSample()],
  ['v2 with a grid', v2Sample()],
  ['v2 with tabs and rows', v2Sample(TABS)],
];

test.each(samples)(
  'whatever changes in %s is in the raw diff, and in the settings or their count',
  (_, document) => {
    const { format, spec } = document;
    const original = formatSpec(spec);
    const problems: string[] = [];
    for (const path of allPaths(spec)) {
      const value = getIn(spec, path);
      const isObjectValue = typeof value === 'object' && value !== null && !Array.isArray(value);
      const changed = [
        setIn(spec, path, 'MARK'),
        setIn(spec, path, { MARK: 1 }),
        setIn(spec, path, ['MARK']),
        ...(isObjectValue ? [setIn(spec, [...path, 'MARK'], 1)] : []),
      ];
      for (const next of changed as JsonObject[]) {
        // the typings allow no such value, but a saved dashboard can have it
        const other: DashboardDocument = { format, spec: next };
        const modified = formatSpec(next);
        for (const [before, after, side, from, to] of [
          [document, other, 'after', original, modified],
          [other, document, 'before', modified, original],
        ] as const) {
          const { changes, rawDiff } = diffDashboards(before, after);
          const patched = applyPatch(from.split('\n'), rawDiff).join('\n');
          // what is removed as a whole is named, but not described
          const isCounted = changes.some(
            ({ setting, after: shown }) =>
              setting === 'Other settings' ||
              (side === 'before' && shown === null && /^(Panel|Variable) [^:]*$/.test(setting))
          );
          const isShown = changes.some((change) => `${change.setting}${change[side]}`.includes('MARK'));
          if (patched !== to || !(isShown || isCounted)) {
            problems.push(`${side} ${path.join('/')}: ${JSON.stringify(getIn(next, path))}`);
          }
        }
      }
      const without: DashboardDocument = { format, spec: removeIn(spec, path) as JsonObject };
      if (getIn(spec, path) !== undefined && diffDashboards(document, without).changes.length === 0) {
        problems.push(`removed ${path.join('/')}`);
      }
    }
    expect(problems).toEqual([]);
  },
  15000
);

test.each(samples)('no field of a new part of %s is passed over', (_, document) => {
  const { format, spec } = document;
  const { panels } = readDashboard(document);
  const starts = [null, applyEdits(document, [{ action: 'remove_panel', panel_id: panels[0].id }], resolve)];
  const problems: string[] = [];
  for (const before of starts) {
    const countOf = ({ changes }: DashboardDiff) =>
      Number(/^\d+/.exec(changes.find(({ setting }) => setting === 'Other settings')?.after ?? '0'));
    const usual = countOf(diffDashboards(before, document));
    for (const path of allPaths(spec)) {
      const value = getIn(spec, path);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const after = { format, spec: setIn(spec, [...path, 'MARK'], 1) as JsonObject };
        const diff = diffDashboards(before, after);
        if (!diff.changes.some((change) => change.after?.includes('MARK')) && countOf(diff) !== usual + 1) {
          problems.push(`${before ? 'new panel' : 'new dashboard'}: ${path.join('/')}`);
        }
      }
    }
  }
  expect(problems).toEqual([]);
});

function allPaths(value: unknown, path: JsonPath = []): JsonPath[] {
  if (typeof value !== 'object' || value === null) {
    return [path];
  }
  const inner = Array.isArray(value)
    ? value.flatMap((item, index) => allPaths(item, [...path, index]))
    : Object.entries(value).flatMap(([key, item]) => allPaths(item, [...path, key]));
  return path.length > 0 ? [path, ...inner] : inner;
}

test('a v2 dashboard opened from its samples is what the diff reads', () => {
  expect(openDashboard('v2', v2Sample().spec).format).toBe('v2');
});
