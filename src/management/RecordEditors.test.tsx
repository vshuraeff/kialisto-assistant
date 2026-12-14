import { afterEach, beforeEach, expect, it, vi, mock } from 'bun:test';
import { type AnyMock } from '../testMocks';
import React from 'react';
import { OrgRole } from '@grafana/data';
import { config, type BackendSrv } from '@grafana/runtime';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { PLUGIN_ID } from '../constants';
import { RecordEditors } from './RecordEditors';

const mockBackend = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
} satisfies Record<'get' | 'post' | 'put' | 'delete', AnyMock>;

mock.module('@grafana/runtime', () => ({
  getBackendSrv: (): Partial<BackendSrv> => mockBackend,
}));

const resources = `/api/plugins/${PLUGIN_ID}/resources/v1`;
const stamp = '2026-01-01T00:00:00Z';
const meta = { id: 'synthetic-record', createdAt: stamp, updatedAt: stamp };
const ownRule = {
  ...meta,
  scope: 'user',
  version: 1,
  name: 'Personal example',
  content: 'Show alert counts.',
  enabled: true,
};
const orgRule = { ...ownRule, id: 'synthetic-shared-record', scope: 'org', name: 'Shared example' };

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(new RegExp('^' + label)), { target: { value } });
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function fail(status: number, code: string, message: string) {
  return { status, data: { error: { code, message } } };
}

/** Options of a request that names the user of the page. */
const PAGE_REQUEST = expect.objectContaining({
  headers: { 'X-Assistant-Page-Org': '1', 'X-Assistant-Page-Login': 'alice' },
});
const originalUser = { ...config.bootData.user };

beforeEach(() => {
  for (const method of Object.values(mockBackend)) {
    method.mockReset();
  }
  Object.assign(config.bootData.user, { isSignedIn: true, orgId: 1, id: 1, login: 'alice', orgRole: OrgRole.Editor });
  mockBackend.get.mockResolvedValue({ items: [] });
  mockBackend.delete.mockResolvedValue(undefined);
});

afterEach(() => {
  Object.assign(config.bootData.user, originalUser);
});

