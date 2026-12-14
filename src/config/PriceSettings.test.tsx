import { beforeEach, expect, it, vi, mock } from 'bun:test';
import React from 'react';
import { OrgRole } from '@grafana/data';
import { config } from '@grafana/runtime';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import PriceSettings from './PriceSettings';

const mockGet = vi.fn();
const mockPut = vi.fn();
const mockDelete = vi.fn();
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet, put: mockPut, delete: mockDelete }),
}));
// the shared svg mock drops the clear button's role and click handler
mock.module('react-inlinesvg', () => ({
  default: ({ title, role, className, tabIndex, onClick }: React.SVGProps<SVGSVGElement> & { title?: string }) => (
    <svg role={role} className={className} tabIndex={tabIndex} onClick={onClick}>
      {title && <title>{title}</title>}
    </svg>
  ),
}));

const path = '/api/plugins/fixture-assistant-app/resources/v1/usage/prices';
const pageHeaders = { 'X-Assistant-Page-Org': '7', 'X-Assistant-Page-Login': 'org%2Badmin' };
const request = expect.objectContaining({ headers: pageHeaders });
const catalogRates = { input: '1.20', output: '4', cacheRead: '', cacheWrite: '0' };
const catalogModel = {
  provider: 'openrouter',
  model: 'vendor/model:tag',
  source: 'catalog',
  catalogId: 'vendor/model:tag',
  rates: { ...catalogRates, cacheWrite1h: '2.50', reasoning: '9', requestUSD: '0.002' },
  tiered: true,
};
const prices = {
  enabled: true,
  connected: false,
  fetchedMs: 1760000000000,
  refreshing: false,
  items: [catalogModel, { provider: 'ollama-local', model: 'local-model', source: 'local' }],
};

function show(orgRole = OrgRole.Admin) {
  Object.assign(config.bootData.user, { isSignedIn: true, id: 3, orgId: 7, login: 'org+admin', orgRole });
  render(<PriceSettings pluginId="fixture-assistant-app" />);
}

async function openAddPrice() {
  await userEvent.click(await screen.findByRole('button', { name: 'Add price override' }));
  const dialog = await screen.findByRole('dialog', { name: 'Add price override' });
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  return within(dialog);
}

beforeEach(() => {
  mockGet.mockReset().mockResolvedValue(prices);
  mockPut.mockReset().mockResolvedValue({ ok: true });
  mockDelete.mockReset().mockResolvedValue({ ok: true });
});

it('offers no pricing controls or requests to a viewer', () => {
  show(OrgRole.Viewer);
  expect(screen.queryByRole('heading', { name: 'Model prices' })).not.toBeInTheDocument();
  expect(mockGet).not.toHaveBeenCalled();
});

it('labels catalog prices, unknown rates, and free local models', async () => {
  mockGet.mockResolvedValueOnce({ ...prices, connected: true });
  show();
  expect(await screen.findByRole('table', { name: 'USD per million tokens' })).toBeInTheDocument();
  expect(screen.getByText(/OpenRouter is connected/)).toBeInTheDocument();
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  expect(mockGet).toHaveBeenCalledWith(path, undefined, undefined, request);
  expect(screen.getByText(/actual charge reported by OpenRouter/)).toBeInTheDocument();
  const catalog = within(screen.getByRole('row', { name: (value) => value.includes(catalogModel.model) }));
  expect(screen.getByRole('columnheader', { name: 'Price per 1M input tokens' })).toBeVisible();
  expect(catalog.getByText('From OpenRouter')).toBeVisible();
  const note = catalog.getByText('These are base rates. Actual rates vary by request.');
  expect(note).not.toBeVisible();
  fireEvent.click(catalog.getByText('Advanced'));
  expect(note).toBeVisible();
  expect(catalog.getByRole('cell', { name: '$1.20' })).toBeInTheDocument();
  expect(catalog.getByRole('cell', { name: '—' })).toBeInTheDocument();
  const local = within(screen.getByRole('row', { name: (value) => value.includes('local-model') }));
  expect(local.getByText('Free (local)')).toBeInTheDocument();
  expect(local.getAllByRole('cell', { name: '$0.00' })).toHaveLength(4);
  expect(local.queryByRole('button')).not.toBeInTheDocument();
});

