import { beforeEach, expect, it } from 'bun:test';
import { config } from '@grafana/runtime';

import type { PanelQuery } from '../../contracts';
import { findCompiledRead, rememberCompiledRead } from './compiledReads';

const QUERY: PanelQuery = {
  refId: 'A',
  datasource: { uid: 'pg', type: 'grafana-postgresql-datasource' },
  rawSql: 'SELECT "id" FROM "public"."orders" LIMIT 10',
  rawQuery: true,
  editorMode: 'code',
  format: 'table',
};
const RANGE = { fromMs: 1_700_000_000_000, toMs: 1_700_003_600_000 };
const PAGE_USER = { isSignedIn: true, id: 3, orgId: 1, orgRole: 'Viewer' };
const CHECK = async () => true;

beforeEach(() => {
  Object.assign(config.bootData.user, PAGE_USER);
});

it('holds for exactly that query and range, whatever the order of the keys', () => {
  rememberCompiledRead(QUERY, RANGE, CHECK);
  const { format, refId, ...rest } = QUERY;
  expect(findCompiledRead([{ format, ...rest, refId }], RANGE)).toBe(CHECK);
  expect(findCompiledRead([{ ...QUERY, hide: true }], RANGE)).toBeUndefined();
  expect(findCompiledRead([QUERY], { ...RANGE, toMs: RANGE.toMs + 1 })).toBeUndefined();
  expect(findCompiledRead([QUERY, QUERY], RANGE)).toBeUndefined();
});

it.each([{ id: 4 }, { orgId: 2 }, { orgRole: 'Admin' }, { isSignedIn: false }])(
  'holds for no other user, organization or role of the page (%j)',
  (change) => {
    rememberCompiledRead(QUERY, RANGE, CHECK);
    Object.assign(config.bootData.user, change);
    expect(findCompiledRead([QUERY], RANGE)).toBeUndefined();
  }
);

it.each(["region = 'US$'", 'region = $region', 'region = [[region]]'])(
  'remembers no statement in which Grafana could put the value of a variable: %s',
  (condition) => {
    const query = { ...QUERY, rawSql: `SELECT "id" FROM "public"."orders" WHERE ${condition}` };
    expect(rememberCompiledRead(query, RANGE, CHECK)).toBe(false);
    expect(findCompiledRead([query], RANGE)).toBeUndefined();
  }
);

it('a page that was loaded again remembers nothing', async () => {
  rememberCompiledRead(QUERY, RANGE, CHECK);
  const path = './compiledReads.ts?reload';
  const reloaded: typeof import('./compiledReads') = await import(path);
  expect(reloaded.findCompiledRead([QUERY], RANGE)).toBeUndefined();
  expect(findCompiledRead([QUERY], RANGE)).toBe(CHECK);
});
