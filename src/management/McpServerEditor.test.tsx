import { afterEach, beforeEach, expect, it, vi, mock } from 'bun:test';
import { type AnyMock } from '../testMocks';
import React from 'react';
import { OrgRole } from '@grafana/data';
import { config, type BackendSrv } from '@grafana/runtime';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { PLUGIN_ID } from '../constants';
import type { McpServer } from '../contracts';
import { mcpSource } from '../tools/mcp';
import { McpServerEditor } from './McpServerEditor';

const mockBackend = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
} satisfies Record<'get' | 'post' | 'put' | 'delete', AnyMock>;

mock.module('@grafana/runtime', () => ({
  getBackendSrv: (): Partial<BackendSrv> => mockBackend,
}));

const base = `/api/plugins/${PLUGIN_ID}/resources/v1/mcp`;
const stamp = '2026-01-01T00:00:00Z';
const own: McpServer = {
  id: 'personal-fixture',
  scope: 'user',
  version: 1,
  createdAt: stamp,
  updatedAt: stamp,
  name: 'Personal metrics',
  url: 'https://metrics.example/mcp',
  enabled: true,
  headers: [
    { name: 'Authorization', isSet: true },
    { name: 'X-Region', isSet: false },
  ],
  autoApprovedTools: ['archived_query'],
};
const shared: McpServer = { ...own, id: 'shared-fixture', scope: 'org', name: 'Shared inventory' };
const dummyValue = 'synthetic header value';
/** Options of a request that names the user of the page. */
const PAGE_REQUEST = expect.objectContaining({
  headers: { 'X-Assistant-Page-Org': '1', 'X-Assistant-Page-Login': 'alice' },
});
const originalUser = { ...config.bootData.user };
const tool = {
  name: 'inspect_sensor',
  description: '<b>Synthetic tool</b> ' + 'Inspect alert counts. '.repeat(40),
  serverId: own.id,
  serverVersion: own.version,
  parameters: { type: 'object' },
  readOnlyHint: true,
};

function failure(status: number, code: string, message: string) {
  return { status, data: { error: { code, message } } };
}

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label, { exact: false }), { target: { value } });
}

function button(name: string) {
  return screen.getByRole('button', { name });
}

function advancedSummary() {
  return screen.getByText('Advanced', { selector: 'summary' });
}

beforeEach(() => {
  for (const method of Object.values(mockBackend)) {
    method.mockReset();
  }
  Object.assign(config.bootData.user, { isSignedIn: true, orgId: 1, id: 1, login: 'alice', orgRole: OrgRole.Editor });
  mockBackend.get.mockImplementation((path: string) => {
    if (path === `${base}/servers?scope=user`) {
      return Promise.resolve({ items: [own] });
    }
    if (path === `${base}/servers?scope=org`) {
      return Promise.resolve({ items: [shared] });
    }
    throw new Error('Unexpected GET');
  });
});

afterEach(() => {
  Object.assign(config.bootData.user, originalUser);
  vi.restoreAllMocks();
});

it('explains that both lists can be empty and that Grafana already works', async () => {
  mockBackend.get.mockResolvedValue({ items: [] });
  render(<McpServerEditor />);
  expect(screen.getByRole('heading', { name: 'Extra services' })).toBeInTheDocument();
  expect(screen.getByText('Optional')).toBeInTheDocument();
  expect(screen.getByText(/Grafana data, dashboards and queries are built in/)).toBeInTheDocument();
  expect(screen.getByText(/ticket system so the assistant can use its tools/)).toBeVisible();
  expect(await screen.findByText(/No personal services.*still use Grafana/)).toBeVisible();
  expect(screen.getByText(/No shared services.*inventory system/)).toBeInTheDocument();
  expect(button('Add personal service')).toBeEnabled();
  expect(button('Check connections')).toBeDisabled();
  expect(button('Check connections')).toHaveAccessibleDescription('Save and enable a service to check its connection.');
});

