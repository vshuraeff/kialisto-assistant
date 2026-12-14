import { afterEach, beforeEach, expect, it, vi, mock } from 'bun:test';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { config } from '@grafana/runtime';

import { getChat } from '../chat/assistant';
import { conversation, deferred, toolEntry, userEntry } from '../chat/scriptedSession';
import type { UsageTotal } from '../chat/usage';
import { PLUGIN_ID } from '../constants';
import { ArchivedHistory } from './ArchivedHistory';

const mockGet = vi.fn();
const mockDelete = vi.fn();
const mockPost = vi.fn();
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet, delete: mockDelete, post: mockPost }),
}));

const route = '/api/plugins/' + PLUGIN_ID + '/resources/v1/deleted-chats';
const options = expect.objectContaining({
  headers: { 'X-Assistant-Page-Org': '28', 'X-Assistant-Page-Login': 'history%2Bowner' },
});
const total: UsageTotal = {
  requests: 3,
  partialRequests: 1,
  unpricedRequests: 2,
  known: {
    inputUncached: 3,
    cacheRead: 3,
    cacheWrite: 3,
    output: 3,
    reasoning: 3,
    reportedMicroUSD: 3,
    estimatedMicroUSD: 0,
  },
  values: {
    inputUncached: '12',
    cacheRead: '0',
    cacheWrite: '0',
    output: '7',
    reasoning: '0',
    reportedMicroUSD: '2500000',
    estimatedMicroUSD: null,
  },
  status: { ok: 3 },
};
const archived = {
  conversationId: 'first/id',
  title: 'Status of checkout',
  deletedMs: Date.parse('2026-01-20T12:00:00Z'),
  digest: 'Check checkout → Queried metrics → <img src=x>',
  provider: 'openai',
  model: 'gpt-5',
  total,
  hasContent: true,
};
const page = { ...config.bootData.user };
const itemPath = route + '/first%2Fid';
const query = '?deletedMs=' + archived.deletedMs;

beforeEach(() => {
  Object.assign(config.bootData.user, { isSignedIn: true, id: 12, orgId: 28, login: 'history+owner' });
  mockGet.mockReset().mockResolvedValue({ items: [archived], count: 1 });
  mockDelete.mockReset().mockResolvedValue(undefined);
  mockPost.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  Object.assign(config.bootData.user, page);
});

async function expand(count = 1) {
  const header = await screen.findByText(`Archived (${count})`);
  expect(header.parentElement).not.toHaveAttribute('open');
  await userEvent.click(header);
}

const actions = (title: string) => screen.getByRole('button', { name: `Actions for "${title}"` });
const modal = () => within(screen.getByRole('dialog'));

it('shows a reported sub-cent cost and the picker fallback in archived metadata', async () => {
  const item = {
    ...archived,
    provider: 'openrouter',
    model: 'upstage/solar-mini-4-5',
    total: { ...total, unpricedRequests: 0, values: { ...total.values, reportedMicroUSD: '4200' } },
  };
  mockGet.mockResolvedValueOnce({ items: [item], count: 1 });
  render(<ArchivedHistory />);
  await expand();
  expect(screen.getByTitle(/OpenRouter.*Solar Mini 4\.5.*\$0\.0042/)).toBeVisible();
});

it('separates a provider-reported summary charge from the last chat model', async () => {
  const summary = {
    ...total,
    requests: 1,
    summaryRequests: 1,
    unpricedRequests: 0,
    known: { ...total.known, reportedMicroUSD: 1 },
    values: { ...total.values, reportedMicroUSD: '10' },
  };
  mockGet.mockResolvedValueOnce({ items: [{ ...archived, total: summary }], count: 1 });
  render(<ArchivedHistory />);
  await expand();
  expect(screen.getByText(/GPT 5/)).toBeVisible();
  expect(screen.getByText('Summary only · $0.00001')).toHaveAttribute('title', '$0.00001 · Cost from provider');
});

it('shows the model fallback for an archived provider named constructor', async () => {
  mockGet.mockResolvedValueOnce({ items: [{ ...archived, provider: 'constructor' }], count: 1 });
  render(<ArchivedHistory />);
  await expand();
  expect(screen.getByTitle(/constructor.*GPT 5/)).toBeVisible();
});

