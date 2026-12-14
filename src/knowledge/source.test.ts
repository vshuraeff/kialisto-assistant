import { afterEach, beforeEach, expect, it, vi, mock } from 'bun:test';
import { config } from '@grafana/runtime';

import { deferred } from '../chat/scriptedSession';
import type { Quickstart, Rule, Scope, Skill, ToolContext } from '../contracts';
import { OTHER_USER } from '../assistant/viewer';
import { knowledgeSource, refreshKnowledgeAfterEdit } from './source';

const mockGet = vi.fn();
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet }),
}));

const date = '2026-01-01T00:00:00Z';
const record = (scope: Scope, id: string) => ({ scope, id, version: 1, createdAt: date, updatedAt: date });
const rule = (scope: Scope, name: string, content: string, enabled = true): Rule => ({
  ...record(scope, name),
  name,
  content,
  enabled,
});
const skill = (scope: Scope, name: string, description: string, enabled = true): Skill => ({
  ...record(scope, name),
  name,
  description,
  content: `Inspect ${description}.`,
  enabled,
});
const quickstart = (scope: Scope): Quickstart => ({
  ...record(scope, scope),
  title: scope,
  description: '',
  prompt: 'Review current alert counts.',
  mode: 'investigation',
});
const originalUser = { ...config.bootData.user };
let id = 400;

const refresh = () => knowledgeSource.refresh(new AbortController().signal);
const context: ToolContext = {
  signal: new AbortController().signal,
  page: {},
  timeRange: { from: 'now-1h', to: 'now' },
  maxResultChars: 300,
};

beforeEach(() => {
  Object.assign(config.bootData.user, { id: ++id, orgId: 1, isSignedIn: true });
  mockGet.mockReset().mockResolvedValue({ items: [] });
});

afterEach(() => {
  Object.assign(config.bootData.user, originalUser);
});

it('reads both scopes and gives commands, model instructions and exact-name lookup the same enabled skills', async () => {
  const map: Record<string, Array<Rule | Skill | Quickstart>> = {
    'rules?scope=org': [rule('org', 'Notes', 'Use UTC.'), rule('org', 'Disabled', 'Hidden.', false)],
    'rules?scope=user': [rule('user', 'Signals', 'Prefer rates.')],
    'skills?scope=org': [skill('org', 'latency', 'shared latency'), skill('org', 'requests', 'shared requests')],
    'skills?scope=user': [
      skill('user', 'latency', 'personal latency'),
      skill('user', 'requests', 'hidden requests', false),
    ],
    'quickstarts?scope=user': [quickstart('user')],
    'quickstarts?scope=org': [quickstart('org')],
  };
  mockGet.mockImplementation(async (path: string) => ({ items: map[path.slice(path.lastIndexOf('/') + 1)] }));

  expect(mockGet).not.toHaveBeenCalled();
  await refresh();
  expect(mockGet).toHaveBeenCalledTimes(6);
  expect(knowledgeSource.instructions()).toContain('[Organization rule] Notes\nUse UTC.');
  expect(knowledgeSource.instructions()).toContain('[Personal rule] Signals\nPrefer rates.');
  expect(knowledgeSource.instructions()).toContain('latency — personal latency');
  expect(knowledgeSource.instructions()).not.toMatch(/Hidden|shared latency|hidden requests/);
  expect(knowledgeSource.commands()).toEqual([
    { name: 'latency', description: 'personal latency', prompt: 'Inspect personal latency.' },
    { name: 'requests', description: 'shared requests', prompt: 'Inspect shared requests.' },
  ]);
  expect(knowledgeSource.quickstarts().map(({ scope }) => scope)).toEqual(['user', 'org']);
  const [tool] = knowledgeSource.tools();
  expect(tool).toMatchObject({ name: 'load_skill', effect: 'read', readsState: false });
  await expect(tool.execute({ name: 'latency' }, context)).resolves.toMatchObject({
    text: 'Inspect personal latency.',
    isError: false,
  });
  await expect(tool.execute({ name: 'Latency' }, context)).resolves.toMatchObject({ isError: true });
  expect(mockGet).toHaveBeenCalledTimes(6);
});

