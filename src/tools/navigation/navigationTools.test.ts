import { beforeEach, describe, expect, test } from 'bun:test';
import { config, locationService } from '@grafana/runtime';

import { findMismatch } from '../../agent/schema';
import { WORKSPACE_PATH } from '../../components/workspace';
import { parseToolDisplay, type ToolResult } from '../../contracts';
import { changed, fakeAlerting, readRecorded, type Exchange } from '../alerting/testAlerting';
import { testContext } from '../query/testGrafana';
import { createNavigationTools } from './index';

const ELSEWHERE = '/alerting/list';

beforeEach(() => {
  config.bootData = {
    ...config.bootData,
    user: { ...config.bootData?.user, permissions: { 'datasources:explore': true } },
  };
  locationService.replace(ELSEWHERE);
});

async function run(name: string, args: object, exchanges: Exchange[] = [], context = testContext()) {
  const client = fakeAlerting(exchanges);
  const tool = createNavigationTools(client).find((candidate) => candidate.name === name);
  const result = (await tool?.execute(args, context)) as ToolResult;
  return { client, result };
}

/** The address of the link, which has to be one that the page accepts. */
function linkOf({ display }: ToolResult) {
  const link = parseToolDisplay(display);
  if (link?.kind !== 'link') {
    throw new Error('no link');
  }
  const { pathname, searchParams, origin } = new URL(link.path, 'http://localhost');
  expect(origin).toBe('http://localhost');
  return { title: link.title, path: link.path, pathname, parameters: [...searchParams] };
}

const here = () => {
  const { pathname, search } = locationService.getLocation();
  return pathname + search;
};

test('both tools only read, and neither counts as a check after a lost write', () => {
  const tools = createNavigationTools(fakeAlerting());
  expect(tools.map(({ name, effect, readsState }) => [name, effect, readsState])).toEqual([
    ['open_dashboard', 'read', false],
    ['open_explore', 'read', false],
  ]);
});

test('the loop takes every parameter, and a variable has one text or a list', () => {
  const [dashboard, explore] = createNavigationTools(fakeAlerting());
  const time = { from: 'now-1h', to: 'now' };
  const args = { uid: 'lab', panel_id: 1, variables: { env: 'prod', job: ['loki', 'tempo'] }, ...time };
  expect(findMismatch(args, dashboard.parameters)).toBeUndefined();
  expect(findMismatch({ uid: 'lab', variables: { env: 1 } }, dashboard.parameters)).toContain('string or array');
  expect(findMismatch({ uid: 'lab', variables: { env: [1] } }, dashboard.parameters)).toContain('string');
  expect(findMismatch({ datasource: 'Loki', query: '{a="b"}', ...time }, explore.parameters)).toBeUndefined();
});

