import { afterEach, describe, expect, test, vi } from 'bun:test';
import { mocked } from '../testMocks';
import type { AssistantTool, WriteTool } from '../contracts';
import type { ApprovalPolicy } from './index';
import {
  calls,
  findTool,
  hangsAfter,
  input,
  ok,
  openTestSession,
  renameTool,
  reopen,
  says,
  toolTexts,
  until,
  type RenameArgs,
} from './testSession';

let open: Array<ReturnType<typeof openTestSession>> = [];

function start(options: Parameters<typeof openTestSession>[0]) {
  const opened = openTestSession(options);
  open.push(opened);
  return opened;
}

afterEach(() => {
  const problems = open.flatMap((opened) => opened.problems);
  open.forEach(({ session }) => session.dispose());
  open = [];
  expect(problems).toEqual([]);
});

const args = { uid: 'u', title: 'New' };
const write = () => calls(['rename', args]);
const read = (text = 'state') => calls(['find', { text }]);
const never = () => new Promise<never>(() => undefined);

test('a write shows its preview, runs after the approval, and the turn goes on', async () => {
  const rename = renameTool();
  const { session, decide, tools, requests } = start({ script: [write(), says('Renamed.')], offered: [rename] });
  const turn = session.send(input('rename it'));
  const card = await until(() => tools().find(({ state }) => state === 'awaiting-approval'));
  expect(session.getSnapshot().phase).toBe('awaiting-approval');
  expect(card).toMatchObject({ args, preview: { target: 'Dashboard u' } });
  session.decide('another item', 'approve');
  expect(rename.execute).not.toHaveBeenCalled();
  await decide('approve');
  await turn;
  expect(rename.execute).toHaveBeenCalledTimes(1);
  expect(tools()).toMatchObject([{ id: card.id, state: 'done', preview: card.preview, result: ok('renamed to New') }]);
  expect(toolTexts(requests[1].messages)).toEqual(['renamed to New']);
  session.decide(card.id, 'approve');
  expect(rename.execute).toHaveBeenCalledTimes(1);
});

test('policy, card, execution and repetition get the arguments without empty texts, and the history all of them', async () => {
  const rename: WriteTool<RenameArgs> = {
    ...renameTool(),
    parameters: { type: 'object', properties: { uid: {}, title: {}, folder: {} }, required: ['uid', 'title'] },
    dropsEmptyTexts: true,
  };
  const find = { ...findTool(), parameters: { type: 'object' as const, properties: { text: {}, tag: {} } } };
  const read = { ...find, dropsEmptyTexts: true };
  const approvalPolicy = vi.fn((tool: AssistantTool) => tool.effect === 'read');
  const written = { uid: 'u', title: '', folder: '' };
  const { session, decide, tools, notices, requests } = start({
    script: [
      calls(['rename', written]),
      calls(['find', { text: 'a' }]),
      calls(['find', { text: 'a', tag: '' }]),
      calls(['find', { tag: '', text: 'a' }]),
      says('x'),
    ],
    offered: [rename, read],
    approvalPolicy,
  });
  const turn = session.send(input('a'));
  await decide('approve');
  await turn;
  const run = { uid: 'u', title: '' };
  expect(approvalPolicy).toHaveBeenCalledWith(expect.objectContaining({ name: 'rename' }), run);
  expect(rename.preview).toHaveBeenCalledWith(run, expect.anything());
  expect(rename.execute).toHaveBeenCalledWith(run, expect.anything());
  expect(tools()[0].args).toEqual(run);
  const [call] = requests[1].messages.flatMap((message) =>
    message.role === 'assistant' ? (message.tool_calls ?? []) : []
  );
  expect(JSON.parse(call.function.arguments)).toEqual(written);
  expect(find.execute).toHaveBeenCalledTimes(2);
  expect(notices()).toEqual(['repeated-call']);
});

