import { expect, it, vi } from 'bun:test';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { marked } from 'marked';
import React from 'react';

import { createOpenSession } from '../agent';
import { configureAssistant, getChat } from '../chat/assistant';
import { PanelCanvas } from '../components/PanelCanvas';
import type { ConversationEntry, PanelDisplay } from '../contracts';
import { ACCEPTED_UPDATE } from './state';

const createdAt = '2026-12-11T00:00:00Z';
const panel: PanelDisplay = {
  kind: 'panel',
  title: 'Queue depth',
  visualization: 'timeseries',
  queries: [{ refId: 'A', datasource: { uid: 'test', type: 'prometheus' } }],
  timeRange: { from: 'now-1h', to: 'now' },
};

function savedCall(
  id: string,
  name: string,
  args: object,
  content: string,
  display?: PanelDisplay
): ConversationEntry[] {
  return [
    {
      id: `ask-${id}`,
      createdAt,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
    },
    { id: `answer-${id}`, createdAt, message: { role: 'tool', tool_call_id: id, content }, display },
  ];
}

function savedInvestigation(): ConversationEntry[] {
  return [
    { id: 'start', createdAt, message: { role: 'user', content: 'Investigate the growing queue.' } },
    ...savedCall('q', 'query_depth', { window: '1h' }, 'Depth increased to 20.', panel),
    ...savedCall('h', 'investigation_propose', { text: 'Workers cannot keep up.' }, ACCEPTED_UPDATE),
    ...savedCall(
      'o',
      'investigation_observe',
      {
        hypothesis: 2,
        relation: 'supports',
        text: 'The queue is growing.',
        sources: [1],
      },
      ACCEPTED_UPDATE
    ),
  ];
}

function show(entries: ConversationEntry[]) {
  const session = createOpenSession({
    chat: vi.fn(),
    tools: () => [],
    instructions: () => '',
    limits: () => ({ contextTokens: 4096 }),
  })({ mode: 'investigation', entries });
  const renderPanel = vi.fn(() => <span>Rendered queue panel</span>);
  const elements = new Map<PanelDisplay, HTMLElement>();
  render(<PanelCanvas session={session} renderPanel={renderPanel} elements={elements} askInChat={() => {}} />);
  return {
    session,
    renderPanel,
    elements,
    report: within(screen.getByRole('region', { name: 'Investigation report' })),
  };
}

it('keeps the finding and marks a removed citation without a link', () => {
  const { session, report } = show(savedInvestigation());
  act(() => {
    session.removePanels?.();
  });
  expect(report.getByText('The queue is growing.')).toBeVisible();
  expect(report.getByText('Source 1 · removed result')).toBeVisible();
  expect(report.queryByRole('button', { name: /Source 1/ })).not.toBeInTheDocument();
});

it('links findings to the saved call and focuses the existing panel', async () => {
  const closing: ConversationEntry = { id: 'last', createdAt, message: { role: 'assistant', content: 'Finished.' } };
  const { report, elements, renderPanel } = show([
    ...savedInvestigation(),
    ...savedCall(
      'f',
      'investigation_finish',
      { statements: [{ text: 'The queue grew to twenty.', sources: [1] }] },
      ACCEPTED_UPDATE
    ),
    closing,
  ]);
  expect(report.getByText('Complete')).toBeVisible();
  // an automatic column would be as wide as the widest line, also wider than the Panels area
  expect(screen.getByRole('region', { name: 'Investigation report' })).toHaveStyle({
    gridTemplateColumns: 'minmax(0, 1fr)',
  });
  expect(report.getByText('The queue grew to twenty.')).toBeVisible();
  await userEvent.click(report.getByRole('button', { name: 'Source 1 · query_depth' }));
  expect(report.getByText('{"window":"1h"}')).toBeVisible();
  expect(report.getByText('Depth increased to 20.')).toBeVisible();
  const target = [...elements.values()][0];
  target.scrollIntoView = vi.fn();
  await userEvent.click(report.getByRole('button', { name: 'Show panel' }));
  expect(target).toHaveFocus();
  expect(renderPanel).toHaveBeenCalledTimes(1);
});

