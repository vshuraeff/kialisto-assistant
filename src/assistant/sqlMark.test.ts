import { beforeEach, expect, it } from 'bun:test';
import { installClock, clock, restoreClock } from '../testClock';
import { config } from '@grafana/runtime';

import type { PanelQuery } from '../contracts';
import { SourceNotMarked, ToolFailure, type GrafanaClient } from '../tools/query';
import { rememberCompiledRead, type CompiledReadCheck } from '../tools/query/compiledReads';
import { confirmPanelSql, MARK_READ_MS } from './sqlMark';

const SOURCE = { uid: 'pg', type: 'grafana-postgresql-datasource' };
const QUERY: PanelQuery = {
  refId: 'A',
  datasource: SOURCE,
  rawSql: 'SELECT "id" FROM "public"."orders" LIMIT 100',
  rawQuery: true,
  editorMode: 'code',
  format: 'table',
};
const PANEL = { queries: [QUERY], range: { fromMs: 1_700_000_000_000, toMs: 1_700_003_600_000 } };

/** A session of user 3 in organization 1, whose plugin settings mark `marked`. */
function session(marked: string[]) {
  const asked: string[] = [];
  const grafana: GrafanaClient = {
    listDataSources: () => [],
    get: async (path) => {
      asked.push(path);
      return path === '/api/user' ? { id: 3, orgId: 1 } : { jsonData: { readOnlySqlSources: marked } };
    },
    post: async () => {
      throw new Error('no post');
    },
  };
  return { grafana, asked };
}

const confirm = (grafana: GrafanaClient) => confirmPanelSql(PANEL, SOURCE, new AbortController().signal, grafana);

beforeEach(() => {
  Object.assign(config.bootData.user, { isSignedIn: true, id: 3, orgId: 1, orgRole: 'Viewer' });
});

it('runs a remembered read without the mark while its check holds', async () => {
  rememberCompiledRead(QUERY, PANEL.range, async () => true);
  const { grafana, asked } = session([]);
  await expect(confirm(grafana)).resolves.toBeUndefined();
  expect(asked).toEqual(['/api/user']);
});

it.each<[string, CompiledReadCheck]>([
  ['fails', async () => false],
  [
    'cannot ask the database',
    async () => {
      throw new Error('the catalog could not be read');
    },
  ],
])('a remembered read whose check %s needs the mark like any other SQL', async (_, check) => {
  rememberCompiledRead(QUERY, PANEL.range, check);
  await expect(confirm(session([]).grafana)).rejects.toBeInstanceOf(SourceNotMarked);
  await expect(confirm(session([SOURCE.uid]).grafana)).resolves.toBeUndefined();
});

it('ends a check that gets no answer when the time for the page check ends', async () => {
  installClock();
  try {
    rememberCompiledRead(
      QUERY,
      PANEL.range,
      (signal) => new Promise((_, reject) => signal.addEventListener('abort', reject))
    );
    const refusal = confirm(session([SOURCE.uid]).grafana);
    const settled = refusal.then(
      () => undefined,
      (error: unknown) => error
    );
    await clock.tickAsync(MARK_READ_MS);
    expect(await settled).toBeInstanceOf(ToolFailure);
  } finally {
    restoreClock();
  }
});

it('refuses a remembered read when the session has another user', async () => {
  rememberCompiledRead(QUERY, PANEL.range, async () => true);
  const { grafana } = session([]);
  grafana.get = async (path) => (path === '/api/user' ? { id: 4, orgId: 1 } : {});
  const refusal = confirm(grafana);
  await expect(refusal).rejects.toBeInstanceOf(ToolFailure);
  await expect(refusal).rejects.not.toBeInstanceOf(SourceNotMarked);
});