test('a rejected write does not run, also when approve follows at once, and the model hears of it', async () => {
  const rename = renameTool();
  const { session, decide, states, requests } = start({ script: [write(), says('ok')], offered: [rename] });
  const turn = session.send(input('a'));
  const card = await decide('reject');
  session.decide(card.id, 'approve');
  await turn;
  expect(rename.execute).not.toHaveBeenCalled();
  expect(states()).toEqual(['rejected']);
  expect(toolTexts(requests[1].messages)[0]).toMatch(/^\[rejected\]/);
});

test('the same write twice in one turn without a retry is two changes', async () => {
  const rename = renameTool();
  const { session, decide, requests } = start({ script: [write(), write(), says('x')], offered: [rename] });
  const turn = session.send(input('a'));
  await decide('approve');
  await until(() => requests.length === 2);
  await decide('approve');
  await turn;
  expect(rename.execute).toHaveBeenCalledTimes(2);
});

test('page and time range can change while an approval waits', async () => {
  const rename = renameTool();
  const view = { page: { dashboardUid: 'abc', panelId: 2 }, timeRange: { from: 'now-1h', to: 'now' } };
  const captured = JSON.parse(JSON.stringify(view));
  const { session, decide, tools } = start({ script: [write(), says('x')], offered: [rename] });
  const turn = session.send(input('a', { view }));
  await until(() => tools().find(({ state }) => state === 'awaiting-approval'));
  view.page.dashboardUid = 'other';
  view.timeRange.from = 'now-7d';
  await decide('approve');
  await turn;
  expect(rename.preview).toHaveBeenCalledWith(args, expect.objectContaining(captured));
  expect(rename.execute).toHaveBeenCalledWith(args, expect.objectContaining(captured));
});

test('a preview or a policy that changes the arguments or the view does not change what runs', async () => {
  const rename = renameTool();
  mocked(rename.preview).mockImplementation(async (given, context) => {
    given.uid = 'other';
    context.timeRange.from = 'now-7d';
    return { title: 't', target: 'shown', changes: [] };
  });
  const approvalPolicy: ApprovalPolicy = (_, given) => {
    Object.assign(given, { uid: 'third' });
    return false;
  };
  const { session, decide } = start({ script: [write(), says('x')], offered: [rename], approvalPolicy });
  const turn = session.send(input('a'));
  await decide('approve');
  await turn;
  expect(rename.execute).toHaveBeenCalledWith(
    args,
    expect.objectContaining({ timeRange: { from: 'now-1h', to: 'now' } })
  );
});

test('the same read is allowed again after a write', async () => {
  const find = findTool();
  const { session, decide, notices } = start({
    script: [read(), read(), write(), read(), says('x')],
    offered: [find, renameTool()],
  });
  const turn = session.send(input('a'));
  await decide('approve');
  await turn;
  expect(find.execute).toHaveBeenCalledTimes(3);
  expect(notices()).toEqual([]);
});

test('a write whose preview fails does not run', async () => {
  const rename = renameTool();
  mocked(rename.preview).mockRejectedValue(new Error('not found'));
  const { session, states, requests } = start({ script: [write(), says('x')], offered: [rename] });
  await session.send(input('a'));
  expect(rename.execute).not.toHaveBeenCalled();
  expect(states()).toEqual(['failed']);
  expect(toolTexts(requests[1].messages)[0]).toMatch(/preview could not be made: not found/);
});

