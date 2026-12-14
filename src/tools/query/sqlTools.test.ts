import { beforeEach, expect, test } from 'bun:test';
import { config } from '@grafana/runtime';

import type { PanelDisplay } from '../../contracts';
import { findCompiledRead } from './compiledReads';
import type { GrafanaClient } from './grafana';
import { createQueryTools } from './index';
import { SOURCES, tableAnswer, testContext, testMarks } from './testGrafana';

// what a panel of read_sql_table asks before it sends the statement again without the mark

const DEFINITION = {
  id: 4,
  uid: 'lab-postgres-reader',
  type: 'grafana-postgresql-datasource',
  url: 'postgres:5432',
  user: 'lab_reader',
  database: '',
  jsonData: { database: 'lab', sslmode: 'disable' },
  version: 1,
};

/** The two columns of kinds.stored as the catalog statement gives them. */
function catalog({ kind = 'materialized view', orders = 'bigint', isBuiltIn = true } = {}) {
  const both = (value: unknown) => ({ type: 'string', values: [value, value] });
  return tableAnswer({
    schema_name: both('kinds'),
    table_name: both('stored'),
    kind: both(kind),
    column_name: { type: 'string', values: ['region', 'orders'] },
    data_type: { type: 'string', values: ['text', orders] },
    is_built_in: { type: 'boolean', values: [true, isBuiltIn] },
  });
}

const ROWS = tableAnswer({
  region: { type: 'string', values: ['east'] },
  orders: { type: 'number', values: [3] },
});

/** Answers by the request, so the order of the requests does not matter. */
function lab(definition: unknown = DEFINITION) {
  const state = { catalog: catalog(), definition };
  const grafana: GrafanaClient = {
    listDataSources: () => SOURCES,
    get: async (path) => {
      if (path !== '/api/datasources/uid/lab-postgres-reader') {
        throw new Error(`no answer for ${path}`);
      }
      return state.definition;
    },
    post: async (_, body) => (JSON.stringify(body).includes('WITH RECURSIVE') ? state.catalog : ROWS),
  };
  return { grafana, state };
}

async function readStored(grafana: GrafanaClient) {
  const { tools } = createQueryTools({ ...testMarks(), grafana });
  const tool = tools.find(({ name }) => name === 'read_sql_table');
  if (!tool) {
    throw new Error('no read_sql_table');
  }
  const args = { datasource: 'lab-postgres-reader', table: 'kinds.stored', columns: ['region', 'orders'] };
  return tool.execute(args, testContext());
}

/** Runs the tool and gives the check that the panel of its answer runs. */
async function remembered(grafana: GrafanaClient) {
  const result = await readStored(grafana);
  expect(result).toMatchObject({ isError: false, display: { kind: 'panel' } });
  const { queries, timeRange } = result.display as PanelDisplay;
  const check = findCompiledRead(queries, { fromMs: Number(timeRange.from), toMs: Number(timeRange.to) });
  if (!check) {
    throw new Error('the read was not remembered');
  }
  return () => check(new AbortController().signal);
}

beforeEach(() => {
  Object.assign(config.bootData.user, { isSignedIn: true, id: 3, orgId: 1, orgRole: 'Viewer' });
});

test('holds while the data source and the catalog give what the tool checked', async () => {
  const { grafana } = lab();
  const check = await remembered(grafana);
  await expect(check()).resolves.toBe(true);
});

test.each([
  ['a new version', { version: 2 }],
  ['another address with the same version', { url: 'elsewhere:5432' }],
  ['another account with the same version', { user: 'lab_writer' }],
  ['another database with the same version', { jsonData: { database: 'other', sslmode: 'disable' } }],
  ['a source that was made again with the same uid', { id: 9 }],
])('fails after the data source got %s', async (_, change) => {
  const { grafana, state } = lab();
  const check = await remembered(grafana);
  state.definition = { ...DEFINITION, ...change };
  await expect(check()).resolves.toBe(false);
});

test.each(['view', 'table with row security', 'foreign table', 'table with foreign parts', 'relation with own code'])(
  'fails after the relation became a %s',
  async (kind) => {
    const { grafana, state } = lab();
    const check = await remembered(grafana);
    state.catalog = catalog({ kind });
    await expect(check()).resolves.toBe(false);
  }
);

test('fails after a column got a type with parts that were added to PostgreSQL', async () => {
  const { grafana, state } = lab();
  const check = await remembered(grafana);
  state.catalog = catalog({ isBuiltIn: false });
  await expect(check()).resolves.toBe(false);
});

test('fails after a column got a type that the compiler reads in another way', async () => {
  const { grafana, state } = lab();
  const check = await remembered(grafana);
  state.catalog = catalog({ orders: 'bigint[]' });
  await expect(check()).resolves.toBe(false);
});

test('fails after a column got another built-in type that reads the same', async () => {
  const { grafana, state } = lab();
  const check = await remembered(grafana);
  state.catalog = catalog({ orders: 'text' });
  await expect(check()).resolves.toBe(false);
});

test('fails when the table is gone', async () => {
  const { grafana, state } = lab();
  const check = await remembered(grafana);
  state.catalog = tableAnswer({});
  await expect(check()).resolves.toBe(false);
});

test('a read whose data source cannot be read again gives its rows without a panel', async () => {
  const { grafana } = lab(null);
  const result = await readStored(grafana);
  expect(result).toMatchObject({ isError: false, text: expect.stringContaining('"kinds.stored"') });
  expect(result.display).toBeUndefined();
});
