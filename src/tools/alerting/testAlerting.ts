import { readFileSync } from 'fs';
import { join } from 'path';

import type { AssistantTool } from '../../contracts';
import { isObject } from '../../contracts/parse';
import { GrafanaError, type DataSource, type GrafanaClient } from '../query/grafana';
import { SOURCES, testMarks, withoutTimes } from '../query/testGrafana';
import type { AlertingClient } from './client';
import { createAlertingTools } from './index';

/** One request of a tool with the answer that the lab gave. */
export interface Exchange {
  method: string;
  path: string;
  body?: unknown;
  status: number;
  answer?: unknown;
}

/** As a status: the connection broke, and no answer came back. */
export const LOST = 0;

export function readRecorded(name: string): Exchange[] {
  return JSON.parse(readFileSync(join(__dirname, '../../../testdata/alerting', `${name}.json`), 'utf8'));
}

export interface FakeAlerting extends AlertingClient {
  sources: DataSource[];
  sent: Array<Pick<Exchange, 'method' | 'path' | 'body'>>;
  /** The sent requests that change something. */
  writes(): string[];
}

/**
 * Gives each request the first waiting answer for the same address, so that requests beside each other may come in any
 * order. Further requests fail the test.
 */
export function fakeAlerting(exchanges: Exchange[] = []): FakeAlerting {
  const waiting = [...exchanges];
  const sent: FakeAlerting['sent'] = [];
  const play = async (request: FakeAlerting['sent'][number]) => {
    sent.push(request);
    const index = waiting.findIndex(
      ({ method, path }) => method === request.method && withoutTimes(path) === withoutTimes(request.path)
    );
    if (index < 0) {
      throw new Error(`no answer for ${request.method} ${request.path}`);
    }
    const [{ status, body, answer }] = waiting.splice(index, 1);
    if (status === LOST) {
      throw new TypeError('connection lost');
    }
    if (status >= 400) {
      throw new GrafanaError(status, answer);
    }
    const [recorded, name] = [body, request.body].map(nameIn);
    // a new rule gets another uid than in the recording, and grafana repeats it
    return recorded === undefined || answer === undefined
      ? answer
      : JSON.parse(JSON.stringify(answer).replaceAll(recorded, name ?? ''));
  };
  const fake: FakeAlerting = {
    sources: [...SOURCES],
    sent,
    writes: () =>
      sent
        .filter(({ method, path }) => method !== 'GET' && !path.endsWith('?dryRun=All') && path !== '/api/v1/eval')
        .map(({ method, path }) => `${method} ${path}`),
    listDataSources: () => fake.sources,
    namespace: () => 'default',
    userName: () => 'u11-editor',
    get: (path) => play({ method: 'GET', path }),
    post: (path, body) => play({ method: 'POST', path, body }),
    patch: (path, body) => play({ method: 'PATCH', path, body }),
    delete: (path) => play({ method: 'DELETE', path }),
  };
  return fake;
}

/** For a test that sends no request of the alerting alone. */
export function withoutAlerting(grafana: GrafanaClient): AlertingClient {
  const refuse = () => Promise.reject(new Error('not expected'));
  return { ...grafana, namespace: () => 'default', userName: () => 'somebody', patch: refuse, delete: refuse };
}

function nameIn(body: unknown): string | undefined {
  return isObject(body) && isObject(body.metadata) && typeof body.metadata.name === 'string'
    ? body.metadata.name
    : undefined;
}

/** The requests of a recording, to compare with what was sent. */
export const requestsOf = (exchanges: Exchange[]) =>
  exchanges.map(({ method, path, body }) => ({ method, path, ...(body !== undefined && { body }) }));

export function findTool<T extends AssistantTool>(client: AlertingClient, name: string, marks = testMarks()): T {
  const tools = createAlertingTools({ client, ...marks });
  return tools.find((tool) => tool.name === name) as T;
}

/** A copy of `value` with another value at `path`, for example ['metadata', 'uid']. */
export function changed<T>(value: T, path: string[], next: unknown): T {
  // jsdom has no structuredClone
  const copy: Record<string, unknown> = JSON.parse(JSON.stringify(value));
  const parent = path.slice(0, -1).reduce((node, key) => (node[key] ??= {}) as Record<string, unknown>, copy);
  parent[path[path.length - 1]] = next;
  return copy as T;
}
