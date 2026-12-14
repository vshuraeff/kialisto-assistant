import { describe, expect, test } from 'bun:test';
import { dataFrameFromJSON, FieldType, type DataFrameJSON } from '@grafana/data';

import { describeFrames } from './frames';

const series = (values: unknown[], labels?: Record<string, string>): DataFrameJSON => ({
  schema: {
    fields: [
      { name: 'Time', type: FieldType.time },
      { name: 'Value', type: FieldType.number, labels },
    ],
  },
  data: { values: [values.map((_, index) => index * 60_000), values] },
});

function describeJson(frames: DataFrameJSON[], maxChars = 2000) {
  return describeFrames(
    frames.map((frame) => dataFrameFromJSON(frame)),
    { maxChars }
  );
}

test('gives statistics and a few samples of a series, without missing values', () => {
  const values = Array.from({ length: 100 }, (_, index) => (index === 50 ? null : index));
  expect(describeJson([series(values, { __name__: 'load', host: 'a"b' })]).text).toBe(
    [
      '1 series.',
      'load{host="a\\"b"} points=99 min=0 max=99 avg=49.4949 first=0 last=99 samples: ' +
        '1970-01-01T00:00:00Z=0, 1970-01-01T00:25:00Z=25, 1970-01-01T00:49:00Z=49, 1970-01-01T01:15:00Z=75, 1970-01-01T01:39:00Z=99',
    ].join('\n')
  );
});

test('keeps NaN and infinity apart from the statistics', () => {
  const frame = series([1, null, null, 3]);
  const entities = [null, { NaN: [1], Inf: [2] }];
  const { text } = describeJson([{ ...frame, data: { values: frame.data?.values ?? [], entities } }]);
  expect(text).toContain('points=4 NaN=1 min=1 max=Infinity');
});

test.each([
  [[null, null], 'no values'],
  [[7], '= 7 at 1970-01-01T00:00:00Z'],
  [[7, 7, 7], 'points=3 all=7'],
])('describes the values %j', (values, text) => {
  expect(describeJson([series(values)]).text).toContain(text);
});

test('keeps the series with the largest values when not all fit', () => {
  const frames = Array.from({ length: 100 }, (_, index) => series([index, index + 1], { pod: `p${index}` }));
  const { text, truncated } = describeJson(frames, 900);
  expect(text.length).toBeLessThanOrEqual(900);
  expect(truncated).toBe(true);
  expect(text.split('\n')[2]).toContain('{pod="p99"}');
  const shown = text.split('\n').length - 2;
  expect(text).toContain(`Only the ${shown} series with the largest maximum are shown, ${100 - shown} are left out.`);
});

test('summarizes a long table and shows its first rows', () => {
  const rows = Array.from({ length: 500 }, (_, index) => index);
  const { text, truncated } = describeJson(
    [
      {
        schema: {
          fields: [
            { name: 'n', type: FieldType.number },
            { name: 't', type: FieldType.string },
          ],
        },
        data: { values: [rows, rows.map((row) => `a "b"\n${row}`)] },
      },
    ],
    600
  );
  expect(text.length).toBeLessThanOrEqual(600);
  expect(truncated).toBe(true);
  expect(text).toContain('500 rows. Columns: ["n","t"]\nAll 500 rows, column "n": points=500 min=0 max=499 avg=249.5');
  expect(text).toContain('\n[0,"a \\"b\\"\\n0"]\n');
  expect(JSON.parse(text.split('\n').at(-1) ?? '')).toHaveLength(2);
});

test('never cuts a line of its own by accident, whatever the size', () => {
  const frames = Array.from({ length: 300 }, (_, index) => series([index, 0], { pod: `p${index}` }));
  const rows = Array.from({ length: 2000 }, (_, index) => index);
  const table = { schema: { fields: [{ name: 'n', type: FieldType.number }] }, data: { values: [rows] } };
  for (let maxChars = 600; maxChars < 900; maxChars++) {
    for (const { text, truncated } of [describeJson(frames, maxChars), describeJson([table], maxChars)]) {
      expect(text.length).toBeLessThanOrEqual(maxChars);
      expect(text).not.toContain('[truncated:');
      expect(truncated).toBe(true);
    }
  }
  expect(describeJson([table], 900).text).toContain('All 2000 rows, column "n": points=2000 min=0 max=1999');
});

