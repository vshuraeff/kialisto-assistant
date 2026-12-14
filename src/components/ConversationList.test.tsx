import { afterEach, beforeEach, describe, expect, it, vi, mock } from 'bun:test';
import { installClock, clock, restoreClock } from '../testClock';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { OrgRole } from '@grafana/data';
import { config as grafana } from '@grafana/runtime';

import {
  type AssistantConfig,
  clearDeletionError,
  configureAssistant,
  DELETE_UNDO_MS,
  getChat,
  isOnScreen,
  startConversation,
  undoDeletion,
} from '../chat/assistant';
import { conversation, deferred, memoryStorage, openScripted, settle, userEntry } from '../chat/scriptedSession';
import type { Conversation, ConversationSummary } from '../contracts';
import { ConversationList } from './ConversationList';
import { DeletionNotice } from './DeletionNotice';

mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: async () => ({ items: [], count: 0 }) }),
}));

const older: Conversation = { ...conversation('older'), updatedAt: '2026-01-01T00:00:00Z' };
const newer: Conversation = { ...conversation('newer', 3), updatedAt: '2026-02-01T00:00:00+02:00' };

async function show(config: Partial<AssistantConfig>) {
  const scripted = openScripted({}, config);
  const onOpen = vi.fn();
  render(
    <>
      <DeletionNotice />
      <ConversationList onOpen={onOpen} />
    </>
  );
  await act(settle);
  return { ...scripted, onOpen };
}

const titles = () => screen.queryAllByRole('listitem').map((item) => within(item).getAllByRole('button')[0].title);
const entry = (title: string) => screen.getByRole('button', { name: new RegExp(`^${title}`) });
const dialog = () => within(screen.getByRole('dialog'));

async function openStored(id: 'older' | 'newer') {
  await userEvent.click(entry(`Title ${id}`));
  await waitFor(() => expect(getChat().conversationId).toBe(id));
}

