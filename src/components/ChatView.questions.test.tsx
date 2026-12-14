import { describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { calls, cut, done, piece, question, says, toolTexts } from '../agent/testSession';
import { getChat, openConversation, startConversation } from '../chat/assistant';
import { conversation, deferred, memoryStorage } from '../chat/scriptedSession';
import { field, log, openQuestions, send, card, armed, reopenAfter } from './chatViewFixtures';

describe('questions from the assistant', () => {
  it('orders and announces a single choice, then collapses to its plain-text answer', async () => {
    const user = userEvent.setup();
    openQuestions([calls(['ask_user', question]), says('Made a chart.')]);
    await send(user);
    const group = within(await card());
    const options = group.getAllByRole('radio');
    expect(options[0]).toHaveAccessibleName('Bar chart Recommended');
    expect(options[0]).toHaveAccessibleDescription('Compare totals');
    expect(options[1]).toHaveAccessibleName('Line chart');
    expect(screen.getByText(`Question from the assistant: ${question.question}`)).toHaveAttribute('role', 'status');
    expect((await card()).outerHTML).not.toContain('bar-internal');

    expect(options[0]).toBeDisabled();
    fireEvent.click(group.getByText('Bar chart'), { detail: 1 });
    expect(group.queryByRole('button', { name: 'Answer' })).not.toBeInTheDocument();
    await armed(group);
    await user.click(group.getByText('Bar chart'));
    expect(group.getByText('You chose: Bar chart')).toBeVisible();
    expect(group.queryByRole('radio')).not.toBeInTheDocument();
    expect(field()).toHaveFocus();
    expect(await log().findByText('Made a chart.')).toBeVisible();
  });

  it('keeps a refused text question private while streaming, retrying, and after reopening', async () => {
    const user = userEvent.setup();
    const storage = memoryStorage();
    const finish = deferred<void>();
    const args = JSON.stringify({ ...question, question: 'Which draft chart?', options: '[{"id":' });
    const [opened] = openQuestions(
      [
        async function* () {
          yield piece({ content: '<function=ask_' });
          yield piece({ content: `user>${args}</function>`, reasoning_content: 'Checking the choices.' });
          await finish.promise;
          yield done;
        },
        calls(['ask_user', { ...question, options: JSON.stringify(question.options) }]),
        says('Made a chart.'),
      ],
      storage
    );
    await send(user);
    const expectPrivateQuestion = () => {
      expect(screen.queryByRole('group', { name: 'Tool ask_user' })).not.toBeInTheDocument();
      expect(screen.queryByText('Failed')).not.toBeInTheDocument();
      expect(screen.getByRole('log')).not.toHaveTextContent(
        /<function|arguments\.options|Example:|wrote a tool call as text/
      );
    };
    await screen.findByRole('button', { name: 'Thinking' });
    expectPrivateQuestion();
    await act(async () => finish.resolve());
    const group = within(await card());
    expect(toolTexts(opened.requests[1].messages)).toEqual([
      expect.stringMatching(/^\[refused\]\n.*arguments\.options must be of type array.*Example: \{.+\}$/),
    ]);
    expectPrivateQuestion();
    await armed(group);
    await user.click(group.getByRole('radio', { name: 'Line chart' }));
    expect(await log().findByText('Made a chart.')).toBeVisible();
    await reopenAfter(storage, 'Made a chart.');
    expect(within(await card()).getByText('You chose: Line chart')).toBeVisible();
    expectPrivateQuestion();
  });

  it.each([
    ['a list', ['<function=ask_', 'user>[]</function>'], done],
    [
      'parameter tags',
      [
        '<tool_call>\n<function=ask_',
        'user>\n<parameter=question>\nWhich draft chart?\n</parameter>\n</function>\n</tool_call>',
      ],
      done,
    ],
    ['cut by the length limit', ['<function=ask_user>{"question":"Which draft', ' chart?","options":[{"id":'], cut],
    [
      'an object in a tool_call tag',
      ['<tool_call>{"name":"ask_', 'user","arguments":["Which draft chart?"]}</tool_call>'],
      done,
    ],
  ])(
    'asks again for a text question with %s, and keeps it private also after reopening',
    async (_, [first, rest], end) => {
      const user = userEvent.setup();
      const storage = memoryStorage();
      const finish = deferred<void>();
      const [opened] = openQuestions(
        [
          async function* () {
            yield piece({ content: first });
            yield piece({ content: rest, reasoning_content: 'Checking the choices.' });
            await finish.promise;
            yield end;
          },
          calls(['ask_user', question]),
          says('Made a chart.'),
        ],
        storage
      );
      await send(user);
      const expectPrivateQuestion = () => {
        expect(screen.queryByRole('group', { name: 'Tool ask_user' })).not.toBeInTheDocument();
        expect(screen.getByRole('log')).not.toHaveTextContent(
          /<function|tool_call|parameter|Which draft|Retry|Example:/
        );
      };
      await screen.findByRole('button', { name: 'Thinking' });
      expectPrivateQuestion();
      await act(async () => finish.resolve());
      const group = within(await card());
      expect(toolTexts(opened.requests[1].messages)).toEqual([
        expect.stringMatching(/^\[refused\]\nRetry ask_user with one JSON object\. Example: \{.+\}$/),
      ]);
      expectPrivateQuestion();
      await armed(group);
      await user.click(group.getByRole('radio', { name: 'Line chart' }));
      expect(await log().findByText('Made a chart.')).toBeVisible();
      await reopenAfter(storage, 'Made a chart.');
      expectPrivateQuestion();
    }
  );

  it('waits for the Answer button after the user checks multiple choices', async () => {
    const user = userEvent.setup();
    const opened = openQuestions([calls(['ask_user', { ...question, multiple: true }]), says('Made both.')]);
    await send(user);
    const group = within(await card());
    const button = group.getByRole('button', { name: 'Answer' });
    expect(button).toBeDisabled();
    await armed(group);
    await user.click(group.getByRole('checkbox', { name: 'Bar chart Recommended' }));
    await user.click(group.getByRole('checkbox', { name: 'Line chart' }));
    expect(opened[0].requests).toHaveLength(1);
    expect(button).toBeEnabled();
    await user.click(button);
    expect(group.getByText('You chose: Line chart, Bar chart')).toBeVisible();
  });

  it('uses the composer for Other and preserves its answer as plain text', async () => {
    const user = userEvent.setup();
    const opened = openQuestions([calls(['ask_user', question, 'custom-chart']), says('Made a pie chart.')]);
    await send(user);
    const group = within(await card());
    await armed(group);
    await user.click(group.getByRole('button', { name: 'Other…' }));
    expect(field()).toHaveFocus();
    await user.type(field(), '**Pie chart**{Enter}');
    expect(group.getByText('You answered: **Pie chart**')).toBeVisible();
    expect(field()).toHaveValue('');
    expect(await log().findByText('Made a pie chart.')).toBeVisible();
    expect(opened[0].requests[1].messages.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'custom-chart',
      content: 'The user answered in their own words: **Pie chart**',
    });
  });

  it('uses native radio keys, Enter, and digits in the focused card', async () => {
    const user = userEvent.setup();
    openQuestions([
      calls(['ask_user', question]),
      calls(['ask_user', { ...question, question: 'Which chart next?' }]),
      says('Done.'),
    ]);
    await send(user);
    const first = await card();
    await armed(within(first));
    await act(async () => first.focus());
    await user.tab();
    const bar = within(first).getByRole('radio', { name: 'Bar chart Recommended' });
    const line = within(first).getByRole('radio', { name: 'Line chart' });
    expect(bar).toHaveFocus();
    await user.keyboard(' ');
    expect(bar).toBeChecked();
    expect(within(first).getByRole('button', { name: 'Answer' })).toBeEnabled();
    await user.keyboard('{ArrowRight}');
    expect(line).toHaveFocus();
    expect(line).toBeChecked();
    await user.keyboard('{Enter}');
    expect(within(first).getByText('You chose: Line chart')).toBeVisible();
    const second = await screen.findByRole('group', { name: 'Which chart next?' });
    await armed(within(second));
    await act(async () => second.focus());
    await user.keyboard('1');
    expect(within(second).getByText('You chose: Bar chart')).toBeVisible();
  });

  it('stops a waiting question and lets the composer send again', async () => {
    const user = userEvent.setup();
    const opened = openQuestions([calls(['ask_user', question]), says('A fresh answer.')]);
    await send(user);
    const group = within(await card());
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    expect(group.getByText('Unanswered')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Send answer' })).not.toBeInTheDocument();
    await send(user, 'New request');
    expect(await log().findByText('A fresh answer.')).toBeVisible();
    expect(toolTexts(opened[0].requests[1].messages)).toEqual(['[cancelled]\nThe user did not answer.']);
  });

  it.each(['new', 'switch'])('cancels on %s conversation and reopens the unanswered question', async (direction) => {
    const user = userEvent.setup();
    const storage = memoryStorage(conversation('existing'));
    openQuestions([calls(['ask_user', question]), says('A fresh answer.')], storage);
    await send(user);
    await card();
    await waitFor(() => expect(getChat().conversationId).toBeTruthy());
    const id = getChat().conversationId ?? '';
    await act(async () => {
      if (direction === 'new') {
        startConversation();
      } else {
        await openConversation('existing');
      }
    });
    await waitFor(async () =>
      expect((await storage.load(id)).entries.at(-1)?.message.content).toBe('[cancelled]\nThe user did not answer.')
    );
    await act(async () => {
      await openConversation(id);
    });
    expect(within(await card()).getByText('Unanswered')).toBeVisible();
    await send(user, 'New request');
    expect(await log().findByText('A fresh answer.')).toBeVisible();
  });

  it('reopens an answered question from storage and reveals hidden characters', async () => {
    const user = userEvent.setup();
    const storage = memoryStorage();
    const label = '<em>Chart</em>\u2028';
    const data = { ...question, options: [{ ...question.options[0], label }, question.options[1]] };
    openQuestions([calls(['ask_user', data]), says('Made a chart.')], storage);
    await send(user);
    const group = within(await card());
    await armed(group);
    await user.click(group.getByRole('radio', { name: '<em>Chart</em>\\u{2028}' }));
    expect(await log().findByText('Made a chart.')).toBeVisible();
    await waitFor(() => expect(getChat().conversationId).toBeTruthy());
    const id = getChat().conversationId ?? '';
    await waitFor(async () => expect((await storage.load(id)).entries.at(-1)?.message.content).toBe('Made a chart.'));

    await act(async () => {
      startConversation();
      await openConversation(id);
    });
    expect(within(await card()).getByText('You chose: <em>Chart</em>\\u{2028}')).toBeVisible();
  });
});
