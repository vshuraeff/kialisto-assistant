import { afterEach, describe, expect, test, vi } from 'bun:test';
import { toolResult, type AssistantTool, type ConversationEntry, type ReadTool, type StreamEvent } from '../contracts';
import { askUserTool } from './askUser';
import { modePrompts } from './modePrompts';
import type { Mention } from './session';
import {
  calls,
  cut,
  done,
  findTool,
  hangsAfter,
  input,
  ok,
  openTestSession,
  piece,
  renameTool,
  reopen,
  says,
  toolTexts,
  until,
  usage,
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

describe('a turn', () => {
  test('streams an answer, runs several rounds of tools and ends idle', async () => {
    const { session, requests, items } = start({
      script: [
        calls(['find', { text: 'a' }]),
        calls(['find', { text: 'b' }]),
        [usage(50, 5), ...says('Two dashboards.')],
      ],
      offered: [findTool()],
    });
    expect(session.getSnapshot().context.usedTokens).toBe(0);
    await session.send(input('What is there?'));

    expect(session.getSnapshot()).toMatchObject({
      phase: 'idle',
      canRetry: false,
      context: { usedTokens: 55, limitTokens: 100_000, estimated: false },
    });
    expect(session.getSnapshot().error).toBeUndefined();
    expect(items()).toMatchObject([
      { type: 'user', text: 'What is there?' },
      { type: 'tool', name: 'find', args: { text: 'a' }, state: 'done', result: ok('found a') },
      { type: 'tool', name: 'find', args: { text: 'b' }, state: 'done', result: ok('found b') },
      { type: 'assistant', text: 'Two dashboards.', streaming: false },
    ]);
    expect(requests).toHaveLength(3);
    expect(requests[0].messages[0].content).not.toContain('No more tool calls are possible');
    expect(toolTexts(requests[2].messages)).toEqual(['found a', 'found b']);
    expect(requests[0].tools).toEqual([
      {
        type: 'function',
        function: { name: 'find', description: 'Find dashboards', parameters: findTool().parameters },
      },
    ]);
  });

  test('waits for the preparation before it reads tools, instructions and limits, also in a retry', async () => {
    let ready = () => {};
    let prepared = 0;
    const prepare = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          ready = () => {
            prepared++;
            resolve();
          };
        })
    );
    const { session, requests, items } = start({
      script: [says('one'), [{ type: 'error', error: { code: 'internal', message: 'x' } }], says('two')],
      prepare,
      tools: () => (prepared > 0 ? [findTool()] : []),
      instructions: () => `Prepared ${prepared}.`,
      limits: () => ({ contextTokens: 10_000 + prepared }),
    });
    const turn = session.send(input('a'));
    expect(items()).toMatchObject([{ type: 'user', text: 'a' }]);
    expect(session.getSnapshot().phase).toBe('streaming');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(requests).toHaveLength(0);
    ready();
    await turn;
    expect(requests[0].tools).toHaveLength(1);
    expect(requests[0].messages[0].content).toContain('Prepared 1.');
    expect(session.getSnapshot().context.limitTokens).toBe(10_001);

    const failing = session.send(input('b'));
    ready();
    await failing;
    const retry = session.retry();
    expect(requests).toHaveLength(2);
    ready();
    await retry;
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(requests[2].messages[0].content).toContain('Prepared 3.');
  });

  test('a stop during the preparation ends the turn at once, also when it never ends', async () => {
    let signal: AbortSignal | undefined;
    const { session, requests, items } = start({
      script: [says('b')],
      prepare: vi
        .fn(async (_: AbortSignal) => {})
        .mockImplementationOnce((given) => {
          signal = given;
          return new Promise(() => {});
        }),
    });
    const turn = session.send(input('a'));
    session.stop();
    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', canRetry: true });
    expect(session.getSnapshot().error).toBeUndefined();
    expect(signal?.aborted).toBe(true);
    await turn;
    expect(requests).toHaveLength(0);
    await session.retry();
    expect(items()).toMatchObject([
      { type: 'user', text: 'a' },
      { type: 'assistant', text: 'b' },
    ]);
  });

  test('the prompt of the mode and the instructions are in the system message, and the mode applies from the next turn', async () => {
    const { session, requests } = start({
      script: [hangsAfter(piece({ content: 'x' })), says('ok')],
      instructions: () => 'Use UTC.',
    });
    const turn = session.send(input('a'));
    session.setMode('learn');
    expect(session.getSnapshot().mode).toBe('chat');
    await until(() => requests.length === 1);
    session.stop();
    await turn;
    session.setMode('investigation');
    await session.send(input('b'));
    const prompts = requests.map(({ messages }) => messages[0].content);
    expect(prompts[0]).toContain(modePrompts.chat);
    expect(prompts[1]).toContain(modePrompts.investigation);
    expect(prompts[1]).toContain('Use UTC.');
    // an empty list of tools is refused by some servers
    expect(requests[0]).not.toHaveProperty('tools');
    // without this sentence a model can write an invented call as text
    expect(prompts[0]).toContain('No more tool calls are possible');
  });

  test('streamed text and calls are shown in batches, and a snapshot never changes', async () => {
    const { session, items } = start({
      script: [
        async function* () {
          yield piece({ reasoning_content: 'hm' });
          for (let i = 0; i < 200; i++) {
            yield piece({ content: 'x' });
          }
          yield piece({ tool_calls: [{ index: 0, id: 'a', function: { name: 'find', arguments: '{"te' } }] });
          await until(() => items().length === 3);
          yield piece({ tool_calls: [{ index: 0, function: { arguments: 'xt":"a"}' } }] });
          yield done;
        },
        says('end'),
      ],
      offered: [findTool()],
    });
    const snapshots = new Map<unknown, string>();
    let updates = 0;
    session.subscribe(() => {
      updates++;
      snapshots.set(session.getSnapshot(), JSON.stringify(session.getSnapshot()));
    });
    expect(session.getSnapshot()).toBe(session.getSnapshot());
    await session.send(input('a'));
    const streaming = [...snapshots.values()].filter((text) => text.includes('"streaming":true'));
    expect(streaming.at(-1)).toContain('"state":"preparing"');
    expect(updates).toBeLessThan(25);
    for (const [snapshot, text] of snapshots) {
      expect(JSON.stringify(snapshot)).toBe(text);
    }
    expect(session.getSnapshot().entries[1]).toMatchObject({
      reasoning: 'hm',
      message: { role: 'assistant', content: 'x'.repeat(200) },
    });
  });

  test('a second message during a turn is ignored', async () => {
    const { session, requests, items } = start({ script: [says('one')] });
    await Promise.all([session.send(input('a')), session.send(input('b'))]);
    expect(requests).toHaveLength(1);
    expect(items()).toHaveLength(2);
  });

  test('reads of one round run together, and a write waits for them and is waited for', async () => {
    const log: string[] = [];
    const slow = findTool(async ({ text }) => {
      log.push(`start ${text}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push(`end ${text}`);
      return ok(text);
    });
    const rename = renameTool(async ({ title }) => {
      log.push(`write ${title}`);
      return ok(title);
    });
    const { session, decide } = start({
      script: [
        calls(
          ['find', { text: 'a' }],
          ['find', { text: 'b' }],
          ['rename', { uid: 'u', title: '1' }],
          ['rename', { uid: 'u', title: '2' }],
          ['find', { text: 'c' }]
        ),
        says('end'),
      ],
      offered: [slow, rename],
    });
    const turn = session.send(input('go'));
    await decide('approve');
    // the preview of the second write shows the state after the first
    expect(rename.preview).toHaveBeenCalledTimes(1);
    await until(() => log.includes('write 1'));
    await decide('approve');
    await turn;
    expect(log).toEqual(['start a', 'start b', 'end a', 'end b', 'write 1', 'write 2', 'start c', 'end c']);
  });

  test('page, range and mentions reach the model and the tools', async () => {
    const find = findTool();
    const mention: Mention = { kind: 'metric', id: 'up', label: 'up', datasourceUid: 'prom' };
    const { session, requests, items } = start({
      script: [calls(['find', { text: 'a' }]), says('x')],
      offered: [find],
    });
    const view = { page: { dashboardUid: 'abc', panelId: 2 }, timeRange: { from: 'now-6h', to: 'now' } };
    await session.send(input('a', { mentions: [mention], view }));
    expect(requests[0].messages[1].content).toMatch(/^a\n\n<grafana-context>[^]*"panelId":2[^]*"now-6h"[^]*"prom"/);
    expect(items()[0]).toMatchObject({ text: 'a', mentions: [mention] });
    expect(find.execute).toHaveBeenCalledWith({ text: 'a' }, expect.objectContaining(view));
  });

  test('the text of a result is limited, and an unsafe display is dropped', async () => {
    const find = findTool(async () => ({
      text: 'x'.repeat(100_000),
      truncated: false,
      isError: false,
      display: { kind: 'link', title: 'out', path: '//example.com' },
    }));
    const { session, tools } = start({
      script: [calls(['find', { text: 'a' }]), says('x')],
      offered: [find],
      contextTokens: 10_000,
    });
    await session.send(input('a'));
    const [{ result }] = tools();
    expect(result?.text).toHaveLength(4500);
    expect(result?.truncated).toBe(true);
    expect(result).not.toHaveProperty('display');
  });

  test('a read that throws is reported to the model and does not end the turn', async () => {
    const { session, requests, states } = start({
      script: [calls(['find', { text: 'a' }]), says('x')],
      offered: [findTool(async () => Promise.reject(new Error('no data source')))],
    });
    await session.send(input('a'));
    expect(states()).toEqual(['failed']);
    expect(toolTexts(requests[1].messages)).toEqual(['[failed]\nThe tool stopped with an error: no data source']);
  });
});

describe('failed answers', () => {
  test.each([
    [
      'an error event',
      [{ type: 'error' as const, error: { code: 'upstream_timeout' as const, message: 'Too slow' } }],
      'upstream_timeout',
    ],
    ['a cut stream', [piece({ content: 'half' })], 'upstream_error'],
    ['an empty answer', [piece({ reasoning_content: 'hm' }), done], 'upstream_error'],
  ])('%s ends the turn with an error, and a retry makes the answer again', async (_, events, code) => {
    const { session, items } = start({ script: [events, says('whole')] });
    await session.send(input('a'));
    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', canRetry: true, error: { code } });
    expect(session.getSnapshot().entries).toHaveLength(1);
    await session.retry();
    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', canRetry: false });
    expect(session.getSnapshot().error).toBeUndefined();
    expect(items()).toMatchObject([{ type: 'user' }, { type: 'assistant', text: 'whole' }]);
    await session.retry();
    expect(items()).toHaveLength(2);
  });

  test('calls of a cut stream do not run', async () => {
    const find = findTool();
    const [made] = calls(['find', { text: 'a' }]);
    const { session, states } = start({ script: [[made]], offered: [find] });
    await session.send(input('a'));
    expect(find.execute).not.toHaveBeenCalled();
    expect(states()).toEqual(['cancelled']);
    expect(session.getSnapshot().error?.code).toBe('upstream_error');
  });

  test('a call from a damaged stream does not run', async () => {
    const find = findTool();
    const { session, requests, states } = start({
      script: [[{ type: 'malformed', reason: 'invalid_json' }, ...calls(['find', { text: 'a' }])], says('x')],
      offered: [find],
    });
    await session.send(input('a'));
    expect(find.execute).not.toHaveBeenCalled();
    expect(states()).toEqual(['failed']);
    expect(toolTexts(requests[1].messages)[0]).toMatch(/^\[refused\].*damaged/s);
  });

  test('a finish reason ends an answer without [DONE]', async () => {
    const { session } = start({
      script: [[{ type: 'chunk', chunk: { choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }] } }]],
    });
    await session.send(input('a'));
    expect(session.getSnapshot().error).toBeUndefined();
  });

  test('an answer cut by the length limit of the server stays, with a notice that is not stored', async () => {
    const { session, items } = start({ script: [[piece({ content: 'The first half' }), cut, done]] });
    await session.send(input('a'));
    expect(items()).toMatchObject([
      { type: 'user' },
      { type: 'assistant', text: 'The first half' },
      { type: 'notice', kind: 'length-limit' },
    ]);
    const { error, canRetry, entries } = session.getSnapshot();
    expect({ error, canRetry }).toEqual({ error: undefined, canRetry: false });
    expect(start({ script: [], entries: reopen(entries) }).notices()).toEqual([]);
  });

  test('the length limit before any text is an error that says so', async () => {
    const { session, notices } = start({ script: [[piece({ reasoning_content: 'hm' }), cut, done]] });
    await session.send(input('a'));
    expect(session.getSnapshot()).toMatchObject({
      canRetry: true,
      error: { code: 'upstream_error', message: expect.stringContaining('length limit') },
    });
    expect(notices()).toEqual([]);
  });

  test('a call whose arguments were cut by the length limit does not run', async () => {
    const find = findTool();
    const [made] = calls(['find', '{"text":"a']);
    const { session, requests, states, notices } = start({ script: [[made, cut, done], says('x')], offered: [find] });
    await session.send(input('a'));
    expect(find.execute).not.toHaveBeenCalled();
    expect(states()).toEqual(['failed']);
    expect(toolTexts(requests[1].messages)[0]).toMatch(/^\[refused\]/);
    expect(notices()).toEqual([]);
  });

  test('a call cut before its arguments does not run, also when the tool needs none', async () => {
    const find = findTool();
    const listAll = { ...find, name: 'list_all', parameters: { type: 'object' as const } };
    const [made] = calls(['list_all', ''], ['list_all', {}]);
    const { session, states } = start({ script: [[made, cut, done], says('x')], offered: [listAll] });
    await session.send(input('a'));
    expect(find.execute).toHaveBeenCalledTimes(1);
    expect(states()).toEqual(['failed', 'done']);
  });

  test('text that was cut is marked also when a call follows it', async () => {
    const [made] = calls(['find', { text: 'a' }]);
    const { session, items } = start({
      script: [[piece({ content: 'First' }), made, cut, done], says('x')],
      offered: [findTool()],
    });
    await session.send(input('a'));
    expect(items()).toMatchObject([
      { type: 'user' },
      { type: 'assistant', text: 'First' },
      { type: 'notice', kind: 'length-limit' },
      { type: 'tool', state: 'done' },
      { type: 'assistant', text: 'x' },
    ]);
  });

  test('a defect in a dependency ends the turn with an error', async () => {
    const { session } = start({
      script: [],
      tools: () => {
        throw new Error('broken');
      },
    });
    await session.send(input('a'));
    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', canRetry: true, error: { code: 'internal' } });
  });
});

describe('weak models', () => {
  test.each([
    ['an unknown tool', ['drop', { a: 1 }]],
    ['an empty name', ['', {}]],
    ['arguments that are not JSON', ['find', '{}{"text":"a"}']],
    ['arguments of a wrong type', ['find', { text: 1 }]],
  ] as Array<[string, [string, object | string]]>)(
    '%s is refused, and the next round, the next turn and the stored conversation work',
    async (_, call) => {
      const find = findTool();
      const { session, requests, tools } = start({
        script: [calls(call), calls(['find', { text: 'a' }]), says('done'), says('again')],
        offered: [find],
      });
      await session.send(input('a'));
      await session.send(input('b'));
      expect(session.getSnapshot().error).toBeUndefined();
      expect(tools()).toMatchObject([{ state: 'failed', result: { isError: true } }, { state: 'done' }]);
      expect(tools()[0]).not.toHaveProperty('args');
      expect(toolTexts(requests[1].messages)[0]).toMatch(/^\[refused\]\n/);
      expect(find.execute).toHaveBeenCalledTimes(1);

      const { entries } = session.getSnapshot();
      const second = start({ script: [says('x')], offered: [find], entries: reopen(entries) });
      await second.session.send(input('c'));
      expect(second.session.getSnapshot().error).toBeUndefined();
      expect(second.tools()).toMatchObject([{ state: 'failed' }, { state: 'done', args: { text: 'a' } }]);
    }
  );

  test('a call id used twice, in one conversation, gives two items and two ids in the history', async () => {
    const { session, requests, tools } = start({
      script: [calls(['find', { text: 'a' }, 'same']), calls(['find', { text: 'b' }, 'same']), says('x')],
      offered: [findTool()],
    });
    await session.send(input('a'));
    expect(tools()).toMatchObject([{ result: ok('found a') }, { result: ok('found b') }]);
    expect(tools()[0].id).not.toBe(tools()[1].id);
    // the test session checks that every request and snapshot has each id once
    expect(requests).toHaveLength(3);
  });

  test('three bad calls in one round count once, so the model can repair them', async () => {
    const find = findTool();
    const { session, requests, notices, states } = start({
      script: [calls(['find', {}], ['drop', {}], ['find', '{']), calls(['find', { text: 'a' }]), says('x')],
      offered: [find],
    });
    await session.send(input('a'));
    expect(states()).toEqual(['failed', 'failed', 'failed', 'done']);
    expect(requests.map((request) => request.tool_choice)).toEqual([undefined, undefined, undefined]);
    expect(notices()).toEqual([]);
  });

  test('one valid call in a round resets the count of refused rounds', async () => {
    const bad = () => calls(['find', {}]);
    const { session, requests, notices } = start({
      script: [bad(), bad(), calls(['find', { text: 'a' }], ['find', {}]), bad(), bad(), says('x')],
      offered: [findTool()],
    });
    await session.send(input('a'));
    expect(requests).toHaveLength(6);
    expect(requests.every((request) => request.tool_choice === undefined)).toBe(true);
    expect(notices()).toEqual([]);
  });

  test('the third round in a row with only refused calls ends the tool rounds', async () => {
    const bad = () => calls(['find', {}]);
    const { session, requests, notices, items } = start({
      script: [bad(), calls(['find', { text: 'a' }]), bad(), bad(), bad(), says('I could not.')],
      offered: [findTool()],
    });
    await session.send(input('a'));
    expect(requests).toHaveLength(6);
    expect(requests.map((request) => request.tool_choice)).toEqual([...Array(5).fill(undefined), 'none']);
    expect(notices()).toEqual(['step-limit']);
    expect(items().at(-1)).toMatchObject({ text: 'I could not.' });
  });

  test.each([
    ['another call', calls(['find', { text: 'a' }])],
    ['nothing', [done]],
    ['only reasoning', [piece({ reasoning_content: 'hm' }), done]],
    ['nothing before the length limit', [cut, done]],
  ])('%s in place of the last answer ends the turn with the notice of the limit alone', async (_, last) => {
    const bad = () => calls(['', {}]);
    const { session, notices, items, requests } = start({
      script: [bad(), bad(), bad(), last, says('x')],
      offered: [findTool()],
    });
    await session.send(input('a'));
    expect(notices()).toEqual(['step-limit']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', canRetry: false });
    expect(session.getSnapshot().error).toBeUndefined();
    expect(items().some((item) => item.type === 'assistant' && item.streaming)).toBe(false);
    // the test session checks that the history is still one that can be sent
    await session.send(input('go on'));
    expect(requests).toHaveLength(5);
    expect(items().at(-1)).toMatchObject({ text: 'x' });
  });

  test('a request that fails after the limit is still an error with Retry', async () => {
    const bad = () => calls(['', {}]);
    const failed: StreamEvent[] = [{ type: 'error', error: { code: 'upstream_timeout', message: 'too late' } }];
    const { session } = start({ script: [bad(), bad(), bad(), failed], offered: [findTool()] });
    await session.send(input('a'));
    expect(session.getSnapshot()).toMatchObject({ canRetry: true, error: { code: 'upstream_timeout' } });
  });

  test('after 12 rounds the model has to answer without tools, and a call then does not run', async () => {
    const find = findTool();
    const round = (i: number) => calls(['find', { text: `t${i}` }]);
    let reads = 0;
    const { session, requests, notices } = start({
      script: Array.from({ length: 13 }, (_, i) => round(i)),
      offered: [find],
      instructions: () => `Read ${++reads}.`,
    });
    await session.send(input('a'));
    expect(requests).toHaveLength(13);
    const prompts = requests.map(({ messages }) => messages[0].content);
    // the last step with tools is told so, and its instructions are read again, so that a state they list is current
    expect(prompts.map((prompt) => prompt?.includes('This is the last step'))).toEqual([
      ...Array(11).fill(false),
      true,
      false,
    ]);
    const read = (prompt?: string | null) => Number(/Read (\d+)\./.exec(prompt ?? '')?.[1]);
    expect(read(prompts[11])).toBe(read(prompts[10]) + 1);
    expect(read(prompts[12])).toBe(read(prompts[11]));
    expect(prompts[12]).toContain('No more tool calls');
    expect(find.execute).toHaveBeenCalledTimes(12);
    expect(notices()).toEqual(['step-limit']);
    expect(session.getSnapshot()).toMatchObject({ phase: 'idle', canRetry: false });
    expect(session.getSnapshot().error).toBeUndefined();
  });

  test('the same call with the same answer is refused the third time, also inside one round', async () => {
    const find = findTool();
    const same = { text: 'a' };
    const { session, notices, states } = start({
      script: [calls(['find', same]), calls(['find', same], ['find', same]), says('x')],
      offered: [find],
    });
    await session.send(input('a'));
    expect(find.execute).toHaveBeenCalledTimes(2);
    expect(states()).toEqual(['done', 'done', 'failed']);
    expect(notices()).toEqual(['repeated-call']);
  });

  test('the same call with another answer each time goes on', async () => {
    let n = 0;
    const find = findTool(async () => ok(`${n++}`));
    const { session, notices } = start({
      script: [...Array.from({ length: 4 }, () => calls(['find', { text: 'a' }])), says('x')],
      offered: [find],
    });
    await session.send(input('a'));
    expect(find.execute).toHaveBeenCalledTimes(4);
    expect(notices()).toEqual([]);
  });

  test('a call written as text runs with a notice and becomes a real call in the history', async () => {
    const { session, notices, items, requests } = start({
      script: [says('{"name":"find","arguments":{"text":"a"}}'), says('x')],
      offered: [findTool()],
    });
    await session.send(input('a'));
    expect(notices()).toEqual(['text-tool-fallback']);
    expect(items().map(({ type }) => type)).toEqual(['user', 'tool', 'notice', 'assistant']);
    expect(requests[1].messages[2]).toMatchObject({ content: null, tool_calls: [{ function: { name: 'find' } }] });
  });

  test('a write written as text asks as always', async () => {
    const rename = renameTool();
    const { session, decide, states } = start({
      script: [says('{"name":"rename","arguments":{"uid":"u","title":"T"}}'), says('x')],
      offered: [rename],
    });
    const turn = session.send(input('a'));
    await decide('reject');
    await turn;
    expect(rename.execute).not.toHaveBeenCalled();
    expect(states()).toEqual(['rejected']);
  });

  test('an answer that quotes a call is text', async () => {
    const find = findTool();
    const text = 'Send this:\n```json\n{"name":"find","arguments":{"text":"a"}}\n```';
    const { session, items } = start({ script: [says(text)], offered: [find] });
    await session.send(input('a'));
    expect(find.execute).not.toHaveBeenCalled();
    expect(items().at(-1)).toMatchObject({ type: 'assistant', text });
  });
});

describe('several sessions', () => {
  test('two sessions at once do not mix', async () => {
    const script = (text: string) => [calls(['rename', { uid: text, title: text }]), says(text)];
    const rename = renameTool();
    const a = start({ script: script('a'), offered: [rename] });
    const b = start({ script: script('b'), offered: [rename] });
    const turns = [a.session.send(input('a')), b.session.send(input('b'))];
    const card = await until(() => a.tools().find(({ state }) => state === 'awaiting-approval'));
    b.session.decide(card.id, 'approve');
    await b.decide('reject');
    await turns[1];
    expect(a.states()).toEqual(['awaiting-approval']);
    expect(rename.execute).not.toHaveBeenCalled();
    await a.decide('approve');
    await turns[0];
    expect([a.states(), b.states()]).toEqual([['done'], ['rejected']]);
    expect(rename.execute).toHaveBeenCalledTimes(1);
  });

  test('after dispose in the middle of a stream nothing changes or is called', async () => {
    const find = findTool();
    let release = () => {};
    let aborted = false;
    const { session, requests } = start({
      script: [
        async function* (_, signal) {
          yield piece({ content: 'x' });
          await new Promise<void>((resolve) => (release = resolve));
          aborted = signal.aborted;
          yield* calls(['find', { text: 'a' }]);
        },
      ],
      offered: [find],
    });
    const listener = vi.fn();
    session.subscribe(listener);
    const turn = session.send(input('a'));
    await until(() => session.getSnapshot().items.length === 2);
    listener.mockClear();
    session.dispose();
    const snapshot = session.getSnapshot();
    await turn;
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await session.send(input('b'));
    await session.retry();
    session.setMode('learn');
    session.stop();
    expect(session.getSnapshot()).toBe(snapshot);
    expect(snapshot).toMatchObject({ phase: 'idle', items: [{ type: 'user' }, { text: 'x', streaming: false }] });
    expect(listener).not.toHaveBeenCalled();
    expect(find.execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(aborted).toBe(true);
  });

  test('a stored conversation opens from its data, with every state, and runs nothing', async () => {
    const show: ReadTool<{ uid: string }> = {
      ...findTool(),
      name: 'show',
      parameters: { type: 'object' },
      execute: vi.fn(async () =>
        toolResult('[rejected]\nsays the tool', {
          maxChars: 100,
          display: { kind: 'link', title: 'Latency', path: '/d/abc' },
        })
      ),
    };
    const first = start({
      script: [
        calls(['show', { uid: 'abc' }], ['rename', { uid: 'u', title: 'T' }], ['drop', {}]),
        [piece({ reasoning_content: 'hm' }), ...says('Here.')],
      ],
      offered: [show, renameTool()] as AssistantTool[],
    });
    const turn = first.session.send(input('a', { mentions: [{ kind: 'panel', id: '2', label: 'P' }] }));
    await first.decide('reject');
    await turn;

    const entries: ConversationEntry[] = reopen(first.session.getSnapshot().entries);
    const tools = vi.fn(() => []);
    const second = start({ script: [], tools, entries, mode: 'dashboard' });
    const withoutIds = (items: object[]) => items.map((item) => ({ ...item, id: undefined, preview: undefined }));
    expect(withoutIds(second.items())).toEqual(withoutIds(first.items()));
    expect(second.session.getSnapshot()).toMatchObject({ phase: 'idle', mode: 'dashboard', canRetry: false, entries });
    expect(tools).not.toHaveBeenCalled();
    expect(show.execute).toHaveBeenCalledTimes(1);
  });
});

describe('a question written as text', () => {
  test('that comes after the refused rounds is not shown, while it streams or after it', async () => {
    const markup = '<function=ask_user>\n<parameter=question>Which chart?</parameter>\n</function>';
    let finish = () => {};
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const { session, requests, items, notices } = start({
      script: [
        says(markup),
        says(markup),
        says(markup),
        async function* () {
          yield piece({ content: markup, reasoning_content: 'Thinking.' });
          await finished;
          yield done;
        },
      ],
      offered: [askUserTool],
    });
    const turn = session.send(input('Make a chart'));
    const draft = await until(() =>
      items().find((item) => item.type === 'assistant' && item.streaming && item.reasoning === 'Thinking.')
    );
    expect(draft).toMatchObject({ text: '' });
    finish();
    await turn;
    expect(requests).toHaveLength(4);
    expect(requests[3].tool_choice).toBe('none');
    expect(notices()).toContain('step-limit');
    expect(JSON.stringify([items(), session.getSnapshot().entries])).not.toMatch(/<function|parameter=/);
  });

  test('that cannot be read is refused and asked again until the refused rounds end the calls', async () => {
    const markup = '<function=ask_user>[]</function>';
    const { session, requests, items } = start({
      script: [says(markup), says(markup), says(markup), says('I assume a line chart.')],
      offered: [askUserTool],
    });
    await session.send(input('Make a chart'));
    expect(requests).toHaveLength(4);
    expect(requests[3].tool_choice).toBe('none');
    expect(toolTexts(requests[3].messages)).toEqual(
      Array(3).fill(expect.stringMatching(/^\[refused\]\nRetry ask_user with one JSON object\./))
    );
    expect(JSON.stringify([items(), session.getSnapshot().entries])).not.toContain('<function');
    expect(items().at(-1)).toMatchObject({ type: 'assistant', text: 'I assume a line chart.' });
  });

  async function draftOf(content: string) {
    const { session, items } = start({
      script: [hangsAfter(piece({ content, reasoning_content: 'Thinking.' }))],
      offered: [askUserTool],
    });
    const turn = session.send(input('Make a chart'));
    const draft = await until(() => items().find((item) => item.type === 'assistant' && item.streaming));
    session.stop();
    await turn;
    return draft;
  }

  test.each([
    '<function=ask_user>{"question":"Which',
    '<tool_call>\n{"name":"ask_user","arguments":{"question":"Which',
    '<tool_call>\n{"arguments":{"question":"Which?","options":"x"},"na',
    '[TOOL_CALLS][{"name":"ask_user","arguments":{"question":"Which',
    '{"type":"function","function":{"name":"ask_user","arguments":{"question":"Which',
    '{"index":0,"type":"function","function":{"name":"ask_user","arguments":{"question":"Which',
    '{"index":0,"extra":true,"type":"function","function":{"name":"ask_user","arguments":{"question":"Which',
    '{"name":"find","type":"function","function":{"name":"ask_user","arguments":{"question":"Which',
    '```json\n{"name":"ask_',
  ])('stays hidden while it streams: %j', async (content) => {
    expect(await draftOf(content)).toMatchObject({ text: '', reasoning: 'Thinking.' });
  });

  test.each([
    'Hello',
    '<b>Bold</b> text',
    '<5 ms is fast',
    '{x} is a placeholder',
    '{"a":1} is the body',
    '[The docs](https://grafana.com)',
    '```json\n{"a":1}',
    '{"name":"find","arguments":{"text":"a"}}',
    // a key that neither a call nor an envelope has before its type: JSON that is no call streams
    '{"dashboard":{"title":"CPU","panels":[',
    '```json\n{"title":"CPU","panels":[',
  ])('streams when it is other text: %j', async (content) => {
    expect(await draftOf(content)).toMatchObject({ text: content });
  });
});