it('says to sign in again when Grafana is signed in as another user than the page', async () => {
  const other = failure(403, 'identity_changed', 'From the backend.');
  mockBackend.get.mockImplementation((path: string) =>
    path === `${base}/servers?scope=org` ? Promise.resolve({ items: [shared] }) : Promise.reject(other)
  );
  mockBackend.post.mockRejectedValue(other);
  render(<McpServerEditor />);
  expect(await screen.findByText(/Sign in again as the user of this page/)).toBeInTheDocument();
  expect(mockBackend.get).toHaveBeenCalledWith(`${base}/servers?scope=user`, undefined, undefined, PAGE_REQUEST);
  fireEvent.click(button('Check connections'));
  await waitFor(() => expect(screen.getAllByText(/Sign in again as the user of this page/)).toHaveLength(2));
  expect(mockBackend.get).toHaveBeenLastCalledWith(`${base}/tools`, undefined, undefined, PAGE_REQUEST);
});

it('lets an admin register and delete a shared server with the U6 request shapes', async () => {
  const changed = vi.spyOn(mcpSource, 'registrationsChanged');
  config.bootData.user.orgRole = OrgRole.Admin;
  const created = { ...shared, id: 'new-fixture', name: 'Synthetic status', headers: [], autoApprovedTools: [] };
  mockBackend.post.mockResolvedValue(created);
  mockBackend.delete.mockResolvedValue(undefined);
  render(<McpServerEditor />);
  await screen.findByText(shared.name);
  fireEvent.click(button('Add shared service'));
  change('Name', created.name);
  change('Service address', created.url);
  fireEvent.click(button('Save service'));
  await screen.findByText('Service added.');
  expect(changed).toHaveBeenCalledTimes(1);
  expect(mockBackend.post).toHaveBeenCalledWith(
    `${base}/servers`,
    { scope: 'org', name: created.name, url: created.url, enabled: true, headers: [], autoApprovedTools: [] },
    PAGE_REQUEST
  );

  fireEvent.click(button(`Delete ${created.name}`));
  const dialog = await screen.findByRole('dialog', { name: 'Delete service?' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
  await screen.findByText('Service deleted.');
  expect(changed).toHaveBeenCalledTimes(2);
  expect(mockBackend.delete).toHaveBeenCalledWith(`${base}/servers/${created.id}?version=1`, undefined, PAGE_REQUEST);
});

it('says to sign in again when a save is refused for another signed-in user', async () => {
  mockBackend.post.mockRejectedValue(failure(403, 'identity_changed', 'From the backend.'));
  render(<McpServerEditor />);
  await screen.findByText(own.name);
  fireEvent.click(button('Add personal service'));
  change('Name', 'Synthetic status');
  change('Service address', 'https://status.example/mcp');
  fireEvent.click(button('Save service'));
  expect(await screen.findByText(/Sign in again as the user of this page/)).toBeInTheDocument();
  expect(mockBackend.post).toHaveBeenCalledWith(`${base}/servers`, expect.any(Object), PAGE_REQUEST);
});

it('lets a reader discover shared tools when private identity is unavailable', async () => {
  config.bootData.user.orgRole = OrgRole.Viewer;
  mockBackend.get
    .mockReset()
    .mockRejectedValueOnce(failure(403, 'identity_missing', 'Identity failure'))
    .mockResolvedValueOnce({ items: [shared] })
    .mockResolvedValueOnce({ actor: '', items: [{ ...tool, serverId: shared.id }], failures: [] });
  render(<McpServerEditor />);
  expect(
    await screen.findByText('Private identity unavailable. Check your Grafana session and retry.')
  ).toBeInTheDocument();
  expect(button('Add personal service')).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Add shared service' })).toBeNull();
  expect(screen.queryByRole('button', { name: `Delete ${shared.name}` })).toBeNull();
  fireEvent.click(button('Check connections'));
  await screen.findByText('Enabled · 1 tool');
  expect(screen.getByRole('status')).toHaveTextContent('1 tool available.');
  fireEvent.click(button(`View ${shared.name}`));
  expect(screen.getByLabelText('Service address', { exact: false })).toHaveAttribute('readonly');
  expect(screen.getByText(/Only organization admins can make changes/)).toBeVisible();
  expect(screen.getByText('Request headers')).not.toBeVisible();
  expect(screen.getByText('Tool approvals')).not.toBeVisible();
  fireEvent.click(advancedSummary());
  expect(screen.getByText('Set', { exact: true })).toBeInTheDocument();
  expect(screen.getByText('Unset', { exact: true })).toBeInTheDocument();
  expect(screen.getByText('archived_query')).toBeInTheDocument();
  expect(screen.getByText(tool.name)).toBeInTheDocument();
  expect(screen.queryByRole('checkbox', { name: /Skip approval/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add header' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Save service' })).toBeNull();
});

it('shows mixed discovery, treats only false as waived, and gives managers control of named exceptions', async () => {
  const changed = vi.spyOn(mcpSource, 'registrationsChanged');
  mockBackend.get.mockImplementation((path: string) => {
    switch (path) {
      case `${base}/servers?scope=user`:
        return Promise.resolve({ items: [own] });
      case `${base}/servers?scope=org`:
        return Promise.resolve({ items: [shared] });
      case `${base}/tools`:
        return Promise.resolve({
          actor: 'me',
          items: [
            { ...tool, requiresApproval: 'false' },
            { ...tool, name: 'default_required' },
            { ...tool, name: 'locally_waived', readOnlyHint: false, requiresApproval: false },
          ],
          failures: [
            { serverId: shared.id, error: { code: 'destination_denied', message: 'Check the allowed origins.' } },
          ],
        });
      default:
        throw new Error('Unexpected GET');
    }
  });
  mockBackend.put.mockResolvedValue({ ...own, version: 2, autoApprovedTools: [tool.name] });
  render(<McpServerEditor />);
  await screen.findByText(own.name);
  expect(mockBackend.get).toHaveBeenCalledTimes(2);
  fireEvent.click(button('Check connections'));
  await screen.findByText('Check the allowed origins.');
  expect(mockBackend.get).toHaveBeenNthCalledWith(3, `${base}/tools`, undefined, undefined, PAGE_REQUEST);
  expect(screen.getByRole('status')).toHaveTextContent('3 tools available. Some connections failed.');
  fireEvent.click(button(`View ${shared.name}`));
  expect(screen.getByText('Check the allowed origins.')).toBeVisible();
  expect(screen.getByText('Tool approvals')).not.toBeVisible();
  fireEvent.click(button('Close'));
  fireEvent.click(button(`Edit ${own.name}`));
  fireEvent.click(advancedSummary());
  expect(screen.getAllByText('Approval required')).toHaveLength(2);
  expect(screen.getByText('Approval skipped')).toBeInTheDocument();
  expect(screen.getAllByText('Service reports read-only')).toHaveLength(2);
  const [description] = screen.getAllByText(/^<b>Synthetic tool<\/b>/);
  expect(description.querySelector('b')).toBeNull();
  expect(description.textContent?.length).toBeLessThanOrEqual(600);
  expect(description.textContent).toContain('[truncated:');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Skip approval for archived_query' }));
  const exception = screen.getByRole('checkbox', { name: `Skip approval for ${tool.name}` });
  expect(exception).toHaveAccessibleDescription(
    'The assistant can then run this tool with any inputs it chooses, including inputs that make changes.'
  );
  fireEvent.click(exception);
  fireEvent.click(advancedSummary());
  fireEvent.click(button('Save service'));
  await screen.findByText('Service saved.');
  expect(changed).toHaveBeenCalledTimes(1);
  expect(mockBackend.put).toHaveBeenCalledWith(
    `${base}/servers/${own.id}`,
    {
      version: 1,
      name: own.name,
      url: own.url,
      enabled: true,
      headers: [{ name: 'Authorization' }, { name: 'X-Region' }],
      autoApprovedTools: [tool.name],
    },
    PAGE_REQUEST
  );
  expect(mockBackend.get).toHaveBeenCalledTimes(3);
  expect(mockBackend.post).not.toHaveBeenCalled();
});

it('keeps masked headers when Advanced closes and clears them when the service origin changes', async () => {
  const saved = {
    ...own,
    url: 'https://different.example:8443/mcp',
    version: 2,
    headers: [
      { name: 'Authorization', isSet: true },
      { name: 'X-Synthetic', isSet: true },
    ],
    autoApprovedTools: [],
  };
  mockBackend.put.mockRejectedValueOnce(failure(400, 'invalid_request', dummyValue)).mockResolvedValueOnce(saved);
  const { container } = render(<McpServerEditor />);
  fireEvent.click(await screen.findByRole('button', { name: `Edit ${own.name}` }));
  fireEvent.click(advancedSummary());
  fireEvent.click(button('Enter value for Authorization'));
  change('New value for Authorization', dummyValue);
  fireEvent.click(button('Add header'));
  change('Header name', 'X-Synthetic');
  change('New value for X-Synthetic', dummyValue);
  expect(container.innerHTML).not.toContain(dummyValue);
  expect(screen.getByLabelText('New value for Authorization')).toHaveAttribute('type', 'password');

  fireEvent.click(advancedSummary());
  change('Service address', 'https://METRICS.example:443/other-path');
  expect(screen.getByLabelText('New value for Authorization')).not.toBeVisible();
  expect(screen.getByLabelText('New value for Authorization')).toHaveValue(dummyValue);
  fireEvent.click(button('Save service'));
  await screen.findByText('Your draft is still open.');
  expect(screen.getByLabelText('New value for Authorization')).toHaveValue(dummyValue);
  expect(container.innerHTML).not.toContain(dummyValue);

  change('Service address', saved.url);
  expect(
    screen.getByText('Saving this address change clears saved header values and approval exceptions.')
  ).toBeVisible();
  fireEvent.click(advancedSummary());
  expect(screen.queryByLabelText('New value for Authorization')).toBeNull();
  expect(screen.getByLabelText('New value for X-Synthetic')).toHaveValue('');
  expect(screen.getByRole('checkbox', { name: 'Skip approval for archived_query' })).toBeDisabled();
  fireEvent.click(button('Remove header X-Region'));
  fireEvent.click(button('Enter value for Authorization'));
  change('New value for Authorization', 'new synthetic value');
  change('New value for X-Synthetic', 'new auxiliary value');
  fireEvent.click(button('Save service'));
  await screen.findByText('Service saved.');
  expect(mockBackend.put).toHaveBeenLastCalledWith(
    `${base}/servers/${own.id}`,
    {
      version: 1,
      name: own.name,
      url: saved.url,
      enabled: true,
      headers: [
        { name: 'Authorization', value: 'new synthetic value' },
        { name: 'X-Synthetic', value: 'new auxiliary value' },
      ],
      autoApprovedTools: [],
    },
    PAGE_REQUEST
  );
  fireEvent.click(button(`Edit ${own.name}`));
  expect(screen.queryByText('archived_query')).toBeNull();
  expect(container.querySelector('input[type=password]')).toBeNull();
});

it('reopens Advanced when a required header value is missing at save', async () => {
  render(<McpServerEditor />);
  fireEvent.click(await screen.findByRole('button', { name: `Edit ${own.name}` }));
  fireEvent.click(advancedSummary());
  fireEvent.click(button('Enter value for Authorization'));
  fireEvent.click(advancedSummary());
  expect(screen.getByLabelText('New value for Authorization')).not.toBeVisible();
  fireEvent.click(button('Save service'));
  expect(screen.getByLabelText('New value for Authorization')).toBeVisible();
  expect(screen.getByLabelText('New value for Authorization')).toBeInvalid();
  expect(mockBackend.put).not.toHaveBeenCalled();
});

it('reopens the refreshed version after conflict and can clear an unavailable tool exception', async () => {
  mockBackend.put
    .mockRejectedValueOnce(failure(409, 'version_conflict', 'Outdated'))
    .mockResolvedValueOnce({ ...own, version: 3, autoApprovedTools: [] });
  render(<McpServerEditor />);
  fireEvent.click(await screen.findByRole('button', { name: `Edit ${own.name}` }));
  fireEvent.click(advancedSummary());
  mockBackend.get.mockResolvedValueOnce({ items: [{ ...own, version: 2 }] }).mockResolvedValueOnce({ items: [shared] });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Skip approval for archived_query' }));
  fireEvent.click(button('Save service'));
  await screen.findByText('This service changed since you opened it. Reopen it before saving.');
  expect(button('Save service')).toBeDisabled();
  expect(screen.getByRole('checkbox', { name: 'Skip approval for archived_query' })).not.toBeChecked();
  fireEvent.click(button('Close'));
  const dialog = await screen.findByRole('dialog', { name: 'Discard service changes?' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  expect(button('Save service')).toBeDisabled();
  fireEvent.click(button('Close'));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: 'Discard service changes?' })).getByRole('button', {
      name: 'Discard changes',
    })
  );
  fireEvent.click(await screen.findByRole('button', { name: `Edit ${own.name}` }));
  fireEvent.click(advancedSummary());
  fireEvent.click(screen.getByRole('checkbox', { name: 'Skip approval for archived_query' }));
  fireEvent.click(button('Save service'));
  await screen.findByText('Service saved.');
  expect(mockBackend.put).toHaveBeenLastCalledWith(
    `${base}/servers/${own.id}`,
    expect.objectContaining({ version: 2, autoApprovedTools: [] }),
    PAGE_REQUEST
  );
});

