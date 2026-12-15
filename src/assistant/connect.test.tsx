import { afterEach, beforeEach, describe, expect, it, vi, mock } from 'bun:test';
import { installClock, clock, restoreClock } from '../testClock';
import { mocked } from '../testMocks';
import React from 'react';
import { config } from '@grafana/runtime';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { estimateTokens } from '../agent/contextWindow';
import { postChat } from '../agent/chatTransport';
import type { ChatTransport } from '../agent/modelRequest';
import type { AgentSession } from '../agent/session';
import { calls, done, findTool, ok, piece, renameTool, says, until } from '../agent/testSession';
import { canSend, getChat, isChecking, openUnsaved, sendDraft, setDraft, startConversation } from '../chat/assistant';
import {
  asksForModel,
  choose,
  currentChoice,
  getModelChoice,
  learnContextLimit,
  readProviders,
} from '../chat/modelChoice';
import { deferred, settle } from '../chat/scriptedSession';
import type {
  AssistantTool,
  ChatRequest,
  ErrorBody,
  ProviderList,
  Quickstart,
  Status,
  StreamEvent,
} from '../contracts';
import ChatView from '../components/ChatView';
import { ConversationList } from '../components/ConversationList';
import { mockSize } from '../components/mockSize';
import { ModelPicker } from '../components/ModelPicker';
import { withoutAlerting } from '../tools/alerting/testAlerting';
import type { GrafanaClient } from '../tools/query';
import { tableAnswer } from '../tools/query/testGrafana';
import { connectAssistant, startAssistant } from './connect';
import { createQuerySource } from './querySource';
import type { RegisteredSource } from './registry';
import type { AssistantSource } from './source';

// everything here is real but the two ends: the answers of the backend and those of the model

const mockGet = vi.fn();
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({
    get: (path: string, ...args: unknown[]) =>
      path.endsWith('/deleted-chats') ? Promise.resolve({ items: [], count: 0 }) : mockGet(path, ...args),
    post: () => Promise.reject({ status: 503, data: {} }),
  }),
}));
mock.module('../agent/chatTransport', () => ({ postChat: vi.fn() }));

const ready: Status = {
  pluginVersion: '0.1.0',
  model: { ready: true, keySet: false, contextTokens: 50_000 },
  storage: { ready: true },
};
const withModel = (change: Partial<Status['model']>): Status => ({ ...ready, model: { ...ready.model, ...change } });
const unreachable: ErrorBody = { code: 'upstream_unreachable', message: 'The model endpoint could not be reached.' };

let requests: ChatRequest[] = [];
let script: StreamEvent[][] = [];

beforeEach(() => {
  Object.assign(config.bootData.user, { isSignedIn: true, id: 3, orgId: 1, login: 'alice', orgRole: 'Editor' });
  requests = [];
  script = [];
  mockGet.mockReset().mockImplementation(async () => ready);
  mocked(postChat).mockImplementation(async function* (request) {
    requests.push(JSON.parse(JSON.stringify(request)));
    yield* script.shift() ?? says('ok');
  } satisfies ChatTransport);
});

afterEach(() => {
  getChat().session?.stop();
  restoreClock();
});

function entry(name: string, source: Partial<AssistantSource>): RegisteredSource {
  return { name, source: { refresh: async () => {}, ...source } };
}

async function connect(...sources: RegisteredSource[]) {
  connectAssistant(sources);
  await settle();
  startConversation();
}

const session = () => getChat().session!;
const snapshot = () => session().getSnapshot();
const tools = () => snapshot().items.flatMap((item) => (item.type === 'tool' ? [item] : []));
const offered = (request: ChatRequest) => (request.tools ?? []).map((tool) => tool.function.name);

function send(text: string) {
  setDraft({ text, mentions: [] });
  sendDraft();
}

async function ask(text: string) {
  send(text);
  await until(() => snapshot().phase === 'idle');
}

describe('start', () => {
  // first in the file, because the assistant starts once for each page
  it('requests nothing before the chat appears, then reads the status once and claims nothing before the answer', async () => {
    const status = '/api/plugins/vshuraeff-kialisto-app/resources/v1/status';
    const statusReads = () => mockGet.mock.calls.filter(([path]) => path === status);
    const { promise, resolve: answer } = deferred<Status>();
    mockGet.mockImplementation((path) => (path === status ? promise : Promise.reject(new TypeError('network'))));
    expect(mockGet).not.toHaveBeenCalled();
    startAssistant();
    startAssistant();
    expect(statusReads()).toHaveLength(1);
    // the backend reports the history as off when the user signed in now is not the one of the page
    expect(statusReads()[0][3].headers).toEqual({ 'X-Assistant-Page-Org': '1', 'X-Assistant-Page-Login': 'alice' });
    expect(getChat()).toMatchObject({ session: undefined, historyProblem: undefined });
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: undefined });
    answer(ready);
    await settle();
    expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
    expect(snapshot().context.limitTokens).toBe(50_000);
    startAssistant();
    expect(statusReads()).toHaveLength(1);
    expect(getChat().config.searchMentions).toBeDefined();
    await ask('What is there?');
    expect(offered(requests[0])).toEqual(
      expect.arrayContaining(['ask_user', 'query_prometheus', 'read_sql_table', 'run_sql'])
    );
  });

  it('refreshes the sources and gives their commands, quickstarts and problems to the chat', async () => {
    const command = { name: 'slow', description: 'd', prompt: 'p' };
    const quickstart = { id: 'q', title: 'Review alerts' } as Quickstart;
    let quickstarts = [quickstart];
    let problem: string | undefined = 'The rules could not be loaded.';
    let changed = () => {};
    const refresh = vi.fn(async () => {});
    await connect(
      entry('Rules', {
        refresh,
        commands: () => [command],
        quickstarts: () => quickstarts,
        problem: () => problem,
        subscribe: (listener) => {
          changed = listener;
          return () => {};
        },
      })
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(getChat().config).toMatchObject({
      commands: [command],
      quickstarts: [quickstart],
      problems: ['The rules could not be loaded.'],
    });
    problem = undefined;
    changed();
    expect(getChat().config.problems).toEqual([]);
    quickstarts = [{ ...quickstart, title: 'Review all alerts' }];
    changed();
    expect(getChat().config.quickstarts).toEqual(quickstarts);
  });
});

describe('a source that', () => {
  it('tells about a change while it is subscribed, or cannot be subscribed, stops neither the chat nor the others', async () => {
    const listeners: Array<() => void> = [];
    let problem: string | undefined;
    await connect(
      entry('Eager', {
        subscribe: (listener) => {
          listener();
          return () => {};
        },
      }),
      entry('Broken', {
        subscribe: () => {
          throw new Error('broken');
        },
      }),
      entry('Good', {
        tools: () => [findTool()],
        problem: () => problem,
        subscribe: (listener) => {
          listeners.push(listener);
          return () => {};
        },
      })
    );
    problem = 'The rules are old.';
    listeners.forEach((listener) => listener());
    expect(getChat().config.problems).toEqual(['The rules are old.']);
    await ask('one');
    expect(snapshot().error).toBeUndefined();
    expect(offered(requests[0])).toEqual(['ask_user', 'find']);
  });
});