test('shares the room between results of different kinds and passes on notices', () => {
  const table: DataFrameJSON = {
    schema: {
      fields: [{ name: 'x', type: FieldType.string }],
      meta: { notices: [{ severity: 'warning', text: 'cut\nhere' }] },
    },
    data: { values: [Array.from({ length: 100 }, () => 'y'.repeat(50))] },
  };
  const { text } = describeJson([table, series([1, 2]), table], 1200);
  expect(text.length).toBeLessThanOrEqual(1200);
  expect(text).toMatch(/^Warning of the data source: "cut\\nhere"\n1 series\.\n/);
  expect(text.match(/100 rows\./g)).toHaveLength(2);
});

test('names the severity of a notice, and shows errors and warnings before the others', () => {
  const notices = (list: Array<['info' | 'warning' | 'error', string]>): DataFrameJSON => ({
    schema: {
      fields: [{ name: 'x', type: FieldType.string }],
      meta: { notices: list.map(([severity, text]) => ({ severity, text })) },
    },
    data: { values: [['a']] },
  });
  expect(
    describeJson([
      notices([
        ['info', 'i1'],
        ['warning', '2 items dropped'],
        ['info', 'i2'],
        ['error', 'e1'],
      ]),
    ]).text
  ).toMatch(
    /^Error of the data source: "e1"\nWarning of the data source: "2 items dropped"\nNotice of the data source: "i1"\n/
  );
  // a warning never stays behind the cap because of the notices before it
  const capped = describeJson([
    notices([
      ['info', 'i1'],
      ['info', 'i2'],
      ['info', 'i3'],
      ['warning', 'w1'],
      ['error', 'e1'],
    ]),
  ]);
  expect(capped).toEqual(
    expect.objectContaining({ truncated: true, text: expect.stringContaining('2 more notices are not shown.') })
  );
  expect(capped.text.split('\n').slice(0, 4)).toEqual([
    'Error of the data source: "e1"',
    'Warning of the data source: "w1"',
    'Notice of the data source: "i1"',
    '2 more notices are not shown.',
  ]);
  // one text from two frames counts once, with the higher severity
  expect(describeJson([notices([['info', 'same']]), notices([['warning', 'same']])]).text).toMatch(
    /^Warning of the data source: "same"\n1 rows\./
  );
});

test('prints a time that Date cannot hold as a number', () => {
  const frame = { schema: { fields: [{ name: 't', type: FieldType.time }] }, data: { values: [[9e15, 0]] } };
  expect(describeJson([frame]).text).toContain('["9000000000000000"]\n["1970-01-01T00:00:00Z"]');
});