it('shows Ollama plan billing and allows an override for a cloud model on the local connector', async () => {
  const cloud = { provider: 'ollama-local', model: 'glm-5.3-flash:cloud', source: 'plan' };
  const rates = { input: '2', output: '10', cacheRead: '0.1', cacheWrite: '2.5' };
  mockGet.mockResolvedValueOnce({ ...prices, items: [cloud, { ...catalogModel, rates }] });
  show();
  expect(await screen.findByText('Billed by your Ollama plan')).toBeVisible();
  expect(screen.getAllByRole('cell', { name: '—' })).toHaveLength(4);
  for (const name of ['$2.00', '$10.00', '$0.10', '$2.50']) {
    expect(screen.getByRole('cell', { name })).toBeVisible();
  }
  fireEvent.click(screen.getByRole('button', { name: /Override price for glm/ }));
  expect(await screen.findByLabelText('Model ID')).toHaveValue(cloud.model);
});

it('backdates an override, displays its date, and resets it with an encoded model ID', async () => {
  const appliesFrom = '2024-06-01';
  const rates = { ...catalogRates, output: '3.000000000001', cacheRead: '0' };
  mockGet
    .mockResolvedValueOnce(prices)
    .mockResolvedValueOnce({ ...prices, items: [{ ...catalogModel, source: 'admin', rates, appliesFrom }] });
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Override price for vendor/ }));
  const edit = within(await screen.findByRole('dialog', { name: 'Override model price' }));
  const save = edit.getByRole('button', { name: 'Save price override' });
  expect(edit.getByLabelText('Provider')).toHaveValue('OpenRouter');
  expect(edit.getByLabelText('Provider')).toBeDisabled();
  expect(edit.queryByRole('button', { name: 'Clear value' })).not.toBeInTheDocument();
  expect(edit.getByLabelText('Model ID')).toHaveValue(catalogModel.model);
  expect(edit.getByLabelText('Model ID')).toBeDisabled();
  expect(save).toBeDisabled();
  fireEvent.change(edit.getByLabelText('Price per 1M tokens read from cache'), { target: { value: '0' } });
  fireEvent.change(edit.getByLabelText('Price per 1M output tokens'), { target: { value: '3e-9' } });
  expect(save).toBeDisabled();
  fireEvent.change(edit.getByLabelText('Price per 1M output tokens'), { target: { value: rates.output } });
  const date = edit.getByLabelText(/^Applies from/);
  expect(date).toHaveAttribute('min', '1970-01-01');
  fireEvent.change(date, { target: { value: '1969-12-31' } });
  expect(save).toBeDisabled();
  fireEvent.change(date, { target: { value: '9999-12-31' } });
  expect(save).toBeDisabled();
  fireEvent.change(date, { target: { value: appliesFrom } });
  expect(save).toBeEnabled();
  fireEvent.click(save);
  const reset = await screen.findByRole('button', { name: /Reset price for vendor/ });
  expect(mockPut).toHaveBeenCalledWith(
    path,
    { provider: catalogModel.provider, model: catalogModel.model, rates, appliesFrom },
    request
  );
  expect(mockGet).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Custom rate')).toBeInTheDocument();
  expect(screen.getByText(appliesFrom)).toHaveAttribute('datetime', appliesFrom);
  fireEvent.click(screen.getByRole('button', { name: /Override price for vendor/ }));
  const reopened = within(await screen.findByRole('dialog', { name: 'Override model price' }));
  expect(reopened.getByLabelText(/^Applies from/)).toHaveValue(new Date().toISOString().slice(0, 10));
  fireEvent.click(reopened.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(reset);
  await screen.findByText('From OpenRouter');
  expect(mockDelete).toHaveBeenCalledWith(path + '?provider=openrouter&model=vendor%2Fmodel%3Atag', undefined, request);
  expect(mockGet).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('button', { name: /Reset price for vendor/ })).not.toBeInTheDocument();
});