it('shows the refusal of a request when Grafana is signed in as another user than the page', async () => {
  const other = 'Grafana is now signed in as another user. Sign in again as the user of this page.';
  mockBackend.get.mockRejectedValue(fail(403, 'identity_changed', other));
  render(<RecordEditors kind="rules" />);
  expect(await screen.findAllByText(other)).toHaveLength(2);
  expect(mockBackend.get).toHaveBeenCalledWith(`${resources}/rules?scope=user`, undefined, undefined, PAGE_REQUEST);
});
it.each([
  {
    kind: 'rules',
    singular: 'preference',
    message: 'Instruction',
    example: /give times in UTC/,
    name: 'Synthetic rule',
    fields: { name: 'Synthetic rule', content: 'Show recent alerts.', enabled: false },
  },
  {
    kind: 'skills',
    singular: 'command',
    message: 'Steps',
    example: /List firing alerts/,
    name: 'synthetic-skill',
    fields: {
      name: 'synthetic-skill',
      description: 'Inspect recent alerts.',
      content: 'Show recent alerts.',
      enabled: false,
    },
  },
  {
    kind: 'quickstarts',
    singular: 'starter',
    message: 'Starting message',
    example: /Which services had the most errors/,
    name: 'Synthetic quickstart',
    fields: { title: 'Synthetic quickstart', description: '', prompt: 'Show recent alerts.', mode: 'investigation' },
  },
] as const)(
  'lists and creates personal $kind and sends the current version on update and delete',
  async ({ kind, singular, name, fields, message, example }) => {
    const current = { ...meta, ...fields, scope: 'user', version: 1 };
    const update = kind === 'quickstarts' ? { prompt: 'Show current alerts.' } : { content: 'Show current alerts.' };
    mockBackend.post.mockResolvedValue(current);
    mockBackend.put.mockResolvedValue({ ...current, ...update, version: 2 });

    render(<RecordEditors kind={kind} />);
    await screen.findByText(`No personal ${singular}s.`);
    expect(screen.getByText(example)).toBeVisible();
    expect(screen.getByText('Optional')).toBeVisible();
    expect(screen.queryByRole('button', { name: `New shared ${singular}` })).toBeNull();
    expect(mockBackend.get).toHaveBeenCalledWith(`${resources}/${kind}?scope=user`, undefined, undefined, PAGE_REQUEST);
    expect(mockBackend.get).toHaveBeenCalledWith(`${resources}/${kind}?scope=org`, undefined, undefined, PAGE_REQUEST);

    click(`New personal ${singular}`);
    change(kind === 'quickstarts' ? 'Title' : 'Name', name);
    expect(screen.getByPlaceholderText(example)).toBeRequired();
    change(message, 'Show recent alerts.');
    if (kind === 'skills') {
      change('Description', 'Inspect recent alerts.');
    }
    if (kind === 'quickstarts') {
      const user = userEvent.setup();
      const modes = screen.getByRole('radiogroup', { name: 'Mode' });
      await user.click(within(modes).getByRole('radio', { name: 'Investigation' }));
    } else {
      fireEvent.click(screen.getByLabelText(/^Enabled/));
    }
    click(`Save ${singular}`);
    await screen.findByText(`Saved ${singular}.`);
    expect(mockBackend.post).toHaveBeenCalledWith(`${resources}/${kind}`, { ...fields, scope: 'user' }, PAGE_REQUEST);

    click(`Edit ${name}`);
    expect(screen.getByLabelText(kind === 'quickstarts' ? 'Title' : 'Name', { exact: false })).toHaveValue(name);
    change(message, 'Show current alerts.');
    click(`Save ${singular}`);
    await screen.findByText(`Saved ${singular}.`);
    expect(mockBackend.put).toHaveBeenCalledWith(
      `${resources}/${kind}/${meta.id}`,
      { ...fields, ...update, version: 1 },
      PAGE_REQUEST
    );

    click(`Delete ${name}`);
    let dialog = await screen.findByRole('dialog', { name: `Delete ${singular}?` });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(mockBackend.delete).not.toHaveBeenCalled();

    click(`Delete ${name}`);
    dialog = await screen.findByRole('dialog', { name: `Delete ${singular}?` });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await screen.findByText(`Deleted ${singular}.`);
    expect(mockBackend.delete).toHaveBeenCalledWith(
      `${resources}/${kind}/${meta.id}?version=2`,
      undefined,
      PAGE_REQUEST
    );
    expect(screen.queryByText(name)).not.toBeInTheDocument();
  }
);

