import { beforeEach, describe, expect, it, vi } from 'bun:test';
import { locationService } from '@grafana/runtime';

import type { AgentSession, OpenSession } from '../agent/session';
import type { Conversation, ErrorBody } from '../contracts';
import {
  configureAssistant,
  deleteConversation,
  getChat,
  openConversation,
  sendDraft,
  setDraft,
  startConversation,
  subscribeChat,
} from './assistant';
import type { ConversationStorage } from './recorder';
import {
  conversation,
  deferred,
  openScripted,
  resetChat,
  scriptSession,
  settle,
  toolEntry,
  userEntry,
} from './scriptedSession';

/** Gives every opened conversation its own scripted session, in the order of opening. */
function setup(storage: Partial<ConversationStorage>) {
  const opened: Array<ReturnType<typeof scriptSession>> = [];
  const openSession = vi.fn<(...args: Parameters<OpenSession>) => AgentSession>((initial) => {
    const scripted = scriptSession(initial);
    opened.push(scripted);
    return scripted.session;
  });
  resetChat();
  configureAssistant({
    openSession,
    storage: {
      list: vi.fn(),
      load: async (id) => conversation(id),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      ...storage,
    },
  });
  startConversation();
  opened.splice(0, opened.length - 1);
  return { opened, openSession };
}

// first in the file, because the state lives as long as the page
it('has no session before a factory is configured', () => {
  configureAssistant({});
  expect(getChat().session).toBeUndefined();
  const { session } = scriptSession();
  configureAssistant({ openSession: () => session });
  expect(getChat().session).toBe(session);
});

it('keeps the open conversation when the configuration changes', () => {
  const { session } = openScripted();
  configureAssistant({ openSession: () => scriptSession().session, commands: [] });
  expect(getChat().session).toBe(session);
  expect(session.dispose).not.toHaveBeenCalled();
});

describe('opening a conversation', () => {
  it('reuses the first request label after the server assigns a different record id', async () => {
    const usageId = 'abc00000-1234-4321-abcd-000000000099';
    const entries = [{ ...userEntry('first'), usageId }];
    const { openSession } = setup({ load: async (id) => conversation(id, 1, entries) });
    await openConversation('saved');
    expect(openSession).toHaveBeenLastCalledWith({ mode: 'learn', entries, usageId });
  });

  it('opens the stored entries in the stored mode and disposes the old session', async () => {
    const entries = [userEntry('a')];
    const { opened, openSession } = setup({ load: async (id) => conversation(id, 3, entries) });
    await openConversation('one');
    expect(openSession).toHaveBeenLastCalledWith({ mode: 'learn', entries, usageId: 'one' });
    expect(opened[0].session.dispose).toHaveBeenCalledTimes(1);
    expect(getChat().session).toBe(opened[1].session);
  });

  it('shows the conversation that was asked for last, whatever loads last', async () => {
    const slow = deferred<Conversation>();
    const { openSession } = setup({ load: async (id) => (id === 'slow' ? slow.promise : conversation(id)) });
    const first = openConversation('slow');
    await openConversation('fast');
    const { session } = getChat();
    const calls = openSession.mock.calls.length;
    slow.resolve(conversation('slow'));
    await first;
    expect(getChat().session).toBe(session);
    expect(openSession).toHaveBeenCalledTimes(calls);
  });

  it('keeps the current conversation when the record cannot be loaded', async () => {
    const { opened } = setup({ load: () => Promise.reject({ code: 'not_found', message: 'gone' }) });
    await expect(openConversation('one')).rejects.toEqual({ code: 'not_found', message: 'gone' });
    expect(getChat().session).toBe(opened[0].session);
    expect(opened[0].session.dispose).not.toHaveBeenCalled();
  });
});

describe('opening while something is on its way', () => {
  it('does not stop a turn that started during the loading', async () => {
    const loading = deferred<Conversation>();
    const { opened } = setup({ load: () => loading.promise });
    const opening = openConversation('one');
    opened[0].show({ phase: 'streaming' });
    loading.resolve(conversation('one'));
    await opening;
    expect(getChat().session).toBe(opened[0].session);
    expect(opened[0].session.dispose).not.toHaveBeenCalled();
  });

  it('comes back to a conversation that still saves without loading it, so nothing of it is missing', async () => {
    const saving = deferred<Conversation>();
    const load = vi.fn(async (id: string) => conversation(id));
    const { opened } = setup({ load, update: () => saving.promise });
    await openConversation('one');
    opened[1].show({ entries: [userEntry('a')] });
    startConversation();
    await expect(openConversation('one')).resolves.toBe(true);
    expect(getChat().session).toBe(opened[1].session);
    expect(load).toHaveBeenCalledTimes(1);
    saving.resolve(conversation('one', 2));
    await settle();
    expect(getChat()).toMatchObject({ conversationId: 'one', session: opened[1].session, unsaved: [] });
  });

  it('opens the open conversation again only after a conflict', async () => {
    const load = vi.fn(async (id: string) => conversation(id));
    const update = vi.fn().mockRejectedValue({ code: 'version_conflict', message: 'no' });
    const { opened } = setup({ load, update });
    await openConversation('one');
    await openConversation('one');
    expect(load).toHaveBeenCalledTimes(1);
    opened[1].show({ entries: [userEntry('a')] });
    await settle();
    await openConversation('one');
    expect(load).toHaveBeenCalledTimes(2);
    expect(getChat().historyProblem).toBeUndefined();
  });
});

