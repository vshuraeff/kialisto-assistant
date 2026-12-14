import { afterEach, beforeEach, describe, expect, test, vi, mock } from 'bun:test';
import { config } from '@grafana/runtime';

import { calls, input, openTestSession, says, until } from '../../agent/testSession';
import { createRegistry, type Offer } from '../../assistant/registry';
import { deferred } from '../../chat/scriptedSession';
import type { McpCallRequest, McpServer, McpTool, StreamEvent, ToolContext } from '../../contracts';
import { createMcpSource } from './index';

const mockGet = vi.fn();
mock.module('@grafana/runtime', () => ({
  config: {
    appSubUrl: '/grafana',
    bootData: { user: { isSignedIn: true, id: 3, login: 'alice', orgId: 7, orgRole: 'Editor' } },
  },
  getBackendSrv: () => ({ get: mockGet }),
}));

const resources = '/api/plugins/vshuraeff-kialisto-app/resources/v1/mcp';
const time = '2026-01-01T00:00:00Z';
const station: McpServer = {
  id: 'station',
  scope: 'user',
  version: 1,
  name: 'Weather station',
  url: 'https://weather.example/mcp',
  enabled: true,
  headers: [],
  autoApprovedTools: [],
  createdAt: time,
  updatedAt: time,
};
type CatalogFixture = Omit<McpTool, 'serverVersion'> & { serverVersion?: number };

const unit: CatalogFixture = {
  serverId: station.id,
  serverVersion: station.version,
  name: 'get_unit',
  description: 'Read the units configured for a weather series.',
  parameters: { type: 'object', properties: { series: { type: 'string' } }, required: ['series'] },
  readOnlyHint: true,
  requiresApproval: true,
};
const args = { series: 'temperature' };
const originalFetch = global.fetch;
const send = vi.fn();

beforeEach(() => {
  mockGet.mockReset();
  send.mockReset();
  global.fetch = Object.assign(send, { preconnect: originalFetch.preconnect });
  config.bootData.user.orgId = 7;
});

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

/** The name that the backend gives to the user of a request. */
const ACTOR = 'sha-of-user-3';
/** The user of the page, which the backend compares with the user who is signed in. */
const PAGE_USER = { 'X-Assistant-Page-Org': '7', 'X-Assistant-Page-Login': 'alice' };
const OTHER_USER_ANSWER = { status: 403, data: { error: { code: 'identity_changed', message: 'Sign in again.' } } };

function mockCatalog(
  items: CatalogFixture[] | Promise<CatalogFixture[]> = [unit],
  servers: McpServer[] = [station],
  actor = ACTOR
) {
  mockGet.mockImplementation(async (path: string) => {
    switch (path) {
      case `${resources}/tools`:
        return { actor, items: await items, failures: [] };
      case `${resources}/servers?scope=user`:
        return { items: servers.filter(({ scope }) => scope === 'user') };
      case `${resources}/servers?scope=org`:
        return { items: servers.filter(({ scope }) => scope === 'org') };
      default:
        throw new Error('unexpected resource');
    }
  });
}

function reply(status: number, response: unknown) {
  send.mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => response });
}

function context(maxResultChars = 100): ToolContext {
  return { signal: new AbortController().signal, page: {}, timeRange: { from: 'now-1h', to: 'now' }, maxResultChars };
}

async function loadTool() {
  mockCatalog();
  const source = createMcpSource();
  await source.refresh(context().signal);
  const tool = await until(() => source.tools?.()[0]);
  return { source, tool };
}

