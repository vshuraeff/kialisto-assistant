import { vi } from 'bun:test';
import type { AgentSession, SessionSnapshot } from '../agent/session';
import type { Conversation, ConversationEntry } from '../contracts';
import {
  type AssistantConfig,
  configureAssistant,
  discardUnsaved,
  getChat,
  setDraft,
  startConversation,
} from './assistant';
import type { ConversationStorage } from './recorder';

/** For tests: a session that does nothing by itself and shows the snapshots that the test sets. */
export function scriptSession(initial: Partial<SessionSnapshot> = {}) {
  let snapshot: SessionSnapshot = {
    phase: 'idle',
    mode: 'chat',
    items: [],
    canRetry: false,
    context: { usedTokens: 0, limitTokens: 1000, estimated: false },
    entries: [],
    ...initial,
  };
  const listeners = new Set<() => void>();
  const session = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send: vi.fn(async () => {}),
    decide: vi.fn(),
    answerQuestion: vi.fn(() => false),
    stop: vi.fn(),
    retry: vi.fn(async () => {}),
    setMode: vi.fn(),
    dispose: vi.fn(),
  } satisfies AgentSession;
  return {
    session,
    show(change: Partial<SessionSnapshot>) {
      snapshot = { ...snapshot, ...change };
      listeners.forEach((listener) => listener());
    },
  };
}

/** Drops what an earlier test left behind, before a new configuration can store it. */
export function resetChat() {
  configureAssistant({ openSession: () => scriptSession().session });
  startConversation();
  getChat().unsaved.forEach(({ key }) => discardUnsaved(key));
  setDraft({ text: '', mentions: [] });
}

/** Starts a new conversation on a scripted session, with an empty draft. Those after it get sessions of their own. */
export function openScripted(
  initial: Partial<SessionSnapshot> = {},
  config: Omit<AssistantConfig, 'openSession'> = {}
) {
  const opened: Array<ReturnType<typeof scriptSession>> = [];
  let snapshot = initial;
  resetChat();
  configureAssistant({
    ...config,
    openSession: (stored) => {
      const scripted = scriptSession({ ...stored, ...snapshot });
      opened.push(scripted);
      return scripted.session;
    },
  });
  startConversation();
  snapshot = {};
  return { ...opened.at(-1)!, opened };
}

/** Keeps the given records, and those that are created. */
export function memoryStorage(...stored: Conversation[]) {
  const records = new Map(stored.map((record) => [record.id, record]));
  const save = (record: Conversation) => {
    records.set(record.id, record);
    return record;
  };
  const read = (id: string) => records.get(id) ?? Promise.reject({ code: 'not_found', message: 'gone' });
  return {
    list: vi.fn(async () => [...records.values()]),
    load: vi.fn(async (id: string) => read(id)),
    create: vi.fn(async (input) => save({ ...conversation(`created-${records.size}`), ...input })),
    update: vi.fn(async (id: string, input) => {
      const record = await read(id);
      return save({ ...record, ...input, version: record.version + 1 });
    }),
    remove: vi.fn<ConversationStorage['remove']>(async (id: string) => {
      records.delete(id);
    }),
  } satisfies ConversationStorage;
}

export function conversation(id: string, version = 1, entries: ConversationEntry[] = []): Conversation {
  const date = '2026-01-01T00:00:00Z';
  return { id, version, entries, title: `Title ${id}`, mode: 'learn', scope: 'user', createdAt: date, updatedAt: date };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** Lets every request that already has its answer finish. */
export const settle = () => new Promise((resolve) => setTimeout(resolve));

export function toolEntry(id: string, content: string): ConversationEntry {
  return { id, createdAt: '2026-01-01T00:00:00Z', message: { role: 'tool', tool_call_id: id, content } };
}

export function userEntry(id: string): ConversationEntry {
  return { id, createdAt: '2026-01-01T00:00:00Z', message: { role: 'user', content: id } };
}
