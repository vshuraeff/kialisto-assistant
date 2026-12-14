import { describe, expect, it } from 'bun:test';
import { createOpenSession } from '../agent';
import type { Mention } from '../agent/session';
import { done, piece, until } from '../agent/testSession';
import type { Conversation, ErrorBody } from '../contracts';
import {
  type AssistantConfig,
  configureAssistant,
  deleteConversation,
  discardUnsaved,
  getChat,
  openConversation,
  openUnsaved,
  retryUnsaved,
  sendDraft,
  setDraft,
  startConversation,
} from './assistant';
import { conversation, deferred, memoryStorage, openScripted, resetChat, settle, userEntry } from './scriptedSession';

const down: ErrorBody = { code: 'storage_unavailable', message: 'down' };
const conflict: ErrorBody = { code: 'version_conflict', message: 'changed' };
const unknownUser: ErrorBody = { code: 'identity_missing', message: 'who' };

const question = (text: string) => ({
  entries: [userEntry(text)],
  items: [{ type: 'user' as const, id: text, text, mentions: [] }],
});

/** True when the browser would ask before it closes the tab. */
const asksBeforeUnload = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

/** A new conversation whose storage holds the records `a` and `b`. */
function setup(config: Partial<AssistantConfig> = {}) {
  const storage = memoryStorage(conversation('a', 1, [userEntry('stored')]), conversation('b'));
  const scripted = openScripted({}, { storage, ...config });
  const reconfigure = (change: Partial<AssistantConfig>) => configureAssistant({ ...getChat().config, ...change });
  return { ...scripted, storage, reconfigure };
}

describe('leaving a conversation', () => {
  /** Leaves a new conversation for `b` while its first save runs, which then fails. */
  async function leaveUnsaved(problem = down) {
    const context = setup();
    const creating = deferred<Conversation>();
    context.storage.create.mockReturnValueOnce(creating.promise);
    context.show(question('Why?'));
    await expect(openConversation('b')).resolves.toBe(true);
    expect(getChat()).toMatchObject({ conversationId: 'b', unsaved: [] });
    expect(asksBeforeUnload()).toBe(true);
    creating.reject(problem);
    await settle();
    const [left] = getChat().unsaved;
    expect(left).toMatchObject({ title: 'Why?', problem });
    expect(getChat()).toMatchObject({ conversationId: 'b', historyProblem: undefined });
    expect(asksBeforeUnload()).toBe(true);
    return { ...context, left };
  }

  it('keeps it when the save fails afterwards, and stores it on request', async () => {
    const { left, storage, session } = await leaveUnsaved();
    storage.create.mockRejectedValueOnce(down);
    retryUnsaved(left.key);
    expect(getChat().unsaved).toEqual([]);
    expect(asksBeforeUnload()).toBe(true);
    await settle();
    expect(getChat().unsaved).toEqual([left]);
    expect(session.dispose).not.toHaveBeenCalled();

    const revision = getChat().historyRevision;
    retryUnsaved(left.key);
    await settle();
    expect(storage.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Why?', entries: session.getSnapshot().entries })
    );
    expect(getChat()).toMatchObject({ conversationId: 'b', unsaved: [] });
    expect(getChat().historyRevision).not.toBe(revision);
    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(asksBeforeUnload()).toBe(false);
  });

  it('drops it only when the user discards it', async () => {
    const { left, storage, session } = await leaveUnsaved();
    discardUnsaved(left.key);
    await settle();
    expect(getChat()).toMatchObject({ conversationId: 'b', unsaved: [] });
    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(storage.create).toHaveBeenCalledTimes(1);
    expect(asksBeforeUnload()).toBe(false);
  });

  it('brings it back as it was, and an open on its way does not take its place', async () => {
    const { left, storage, session } = await leaveUnsaved();
    const loading = deferred<Conversation>();
    storage.load.mockReturnValueOnce(loading.promise);
    const opening = openConversation('a');
    openUnsaved(left.key);
    loading.resolve(conversation('a'));
    await expect(opening).resolves.toBe(false);
    expect(getChat()).toMatchObject({ session, historyProblem: down, unsaved: [] });
  });

  it('leaves it alone when a late click wants to discard it after it came back', async () => {
    const { left, session } = await leaveUnsaved();
    openUnsaved(left.key);
    discardUnsaved(left.key);
    expect(getChat().session).toBe(session);
    expect(session.dispose).not.toHaveBeenCalled();
  });

  it('keeps it also when the save had failed before', async () => {
    const { storage, show, session } = setup();
    storage.create.mockRejectedValueOnce(down);
    show(question('Why?'));
    await settle();
    startConversation();
    expect(getChat().unsaved).toEqual([expect.objectContaining({ title: 'Why?', problem: down })]);
    expect(session.dispose).not.toHaveBeenCalled();
  });

  it('stops the turn and stores what that completes', async () => {
    const { storage, show, session } = setup();
    show({ phase: 'streaming', ...question('a') });
    await settle();
    const entries = [userEntry('a'), userEntry('b')];
    session.stop.mockImplementation(() => show({ phase: 'idle', entries }));
    startConversation();
    await settle();
    expect(storage.update).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ entries }));
    expect(getChat().unsaved).toEqual([]);
  });

  /** Leaves the record `a` with a new message that could not be stored. */
  async function leaveStored(problem: ErrorBody) {
    const context = setup();
    await openConversation('a');
    const { show, session } = context.opened.at(-1)!;
    const entries = [...session.getSnapshot().entries, userEntry('new')];
    const saving = deferred<Conversation>();
    context.storage.update.mockReturnValueOnce(saving.promise);
    show({ entries });
    startConversation();
    saving.reject(problem);
    await settle();
    return { ...context, session, entries };
  }

  it('opens the kept state from the list, and not the older record', async () => {
    const { storage, session } = await leaveStored(down);
    await expect(openConversation('a')).resolves.toBe(true);
    expect(getChat()).toMatchObject({ session, conversationId: 'a', historyProblem: down, unsaved: [] });
    expect(storage.load).toHaveBeenCalledTimes(1);
  });

  it('deletes the kept state together with the record', async () => {
    const { storage, session } = await leaveStored(down);
    const { session: current } = getChat();
    await deleteConversation({ id: 'a', version: 9 });
    expect(storage.remove).toHaveBeenCalledWith('a', 1);
    expect(getChat()).toMatchObject({ session: current, unsaved: [] });
    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(asksBeforeUnload()).toBe(false);
  });

  it('keeps the own messages after a conflict when the user deletes the record', async () => {
    const { storage } = await leaveStored(conflict);
    await deleteConversation({ id: 'a', version: 9 });
    expect(storage.remove).toHaveBeenCalledWith('a', 9);
    expect(getChat().unsaved).toEqual([expect.objectContaining({ title: 'Title a', problem: conflict })]);
  });

  it('opens the newer record after a conflict, and stores the own messages as another conversation', async () => {
    const { storage, session, entries } = await leaveStored(conflict);
    await openConversation('a');
    expect(storage.load).toHaveBeenCalledTimes(2);
    expect(getChat().session).not.toBe(session);
    const [left] = getChat().unsaved;
    expect(left).toMatchObject({ title: 'Title a', problem: conflict });

    retryUnsaved(left.key);
    await settle();
    expect(storage.create).toHaveBeenCalledWith(expect.objectContaining({ entries }));
    expect(storage.update).toHaveBeenCalledTimes(1);
    expect(getChat()).toMatchObject({ conversationId: 'a', unsaved: [] });
  });
});

