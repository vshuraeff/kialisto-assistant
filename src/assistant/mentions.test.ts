import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { config, locationService } from '@grafana/runtime';

import { deferred } from '../chat/scriptedSession';
import { MAX_SUGGESTIONS } from '../chat/suggestions';
import type { DataSource, GrafanaClient } from '../tools/query';
import { createMentionSearch } from './mentions';

const PROMETHEUS: DataSource = { uid: 'prom', name: 'Metrics', type: 'prometheus' };
const LOKI: DataSource = { uid: 'logs', name: 'Request logs', type: 'loki' };

type Answer = unknown | ((parameters: URLSearchParams, signal: AbortSignal) => unknown);

const hangs = () => new Promise(() => {});
const fails = () => Promise.reject(new TypeError('network'));

/** Answers by the path without its parameters. A path without an answer fails. */
function setup(answers: Record<string, Answer> = {}, sources = [PROMETHEUS, LOKI]) {
  const get = vi.fn(async (url: string, signal: AbortSignal) => {
    const { pathname, searchParams } = new URL(url, 'http://grafana');
    const answer = answers[pathname];
    return typeof answer === 'function' ? answer(searchParams, signal) : (answer ?? fails());
  });
  const grafana: GrafanaClient = { listDataSources: () => sources, get, post: fails };
  const search = createMentionSearch(grafana);
  return {
    get,
    search: (query: string, signal = new AbortController().signal) => search(query, signal),
    names: async (query: string) =>
      (await search(query, new AbortController().signal)).map(({ kind, label }) => [kind, label]),
    paths: () => get.mock.calls.map(([url]) => new URL(url, 'http://grafana').pathname),
  };
}

const DASHBOARDS = '/api/search';
const metricsOf = (uid: string) => `/api/datasources/uid/${uid}/resources/api/v1/label/__name__/values`;
const labelsOf = (uid: string) => `/api/datasources/uid/${uid}/resources/api/v1/labels`;

beforeEach(() => {
  locationService.push('/');
  Object.assign(config.bootData.user, { isSignedIn: true, id: 3, orgId: 1, orgRole: 'Editor' });
});
afterEach(() => vi.restoreAllMocks());

it('starts with the dashboard on screen, then data sources, then starred dashboards, and asks no data source', async () => {
  locationService.push('/d/shown/some-name');
  const { search, paths } = setup({
    [DASHBOARDS]: (parameters: URLSearchParams) => {
      expect(parameters.get('type')).toBe('dash-db');
      const shown = { uid: 'shown', title: 'On screen' };
      return parameters.get('dashboardUIDs') === 'shown'
        ? [shown]
        : parameters.get('starred') === 'true'
          ? [shown, { uid: 'star', title: 'Starred' }]
          : fails();
    },
  });
  expect(await search('')).toEqual([
    { kind: 'dashboard', id: 'shown', label: 'On screen' },
    { kind: 'datasource', id: 'prom', label: 'Metrics' },
    { kind: 'datasource', id: 'logs', label: 'Request logs' },
    { kind: 'dashboard', id: 'star', label: 'Starred' },
  ]);
  expect(paths()).toEqual([DASHBOARDS, DASHBOARDS]);
});

it('finds names with the typed text, with the ids that the tools take', async () => {
  const { search } = setup({
    [DASHBOARDS]: (parameters: URLSearchParams) =>
      parameters.get('query') === 'Req' ? [{ uid: 'd1', title: 'Request rate' }, { title: 'without a uid' }] : fails(),
    [metricsOf('prom')]: (parameters: URLSearchParams) =>
      parameters.get('match[]')?.includes('Req')
        ? { data: ['http_requests_total', 'request_seconds'] }
        : { data: ['not asked for'] },
    [labelsOf('prom')]: { data: ['job', 'request_id'] },
  });
  expect(await search('Req')).toEqual([
    { kind: 'datasource', id: 'logs', label: 'Request logs' },
    { kind: 'dashboard', id: 'd1', label: 'Request rate' },
    { kind: 'metric', id: 'request_seconds', label: 'request_seconds', datasourceUid: 'prom' },
    { kind: 'metric', id: 'http_requests_total', label: 'http_requests_total', datasourceUid: 'prom' },
    { kind: 'label', id: 'request_id', label: 'request_id', datasourceUid: 'prom' },
  ]);
});

it('asks only Prometheus sources for metrics, from two characters on, and not more than five of them', async () => {
  const many = Array.from({ length: 7 }, (_, index) => ({ ...PROMETHEUS, uid: `prom-${index}` }));
  const { search, paths } = setup({ [DASHBOARDS]: [] }, [LOKI, ...many]);
  await search('r');
  expect(paths()).toEqual([DASHBOARDS]);
  await search('re');
  const asked = paths().slice(2);
  expect(asked).toHaveLength(10);
  expect(asked.filter((path) => path.startsWith('/api/datasources/uid/prom-'))).toHaveLength(10);
});

it('leaves room for each part when one has many names', async () => {
  const names = (start: string) => Array.from({ length: 50 }, (_, index) => `${start}_${index}`);
  const { names: found } = setup({
    [DASHBOARDS]: [{ uid: 'd', title: 'up and down' }],
    [metricsOf('prom')]: { data: names('up') },
    [labelsOf('prom')]: { data: names('up_label') },
  });
  const list = await found('up');
  expect(list).toHaveLength(MAX_SUGGESTIONS);
  expect(list.map(([kind]) => kind)).toEqual(['dashboard', ...Array(4).fill('metric'), ...Array(3).fill('label')]);
});

