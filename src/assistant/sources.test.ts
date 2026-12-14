import { expect, it, vi, mock } from 'bun:test';
import { config } from '@grafana/runtime';

import { checkCall } from '../agent/toolCalls';
import { actionDefinitions } from '../investigation/actions';
import { knowledgeSource } from '../knowledge/source';
import { createRegistry } from './registry';
import { SOURCES } from './sources';

const own = SOURCES.filter(({ remote }) => !remote);

const mockGet = vi.fn();
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet }),
}));

/** What one session gets from the sources of this plugin, with a saved skill, because its tool appears only then. */
async function openOwn() {
  Object.assign(config.bootData.user, { isSignedIn: true, id: 3, orgId: 1, orgRole: 'Editor' });
  const stamp = '2026-01-01T00:00:00Z';
  const skill = { id: 's', scope: 'user', version: 1, createdAt: stamp, updatedAt: stamp, name: 'triage' };
  mockGet.mockImplementation(async (path: string) => ({
    items: path.endsWith('/skills?scope=user') ? [{ ...skill, description: 'd', content: 'c', enabled: true }] : [],
  }));
  await knowledgeSource.refresh(new AbortController().signal);
  const registry = createRegistry(own, () => {});
  return { registry, view: registry.openView() };
}

it('every own tool has a name of its own, also beside the tools of an investigation', async () => {
  const { view } = await openOwn();
  const { tools, problems } = view.collect(Infinity);
  // the registry leaves out the second tool with a name and tells it here
  expect(problems).toEqual([]);
  const names = [...tools.map(({ name }) => name), ...Object.keys(actionDefinitions)];
  expect(new Set(names).size).toBe(names.length);
  expect(names).toEqual(
    expect.arrayContaining([
      'run_sql',
      'create_alert_rule',
      'expire_silence',
      'open_dashboard',
      'edit_dashboard',
      'load_skill',
    ])
  );
});

it('the remote sources come last, so that a tool of theirs never takes the place of an own one', () => {
  expect(SOURCES.slice(0, own.length)).toEqual(own);
});

it('the tools that share the marks belong to one session', async () => {
  const { registry, view } = await openOwn();
  const find = (from: typeof view, name: string) => from.collect(Infinity).tools.find((tool) => tool.name === name);
  const other = registry.openView();
  for (const name of ['run_sql', 'create_alert_rule', 'edit_dashboard']) {
    expect(find(view, name)).toBeDefined();
    expect(find(view, name)).toBe(find(view, name));
    expect(find(view, name)).not.toBe(find(other, name));
    expect(find(registry, name)).toBeUndefined();
  }
});

it('an empty text in an optional parameter counts as left out for every own tool', async () => {
  const { view } = await openOwn();
  const withOptional = view
    .collect(Infinity)
    .tools.filter(
      ({ parameters: { properties = {}, required = [] } }) => Object.keys(properties).length > required.length
    );
  expect(withOptional.filter(({ dropsEmptyTexts }) => !dropsEmptyTexts).map(({ name }) => name)).toEqual([]);
});

it('the update tools take a call with empty optional texts, and keep an empty label inside labels', async () => {
  const { view } = await openOwn();
  const { tools } = view.collect(Infinity);
  const rule = checkCall(
    {
      name: 'update_alert_rule',
      arguments: JSON.stringify({ uid: 'r1', threshold: 5, paused: '', summary: '', labels: { team: '' } }),
    },
    tools
  );
  expect(rule).not.toHaveProperty('refusal');
  expect(JSON.parse('args' in rule ? rule.args : '{}')).toEqual({ uid: 'r1', threshold: 5, labels: { team: '' } });
  const silence = checkCall(
    { name: 'update_silence', arguments: JSON.stringify({ id: 's1', end: 'now+2h', matchers: '', comment: '' }) },
    tools
  );
  expect(silence).not.toHaveProperty('refusal');
  expect(JSON.parse('args' in silence ? silence.args : '{}')).toEqual({ id: 's1', end: 'now+2h' });
});
