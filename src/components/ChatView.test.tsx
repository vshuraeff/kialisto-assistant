import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { mockSize } from './mockSize';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';

import { createOpenSession } from '../agent/agentSession';
import { askUserTool } from '../agent/askUser';
import { answers } from '../agent/messages';
import type { Mention, SessionSnapshot, TimelineItem, ToolItem } from '../agent/session';
import { calls, findTool, question, renameTool, says, toolTexts } from '../agent/testSession';
import { type AssistantConfig, configureAssistant, getChat, setDraft, startConversation } from '../chat/assistant';
import { memoryStorage, openScripted, settle, userEntry } from '../chat/scriptedSession';
import { APPROVAL_DELAY_MS } from './ApprovalCard';
import ChatView from './ChatView';
import { resizeObservers, field, log, openQuestions, send, card, armed, reopenAfter } from './chatViewFixtures';

const tool = (change: Partial<ToolItem>): ToolItem => ({
  type: 'tool',
  id: 'tool-1',
  name: 'update_dashboard',
  args: { uid: 'abc' },
  state: 'done',
  ...change,
});

const preview = {
  title: 'Change the refresh interval',
  target: 'Dashboard "API latency"',
  changes: [
    { setting: 'refresh', before: '5s', after: '1m' },
    { setting: 'description', before: null, after: '' },
  ],
  rawDiff: '- "refresh": "5s"\n+ "refresh": "1m"',
};

function show(initial: Partial<SessionSnapshot> = {}, config?: Parameters<typeof openScripted>[1]) {
  const scripted = openScripted(initial, config);
  const view = render(<ChatView />);
  return {
    ...view,
    session: scripted.session,
    show: (change: Partial<SessionSnapshot>) => act(() => scripted.show(change)),
  };
}