test('refresh is lazy and coalesced, with stable names and a cached list while reloading', async () => {
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let complete: (items: CatalogFixture[]) => void = () => undefined;
  const waiting = new Promise<CatalogFixture[]>((resolve) => (complete = resolve));
  const other = { ...station, id: 'north', name: 'North station', scope: 'org' } satisfies McpServer;
  const longName = 'Weather.Units_' + 'long_'.repeat(20);
  const items = [
    { ...unit, name: longName },
    { ...unit, name: longName, serverId: other.id },
    { ...unit, serverId: 'unregistered' },
  ];
  mockCatalog(waiting, [station, other]);
  const source = createMcpSource();
  const changed = vi.fn();
  const unsubscribe = source.subscribe?.(changed);
  const controller = new AbortController();
  expect(mockGet).not.toHaveBeenCalled();
  const stopped = new AbortController();
  stopped.abort();
  await source.refresh(stopped.signal);
  expect(mockGet).not.toHaveBeenCalled();
  await Promise.all([source.refresh(controller.signal), source.refresh(controller.signal)]);
  expect(source.tools?.()).toEqual([]);
  await until(() => mockGet.mock.calls.length === 3);
  expect(mockGet.mock.calls.map(([path]) => path)).toEqual([
    `${resources}/servers?scope=user`,
    `${resources}/servers?scope=org`,
    `${resources}/tools`,
  ]);

  complete(items);
  await until(() => source.tools?.().length === 2);
  const names = source.tools?.().map((tool) => tool.name) ?? [];
  expect(new Set(names).size).toBe(2);
  names.forEach((name) => expect(name).toMatch(/^mcp_Weather_Units_[a-zA-Z0-9_-]{1,46}$/));
  expect(source.problem?.()).toBe('Some MCP tools could not be discovered.');
  expect(changed).toHaveBeenCalledTimes(1);
  await source.refresh(controller.signal);
  expect(mockGet).toHaveBeenCalledTimes(3);

  now += 15_001;
  mockCatalog(items.slice(0, 2).reverse(), [other, station]);
  await source.refresh(controller.signal);
  expect(source.tools?.().map((tool) => tool.name)).toEqual(names);
  await until(() => changed.mock.calls.length === 2);
  expect(source.tools?.().map((tool) => tool.name)).toEqual(names);
  expect(source.problem?.()).toBeUndefined();
  unsubscribe?.();
});

test('a failed refresh keeps the last catalog and backs off', async () => {
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { source, tool } = await loadTool();
  now += 60_001;
  mockGet.mockRejectedValue(new TypeError('discovery unavailable'));
  await source.refresh(context().signal);
  await until(() => source.problem?.());
  expect(source.tools?.()).toEqual([tool]);
  expect(source.problem?.()).toContain('The last tool list is still shown.');
  await source.refresh(context().signal);
  expect(mockGet).toHaveBeenCalledTimes(5);
});

test('a disabled registration does not start tool discovery', async () => {
  mockCatalog([unit], [{ ...station, enabled: false }]);
  const source = createMcpSource();
  const loaded = vi.fn();
  const unsubscribe = source.subscribe?.(loaded);
  await source.refresh(context().signal);
  await until(() => loaded.mock.calls.length === 1);
  expect(mockGet.mock.calls.map(([path]) => path)).toEqual([
    `${resources}/servers?scope=user`,
    `${resources}/servers?scope=org`,
  ]);
  expect(source.tools?.()).toEqual([]);
  unsubscribe?.();
});

test('tools from a different or missing registration version are skipped', async () => {
  const missingVersion = { ...unit, name: 'missing_version' };
  delete missingVersion.serverVersion;
  mockCatalog([unit, { ...unit, name: 'different_version', serverVersion: 2 }, missingVersion]);
  const source = createMcpSource();
  await source.refresh(context().signal);
  await until(() => source.tools?.()[0]);
  expect(source.tools?.().map(({ name }) => name)).toEqual([expect.stringContaining('mcp_get_unit_')]);
  expect(source.problem?.()).toBe('Some MCP tools could not be discovered.');
});

test('discarding an old viewer refresh cannot replace the current tool list', async () => {
  let complete: (items: CatalogFixture[]) => void = () => undefined;
  mockCatalog(new Promise((resolve) => (complete = resolve)));
  const source = createMcpSource();
  await source.refresh(context().signal);
  await until(() => mockGet.mock.calls.length === 3);
  const newer = { ...unit, name: 'get_current_unit' };
  config.bootData.user.orgId = 8;
  mockCatalog([newer]);
  await source.refresh(context().signal);
  const current = await until(() => source.tools?.()[0]);
  complete([unit]);
  await Promise.resolve();
  expect(current.name).toContain('get_current_unit');
  expect(source.tools?.()).toEqual([current]);
});

