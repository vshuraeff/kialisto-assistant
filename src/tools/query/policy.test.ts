import { describe, expect, test } from 'bun:test';
import { parseReadOnlySqlSources, queryRunsWithoutApproval, SQL_SOURCE_TYPES, type QueryOrigin } from './policy';
import { RELATION_KINDS, type RelationKind } from './sqlCatalog';

const STORED: Array<RelationKind | undefined> = ['table', 'materialized view'];

const MARKED = ['marked'];

function runs(origin: QueryOrigin, type: string, uid = 'other', relation?: RelationKind) {
  return queryRunsWithoutApproval({ origin, relation, datasource: { uid, type } }, MARKED);
}

const LISTED = ['prometheus', 'loki', 'tempo'];
const UNLISTED = [
  'elasticsearch',
  'influxdb',
  'grafana-clickhouse-datasource',
  'postgres',
  'grafana',
  '__expr__',
  '-- Mixed --',
  'Prometheus',
  'prometheus ',
  'MYSQL',
  'constructor',
  '__proto__',
  '',
];

test('the SQL types are the three that an operator can mark', () => {
  expect(SQL_SOURCE_TYPES).toEqual(['grafana-postgresql-datasource', 'mysql', 'mssql']);
});

test.each(['prometheus', 'mysql', 'postgres'])(
  'a compiled read of stored rows on %p runs without approval, marked or not',
  (type) => {
    for (const uid of ['marked', 'other']) {
      for (const kind of STORED) {
        expect(runs('compiled', type, uid, kind)).toBe(true);
      }
    }
  }
);

const ALL: typeof STORED = [...RELATION_KINDS, 'unknown', undefined, 'TABLE' as RelationKind];
const OTHERS = ALL.filter((kind) => !STORED.includes(kind));

test.each(OTHERS)('a compiled read of the kind %p runs without approval only on a marked SQL source', (kind) => {
  for (const type of [...LISTED, ...SQL_SOURCE_TYPES, ...UNLISTED]) {
    expect(runs('compiled', type, 'other', kind)).toBe(false);
    expect(runs('compiled', type, 'marked', kind)).toBe(SQL_SOURCE_TYPES.includes(type));
  }
});

test.each(LISTED)('a model query on %p runs without approval', (type) => {
  expect(runs('model', type)).toBe(true);
  expect(runs('model', type, 'marked')).toBe(true);
});

test.each(SQL_SOURCE_TYPES)('a model query on %p runs without approval only on a marked source', (type) => {
  expect(runs('model', type)).toBe(false);
  expect(runs('model', type, 'marked')).toBe(true);
  expect(runs('model', type, 'Marked')).toBe(false);
  expect(runs('model', type, 'mark')).toBe(false);
  expect(queryRunsWithoutApproval({ origin: 'model', datasource: { uid: 'marked', type } }, [])).toBe(false);
});

test.each(UNLISTED)('a model query on %p needs approval, also when its uid is marked', (type) => {
  expect(runs('model', type)).toBe(false);
  expect(runs('model', type, 'marked')).toBe(false);
});

test('an origin that does not exist needs approval', () => {
  expect(runs('Compiled' as QueryOrigin, 'prometheus', 'marked')).toBe(false);
  expect(runs('saved' as QueryOrigin, 'mysql', 'other')).toBe(false);
});

describe('parseReadOnlySqlSources', () => {
  test('reads the uids and ignores other settings', () => {
    expect(parseReadOnlySqlSources({ provider: 'x', readOnlySqlSources: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(parseReadOnlySqlSources({ readOnlySqlSources: [] })).toEqual([]);
  });

  test.each([
    undefined,
    null,
    'a',
    ['a'],
    {},
    { readonlysqlsources: ['a'] },
    { readOnlySqlSources: null },
    { readOnlySqlSources: true },
    { readOnlySqlSources: 'a' },
    { readOnlySqlSources: { 0: 'a', length: 1 } },
    { readOnlySqlSources: ['a', ''] },
    { readOnlySqlSources: ['a', 1] },
    { readOnlySqlSources: ['a', null] },
    { readOnlySqlSources: ['a', ['b']] },
  ])('gives an empty list for %j', (jsonData) => {
    expect(parseReadOnlySqlSources(jsonData)).toEqual([]);
  });
});
