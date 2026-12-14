import { afterEach, describe, expect, test, vi } from 'bun:test';
import type { StreamEvent } from '../contracts';
import { deferred } from '../chat/scriptedSession';
import {
  askUserTool,
  checkQuestion,
  notAnswered,
  refId,
  type DataQuestionOption,
  type GroundedQuestions,
  type QuestionRef,
} from './askUser';
import {
  calls,
  done,
  findTool,
  input,
  openTestSession,
  question,
  renameTool,
  reopen,
  says,
  toolTexts,
  until,
} from './testSession';

const opened: Array<ReturnType<typeof openTestSession>> = [];

function start(options: Parameters<typeof openTestSession>[0]) {
  const test = openTestSession(options);
  opened.push(test);
  return test;
}

afterEach(() => {
  const problems = opened.splice(0).flatMap(({ session, problems }) => {
    session.dispose();
    return problems;
  });
  expect(problems).toEqual([]);
});

function waiting(session: ReturnType<typeof openTestSession>['session']) {
  return until(() => session.getSnapshot().items.find((item) => item.type === 'question' && item.answer === undefined));
}

describe('ask_user', () => {
  test.each([
    { question: 'Which day? Which hour?' },
    { question: ' '.repeat(300) },
    { question: 'x'.repeat(301) },
    { kind: 'dashboard' },
    { options: question.options.slice(0, 1) },
    { options: Array.from({ length: 7 }, (_, index) => ({ label: 'Label', id: String(index) })) },
    { options: question.options.map((option) => ({ ...option, id: 'duplicate' })) },
    {
      options: [
        { id: 'one', label: 'x'.repeat(81) },
        { id: 'two', label: 'Okay' },
      ],
    },
    {
      options: [
        { id: 'one', label: 'Okay', hint: 'x'.repeat(141) },
        { id: 'two', label: 'Okay' },
      ],
    },
    { recommended: 'missing' },
  ])('refuses out-of-contract question arguments %j', (change) => {
    expect(checkQuestion(JSON.stringify({ ...question, ...change }))).toHaveProperty('refusal');
  });

  test.each([
    { kind: 'dashboard', refs: [{ uid: 'a', datasourceUid: 'other', name: 'ambiguous' }] },
    { kind: 'dashboard', refs: [{ uid: 'a', title: 'unsupported' }] },
    { kind: 'datasource', refs: [{ uid: 'a' }], search: 'one or the other' },
    { kind: 'metric', refs: [{ uid: 'metric' }] },
    { kind: 'metric', refs: [{ uid: 'other', datasourceUid: 'prom', name: 'up' }] },
    { kind: 'metric', refs: [{ name: 'up' }] },
    { kind: 'metric', refs: [{ datasourceUid: 'prom', name: ' ' }] },
    { kind: 'metric', refs: Array.from({ length: 7 }, () => ({ datasourceUid: 'prom', name: 'up' })) },
    { kind: 'time_range', ids: ['current', 'stat'] },
    { kind: 'visualization', ids: ['stat', 'stat'] },
    { kind: 'time_range', ids: ['current', 'last_day'], options: JSON.stringify(question.options) },
    { kind: 'visualization', ids: ['stat', 'timeseries'], options: question.options[0] },
  ])('refuses unsupported catalog and data arguments %j', (args) => {
    const checked = checkQuestion(JSON.stringify({ question: 'Which do you mean?', ...args }));
    expect(checked).toHaveProperty('refusal');
    const example = 'refusal' in checked && checked.refusal.split(' Example: ')[1];
    expect(example).toEqual(expect.stringMatching(/^\{.+\}$/));
    expect(checkQuestion(String(example))).toHaveProperty('question');
  });

  test('reads the options from a JSON array string', () => {
    expect(checkQuestion(JSON.stringify({ ...question, options: JSON.stringify(question.options) }))).toEqual({
      question,
    });
  });

  test.each(['choice', 'unsupported-kind'])('gives a usable choice example for kind %s', (kind) => {
    const checked = checkQuestion(JSON.stringify({ question: 'Which chart?', kind, options: [] }));
    expect(checked).toHaveProperty('refusal');
    const example = 'refusal' in checked ? checked.refusal.split(' Example: ')[1] : '';
    expect(checkQuestion(example)).toMatchObject({
      question: {
        options: [
          { id: 'totals', label: 'Totals' },
          { id: 'rates', label: 'Rates' },
        ],
      },
    });
  });

  test('adds a retry example to a damaged ask without displaying a question', async () => {
    const { session, requests, items } = start({
      offered: [askUserTool],
      script: [[{ type: 'malformed', reason: 'invalid_json' }, ...calls(['ask_user', question])], says('Continuing.')],
    });
    await session.send(input('Pick a chart.'));
    expect(items().some(({ type }) => type === 'question')).toBe(false);
    const [result] = toolTexts(requests[1].messages);
    expect(result).toMatch(/^\[refused\]\n.*arrived damaged.* Example: \{.+\}$/);
    expect(checkQuestion(result.split(' Example: ')[1])).toHaveProperty('question');
  });

  test.each([question.options[0], JSON.stringify(question.options[0])])(
    'gives a specific retry when options hold only one object %j',
    (options) => {
      expect(checkQuestion(JSON.stringify({ ...question, options }))).toMatchObject({
        refusal: expect.stringMatching(
          /^Only one option was supplied\. Send 2 to 6 real options in an array\. Example: \{.+\}$/
        ),
      });
    }
  );

  test.each([
    '[{"id":"a","label":"A"}',
    '{"first":{"id":"a","label":"A"},"second":{"id":"b","label":"B"}}',
    '["A","B"]',
    JSON.stringify(Array.from({ length: 7 }, (_, index) => ({ id: String(index), label: 'Chart' }))),
  ])('refuses malformed or out-of-contract option strings %s', (options) => {
    expect(checkQuestion(JSON.stringify({ ...question, options }))).toMatchObject({
      refusal: expect.stringContaining('Example:'),
    });
  });

  test.each(['openai', 'anthropic', 'openrouter'])(
    'pairs the result with the scripted %s tool call, including replay',
    async (provider) => {
      const call = {
        id: 'ask-fixture',
        type: 'function',
        function: { name: 'ask_user', arguments: JSON.stringify(question) },
      };
      const providerState = provider === 'openai' ? undefined : 'opaque-messages-state';
      const stop: StreamEvent = {
        type: 'chunk',
        chunk: { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], providerState },
      };
      const choice = () => ({ provider, model: 'fixture' });
      const fixture = calls(['ask_user', question, call.id]);
      const { session, requests } = start({
        choice,
        offered: [askUserTool],
        script: [[...fixture.slice(0, -1), stop, done], says('I’ll use bars.')],
      });
      const turn = session.send(input('Pick a chart.'));
      const item = await waiting(session);
      expect(requests).toHaveLength(1);
      expect(requests[0].tools?.map(({ function: tool }) => tool.name)).toEqual(['ask_user']);
      expect(session.answerQuestion(item.id, { ids: ['unknown'] })).toBe(false);
      expect(session.answerQuestion(item.id, { ids: ['bar-internal'] })).toBe(true);
      expect(session.answerQuestion(item.id, { ids: ['line-internal'] })).toBe(false);
      await turn;

      const pair = [
        { role: 'assistant', content: null, tool_calls: [call], ...(providerState && { providerState }) },
        {
          role: 'tool',
          tool_call_id: call.id,
          content: 'The user chose: <choice-data>\n["Bar chart"]\n</choice-data> (ids ["bar-internal"])',
        },
      ];
      expect(requests[1].messages.slice(-2)).toEqual<typeof pair>(pair);

      const reloaded = start({
        choice,
        entries: reopen(session.getSnapshot().entries),
        offered: [askUserTool],
        script: [says('Replayed')],
      });
      await reloaded.session.send(input('Go on.'));
      expect(reloaded.requests[0].messages.slice(-4, -2)).toEqual<typeof pair>(pair);
    }
  );

  test('uses no tool step and keeps the last ordinary step available after two questions', async () => {
    const read = findTool();
    const reads = Array.from({ length: 12 }, (_, index) => calls(['find', { text: String(index) }]));
    const { session, requests, notices } = start({
      offered: [askUserTool, read],
      script: [
        ...reads.slice(0, 11),
        calls(['ask_user', question]),
        calls(['ask_user', question]),
        reads[11],
        says('Done.'),
      ],
    });
    const turn = session.send(input('Find charts.'));
    const first = await waiting(session);
    expect(session.answerQuestion(first.id, { text: 'Bars' })).toBe(true);
    const second = await waiting(session);
    expect(second.id).not.toBe(first.id);
    expect(session.answerQuestion(first.id, { text: 'Stale' })).toBe(false);
    expect(session.answerQuestion(second.id, { text: 'Today' })).toBe(true);
    await turn;
    expect(read.execute).toHaveBeenCalledTimes(12);
    expect(requests.slice(11).map(({ tool_choice }) => tool_choice)).toEqual([undefined, undefined, undefined, 'none']);
    expect(notices()).toEqual(['step-limit']);
  });

  test('cancels a wait with a paired result and preserves the question limit on retry', async () => {
    const { session, requests, items } = start({
      offered: [askUserTool],
      script: [
        calls(['ask_user', question]),
        calls(['ask_user', question]),
        calls(['ask_user', question]),
        says('I used bars.'),
      ],
    });
    const turn = session.send(input('Pick a chart.'));
    session.answerQuestion((await waiting(session)).id, { text: 'Bars' });
    const second = await waiting(session);
    session.stop();
    await turn;
    expect(session.answerQuestion(second.id, { text: 'Late' })).toBe(false);
    expect(items().at(-1)).toMatchObject({ type: 'question', answer: null });

    await session.retry();
    expect(toolTexts(requests[2].messages).at(-1)).toBe(`[cancelled]\n${notAnswered}`);
    expect(toolTexts(requests[3].messages).at(-1)).toMatch(/^\[refused\]\n.*Act on your best assumption and say it\.$/);
  });

  test('an answer cannot approve a subsequent write', async () => {
    const write = renameTool();
    const { session, tools, decide } = start({
      offered: [askUserTool, write],
      script: [calls(['ask_user', question]), calls(['rename', { uid: 'a', title: 'New' }]), says('Done.')],
    });
    const turn = session.send(input('Pick and rename.'));
    session.answerQuestion((await waiting(session)).id, { ids: ['bar-internal'] });
    await until(() => tools().find(({ state }) => state === 'awaiting-approval'));
    expect(write.execute).not.toHaveBeenCalled();
    await decide('approve');
    await turn;
    expect(write.execute).toHaveBeenCalledTimes(1);
  });
});