it('records a user decision without sending and continues a partial report only on request', async () => {
  const { session, report } = show(savedInvestigation());
  const send = vi.spyOn(session, 'send').mockResolvedValue(undefined);
  expect(report.getByText('Incomplete')).toBeVisible();
  await userEvent.click(report.getByRole('button', { name: 'Reject hypothesis 2' }));
  expect(report.getByText('rejected')).toBeVisible();
  expect(session.getSnapshot().entries.find((e) => e.id === 'answer-h')?.userDecision).toBe('rejected');
  await userEvent.click(report.getByRole('button', { name: 'Reopen hypothesis 2' }));
  expect(session.getSnapshot().entries.find((e) => e.id === 'answer-h')?.userDecision).toBe('reopened');
  expect(send).not.toHaveBeenCalled();
  await userEvent.click(report.getByRole('button', { name: 'Continue investigation' }));
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: 'Continue the investigation.' }));
});

it('shows the number the model was told and cites, not the slot of the result', async () => {
  const told = (n: number) => `${ACCEPTED_UPDATE}\nHypothesis ${n} is open.`;
  const { report } = show([
    { id: 'start', createdAt, message: { role: 'user', content: 'Investigate the growing queue.' } },
    ...savedCall('q', 'query_depth', { window: '1h' }, 'Depth increased to 20.', panel),
    ...savedCall('h1', 'investigation_propose', { text: 'Workers cannot keep up.' }, told(1)),
    ...savedCall('h2', 'investigation_propose', { text: 'The disk is full.' }, told(2)),
    ...savedCall(
      'o2',
      'investigation_observe',
      { hypothesis: 2, relation: 'refutes', text: 'The disk has room.', sources: [1] },
      ACCEPTED_UPDATE
    ),
  ]);
  expect(report.getByText('Hypothesis 1')).toBeVisible();
  expect(report.getByText('Hypothesis 2')).toBeVisible();
  expect(report.queryByText(/Hypothesis [34]/)).toBeNull();
  expect(report.getByRole('button', { name: 'Reject hypothesis 2' })).toBeVisible();
  const [first, second] = report.getAllByRole('listitem');
  expect(within(first).queryByRole('button', { name: /Evidence/ })).toBeNull();
  expect(within(second).getByRole('button', { name: 'Evidence (1)' })).toBeVisible();
});

it('allows continuation only when the chat can send', async () => {
  const original = getChat().config;
  const { session, report } = show(savedInvestigation());
  const send = vi.spyOn(session, 'send').mockResolvedValue(undefined);
  try {
    act(() => configureAssistant({ ...original, readiness: { canSend: false } }));
    const button = report.getByRole('button', { name: 'Continue investigation' });
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(send).not.toHaveBeenCalled();
    act(() => configureAssistant({ ...original, readiness: { canSend: true } }));
    expect(button).toBeEnabled();
  } finally {
    act(() => configureAssistant(original));
  }
});

it('downloads the partial report as a local Markdown file', async () => {
  const { report } = show(savedInvestigation());
  const create = URL.createObjectURL;
  const revoke = URL.revokeObjectURL;
  const makeUrl = vi.fn((_file: Blob | MediaSource) => 'blob:investigation-report');
  URL.createObjectURL = makeUrl;
  URL.revokeObjectURL = vi.fn();
  let clicked: HTMLAnchorElement | undefined;
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked = this;
  });
  try {
    const download = report.getByRole('button', { name: 'Download Markdown' });
    expect(download).toHaveAccessibleDescription(
      'The file can include service and host names mentioned in the findings.'
    );
    await userEvent.click(download);
    expect(clicked).toHaveAttribute('download', 'investigation.md');
    const file = makeUrl.mock.calls[0][0];
    if (!(file instanceof Blob)) {
      throw new Error('The download must contain a Markdown file.');
    }
    const markdown = await file.text();
    const reportText = new DOMParser().parseFromString(marked.parse(markdown, { async: false }), 'text/html').body
      .textContent;
    expect(reportText).toContain('The queue is growing.');
    expect(reportText).not.toContain('Depth increased to 20.');
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:investigation-report'));
  } finally {
    click.mockRestore();
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
  }
});
