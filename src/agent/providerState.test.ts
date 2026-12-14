import { afterEach, describe, expect, test } from 'bun:test';
import type { ChatMessage, ConversationEntry, StreamEvent } from '../contracts';
import { readInvestigation } from '../investigation/state';
import { answers } from './messages';
import type { ModelChoice } from './session';
import { calls, done, findTool, input, ok, openTestSession, piece, reopen, says, testPanel } from './testSession';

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

/** The final frame of an answer with the opaque state of the provider. */
function state(providerState: string): StreamEvent {
  return { type: 'chunk', chunk: { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], providerState } };
}

function answered(text: string, providerState: string): StreamEvent[] {
  return [piece({ content: text }), state(providerState), done];
}

const sonnet: ModelChoice = { provider: 'anthropic', model: 'claude-fixture' };

test.each(['openai', 'anthropic', 'openrouter', 'custom'])('removal keeps paired history for %s', async (provider) => {
  const tool = findTool(async ({ text }) => ({
    ...ok(`sample-${text}`),
    display: testPanel('Same title'),
  }));
  const { session, requests, tools } = start({
    offered: [tool],
    choice: () => ({ provider, model: 'fixture' }),
    script: [
      [...calls(['find', { text: 'one' }, 'c1'], ['find', { text: 'two' }, 'c2']).slice(0, -1), state('opaque'), done],
      answered('Results', 'later'),
      says('Attached'),
      says('Continued'),
    ],
  });
  await session.send(input('show'));
  const [first, second] = tools();
  const sending = session.send(
    input('use both', {
      mentions: [first, second].map(({ id }, i) => ({
        kind: 'live panel',
        id,
        label: 'Same title',
        panel: { data: `attached-${i}` },
      })),
    })
  );
  expect(session.removePanels?.(first.id)).toBe(false);
  await sending;
  expect(session.removePanels?.(first.id)).toBe(true);
  expect(session.removePanels?.(first.id)).toBe(false);
  expect(tools()[0].result?.display).toBeUndefined();
  expect(tools()[1].result?.display?.kind).toBe('panel');
  const entries = reopen(session.getSnapshot().entries);
  expect([...readInvestigation(entries).evidence.keys()]).toEqual([2]);
  expect(JSON.stringify(entries)).not.toMatch(/sample-one|attached-0|providerState/);
  await session.send(input('continue'));
  const messages = requests.at(-1)!.messages;
  expect(messages).toContainEqual({ role: 'tool', tool_call_id: 'c1', content: answers.removedPanel });
  expect(JSON.stringify(messages)).not.toMatch(/sample-one|attached-0|providerState/);
  expect(JSON.stringify(messages)).toContain('attached-1');
  expect(session.removePanels?.()).toBe(true);
  expect(JSON.stringify(session.getSnapshot().entries)).not.toMatch(/sample-two|attached-1/);
});

function assistantMessages(from: Array<ChatMessage | ConversationEntry>) {
  return from.flatMap((item) => {
    const message = 'message' in item ? item.message : item;
    return message.role === 'assistant' ? [message] : [];
  });
}

describe('provider and model', () => {
  test('go with every request of a turn, the summary included', async () => {
    const entries: ConversationEntry[] = Array.from({ length: 12 }, (_, i) => ({
      id: `e${i}`,
      createdAt: '2026-01-01T00:00:00Z',
      message:
        i % 2 === 0 ? { role: 'user', content: 'q'.repeat(1500) } : { role: 'assistant', content: 'a'.repeat(1500) },
    }));
    const { session, requests } = start({
      script: [says('summary'), says('answer')],
      entries,
      contextTokens: 5000,
      choice: () => sonnet,
    });
    await session.send(input('go on'));
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).toMatchObject({ provider: 'anthropic', model: 'claude-fixture' });
    }
  });

  test('are left out without a choice, so the backend uses its default', async () => {
    const { session, requests } = start({ script: [says('a')] });
    await session.send(input('q'));
    expect(requests[0]).not.toHaveProperty('provider');
    expect(requests[0]).not.toHaveProperty('model');
  });

  test('are recorded on the answer, shown, and read back from storage', async () => {
    const { session, items } = start({ script: [says('a')], choice: () => ({ provider: 'custom' }) });
    await session.send(input('q'));
    expect(items().at(-1)).toMatchObject({ type: 'assistant', text: 'a', provider: 'custom' });
    const { entries } = session.getSnapshot();
    expect(entries.at(-1)).toMatchObject({ provider: 'custom' });
    expect(entries.at(-1)).not.toHaveProperty('model');
    const reopened = start({ script: [], entries: reopen(entries) });
    expect(reopened.items().at(-1)).toMatchObject({ type: 'assistant', provider: 'custom' });
  });

  test('are read again at the start of each turn', async () => {
    let choice = sonnet;
    const { session, requests } = start({ script: [says('a'), says('b')], choice: () => choice });
    await session.send(input('one'));
    choice = { provider: 'openai', model: 'gpt-fixture' };
    await session.send(input('two'));
    expect(requests.map(({ provider, model }) => [provider, model])).toEqual([
      ['anthropic', 'claude-fixture'],
      ['openai', 'gpt-fixture'],
    ]);
  });
});