describe('states', () => {
  it('shows the newest first, with its time, and names one without a title', async () => {
    await show({
      storage: memoryStorage(older, newer, { ...older, id: 'blank', title: ' ', updatedAt: '2025-01-01T00:00:00Z' }),
    });
    expect(titles()).toEqual(['Title newer', 'Title older', 'Untitled conversation']);
    expect(entry('Title newer')).toHaveTextContent(/ago|in /);
    expect(document.querySelector('time')).toHaveAttribute('datetime', newer.updatedAt);
  });

  it('says that it loads, and then that there is nothing', async () => {
    const list = deferred<ConversationSummary[]>();
    await show({ storage: { ...memoryStorage(), list: () => list.promise } });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    await act(async () => list.resolve([]));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText(/No stored conversations yet/)).toBeVisible();
  });

  it('says why it could not load, and tries again on request', async () => {
    const storage = memoryStorage(older);
    storage.list.mockRejectedValueOnce({ code: 'storage_unavailable', message: 'The database is down.' });
    await show({ storage });
    expect(await screen.findByRole('alert')).toHaveTextContent('The list could not be loaded: The database is down.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(titles()).toEqual(['Title older']));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says that history is off without a storage or without a user', async () => {
    const storage = memoryStorage(older);
    await show({});
    expect(screen.getByText(/^History is off\. You can keep chatting/)).toBeVisible();

    await act(
      async () => void openScripted({}, { storage, historyProblem: { code: 'identity_missing', message: 'x' } })
    );
    expect(screen.getByText(/could not confirm who you are/)).toBeVisible();
    expect(storage.list).not.toHaveBeenCalled();

    storage.list.mockRejectedValue({ code: 'identity_missing', message: 'x' });
    await act(async () => void openScripted({}, { storage }));
    await act(settle);
    expect(storage.list).toHaveBeenCalled();
    expect(screen.getByText(/could not confirm who you are/)).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('neither asks for the list nor calls it empty or off while the first check runs', async () => {
    const storage = memoryStorage(older);
    await show({ storage, readiness: { canSend: false } });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(screen.queryByText(/History is off|No stored conversations/)).not.toBeInTheDocument();
    expect(storage.list).not.toHaveBeenCalled();
    await act(async () => void openScripted({}, { storage, readiness: { canSend: true } }));
    await act(settle);
    expect(titles()).toEqual(['Title older']);
  });

  it('loads while the model waits for a pick of the user', async () => {
    await show({ storage: memoryStorage(older), readiness: { canSend: false, waitsForPick: true } });
    expect(screen.queryByText('Loading')).not.toBeInTheDocument();
    expect(titles()).toEqual(['Title older']);
  });

  it('says that a conversation cannot be opened before the assistant is ready', async () => {
    await show({ storage: memoryStorage(older) });
    act(() => configureAssistant({ ...getChat().config, openSession: undefined }));
    await userEvent.click(entry('Title older'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '"Title older" was not opened: The assistant is not ready yet.'
    );
  });

  it('shows a new conversation after its first save, and marks it', async () => {
    const { show: update } = await show({ storage: memoryStorage(older) });
    await act(async () => {
      update({ entries: [userEntry('a')] });
      await settle();
    });
    expect(titles()).toHaveLength(2);
    expect(screen.getAllByRole('button', { current: true })).toHaveLength(1);
    expect(screen.getByRole('button', { current: true })).not.toHaveTextContent('Title older');
  });
});

describe('opening', () => {
  it('opens a conversation, marks it, and does not load it twice', async () => {
    const storage = memoryStorage(older, newer);
    const { onOpen, opened } = await show({ storage });
    const sessions = opened.length;
    await openStored('older');
    expect(opened).toHaveLength(sessions + 1);
    expect(getChat()).toMatchObject({ conversationId: 'older', session: opened.at(-1)?.session });
    expect(entry('Title older')).toHaveAttribute('aria-current', 'true');
    expect(entry('Title newer')).not.toHaveAttribute('aria-current');
    await userEvent.click(entry('Title older'));
    expect(storage.load).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(2));
  });

  it('keeps the open conversation when another one cannot be loaded, and says why', async () => {
    const storage = memoryStorage(older);
    const { onOpen } = await show({ storage });
    const { session } = getChat();
    storage.load.mockRejectedValueOnce({ code: 'storage_unavailable', message: 'The database is down.' });
    await userEvent.click(entry('Title older'));
    expect(await screen.findByRole('alert')).toHaveTextContent('"Title older" was not opened: The database is down.');
    expect(getChat().session).toBe(session);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('asks before it stops a running turn', async () => {
    const { show: update } = await show({ storage: memoryStorage(older) });
    const { session } = getChat();
    act(() => update({ phase: 'running-tools' }));
    await userEvent.click(entry('Title older'));
    expect(dialog().getByText(/leaving stops it/)).toBeVisible();
    await userEvent.click(dialog().getByRole('button', { name: 'Stay' }));
    expect(getChat().session).toBe(session);

    await userEvent.click(entry('Title older'));
    await userEvent.click(dialog().getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(getChat().conversationId).toBe('older'));
    expect(session?.dispose).toHaveBeenCalledTimes(1);
  });

  it('leaves a conversation that could not be saved without a question, because it stays on the page', async () => {
    const storage = memoryStorage(older);
    storage.create.mockRejectedValue({ code: 'storage_unavailable', message: 'down' });
    const { show: update } = await show({ storage });
    await act(async () => {
      update({ entries: [userEntry('a')] });
      await settle();
    });
    await openStored('older');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(getChat()).toMatchObject({ conversationId: 'older', unsaved: [{ problem: { message: 'down' } }] });
  });

  it('does not move to the chat when another open or New conversation overtook it', async () => {
    const storage = memoryStorage(older, newer);
    const { onOpen } = await show({ storage });
    const slow = deferred<Conversation>();
    storage.load.mockReturnValueOnce(slow.promise);
    await userEvent.click(entry('Title older'));
    await openStored('newer');
    expect(onOpen).toHaveBeenCalledTimes(1);
    await act(async () => slow.resolve(older));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(getChat().conversationId).toBe('newer');

    const second = deferred<Conversation>();
    storage.load.mockReturnValueOnce(second.promise);
    await userEvent.click(entry('Title older'));
    act(startConversation);
    await act(async () => second.resolve(older));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe('shared chats', () => {
  const shared: Conversation = { ...newer, scope: 'org' };
  const original = grafana.bootData.user;
  const remove = () => screen.getByRole('button', { name: 'Delete permanently "Title newer"' });

  beforeEach(() => {
    grafana.bootData.user = { ...original, isSignedIn: true, id: 7, orgId: 2, login: 'member', orgRole: OrgRole.Admin };
  });

  afterEach(() => {
    grafana.bootData.user = original;
  });

  it('lets a viewer open a shared chat without archive, deletion or bulk selection', async () => {
    grafana.bootData.user.orgRole = OrgRole.Viewer;
    await show({ storage: memoryStorage(shared) });
    expect(screen.queryByRole('button', { name: /Archive|Delete permanently|Select/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await openStored('newer');
  });

  it('only offers personal chats for bulk archive, even for admins', async () => {
    await show({ storage: memoryStorage(older, shared) });
    await userEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(screen.queryByRole('button', { name: 'Archive "Title newer"' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select "Title older"' }));
    expect(screen.getByRole('button', { name: 'Archive 1' })).toBeEnabled();
  });

  it('requires confirmation before an admin permanently deletes an open shared chat', async () => {
    const storage = memoryStorage(shared);
    await show({ storage });
    await openStored('newer');
    await userEvent.click(remove());
    expect(dialog().getByText(/Title newer.*everyone.*cannot be undone/)).toBeVisible();
    await userEvent.click(dialog().getByRole('button', { name: 'Cancel' }));
    expect(storage.remove).not.toHaveBeenCalled();
    await userEvent.click(remove());
    await userEvent.click(dialog().getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(getChat().conversationId).toBeUndefined());
    expect(storage.remove.mock.calls).toEqual([['newer', 3, 'permanent']]);
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    expect(await screen.findByText(/No stored conversations yet/)).toBeVisible();
  });

  it('refreshes a stale version 1 confirmation without deleting the open version 2', async () => {
    const storage = memoryStorage({ ...shared, version: 2, title: 'Revised' });
    storage.list.mockResolvedValueOnce([{ ...shared, version: 1 }]);
    await show({ storage });
    await openStored('newer');
    await userEvent.click(remove());
    await userEvent.click(dialog().getByRole('button', { name: 'Delete permanently' }));
    expect(storage.remove).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent('This chat changed since you opened the dialog');
    expect(await screen.findByRole('button', { name: /^Revised/ })).toHaveAttribute('aria-current', 'true');
    expect(getChat().historyProblem).toBeUndefined();

    await userEvent.click(screen.getByRole('button', { name: 'Delete permanently "Revised"' }));
    await userEvent.click(dialog().getByRole('button', { name: 'Delete permanently' }));
    expect(storage.remove.mock.calls).toEqual([['newer', 2, 'permanent']]);
  });

  it.each([2, 1])('retries with the refreshed version after confirming v%i with an open v1', async (version) => {
    const storage = memoryStorage({ ...shared, version: 2, title: 'Revised' });
    storage.load.mockResolvedValueOnce({ ...shared, version: 1 });
    storage.list.mockResolvedValueOnce([{ ...shared, version }]);
    if (version === 1) {
      storage.remove.mockRejectedValueOnce({ code: 'version_conflict', message: 'Reload this chat.' });
    }
    await show({ storage });
    await openStored('newer');
    expect(isOnScreen('newer')).toBe(true);
    await userEvent.click(remove());
    await userEvent.click(dialog().getByRole('button', { name: 'Delete permanently' }));
    expect(storage.remove.mock.calls).toEqual(version === 1 ? [['newer', 1, 'permanent']] : []);
    await waitFor(() => expect(isOnScreen('newer')).toBe(false));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete permanently "Revised"' }));
    expect(storage.list).toHaveBeenCalledTimes(2);
    await userEvent.click(dialog().getByRole('button', { name: 'Delete permanently' }));
    expect(storage.remove).toHaveBeenLastCalledWith('newer', 2, 'permanent');
    expect(await screen.findByText(/No stored conversations yet/)).toBeVisible();
  });

  it('does not delete for another organization after confirmation opens', async () => {
    const storage = memoryStorage(shared);
    await show({ storage });
    await userEvent.click(remove());
    grafana.bootData.user.orgId = 3;
    await userEvent.click(dialog().getByRole('button', { name: 'Delete permanently' }));
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it('keeps a shared chat on a failed delete and refreshes the list', async () => {
    const storage = memoryStorage(shared);
    storage.remove.mockRejectedValueOnce({ code: 'version_conflict', message: 'Reload this chat.' });
    await show({ storage });
    await userEvent.click(remove());
    await userEvent.click(dialog().getByRole('button', { name: 'Delete permanently' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete "Title newer". Reload this chat.');
    expect(storage.list).toHaveBeenCalledTimes(2);
    expect(titles()).toEqual(['Title newer']);
  });
});

describe('archiving', () => {
  const remove = (title: string) => fireEvent.click(screen.getByRole('button', { name: `Archive "${title}"` }));
  const advance = (ms = DELETE_UNDO_MS) => act(async () => clock.tickAsync(ms));

  afterEach(() => {
    act(() => {
      undoDeletion();
      clearDeletionError();
    });
    restoreClock();
  });

  it('waits for Undo before it archives a chat', async () => {
    const storage = memoryStorage(older, newer);
    await show({ storage });
    installClock();
    const { session } = getChat();
    remove('Title newer');
    expect(screen.getByRole('region', { name: 'Conversations' })).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('organization’s admins');
    await advance(DELETE_UNDO_MS - 1);
    expect(storage.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await advance();
    expect(storage.remove).not.toHaveBeenCalled();
    expect(titles()).toEqual(['Title newer', 'Title older']);

    remove('Title newer');
    await advance();
    expect(storage.remove).toHaveBeenCalledWith('newer', 3);
    expect(titles()).toEqual(['Title older']);
    expect(getChat().session).toBe(session);
  });

  it('starts a new conversation after archiving the open one and waits for its save', async () => {
    const storage = memoryStorage(older);
    const { opened } = await show({ storage });
    await openStored('older');
    installClock();
    const { show: update } = opened.at(-1)!;
    const save = storage.update.getMockImplementation()!;
    const answer = deferred<void>();
    storage.update.mockImplementation(async (...input) => {
      await answer.promise;
      return save(...input);
    });
    act(() => update({ entries: [userEntry('a')] }));
    remove('Title older');
    await advance();
    expect(storage.remove).not.toHaveBeenCalled();
    await act(async () => answer.resolve());
    expect(storage.remove).toHaveBeenCalledWith('older', 2);
    expect(screen.getByText(/No stored conversations yet/)).toBeVisible();
    expect(getChat()).toMatchObject({ conversationId: undefined, session: opened.at(-1)?.session });
    expect(storage.create).not.toHaveBeenCalled();
  });

  it('archives selected chats one at a time after a shared Undo period', async () => {
    const storage = memoryStorage(older, newer);
    const removing = deferred<void>();
    const drop = storage.remove.getMockImplementation()!;
    storage.remove.mockImplementationOnce(async (...args) => {
      await removing.promise;
      await drop(...args);
    });
    await show({ storage });
    installClock();
    fireEvent.click(screen.getByRole('button', { name: 'Select', pressed: false }));
    expect(screen.getByRole('button', { name: 'Archive 0' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select "Title older"' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select "Title newer"' }));
    fireEvent.click(screen.getByRole('button', { name: 'Archive 2' }));
    expect(screen.getByRole('button', { name: 'Select', pressed: false })).toBeVisible();
    await advance(DELETE_UNDO_MS - 1);
    expect(storage.remove).not.toHaveBeenCalled();
    await advance(1);
    expect(storage.remove.mock.calls).toEqual([['newer', 3]]);
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    await act(async () => removing.resolve());
    expect(storage.remove.mock.calls).toEqual([
      ['newer', 3],
      ['older', 1],
    ]);
    expect(screen.getByText(/No stored conversations yet/)).toBeVisible();
  });

  it('does not take the focus from the rest of the page when archiving ends', async () => {
    const storage = memoryStorage(older, newer);
    const removing = deferred<void>();
    storage.remove.mockReturnValueOnce(removing.promise);
    await show({ storage });
    installClock();
    render(<input aria-label="Elsewhere" />);
    remove('Title older');
    await advance();
    screen.getByRole('textbox', { name: 'Elsewhere' }).focus();
    await act(async () => removing.resolve());
    expect(storage.list).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('textbox', { name: 'Elsewhere' })).toHaveFocus();
  });

  it('says why it could not archive, and loads the list again', async () => {
    const storage = memoryStorage(older);
    storage.remove.mockRejectedValueOnce({ code: 'version_conflict', message: 'x' });
    await show({ storage });
    installClock();
    remove('Title older');
    await advance();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not archive a chat. A chat was changed in another window.'
    );
    expect(storage.list).toHaveBeenCalledTimes(2);
    expect(titles()).toEqual(['Title older']);
  });

  it('checks the original identity at timeout without archiving for a new organization', async () => {
    const storage = memoryStorage(older);
    const page = { ...grafana.bootData.user };
    Object.assign(grafana.bootData.user, { isSignedIn: true, id: 7, orgId: 2, login: 'initial-user' });
    try {
      await show({ storage });
      installClock();
      remove('Title older');
      grafana.bootData.user.orgId = 3;
      await advance();
      expect(storage.remove).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    } finally {
      Object.assign(grafana.bootData.user, page);
    }
  });

  it('does not archive an open chat when the login changes while waiting for its save', async () => {
    const storage = memoryStorage(older);
    const page = { ...grafana.bootData.user };
    Object.assign(grafana.bootData.user, { isSignedIn: true, id: 7, orgId: 2, login: 'original' });
    try {
      const { opened } = await show({ storage });
      await openStored('older');
      const save = storage.update.getMockImplementation()!;
      const answer = deferred<void>();
      storage.update.mockImplementation(async (...input) => {
        await answer.promise;
        return save(...input);
      });
      installClock();
      act(() => opened.at(-1)?.show({ entries: [userEntry('a')] }));
      remove('Title older');
      await advance();
      expect(storage.remove).not.toHaveBeenCalled();
      grafana.bootData.user.login = 'changed';
      await act(async () => answer.resolve());
      expect(storage.remove).not.toHaveBeenCalled();
      expect(getChat().deletion).toBeUndefined();
      expect(getChat().conversationId).toBe('older');
    } finally {
      Object.assign(grafana.bootData.user, page);
    }
  });

  it('cancels the timer when the configured record store changes', async () => {
    const storage = memoryStorage(older);
    const other = memoryStorage(older);
    await show({ storage });
    installClock();
    remove('Title older');
    act(() => configureAssistant({ ...getChat().config, storage: other }));
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    await advance();
    expect(storage.remove).not.toHaveBeenCalled();
    expect(other.remove).not.toHaveBeenCalled();
  });
});