it('selects and clears a provider and closes only the open list on Escape', async () => {
  show();

  const edit = await openAddPrice();
  const provider = edit.getByRole('combobox', { name: 'Provider' });
  expect(provider).toHaveValue('');
  expect(provider).toHaveAttribute('placeholder', 'Choose a provider');
  // the virtual list needs a nonzero viewport in jsdom
  Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', { configurable: true, value: 300 });
  try {
    await userEvent.click(provider);
    await userEvent.click(await screen.findByRole('option', { name: 'Ollama (local)' }));
  } finally {
    Reflect.deleteProperty(HTMLDivElement.prototype, 'clientHeight');
  }
  await waitFor(() => expect(provider).toHaveValue('Ollama (local)'));
  expect(edit.getByText(/cloud models only/)).toBeVisible();
  await waitFor(() => expect(provider).toHaveFocus());
  await userEvent.click(provider);
  expect(provider).toHaveAttribute('aria-expanded', 'true');
  await userEvent.keyboard('{Escape}');
  expect(provider).toHaveAttribute('aria-expanded', 'false');
  expect(provider).toHaveValue('Ollama (local)');
  await waitFor(() => expect(provider).toHaveFocus());
  await userEvent.click(edit.getByRole('button', { name: 'Clear value' }));
  expect(provider).toHaveValue('');
  expect(edit.queryByText(/cloud models only/)).not.toBeInTheDocument();
  await waitFor(() => expect(provider).toHaveFocus());
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

it('adds an override for a model that is not in the table', async () => {
  const model = 'private/model';
  const rates = { input: '2', output: '3', cacheRead: '0', cacheWrite: '0' };
  const appliesFrom = new Date().toISOString().slice(0, 10);
  mockGet
    .mockResolvedValueOnce({ ...prices, items: [] })
    .mockResolvedValueOnce({ ...prices, items: [{ provider: 'custom', model, source: 'admin', rates, appliesFrom }] });
  show();

  const edit = await openAddPrice();
  expect(edit.getByLabelText(/^Applies from/)).toHaveValue(appliesFrom);
  expect(edit.getByLabelText(/^Applies from/)).toHaveAttribute('max', appliesFrom);
  const provider = edit.getByRole('combobox', { name: 'Provider' });
  provider.focus();
  await userEvent.keyboard('{ArrowDown}');
  expect(provider).toHaveAttribute('aria-expanded', 'true');
  await userEvent.keyboard('custom{Enter}');
  expect(provider).toHaveValue('Custom OpenAI-compatible');
  await waitFor(() => expect(provider).toHaveFocus());
  fireEvent.change(edit.getByLabelText('Model ID'), { target: { value: model } });
  fireEvent.change(edit.getByLabelText('Price per 1M input tokens'), { target: { value: rates.input } });
  fireEvent.change(edit.getByLabelText('Price per 1M output tokens'), { target: { value: rates.output } });
  fireEvent.change(edit.getByLabelText('Price per 1M tokens read from cache'), { target: { value: rates.cacheRead } });
  fireEvent.change(edit.getByLabelText('Price per 1M tokens saved to cache'), { target: { value: rates.cacheWrite } });
  fireEvent.click(edit.getByRole('button', { name: 'Save price override' }));
  expect(provider).toBeDisabled();
  expect(edit.queryByRole('button', { name: 'Clear value' })).not.toBeInTheDocument();
  expect(await screen.findByRole('rowheader', { name: model })).toBeInTheDocument();
  expect(mockPut).toHaveBeenCalledWith(path, { provider: 'custom', model, rates, appliesFrom }, request);
});

it('reloads a refreshing catalog and saves the catalog preference independently', async () => {
  mockGet
    .mockResolvedValueOnce({ ...prices, refreshing: true })
    .mockResolvedValueOnce(prices)
    .mockResolvedValueOnce({ ...prices, enabled: false });
  show();
  expect(await screen.findByText(/Updating the OpenRouter catalog/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Reload prices' }));
  expect(await screen.findByText(/Catalog updated/)).toBeInTheDocument();
  const catalog = screen.getByRole('switch', { name: 'Get default prices from OpenRouter' });
  expect(catalog).toBeChecked();
  fireEvent.click(catalog);
  await waitFor(() => expect(catalog).not.toBeChecked());
  expect(mockPut).toHaveBeenCalledWith(path, { enabled: false }, request);
  expect(mockGet).toHaveBeenCalledTimes(3);
});

it('clears the grid if a save succeeds and the following read fails', async () => {
  mockGet.mockResolvedValueOnce(prices).mockRejectedValueOnce(new Error('failed read'));
  show();
  fireEvent.click(await screen.findByRole('switch', { name: 'Get default prices from OpenRouter' }));
  expect(await screen.findByText('Price settings changed. Reload prices to see the result.')).toBeInTheDocument();
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Reload prices' }));
  expect(await screen.findByRole('table')).toBeInTheDocument();
});