describe('policy', () => {
  test('an exception runs without asking, for exactly the arguments it names', async () => {
    const rename = renameTool();
    const approvalPolicy: ApprovalPolicy = (tool, given) =>
      tool.effect === 'read' || ('uid' in given && given.uid === 'free');
    const { session, decide } = start({
      script: [calls(['rename', { uid: 'free', title: 'T' }], ['rename', args]), says('x')],
      offered: [rename],
      approvalPolicy,
    });
    const turn = session.send(input('a'));
    expect(await decide('reject')).toMatchObject({ args });
    await turn;
    expect(mocked(rename.execute).mock.calls.map(([given]) => given)).toEqual([{ uid: 'free', title: 'T' }]);
  });

  test.each<[string, ApprovalPolicy]>([
    [
      'throws',
      () => {
        throw new Error('broken');
      },
    ],
    ['returns a promise by mistake', (async () => true) as unknown as ApprovalPolicy],
  ])('a policy that %s makes reads and writes ask', async (_, approvalPolicy) => {
    const find = findTool();
    const rename = renameTool();
    const { session, decide, states } = start({
      script: [calls(['find', { text: 'a' }], ['rename', args]), says('x')],
      offered: [find, rename],
      approvalPolicy,
    });
    const turn = session.send(input('a'));
    expect(await decide('reject')).toMatchObject({
      name: 'find',
      preview: { changes: [{ setting: 'text', before: null, after: '"a"' }] },
    });
    await until(() => states()[0] === 'rejected');
    expect(await decide('reject')).toMatchObject({ name: 'rename' });
    await turn;
    expect(find.execute).not.toHaveBeenCalled();
    expect(rename.execute).not.toHaveBeenCalled();
  });
});