it('counts archived chats while collapsed, expands a plain-text digest and confirms permanent deletion', async () => {
  render(<ArchivedHistory />);
  await expand();
  expect(screen.getByText(archived.title)).toBeVisible();
  expect(mockGet).toHaveBeenCalledWith(route, undefined, undefined, options);
  const digest = screen.getByRole('button', { name: archived.digest, expanded: false });
  expect(digest).toBeVisible();
  await userEvent.click(digest);
  expect(digest).toHaveAttribute('aria-expanded', 'true');
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  expect(screen.getByText(/GPT 5/)).toBeVisible();
  expect(document.querySelector('time')).toHaveAttribute('datetime', '2026-01-20T12:00:00.000Z');
  expect(screen.getByText(/≈ \$2\.50/)).toBeVisible();
  expect(screen.getByTitle(/OpenAI.*GPT 5.*≈ \$2\.50.*price unknown for 2 requests/)).toBeVisible();

  await userEvent.click(actions(archived.title));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Delete permanently' }));
  expect(mockDelete).not.toHaveBeenCalled();
  await userEvent.click(modal().getByRole('button', { name: 'Delete permanently' }));
  expect(mockDelete).toHaveBeenCalledWith(itemPath + query, undefined, options);
  expect(await screen.findByText('No archived chats.')).toBeVisible();
  expect(screen.getByText('Archived (0)')).toBeVisible();
});

it('opens a read-only transcript from the keyboard and restores it to History', async () => {
  const user = userEvent.setup();
  const revision = getChat().historyRevision;
  mockGet.mockResolvedValueOnce({ items: [archived], count: 1 }).mockResolvedValueOnce(
    conversation(archived.conversationId, 2, [
      userEntry('<img src=x>'),
      {
        ...userEntry('answer'),
        message: { role: 'assistant', content: '**Plain text**' },
        reasoning: 'Hidden reasoning',
      },
      toolEntry('tool', 'Hidden tool output'),
      { ...userEntry('system'), message: { role: 'system', content: 'Hidden system prompt' } },
    ])
  );
  render(<ArchivedHistory />);
  await expand();
  actions(archived.title).focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Open' })).toHaveFocus());
  await user.keyboard('{Enter}');
  expect(await modal().findByText('<img src=x>')).toBeVisible();
  expect(modal().getByText('**Plain text**')).toBeVisible();
  expect(modal().queryByText(/Hidden /)).not.toBeInTheDocument();
  expect(modal().queryByRole('img')).not.toBeInTheDocument();
  expect(modal().queryByRole('textbox')).not.toBeInTheDocument();
  expect(mockGet).toHaveBeenCalledWith(itemPath + query, undefined, undefined, options);
  await user.click(modal().getByRole('button', { name: 'Restore' }));
  expect(mockPost).toHaveBeenCalledWith(itemPath + '/restore' + query, undefined, options);
  expect(await screen.findByText('Archived (0)')).toBeVisible();
  expect(getChat().historyRevision).toBeGreaterThan(revision);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('shows the summary and omits Restore when the transcript has expired', async () => {
  mockGet.mockResolvedValue({ items: [{ ...archived, hasContent: false }], count: 1 });
  render(<ArchivedHistory />);
  await expand();
  await userEvent.click(actions(archived.title));
  expect(screen.queryByRole('menuitem', { name: 'Restore' })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('menuitem', { name: 'Open' }));
  expect(modal().getByText(archived.digest)).toBeVisible();
  expect(modal().getByText(/full chat is no longer available/)).toBeVisible();
  expect(modal().queryByRole('button', { name: 'Restore' })).not.toBeInTheDocument();
  expect(mockGet).toHaveBeenCalledTimes(1);
});

it('paginates with an opaque cursor and retains an archived chat when permanent deletion fails', async () => {
  const second = { ...archived, conversationId: 'second', title: 'Second', digest: '', model: '', provider: '' };
  mockGet
    .mockResolvedValueOnce({ items: [archived], count: 2, nextCursor: 'opaque+/=' })
    .mockResolvedValueOnce({ items: [second], count: 2 });
  mockDelete.mockRejectedValueOnce(new Error('remove failed'));
  render(<ArchivedHistory />);
  await expand(2);
  await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('Second')).toBeVisible();
  expect(screen.getByText(archived.title)).toBeVisible();
  expect(mockGet).toHaveBeenCalledWith(route + '?cursor=opaque%2B%2F%3D', undefined, undefined, options);
  await userEvent.click(actions('Second'));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Delete permanently' }));
  await userEvent.click(modal().getByRole('button', { name: 'Delete permanently' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete this chat.');
  expect(screen.getByText('Second')).toBeVisible();
});

it('does not display a pending result after the page changes organization', async () => {
  const answer = deferred<{ items: Array<typeof archived>; count: number }>();
  mockGet.mockReturnValueOnce(answer.promise).mockResolvedValueOnce({ items: [], count: 0 });
  const view = render(<ArchivedHistory />);
  await userEvent.click(screen.getByText('Archived'));
  expect(await screen.findByText('Loading archived chats…')).toBeVisible();
  expect(mockGet).toHaveBeenCalledTimes(1);
  config.bootData.user.orgId = 29;
  view.rerender(<ArchivedHistory />);
  await expand(0);
  expect(await screen.findByText('No archived chats.')).toBeVisible();
  await act(async () => answer.resolve({ items: [archived], count: 1 }));
  expect(screen.queryByText(archived.title)).not.toBeInTheDocument();
});