describe('deleting', () => {
  it('waits for the save of the open conversation, deletes the version it got, and starts a new one', async () => {
    const saving = deferred<Conversation>();
    const create = vi.fn();
    const update = vi.fn(() => saving.promise);
    const remove = vi.fn(async () => {});
    const { opened } = setup({ create, update, remove });
    await openConversation('one');
    opened[1].show({ entries: [userEntry('a')] });
    const deleting = deleteConversation({ id: 'one', version: 1 });
    // the turn goes on meanwhile
    opened[1].show({ entries: [userEntry('a'), userEntry('b')] });
    await settle();
    expect(remove).not.toHaveBeenCalled();

    saving.resolve(conversation('one', 2));
    await deleting;
    expect(remove).toHaveBeenCalledWith('one', 2);
    expect(getChat().conversationId).toBeUndefined();
    expect(getChat().session).toBe(opened[2].session);
    opened[1].show({ entries: [userEntry('c')] });
    await settle();
    expect(update).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('checks the confirmed shared version after a pending save and allows further saves', async () => {
    const shared: Conversation = { ...conversation('one'), scope: 'org' };
    const saving = deferred<Conversation>();
    const update = vi
      .fn()
      .mockReturnValueOnce(saving.promise)
      .mockResolvedValue({ ...shared, version: 3 });
    const remove = vi.fn();
    const { opened } = setup({ load: async () => shared, update, remove });
    await openConversation('one');
    const first = userEntry('a');
    opened[1].show({ entries: [first] });
    const deleting = deleteConversation({ id: 'one', version: 1, mode: 'permanent' });
    saving.resolve({ ...shared, version: 2, entries: [first] });
    await expect(deleting).rejects.toMatchObject({ code: 'version_conflict' });
    expect(remove).not.toHaveBeenCalled();
    opened[1].show({ entries: [first, userEntry('b')] });
    await settle();
    expect(update).toHaveBeenLastCalledWith('one', expect.objectContaining({ version: 2 }));
  });

  it('keeps the open conversation and goes on saving when the deletion fails', async () => {
    const update = vi.fn(async () => conversation('one', 2));
    const remove = vi.fn().mockRejectedValue({ code: 'storage_unavailable', message: 'down' });
    const { opened } = setup({ update, remove });
    await openConversation('one');
    const deleting = deleteConversation({ id: 'one', version: 1 });
    opened[1].show({ entries: [userEntry('a')] });
    await expect(deleting).rejects.toEqual({ code: 'storage_unavailable', message: 'down' });
    await settle();
    expect(getChat().session).toBe(opened[1].session);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('does not call a stored conversation unsaved when its deletion fails', async () => {
    setup({ remove: () => Promise.reject({ code: 'storage_unavailable', message: 'down' }) });
    await openConversation('one');
    await expect(deleteConversation({ id: 'one', version: 1 })).rejects.toMatchObject({ message: 'down' });
    expect(getChat()).toMatchObject({ conversationId: 'one', historyProblem: undefined });
  });

  it('lets the user open the newer record when a deletion finds one', async () => {
    const load = vi.fn(async (id: string) => conversation(id, 2));
    const problem = { code: 'version_conflict', message: 'changed' };
    setup({ load, remove: () => Promise.reject(problem) });
    await openConversation('one');
    await expect(deleteConversation({ id: 'one', version: 1 })).rejects.toEqual(problem);
    expect(getChat()).toMatchObject({ conversationId: 'one', historyProblem: problem });
    await openConversation('one');
    expect(load).toHaveBeenCalledTimes(2);
    expect(getChat().historyProblem).toBeUndefined();
  });

  it('deletes the newer record of the open conversation when nothing in it is unsaved', async () => {
    const remove = vi.fn(async () => {}).mockRejectedValueOnce({ code: 'version_conflict', message: 'changed' });
    const { opened } = setup({ remove });
    await openConversation('one');
    await expect(deleteConversation({ id: 'one', version: 1 })).rejects.toMatchObject({ code: 'version_conflict' });
    await deleteConversation({ id: 'one', version: 2 });
    expect(remove).toHaveBeenLastCalledWith('one', 2);
    expect(getChat()).toMatchObject({ conversationId: undefined, session: opened[2].session });
  });

  it('deletes another record in the version of the list and leaves the open conversation alone', async () => {
    const remove = vi.fn(async () => {});
    const { opened } = setup({ remove });
    const revision = getChat().historyRevision;
    await deleteConversation({ id: 'other', version: 4 });
    expect(remove).toHaveBeenCalledWith('other', 4);
    expect(getChat().session).toBe(opened[0].session);
    expect(getChat().historyRevision).not.toBe(revision);
  });

  it('takes a record that is already gone as deleted', async () => {
    const { opened } = setup({ remove: () => Promise.reject({ code: 'not_found', message: 'gone' }) });
    await openConversation('one');
    await deleteConversation({ id: 'one', version: 1 });
    expect(getChat().session).toBe(opened[2].session);
  });
});

describe('saving', () => {
  it('creates the record with the first entries and then updates the version it got', async () => {
    const create = vi.fn(async () => conversation('new', 1));
    const update = vi.fn(async () => conversation('new', 2));
    const { opened } = setup({ create, update });
    const first = [userEntry('a')];
    const items = [{ type: 'user' as const, id: 'u', text: '  Why is it slow?  ', mentions: [] }];
    opened[0].show({ entries: first, items });
    await settle();
    expect(create).toHaveBeenCalledWith({ title: 'Why is it slow?', mode: 'chat', entries: first, scope: 'user' });

    const second = [...first, userEntry('b')];
    opened[0].show({ entries: second });
    await settle();
    expect(update).toHaveBeenCalledWith('new', { title: 'Title new', mode: 'chat', entries: second, version: 1 });
  });

  it('sends one request at a time and skips states in between', async () => {
    const creating = deferred<Conversation>();
    const update = vi.fn(async () => conversation('new', 2));
    const { opened } = setup({ create: () => creating.promise, update });
    const entries = ['a', 'b', 'c'].map(userEntry);
    opened[0].show({ entries: entries.slice(0, 1) });
    opened[0].show({ entries: entries.slice(0, 2) });
    opened[0].show({ entries });
    await settle();
    expect(update).not.toHaveBeenCalled();
    creating.resolve(conversation('new', 1));
    await settle();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('new', expect.objectContaining({ entries, version: 1 }));
  });

  it('does not save while only the visible text changes', async () => {
    const create = vi.fn();
    const { opened } = setup({ create });
    opened[0].show({ phase: 'streaming' });
    opened[0].show({ entries: [] });
    await settle();
    expect(create).not.toHaveBeenCalled();
  });

  it('does not save again when a new list holds the same entries', async () => {
    const create = vi.fn(async () => conversation('new'));
    const update = vi.fn();
    const { opened } = setup({ create, update });
    const entries = [userEntry('a')];
    opened[0].show({ entries });
    await settle();
    opened[0].show({ entries: [...entries] });
    await settle();
    expect(create).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('saves the result that takes the place of a cancelled tool call under the same id', async () => {
    const update = vi.fn(async () => conversation('new', 2));
    const { opened } = setup({ create: async () => conversation('new', 1), update });
    const question = userEntry('a');
    opened[0].show({ entries: [question, toolEntry('b', 'cancelled')] });
    // this save runs before the tool call ends
    await settle();
    const entries = [question, toolEntry('b', '42 series')];
    opened[0].show({ entries });
    await settle();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('new', expect.objectContaining({ entries, version: 1 }));
  });

  it('a save that ends after another record was opened stays with its own record', async () => {
    const saving = deferred<Conversation>();
    const update = vi.fn((id: string) => (id === 'old' ? saving.promise : Promise.resolve(conversation(id, 8))));
    const { opened } = setup({ load: async (id) => conversation(id, id === 'old' ? 1 : 7), update });
    await openConversation('old');
    opened[1].show({ entries: [userEntry('old-1')] });
    await openConversation('next');
    const { session } = getChat();

    // the old session also finishes a message after the switch
    opened[1].show({ entries: [userEntry('old-1'), userEntry('old-2')] });
    saving.resolve(conversation('old', 2));
    await settle();
    expect(getChat()).toMatchObject({ conversationId: 'next', historyProblem: undefined });
    expect(getChat().session).toBe(session);
    expect(update.mock.calls.map(([id]) => id)).toEqual(['old', 'old']);
    expect(update).toHaveBeenLastCalledWith('old', expect.objectContaining({ version: 2 }));

    opened[2].show({ entries: [userEntry('next-1')] });
    await settle();
    expect(update).toHaveBeenLastCalledWith('next', expect.objectContaining({ version: 7, title: 'Title next' }));
  });

  it('a failure of the old conversation does not show on the new one', async () => {
    const saving = deferred<Conversation>();
    const { opened } = setup({ create: () => saving.promise });
    opened[0].show({ entries: [userEntry('a')] });
    startConversation();
    saving.reject({ code: 'storage_unavailable', message: 'down' });
    await settle();
    expect(getChat().historyProblem).toBeUndefined();
  });

  it('reports a failure and clears it after the next save that works', async () => {
    const problem: ErrorBody = { code: 'storage_unavailable', message: 'down' };
    const create = vi.fn().mockRejectedValueOnce(problem).mockResolvedValueOnce(conversation('new'));
    const { opened } = setup({ create });
    opened[0].show({ entries: [userEntry('a')] });
    await settle();
    expect(getChat().historyProblem).toEqual(problem);
    // no new entry, so no new request
    opened[0].show({ phase: 'streaming' });
    expect(create).toHaveBeenCalledTimes(1);
    opened[0].show({ entries: [userEntry('a'), userEntry('b')] });
    await settle();
    expect(getChat().historyProblem).toBeUndefined();
  });

  it.each(['identity_missing', 'version_conflict', 'not_found'] as const)('stops after %s', async (code) => {
    const create = vi.fn().mockRejectedValue({ code, message: 'no' });
    const { opened } = setup({ create });
    opened[0].show({ entries: [userEntry('a')] });
    await settle();
    opened[0].show({ entries: [userEntry('a'), userEntry('b')] });
    await settle();
    expect(create).toHaveBeenCalledTimes(1);
    expect(getChat().historyProblem?.code).toBe(code);
  });

  it('survives an error that is not an ErrorBody', async () => {
    const { opened } = setup({ create: () => Promise.reject(new TypeError('network')) });
    opened[0].show({ entries: [userEntry('a')] });
    await settle();
    expect(getChat().historyProblem).toEqual({ code: 'internal', message: 'The request failed.' });
  });
});

describe('sending', () => {
  beforeEach(() => locationService.push('/'));

  it('sends the text, the mentions still in it, and the view of this moment', () => {
    const { session } = openScripted();
    const kept = { kind: 'dashboard' as const, id: 'abc', label: 'API latency' };
    const removed = { kind: 'metric' as const, id: 'up', label: 'up' };
    setDraft({ text: ' Why is @API latency red? ', mentions: [kept, removed] });
    locationService.push('/d/abc/api?from=now-3h&to=now&viewPanel=panel-4');
    sendDraft();
    locationService.push('/d/other?from=now-5m&to=now');
    expect(session.send).toHaveBeenCalledWith({
      text: 'Why is @API latency red?',
      mentions: [kept],
      view: { page: { dashboardUid: 'abc', panelId: 4 }, timeRange: { from: 'now-3h', to: 'now' } },
    });
    expect(getChat().draft).toEqual({ text: '', mentions: [] });
  });

  it('does not count a mention whose text is only a part of a longer mention', () => {
    const { session } = openScripted();
    const first = { kind: 'live panel' as const, id: '1', label: 'CPU' };
    const second = { kind: 'live panel' as const, id: '2', label: 'CPU (2)' };
    const both = 'Add the panel @CPU to a dashboard.\n\nAdd the panel @CPU (2) to a dashboard.';
    for (const [text, mentions] of [
      [both, [first, second]],
      ['Add the panel @CPU (2) to a dashboard.', [second]],
      ['Add the panel @CPU to a dashboard.', [first]],
    ] as const) {
      setDraft({ text, mentions: [first, second] });
      sendDraft();
      expect(session.send).toHaveBeenLastCalledWith(expect.objectContaining({ text, mentions }));
    }
  });

  it('keeps the draft while a turn runs', () => {
    const { session, show } = openScripted();
    show({ phase: 'awaiting-approval' });
    setDraft({ text: 'next', mentions: [] });
    sendDraft();
    expect(session.send).not.toHaveBeenCalled();
    expect(getChat().draft.text).toBe('next');
  });
});

it('tells subscribers about changes until they leave', () => {
  const listener = vi.fn();
  const leave = subscribeChat(listener);
  setDraft({ text: 'a', mentions: [] });
  leave();
  setDraft({ text: 'b', mentions: [] });
  expect(listener).toHaveBeenCalledTimes(1);
});