describe('open_dashboard', () => {
  test('opens the dashboard with the time range of the user', async () => {
    const { client, result } = await run('open_dashboard', { uid: 'lab' }, readRecorded('open-dashboard'));
    expect(result).toEqual(
      expect.objectContaining({ isError: false, text: 'The user now sees the dashboard "Lab dashboard".' })
    );
    expect(linkOf(result)).toMatchObject({ title: 'Dashboard Lab dashboard', path: '/d/lab?from=now-1h&to=now' });
    expect(here()).toBe('/d/lab?from=now-1h&to=now');
    expect(client.sent).toEqual([{ method: 'GET', path: '/api/dashboards/uid/lab' }]);
  });

  test('takes a saved value whatever it holds, and it cannot add a parameter', async () => {
    const args = { uid: 'u11-vars', panel_id: 4, variables: { env: 'a&viewPanel=panel-1#x', job: ['loki', 'tempo'] } };
    const [exchange] = readRecorded('open-dashboard-variables');
    const options = ['loki', 'tempo'].map((value) => ({ value }));
    const list = [
      { name: 'env', options: [{ value: args.variables.env }] },
      { name: 'job', multi: true, options },
    ];
    const { result } = await run('open_dashboard', args, [
      changed(exchange, ['answer', 'dashboard', 'templating'], { list }),
    ]);
    expect(linkOf(result)).toMatchObject({
      pathname: '/d/u11-vars',
      parameters: [
        ['from', 'now-1h'],
        ['to', 'now'],
        ['var-env', 'a&viewPanel=panel-1#x'],
        ['var-job', 'loki'],
        ['var-job', 'tempo'],
        ['viewPanel', 'panel-4'],
      ],
    });
  });

  test.each([
    [{ env: 'stage' }, [['var-env', 'stage']]],
    [{ job: 'grafana' }, [['var-job', 'grafana']]],
    [
      { job: ['loki', 'tempo'] },
      [
        ['var-job', 'loki'],
        ['var-job', 'tempo'],
      ],
    ],
    [{ job: '$__all' }, [['var-job', '$__all']]],
  ])('takes the saved choices %j', async (variables, expected) => {
    const args = { uid: 'u11-choices', variables };
    const { result } = await run('open_dashboard', args, readRecorded('open-dashboard-choices'));
    expect(linkOf(result).parameters.filter(([name]) => name.startsWith('var-'))).toEqual<typeof expected>(expected);
  });

  test('takes the current value when the dashboard holds no options', async () => {
    const args = { uid: 'u11-vars', variables: { env: 'prod', job: 'loki' } };
    expect((await run('open_dashboard', args, readRecorded('open-dashboard-variables'))).result.isError).toBe(false);
  });

  test.each([
    // a harmless word, which can be the name of a table
    [{ env: 'orders' }, 'the value "orders" is not saved in the dashboard. Values that can be set: "prod", "stage".'],
    [{ env: 'Prod' }, 'the value "Prod" is not saved'],
    [{ env: '' }, 'the value "" is not saved'],
    [{ env: '$__all' }, 'the value "$__all" is not saved'],
    [{ env: ['prod', 'stage'] }, 'it takes only one value'],
    [{ job: ['loki', 'orders'] }, 'the value "orders" is not saved'],
    [{ job: [] }, 'the list is empty'],
    [{ region: 'grafana' }, 'No value of it can be set here.'],
  ])('refuses the choices %j and stays on the page', async (variables, message) => {
    const args = { uid: 'u11-choices', variables };
    const { result } = await run('open_dashboard', args, readRecorded('open-dashboard-choices'));
    expect(result).toEqual(expect.objectContaining({ isError: true, text: expect.stringContaining(message) }));
    expect(result.text).toContain('leave the variable out, and the user can choose on the dashboard');
    expect(here()).toBe(ELSEWHERE);
  });

  test('a saved "$__all" without the permission for it is not enough, and many values are cut', async () => {
    const options = ['$__all', ...Array.from({ length: 500 }, (_, index) => `v${index}\n${'x'.repeat(500)}`)];
    const [exchange] = readRecorded('open-dashboard-choices');
    const list = [{ name: 'env', options: options.map((value) => ({ value })) }];
    const args = { uid: 'u11-choices', variables: { env: '$__all' } };
    const { result } = await run('open_dashboard', args, [
      changed(exchange, ['answer', 'dashboard', 'templating'], { list }),
    ]);
    expect(result).toEqual(expect.objectContaining({ isError: true, text: expect.stringContaining(' and 470 more.') }));
    expect(result.text).not.toContain('\n');
    expect(result.text.length).toBeLessThan(5000);
  });

  test.each<[string[], unknown, object]>([
    [['uid'], 'other-dashboard', {}],
    [['uid'], undefined, {}],
    [['title'], 1, {}],
    [['panels'], {}, { panel_id: 1 }],
    [['panels'], [{ id: 1 }], { panel_id: 1 }],
    [['templating'], [], { variables: { env: 'prod' } }],
    [['templating', 'list'], {}, { variables: { env: 'prod' } }],
    [['templating', 'list'], [{ name: 'env' }, 'x'], { variables: { env: 'prod' } }],
    [['templating', 'list'], [{ name: 'env', options: 'prod' }], { variables: { env: 'prod' } }],
    [['templating', 'list'], [{ name: 'env', options: ['prod'] }], { variables: { env: 'prod' } }],
    [['templating', 'list'], [{ name: 'env', current: { value: { a: 1 } } }], { variables: { env: 'prod' } }],
    [['templating', 'list'], [{ name: 'env', includeAll: 'false' }], { variables: { env: '$__all' } }],
  ])('refuses a dashboard whose %j is %j', async (path, value, args) => {
    const [exchange] = readRecorded('open-dashboard-choices');
    const { result } = await run('open_dashboard', { uid: 'u11-choices', ...args }, [
      changed(exchange, ['answer', 'dashboard', ...path], value),
    ]);
    expect(result).toEqual(
      expect.objectContaining({ isError: true, text: expect.stringContaining('form that this tool does not know') })
    );
    expect(here()).toBe(ELSEWHERE);
  });

  test('knows the panels of a closed row, and those of the new format', async () => {
    const row = await run('open_dashboard', { uid: 'u11-vars', panel_id: 8 }, readRecorded('open-dashboard-variables'));
    expect(row.result.isError).toBe(false);
    const exchanges = readRecorded('dashboard-new-format');
    const args = { uid: 'u11-v2b', panel_id: 3, variables: { zone: 'a' } };
    expect((await run('open_dashboard', args, exchanges)).result.isError).toBe(false);
  });

  test('turns an absolute time into milliseconds, and keeps a relative one', async () => {
    const times = { from: '2026-12-11T15:00:00Z', to: 'now-5m' };
    const { result } = await run(
      'open_dashboard',
      { uid: 'lab', from: 'now-2h', to: times.to },
      readRecorded('open-dashboard')
    );
    expect(linkOf(result).path).toBe('/d/lab?from=now-2h&to=now-5m');
    const past = { uid: 'lab', from: '2025-12-11T15:00:00Z', to: '2025-12-11T16:00:00Z' };
    const absolute = await run('open_dashboard', past, readRecorded('open-dashboard'));
    expect(linkOf(absolute.result).path).toBe('/d/lab?from=1765465200000&to=1765468800000');
  });

  test.each([
    [{ uid: 'u11-vars', panel_id: 5 }, 'no panel with the id 5. Its panels have the ids 4, 8.'],
    [{ uid: 'u11-vars', panel_id: 7 }, 'no panel with the id 7'],
    [{ uid: 'u11-vars', variables: { 'env&kiosk': 'x' } }, 'no variable "env&kiosk". Its variables: "env", "job".'],
    [{ uid: 'u11-vars', variables: { env: '1; DELETE FROM orders' } }, 'is not saved in the dashboard'],
    [{ uid: 'u11-vars', variables: { job: ['loki', "x' OR ''='"] } }, 'is not saved in the dashboard'],
    [{ uid: 'u11-vars', from: 'yesterday' }, 'from is not a time'],
    [{ uid: 'u11-vars', from: 'now', to: 'now-1h' }, 'time range is empty'],
    [{ uid: '../../logout' }, 'not a valid name'],
    [{ uid: '//example.com' }, 'not a valid name'],
  ])('refuses %j and stays on the page', async (args, message) => {
    const { result } = await run('open_dashboard', args, readRecorded('open-dashboard-variables'));
    expect(result).toEqual(expect.objectContaining({ isError: true, text: expect.stringContaining(message) }));
    expect(result.display).toBeUndefined();
    expect(here()).toBe(ELSEWHERE);
  });

  test('refuses a dashboard that the user cannot read', async () => {
    const { result } = await run('open_dashboard', { uid: 'nope' }, readRecorded('dashboard-missing'));
    expect(result).toEqual(
      expect.objectContaining({ isError: true, text: expect.stringContaining('Dashboard not found') })
    );
    expect(here()).toBe(ELSEWHERE);
  });

  test('escapes the title', async () => {
    const [exchange] = readRecorded('open-dashboard');
    const { result } = await run('open_dashboard', { uid: 'lab' }, [
      changed(exchange, ['answer', 'dashboard', 'title'], 'a\u202eb\n"c"'),
    ]);
    expect(result.text).toBe('The user now sees the dashboard "a\\u202eb\\n\\"c\\"".');
    expect(linkOf(result).title).toBe('Dashboard a\\u202eb\\u000a"c"');
  });
});