test('a cached offer whose registration changed cannot dispatch', async () => {
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { source, tool } = await loadTool();
  now += 60_001;
  mockCatalog([{ ...unit, serverVersion: 2 }], [{ ...station, version: 2 }]);
  await source.refresh(context().signal);
  await until(() => source.tools?.()[0] !== tool);
  const result = await tool.execute(args, context());
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining('tool list changed') });
  expect(send).not.toHaveBeenCalled();
  await until(() => source.tools?.()[0]);
  expect(mockGet).toHaveBeenCalledTimes(9);
});

test('an editor change replaces pending discovery and revokes queued offers even if the same tools return', async () => {
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { source, tool } = await loadTool();
  now += 60_001;
  const stale = deferred<CatalogFixture[]>();
  mockCatalog(stale.promise);
  await source.refresh(context().signal);
  await until(() => mockGet.mock.calls.length === 6);
  const oldSignal = mockGet.mock.calls[5][3].abortSignal as AbortSignal;
  mockCatalog();
  source.registrationsChanged();
  expect(oldSignal.aborted).toBe(true);
  expect(source.tools?.()).toEqual([]);
  const current = await until(() => source.tools?.()[0]);
  stale.resolve([{ ...unit, name: 'outdated_tool' }]);
  await Promise.resolve();
  expect(current.name).toBe(tool.name);
  expect(source.tools?.()).toEqual([current]);
  await expect(tool.execute(args, context())).resolves.toMatchObject({
    isError: true,
    text: expect.stringContaining('tool list changed'),
  });
  expect(send).not.toHaveBeenCalled();
  expect(mockGet).toHaveBeenCalledTimes(9);
});

test.each(['approve', 'reject'] as const)(
  'honors a human %s decision without sending the call early',
  async (decision) => {
    const { source, tool } = await loadTool();
    expect(source.runsWithoutApproval?.(tool, args)).toBe(false);
    reply(200, { text: 'Celsius.', truncated: false, isError: false, display: { kind: 'link' } });
    const { session, tools, decide, problems } = openTestSession({
      script: [calls([tool.name, args]), says('Done.')],
      offered: [tool],
    });
    try {
      const turn = session.send(input('Check the unit on the weather station.'));
      const card = await until(() => tools().find(({ state }) => state === 'awaiting-approval'));
      expect(card.preview).toEqual({
        title: 'Run get_unit',
        target: 'Weather station (https://weather.example/mcp)',
        changes: [{ setting: 'series', before: null, after: '"temperature"' }],
      });
      expect(send).not.toHaveBeenCalled();
      await decide(decision);
      await turn;
      if (decision === 'approve') {
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(`/grafana${resources}/call`, {
          method: 'POST',
          mode: 'same-origin',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json', 'X-Grafana-Org-Id': '7', ...PAGE_USER },
          body: JSON.stringify({
            actor: ACTOR,
            serverId: station.id,
            serverVersion: station.version,
            tool: unit.name,
            arguments: args,
            approved: true,
          }),
          signal: expect.any(AbortSignal),
        });
        expect(tools()[0].result).toEqual({ text: 'Celsius.', isError: false, truncated: false });
      } else {
        expect(send).not.toHaveBeenCalled();
        expect(tools()[0].state).toBe('rejected');
      }
      expect(problems).toEqual([]);
    } finally {
      session.dispose();
    }
  }
);

test.each([
  [403, 'approval_required'],
  [404, 'not_found'],
  [409, 'version_conflict'],
] as const)('refreshes after a stale pre-dispatch error (%d %s)', async (status, code) => {
  const { source, tool } = await loadTool();
  mockCatalog([{ ...unit, serverVersion: 2 }], [{ ...station, version: 2 }]);
  reply(status, { error: { code, message: 'Review the MCP settings.' } });
  const result = await tool.execute(args, context(250));
  expect(result).toMatchObject({
    isError: true,
    text: expect.stringContaining('Ask the user to send the message again'),
  });
  const current = await until(() => source.tools?.()[0]);
  expect(current).not.toBe(tool);
  expect(mockGet).toHaveBeenCalledTimes(6);
  expect(send).toHaveBeenCalledTimes(1);
});

