import { expect, test, vi } from 'bun:test';
import type { AgentSession } from '../agent/session';
import type { ConversationEntry, ErrorBody } from '../contracts';
import { createRecorder, type ConversationStorage } from './recorder';
import { conversation, memoryStorage, scriptSession, settle, userEntry } from './scriptedSession';

test('saves the first request label with the server record and keeps it on later saves', async () => {
  const { session, show } = scriptSession();
  const usageId = 'abc00000-1234-4321-abcd-000000000099';
  const storage = memoryStorage();
  const recorder = createRecorder({ ...session, usageId }, undefined, () => storage, vi.fn());
  const first = userEntry('one');
  show({ entries: [first] });
  recorder.save();
  await settle();
  const id = recorder.recordId()!;
  expect(id).not.toBe(usageId);
  expect((await storage.load(id)).entries[0].usageId).toBe(usageId);
  show({ entries: [first, userEntry('two')] });
  recorder.save();
  await settle();
  expect((await storage.load(id)).entries[0].usageId).toBe(usageId);
  expect(first.usageId).toBeUndefined();
});

const OTHER_USER: ErrorBody = { code: 'identity_changed', message: 'Sign in again as the user of this page.' };

// after a sign-in as another user in another tab, the backend refuses every save of this page
test('a refusal for another signed-in user stops saving, also the new record after a lost one', async () => {
  let entries: ConversationEntry[] = [userEntry('one')];
  const session = {
    getSnapshot: () => ({ entries, mode: 'chat', items: [{ type: 'user', text: 'one' }] }),
  } as unknown as AgentSession;
  const storage = {
    list: vi.fn(),
    load: vi.fn(),
    remove: vi.fn(),
    update: vi.fn().mockRejectedValue({ code: 'not_found', message: 'Record not found.' }),
    create: vi.fn().mockRejectedValue(OTHER_USER),
  } satisfies ConversationStorage;
  const recorder = createRecorder(
    session,
    conversation('a', 1, entries),
    () => storage,
    () => {}
  );
  entries = [...entries, userEntry('two')];
  recorder.save();
  await settle();
  expect(recorder.problem()?.code).toBe('not_found');
  // the replacement record of the lost one would go to the user signed in now
  recorder.retry();
  await settle();
  expect(recorder.problem()).toEqual(OTHER_USER);
  entries = [...entries, userEntry('three')];
  recorder.save();
  recorder.forgetUnknownUser();
  recorder.save();
  await settle();
  expect(storage.create).toHaveBeenCalledTimes(1);
  expect([recorder.status(), recorder.recordId()]).toEqual(['unsaved', undefined]);
  // signed in again as the user of the page, Try again saves
  storage.create.mockResolvedValue(conversation('b', 1, entries));
  recorder.retry();
  await settle();
  expect([recorder.status(), recorder.recordId(), recorder.problem()]).toEqual(['saved', 'b', undefined]);
});