describe('an omission', () => {
  const table = (type: FieldType, values: unknown[], notices: string[] = []): DataFrameJSON => ({
    schema: { fields: [{ name: 'x', type }], meta: { notices: notices.map((text) => ({ severity: 'info', text })) } },
    data: { values: [values] },
  });
  const nested = (count: number): DataFrameJSON => ({
    schema: { fields: [{ name: 'id', type: FieldType.number }] },
    data: { values: [Array.from({ length: count }, (_, index) => index)] },
  });
  const logs = (line: string, labels: object): DataFrameJSON => ({
    schema: {
      meta: { custom: { frameType: 'LabeledTimeValues' } },
      fields: [
        { name: 'labels', type: FieldType.other },
        { name: 'Time', type: FieldType.time },
        { name: 'Line', type: FieldType.string },
      ],
    },
    data: { values: [[labels], [0], [line]] },
  });
  const x = (count: number) => 'x'.repeat(count);

  // the first frame has the omission, the second is complete
  test.each<[string, DataFrameJSON[], DataFrameJSON[], string]>([
    ['a cell', [table(FieldType.string, [x(301)])], [table(FieldType.string, [x(300)])], 'x... (+1 characters)"]'],
    [
      'a list in a cell',
      [table(FieldType.other, [[x(300)]])],
      [table(FieldType.other, [[x(290)]])],
      '... (+4 characters)"]',
    ],
    [
      'a table in a cell',
      [table(FieldType.other, [[nested(5)]])],
      [table(FieldType.other, [[nested(3)]])],
      '[["first 3 of 5 rows",{"id":0},{"id":1},{"id":2}]]',
    ],
    ['a log line', [logs(x(501), {})], [logs(x(500), {})], '(+1 characters)"'],
    ['a label of a log line', [logs('a', { b: x(301) })], [logs('a', { b: x(300) })], '(+1 characters)"'],
    ['a label of a series', [series([1], { a: x(301) })], [series([1], { a: x(300) })], '(+1 characters)"'],
    [
      'a notice',
      [table(FieldType.string, ['a'], [x(301)])],
      [table(FieldType.string, ['a'], [x(300)])],
      '(+1 characters)"',
    ],
    [
      'notices',
      [table(FieldType.string, ['a'], ['1', '2', '3', '4', '5'])],
      [table(FieldType.string, ['a'], ['1', '2', '3', '3'])],
      '"3"\n2 more notices are not shown.',
    ],
    [
      'tables',
      Array(7).fill(table(FieldType.string, ['a'])),
      Array(5).fill(table(FieldType.string, ['a'])),
      '2 more tables are not shown.',
    ],
  ])('of %s is named and marks the result', (_, short, complete, text) => {
    expect(describeJson(short)).toEqual({ text: expect.stringContaining(text), truncated: true });
    expect(describeJson(complete)).toEqual({
      text: expect.not.stringMatching(/characters\)|more|first \d/),
      truncated: false,
    });
  });

  test('of the rows of a nested table stays visible when the cell is cut too', () => {
    const wide = { ...nested(5), schema: { fields: [{ name: x(200), type: FieldType.number }] } };
    expect(describeJson([table(FieldType.other, [[wide]])]).text).toContain('first 3 of 5 rows');
  });

  test('of samples, of statistics and of the end of one long line', () => {
    const many = Array.from({ length: 12 }, (_, index) => series([1, 2, 3], { pod: `p${index}` }));
    const samples = describeJson(many, 1500);
    expect(samples).toEqual({
      text: expect.stringMatching(/^12 series\. Their samples are left out\.\n/),
      truncated: true,
    });
    expect(samples.text.split('\n')).toHaveLength(13);

    const numbers = Array.from({ length: 7 }, (_, index) => ({ name: `n${index}`, type: FieldType.number }));
    const rows = Array.from({ length: 200 }, (_, index) => index);
    const wide = describeJson([{ schema: { fields: numbers }, data: { values: numbers.map(() => rows) } }]);
    expect(wide).toEqual({
      text: expect.stringContaining('2 more number columns have no statistics here.'),
      truncated: true,
    });

    const line = describeJson([logs(x(500), {})], 400);
    const [, cut, left] = /(x+) \[line cut here, (\d+) characters left out\]/.exec(line.text) ?? [];
    expect(line.truncated).toBe(true);
    // the closing quote is left out too
    expect(cut.length + Number(left)).toBe(501);
  });
});

test('writes nothing that a source sends in place of a time', () => {
  const frame: DataFrameJSON = {
    schema: {
      meta: { custom: { frameType: 'LabeledTimeValues' } },
      fields: [
        { name: 'Time', type: FieldType.time },
        { name: 'Line', type: FieldType.string },
      ],
    },
    data: { values: [['no\ntime'], ['a']] },
  };
  expect(describeJson([frame]).text).toBe('1 log lines, newest first: time, labels that differ, line.\nNaN "a"');
});

test.each([0, 1, 50, 200])('never exceeds %i characters', (maxChars) => {
  expect(describeJson([series([1, 2], { a: 'x'.repeat(500) })], maxChars).text.length).toBeLessThanOrEqual(maxChars);
});