test('a call carries the user of its own list, and an offer ends when the list is for another user', async () => {
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  // the page still shows the first user after another one signed in, so only the backend knows
  const exempt = { ...unit, requiresApproval: false };
  let signedIn = ACTOR;
  const ran: string[] = [];
  send.mockImplementation(async (_, { body }) => {
    const { actor }: McpCallRequest = JSON.parse(body);
    if (actor !== signedIn) {
      const error = { code: 'version_conflict', message: 'The MCP tools were listed for another user.' };
      return { ok: false, status: 409, json: async () => ({ error }) };
    }
    ran.push(actor);
    return { ok: true, status: 200, json: async () => ({ text: 'Celsius.', truncated: false, isError: false }) };
  });
  mockCatalog([exempt]);
  const source = createMcpSource();
  await source.refresh(context().signal);
  const first = await until(() => source.tools?.()[0]);
  expect(source.runsWithoutApproval?.(first, args)).toBe(true);

  signedIn = 'sha-of-user-4';
  mockCatalog([exempt], [station], signedIn);
  await expect(first.execute(args, context(250))).resolves.toMatchObject({
    isError: true,
    text: expect.stringContaining('tool list changed'),
  });
  expect(ran).toEqual([]);
  const second = await until(() => source.tools?.()[0]);
  await expect(second.execute(args, context())).resolves.toMatchObject({ isError: false });
  expect(ran).toEqual(['sha-of-user-4']);

  // a list that was read again in the background ends the offer before anything is sent
  signedIn = ACTOR;
  mockCatalog([exempt]);
  now += 60_001;
  await source.refresh(context().signal);
  await until(() => source.tools?.()[0] !== second);
  expect(source.runsWithoutApproval?.(second, args)).toBe(false);
  const calls = send.mock.calls.length;
  await expect(second.execute(args, context(250))).resolves.toMatchObject({ isError: true });
  expect(send).toHaveBeenCalledTimes(calls);
});

test('discovery with an empty actor clears chat offers and explains the missing identity', async () => {
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { source, tool } = await loadTool();
  now += 60_001;
  mockCatalog([unit], [station], '');
  await source.refresh(context().signal);
  await until(() => source.problem?.());
  expect(source.tools?.()).toEqual([]);
  expect(source.problem?.()).toContain('ask your administrator to check identity verification');
  await expect(tool.execute(args, context())).resolves.toMatchObject({ isError: true });
  expect(send).not.toHaveBeenCalled();
});

test.each([
  [503, 'not_configured'],
  [400, 'invalid_request'],
  [429, 'too_many_requests'],
  [403, 'destination_denied'],
] as const)('preserves a known pre-dispatch error (%d %s)', async (status, code) => {
  const { tool } = await loadTool();
  reply(status, { error: { code, message: 'Review the MCP settings.' } });
  await expect(tool.execute(args, context())).resolves.toEqual({
    text: 'Review the MCP settings.',
    isError: true,
    truncated: false,
  });
  expect(send).toHaveBeenCalledTimes(1);
});

test('discovery names the user of the page, and a refusal for another signed-in user is explained', async () => {
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { source } = await loadTool();
  for (const [, , , options] of mockGet.mock.calls) {
    expect(options.headers).toEqual({ 'X-Grafana-Org-Id': '7', ...PAGE_USER });
  }
  now += 60_001;
  mockGet.mockRejectedValue(OTHER_USER_ANSWER);
  await source.refresh(context().signal);
  await until(() => source.problem?.());
  expect(source.problem?.()).toContain('Sign in again as the user of this page');
});

test('a call refused because another user is signed in says so, and is no unknown outcome', async () => {
  const { tool } = await loadTool();
  reply(403, OTHER_USER_ANSWER.data);
  await expect(tool.execute(args, context())).resolves.toEqual({
    text: 'Sign in again.',
    isError: true,
    truncated: false,
  });
  expect(send.mock.calls[0][1].headers).toMatchObject(PAGE_USER);
});

test('a call refused for missing identity refreshes the chat catalog', async () => {
  const { source, tool } = await loadTool();
  mockCatalog([unit], [station], '');
  const message = 'Ask an administrator to check identity verification.';
  reply(403, { error: { code: 'identity_missing', message } });

  await expect(tool.execute(args, context())).resolves.toEqual({ text: message, isError: true, truncated: false });
  await until(() => source.problem?.());
  expect(source.tools?.()).toEqual([]);
  expect(send).toHaveBeenCalledTimes(1);
});