describe('stop and retry', () => {
  test('stop while an approval waits: nothing runs, and the retry asks anew', async () => {
    const rename = renameTool();
    const { session, decide, states, tools, requests } = start({
      script: [write(), write(), says('x')],
      offered: [rename],
    });
    const turn = session.send(input('a'));
    const card = await until(() => tools().find(({ state }) => state === 'awaiting-approval'));
    session.stop();
    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', canRetry: true });
    expect(states()).toEqual(['rejected']);
    await turn;
    session.decide(card.id, 'approve');

    const retried = session.retry();
    session.decide(card.id, 'approve');
    const second = await decide('approve');
    expect(second.id).not.toBe(card.id);
    await retried;
    expect(rename.execute).toHaveBeenCalledTimes(1);
    expect(toolTexts(requests[1].messages)[0]).toMatch(/^\[rejected\].*before the user decided/s);
  });

  test('stop right after the approval still prevents the write', async () => {
    const rename = renameTool();
    const { session, decide, states } = start({ script: [write()], offered: [rename] });
    const turn = session.send(input('a'));
    await decide('approve');
    session.stop();
    await turn;
    expect(rename.execute).not.toHaveBeenCalled();
    expect(states()).toEqual(['rejected']);
  });

  test('stop during a write: the outcome is unknown, and the retry needs a fresh read and a new approval', async () => {
    let signal: AbortSignal | undefined;
    const rename = renameTool();
    mocked(rename.execute).mockImplementationOnce((_, context) => {
      signal = context.signal;
      return never();
    });
    const find = findTool();
    const { session, decide, states, requests } = start({
      script: [write(), write(), read(), write(), says('x')],
      offered: [find, rename],
    });
    const turn = session.send(input('a'));
    await decide('approve');
    await until(() => states()[0] === 'running');
    expect(toolTexts(session.getSnapshot().entries.map(({ message }) => message))[0]).toMatch(/^\[unknown\]/);
    session.stop();
    expect(signal?.aborted).toBe(true);
    expect(states()).toEqual(['unknown']);
    await turn;

    const retried = session.retry();
    await decide('approve');
    await retried;
    expect(states()).toEqual(['unknown', 'failed', 'done', 'done']);
    expect(toolTexts(requests[2].messages)[1]).toMatch(/Read the current state/);
    expect(rename.execute).toHaveBeenCalledTimes(2);
    expect(rename.preview).toHaveBeenCalledTimes(2);
  });

  test('a write with an unknown outcome asks even when the policy allows it, also after the conversation was stored', async () => {
    const rename = renameTool(async () => Promise.reject(new Error('connection lost')));
    const first = start({ script: [write(), says('x')], offered: [rename], approvalPolicy: () => true });
    await first.session.send(input('a'));
    expect(first.states()).toEqual(['unknown']);

    const again = renameTool();
    const second = start({
      script: [calls(['rename', { uid: 'u', title: 'Other' }]), read(), write(), says('x')],
      offered: [findTool(), again],
      approvalPolicy: () => true,
      entries: reopen(first.session.getSnapshot().entries),
    });
    const turn = second.session.send(input('b'));
    await second.decide('reject');
    await turn;
    expect(second.states()).toEqual(['unknown', 'failed', 'done', 'rejected']);
    expect(again.execute).not.toHaveBeenCalled();
  });

  test('a finished write is not repeated by a retry, and its result is used', async () => {
    const rename = renameTool();
    const { session, decide, tools, requests } = start({
      script: [write(), hangsAfter(), write(), says('x'), write(), says('y')],
      offered: [rename],
    });
    const turn = session.send(input('a'));
    await decide('approve');
    await until(() => requests.length === 2);
    session.stop();
    await turn;
    await session.retry();
    expect(rename.execute).toHaveBeenCalledTimes(1);
    expect(tools()).toMatchObject([{ state: 'done' }, { state: 'done', result: ok('renamed to New') }]);
    expect(toolTexts(requests[3].messages)[1]).toMatch(/did not run again.*renamed to New/s);

    // in a new turn the same change is a new wish
    const next = session.send(input('again'));
    await decide('approve');
    await next;
    expect(rename.execute).toHaveBeenCalledTimes(2);
  });

  describe('a finished write with another write after it', () => {
    const to = (title: string) => calls(['rename', { uid: 'u', title }]);

    /** Sends a message and stops after the given number of rounds, each with one write. */
    async function stopAfter(rounds: number, { session, decide, requests }: ReturnType<typeof start>, asks = true) {
      const turn = session.send(input('a'));
      for (let round = 1; round <= rounds; round++) {
        if (asks) {
          await decide('approve');
        }
        await until(() => requests.length > round);
      }
      session.stop();
      await turn;
    }

    test('is asked for again by a retry, because the change can be undone', async () => {
      let title = 'Old';
      const rename = renameTool(async (given) => {
        title = given.title;
        return ok(`renamed to ${title}`);
      });
      const opened = start({ script: [to('New'), to('Old'), hangsAfter(), to('New'), says('x')], offered: [rename] });
      await stopAfter(2, opened);
      const retried = opened.session.retry();
      await opened.decide('approve');
      await retried;
      expect(title).toBe('New');
      expect(opened.states()).toEqual(['done', 'done', 'done']);
    });

    test('asks also when the policy allows the tool, while the last write is answered from its result', async () => {
      const rename = renameTool();
      const opened = start({
        script: [to('A'), to('B'), hangsAfter(), to('B'), to('A'), says('x')],
        offered: [rename],
        approvalPolicy: () => true,
      });
      await stopAfter(2, opened, false);
      const retried = opened.session.retry();
      expect(await opened.decide('reject')).toMatchObject({ args: { title: 'A' } });
      await retried;
      expect(opened.states()).toEqual(['done', 'done', 'done', 'rejected']);
      expect(toolTexts(opened.requests[4].messages)[2]).toMatch(/did not run again.*renamed to B/s);
      expect(rename.execute).toHaveBeenCalledTimes(2);
    });

    test('a second retry still knows the order, also of the writes of the first retry', async () => {
      const rename = renameTool();
      const opened = start({
        script: [to('A'), to('B'), hangsAfter(), to('A'), hangsAfter(), to('A'), to('B'), says('x')],
        offered: [rename],
        approvalPolicy: () => true,
      });
      const { session, decide, requests, states } = opened;
      await stopAfter(2, opened, false);
      const first = session.retry();
      await decide('approve');
      await until(() => requests.length === 5);
      session.stop();
      await first;

      const second = session.retry();
      expect(await decide('reject')).toMatchObject({ args: { title: 'B' } });
      await second;
      expect(states()).toEqual(['done', 'done', 'done', 'done', 'rejected']);
      expect(rename.execute).toHaveBeenCalledTimes(3);
    });

    test('a retry that sends no write keeps the last result for the next retry', async () => {
      const rename = renameTool();
      const opened = start({
        script: [to('A'), hangsAfter(), hangsAfter(), to('A'), says('x')],
        offered: [rename],
      });
      const { session, requests, states } = opened;
      await stopAfter(1, opened);
      const first = session.retry();
      await until(() => requests.length === 3);
      session.stop();
      await first;
      await session.retry();
      expect(states()).toEqual(['done', 'done']);
      expect(rename.execute).toHaveBeenCalledTimes(1);
    });

    test('a write that the retry itself sends counts too', async () => {
      const rename = renameTool();
      const opened = start({
        script: [to('A'), hangsAfter(), to('C'), to('A'), says('x')],
        offered: [rename],
        approvalPolicy: () => true,
      });
      await stopAfter(1, opened, false);
      const retried = opened.session.retry();
      expect(await opened.decide('reject')).toMatchObject({ args: { title: 'A' } });
      await retried;
      expect(opened.states()).toEqual(['done', 'done', 'rejected']);
    });

    test('a failed write in between counts', async () => {
      const rename = renameTool(async ({ title }) => ({ ...ok(title), isError: title === 'B' }));
      const opened = start({ script: [to('A'), to('B'), hangsAfter(), to('A'), says('x')], offered: [rename] });
      await stopAfter(2, opened);
      const retried = opened.session.retry();
      await opened.decide('reject');
      await retried;
      expect(opened.states()).toEqual(['done', 'failed', 'rejected']);
    });

    test('a write with an unknown outcome in between counts, and a fresh read comes first', async () => {
      const rename = renameTool(async ({ title }) => (title === 'B' ? Promise.reject(new Error('lost')) : ok(title)));
      const opened = start({
        script: [to('A'), to('B'), hangsAfter(), to('A'), read(), to('A'), says('x')],
        offered: [findTool(), rename],
      });
      await stopAfter(2, opened);
      const retried = opened.session.retry();
      await opened.decide('reject');
      await retried;
      expect(opened.states()).toEqual(['done', 'unknown', 'failed', 'done', 'rejected']);
      expect(toolTexts(opened.requests[4].messages)[2]).toMatch(/Read the current state/);
    });

    test('a rejected or refused write in between does not count', async () => {
      const rename = renameTool();
      const opened = start({
        script: [to('A'), to('B'), calls(['rename', {}]), hangsAfter(), to('A'), says('x')],
        offered: [rename],
      });
      const { session, decide, requests, states } = opened;
      const turn = session.send(input('a'));
      await decide('approve');
      await until(() => requests.length === 2);
      await decide('reject');
      await until(() => requests.length === 4);
      session.stop();
      await turn;
      await session.retry();
      expect(states()).toEqual(['done', 'rejected', 'failed', 'done']);
      expect(rename.execute).toHaveBeenCalledTimes(1);
    });
  });

  test('stop ends the turn when neither the tool nor the model server reacts', async () => {
    const { session, states, requests } = start({
      script: [read(), hangsAfter(), says('next')],
      offered: [findTool(never)],
    });
    const turn = session.send(input('a'));
    await until(() => states()[0] === 'running');
    session.stop();
    expect(states()).toEqual(['cancelled']);
    await turn;
    const second = session.send(input('b'));
    await until(() => requests.length === 2);
    session.stop();
    await second;
    await session.send(input('c'));
    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', canRetry: false });
    // strict chat templates refuse two user messages in a row
    const roles = requests[2].messages.map(({ role }) => role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'user']);
  });

  test('a listener that stops the turn when the write starts prevents it', async () => {
    const rename = renameTool();
    const { session, decide, states } = start({ script: [write()], offered: [rename] });
    session.subscribe(() => {
      if (states()[0] === 'running') {
        session.stop();
      }
    });
    const turn = session.send(input('a'));
    await decide('approve');
    await turn;
    expect(rename.execute).not.toHaveBeenCalled();
  });

  test('dispose while an approval waits: a later decision runs nothing', async () => {
    const rename = renameTool();
    const { session, tools } = start({ script: [write()], offered: [rename] });
    const turn = session.send(input('a'));
    const card = await until(() => tools().find(({ state }) => state === 'awaiting-approval'));
    session.dispose();
    session.decide(card.id, 'approve');
    await turn;
    expect(rename.execute).not.toHaveBeenCalled();
  });
});