it('a real session goes on after the user left it in the middle of an answer and came back', async () => {
  const answers = [
    async function* () {
      yield piece({ content: 'part' });
      await new Promise(() => {});
    },
    async function* () {
      yield piece({ content: 'whole' });
      yield done;
    },
  ];
  const storage = memoryStorage();
  storage.create.mockRejectedValueOnce(down);
  resetChat();
  configureAssistant({
    storage,
    openSession: createOpenSession({
      chat: async function* () {
        yield* answers.shift()!();
      },
      tools: () => [],
      instructions: () => '',
      limits: () => ({ contextTokens: 10_000 }),
    }),
  });
  startConversation();
  const { session } = getChat();
  setDraft({ text: 'first', mentions: [] });
  sendDraft();
  await until(() => session?.getSnapshot().items.some((item) => item.type === 'assistant'));
  startConversation();
  await settle();
  expect(session?.getSnapshot().phase).toBe('idle');

  openUnsaved(getChat().unsaved[0].key);
  expect(getChat().session).toBe(session);
  setDraft({ text: 'second', mentions: [] });
  sendDraft();
  await until(() => session?.getSnapshot().entries.length === 3 && !asksBeforeUnload());
  const saved = (await storage.list())[0];
  expect(saved).toMatchObject({ title: 'first', entries: session?.getSnapshot().entries });
});

it('asks before the tab closes only while messages are not stored', async () => {
  const { show } = setup();
  setDraft({ text: 'draft', mentions: [] });
  expect(asksBeforeUnload()).toBe(false);
  show(question('a'));
  expect(asksBeforeUnload()).toBe(true);
  await settle();
  expect(asksBeforeUnload()).toBe(false);
});