describe('open_explore', () => {
  test.each([
    ['lab-prometheus', 'up{job="a&b"}', 'expr'],
    ['Loki', '{env="lab"} |= "100% #1"', 'expr'],
    ['lab-tempo', '{ duration > 1s }', 'query'],
  ])('opens %s with the query and the range', async (datasource, query, field) => {
    const { client, result } = await run('open_explore', { datasource, query, from: 'now-3h' });
    expect(result).toEqual(
      expect.objectContaining({ isError: false, text: expect.stringContaining('The user now sees Explore') })
    );
    const { pathname, parameters } = linkOf(result);
    expect(pathname).toBe('/explore');
    const [pane] = Object.values(JSON.parse(Object.fromEntries(parameters).panes)) as Array<Record<string, unknown>>;
    expect(pane).toMatchObject({ queries: [{ [field]: query }], range: { from: 'now-3h', to: 'now' } });
    expect(locationService.getLocation().pathname).toBe('/explore');
    expect(client.sent).toEqual([]);
  });

  test.each([
    [{ datasource: 'lab-postgres-reader', query: 'DROP TABLE a' }, 'without asking the user'],
    [{ datasource: 'lab-testdata', query: 'x' }, 'without asking the user'],
    [{ datasource: 'other-decoy', query: 'SELECT 1' }, 'without asking the user'],
    [{ datasource: 'nope', query: 'up' }, 'nope'],
    [{ datasource: 'lab-prometheus', query: ' ' }, 'query is empty'],
    [{ datasource: 'lab-prometheus', query: 'up{job="$job"}' }, 'variable'],
    [{ datasource: 'lab-prometheus', query: 'up', to: 'soon' }, 'to is not a time'],
  ])('refuses %j and stays on the page', async (args, message) => {
    const { result } = await run('open_explore', args);
    expect(result).toEqual(expect.objectContaining({ isError: true, text: expect.stringContaining(message) }));
    expect(result.display).toBeUndefined();
    expect(here()).toBe(ELSEWHERE);
  });

  test('refuses a user without the right, whom Grafana would send to the home page', async () => {
    config.bootData.user.permissions = {};
    const { result } = await run('open_explore', { datasource: 'lab-prometheus', query: 'up' });
    expect(result).toEqual(
      expect.objectContaining({ isError: true, text: expect.stringContaining('no right to open Explore') })
    );
    expect(here()).toBe(ELSEWHERE);
  });
});