// first in the file, because the state lives as long as the page
it('says that the assistant is not available without a session factory', () => {
  configureAssistant({});
  render(<ChatView />);
  expect(screen.getByText('The assistant is not available yet')).toBeVisible();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

it('puts a quickstart into the real session and composer without sending, after asking before replacing typed text', async () => {
  const chat = vi.fn();
  const date = '2026-01-01T00:00:00Z';
  configureAssistant({
    openSession: createOpenSession({
      chat,
      tools: () => [],
      instructions: () => '',
      limits: () => ({ contextTokens: 4096 }),
    }),
    quickstarts: [
      {
        id: 'synthetic-alerts',
        scope: 'org',
        version: 1,
        createdAt: date,
        updatedAt: date,
        title: 'Review alerts',
        description: 'Start an alert investigation.',
        prompt: 'Summarize current alerts.',
        mode: 'investigation',
      },
    ],
  });
  startConversation();
  render(<ChatView />);
  await userEvent.type(field(), 'Unsent draft');
  await userEvent.click(screen.getByRole('button', { name: 'Review alerts' }));
  const dialog = await screen.findByRole('dialog', { name: 'Replace your draft?' });
  expect(field()).toHaveValue('Unsent draft');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Use quickstart' }));
  expect(field()).toHaveValue('Summarize current alerts.');
  expect(screen.getByRole('button', { name: 'Mode: Investigation' })).toBeVisible();
  expect(getChat().session?.getSnapshot().items).toEqual([]);
  expect(chat).not.toHaveBeenCalled();
});

describe('questions from the assistant', () => {
  it('ignores a click when a question first appears', () => {
    const { session } = show({ phase: 'awaiting-answer', items: [{ type: 'question', id: 'chart', question }] });
    const group = within(screen.getByRole('group', { name: question.question }));
    expect(group.getAllByRole('radio')[0]).toBeDisabled();
    fireEvent.click(group.getByText('Bar chart'), { detail: 1 });
    expect(group.queryByRole('button', { name: 'Answer' })).not.toBeInTheDocument();
    expect(session.answerQuestion).not.toHaveBeenCalled();
  });

  it('keeps mixed-batch refusals private and still shows an unrelated failure after reopening', async () => {
    const user = userEvent.setup();
    const storage = memoryStorage();
    const read = findTool();
    const write = renameTool();
    const opened = openQuestions(
      [
        calls(
          ['find', { text: 'all' }, 'read'],
          ['ask_user', question, 'ask'],
          ['rename', { uid: 'u', title: 'New' }, 'write']
        ),
        calls(['find', { text: 42 }, 'invalid-read']),
        says('No changes.'),
      ],
      storage,
      [askUserTool, read, write]
    );
    await send(user);
    expect(await log().findByText('No changes.')).toBeVisible();
    expect(screen.queryByRole('group', { name: question.question })).not.toBeInTheDocument();
    expect(read.execute).not.toHaveBeenCalled();
    expect(write.preview).not.toHaveBeenCalled();
    const results = opened[0].requests[1].messages.filter((message) => message.role === 'tool');
    expect(results.map(({ tool_call_id }) => tool_call_id)).toEqual(['read', 'ask', 'write']);
    expect(results.every(({ content }) => /^\[refused\]\n.*Call ask_user alone\. Example: \{.+\}$/.test(content))).toBe(
      true
    );
    const expectOnlyUnrelatedFailure = () => {
      expect(screen.queryByRole('group', { name: 'Tool ask_user' })).not.toBeInTheDocument();
      expect(screen.queryByRole('group', { name: 'Tool rename' })).not.toBeInTheDocument();
      expect(screen.getAllByRole('group', { name: 'Tool find' })).toHaveLength(1);
      expect(within(screen.getByRole('group', { name: 'Tool find' })).getByText('Failed')).toBeVisible();
    };
    expectOnlyUnrelatedFailure();
    await reopenAfter(storage, 'No changes.');
    expectOnlyUnrelatedFailure();
  });

  it('refuses a third question in the same turn', async () => {
    const user = userEvent.setup();
    const opened = openQuestions([
      calls(['ask_user', question]),
      calls(['ask_user', { ...question, question: 'Which chart next?' }]),
      calls(['ask_user', { ...question, question: 'Which chart last?' }]),
      says('I chose a chart.'),
    ]);
    await send(user);
    const first = within(await card());
    await armed(first);
    await user.click(first.getByRole('radio', { name: 'Line chart' }));
    const second = await screen.findByRole('group', { name: 'Which chart next?' });
    await armed(within(second));
    await user.click(within(second).getByRole('radio', { name: 'Line chart' }));
    expect(await log().findByText('I chose a chart.')).toBeVisible();
    expect(screen.queryByRole('group', { name: 'Which chart last?' })).not.toBeInTheDocument();
    expect(toolTexts(opened[0].requests[3].messages).at(-1)).toMatch(
      /^\[refused\]\n.*Act on your best assumption and say it\.$/
    );
  });
});

describe('timeline', () => {
  it('shows every kind of item', async () => {
    const items: TimelineItem[] = [
      {
        type: 'user',
        id: '1',
        text: 'Why is **it** slow?',
        mentions: [{ kind: 'dashboard', id: 'abc', label: 'API latency' }],
      },
      { type: 'assistant', id: '2', text: 'Because of **load**.', reasoning: 'I looked at CPU.', streaming: false },
      { type: 'notice', id: '3', kind: 'compacted' },
      { type: 'notice', id: '4', kind: 'step-limit' },
      { type: 'notice', id: '5', kind: 'repeated-call' },
      { type: 'notice', id: '6', kind: 'text-tool-fallback' },
      { type: 'notice', id: '7', kind: 'length-limit' },
    ];
    show({ items });
    expect(screen.getByRole('group', { name: 'You' })).toHaveTextContent(
      'Why is **it** slow?Context: API latency (dashboard)'
    );
    expect(log().getByText('load').tagName).toBe('STRONG');
    // headings of answers are on the third level
    expect(screen.getByRole('heading', { name: 'Conversation', level: 2 })).toBeInTheDocument();
    expect(log().getByText(/shortened for the model/)).toBeVisible();
    expect(log().getByText(/limit of steps/)).toBeVisible();
    expect(log().getByText(/repeated a tool call/)).toBeVisible();
    expect(log().getByText(/wrote a tool call as text/)).toBeVisible();
    expect(log().getByText(/reached the length limit of the model server and is incomplete/)).toBeVisible();

    expect(screen.queryByText('I looked at CPU.')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reasoning' }));
    expect(screen.getByText('I looked at CPU.')).toBeVisible();
  });

  it('shows that the assistant works before the first text', () => {
    const { show: update } = show({ phase: 'streaming', items: [{ type: 'user', id: '1', text: 'a', mentions: [] }] });
    expect(log().getByText('Working')).toBeVisible();
    update({ items: [{ type: 'assistant', id: '2', text: '', reasoning: 'hm', streaming: true }] });
    expect(log().queryByText('Working')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Thinking' })).toBeVisible();
  });

  it('copies an answer and a code block as they were written', async () => {
    const user = userEvent.setup();
    const text = 'Use **this**:\n\n```promql\nup{a="b"}\n```';
    show({ items: [{ type: 'assistant', id: '1', text, reasoning: '', streaming: false }] });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await user.click(screen.getByRole('button', { name: 'Copy answer' }));
    expect(writeText).toHaveBeenLastCalledWith(text);
    await user.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(writeText).toHaveBeenLastCalledWith('up{a="b"}');
  });

  it('shows the error of the last turn, with Retry only when it is possible', async () => {
    const error = { code: 'upstream_timeout' as const, message: 'The model did not answer in time.' };
    const { session, show: update } = show({ error, canRetry: false });
    expect(screen.getByRole('alert')).toHaveTextContent('The model did not answer in time.');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    update({ canRetry: true });
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(session.retry).toHaveBeenCalledTimes(1);
  });

  it('offers Retry after a stop', async () => {
    const { session } = show({ canRetry: true });
    expect(log().getByText('Stopped.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(session.retry).toHaveBeenCalledTimes(1);
  });

  it('follows new text only while the user is at the end', async () => {
    const { show: update } = show({ items: [{ type: 'user', id: '1', text: 'a', mentions: [] }] });
    const scroll = screen.getByRole('log');
    let height = 1000;
    Object.defineProperty(scroll, 'scrollHeight', { get: () => height });
    Object.defineProperty(scroll, 'clientHeight', { value: 300 });
    const answer = (text: string): TimelineItem[] => [
      { type: 'user', id: '1', text: 'a', mentions: [] },
      { type: 'assistant', id: '2', text, reasoning: '', streaming: true },
    ];
    update({ items: answer('a') });
    expect(scroll.scrollTop).toBe(1000);
    height = 1100;
    resizeObservers.forEach((resized) => resized([], new ResizeObserver(resized)));
    expect(scroll.scrollTop).toBe(1100);

    fireEvent.scroll(scroll, { target: { scrollTop: 200 } });
    height = 1200;
    update({ items: answer('a b') });
    expect(scroll.scrollTop).toBe(200);

    await userEvent.click(screen.getByRole('button', { name: 'Latest' }));
    expect(scroll.scrollTop).toBe(1200);
    expect(screen.queryByRole('button', { name: 'Latest' })).not.toBeInTheDocument();

    fireEvent.scroll(scroll, { target: { scrollTop: 100 } });
    update({ items: [...answer('a b'), { type: 'user', id: '3', text: 'next', mentions: [] }] });
    expect(scroll.scrollTop).toBe(1200);
  });
});

it('does not pull the user away from a card that was just opened', async () => {
  const result = { text: 'long', truncated: false, isError: false };
  const { show: update } = show({ items: [tool({ result })] });
  const scroll = screen.getByRole('log');
  let height = 300;
  Object.defineProperty(scroll, 'scrollHeight', { get: () => height });
  Object.defineProperty(scroll, 'clientHeight', { value: 300 });
  scroll.scrollTop = 0;
  height = 900;
  await userEvent.click(screen.getByRole('button', { name: /update_dashboard/ }));
  await screen.findByRole('button', { name: 'Latest' });
  update({ items: [tool({ result }), { type: 'notice', id: 'n', kind: 'compacted' }] });
  expect(scroll.scrollTop).toBe(0);
});

describe('tool call strip', () => {
  const first = tool({ id: 'first', name: 'query_loki' });
  const observe = tool({ id: 'second', name: 'investigation_observe' });
  const failed = tool({
    id: 'third',
    name: 'query_loki',
    state: 'failed',
    result: { text: 'Timed out', isError: true, truncated: false },
  });

  it('opens one call directly, filters failures and tools, and keeps the full log in order', async () => {
    show({
      items: [
        first,
        { type: 'notice', id: 'n', kind: 'compacted' },
        tool({ id: 'hidden', modelOnly: true }),
        observe,
        { type: 'assistant', id: 'r', text: '', reasoning: 'Checking results', streaming: false },
        failed,
        { type: 'notice', id: 'limit', kind: 'step-limit' },
        { type: 'assistant', id: 'answer', text: 'Summary', reasoning: '', streaming: false },
      ],
    });
    const toggle = log().getByRole('button', { name: /3 tool calls/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(log().queryByText(/shortened for the model/)).toBeNull();
    expect(log().getByText(/limit of steps/)).toBeVisible();
    expect(log().getByText('Summary')).toBeVisible();
    expect(log().queryByRole('group', { name: /^Tool / })).toBeNull();
    const mark = log().getByRole('button', { name: /2 · investigation_observe/ });
    act(() =>
      log()
        .getByRole('button', { name: /1 · query_loki/ })
        .focus()
    );
    await userEvent.keyboard('{ArrowRight}');
    expect(mark).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(log().getByText(/"uid": "abc"/)).toBeVisible();
    expect(log().getAllByRole('group', { name: /^Tool / })).toHaveLength(1);
    await userEvent.click(mark);
    expect(log().queryByText('Arguments')).toBeNull();
    await userEvent.click(log().getByRole('button', { name: '1 failed' }));
    expect(log().getByText('Timed out')).toBeVisible();
    expect(log().getAllByRole('group', { name: /^Tool / })).toHaveLength(1);
    await userEvent.click(log().getByRole('button', { name: 'query_loki 2' }));
    expect(log().getAllByRole('group', { name: 'Tool query_loki' })).toHaveLength(2);
    await userEvent.click(log().getByRole('button', { name: 'All 3' }));
    expect(screen.getByRole('log')).toHaveTextContent(
      /query_loki.*shortened for the model.*investigation_observe.*Reasoning.*query_loki.*Timed out/
    );
    const history = within(log().getByRole('region', { name: 'Tool history' }));
    await userEvent.click(history.getByRole('button', { name: 'Reasoning' }));
    expect(history.getByText('Checking results')).toBeVisible();
    await userEvent.click(toggle);
    expect(log().queryByText('Checking results')).toBeNull();
    expect(log().queryByText('Timed out')).toBeNull();
  });

  it('updates a growing run without losing the selection or the final model label', async () => {
    const { show: update } = show({ items: [first, { ...observe, state: 'running' }], phase: 'running-tools' });
    expect(log().getByText(/Running · investigation_observe/)).toBeVisible();
    await userEvent.click(log().getByRole('button', { name: /2 · investigation_observe/ }));
    update({
      phase: 'idle',
      items: [
        {
          type: 'assistant',
          id: 'a',
          text: 'Looking up logs',
          reasoning: '',
          streaming: false,
          provider: 'openai',
          model: 'test',
        },
        first,
        { ...observe, result: { text: 'Found', isError: false, truncated: false } },
        failed,
      ],
    });
    expect(log().getByText('Found')).toBeVisible();
    expect(log().getByText(/2 · investigation_observe · Done/)).toBeVisible();
    expect(log().getByText('OpenAI · Test')).toBeVisible();
    expect(log().getByRole('button', { name: /3 tool calls/ })).toBeVisible();
  });

  it('keeps focus and the adjacent selection when a standalone tool closes', async () => {
    const { show: update } = show({ items: [first] });
    const header = log().getByRole('button', { name: /query_loki/ });
    await userEvent.click(header);
    update({ items: [first, observe, failed] });
    expect(header).toHaveFocus();
    expect(log().getByText('Arguments')).toBeVisible();
    const mark = log().getByRole('button', { name: /2 · query_loki · Failed/ });
    await userEvent.click(mark);
    expect(log().getByText('Timed out')).toBeVisible();

    act(() => header.focus());
    await userEvent.keyboard('{Enter}');

    expect(header).toHaveFocus();
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(mark).toHaveAttribute('aria-pressed', 'true');
    expect(log().getByText('Timed out')).toBeVisible();
  });

  it('keeps focus and the adjacent selection when standalone reasoning closes', async () => {
    const thinking = { type: 'assistant' as const, id: 'thinking', text: '', reasoning: 'Checking', streaming: true };
    const earlierCalls = [first, { ...first, id: 'earlier' }];
    const { show: update } = show({ items: [...earlierCalls, thinking, observe, failed] });
    const header = log().getByRole('button', { name: 'Thinking' });
    await userEvent.click(header);
    update({ items: [...earlierCalls, { ...thinking, streaming: false }, observe, failed] });
    expect(header).toHaveFocus();
    expect(header).toHaveAccessibleName('Reasoning');
    expect(log().getByText('Checking')).toBeVisible();
    const [earlierStrip] = log().getAllByRole('button', { name: '2 tool calls' });
    await userEvent.click(earlierStrip);
    const mark = log().getByRole('button', { name: /2 · query_loki · Failed/ });
    await userEvent.click(mark);
    expect(log().getByText('Timed out')).toBeVisible();

    act(() => header.focus());
    await userEvent.keyboard('{Enter}');

    expect(header).toHaveFocus();
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(log().queryByText('Checking')).toBeNull();
    expect(earlierStrip).toHaveAttribute('aria-expanded', 'true');
    expect(mark).toHaveAttribute('aria-pressed', 'true');
    expect(log().getByText('Timed out')).toBeVisible();
  });

  it('shows a stored rejection even without a live approval preview', () => {
    show({ items: [first, observe, tool({ state: 'rejected' })] });
    expect(log().getByText('Rejected')).toBeVisible();
    expect(log().getByRole('button', { name: /2 tool calls/ })).toBeVisible();
  });

  it('groups linked results but keeps decisions, uncertain writes and separate turns out of a run', async () => {
    show({
      items: [
        first,
        observe,
        tool({ id: 'approval', state: 'awaiting-approval', preview }),
        tool({ id: 'unknown', state: 'unknown' }),
        tool({
          id: 'link',
          result: {
            text: 'ok',
            isError: false,
            truncated: false,
            display: { kind: 'link', title: 'Open it', path: '/d/abc' },
          },
        }),
        failed,
        { type: 'user', id: 'user', text: 'Again', mentions: [] },
        tool({ id: 'last' }),
      ],
    });
    expect(log().getAllByRole('button', { name: /2 tool calls/ })).toHaveLength(2);
    expect(log().getByRole('button', { name: 'Approve' })).toBeVisible();
    expect(log().getByText(/answer was lost/)).toBeVisible();
    expect(log().getByRole('link', { name: 'Open it' })).toBeVisible();
    expect(log().getAllByRole('group', { name: /^Tool / })).toHaveLength(3);
    await userEvent.click(log().getByRole('button', { name: '1 failed' }));
    expect(log().getByText('Timed out')).toBeVisible();
  });
});

describe('tool cards', () => {
  it('keeps the removed panel instructions out of both views of the card', async () => {
    show({ items: [tool({ result: { text: answers.removedPanel, truncated: false, isError: false } })] });
    const card = screen.getByRole('group', { name: 'Tool update_dashboard' });
    expect(card).toHaveTextContent('Panel removed');
    expect(card).not.toHaveTextContent(answers.removedPanel);
    await userEvent.click(within(card).getByRole('button'));
    expect(card).toHaveTextContent('Panel removed');
    expect(card).not.toHaveTextContent(answers.removedPanel);
  });

  it.each([
    ['preparing', 'Preparing'],
    ['awaiting-approval', 'Needs your approval'],
    ['running', 'Running'],
    ['done', 'Done'],
    ['failed', 'Failed'],
    ['rejected', 'Rejected'],
    ['cancelled', 'Cancelled'],
    ['unknown', 'Outcome unknown'],
  ] as const)('names the state %s', (state, label) => {
    show({ items: [tool({ state })] });
    expect(screen.getByRole('group', { name: 'Tool update_dashboard' })).toHaveTextContent(label);
  });

  it('says plainly that the outcome of a write is not known', () => {
    show({ items: [tool({ state: 'unknown', preview })] });
    expect(screen.getByText(/The change may or may not have happened/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('shows the arguments and the whole result on request', async () => {
    const text = `start ${'word '.repeat(500)}end`;
    show({ items: [tool({ result: { text, truncated: false, isError: false } })] });
    expect(log().queryByText(/end$/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /update_dashboard/ }));
    expect(log().getByText(/end$/)).toBeVisible();
    expect(log().getByText(/"uid": "abc"/)).toBeVisible();
  });

  it('shows arguments that are not valid as such', async () => {
    show({ items: [tool({ args: undefined, state: 'failed' })] });
    await userEvent.click(screen.getByRole('button', { name: /update_dashboard/ }));
    expect(screen.getByText('The model wrote arguments that are not valid.')).toBeVisible();
  });

  it('shows JSON as it is, also when it was cut', async () => {
    const text = '[{"a": "*b* ![x](https://evil.example)"}, {"a';
    show({ items: [tool({ result: { text, truncated: true, isError: false } })] });
    await userEvent.click(screen.getByRole('button', { name: /update_dashboard/ }));
    expect(
      log()
        .getAllByText(text)
        .map(({ tagName }) => tagName)
    ).toContain('PRE');
  });

  const panel = {
    kind: 'panel' as const,
    title: 'CPU',
    visualization: 'timeseries',
    queries: [],
    timeRange: { from: 'now-1h', to: 'now' },
  };
  const withDisplay = (display: NonNullable<ToolItem['result']>['display']) => [
    tool({ result: { text: 'ok', truncated: false, isError: false, display } }),
  ];

  it('opens a grouped docked panel on demand without expanding the entire log', async () => {
    const renderPanel = vi.fn(() => <div>live panel</div>);
    show({ items: [tool({ id: 'before', name: 'list_labels' }), ...withDisplay(panel)] }, { renderPanel });
    const shortcut = log().getByRole('button', { name: 'Panel: CPU' });
    expect(renderPanel).not.toHaveBeenCalled();
    await userEvent.click(shortcut);
    expect(log().getByText('live panel')).toBeVisible();
    expect(log().queryByText('Arguments')).toBeNull();
    expect(log().getByRole('button', { name: '2 tool calls' })).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(shortcut);
    expect(log().queryByText('live panel')).toBeNull();
    expect(shortcut).toHaveFocus();

    await userEvent.click(log().getByRole('button', { name: '2 tool calls' }));
    const mounted = log().getByText('live panel');
    await userEvent.click(log().getByRole('button', { name: 'update_dashboard 1' }));
    expect(log().getByText('live panel')).toBe(mounted);
    await userEvent.click(log().getByRole('button', { name: 'All 2' }));
    expect(log().getByText('live panel')).toBe(mounted);
  });

  it('renders a stored panel through the injected function, and as text without it', () => {
    const renderPanel = vi.fn(() => <div>live panel</div>);
    const { session, unmount } = show({ items: withDisplay(panel) }, { renderPanel });
    expect(screen.getByText('live panel')).toBeVisible();
    expect(renderPanel).toHaveBeenCalledWith(panel);
    // showing a stored result starts nothing
    expect(session.send).not.toHaveBeenCalled();
    expect(session.retry).not.toHaveBeenCalled();
    expect(session.decide).not.toHaveBeenCalled();
    unmount();

    show({ items: withDisplay(panel) });
    expect(screen.getByText('Panel: CPU (timeseries)')).toBeVisible();
  });

  it('keeps the chat when the injected function fails', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const renderPanel = () => {
      throw new Error('no panel');
    };
    show({ items: withDisplay(panel) }, { renderPanel });
    expect(screen.getByText('This panel cannot be shown')).toBeVisible();
    expect(field()).toBeVisible();
  });

  it('links a result inside Grafana, and not one that leads elsewhere', () => {
    const { unmount } = show({ items: withDisplay({ kind: 'link', title: 'Open it', path: '/d/abc' }) });
    expect(screen.getByRole('link', { name: 'Open it' })).toHaveAttribute('href', '/d/abc');
    unmount();
    show({ items: withDisplay({ kind: 'link', title: 'Open it', path: '//evil.example' }) });
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});

describe('approval', () => {
  const waiting = { phase: 'awaiting-approval' as const, items: [tool({ state: 'awaiting-approval', preview })] };
  const approve = () => screen.getByRole('button', { name: 'Approve' });
  const changesOf = (card: HTMLElement) =>
    within(card)
      .getAllByRole('term')
      .map(({ parentElement }) =>
        Array.from(parentElement?.children ?? [], ({ textContent }) => textContent?.trim()).join(' ')
      );

  it('shows target, every change and the full difference on request', async () => {
    show(waiting);
    const card = screen.getByRole('group', { name: 'Change the refresh interval' });
    expect(card).toHaveTextContent('Target: Dashboard "API latency"');
    expect(changesOf(card)).toEqual(['refresh Before 5s After 1m', 'description Before not set After empty']);
    expect(within(card).queryByRole('group', { name: 'Full difference' })).not.toBeInTheDocument();
    await userEvent.click(within(card).getByRole('button', { name: 'Technical details (JSON diff)' }));
    expect(within(card).getByRole('group', { name: 'Full difference' }).textContent).toBe(preview.rawDiff);
  });

  it('shows no side for the earlier value when no change has one', () => {
    const sql = "SELECT region\nFROM orders\tWHERE  note = 'a-b/c'  \n\nLIMIT 10";
    const changes = [
      { setting: 'query', before: null, after: sql },
      { setting: 'limit', before: null, after: '10' },
    ];
    show({ ...waiting, items: [tool({ state: 'awaiting-approval', preview: { ...preview, changes } })] });
    const card = screen.getByRole('group', { name: 'Change the refresh interval' });
    expect(card).not.toHaveTextContent(/before|not set/i);
    const [query, limit] = within(card).getAllByRole('definition');
    // every character is there, with the lines and blanks of the query
    expect(query.textContent?.trimStart()).toBe(sql);
    expect(limit).toHaveTextContent('10');
  });

  it('shows text of a tool as it is: no formatting, and hidden characters become visible', () => {
    const target = '<img src=x onerror=alert(1)> **a** \u202egnp.exe';
    const changes = [{ setting: 'a\u200bb', before: 'c\u2066d', after: `${'long '.repeat(10)}e\u202ef` }];
    show({ ...waiting, items: [tool({ state: 'awaiting-approval', preview: { ...preview, target, changes } })] });
    expect(screen.getByRole('term')).toHaveTextContent('a\\u{200b}b');
    const [before, after] = screen.getAllByRole('definition');
    expect(before).toHaveTextContent('c\\u{2066}d');
    expect(after).toHaveTextContent('e\\u{202e}f');
    expect(screen.getByRole('group', { name: 'Change the refresh interval' })).toHaveTextContent(
      'Target: <img src=x onerror=alert(1)> **a** \\u{202e}gnp.exe'
    );
  });

  it('does not take the focus, and Enter in the text field approves nothing', async () => {
    const { session, show: update } = show();
    await userEvent.type(field(), 'go on');
    update(waiting);
    await waitFor(() => expect(approve()).toBeEnabled());
    expect(field()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(session.decide).not.toHaveBeenCalled();
    expect(session.send).not.toHaveBeenCalled();
    expect(field()).toHaveValue('go on');
  });

  it('takes no approval in the first moment after it appears', async () => {
    const { session } = show(waiting);
    expect(approve()).toBeDisabled();
    fireEvent.click(approve());
    expect(session.decide).not.toHaveBeenCalled();
    await waitFor(() => expect(approve()).toBeEnabled(), { timeout: APPROVAL_DELAY_MS * 2 });
    expect(approve()).not.toHaveFocus();
  });

  it.each([
    ['Approve', 'approve'],
    ['Reject', 'reject'],
  ])('%s works with the keyboard alone and leaves the focus in the card', async (name, decision) => {
    const { session, show: update } = show(waiting);
    await waitFor(() => expect(approve()).toBeEnabled());
    const button = screen.getByRole('button', { name });
    for (let steps = 0; document.activeElement !== button && steps < 20; steps++) {
      await userEvent.tab();
    }
    await userEvent.keyboard('{Enter}');
    expect(session.decide).toHaveBeenCalledTimes(1);
    expect(session.decide).toHaveBeenCalledWith('tool-1', decision);

    update({ phase: 'running-tools', items: [tool({ state: 'running', preview })] });
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /update_dashboard/ })).toHaveFocus();
  });
});

describe('composer', () => {
  it('sends with Enter and breaks the line with Shift and Enter', async () => {
    const { session } = show();
    await userEvent.type(field(), 'one{Shift>}{Enter}{/Shift}two');
    expect(session.send).not.toHaveBeenCalled();
    await userEvent.keyboard('{Enter}');
    expect(session.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'one\ntwo' }));
    expect(field()).toHaveValue('');
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('does not send while an input method composes (%j)', (event) => {
    const { session } = show();
    act(() => setDraft({ text: 'に', mentions: [] }));
    fireEvent.keyDown(field(), { key: 'Enter', ...event });
    expect(session.send).not.toHaveBeenCalled();
  });

  it('has Stop in place of Send while a turn runs', async () => {
    const { session, show: update } = show();
    expect(screen.getByRole('button', { name: 'Send' })).toHaveAttribute('aria-disabled', 'true');
    update({ phase: 'running-tools' });
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it('says why Send cannot send, and sends nothing on a click then', async () => {
    const { session } = show({}, { readiness: { canSend: false } });
    const send = screen.getByRole('button', { name: 'Send' });
    await userEvent.hover(send);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Checking the model, one moment');
    await userEvent.type(field(), 'Why is it slow?');
    await userEvent.click(send);
    expect(session.send).not.toHaveBeenCalled();
    expect(field()).toHaveValue('Why is it slow?');
  });

  it('asks for text before Send works, and says which keys send', async () => {
    show();
    const send = screen.getByRole('button', { name: 'Send' });
    // the reason is read on focus too, so the button stays in the order of the keyboard
    act(() => send.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Type a message first');
    await userEvent.type(field(), 'hello');
    expect(send).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(send);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Send (Enter). Shift+Enter starts a new line.');
  });

  it('has Stop and Send for the answer while a question waits, with Send last', () => {
    show({ phase: 'awaiting-answer' });
    const stop = screen.getByRole('button', { name: 'Stop' });
    const send = screen.getByRole('button', { name: 'Send answer' });
    expect(stop.compareDocumentPosition(send)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  describe('a text of several lines', () => {
    let scrollHeight = 0;
    beforeEach(() => {
      mockSize('scrollHeight', () => scrollHeight);
    });
    afterEach(() => vi.restoreAllMocks());

    it('grows the field with the text, then scrolls it, with the controls still below the text', async () => {
      show();
      scrollHeight = 96;
      await userEvent.type(field(), 'one{Shift>}{Enter}{/Shift}two{Shift>}{Enter}{/Shift}three');
      expect(field()).toHaveValue('one\ntwo\nthree');
      expect(field()).toHaveStyle({ height: '96px', overflowY: 'hidden' });
      scrollHeight = 900;
      await userEvent.type(field(), '{Shift>}{Enter}{/Shift}four');
      expect(field()).toHaveStyle({ height: '200px', overflowY: 'auto' });
      // send is after the text in the same surface, so it never covers the text
      const send = screen.getByRole('button', { name: 'Send' });
      expect(field().compareDocumentPosition(send)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(field().parentElement).toContainElement(send);
      scrollHeight = 24;
      await userEvent.clear(field());
      expect(field()).toHaveStyle({ height: '24px', overflowY: 'hidden' });
    });

    it('measures the field again when its width changes, without an edit', async () => {
      const width = mockSize('clientWidth', () => 760);
      const resize = (to: number) => {
        width.mockReturnValue(to);
        act(() => resizeObservers.forEach((resized) => resized([], new ResizeObserver(resized))));
      };
      show();
      scrollHeight = 96;
      fireEvent.change(field(), { target: { value: 'a long question about the latency of the checkout service' } });
      resize(760);
      expect(field()).toHaveStyle({ height: '96px', overflowY: 'hidden' });
      // narrower: the same text takes more lines than the field may grow
      scrollHeight = 300;
      resize(320);
      expect(field()).toHaveStyle({ height: '200px', overflowY: 'auto' });
      // a little wider, still a narrow row
      scrollHeight = 150;
      resize(400);
      expect(field()).toHaveStyle({ height: '150px', overflowY: 'hidden' });
      scrollHeight = 96;
      resize(760);
      expect(field()).toHaveStyle({ height: '96px', overflowY: 'hidden' });
      expect(field()).toHaveValue('a long question about the latency of the checkout service');
    });

    it('takes a long pasted text and sends it whole', async () => {
      const { session } = show();
      const text = Array.from({ length: 60 }, (_, line) => `line ${line + 1} of a long log`).join('\n');
      scrollHeight = 1500;
      await userEvent.click(field());
      await userEvent.paste(text);
      expect(field()).toHaveValue(text);
      expect(field()).toHaveStyle({ height: '200px', overflowY: 'auto' });
      await userEvent.keyboard('{Enter}');
      expect(session.send).toHaveBeenCalledWith(expect.objectContaining({ text }));
    });
  });

  it('puts the caret into the text on a press beside the controls', async () => {
    show();
    const row = screen.getByRole('button', { name: 'Send' }).closest('div');
    expect(row).not.toBeNull();
    fireEvent.mouseDown(row ?? document.body);
    expect(field()).toHaveFocus();
  });

  it('keeps the text when the chat closes and opens again', async () => {
    const { unmount } = show();
    await userEvent.type(field(), 'unfinished');
    unmount();
    render(<ChatView />);
    expect(field()).toHaveValue('unfinished');
  });

  it('changes the mode only between turns', async () => {
    const { session, show: update } = show();
    await userEvent.click(screen.getByRole('button', { name: 'Mode: Chat' }));
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(4);
    await userEvent.click(screen.getByRole('menuitemradio', { name: /Investigation/ }));
    expect(session.setMode).toHaveBeenCalledWith('investigation');
    update({ phase: 'streaming' });
    expect(screen.getByRole('button', { name: 'Mode: Chat' })).toBeDisabled();
  });

  it('shows how much of the context is in use', () => {
    show({ context: { usedTokens: 12_345, limitTokens: 128_000, estimated: true } });
    expect(screen.getByRole('meter', { name: 'Context in use' })).toHaveTextContent('~12.3K of 128K tokens');
  });

  const latency: Mention = { kind: 'dashboard', id: 'abc', label: 'API latency' };
  const errors: Mention = { kind: 'metric', id: 'errors_total', label: 'errors_total', datasourceUid: 'prom' };

  it('finds and inserts a mention with the keyboard', async () => {
    const searchMentions = vi.fn(async () => [latency, errors]);
    const { session } = show({}, { searchMentions });
    await userEvent.type(field(), 'why @er');
    const options = await screen.findAllByRole('option');
    expect(options.map(({ textContent }) => textContent)).toEqual(['API latencydashboard', 'errors_totalmetric, prom']);
    expect(searchMentions).toHaveBeenLastCalledWith('er', expect.any(AbortSignal));
    expect(field()).toHaveAttribute('aria-activedescendant', options[0].id);

    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(field()).toHaveValue('why @errors_total ');
    expect(field()).toHaveFocus();
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await userEvent.keyboard('high{Enter}');
    expect(session.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'why @errors_total high', mentions: [errors] })
    );
  });

  it('cancels a search that the user typed past, and shows only the last result', async () => {
    const signals: AbortSignal[] = [];
    let finishFirst = (_: Mention[]) => {};
    const searchMentions = vi.fn((query: string, signal: AbortSignal) => {
      signals.push(signal);
      return query === 'a' ? new Promise<Mention[]>((resolve) => (finishFirst = resolve)) : Promise.resolve([errors]);
    });
    show({}, { searchMentions });
    await userEvent.type(field(), '@a');
    await waitFor(() => expect(searchMentions).toHaveBeenCalledTimes(1));
    await userEvent.type(field(), 'b');
    expect(signals[0].aborted).toBe(true);
    expect(await screen.findByRole('option')).toHaveTextContent('errors_total');
    await act(async () => finishFirst([latency]));
    expect(screen.getByRole('option')).toHaveTextContent('errors_total');
  });

  it('says when the mention search fails or finds nothing', async () => {
    const searchMentions = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValue([]);
    show({}, { searchMentions });
    await userEvent.type(field(), '@a');
    expect((await screen.findAllByText('The search failed'))[0]).toBeInTheDocument();
    await userEvent.type(field(), 'b');
    expect((await screen.findAllByText('Nothing found'))[0]).toBeInTheDocument();
  });

  it('opens commands only at the start of the text and puts the prompt into the field', async () => {
    const commands = [
      { name: 'slo', description: 'Check an SLO', prompt: 'Check the SLO of ' },
      { name: 'explain', description: 'Explain a panel', prompt: 'Explain this panel' },
    ];
    const { session } = show({}, { commands });
    await userEvent.type(field(), 'a /s');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await userEvent.clear(field());
    await userEvent.type(field(), '/');
    expect(screen.getAllByRole('option')).toHaveLength(2);
    await userEvent.keyboard('s{Tab}');
    expect(field()).toHaveValue('Check the SLO of ');
    expect(session.send).not.toHaveBeenCalled();
  });

  it('treats @ and / as plain text when nothing was injected', async () => {
    const { session } = show();
    await userEvent.type(field(), '/a{Enter}');
    expect(session.send).toHaveBeenCalledWith(expect.objectContaining({ text: '/a', mentions: [] }));
  });
});

describe('history', () => {
  it('explains why it is off, and the user can go on', async () => {
    const historyProblem = { code: 'identity_missing' as const, message: 'no identity' };
    const { session } = show({}, { historyProblem });
    expect(screen.getByText(/Grafana could not confirm who you are/)).toBeVisible();
    await userEvent.type(field(), 'hello{Enter}');
    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it('passes on the reason of any other problem', () => {
    show({}, { historyProblem: { code: 'storage_unavailable', message: 'The disk is full.' } });
    expect(screen.getByText('This conversation is not saved: The disk is full.')).toBeVisible();
  });
});

describe('conversations that are not saved', () => {
  const down = { code: 'storage_unavailable' as const, message: 'The disk is full.' };
  const question: Partial<SessionSnapshot> = {
    entries: [userEntry('a')],
    items: [{ type: 'user', id: 'a', text: 'Why?', mentions: [] }],
  };
  const button = (name: string) => screen.getByRole('button', { name });

  /** Leaves a conversation that could not be saved. */
  async function leave(config: Partial<AssistantConfig> = {}) {
    const storage = memoryStorage();
    storage.create.mockRejectedValueOnce(down);
    const view = show({}, { storage, ...config });
    await act(async () => {
      view.show(question);
      await settle();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    act(startConversation);
    return { ...view, storage };
  }

  it('are named with the reason, and can be stored later', async () => {
    const { storage } = await leave();
    expect(screen.getByRole('alert')).toHaveTextContent('"Why?" is not saved: The disk is full.');
    await userEvent.click(button('Try again'));
    expect(storage.create).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('can be discarded, and the focus stays in the chat', async () => {
    const { storage, container } = await leave();
    await userEvent.click(button('Discard'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(container).toContainElement(document.activeElement as HTMLElement);
    expect(storage.create).toHaveBeenCalledTimes(1);
  });

  it('can be opened again, also while history is off and nothing can be stored', async () => {
    const { session, storage } = await leave({ historyProblem: down });
    expect(screen.getByText('"Why?" is not saved.')).toBeVisible();
    // nothing failed here
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    await userEvent.click(button('Open'));
    expect(getChat().session).toBe(session);
    expect(log().getByText('Why?')).toBeVisible();
    expect(screen.queryByText('"Why?" is not saved.')).not.toBeInTheDocument();
    expect(storage.create).not.toHaveBeenCalled();
  });

  it.each([
    ['version_conflict', /changed in another window\. Try again saves it as a new conversation/],
    ['not_found', /archived in another window\. Try again saves it as a new conversation/],
  ] as const)('say what Try again does after %s', async (code, text) => {
    const storage = memoryStorage();
    storage.create.mockRejectedValueOnce({ code, message: 'x' });
    await leave({ storage });
    expect(screen.getByRole('alert')).toHaveTextContent(text);
  });
});

describe('announcements for a screen reader', () => {
  const announced = () => screen.getAllByRole('status')[0];

  it('reads a finished answer once, and not its parts', () => {
    const { show: update } = show();
    const answer = (text: string, streaming: boolean): TimelineItem[] => [
      { type: 'assistant', id: '1', text, reasoning: '', streaming },
    ];
    const texts = new Set<string | null>();
    for (const text of ['It', 'It is', 'It is load']) {
      update({ phase: 'streaming', items: answer(text, true) });
      texts.add(announced().textContent);
    }
    expect([...texts]).toEqual(['The assistant is working']);
    update({ phase: 'idle', items: answer('It is load', false) });
    expect(announced()).toHaveTextContent('It is load');
    expect(screen.getByRole('log')).toHaveAttribute('aria-live', 'off');
  });

  it('reads an answer that was cut, and says that it is incomplete', () => {
    show({
      items: [
        { type: 'assistant', id: '1', text: 'It is', reasoning: '', streaming: false },
        { type: 'notice', id: '2', kind: 'length-limit' },
      ],
    });
    expect(announced()).toHaveTextContent('Incomplete answer: It is');
  });

  it('reads the last answer after a cut one with a call', () => {
    show({
      items: [
        { type: 'assistant', id: '1', text: 'It is', reasoning: '', streaming: false },
        { type: 'notice', id: '2', kind: 'length-limit' },
        { type: 'tool', id: '3', name: 'find', state: 'done' },
        { type: 'assistant', id: '4', text: 'It is load', reasoning: '', streaming: false },
      ],
    });
    expect(screen.getByText(/is incomplete/)).toBeInTheDocument();
    expect(announced().textContent).toBe('It is load');
  });

  it('says what waits for an approval', () => {
    show({ phase: 'awaiting-approval', items: [tool({ state: 'awaiting-approval', preview })] });
    expect(announced()).toHaveTextContent('Approval needed: Change the refresh interval');
  });
});

it('shows one conversation in the panel and on the page', () => {
  const { show: update } = show();
  render(<ChatView />);
  update({ items: [{ type: 'assistant', id: '1', text: 'shared', reasoning: '', streaming: false }] });
  expect(screen.getAllByRole('log').map(({ textContent }) => textContent)).toEqual(['shared', 'shared']);
  expect(getChat().session).toBeDefined();
});

it('names the provider and model of a turn once, at its end, when the turn is over', () => {
  const answer = (id: string, text: string, model: string): TimelineItem => ({
    type: 'assistant',
    id,
    text,
    reasoning: '',
    streaming: false,
    provider: 'custom',
    model,
  });
  const view = show({
    items: [
      { type: 'user', id: 'u1', text: 'q1', mentions: [] },
      answer('a1', 'first step', 'm1'),
      answer('a2', 'first answer', 'm1'),
      { type: 'user', id: 'u2', text: 'q2', mentions: [] },
      answer('a3', 'second answer', 'm2'),
    ],
    phase: 'streaming',
  });
  expect(
    log()
      .getAllByText(/·/)
      .map(({ textContent }) => textContent)
  ).toEqual(['Custom · M1']);
  // after the last item of its turn
  const label = log().getByText('Custom · M1');
  expect(log().getByText('first answer').compareDocumentPosition(label)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(label.compareDocumentPosition(log().getByText('q2'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(label).toHaveAttribute('title', 'Custom OpenAI-compatible · m1');

  view.show({ phase: 'idle' });
  expect(
    log()
      .getAllByText(/·/)
      .map(({ textContent }) => textContent)
  ).toEqual(['Custom · M1', 'Custom · M2']);
});

it('explains the last provider count on keyboard focus and touch', async () => {
  show({ context: { usedTokens: 1234, limitTokens: 32768, estimated: false } });
  const meter = screen.getByRole('meter');
  expect(meter.tabIndex).toBe(0);
  fireEvent.focus(meter);
  expect(await screen.findByRole('tooltip')).toHaveTextContent('The last request used 1,234 tokens');
  fireEvent.blur(meter);
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  // Touch may focus the meter without triggering a keyboard focus tooltip.
  const focus = vi.spyOn(meter, 'focus').mockImplementation(() => undefined);
  fireEvent.touchEnd(meter);
  expect(focus).toHaveBeenCalled();
  focus.mockRestore();
  expect(await screen.findByRole('tooltip')).toHaveTextContent('context limit');
});
it('shortens the context usage in a narrow row, so that the model picker keeps room', () => {
  show({ context: { usedTokens: 14_700, limitTokens: 32_768, estimated: true } });
  const meter = screen.getByRole('meter', { name: 'Context in use' });
  expect(meter).toHaveTextContent('~14.7K of 32.8K tokens');
  const width = mockSize('clientWidth', () => 380);
  try {
    act(() => resizeObservers.forEach((callback) => callback([], {} as ResizeObserver)));
    expect(meter).toHaveTextContent(/^~14\.7K of 32\.8K$/);
    expect(meter.getAttribute('aria-description')).toContain('The next request uses about 14,700 tokens');
    expect(meter.getAttribute('aria-description')).toContain('context limit is 32,768 tokens');
    expect(meter.getAttribute('aria-description')).toContain('a safe default is used');
    expect(meter).toHaveAttribute('aria-valuetext', '~14.7K of 32.8K tokens');
    expect(meter.closest('[data-compact]')).toBeNull();
    width.mockReturnValue(280);
    act(() => resizeObservers.forEach((callback) => callback([], {} as ResizeObserver)));
    expect(meter.closest('[data-compact]')).not.toBeNull();
  } finally {
    width.mockRestore();
  }
});