describe('model and storage', () => {
  it('a model that is not ready holds the text back until a new check, and a conversation stays open', async () => {
    await connect();
    await ask('one');
    const open = session();
    mockGet.mockResolvedValue(withModel({ ready: false, problem: unreachable }));
    await getChat().config.checkAgain?.();
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: { of: 'model', error: unreachable } });
    send('two');
    expect(snapshot().phase).toBe('idle');
    expect(getChat()).toMatchObject({ session: open, draft: { text: 'two' } });
    expect(snapshot().items).toHaveLength(2);

    mockGet.mockResolvedValue(ready);
    await getChat().config.checkAgain?.();
    await ask('two');
    expect(session()).toBe(open);
    expect(snapshot().items).toHaveLength(4);
  });

  it('deleted settings end neither the open conversation nor the way to another one', async () => {
    await connect();
    await ask('one');
    const open = session();
    const problem: ErrorBody = { code: 'not_configured', message: 'Configure the model endpoint.' };
    mockGet.mockResolvedValue(withModel({ ready: false, problem }));
    await getChat().config.checkAgain?.();
    expect(session()).toBe(open);
    expect(snapshot().items).toHaveLength(2);
    startConversation();
    expect(session()).not.toBe(open);
  });

  it('a status that cannot be read is not a missing model', async () => {
    mockGet.mockRejectedValue({ status: 502, data: 'Bad gateway' });
    connectAssistant([]);
    await settle();
    expect(getChat().config).toMatchObject({
      openSession: undefined,
      readiness: { canSend: false, problem: { of: 'status', error: { message: 'Request failed with status 502' } } },
    });
    mockGet.mockResolvedValue(ready);
    await getChat().config.checkAgain?.();
    expect(canSend(getChat().config)).toBe(true);

    // what was known stays in use
    mockGet.mockRejectedValue(new TypeError('network'));
    await getChat().config.checkAgain?.();
    expect(getChat().config.readiness).toEqual({
      canSend: true,
      problem: { of: 'status', error: { code: 'internal', message: 'Grafana could not be reached.' } },
    });
    startConversation();
    await ask('still there?');
    expect(snapshot().error).toBeUndefined();
  });

  it.each([
    [401, 'identity_missing'],
    [403, 'forbidden'],
  ])('a status refused with %d turns sending and the history off until it is allowed again', async (status, code) => {
    await connect();
    await ask('one');
    const open = session();
    mockGet.mockRejectedValue({ status, data: { message: 'Denied' } });
    await getChat().config.checkAgain?.();
    const error = { code, message: 'Denied' };
    expect(getChat()).toMatchObject({
      session: open,
      historyProblem: error,
      config: { readiness: { canSend: false, problem: { of: 'status', error } } },
    });
    send('two');
    expect(getChat().draft.text).toBe('two');
    expect(requests).toHaveLength(1);

    mockGet.mockResolvedValue(ready);
    await getChat().config.checkAgain?.();
    expect(getChat().config).toMatchObject({ historyProblem: undefined, readiness: { canSend: true } });
    await ask('two');
    expect(requests).toHaveLength(2);
  });

  it.each([401, 403])('after a refusal with %d only a status that is read gives the access back', async (status) => {
    await connect();
    mockGet.mockRejectedValue({ status, data: { message: 'Denied' } });
    await getChat().config.checkAgain?.();
    const { historyProblem } = getChat();
    expect(historyProblem).toMatchObject({ message: 'Denied' });

    for (const failure of [{ status: 502, data: 'Bad gateway' }, new TypeError('network')]) {
      mockGet.mockRejectedValue(failure);
      await getChat().config.checkAgain?.();
      expect(getChat().historyProblem).toBe(historyProblem);
      // still what the user can do something about
      expect(getChat().config.readiness).toEqual<unknown>({
        canSend: false,
        problem: { of: 'status', error: historyProblem },
      });
      send('two');
      expect(requests).toHaveLength(0);
    }

    mockGet.mockResolvedValue(ready);
    await getChat().config.checkAgain?.();
    expect(getChat().config).toMatchObject({ historyProblem: undefined, readiness: { canSend: true } });
  });

  const denied = { status: 403, data: { message: 'Denied' } };
  const refused = { readiness: { canSend: false, problem: { of: 'status', error: { code: 'forbidden' } } } };

  /** Starts two checks and ends them in the given order. The first one is the older one. */
  async function overlap(ends: [() => unknown, () => unknown], order: number[]) {
    const checks = ends.map(() => deferred<() => unknown>());
    const started = checks.values();
    mockGet.mockImplementation(async (path: string) =>
      path.endsWith('/status') ? (await started.next().value!.promise)() : ready
    );
    const reads = [getChat().config.checkAgain?.(), getChat().config.checkAgain?.()];
    for (const index of order) {
      checks[index].resolve(ends[index]);
      await reads[index];
    }
  }

  const refuses = () => Promise.reject(denied);
  const fails = () => Promise.reject(new TypeError('network'));

  it.each([
    ['first', [0, 1]],
    ['last', [1, 0]],
  ])('an older answer does not replace a newer one when it ends %s', async (_, order) => {
    await connect();
    await overlap([() => withModel({ ready: false, problem: unreachable }), () => ready], order);
    expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
    await overlap([refuses, () => ready], order);
    expect(getChat().config).toMatchObject({ historyProblem: undefined, readiness: { canSend: true } });
    await overlap([() => ready, refuses], order);
    expect(getChat().config).toMatchObject(refused);
  });

  it.each([
    ['before', [0, 1]],
    ['after', [1, 0]],
  ])('a refusal that ends %s a newer read without an answer counts, until a status is read', async (_, order) => {
    await connect();
    await ask('one');
    await overlap([refuses, fails], order);
    expect(getChat().config).toMatchObject({ ...refused, historyProblem: { code: 'forbidden', message: 'Denied' } });
    await session().send({ text: 'two', mentions: [], view: { page: {}, timeRange: { from: 'now-1h', to: 'now' } } });
    expect(snapshot().error).toEqual({ code: 'forbidden', message: 'Denied' });
    expect(requests).toHaveLength(1);

    await overlap([() => ready, fails], order);
    expect(getChat().config).toMatchObject({ historyProblem: undefined, readiness: { canSend: true } });
    await session().retry();
    expect(snapshot().error).toBeUndefined();
    expect(requests).toHaveLength(2);
  });

  it('a storage that is not ready turns the history off, and the chat works', async () => {
    const problem: ErrorBody = { code: 'storage_unavailable', message: 'Conversation storage is unavailable.' };
    mockGet.mockResolvedValue({ ...ready, storage: { ready: false, problem } });
    await connect();
    expect(getChat().historyProblem).toEqual(problem);
    await ask('one');
    expect(snapshot().error).toBeUndefined();
    expect(snapshot().items).toHaveLength(2);
  });
});