describe('the page of the user', () => {
  const OPEN = { uid: 'lab' };

  test.each([WORKSPACE_PATH, `${WORKSPACE_PATH}/`, `${WORKSPACE_PATH}/c/1`])(
    'stays on the workspace page %s',
    async (page) => {
      locationService.replace(page);
      const { result } = await run('open_dashboard', OPEN, readRecorded('open-dashboard'));
      expect(result).toEqual(
        expect.objectContaining({ isError: false, text: expect.stringContaining('was not opened') })
      );
      expect(linkOf(result).pathname).toBe('/d/lab');
      expect(here()).toBe(page);
    }
  );

  test('is left from the page of another plugin with a longer name', async () => {
    locationService.replace(`${WORKSPACE_PATH}-other`);
    await run('open_dashboard', OPEN, readRecorded('open-dashboard'));
    expect(locationService.getLocation().pathname).toBe('/d/lab');
  });

  test('stays when Grafana asks about unsaved changes, and the answer says so', async () => {
    const unblock = locationService.getHistory().block(() => false);
    try {
      const { result } = await run('open_dashboard', OPEN, readRecorded('open-dashboard'));
      expect(result).toEqual(
        expect.objectContaining({ isError: false, text: expect.stringContaining('asks the user about unsaved') })
      );
      expect(linkOf(result).pathname).toBe('/d/lab');
      expect(here()).toBe(ELSEWHERE);
    } finally {
      unblock();
    }
  });

  test('stays when the turn ended before the answer came', async () => {
    const controller = new AbortController();
    const reason = new Error('the turn was stopped');
    const context = testContext({ signal: controller.signal });
    const result = run('open_dashboard', OPEN, readRecorded('open-dashboard'), context);
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(here()).toBe(ELSEWHERE);
  });
});
