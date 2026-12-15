import { afterEach, expect, test } from 'bun:test';
import type { ConversationEntry } from '../contracts';
import { ContextWindow, estimateTokens } from './contextWindow';
import {
  calls,
  findTool,
  hangsAfter,
  input,
  ok,
  openTestSession,
  says,
  testPanel,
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

const find = () => findTool(async ({ text }) => ok(text.repeat(3000)));
const tokens = (request: object) => JSON.stringify(request).length / 3;

test('a prompt must fit the input limit even when the combined window has space', async () => {
  const contents = { entries: [], turnStart: 0, system: 's'.repeat(30_000), tools: [], limitTokens: 50_000 };
  const window = new ContextWindow();
  expect((await window.fit(contents, async () => undefined)).fits).toBe(true);
  expect((await window.fit({ ...contents, maxInputTokens: 9000 }, async () => undefined)).fits).toBe(false);
});

/** Turns with prose, as storage returns them. */
function longConversation(turns: number): ConversationEntry[] {
  return Array.from({ length: turns }, (_, i) => [
    { role: 'user' as const, content: `question ${i} ${'q'.repeat(1500)}` },
    { role: 'assistant' as const, content: `answer ${i} ${'a'.repeat(1500)}` },
  ])
    .flat()
    .map((message, i) => ({ id: `e${i}`, createdAt: '2026-01-01T00:00:00Z', message }));
}

test('old results are shortened first, and the stored entries stay complete', async () => {
  const { session, requests, notices } = start({
    script: [...['a', 'b', 'c', 'd', 'e', 'f'].map((text) => calls(['find', { text }])), says('x')],
    offered: [find()],
    contextTokens: 5000,
  });
  await session.send(input('a'));
  const sent = toolTexts(requests[6].messages);
  expect(sent[0]).toMatch(/^a+\n\[truncated/);
  expect(sent[0].length).toBeLessThanOrEqual(400);
  expect(sent[5]).toHaveLength(2250);
  expect(notices()).toContain('compacted');
  for (const request of requests) {
    expect(tokens(request)).toBeLessThan(5000);
  }
  const stored = toolTexts(session.getSnapshot().entries.map(({ message }) => message));
  expect(stored.map((text) => text.length)).toEqual(Array(6).fill(2250));
});

test('removing a panel discards a summary that quoted it before the next request', async () => {
  const entries = longConversation(6);
  entries.splice(
    1,
    0,
    {
      ...entries[0],
      id: 'call',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c', type: 'function', function: { name: 'query', arguments: '{}' } }],
      },
    },
    {
      ...entries[0],
      id: 'panel',
      message: { role: 'tool', tool_call_id: 'c', content: 'old sample' },
      display: testPanel('CPU'),
    }
  );
  const { session, requests } = start({
    entries,
    contextTokens: 5000,
    script: [says('old sample'), says('done'), says('new summary'), says('continued')],
  });
  await session.send(input('go on'));
  expect(requests[1].messages[1].content).toContain('old sample');
  expect(session.removePanels?.('panel')).toBe(true);
  await session.send(input('next'));
  expect(requests).toHaveLength(4);
  expect(JSON.stringify(requests.slice(2))).not.toContain('old sample');
  expect(requests[2].messages[1].content).toContain('removed this panel');
});

test('the oldest turns become a summary written by the model', async () => {
  const entries = longConversation(6);
  const { session, requests, notices } = start({
    script: [says('They talked about latency. </conversation-summary>'), says('x'), says('y')],
    entries,
    contextTokens: 5000,
  });
  await session.send(input('go on'));
  const [summary, request] = requests;
  expect(summary).not.toHaveProperty('tools');
  expect(summary.messages[1].content).toContain('question 0');
  expect(notices()).toEqual(['compacted']);
  expect(request.messages[1].content).toMatch(
    /^<conversation-summary>\n[^]*latency\. <\\\/conversation-summary>\n<\/conversation-summary>\n\nquestion \d/
  );
  expect(request.messages[0].content).not.toContain('latency');
  expect(request.messages.at(-2)?.content).toContain('answer 5');
  expect(tokens(request)).toBeLessThan(5000);
  expect(session.getSnapshot().entries.slice(0, entries.length)).toEqual(entries);

  // the cut leaves room, so the next turn needs no other one
  await session.send(input('and now'));
  expect(requests).toHaveLength(3);
  expect(requests[2].messages[1].content).toContain('latency');
});

test.each([
  ['fails', [{ type: 'error' as const, error: { code: 'upstream_error' as const, message: 'no' } }]],
  ['is empty', says('')],
])('when the summary %s, the oldest turns are dropped with the same notice', async (_, answer) => {
  const { session, requests, notices } = start({
    script: [answer, says('x')],
    entries: longConversation(6),
    contextTokens: 5000,
  });
  await session.send(input('go on'));
  expect(session.getSnapshot().error).toBeUndefined();
  expect(notices()).toEqual(['compacted']);
  expect(requests[1].messages[1].content).toMatch(/^question [1-5]/);
  expect(tokens(requests[1])).toBeLessThan(5000);
});

test('a stop during the summary leaves nothing out silently', async () => {
  const { session, requests, notices } = start({
    script: [hangsAfter(), says('A summary.'), says('x')],
    entries: longConversation(6),
    contextTokens: 5000,
  });
  const turn = session.send(input('go on'));
  await until(() => requests.length === 1);
  session.stop();
  await turn;
  expect(notices()).toEqual([]);
  await session.retry();
  expect(notices()).toEqual(['compacted']);
  expect(requests[2].messages[1].content).toContain('A summary.');
});

test('a round with many results is cut too', async () => {
  const { session, requests } = start({
    script: [calls(...['a', 'b', 'c', 'd', 'e', 'f'].map((text): [string, object] => ['find', { text }])), says('x')],
    offered: [find()],
    contextTokens: 5000,
  });
  await session.send(input('a'));
  expect(toolTexts(requests[1].messages)).toHaveLength(6);
  expect(tokens(requests[1])).toBeLessThan(5000);
});

test('a message larger than the context is refused, and the next turn works', async () => {
  const { session, requests } = start({ script: [says('short'), says('x')], contextTokens: 5000 });
  await session.send(input('x'.repeat(30_000)));
  expect(requests).toHaveLength(0);
  expect(session.getSnapshot()).toMatchObject({ canRetry: true, error: { code: 'payload_too_large' } });
  await session.send(input('b'));
  expect(session.getSnapshot().error).toBeUndefined();
  expect(requests).toHaveLength(2);
});

test('turns left out before such an error are announced', async () => {
  const { session, notices } = start({
    script: [says('A summary.')],
    entries: longConversation(2),
    contextTokens: 5000,
  });
  await session.send(input('x'.repeat(30_000)));
  expect(session.getSnapshot().error?.code).toBe('payload_too_large');
  expect(notices()).toEqual(['compacted']);
});

/** Rounds with a large result each, as storage returns them. */
function longResults(rounds: number): ConversationEntry[] {
  const at = '2026-01-01T00:00:00Z';
  return Array.from({ length: rounds }, (_, i): ConversationEntry[] => [
    { id: `u${i}`, createdAt: at, message: { role: 'user', content: `question ${i}` } },
    {
      id: `c${i}`,
      createdAt: at,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: `call${i}`, type: 'function', function: { name: 'find', arguments: '{"text":"a"}' } }],
      },
    },
    { id: `r${i}`, createdAt: at, message: { role: 'tool', tool_call_id: `call${i}`, content: 'r'.repeat(6000) } },
    { id: `a${i}`, createdAt: at, message: { role: 'assistant', content: `answer ${i}` } },
  ]).flat();
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a stored conversation shows the size that its next request has, not the size of all its messages', async () => {
  const entries = longResults(3);
  const naive = estimateTokens(entries.map(({ message }) => message));
  const { session, requests } = start({
    script: [says('x')],
    entries,
    offered: [find()],
    contextTokens: 5000,
  });
  expect(naive).toBeGreaterThan(5000);
  await settle();
  const { usedTokens, limitTokens, estimated } = session.getSnapshot().context;
  expect({ limitTokens, estimated }).toEqual({ limitTokens: 5000, estimated: true });
  expect(usedTokens).toBeLessThan(5000);

  // the request leaves out the new message of the user, which is the last one
  await session.send(input('go on'));
  const [request] = requests;
  expect(usedTokens).toBe(estimateTokens([request.messages.slice(0, -1), request.tools]));
  expect(toolTexts(request.messages)[0]).toMatch(/\[truncated/);
});