describe('while history is off', () => {
  it('stores and reads nothing, also with a storage that works, and the conversation goes on', async () => {
    const { storage, show, session } = setup({ historyProblem: down });
    show(question('a'));
    await settle();
    await expect(openConversation('a')).resolves.toBe(false);
    await expect(deleteConversation({ id: 'a', version: 1 })).rejects.toMatchObject({ code: 'storage_unavailable' });
    expect(getChat()).toMatchObject({ session, historyProblem: down });
    expect(asksBeforeUnload()).toBe(false);
    startConversation();
    retryUnsaved(getChat().unsaved[0].key);
    await settle();
    expect(getChat().unsaved).toHaveLength(1);
    Object.values(storage).forEach((call) => expect(call).not.toHaveBeenCalled());
  });

  it('stores the whole conversation with the first change after history came back', async () => {
    const { storage, show, reconfigure } = setup({ historyProblem: down });
    show(question('a'));
    reconfigure({ historyProblem: undefined });
    await settle();
    expect(storage.create).not.toHaveBeenCalled();
    expect(getChat().historyProblem).toBeUndefined();
    const entries = [userEntry('a'), userEntry('b')];
    show({ entries });
    await settle();
    expect(storage.create).toHaveBeenCalledTimes(1);
    expect(storage.create).toHaveBeenCalledWith(expect.objectContaining({ title: 'a', entries }));
  });

  it('stores the whole conversation when the user leaves it after history came back', async () => {
    const { storage, show, reconfigure } = setup({ historyProblem: down });
    show(question('a'));
    reconfigure({ historyProblem: undefined });
    startConversation();
    await settle();
    expect(storage.create).toHaveBeenCalledWith(expect.objectContaining({ title: 'a' }));
    expect(getChat().unsaved).toEqual([]);
  });

  it('sends no more when it goes off during a save, and goes on later in the version it got', async () => {
    const { storage, show, reconfigure } = setup();
    const creating = deferred<Conversation>();
    storage.create.mockReturnValueOnce(creating.promise);
    show(question('a'));
    const entries = [userEntry('a'), userEntry('b')];
    show({ entries });
    reconfigure({ historyProblem: down });
    creating.resolve(conversation('b', 5));
    await settle();
    expect(storage.update).not.toHaveBeenCalled();
    expect(asksBeforeUnload()).toBe(false);

    reconfigure({ historyProblem: undefined });
    show({ phase: 'idle' });
    await settle();
    expect(storage.update).toHaveBeenCalledWith('b', expect.objectContaining({ entries, version: 5 }));
  });

  it('opens no record whose answer comes after it went off', async () => {
    const { storage, session, reconfigure } = setup();
    const loading = deferred<Conversation>();
    storage.load.mockReturnValueOnce(loading.promise);
    const opening = openConversation('a');
    reconfigure({ historyProblem: down });
    loading.resolve(conversation('a'));
    await expect(opening).resolves.toBe(false);
    expect(getChat().session).toBe(session);
  });

  it('does not delete when it goes off before the request', async () => {
    const { storage, opened, reconfigure } = setup();
    await openConversation('a');
    const saving = deferred<Conversation>();
    storage.update.mockReturnValueOnce(saving.promise);
    opened.at(-1)!.show({ entries: [userEntry('new')] });
    const deleting = deleteConversation({ id: 'a', version: 1 });
    reconfigure({ historyProblem: down });
    saving.resolve(conversation('a', 2));
    await expect(deleting).rejects.toMatchObject({ code: 'storage_unavailable' });
    expect(storage.remove).not.toHaveBeenCalled();
    expect(getChat().session).toBe(opened.at(-1)!.session);
  });
});

it('saves again under a new configuration after the server did not know the user', async () => {
  const { storage, show, reconfigure } = setup();
  storage.create.mockRejectedValueOnce(unknownUser);
  show(question('a'));
  await settle();
  reconfigure({ historyProblem: unknownUser });
  reconfigure({ historyProblem: undefined });
  const entries = [userEntry('a'), userEntry('b')];
  show({ entries });
  await settle();
  expect(storage.create).toHaveBeenLastCalledWith(expect.objectContaining({ entries }));
  expect(getChat().historyProblem).toBeUndefined();
});

it('still says that a conversation is not saved after the configuration changed', async () => {
  const { storage, show, reconfigure } = setup();
  storage.create.mockRejectedValueOnce(down);
  show(question('a'));
  await settle();
  reconfigure({ commands: [] });
  expect(getChat().historyProblem).toEqual(down);
});