it('omits whole records that do not fit, reports them to the user, and only loads indexed skills', async () => {
  const oversizedRules = ['Long rule', 'Long name ' + 'x'.repeat(130), 'Another rule', 'Fourth rule', 'Fifth rule'].map(
    (name) => rule('user', name, 'Do not alter dashboard limits. '.repeat(400))
  );
  const shortSkill = { ...skill('user', 'z-small', 'count alerts'), content: 'Review alert counters. '.repeat(30) };
  const indexedSkills = ['alpha', 'beta', 'gamma', 'kappa'].map((name) =>
    skill('user', name, 'about counters '.repeat(63))
  );
  mockGet.mockImplementation(async (path: string) => {
    const items = path.endsWith('rules?scope=user')
      ? [...oversizedRules, rule('user', 'Short rule', 'Keep the alert limits.')]
      : path.endsWith('skills?scope=user')
        ? [...indexedSkills, shortSkill]
        : [];
    return { items };
  });
  await refresh();
  const text = knowledgeSource.instructions();
  expect(text.length).toBeLessThanOrEqual(11002);
  expect(text).toContain('[Personal rule] Short rule\nKeep the alert limits.');
  expect(text).toContain('Omitted 5 saved rules');
  expect(text).toContain('Omitted 1 saved skill');
  expect(text).not.toMatch(/Long rule|Do not alter|kappa/);
  expect(knowledgeSource.commands().map(({ name }) => name)).toEqual(['alpha', 'beta', 'gamma', 'z-small']);
  const problem = knowledgeSource.problem();
  for (const { name } of oversizedRules) {
    expect(problem).toContain(`Personal “${name}”`);
  }
  expect(problem).toContain('Chat omitted 1 saved skill');
  expect(problem).not.toMatch(/kappa|Do not alter/);
  const [tool] = knowledgeSource.tools();
  await expect(tool.execute({ name: 'kappa' }, context)).resolves.toMatchObject({ isError: true });
  const result = await tool.execute({ name: 'z-small' }, context);
  expect(result).toMatchObject({ isError: false, truncated: true });
  expect(result.text.length).toBeLessThanOrEqual(context.maxResultChars);
});

it('keeps rules on operational failure and clears private skills when Grafana cannot identify the user', async () => {
  mockGet.mockImplementation(async (path: string) => {
    if (path.endsWith('rules?scope=org')) {
      return { items: [rule('org', 'Shared', 'Use rate windows.')] };
    }
    if (path.endsWith('skills?scope=user')) {
      return { items: [skill('user', 'latency', 'personal latency')] };
    }
    return { items: [] };
  });
  await refresh();
  mockGet.mockImplementation(async (path: string) => {
    if (path.endsWith('scope=user')) {
      throw { status: 403, data: { error: { code: 'identity_missing', message: 'No private identity' } } };
    }
    if (path.endsWith('rules?scope=org')) {
      throw new Error('Temporary storage failure');
    }
    return { items: path.includes('/skills?') ? [skill('org', 'latency', 'shared latency')] : [] };
  });
  await refresh();
  expect(knowledgeSource.instructions()).toContain('Use rate windows.');
  expect(knowledgeSource.problem()).toMatch(/Private|private/);
  expect(knowledgeSource.problem()).toContain('last loaded rules');
  expect(knowledgeSource.commands()).toEqual([
    { name: 'latency', description: 'shared latency', prompt: 'Inspect shared latency.' },
  ]);
});

it('drops superseded responses and removes former organization data as soon as the active org changes', async () => {
  const old = deferred<{ items: Rule[] }>();
  mockGet.mockReturnValueOnce(old.promise);
  const first = refresh();
  mockGet.mockResolvedValueOnce({ items: [rule('user', 'Current', 'Use p95.')] });
  await refresh();
  old.resolve({ items: [rule('user', 'Superseded', 'Use averages.')] });
  await first;
  expect(knowledgeSource.instructions()).toContain('Use p95.');
  expect(knowledgeSource.instructions()).not.toContain('Use averages.');
  config.bootData.user.orgId++;
  expect(knowledgeSource.instructions()).toBe('');
  expect(knowledgeSource.commands()).toEqual([]);
});

it('refreshes a source already in use after an editor write and notifies its subscribers', async () => {
  refreshKnowledgeAfterEdit();
  expect(mockGet).not.toHaveBeenCalled();
  await refresh();
  const updated = deferred<string>();
  const unsubscribe = knowledgeSource.subscribe(() => {
    if (knowledgeSource.instructions().includes('Check alert groups.')) {
      updated.resolve(knowledgeSource.instructions());
    }
  });
  mockGet.mockResolvedValueOnce({ items: [rule('user', 'Latest', 'Check alert groups.')] });
  refreshKnowledgeAfterEdit();
  try {
    await expect(updated.promise).resolves.toContain('Check alert groups.');
  } finally {
    unsubscribe();
  }
});

it('reads the records of the user of the page, and says to sign in again when another user is signed in', async () => {
  Object.assign(config.bootData.user, { orgId: 7, login: 'alice' });
  const refusal = { status: 403, data: { error: { code: 'identity_changed', message: 'From the backend.' } } };
  mockGet.mockImplementation(async (path: string) => {
    if (path.endsWith('scope=user')) {
      throw refusal;
    }
    return { items: [] };
  });
  await refresh();
  expect(mockGet).toHaveBeenCalledTimes(6);
  for (const [, , , options] of mockGet.mock.calls) {
    expect(options.headers).toEqual({ 'X-Assistant-Page-Org': '7', 'X-Assistant-Page-Login': 'alice' });
  }
  expect(knowledgeSource.problem()).toBe(OTHER_USER);
});
