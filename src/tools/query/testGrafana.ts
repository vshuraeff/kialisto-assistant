import { installClock } from '../../testClock';
import { readFileSync } from 'fs';
import { join } from 'path';

import type { ToolContext } from '../../contracts';
import { GrafanaError, type DataSource, type GrafanaClient } from './grafana';
import type { SqlMarkPolicy } from './policy';
import { ToolFailure } from './request';

export function testMarks(readOnlySqlSources = (): readonly string[] => []): SqlMarkPolicy {
  return {
    readOnlySqlSources,
    async confirmUnseen(source) {
      if (!readOnlySqlSources().includes(source.uid)) {
        throw new ToolFailure('Nothing ran: the user has not seen this query. Make the call again.');
      }
    },
  };
}

/** One request of a tool with the answer that the lab gave. */
export interface Exchange {
  method: string;
  path: string;
  body?: { queries: Array<Record<string, unknown>>; from: string; to: string };
  status: number;
  answer: unknown;
}

export function readExchanges(name: string): Exchange[] {
  return JSON.parse(readFileSync(join(__dirname, '../../../testdata/query', `${name}.json`), 'utf8'));
}

/** The sources of the lab, and two whose names can be taken for another source. */
export const SOURCES: DataSource[] = [
  { uid: 'lab-prometheus', name: 'Prometheus', type: 'prometheus' },
  { uid: 'lab-loki', name: 'Loki', type: 'loki' },
  { uid: 'lab-tempo', name: 'Tempo', type: 'tempo' },
  { uid: 'lab-postgres-reader', name: 'Postgres reader', type: 'grafana-postgresql-datasource' },
  { uid: 'lab-postgres-writer', name: 'Postgres writer', type: 'grafana-postgresql-datasource' },
  { uid: 'lab-testdata', name: 'TestData', type: 'grafana-testdata-datasource' },
  { uid: 'decoy', name: 'lab-postgres-reader', type: 'grafana-postgresql-datasource' },
  { uid: 'other-decoy', name: 'lab-prometheus', type: 'mysql' },
];

export interface FakeGrafana extends GrafanaClient {
  sources: DataSource[];
  sent: Array<Omit<Exchange, 'status' | 'answer'>>;
}

/** Plays the exchanges back in their order. Further requests fail the test. */
export function fakeGrafana(exchanges: Array<Pick<Exchange, 'status' | 'answer'>> = []): FakeGrafana {
  const waiting = [...exchanges];
  const sent: FakeGrafana['sent'] = [];
  const play = async (request: FakeGrafana['sent'][number]) => {
    sent.push(request);
    const next = waiting.shift();
    if (!next) {
      throw new Error(`no answer for ${request.method} ${request.path}`);
    }
    if (next.status >= 400) {
      throw new GrafanaError(next.status, next.answer);
    }
    return next.answer;
  };
  const fake: FakeGrafana = {
    sources: [...SOURCES],
    sent,
    listDataSources: () => fake.sources,
    get: (path) => play({ method: 'GET', path }),
    post: (path, body) => play({ method: 'POST', path, body: body as Exchange['body'] }),
  };
  return fake;
}

/** An answer of /api/ds/query with one table. */
export function tableAnswer(columns: Record<string, { type: string; values: unknown[] }>): Exchange['answer'] {
  const fields = Object.entries(columns).map(([name, { type }]) => ({ name, type }));
  const values = Object.values(columns).map((column) => column.values);
  return { results: { A: { status: 200, frames: [{ schema: { refId: 'A', fields }, data: { values } }] } } };
}

export function testContext(changes: Partial<ToolContext> = {}): ToolContext {
  return {
    signal: new AbortController().signal,
    timeRange: { from: 'now-1h', to: 'now' },
    page: {},
    maxResultChars: 4000,
    ...changes,
  };
}

/** The moment of the recordings in testdata/query: the end of the range of postgres-partitioned. */
export const RECORDED_AT = 1797002268226;

/** Fixes Date at the moment of the recordings, so that the dates compiled from the time range do not depend on the day of the run. Timers keep running. */
export function pinRecordedClock(): void {
  installClock({ now: RECORDED_AT, dateOnly: true });
}

/** Moments and intervals differ between the recording and the test. */
export function withoutTimes(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
      .replace(/\b\d{10,19}\b/g, '<time>')
  );
}