it('refreshes and blocks repeat creation when the response was lost', async () => {
  const changed = vi.spyOn(mcpSource, 'registrationsChanged');
  mockBackend.post.mockRejectedValue(new Error('Synthetic lost response'));
  render(<McpServerEditor />);
  await screen.findByText(own.name);
  fireEvent.click(button('Add personal service'));
  change('Name', 'Synthetic lost response');
  change('Service address', own.url);
  fireEvent.click(button('Save service'));
  await screen.findByText('Could not confirm creation. Check the refreshed list before adding this service again.');
  expect(changed).toHaveBeenCalledTimes(1);
  expect(button('Save service')).toBeDisabled();
  expect(screen.getByLabelText('Name')).toHaveValue('Synthetic lost response');
  await waitFor(() => expect(mockBackend.get).toHaveBeenCalledTimes(4));
  expect(mockBackend.post).toHaveBeenCalledTimes(1);
});

it.each(['update', 'delete'])(
  'refreshes the chat catalog when the outcome of a server %s is unknown',
  async (operation) => {
    const changed = vi.spyOn(mcpSource, 'registrationsChanged');
    const lost = new Error('Synthetic lost response');
    mockBackend.put.mockRejectedValue(lost);
    mockBackend.delete.mockRejectedValue(lost);
    render(<McpServerEditor />);
    await screen.findByText(own.name);
    if (operation === 'update') {
      fireEvent.click(button(`Edit ${own.name}`));
      change('Name', 'Updated personal metrics');
      fireEvent.click(button('Save service'));
    } else {
      fireEvent.click(button(`Delete ${own.name}`));
      const dialog = await screen.findByRole('dialog', { name: 'Delete service?' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    }
    await screen.findByText('Could not confirm the change. Check the refreshed list before trying again.');
    expect(changed).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockBackend.get).toHaveBeenCalledTimes(4));
  }
);