it('shows organization records when private identity is unavailable and keeps shared records read-only for an Editor', async () => {
  mockBackend.get
    .mockRejectedValueOnce(fail(403, 'identity_missing', 'Grafana did not provide a private identity.'))
    .mockResolvedValueOnce({ items: [orgRule] });
  render(<RecordEditors kind="rules" />);
  await screen.findByText('Private identity unavailable');
  expect(await screen.findByText('Shared example')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'New personal preference' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'New shared preference' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Delete Shared example' })).not.toBeInTheDocument();

  click('View Shared example');
  expect(screen.getByLabelText('Instruction')).toHaveAttribute('readonly');
  expect(screen.getByLabelText(/^Enabled/)).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Save preference' })).not.toBeInTheDocument();
});

it('lets an organization Admin create a shared rule with private identity unavailable', async () => {
  config.bootData.user.orgRole = OrgRole.Admin;
  mockBackend.get.mockRejectedValueOnce(fail(403, 'identity_missing', 'Private identity missing.'));
  mockBackend.post.mockResolvedValue(orgRule);
  render(<RecordEditors kind="rules" />);
  await screen.findByText('No shared preferences.');

  click('New shared preference');
  change('Name', orgRule.name);
  change('Instruction', orgRule.content);
  click('Save preference');
  await screen.findByText('Saved preference.');
  expect(mockBackend.post).toHaveBeenCalledWith(
    `${resources}/rules`,
    { scope: 'org', name: orgRule.name, content: orgRule.content, enabled: true },
    PAGE_REQUEST
  );
  expect(screen.getByRole('button', { name: 'Edit Shared example' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Delete Shared example' })).toBeEnabled();
});

it('retains the exact draft on a failed save and keeps it open while refreshing after a version conflict', async () => {
  mockBackend.get.mockResolvedValueOnce({ items: [ownRule] });
  mockBackend.put
    .mockRejectedValueOnce(fail(503, 'storage_unavailable', 'Storage is unavailable.'))
    .mockRejectedValueOnce(fail(409, 'version_conflict', 'This record has changed.'));
  render(<RecordEditors kind="rules" />);
  await screen.findByText('Personal example');

  click('Edit Personal example');
  change('Instruction', 'Keep my draft.');
  click('Save preference');
  await screen.findByText('Storage is unavailable.');
  expect(screen.getByLabelText('Instruction')).toHaveValue('Keep my draft.');
  expect(screen.queryByText('Saved preference.')).not.toBeInTheDocument();

  mockBackend.get.mockResolvedValueOnce({ items: [{ ...ownRule, version: 2, content: 'New stored content.' }] });
  click('Save preference');
  await screen.findByText('This record has changed.');
  expect(screen.getByLabelText('Instruction')).toHaveValue('Keep my draft.');
  expect(screen.getByRole('button', { name: 'Save preference' })).toBeDisabled();
  expect(screen.queryByText('Saved preference.')).not.toBeInTheDocument();

  click('Close');
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: 'Discard unsaved changes?' })).getByRole('button', {
      name: 'Discard changes',
    })
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Personal example' }));
  expect(screen.getByLabelText('Instruction')).toHaveValue('New stored content.');
});

it('preserves a dirty draft and reloads the list before an unconfirmed create can be repeated', async () => {
  mockBackend.post.mockRejectedValue(new Error('Synthetic lost response'));
  render(<RecordEditors kind="rules" />);
  await screen.findByText('No personal preferences.');
  click('New personal preference');
  change('Name', ownRule.name);
  change('Instruction', ownRule.content);
  const beforeUnload = new Event('beforeunload', { cancelable: true });
  fireEvent(window, beforeUnload);
  expect(beforeUnload.defaultPrevented).toBe(true);
  click('Cancel');
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: 'Discard unsaved changes?' })).getByRole('button', {
      name: 'Cancel',
    })
  );
  expect(screen.getByLabelText(/^Name/)).toHaveValue(ownRule.name);
  mockBackend.get.mockResolvedValueOnce({ items: [ownRule] });
  click('Save preference');
  await screen.findByText('Close this draft and check the refreshed list before creating another record.');
  expect(screen.getByRole('button', { name: 'Save preference' })).toBeDisabled();
  expect(mockBackend.post).toHaveBeenCalledTimes(1);
  // an effect sends the requests after the text has appeared
  await waitFor(() => expect(mockBackend.get).toHaveBeenCalledTimes(4));
  click('Close');
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: 'Discard unsaved changes?' })).getByRole('button', {
      name: 'Discard changes',
    })
  );
  expect(await screen.findByRole('button', { name: 'Edit Personal example' })).toBeVisible();
});

it('lets a viewer manage personal preferences and read shared ones without a second section picker', async () => {
  config.bootData.user.orgRole = OrgRole.Viewer;
  mockBackend.get.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [orgRule] });
  render(<RecordEditors kind="rules" />);
  await screen.findByText('No personal preferences.');
  expect(screen.getByRole('button', { name: 'New personal preference' })).toBeEnabled();
  expect(screen.queryByRole('group', { name: 'Record type' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'New shared preference' })).toBeNull();
  expect(screen.getByText(/Only organization admins can make changes/)).toBeVisible();
  click('View Shared example');
  expect(screen.getByLabelText('Instruction')).toHaveAttribute('readonly');
  expect(screen.queryByRole('button', { name: 'Save preference' })).toBeNull();
});