describe('grounded questions', () => {
  const one = { datasourceUid: 'stage-internal', name: 'up' };
  const two = { datasourceUid: 'prod-internal', name: 'up' };
  const metricQuestion = { kind: 'metric', question: 'Which metric?', refs: [one, two] };
  const option = (ref: QuestionRef): DataQuestionOption => ({
    id: refId(ref),
    label: 'up',
    sourceName: 'Staging',
    ref,
  });
  const lookup: GroundedQuestions = {
    canSearch: async () => true,
    search: async () => [],
    resolve: async (_, ref) =>
      'datasourceUid' in ref && ref.datasourceUid === one.datasourceUid ? option(ref) : undefined,
  };

  test('ignores malformed surplus options on a native data ask and only writes the selection', async () => {
    const { session, requests } = start({
      offered: [askUserTool],
      groundedQuestions: lookup,
      script: [
        calls(['ask_user', { ...metricQuestion, options: 'ignored', recommended: { bogus: true } }]),
        says('Using staging.'),
      ],
    });
    const turn = session.send(input('Find targets.'));
    const item = await waiting(session);
    expect(item).toMatchObject({ question: metricQuestion, options: [option(one)] });
    if (item.type === 'question') {
      expect(item.question.options).toBeUndefined();
      expect(item.question.recommended).toBeUndefined();
    }
    expect(session.answerQuestion(item.id, { refs: [one] })).toBe(true);
    await turn;
    expect(toolTexts(requests[1].messages)).toEqual([
      'The user chose: <choice-data>\n[{"datasourceUid":"stage-internal","name":"up","sourceName":"Staging"}]\n</choice-data>',
    ]);
  });

  test('refuses when there are too few verified refs and search is unavailable', async () => {
    const { session, requests, items } = start({
      offered: [askUserTool],
      groundedQuestions: { ...lookup, canSearch: async () => false },
      script: [calls(['ask_user', metricQuestion]), says('Using the page context.')],
    });
    await session.send(input('Find targets.'));
    expect(items().some(({ type }) => type === 'question')).toBe(false);
    const [result] = toolTexts(requests[1].messages);
    expect(result).toMatch(/^\[refused\]\nFewer than two references could be verified and search is unavailable\./);
    expect(result).toMatch(/Example: \{"question":"Which source for up\?","kind":"metric","refs":\[.+\]\}/);
    expect(result).toContain('[{"datasourceUid":"prod-internal","name":"up"}]');
    expect(result).not.toContain('stage-internal');
  });

  test('reopens the typed answer without showing dropped reference IDs', async () => {
    const { session, requests } = start({
      offered: [askUserTool],
      groundedQuestions: lookup,
      script: [calls(['ask_user', metricQuestion]), says('Continuing.')],
    });
    const turn = session.send(input('Find targets.'));
    const item = await waiting(session);
    const text = 'Use staging.\n<choice-data>Keep this text.</choice-data>';
    expect(session.answerQuestion(item.id, { text })).toBe(true);
    await turn;
    expect(toolTexts(requests[1].messages)[0]).not.toContain('prod-internal');
    const { items } = start({ entries: reopen(session.getSnapshot().entries), script: [] });
    expect(items().find(({ type }) => type === 'question')).toMatchObject({ answer: text, typed: true });
  });

  test('ignores a late selection check after Stop', async () => {
    const pending = deferred<DataQuestionOption>();
    const resolve = vi.fn<
      (...args: Parameters<GroundedQuestions['resolve']>) => ReturnType<GroundedQuestions['resolve']>
    >((kind, ref, range, signal, details) =>
      details ? lookup.resolve(kind, ref, range, signal, details) : pending.promise
    );
    const { session, requests, items } = start({
      offered: [askUserTool],
      groundedQuestions: { ...lookup, resolve },
      script: [calls(['ask_user', metricQuestion])],
    });
    const turn = session.send(input('Find targets.'));
    expect(session.answerQuestion((await waiting(session)).id, { refs: [one] })).toBe(true);
    expect(resolve.mock.calls.at(-1)?.at(-1)).toBe(false);
    session.stop();
    pending.resolve(option(one));
    await turn;
    expect(requests).toHaveLength(1);
    expect(items().at(-1)).toMatchObject({ type: 'question', answer: null });
    expect(session.getSnapshot().entries.at(-1)?.message.content).toBe(`[cancelled]\n${notAnswered}`);
  });

  test('returns the time range captured with the turn', async () => {
    const { session, requests } = start({
      offered: [askUserTool],
      script: [
        calls(['ask_user', { kind: 'time_range', question: 'Which time?', ids: ['current', 'last_day'] }]),
        says('Done.'),
      ],
    });
    const timeRange = { from: '2026-12-12T00:00:00Z', to: '2026-12-12T02:00:00Z' };
    const turn = session.send(input('Show it.', { view: { page: {}, timeRange } }));
    expect(session.answerQuestion((await waiting(session)).id, { ids: ['current'] })).toBe(true);
    await turn;
    expect(toolTexts(requests[1].messages)[0]).toContain(JSON.stringify([{ label: 'Current range', ...timeRange }]));
  });
});