it('a part that fails leaves the others, and the search fails when nothing was found because of it', async () => {
  const { names, search } = setup({ [metricsOf('prom')]: { data: ['metric_one'] }, [labelsOf('prom')]: fails });
  expect(await names('metric')).toEqual([
    ['datasource', 'Metrics'],
    ['metric', 'metric_one'],
  ]);
  await expect(search('nothing')).rejects.toThrow('The search failed.');
});

it('a time range that cannot be read costs the metrics only', async () => {
  locationService.push('/?from=never&to=now');
  const { names, paths } = setup({ [DASHBOARDS]: [{ uid: 'd', title: 'Metrics overview' }] });
  expect(await names('metrics')).toEqual([
    ['datasource', 'Metrics'],
    ['dashboard', 'Metrics overview'],
  ]);
  expect(paths()).toEqual([DASHBOARDS]);
});

it('a part that hangs ends at the limit, and a stop ends everything at once', async () => {
  const limit = new AbortController();
  const open = new AbortController();
  // a request for labels has a longer limit of its own
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => (ms === 1500 ? limit : open).signal);
  const { search, get } = setup({ [DASHBOARDS]: [], [metricsOf('prom')]: hangs, [labelsOf('prom')]: hangs });
  const late = search('met');
  expect(timeout).toHaveBeenCalledWith(1500);
  limit.abort(new Error('late'));
  expect(await late).toEqual([{ kind: 'datasource', id: 'prom', label: 'Metrics' }]);

  timeout.mockReturnValue(open.signal);
  get.mockClear();
  const controller = new AbortController();
  const stopped = search('zzz', controller.signal);
  controller.abort(new Error('stopped'));
  await expect(stopped).rejects.toThrow('The search failed.');
  // the labels are no longer asked for, because the request of the first search still runs
  expect(get.mock.calls.map(([url]) => url)).toEqual([
    expect.stringContaining(DASHBOARDS),
    expect.stringContaining(metricsOf('prom')),
  ]);
  expect(get.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
});

describe('label names', () => {
  /** The metrics always fail, so that only the labels can give something. */
  function setupLabels(answer: Answer = { data: ['job', 'request_id'] }, sources = [PROMETHEUS]) {
    const { paths, ...rest } = setup(
      { [DASHBOARDS]: [], ...Object.fromEntries(sources.map(({ uid }) => [labelsOf(uid), answer])) },
      sources
    );
    const count = (path: string) => paths().filter((asked) => asked === path).length;
    return { ...rest, count, labelRequests: () => sources.reduce((sum, { uid }) => sum + count(labelsOf(uid)), 0) };
  }
  const LABEL = ['label', 'request_id'];

  it('are asked for once while a word gets longer, and the metrics each time', async () => {
    const { names, count, labelRequests } = setupLabels();
    for (const word of ['re', 'req', 'requ', 'reque']) {
      expect(await names(word)).toEqual([LABEL]);
    }
    expect(labelRequests()).toBe(1);
    expect(count(metricsOf('prom'))).toBe(4);
  });

  it('come from the request that already runs, also after the search that started it was stopped', async () => {
    const answer = deferred<unknown>();
    const { search, names, labelRequests } = setupLabels(() => answer.promise);
    const typed = new AbortController();
    const first = search('re', typed.signal);
    typed.abort(new Error('the next character'));
    await expect(first).rejects.toThrow('The search failed.');
    const second = names('req');
    answer.resolve({ data: ['request_id'] });
    expect(await second).toEqual([LABEL]);
    expect(labelRequests()).toBe(1);
  });

  it('are kept for a minute for the time range as the user sees it', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { names, labelRequests } = setupLabels();
    await names('req');
    now += 59_000;
    await names('req');
    expect(labelRequests()).toBe(1);
    now += 1_000;
    await names('req');
    expect(labelRequests()).toBe(2);
    locationService.push('/?from=now-6h&to=now');
    await names('req');
    expect(labelRequests()).toBe(3);
    locationService.push('/');
    await names('req');
    expect(labelRequests()).toBe(3);
  });

  it.each([{ id: 4 }, { orgId: 2 }])('are asked for again for another user (%j)', async (change) => {
    const { names, labelRequests } = setupLabels();
    await names('req');
    Object.assign(config.bootData.user, change);
    await names('req');
    expect(labelRequests()).toBe(2);
  });

  it('are not shared while nobody is known', async () => {
    config.bootData.user.isSignedIn = false;
    const { names, labelRequests } = setupLabels();
    await names('req');
    expect(await names('req')).toEqual([LABEL]);
    expect(labelRequests()).toBe(2);
  });

  it('are asked for again after a failure', async () => {
    const answer = vi.fn<() => unknown>(() => ({ data: ['request_id'] })).mockImplementationOnce(fails);
    const { search, names, labelRequests } = setupLabels(answer);
    await expect(search('req')).rejects.toThrow('The search failed.');
    expect(await names('req')).toEqual([LABEL]);
    expect(labelRequests()).toBe(2);
  });

  it('are kept for twenty pairs of a source and a range, and the oldest goes first', async () => {
    const five = Array.from({ length: 5 }, (_, index) => ({ ...PROMETHEUS, uid: `prom-${index}` }));
    const { search, labelRequests } = setupLabels(undefined, five);
    const ask = async (hours: number) => {
      const before = labelRequests();
      locationService.push(`/?from=now-${hours}h&to=now`);
      await search('req');
      return labelRequests() - before;
    };
    for (const hours of [1, 2, 3, 4]) {
      expect(await ask(hours)).toBe(5);
    }
    expect(await ask(1)).toBe(0);
    expect(await ask(5)).toBe(5);
    expect(await ask(2)).toBe(0);
    expect(await ask(1)).toBe(5);
  });
});