describe('an open that was overtaken', () => {
  /** Starts to open `a` and returns the function that lets its record arrive. */
  function openSlowly() {
    const context = setup();
    const loading = deferred<Conversation>();
    context.storage.load.mockReturnValueOnce(loading.promise);
    return { ...context, loading, opening: openConversation('a') };
  }

  it.each(['before', 'after'])('has no effect when the record arrives %s the end of its deletion', async (order) => {
    const { storage, session, loading, opening } = openSlowly();
    const removing = deferred<void>();
    storage.remove.mockReturnValueOnce(removing.promise);
    const deleting = deleteConversation({ id: 'a', version: 1 });
    const steps = [() => loading.resolve(conversation('a')), () => removing.resolve()];
    for (const step of order === 'before' ? steps : steps.reverse()) {
      step();
      await settle();
    }
    await deleting;
    await expect(opening).resolves.toBe(false);
    expect(getChat().session).toBe(session);
  });

  it('does not start while the record is deleted', async () => {
    const { storage, session } = setup();
    const removing = deferred<void>();
    storage.remove.mockReturnValueOnce(removing.promise);
    const deleting = deleteConversation({ id: 'a', version: 1 });
    void deleteConversation({ id: 'a', version: 1 });
    await expect(openConversation('a')).resolves.toBe(false);
    removing.resolve();
    await deleting;
    expect(storage.load).not.toHaveBeenCalled();
    expect(storage.remove).toHaveBeenCalledTimes(1);
    expect(getChat().session).toBe(session);
  });

  it('has no effect after another open, whatever arrives first', async () => {
    const { loading, opening } = openSlowly();
    await expect(openConversation('b')).resolves.toBe(true);
    loading.resolve(conversation('a'));
    await expect(opening).resolves.toBe(false);
    expect(getChat().conversationId).toBe('b');
  });

  it('reports no failure either', async () => {
    const { loading, opening } = openSlowly();
    await openConversation('b');
    loading.reject(down);
    await expect(opening).resolves.toBe(false);
  });

  it('has no effect after New conversation', async () => {
    const { loading, opening } = openSlowly();
    startConversation();
    const { session } = getChat();
    loading.resolve(conversation('a'));
    await expect(opening).resolves.toBe(false);
    expect(getChat().session).toBe(session);
  });

  it('has no effect after the user chose the conversation on screen', async () => {
    const { storage } = setup();
    await openConversation('b');
    const loading = deferred<Conversation>();
    storage.load.mockReturnValueOnce(loading.promise);
    const opening = openConversation('a');
    await expect(openConversation('b')).resolves.toBe(true);
    loading.resolve(conversation('a'));
    await expect(opening).resolves.toBe(false);
    expect(getChat().conversationId).toBe('b');
  });

  it('goes on when the conversation on screen is deleted', async () => {
    const { storage } = setup();
    await openConversation('b');
    const loading = deferred<Conversation>();
    storage.load.mockReturnValueOnce(loading.promise);
    const opening = openConversation('a');
    await deleteConversation({ id: 'b', version: 1 });
    expect(getChat().conversationId).toBeUndefined();
    loading.resolve(conversation('a'));
    await expect(opening).resolves.toBe(true);
    expect(getChat().conversationId).toBe('a');
  });
});

describe('drafts', () => {
  const latency: Mention = { kind: 'dashboard', id: 'abc', label: 'latency' };
  const empty = { text: '', mentions: [] };

  it('stay with their conversation, mentions included', async () => {
    const { opened } = setup();
    const drafts = {
      new: { text: 'new @latency', mentions: [latency] },
      a: { text: 'for a', mentions: [] },
      b: { text: 'for b @latency', mentions: [latency] },
    };
    setDraft(drafts.new);
    await openConversation('a');
    expect(getChat().draft).toEqual(empty);
    setDraft(drafts.a);
    await openConversation('b');
    expect(getChat().draft).toEqual(empty);
    setDraft(drafts.b);

    await openConversation('a');
    expect(getChat().draft).toEqual(drafts.a);
    startConversation();
    expect(getChat().draft).toEqual(drafts.new);
    await openConversation('b');
    expect(getChat().draft).toEqual(drafts.b);

    // a draft that was sent or deleted does not come back
    sendDraft();
    expect(opened.at(-1)!.session.send).toHaveBeenCalledWith(expect.objectContaining({ text: drafts.b.text }));
    await openConversation('a');
    await openConversation('b');
    expect(getChat().draft).toEqual(empty);
  });

  it('follow a conversation that gets its record after the user left', async () => {
    const { storage, show } = setup();
    const creating = deferred<Conversation>();
    storage.create.mockReturnValueOnce(creating.promise);
    show(question('a'));
    setDraft({ text: 'next', mentions: [] });
    startConversation();
    expect(getChat().draft).toEqual(empty);
    creating.resolve(conversation('b'));
    await settle();
    await openConversation('b');
    expect(getChat().draft.text).toBe('next');
  });

  it('stay when New conversation replaces an empty one', () => {
    const { session } = setup();
    const draft = { text: 'new @latency', mentions: [latency] };
    setDraft(draft);
    startConversation();
    expect(getChat().session).not.toBe(session);
    expect(getChat().draft).toEqual(draft);
  });
});