test('renews a definitive Grafana 401 once and resends the same confirmed call', async () => {
  const { tool } = await loadTool();
  mockGet.mockResolvedValueOnce({ id: 3, orgId: 7 });
  const unauthorized = vi.fn();
  send.mockResolvedValueOnce({ status: 401, json: unauthorized });
  reply(200, { text: 'Celsius.', truncated: false, isError: false });
  await expect(tool.execute(args, context())).resolves.toMatchObject({ text: 'Celsius.', isError: false });
  expect(mockGet).toHaveBeenLastCalledWith('/api/user', undefined, undefined, { showErrorAlert: false });
  expect(unauthorized).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
});

test.each([
  ['renewal failure', undefined],
  ['different user', { id: 4, orgId: 7 }],
  ['different organization', { id: 3, orgId: 8 }],
  ['missing identity proof', {}],
] as const)('%s leaves the call definitively unsent after Grafana refuses it', async (_, profile) => {
  const { tool } = await loadTool();
  if (profile === undefined) {
    mockGet.mockRejectedValueOnce(new Error('Logged out'));
  } else {
    mockGet.mockResolvedValueOnce(profile);
  }
  reply(401, undefined);
  await expect(tool.execute(args, context())).resolves.toMatchObject({
    isError: true,
    text: 'Your Grafana session has ended. Sign in again, then retry.',
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(mockGet).toHaveBeenCalledTimes(4);
});

test('a second 401 is a definitive rejection and an ambiguous retry response stays unknown', async () => {
  const { tool } = await loadTool();
  mockGet.mockResolvedValueOnce({ id: 3, orgId: 7 });
  reply(401, undefined);
  await expect(tool.execute(args, context())).resolves.toMatchObject({
    isError: true,
    text: 'Your Grafana session has ended. Sign in again, then retry.',
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(mockGet).toHaveBeenCalledTimes(4);
  send.mockClear().mockResolvedValueOnce({ status: 401 });
  mockGet.mockResolvedValueOnce({ id: 3, orgId: 7 });
  reply(502, { error: { code: 'upstream_error', message: 'Response lost after dispatch.' } });
  await expect(tool.execute(args, context())).rejects.toThrow('outcome is unknown');
  expect(send).toHaveBeenCalledTimes(2);
  expect(mockGet).toHaveBeenCalledTimes(5);
});

test.each(['abort', 'registration change', 'active identity change'] as const)(
  'does not resend after %s during renewal',
  async (event) => {
    const { source, tool } = await loadTool();
    const profile = deferred<{ id: number; orgId: number }>();
    mockGet.mockReturnValueOnce(profile.promise);
    reply(401, undefined);
    const controller = new AbortController();
    const call = tool.execute(args, { ...context(), signal: controller.signal });
    await until(() => mockGet.mock.calls.length === 4);
    if (event === 'abort') {
      controller.abort('stopped');
      await expect(call).rejects.toBe('stopped');
      profile.resolve({ id: 3, orgId: 7 });
    } else {
      if (event === 'registration change') {
        source.registrationsChanged();
      } else {
        config.bootData.user.orgId = 8;
      }
      profile.resolve({ id: 3, orgId: 7 });
      await expect(call).resolves.toMatchObject({ isError: true, text: expect.stringContaining('tool list changed') });
    }
    expect(send).toHaveBeenCalledTimes(1);
  }
);

test.each([
  [502, { error: { code: 'upstream_error', message: 'Unknown outcome.' } }],
  [502, { error: { code: 'not_found', message: 'Unknown outcome.' } }],
  [404, { message: 'Request failed.' }],
  [200, { text: 'Incomplete answer.' }],
] as const)('an unconfirmed result (%d) rejects without retry', async (status, body) => {
  const { tool } = await loadTool();
  reply(status, body);
  await expect(tool.execute(args, context())).rejects.toBeInstanceOf(Error);
  expect(send).toHaveBeenCalledTimes(1);
});

test('a completed error from the tool remains a bounded text result', async () => {
  const { tool } = await loadTool();
  reply(200, { text: 'Missing series. '.repeat(20), truncated: true, isError: true });
  const result = await tool.execute(args, context(64));
  expect(result).toMatchObject({ isError: true, truncated: true });
  expect(result.text.length).toBeLessThanOrEqual(64);
});

test('a lost call is shown as unknown by the approval loop', async () => {
  const { tool } = await loadTool();
  send.mockRejectedValue(new TypeError('connection lost'));
  const { session, tools, decide } = openTestSession({
    script: [calls([tool.name, args]), says('The result is unknown.')],
    offered: [tool],
  });
  try {
    const turn = session.send(input('Check the unit.'));
    await decide('approve');
    await turn;
    expect(tools()[0].state).toBe('unknown');
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    session.dispose();
  }
});

describe('tools that their manager exempted', () => {
  const lost: StreamEvent[] = [{ type: 'error', error: { code: 'upstream_error', message: 'Connection lost.' } }];

  /** Decides about a call as the backend does: first the version of the registration, then the exemption. */
  function startBackend(...servers: McpServer[]) {
    const ran: string[] = [];
    const find = (id: string) => servers.find((server) => server.id === id)!;
    const publish = () =>
      mockCatalog(
        servers.flatMap(({ id, version, autoApprovedTools }) =>
          ['get_unit', 'set_unit'].map((name) => ({
            ...unit,
            name,
            serverId: id,
            serverVersion: version,
            requiresApproval: !autoApprovedTools.includes(name),
          }))
        ),
        servers
      );
    publish();
    const refuse = (status: number, code: string) => ({
      ok: false,
      status,
      json: async () => ({ error: { code, message: 'Refused.' } }),
    });
    send.mockImplementation(async (_, { body }) => {
      const { serverId, serverVersion, tool, approved }: McpCallRequest = JSON.parse(body);
      const server = find(serverId);
      if (server.version !== serverVersion) {
        return refuse(409, 'version_conflict');
      }
      if (!approved && !server.autoApprovedTools.includes(tool)) {
        return refuse(403, 'approval_required');
      }
      ran.push(`${serverId}/${tool}`);
      return { ok: true, status: 200, json: async () => ({ text: 'Celsius.', truncated: false, isError: false }) };
    });
    return {
      ran,
      change(id: string, fields: Partial<McpServer>) {
        servers = servers.map((server) => (server.id === id ? { ...server, ...fields } : server));
        publish();
      },
    };
  }

  /** The real loop and the real registry, as the chat joins them. */
  async function openChat(script: StreamEvent[][]) {
    const source = createMcpSource();
    const registry = createRegistry([{ name: 'MCP servers', source, remote: true }], () => {});
    let offer: Offer;
    await registry.refresh(context().signal);
    await until(() => source.tools?.()[0]);
    const chat = openTestSession({
      script,
      prepare: (signal) => registry.refresh(signal),
      tools: () => (offer = registry.collect(100_000)).tools,
      approvalPolicy: (tool, args) => offer.approvalPolicy(tool, args),
    });
    const nameOf = (tool: string, server = station) =>
      source
        .tools?.()
        .find(
          ({ name, description }) => name.startsWith(`mcp_${tool}_`) && description.includes(`server ${server.name}.`)
        )?.name ?? '';
    return { ...chat, source, nameOf };
  }

  const sentApprovals = () => send.mock.calls.map(([, { body }]) => JSON.parse(body).approved);
  const exemptStation = { ...station, autoApprovedTools: ['get_unit'] };

  test('an exempt tool runs without a card and does not claim an approval, and another one asks', async () => {
    const { ran } = startBackend(exemptStation);
    const script: StreamEvent[][] = [];
    const { session, states, decide, nameOf } = await openChat(script);
    script.push(calls([nameOf('get_unit'), args], [nameOf('set_unit'), args]), says('Done.'));
    const turn = session.send(input('Check the unit, then set it.'));
    const card = await decide('approve');
    expect(card.preview?.title).toBe('Run set_unit');
    await turn;
    expect(states()).toEqual(['done', 'done']);
    expect(ran).toEqual(['station/get_unit', 'station/set_unit']);
    expect(sentApprovals()).toEqual([false, true]);
    session.dispose();
  });

  test('the retry after a lost answer asks, and still does not claim an approval', async () => {
    const { ran } = startBackend(exemptStation);
    send.mockRejectedValueOnce(new TypeError('connection lost'));
    const script: StreamEvent[][] = [];
    const { session, states, decide, nameOf } = await openChat(script);
    const call = () => calls([nameOf('get_unit'), args]);
    script.push(call(), lost, call(), says('Done.'));
    await session.send(input('Check the unit.'));
    expect(states()).toEqual(['unknown']);
    const turn = session.retry();
    await until(() => states().includes('awaiting-approval'));
    expect(send).toHaveBeenCalledTimes(1);
    await decide('approve');
    await turn;
    expect(states()).toEqual(['unknown', 'done']);
    expect(ran).toEqual(['station/get_unit']);
    expect(sentApprovals()).toEqual([false, false]);
    session.dispose();
  });

  test.each([
    ['an exemption that was taken back', { autoApprovedTools: [] }],
    ['a changed registration', { version: 2 }],
    ['both', { autoApprovedTools: [], version: 2 }],
  ])('%s while the page is open runs nothing, and the list is read again', async (_, change: Partial<McpServer>) => {
    const { ran, change: save } = startBackend(exemptStation);
    const script: StreamEvent[][] = [];
    const { session, states, tools, nameOf } = await openChat(script);
    const call = () => calls([nameOf('get_unit'), args]);
    save(station.id, change);
    const requests = mockGet.mock.calls.length;
    script.push(call(), says('It changed.'));
    await session.send(input('Check the unit.'));
    expect(states()).toEqual(['failed']);
    expect(tools()[0].result?.text).toContain('tool list changed');
    expect(ran).toEqual([]);
    expect(sentApprovals()).toEqual([false]);

    await until(() => mockGet.mock.calls.length === requests + 3 && nameOf('get_unit'));
    script.push(call(), says('End.'));
    const turn = session.send(input('Again.'));
    if (change.autoApprovedTools) {
      await until(() => states()[1] === 'awaiting-approval');
      expect(ran).toEqual([]);
      session.stop();
    }
    await turn;
    expect(ran).toEqual(change.autoApprovedTools ? [] : ['station/get_unit']);
    session.dispose();
  });

  test('gives nothing to a tool with the same name on another server', async () => {
    const other = { ...station, id: 'north', name: 'North station' };
    const { ran } = startBackend(exemptStation, other);
    const script: StreamEvent[][] = [];
    const { session, states, decide, nameOf } = await openChat(script);
    script.push(calls([nameOf('get_unit', other), args], [nameOf('get_unit'), args]), says('Done.'));
    const turn = session.send(input('Check both units.'));
    const card = await decide('reject');
    expect(card.preview?.target).toContain('North station');
    await turn;
    expect(states()).toEqual(['rejected', 'done']);
    expect(ran).toEqual(['station/get_unit']);
    session.dispose();
  });

  test('holds only for a tool object of an offer that is current, and the question changes nothing', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { change } = startBackend(exemptStation);
    const source = createMcpSource();
    await source.refresh(context().signal);
    const tool = await until(() => source.tools?.()[0]);
    const isFree = () => source.runsWithoutApproval?.(tool, args);
    expect(isFree()).toBe(true);
    expect(source.runsWithoutApproval?.({ ...tool }, args)).toBe(false);
    expect(source.runsWithoutApproval?.(source.tools!()[1], args)).toBe(false);

    config.bootData.user.orgId = 8;
    expect(isFree()).toBe(false);
    config.bootData.user.orgId = 7;
    expect(isFree()).toBe(true);

    // the same version, so that only the exemption tells the two offers apart
    change(station.id, { autoApprovedTools: [] });
    now += 60_001;
    await source.refresh(context().signal);
    await until(() => source.tools?.()[0] !== tool);
    const requests = mockGet.mock.calls.length;
    expect(isFree()).toBe(false);
    expect(mockGet).toHaveBeenCalledTimes(requests);
    await expect(tool.execute(args, context())).resolves.toMatchObject({ isError: true });
    expect(send).not.toHaveBeenCalled();
  });

  test('ends at once when a server was edited on this page', async () => {
    startBackend(exemptStation);
    const source = createMcpSource();
    await source.refresh(context().signal);
    const tool = await until(() => source.tools?.()[0]);
    expect(source.runsWithoutApproval?.(tool, args)).toBe(true);
    source.registrationsChanged();
    expect(source.runsWithoutApproval?.(tool, args)).toBe(false);
  });
});