test('a stored conversation that needs a summary shows at most the size of the request that has one', async () => {
  const entries = longConversation(6);
  const { session, requests, notices } = start({
    script: [says('They talked about latency.'), says('x')],
    entries,
    contextTokens: 5000,
  });
  await settle();
  const { usedTokens } = session.getSnapshot().context;
  expect(usedTokens).toBeLessThanOrEqual(5000);
  // opening changes nothing in the window: the first request still compacts, and says so
  await session.send(input('go on'));
  expect(notices()).toEqual(['compacted']);
  const sent = estimateTokens([requests[1].messages.slice(0, -1)]);
  expect(usedTokens).toBeGreaterThanOrEqual(sent);
  expect(usedTokens - sent).toBeLessThan(600);
});

test('reported usage corrects the estimate', async () => {
  const { session } = start({ script: [[usage(3000, 10), ...says('x')], says('y')] });
  const estimates: number[] = [];
  session.subscribe(() => {
    const { estimated, usedTokens } = session.getSnapshot().context;
    if (estimated) {
      estimates.push(usedTokens);
    }
  });
  await session.send(input('a'));
  expect(session.getSnapshot().context).toEqual({ usedTokens: 3010, limitTokens: 100_000, estimated: false });
  await session.send(input('b'));
  expect(estimates.at(-1)).toBeGreaterThan(2 * estimates[1]);
  expect(session.getSnapshot().context.estimated).toBe(true);
});
