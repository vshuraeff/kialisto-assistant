import { afterEach, beforeEach, expect, it, vi, mock } from 'bun:test';
import React from 'react';
import { OrgRole } from '@grafana/data';
import { config } from '@grafana/runtime';
import { render, screen, fireEvent } from '@testing-library/react';
import BillingSettings from './BillingSettings';
import { BillingComparison, type BillingReport } from '../pages/BillingComparison';

const mockGet = vi.fn();
const mockPost = vi.fn();
const mockSave = vi.fn();
const mockPut = vi.fn();
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet, post: mockPost, put: mockPut }),
  updateAppPluginSettings: (...args: unknown[]) => mockSave(...args),
}));
const meta = { id: 'test-app', enabled: true, jsonData: { other: 42 } };
const rates = { input: '2.40', output: '12', cacheRead: '0.24', cacheWrite: '3' };
const report: BillingReport = {
  status: 'ready',
  legacy: false,
  checked: Date.UTC(2026, 9, 5),
  refreshed: Date.UTC(2026, 9, 4),
  rows: [
    { day: Date.UTC(2026, 9, 4), model: 'sonnet', estimate: '1', billed: null, difference: null, unknown: 1 },
    { day: Date.UTC(2026, 9, 3), model: 'sonnet', estimate: '1', billed: '0.8', difference: '-0.2', unknown: 0 },
  ],
  discounts: [{ model: 'sonnet', rates, percent: '20.00' }],
};
const original = config.bootData.user;
beforeEach(() => {
  config.bootData.user = { ...original, isSignedIn: true, orgRole: OrgRole.Admin, id: 1, orgId: 2, login: 'admin' };
  mockGet.mockResolvedValue(meta);
  mockSave.mockImplementation(async (_, data) => {
    const saved = {
      ...meta,
      jsonData: data.jsonData,
      secureJsonFields: { anthropicAdminKey: Boolean(data.secureJsonData?.anthropicAdminKey) },
    };
    mockGet.mockResolvedValue(saved);
    return saved;
  });
  mockPost.mockResolvedValue({
    keys: [{ id: 'a', name: 'App', partial_key_hint: 'abc...1234' }],
    workspaces: [{ id: 'w', name: 'Workspace' }],
    match: 'a',
  });
});
afterEach(() => {
  config.bootData.user = original;
  vi.clearAllMocks();
});

it('keeps billing settings and charges out of non-admin views', () => {
  config.bootData.user.orgRole = OrgRole.Editor;
  const { container } = render(
    <>
      <BillingSettings meta={meta} />
      <BillingComparison report={report} className="" />
    </>
  );
  expect(container).toBeEmptyDOMElement();
});
it('tests the key, preselects a unique match and saves the secret separately', async () => {
  render(<BillingSettings meta={meta} />);
  const field = screen.getByLabelText('Anthropic Admin API key');
  expect(field).toHaveAttribute('type', 'password');
  fireEvent.change(field, { target: { value: 'fixture-only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Test' }));
  expect(await screen.findByRole('checkbox', { name: /App/ })).toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Workspace' }));
  fireEvent.click(screen.getByText('Save billing settings'));
  await screen.findByText('Billing settings saved.');
  expect(mockSave).toHaveBeenCalledWith('test-app', {
    enabled: true,
    jsonData: { other: 42, anthropicBilling: { keys: ['a'], workspaces: ['w'] } },
    secureJsonData: { anthropicAdminKey: 'fixture-only' },
  });
  expect(field).toHaveValue('');
});
it('disconnects billing when it is the only public setting', async () => {
  const billing = {
    ...meta,
    jsonData: { anthropicBilling: { keys: ['a'], workspaces: [] } },
    secureJsonFields: { anthropicAdminKey: true },
  };
  mockGet.mockResolvedValue(billing);
  render(<BillingSettings meta={billing} />);
  fireEvent.click(screen.getByText('Disconnect billing'));
  await screen.findByText(/Billing sync stopped/);
  expect(mockSave.mock.calls[0][1].jsonData).toEqual({ usageRetentionDays: 90 });
});

it('does not claim a key was removed when Grafana still reports it', async () => {
  const billing = { ...meta, secureJsonFields: { anthropicAdminKey: true } };
  mockGet.mockResolvedValue(billing);
  mockSave.mockResolvedValueOnce(meta);
  render(<BillingSettings meta={billing} />);
  fireEvent.click(screen.getByText('Disconnect billing'));
  await screen.findByText(
    'Could not confirm that billing settings were saved. Reload the page before making more changes.'
  );
});

it('requires a choice if no hint matched, and forgets the selection on key edit', async () => {
  mockPost.mockResolvedValueOnce({ keys: [{ id: 'a', name: 'App' }], workspaces: [] });
  render(<BillingSettings meta={{ ...meta, secureJsonFields: { anthropicAdminKey: true } }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Test' }));
  expect(await screen.findByRole('button', { name: 'Save billing settings' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Anthropic Admin API key'), { target: { value: 'new' } });
  expect(screen.queryByText('Save billing settings')).not.toBeInTheDocument();
});
it('distinguishes incomplete days and sends the discounted rates with the chosen date', async () => {
  render(<BillingComparison report={report} className="" />);
  expect(screen.getByRole('link', { name: 'Billing settings' })).toHaveAttribute(
    'href',
    '/plugins/vshuraeff-kialisto-app?page=model'
  );
  expect(screen.getByText('Not billed yet')).toBeVisible();
  expect(screen.getByText('$0.80')).toBeVisible();
  expect(screen.getAllByText('≈ $1.00')).toHaveLength(2);
  expect(screen.getByText('Price unknown for 1 request (not included)')).toBeVisible();
  expect(screen.getByText('≈ -$0.20')).toBeVisible();
  fireEvent.change(screen.getByLabelText(/Applies from/), { target: { value: '2026-01-01' } });
  fireEvent.click(screen.getByText('Use as my price'));
  await screen.findByText(/Saved. Refresh Usage/);
  expect(mockPut).toHaveBeenCalledWith(
    expect.stringContaining('/usage/prices'),
    { provider: 'anthropic', model: 'sonnet', rates, appliesFrom: '2026-01-01' },
    expect.anything()
  );
});