describe('provider state', () => {
  test('is stored on the answer and sent back unchanged to the same provider and model', async () => {
    const { session, requests } = start({ script: [answered('a', 'S1'), says('b')], choice: () => sonnet });
    await session.send(input('one'));
    const stored = assistantMessages(session.getSnapshot().entries);
    expect(stored).toEqual([{ role: 'assistant', content: 'a', providerState: 'S1' }]);
    // storage keeps it: the test session checks that reopening gives the same entries
    expect(assistantMessages(reopen(session.getSnapshot().entries))).toEqual(stored);

    await session.send(input('two'));
    expect(assistantMessages(requests[1].messages)).toEqual([{ role: 'assistant', content: 'a', providerState: 'S1' }]);
  });

  test('is not sent when the provider or the model changed, and the stored entry keeps it', async () => {
    let choice: ModelChoice = sonnet;
    const { session, requests } = start({
      script: [answered('a', 'S1'), says('b'), says('c'), says('d')],
      choice: () => choice,
    });
    await session.send(input('one'));
    choice = { provider: 'anthropic', model: 'claude-other' };
    await session.send(input('two'));
    choice = { provider: 'openrouter', model: 'claude-fixture' };
    await session.send(input('three'));
    for (const request of requests.slice(1, 3)) {
      expect(assistantMessages(request.messages)[0]).toEqual({ role: 'assistant', content: 'a' });
    }
    expect(assistantMessages(session.getSnapshot().entries)[0]).toHaveProperty('providerState', 'S1');
    // the state still belongs to the provider and model that wrote it
    choice = sonnet;
    await session.send(input('four'));
    expect(assistantMessages(requests[3].messages)[0]).toHaveProperty('providerState', 'S1');
  });

  test('is sent back on an answer with tool calls as the model made them', async () => {
    const { session, requests } = start({
      script: [[...calls(['find', { text: 'x' }, 'call-1']).slice(0, -1), state('S1'), done], says('found')],
      offered: [findTool()],
      choice: () => sonnet,
    });
    await session.send(input('q'));
    expect(assistantMessages(requests[1].messages)[0]).toMatchObject({
      tool_calls: [{ id: 'call-1' }],
      providerState: 'S1',
    });
  });

  test('is kept when the history writes the arguments of a call in its own compact form', async () => {
    const { session, requests } = start({
      script: [
        [
          piece({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'find', arguments: '{ "text" : "x" }' } }] }),
          state('S1'),
          done,
        ],
        says('found'),
      ],
      offered: [findTool()],
      choice: () => sonnet,
    });
    await session.send(input('q'));
    expect(assistantMessages(requests[1].messages)[0]).toMatchObject({
      tool_calls: [{ id: 'c1', function: { arguments: '{"text":"x"}' } }],
      providerState: 'S1',
    });
  });

  test('is dropped when the history holds an answer other than the one the model wrote', async () => {
    const used: ConversationEntry[] = [
      { id: 'u', createdAt: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'before' } },
      {
        id: 'a',
        createdAt: '2026-01-01T00:00:00Z',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'taken', type: 'function', function: { name: 'find', arguments: '{"text":"y"}' } }],
        },
      },
      { id: 't', createdAt: '2026-01-01T00:00:00Z', message: { role: 'tool', tool_call_id: 'taken', content: 'y' } },
      { id: 'd', createdAt: '2026-01-01T00:00:00Z', message: { role: 'assistant', content: 'done' } },
    ];
    const { session } = start({
      script: [
        // a call id that the conversation used before gets a new one
        [...calls(['find', { text: 'x' }, 'taken']).slice(0, -1), state('renamed'), done],
        // a call written as text becomes a real call
        [piece({ content: '{"name": "find", "arguments": {"text": "z"}}' }), state('text call'), done],
        // a part of the answer could not be read
        [{ type: 'malformed', reason: 'invalid_json' }, piece({ content: 'partial' }), state('damaged'), done],
      ],
      offered: [findTool()],
      entries: used,
      choice: () => sonnet,
    });
    await session.send(input('q'));
    const written = assistantMessages(session.getSnapshot().entries).slice(2);
    expect(written).toHaveLength(3);
    for (const message of written) {
      expect(message).not.toHaveProperty('providerState');
    }
  });

  test('does not count toward the context, so a large one needs no compaction', async () => {
    const big = 's'.repeat(200_000);
    const entries: ConversationEntry[] = [
      { id: 'u', createdAt: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'q' } },
      {
        id: 'a',
        createdAt: '2026-01-01T00:00:00Z',
        provider: 'anthropic',
        model: 'claude-fixture',
        message: { role: 'assistant', content: 'a', providerState: big },
      },
    ];
    const { session, requests, notices } = start({
      script: [says('b')],
      entries,
      contextTokens: 5000,
      choice: () => sonnet,
    });
    expect(session.getSnapshot().context.usedTokens).toBeLessThan(100);
    await session.send(input('next'));
    expect(notices()).not.toContain('compacted');
    expect(assistantMessages(requests[0].messages)[0]).toHaveProperty('providerState', big);
    expect(session.getSnapshot().error).toBeUndefined();
  });

  test('leaves with the answers that a summary replaces', async () => {
    const entries: ConversationEntry[] = Array.from({ length: 12 }, (_, i) => ({
      id: `e${i}`,
      createdAt: '2026-01-01T00:00:00Z',
      ...sonnet,
      message:
        i % 2 === 0
          ? { role: 'user', content: 'q'.repeat(1500) }
          : { role: 'assistant', content: 'a'.repeat(1500), providerState: `old-${i}` },
    }));
    const { session, requests } = start({
      script: [says('summary'), says('answer')],
      entries,
      contextTokens: 5000,
      choice: () => sonnet,
    });
    await session.send(input('go on'));
    // the answers that stay were written after the turns that the summary now replaces
    const sent = assistantMessages(requests[1].messages).flatMap(({ providerState }) => providerState ?? []);
    expect(sent).toEqual([]);
    expect(JSON.stringify(requests[0])).not.toContain('old-');
  });

  test('goes back on an answer written after the summary of its turn', async () => {
    const entries: ConversationEntry[] = Array.from({ length: 12 }, (_, i) => ({
      id: `e${i}`,
      createdAt: '2026-01-01T00:00:00Z',
      ...sonnet,
      message:
        i % 2 === 0
          ? { role: 'user', content: 'q'.repeat(1500) }
          : { role: 'assistant', content: 'a'.repeat(1500), providerState: `old-${i}` },
    }));
    const { session, requests } = start({
      script: [says('summary'), [...calls(['find', { text: 'x' }, 'c1']).slice(0, -1), state('S1'), done], says('end')],
      offered: [findTool()],
      entries,
      contextTokens: 5000,
      choice: () => sonnet,
    });
    await session.send(input('go on'));
    expect(requests).toHaveLength(3);
    const sent = assistantMessages(requests[2].messages).flatMap(({ providerState }) => providerState ?? []);
    expect(sent).toEqual(['S1']);
  });

  test('leaves the answers after a tool result that goes out shortened', async () => {
    const at = '2026-01-01T00:00:00Z';
    const entries: ConversationEntry[] = [
      { id: 'u0', createdAt: at, message: { role: 'user', content: 'q0' } },
      { id: 'a0', createdAt: at, ...sonnet, message: { role: 'assistant', content: 'before', providerState: 'kept' } },
      { id: 'u1', createdAt: at, message: { role: 'user', content: 'q1' } },
      {
        id: 'c1',
        createdAt: at,
        ...sonnet,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call1', type: 'function', function: { name: 'find', arguments: '{"text":"a"}' } }],
          providerState: 'call',
        },
      },
      { id: 'r1', createdAt: at, message: { role: 'tool', tool_call_id: 'call1', content: 'r'.repeat(12_000) } },
      {
        id: 'a1',
        createdAt: at,
        ...sonnet,
        message: { role: 'assistant', content: 'after', providerState: 'dropped' },
      },
    ];
    const { session, requests } = start({ script: [says('x')], entries, contextTokens: 5000, choice: () => sonnet });
    await session.send(input('go on'));
    const sent = assistantMessages(requests[0].messages).map(({ providerState }) => providerState);
    expect(sent).toEqual(['kept', 'call', undefined]);
  });
});