describe('a turn', () => {
  it('reads the status, and a new context size holds from the next turn', async () => {
    let grow = async () => {};
    await connect(entry('Own', { tools: () => [findTool(async () => grow().then(() => ok('x')))] }));
    const limits: number[] = [];
    session().subscribe(() => limits.push(snapshot().context.limitTokens));
    grow = async () => {
      mockGet.mockResolvedValue(withModel({ contextTokens: 9000 }));
      await getChat().config.checkAgain?.();
    };
    script = [calls(['find', { text: 'a' }]), says('one'), says('two')];
    mockGet.mockClear();
    await ask('one');
    // the turn and the check in the middle of it
    expect(mockGet.mock.calls.filter(([path]) => String(path).endsWith('/status'))).toHaveLength(2);
    expect(new Set(limits)).toEqual(new Set([50_000]));
    await ask('two');
    expect(snapshot().context.limitTokens).toBe(9000);
  });

  it('a model that became unready gives the error of the turn, which can be retried after a check', async () => {
    await connect();
    mockGet.mockResolvedValue(withModel({ ready: false, problem: unreachable }));
    script = [[{ type: 'error', error: unreachable }]];
    await ask('one');
    expect(snapshot()).toMatchObject({ canRetry: true, error: unreachable });
    expect(canSend(getChat().config)).toBe(false);
    mockGet.mockResolvedValue(ready);
    await getChat().config.checkAgain?.();
    await session().retry();
    expect(snapshot()).toMatchObject({ canRetry: false, error: undefined });
  });

  it.each([
    [401, 'identity_missing'],
    [403, 'forbidden'],
  ])('asks the model nothing when its own check is refused with %d, until a status is read', async (status, code) => {
    await connect();
    mockGet.mockRejectedValue({ status, data: { message: 'Denied' } });
    await ask('one');
    expect(snapshot()).toMatchObject({ error: { code, message: 'Denied' }, canRetry: true });
    expect(getChat().config.readiness).toMatchObject({ canSend: false, problem: { of: 'status', error: { code } } });
    mockGet.mockRejectedValue(new TypeError('network'));
    await session().retry();
    expect(snapshot().error).toMatchObject({ code });
    expect(requests).toHaveLength(0);

    mockGet.mockResolvedValue(ready);
    await session().retry();
    expect(snapshot()).toMatchObject({ error: undefined, canRetry: false });
    expect(requests).toHaveLength(1);
  });

  it('goes on when its own check fails without a refusal', async () => {
    await connect();
    mockGet.mockRejectedValue({ status: 502, data: 'Bad gateway' });
    await ask('one');
    expect(snapshot().error).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it('goes on after three seconds without a source that hangs, one that throws, and the status', async () => {
    const refreshes = { good: vi.fn(async () => {}) };
    await connect(
      entry('Hanging', { refresh: () => new Promise(() => {}), instructions: () => 'Last known rules.' }),
      entry('Broken', {
        refresh: () => {
          throw new Error('broken');
        },
        tools: () => {
          throw new Error('broken');
        },
      }),
      entry('Good', { refresh: refreshes.good, tools: () => [findTool()] })
    );
    installClock();
    mockGet.mockReturnValue(new Promise(() => {}));
    refreshes.good.mockClear();
    send('one');
    expect(snapshot().items).toMatchObject([{ type: 'user', text: 'one' }]);
    await clock.tickAsync(2900);
    expect(requests).toHaveLength(0);
    expect(refreshes.good).toHaveBeenCalledTimes(1);
    await clock.tickAsync(200);
    expect(snapshot()).toMatchObject({ phase: 'idle', error: undefined });
    expect(offered(requests[0])).toEqual(['ask_user', 'find']);
    expect(requests[0].messages[0].content).toContain('Last known rules.');
    expect(getChat().config.problems).toEqual([
      'Hanging could not be refreshed: there was no answer in time.',
      'Broken could not be refreshed: broken.',
      'Broken cannot be used now: broken.',
    ]);
  });

  it('a stop while it waits ends it at once, and a retry asks the sources again', async () => {
    const refresh = vi.fn((_: AbortSignal) => Promise.resolve());
    await connect(entry('Slow', { refresh }));
    refresh.mockClear().mockReturnValueOnce(new Promise(() => {}));
    send('one');
    await until(() => refresh.mock.calls.length === 1);
    session().stop();
    expect(snapshot()).toMatchObject({ phase: 'idle', canRetry: true, error: undefined });
    expect(refresh.mock.calls[0][0].aborted).toBe(true);
    await settle();
    expect(requests).toHaveLength(0);
    await session().retry();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(1);
  });

  it('a source decides only about its own tools of this turn', async () => {
    const free = { ...renameTool(), name: 'free' };
    const strict = { ...renameTool(), name: 'strict' };
    let first: AssistantTool[] = [free];
    const runsWithoutApproval = vi.fn(() => true);
    await connect(
      entry('Permissive', { tools: () => first, runsWithoutApproval }),
      entry('Other', { tools: () => [strict] })
    );
    const args = { uid: 'u', title: 't' };
    script = [calls(['free', args], ['strict', args]), says('end')];
    send('go');
    await until(() => tools().some(({ state }) => state === 'awaiting-approval'));
    // another list of the source does not reach a turn that already runs
    first = [strict];
    expect(tools().map(({ name, state }) => [name, state])).toEqual([
      ['free', 'done'],
      ['strict', 'awaiting-approval'],
    ]);
    expect(free.execute).toHaveBeenCalledTimes(1);
    expect(strict.execute).not.toHaveBeenCalled();
    expect(runsWithoutApproval).toHaveBeenCalledTimes(1);
    expect(runsWithoutApproval).toHaveBeenCalledWith(free, args);
    session().decide(tools()[1].id, 'reject');
    await until(() => snapshot().phase === 'idle');
    expect(strict.execute).not.toHaveBeenCalled();
  });

  it('a source that fails to decide means a question', async () => {
    const tool = renameTool();
    await connect(
      entry('Own', {
        tools: () => [tool],
        runsWithoutApproval: () => {
          throw new Error('broken');
        },
      })
    );
    script = [calls(['rename', { uid: 'u', title: 't' }]), says('end')];
    send('go');
    await until(() => tools()[0]?.state === 'awaiting-approval');
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it('tools that a source returns later wait for the next turn', async () => {
    let list: AssistantTool[] = [];
    await connect(entry('Own', { tools: () => list }));
    mocked(postChat).mockImplementationOnce(async function* (request) {
      requests.push(request);
      list = [findTool()];
      yield* [piece({ content: 'one' }), done];
    });
    await ask('one');
    await ask('two');
    expect(requests.map(offered)).toEqual([['ask_user'], ['ask_user', 'find']]);
  });
});

describe('SQL that the model wrote', () => {
  const READER = { uid: 'pg', name: 'Orders', type: 'grafana-postgresql-datasource' };
  const query = { datasource: 'pg', sql: 'SELECT count(*) FROM a JOIN b USING (id) LIMIT 1' };
  const ASKS_ALWAYS = expect.stringContaining('asks before every SQL query');

  /** Everything is real from the click on Send to the request that Grafana gets. */
  async function connectQueries() {
    const readMarks = vi.fn<() => Promise<unknown>>();
    const readUser = vi.fn<() => Promise<unknown>>().mockResolvedValue({ id: 3, orgId: 1 });
    const sent: unknown[] = [];
    const grafana: GrafanaClient = {
      listDataSources: () => [READER, { ...READER, uid: 'other' }],
      get: (path) => (path === '/api/user' ? readUser() : readMarks()),
      post: async (_, body) => {
        sent.push(body);
        return tableAnswer({ count: { type: 'number', values: [42] } });
      },
    };
    const mark = (...uids: string[]) => readMarks.mockResolvedValue({ jsonData: { readOnlySqlSources: uids } });
    mark();
    await connect({ name: 'Query tools', source: () => createQuerySource(withoutAlerting(grafana)) });
    return { mark, readMarks, readUser, sent };
  }

  const latest = () => tools().at(-1);
  const answersOf = ({ messages }: ChatRequest) =>
    messages.flatMap((message) => (message.role === 'tool' ? [message.content] : []));

  /** Sends a question to which the model answers with the query, and waits for a card or for the end. */
  async function askForQuery() {
    script = [calls(['run_sql', query]), says('end')];
    send('How many?');
    await until(() => snapshot().phase === 'awaiting-approval' || snapshot().phase === 'idle');
  }

  async function decide(decision: 'approve' | 'reject') {
    session().decide(latest()!.id, decision);
    await until(() => snapshot().phase === 'idle');
  }

  it('asks on a source without a mark: a reject sends nothing, and an approval sends what the card showed', async () => {
    const { mark, sent } = await connectQueries();
    mark('other');
    await askForQuery();
    expect(latest()).toMatchObject({ state: 'awaiting-approval', preview: { title: 'Run an SQL query' } });
    expect(sent).toHaveLength(0);
    await decide('reject');
    expect(latest()?.state).toBe('rejected');
    expect(sent).toHaveLength(0);

    await askForQuery();
    await decide('approve');
    expect(latest()?.state).toBe('done');
    expect(sent).toEqual([expect.objectContaining({ queries: [expect.objectContaining({ rawSql: query.sql })] })]);
    expect(answersOf(requests.at(-1)!).at(-1)).toContain('42');
  });

  it('runs on a marked source, and asks again in the turn after the mark was taken away', async () => {
    const { mark, readMarks, readUser, sent } = await connectQueries();
    mark('pg');
    await askForQuery();
    expect(latest()?.state).toBe('done');
    expect(sent).toHaveLength(1);
    expect(readMarks).toHaveBeenCalledTimes(2);
    expect(readUser).toHaveBeenCalledTimes(1);

    mark();
    await askForQuery();
    expect(latest()?.state).toBe('awaiting-approval');
    await decide('reject');
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['a revoked mark', 'settings', async () => ({ jsonData: { readOnlySqlSources: [] } })],
    ['another user', 'user', async () => ({ id: 4, orgId: 1 })],
    ['another organization', 'user', async () => ({ id: 3, orgId: 2 })],
    ['a missing identity', 'user', async () => ({})],
    [
      'a failed check',
      'user',
      async () => {
        throw new TypeError('network');
      },
    ],
    [
      'an aborted read',
      'user',
      async () => {
        throw new DOMException('Stopped', 'AbortError');
      },
    ],
    ['a late answer', 'user', () => new Promise(() => {})],
  ] as const)(
    'sends no query after %s during the turn, then offers a card that can be declined',
    async (label, endpoint, answer) => {
      const { mark, readMarks, readUser, sent } = await connectQueries();
      mark('pg');
      if (endpoint === 'settings') {
        readMarks.mockResolvedValueOnce({ jsonData: { readOnlySqlSources: ['pg'] } }).mockImplementationOnce(answer);
      } else {
        readUser.mockImplementationOnce(answer);
      }
      installClock();
      script = [calls(['run_sql', query]), calls(['run_sql', query]), says('end')];
      send('How many?');
      await clock.tickAsync(label === 'a late answer' ? 3100 : 0);
      expect(answersOf(requests.at(-1)!)).toContainEqual(expect.stringContaining('Nothing ran'));
      expect(latest()?.state).toBe('awaiting-approval');
      expect(sent).toHaveLength(0);
      restoreClock();
      await decide('reject');
      expect(latest()?.state).toBe('rejected');
      expect(sent).toHaveLength(0);
    }
  );

  it.each([
    ['hangs', () => new Promise(() => {})],
    ['fails', () => Promise.reject(new TypeError('network'))],
  ])('asks when the list of marks %s, also on a source that was marked before', async (_, answer) => {
    const { mark, readMarks, sent } = await connectQueries();
    mark('pg');
    await askForQuery();
    expect(sent).toHaveLength(1);

    installClock();
    readMarks.mockImplementation(answer);
    script = [calls(['run_sql', query]), says('end')];
    send('And now?');
    await clock.tickAsync(3100);
    expect(latest()?.state).toBe('awaiting-approval');
    expect(sent).toHaveLength(1);
    expect(getChat().config.problems).toEqual([ASKS_ALWAYS]);
  });

  it.each([
    ['before', [0, 1]],
    ['after', [1, 0]],
  ])('a session asks when its own read fails %s the read of another one that runs', async (_, order) => {
    const { readMarks, mark, sent } = await connectQueries();
    mark('pg');
    const reads = [deferred<unknown>(), deferred<unknown>()];
    readMarks.mockReturnValueOnce(reads[0].promise).mockReturnValueOnce(reads[1].promise);
    mocked(postChat).mockImplementation(async function* ({ messages }) {
      yield* messages.at(-1)?.role === 'tool' ? says('end') : calls(['run_sql', query]);
    } satisfies ChatTransport);
    const open = () => getChat().config.openSession!({ mode: 'chat', entries: [] });
    const sessions = [open(), open()];
    const view = { page: {}, timeRange: { from: 'now-1h', to: 'now' } };
    const turns = sessions.map((one) => one.send({ text: 'How many?', mentions: [], view }));
    await until(() => readMarks.mock.calls.length === 2);
    for (const index of order) {
      if (index === 0) {
        reads[0].reject(new TypeError('network'));
      } else {
        reads[1].resolve({ jsonData: { readOnlySqlSources: ['pg'] } });
      }
      await settle();
    }

    const toolOf = (one: AgentSession) => one.getSnapshot().items.find((item) => item.type === 'tool');
    await turns[1];
    expect(toolOf(sessions[1])?.state).toBe('done');
    expect(sent).toHaveLength(1);
    await until(() => sessions[0].getSnapshot().phase === 'awaiting-approval');
    sessions[0].decide(toolOf(sessions[0])!.id, 'reject');
    await turns[0];
    expect(toolOf(sessions[0])?.state).toBe('rejected');
    expect(sent).toHaveLength(1);
  });

  it('says that the marks could not be read only in the conversation where that happened', async () => {
    const { readMarks } = await connectQueries();
    readMarks.mockRejectedValue(new TypeError('network'));
    await ask('one');
    expect(getChat().config.problems).toEqual([ASKS_ALWAYS]);
    startConversation();
    expect(getChat().config.problems).toEqual([]);
    openUnsaved(getChat().unsaved.at(-1)!.key);
    expect(getChat().config.problems).toEqual([ASKS_ALWAYS]);
  });
});

describe('the provider and model that the user picked', () => {
  afterEach(() => window.localStorage.clear());

  /** The chat and the list of stored conversations, as the panel shows them. */
  function showChat() {
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    return render(
      <>
        <ChatView />
        <ConversationList onOpen={() => {}} />
      </>
    );
  }

  it('go with the turn, set the context size and decide whether the chat can send', async () => {
    const offer: ProviderList = {
      defaultProvider: 'custom',
      providers: [
        { id: 'custom', label: 'Custom OpenAI-compatible', ready: false, problem: unreachable, keySet: false },
        { id: 'anthropic', label: 'Claude API (Anthropic)', ready: true, keySet: true },
      ],
    };
    mockGet.mockImplementation(async (path: string) => {
      if (path.endsWith('/providers')) {
        return offer;
      }
      if (path.endsWith('/models?provider=anthropic')) {
        return { items: [{ id: 'claude-fixture', contextTokens: 80_000 }] };
      }
      if (path.includes('/models?provider=')) {
        return { items: [] };
      }
      // the status describes the default provider
      return withModel({ ready: false, problem: unreachable });
    });
    await connect();
    await readProviders();
    await settle();
    expect(canSend(getChat().config)).toBe(false);

    choose({ provider: 'anthropic', model: 'claude-fixture' });
    await settle();
    expect(canSend(getChat().config)).toBe(true);
    await ask('hello');
    expect(requests[0]).toMatchObject({ provider: 'anthropic', model: 'claude-fixture' });
    expect(snapshot().context.limitTokens).toBe(80_000);
  });

  /** Another user each time, because the choice and the providers that were read belong to the user of the page. */
  let user = 40;
  function signInAnother() {
    Object.assign(config.bootData.user, { id: ++user });
    return `vshuraeff-kialisto-app:model-choice:${user}:1`;
  }

  const retired: ErrorBody = {
    code: 'model_not_allowed',
    message: 'The model server does not offer the model "retired-model".',
  };

  /** The backend of one provider, Custom, whose default model is gone, with the answer of its model list. */
  function serveRetired(models: object) {
    mockGet.mockImplementation(async (path: string) => {
      if (path.endsWith('/providers')) {
        return {
          defaultProvider: 'custom',
          providers: [
            {
              id: 'custom',
              label: 'Custom OpenAI-compatible',
              ready: false,
              problem: retired,
              keySet: false,
              defaultModel: 'retired-model',
              otherModels: true,
            },
          ],
        };
      }
      if (path.includes('/models?provider=custom')) {
        return models;
      }
      return withModel({ ready: false, problem: retired, defaultModel: 'retired-model', otherModels: true });
    });
  }

  const both: ProviderList = {
    defaultProvider: 'custom',
    providers: [
      {
        id: 'custom',
        label: 'Custom OpenAI-compatible',
        ready: true,
        keySet: false,
        contextTokens: 50_000,
        contextConfigured: true,
      },
      { id: 'anthropic', label: 'Claude API (Anthropic)', ready: true, keySet: true },
    ],
  };

  /** The backend: the status describes the default provider, which has a context of 50 000 tokens. */
  function serve(providers: () => Promise<unknown>) {
    mockGet.mockImplementation(async (path: string) => {
      if (path.endsWith('/providers')) {
        return providers();
      }
      if (path.endsWith('/models?provider=anthropic')) {
        return { items: [{ id: 'claude-fixture', contextTokens: 80_000 }] };
      }
      return path.includes('/models?provider=') ? { items: [] } : ready;
    });
  }

  it('cannot send while the stored pick is read, and a turn that starts then waits for it', async () => {
    window.localStorage.setItem(signInAnother(), JSON.stringify({ provider: 'anthropic', model: 'claude-fixture' }));
    const list = deferred<ProviderList>();
    serve(() => list.promise);
    await connect();
    // the status is ready, but a turn now would go to the default provider
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: undefined });
    const turn = session().send({
      text: 'hello',
      mentions: [],
      view: { page: {}, timeRange: { from: 'now-1h', to: 'now' } },
    });
    await settle();
    expect(requests).toHaveLength(0);

    list.resolve(both);
    await turn;
    expect(requests[0]).toMatchObject({ provider: 'anthropic', model: 'claude-fixture' });
    expect(canSend(getChat().config)).toBe(true);
  });

  const unconfirmed = {
    canSend: false,
    problem: { of: 'choice', error: expect.objectContaining({ code: expect.any(String) }) },
  };

  it('does not take the default of the backend for a stored pick when the providers do not come in time', async () => {
    window.localStorage.setItem(signInAnother(), JSON.stringify({ provider: 'anthropic', model: 'claude-fixture' }));
    serve(() => new Promise(() => {}));
    installClock();
    connectAssistant([]);
    await clock.tickAsync(19_900);
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: undefined });
    await clock.tickAsync(100);
    // a list that did not come is no proof that the pick is gone
    expect(getChat().config.readiness).toEqual<typeof unconfirmed>(unconfirmed);
  });

  it('takes the default of the backend when the providers do not come in time and nothing was picked', async () => {
    signInAnother();
    serve(() => new Promise(() => {}));
    installClock();
    connectAssistant([]);
    await clock.tickAsync(20_000);
    expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
  });

  it('cannot send while the stored pick is read, also after a status that could not be read', async () => {
    window.localStorage.setItem(signInAnother(), JSON.stringify({ provider: 'anthropic', model: 'claude-fixture' }));
    const list = deferred<ProviderList>();
    serve(() => list.promise);
    await connect();
    mockGet.mockImplementation((path: string) =>
      path.endsWith('/providers') ? list.promise : Promise.reject({ status: 502, data: 'Bad gateway' })
    );
    const check = getChat().config.checkAgain?.();
    await settle();
    // the last status was ready, which is the best guess after a failure, but the pick is not known yet
    expect(getChat().config.readiness).toMatchObject({ canSend: false, problem: { of: 'status' } });
    list.resolve(both);
    await check;
    expect(getChat().config.readiness).toMatchObject({ canSend: true, problem: { of: 'status' } });
  });

  it('sends nothing for a stored pick while the providers cannot be read, then sends to the pick', async () => {
    window.localStorage.setItem(signInAnother(), JSON.stringify({ provider: 'anthropic', model: 'claude-fixture' }));
    let up = false;
    serve(async () => (up ? both : Promise.reject({ status: 502, data: 'Bad gateway' })));
    await connect();
    expect(getChat().config.readiness).toEqual<typeof unconfirmed>(unconfirmed);
    // a turn that starts anyway reads the providers again, and ends without a request when they still fail
    await session().send({ text: 'hello', mentions: [], view: { page: {}, timeRange: { from: 'now-1h', to: 'now' } } });
    expect(requests).toHaveLength(0);
    expect(snapshot().error?.message).toBe('The model list could not be loaded. Reload the models or try again later.');

    up = true;
    await getChat().config.checkAgain?.();
    expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
    await ask('hello');
    expect(requests[0]).toMatchObject({ provider: 'anthropic', model: 'claude-fixture' });
  });

  it('can send with the default of the backend when the providers cannot be read and nothing was picked', async () => {
    signInAnother();
    serve(() => Promise.reject({ status: 502, data: 'Bad gateway' }));
    await connect();
    expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
    await ask('hello');
    expect(requests[0]).not.toHaveProperty('provider');
  });

  it('a provider whose default model is gone answers with another model of its list that the user picks', async () => {
    signInAnother();
    serveRetired({ items: [{ id: 'alt-one' }, { id: 'alt-two' }] });
    await connect();
    await readProviders();
    await settle();
    // nothing picked yet, and the default is gone, so the chat asks for a model instead of naming the default
    expect(currentChoice()).toEqual({ provider: 'custom' });
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: { of: 'model', error: retired } });
    for (const model of ['alt-one', 'alt-two']) {
      choose({ provider: 'custom', model });
      await settle();
      expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
      await ask(`hello ${model}`);
      expect(requests.at(-1)).toMatchObject({ provider: 'custom', model });
    }
    // a model that the list does not hold is no way around the default
    choose({ provider: 'custom', model: 'retired-model' });
    await settle();
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: { of: 'model', error: retired } });
  });

  it('a provider whose default model is gone and that offers one model lets the user pick it in the picker', async () => {
    signInAnother();
    serveRetired({ items: [{ id: 'last-model' }] });
    await connect();
    await readProviders();
    render(<ModelPicker disabled={false} />);
    await act(settle);
    // the picker shows no model as picked, because none is: the turn would name the retired default
    const trigger = screen.getByRole('button', { name: /^Model: / });
    expect(trigger).toHaveTextContent('choose a model');
    expect(currentChoice()).toEqual({ provider: 'custom' });
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: { of: 'model', error: retired } });
    mockSize('clientHeight', () => 64);
    fireEvent.click(trigger);
    const list = await screen.findByRole('listbox');
    const item = await within(list).findByRole('option', { name: 'Last model' });
    expect(item.querySelector('[aria-current]')).toBeNull();
    fireEvent.click(item);
    await act(settle);
    expect(currentChoice()).toEqual({ provider: 'custom', model: 'last-model' });
    expect(screen.getByText('Last model')).toBeInTheDocument();
    expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
    await ask('hello');
    expect(requests.at(-1)).toMatchObject({ provider: 'custom', model: 'last-model' });
  });

  it('a provider with several models and no default waits for the pick of the user without a problem', async () => {
    const pickFirst: ErrorBody = {
      code: 'model_not_allowed',
      message: 'Select a model advertised by the configured endpoint.',
      field: 'model',
    };
    const key = signInAnother();
    // a pick of the provider alone, as an earlier version could store it, is no gone default
    window.localStorage.setItem(key, JSON.stringify({ provider: 'custom' }));
    const provider = {
      id: 'custom',
      label: 'Custom OpenAI-compatible',
      ready: false,
      problem: pickFirst,
      keySet: false,
    };
    mockGet.mockImplementation(async (path: string) => {
      if (path.endsWith('/providers')) {
        return { defaultProvider: 'custom', providers: [{ ...provider, otherModels: true }] };
      }
      if (path.includes('/models?provider=custom')) {
        return { items: [{ id: 'one-model' }, { id: 'two-model' }] };
      }
      if (path.endsWith('/conversations')) {
        return { items: [] };
      }
      return withModel({ ready: false, problem: pickFirst, otherModels: true });
    });
    await connect();
    await readProviders();
    render(<ModelPicker disabled={false} />);
    await act(settle);
    expect(currentChoice()).toEqual({ provider: 'custom' });
    expect(getModelChoice().replaced).toBeUndefined();
    expect(asksForModel(getModelChoice())).toBe(true);
    expect(screen.getByRole('button', { name: /^Model: / })).toHaveTextContent('choose a model');
    // the composer asks for the model, and a banner of a broken provider would be wrong
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: undefined, waitsForPick: true });
    expect(isChecking(getChat().config)).toBe(false);
    const chat = showChat();
    await act(settle);
    expect(screen.queryByText('Checking the model')).not.toBeInTheDocument();
    expect(screen.queryByText(/does not offer the chosen model/)).not.toBeInTheDocument();
    expect(screen.getByText('Choose a model to start.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Send' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/No stored conversations yet/)).toBeVisible();
    chat.unmount();
    act(() => choose({ provider: 'custom', model: 'two-model' }));
    await act(settle);
    expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
    await ask('hello');
    expect(requests.at(-1)).toMatchObject({ provider: 'custom', model: 'two-model' });
  });

  it('a default provider that waits for a pick is checked while the providers are read, and asks to reload them when they do not come', async () => {
    signInAnother();
    const problem: ErrorBody = {
      code: 'model_not_allowed',
      message: 'Select a model advertised by the configured endpoint.',
    };
    mockGet.mockImplementation((path: string) =>
      path.endsWith('/providers')
        ? new Promise(() => {})
        : Promise.resolve(
            path.endsWith('/conversations') ? { items: [] } : withModel({ ready: false, problem, otherModels: true })
          )
    );
    installClock();
    connectAssistant([]);
    showChat();
    // a stored pick of the user could still make it ready
    await act(() => clock.tickAsync(19_900));
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: undefined });
    expect(screen.getByText('Checking the model')).toBeVisible();
    expect(screen.getByText('Loading')).toBeVisible();
    // without the list there is no model to pick, so the chat says so and offers a check, and the history loads
    await act(() => clock.tickAsync(100));
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: { of: 'choice', error: expect.anything() } });
    expect(isChecking(getChat().config)).toBe(false);
    expect(screen.queryByText('Checking the model')).not.toBeInTheDocument();
    expect(screen.getByText('The model list could not be loaded')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
    expect(screen.getByText(/No stored conversations yet/)).toBeVisible();
  });

  it('a provider that waits for a pick asks to reload the models when they cannot be read', async () => {
    signInAnother();
    const pickFirst: ErrorBody = {
      code: 'model_not_allowed',
      message: 'Select a model advertised by the configured endpoint.',
    };
    mockGet.mockImplementation(async (path: string) => {
      if (path.endsWith('/providers')) {
        const custom = {
          id: 'custom',
          label: 'Custom OpenAI-compatible',
          ready: false,
          problem: pickFirst,
          keySet: false,
        };
        return { defaultProvider: 'custom', providers: [{ ...custom, otherModels: true }] };
      }
      if (path.includes('/models?provider=custom')) {
        throw { status: 502, data: { code: 'upstream_error', message: 'Bad gateway' } };
      }
      if (path.endsWith('/conversations')) {
        return { items: [] };
      }
      return withModel({ ready: false, problem: pickFirst, otherModels: true });
    });
    await connect();
    await readProviders();
    await settle();
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: { of: 'choice', error: expect.anything() } });
    showChat();
    await act(settle);
    expect(screen.queryByText('Checking the model')).not.toBeInTheDocument();
    expect(screen.getByText('The model list could not be loaded')).toBeVisible();
    expect(screen.getByText(/No stored conversations yet/)).toBeVisible();
  });

  it('keeps a stored pick that a list of only the first models lacks, and sends to it', async () => {
    const key = signInAnother();
    const stored = JSON.stringify({ provider: 'custom', model: 'later-model' });
    window.localStorage.setItem(key, stored);
    // the catalog changed its order, and the pick is now after the models that the list holds
    serveRetired({ items: [{ id: 'first-model' }], truncated: true });
    await connect();
    await readProviders();
    await settle();
    expect(currentChoice()).toEqual({ provider: 'custom', model: 'later-model' });
    expect(getModelChoice().replaced).toBeUndefined();
    expect(window.localStorage.getItem(key)).toBe(stored);
    expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
    await ask('hello');
    expect(requests.at(-1)).toMatchObject({ provider: 'custom', model: 'later-model' });
  });

  it('replaces a stored pick of the gone default even when the list holds only the first models', async () => {
    const key = signInAnother();
    window.localStorage.setItem(key, JSON.stringify({ provider: 'custom', model: 'retired-model' }));
    serveRetired({ items: [{ id: 'first-model' }], truncated: true });
    await connect();
    await readProviders();
    await settle();
    // the providers say from the whole list that the default is gone, so the cut list does not keep it
    expect(currentChoice()).toEqual({ provider: 'custom' });
    expect(getModelChoice().replaced).toEqual({ provider: 'custom', model: 'retired-model' });
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: { of: 'model', error: retired } });
    choose({ provider: 'custom', model: 'retired-model' });
    await settle();
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: { of: 'model', error: retired } });
  });

  it('a check reads the providers again, so that a provider that recovered can send', async () => {
    signInAnother();
    let up = false;
    serve(async () => ({
      ...both,
      providers: [
        {
          id: 'custom',
          label: 'Custom OpenAI-compatible',
          keySet: false,
          ready: up,
          ...(!up && { problem: unreachable }),
        },
      ],
    }));
    await connect();
    expect(getChat().config.readiness).toEqual({ canSend: false, problem: { of: 'model', error: unreachable } });
    up = true;
    await getChat().config.checkAgain?.();
    expect(getChat().config.readiness).toEqual({ canSend: true, problem: undefined });
  });

  it('ignores a reported limit too small for the fixed prompt and tools', async () => {
    signInAnother();
    serve(async () => both);
    const large = { ...findTool(), description: 'd'.repeat(30_000) };
    await connect(entry('Own', { tools: () => [large] }));
    choose({ provider: 'anthropic', model: 'claude-fixture' });
    await settle();
    script = [[{ type: 'error', error: { code: 'upstream_error', message: 'Too long', contextTokens: 8192 } }]];
    await ask('hello');
    expect(mocked(postChat).mock.calls.at(-1)?.[2]).toBeGreaterThan(8192);
    const view = showChat();
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuemax', '80000');
    view.unmount();
  });

  it('learns a 16384 vLLM window on the first rejection of a 19000 token conversation', async () => {
    signInAnother();
    const model = 'local-vllm';
    mockGet.mockImplementation(async (path: string) => {
      if (path.endsWith('/providers')) {
        return {
          defaultProvider: 'custom',
          providers: [
            { id: 'custom', label: 'Custom', ready: true, keySet: false, defaultModel: model, contextTokens: 32768 },
          ],
        };
      }
      if (path.includes('/models?provider=')) {
        return { items: [{ id: model }] };
      }
      return ready;
    });
    await connect(entry('Own', { tools: () => [findTool()] }));
    // Measure the fixture's envelope, then pad a fresh turn at three bytes per token.
    await ask('x');
    const padding = 3 * (19000 - snapshot().context.usedTokens);
    startConversation();
    script = [[{ type: 'error', error: { code: 'upstream_error', message: 'Too long', contextTokens: 16384 } }]];
    await ask('x'.repeat(1 + padding));
    expect(snapshot().context).toMatchObject({ usedTokens: 19000, limitTokens: 32768 });
    const [request, , fixed] = mocked(postChat).mock.calls.at(-1)!;
    expect(request.tools?.length).toBeGreaterThan(0);
    expect(fixed).toBe(estimateTokens([[request.messages[0]], request.tools]));
    expect(fixed).toBeLessThan(16384);
    const view = showChat();
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuemax', '16384');
    view.unmount();
    await ask('Continue');
    expect(snapshot().context.limitTokens).toBe(16384);
    expect(snapshot().context.usedTokens).toBeLessThan(16384);
  });
  it.each([true, false])(
    'applies a reported limit only for the rejected provider and model (listed %s)',
    async (listed) => {
      signInAnother();
      const model = 'gpt-6-luna';
      const providers = ['custom', 'openai'].map((id) => ({
        id,
        label: id,
        keySet: true,
        ready: true,
        defaultModel: model,
        contextTokens: 32768,
      }));
      mockGet.mockImplementation(async (path: string, params?: unknown) => {
        if (path.endsWith('/providers')) {
          return { defaultProvider: 'custom', providers };
        }
        if (path.includes('/models?provider=')) {
          const card =
            path.endsWith(`/models?provider=openai&model=${model}`) && params === undefined
              ? { id: model, contextTokens: 1_050_000, maxInputTokens: 922_000 }
              : undefined;
          return { items: listed ? [{ id: model }, { id: 'other' }] : [{ id: 'other' }], truncated: !listed, card };
        }
        return ready;
      });
      await connect();
      await readProviders();
      choose({ provider: 'openai', model });
      await settle();
      const view = showChat();
      const meter = screen.getByRole('meter');
      expect(meter.getAttribute('aria-description')).toContain('OpenAI model card. Maximum input: 922,000');
      expect(meter).toHaveAttribute('aria-valuemax', '1050000');
      expect(meter.getAttribute('aria-valuetext')).toContain('of 1.1M tokens');
      view.unmount();
      script = [[{ type: 'error', error: { code: 'upstream_error', message: 'Too long', contextTokens: 64000 } }]];
      await ask('first');
      expect(mocked(postChat).mock.calls.at(-1)?.[2]).toBeGreaterThan(0);
      expect(snapshot().context.limitTokens).toBe(1_050_000);
      const retry = showChat();
      expect(screen.getByRole('meter').getAttribute('aria-description')).toContain('provider reported this limit');
      retry.unmount();
      await ask('again');
      expect(snapshot().context.limitTokens).toBe(64000);
      choose({ provider: 'openai', model: 'other' });
      await ask('different model');
      expect(snapshot().context.limitTokens).toBe(32768);
      choose({ provider: 'custom', model });
      await ask('same name elsewhere');
      expect(snapshot().context.limitTokens).toBe(32768);
    }
  );

  it.each([
    [20_000, 20_000, 'administrator set this size'],
    [200_000, 32_768, 'safe default is used'],
  ])('uses the appropriate context limit from status if providers fail (cap %s)', async (cap, limit, source) => {
    signInAnother();
    mockGet.mockImplementation(async (path: string) =>
      path.endsWith('/providers')
        ? Promise.reject(unreachable)
        : withModel({ contextConfigured: true, contextTokens: cap })
    );
    await connect();
    const view = showChat();
    const meter = screen.getByRole('meter');
    expect(meter).toHaveAttribute('aria-valuemax', String(limit));
    expect(meter).toHaveAttribute('aria-description', expect.stringContaining(source));
    view.unmount();
    await ask('hello');
    expect(snapshot().context.limitTokens).toBe(limit);
  });
  it('keeps this tab’s pick and last card on refresh, and stops if the pick disappears at send', async () => {
    installClock({ dateOnly: true });
    const key = signInAnother();
    const choice = { provider: 'openai', model: 'gpt-selected' };
    window.localStorage.setItem(key, JSON.stringify(choice));
    let list = [{ id: choice.model }];
    let available = true;
    let reads = 0;
    mockGet.mockImplementation(async (path: string) => {
      if (path.endsWith('/providers')) {
        return {
          ...both,
          providers: [...both.providers, { id: 'openai', label: 'OpenAI', ready: true, keySet: true }],
        };
      }
      if (path.endsWith(`/models?provider=openai&model=${choice.model}`)) {
        reads++;
        return { items: list, card: available ? { id: choice.model, contextTokens: 500000 } : undefined };
      }
      return path.includes('/models?provider=') ? { items: [] } : ready;
    });
    await connect();
    await readProviders();
    await settle();
    await ask('first');
    expect(snapshot().context.limitTokens).toBe(500000);
    const initialReads = reads;
    available = false;
    const otherTab = JSON.stringify({ provider: 'anthropic', model: 'claude-fixture' });
    window.localStorage.setItem(key, otherTab);
    clock.tick(3_600_001);
    await ask('second');
    expect(requests[1]).toMatchObject(choice);
    expect(snapshot().context.limitTokens).toBe(500000);
    list = [];
    clock.tick(60_001);
    await ask('third');
    expect(reads).toBe(initialReads + 2);
    expect(requests).toHaveLength(2);
    expect(snapshot().error?.code).toBe('model_not_allowed');
    expect(window.localStorage.getItem(key)).toBe(otherTab);
  });

  it('refreshes settings and learned sizes on a turn without opening the picker', async () => {
    signInAnother();
    let version = 'first';
    const model = 'gpt-6.2-sol';
    mockGet.mockImplementation(async (path: string) => {
      if (path.endsWith('/providers')) {
        return {
          defaultProvider: 'openai',
          providers: [
            {
              id: 'openai',
              label: 'OpenAI',
              ready: true,
              keySet: true,
              defaultModel: model,
              contextConfigured: version === 'first',
              contextTokens: 32768,
            },
          ],
        };
      }
      if (path.includes('/models?provider=')) {
        return {
          card: { id: model, contextTokens: 922000 },
          items: [
            { id: model, ...(version === 'third' && { reportedTokens: 40000, contextExpiresAt: Date.now() + 60000 }) },
          ],
        };
      }
      return { ...ready, settingsUpdated: version };
    });
    await connect();
    await ask('initial');
    expect(snapshot().context.limitTokens).toBe(32768);
    learnContextLimit({ provider: 'openai', model }, 10000);
    await ask('local');
    expect(snapshot().context.limitTokens).toBe(10000);
    version = 'second';
    await ask('cleared');
    expect(snapshot().context.limitTokens).toBe(922000);
    version = 'third';
    await ask('reported');
    expect(snapshot().context.limitTokens).toBe(40000);
  });
  it('shows the catalog and admin sources and applies the lower reported limit to the next turn', async () => {
    signInAnother();
    serve(async () => ({
      ...both,
      providers: [
        { ...both.providers[0], defaultModel: 'unknown' },
        { ...both.providers[1], contextTokens: 200_000, contextConfigured: true },
      ],
    }));
    await connect();
    await readProviders();
    const view = showChat();
    await act(async () => {
      choose({ provider: 'anthropic', model: 'claude-fixture' });
      await settle();
    });
    const meter = screen.getByRole('meter');
    expect(meter).toHaveAttribute('aria-valuemax', '80000');
    expect(meter.getAttribute('aria-description')).toContain('provider’s model list');
    await act(async () => {
      choose({ provider: 'custom', model: 'unknown' });
      await settle();
      learnContextLimit({ provider: 'custom', model: 'unknown' }, 60000);
    });
    expect(screen.getByRole('meter').getAttribute('aria-description')).toContain('administrator set this size');
    act(() => learnContextLimit({ provider: 'custom', model: 'unknown' }, 10000));
    expect(screen.getByRole('meter').getAttribute('aria-description')).toContain('lower limit than the administrator');
    view.unmount();
    await ask('admin override');
    expect(snapshot().context.limitTokens).toBe(10000);
  });

  it('the context of the picked model decides which tools of other servers fit, and the turn limit', async () => {
    signInAnother();
    serve(async () => both);
    // 15 000 tokens: more than a quarter of 32 768, less than a quarter of 80 000
    const large = { ...findTool(), name: 'large', description: 'd'.repeat(45_000) };
    await connect({ name: 'Other server', remote: true, source: { refresh: async () => {}, tools: () => [large] } });
    const leftOut = expect.stringContaining('1 of 1 tools from other servers are left out');
    expect(getChat().config.problems).toEqual([leftOut]);

    choose({ provider: 'anthropic', model: 'claude-fixture' });
    await settle();
    expect(getChat().config.problems).toEqual([]);
    await ask('hello');
    expect(offered(requests[0])).toContain('large');
    expect(snapshot().context.limitTokens).toBe(80_000);

    choose({ provider: 'custom' });
    await settle();
    expect(getChat().config.problems).toEqual([leftOut]);
    await ask('again');
    expect(offered(requests[1])).not.toContain('large');
    expect(snapshot().context.limitTokens).toBe(32_768);
  });
});
