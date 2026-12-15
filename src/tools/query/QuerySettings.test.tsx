import { beforeEach, expect, it, vi, mock } from 'bun:test';
import { mocked } from '../../testMocks';
import React from 'react';
import { AppPlugin, PluginType, type AppPluginMeta } from '@grafana/data';
import { updateAppPluginSettings } from '@grafana/runtime';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import QuerySettings from './QuerySettings';

const mockGet = vi.fn();
const mockList = vi.fn();

mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet }),
  getDataSourceSrv: () => ({ getList: mockList }),
  updateAppPluginSettings: vi.fn(),
}));

const update = mocked(updateAppPluginSettings);

const sources = [
  { uid: 'zeta', name: 'Zeta', type: 'mysql' },
  { uid: 'prom', name: 'Metrics', type: 'prometheus' },
  { uid: 'alpha', name: 'Alpha', type: 'grafana-postgresql-datasource' },
  { uid: 'ms', name: 'Mid', type: 'mssql' },
];

const META: AppPluginMeta = {
  id: 'fixture-assistant-app',
  name: 'Fixture',
  type: PluginType.app,
  info: {
    author: { name: 'Fixture' },
    description: '',
    links: [],
    logos: { small: '', large: '' },
    screenshots: [],
    updated: '',
    version: '0.1.0',
  },
  module: '',
  baseUrl: '',
  enabled: true,
  jsonData: {},
};

function show(before?: Partial<AppPluginMeta>, shared?: Partial<AppPluginMeta>) {
  const plugin = new AppPlugin();
  plugin.meta = { ...META, ...before };
  let persisted = { ...plugin.meta, ...shared };
  mockGet.mockImplementation(() => Promise.resolve(persisted));
  update.mockImplementation(async (_id, data) => {
    persisted = { ...persisted, ...data } as AppPluginMeta;
    return persisted;
  });
  render(<QuerySettings plugin={plugin} query={{}} />);
}

const box = (name: RegExp) => screen.getByRole('checkbox', { name });
const saveButton = () => screen.getByRole('button', { name: /^Sav/ });

beforeEach(() => {
  vi.clearAllMocks();
  mockList.mockReturnValue(sources);
});

it('lists only SQL types, sorted by name, with type and uid', () => {
  show();
  const names = screen.getAllByRole('checkbox').map((item) => (item as HTMLInputElement).labels?.[0]?.textContent);
  expect(names).toEqual([
    expect.stringContaining('Alpha'),
    expect.stringContaining('Mid'),
    expect.stringContaining('Zeta'),
  ]);
  expect(screen.getByText('mysql, zeta')).toBeInTheDocument();
  expect(screen.queryByText(/Metrics/)).not.toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'SQL queries without approval' })).toBeInTheDocument();
});

it('explains an organization without SQL sources', () => {
  mockList.mockReturnValue([sources[1]]);
  show();
  expect(
    screen.getByText('This organization has no PostgreSQL, MySQL or Microsoft SQL Server data source.')
  ).toBeInTheDocument();
});

it('asks to check the mark again after a change of the source', () => {
  show();
  expect(
    screen.getByText(/Verify read-only access again after changing the database account or server address/)
  ).toBeInTheDocument();
});

it('marks nothing by default', () => {
  show();
  screen.getAllByRole('checkbox').forEach((item) => expect(item).not.toBeChecked());
  expect(saveButton()).toBeDisabled();
});

it('counts a broken stored value as nothing marked', () => {
  show({ jsonData: { readOnlySqlSources: ['alpha', 7] } });
  screen.getAllByRole('checkbox').forEach((item) => expect(item).not.toBeChecked());
});

it('saves the marked list and keeps every other setting', async () => {
  show(
    { jsonData: { readOnlySqlSources: ['zeta'] } },
    {
      enabled: false,
      jsonData: { readOnlySqlSources: ['zeta'], modelEndpoint: 'https://model.example/v1', added: { later: 1 } },
    }
  );
  fireEvent.click(box(/Alpha/));
  expect(saveButton()).toBeEnabled();
  fireEvent.click(saveButton());
  await screen.findByText('Query settings saved.');
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0]).toEqual([
    'fixture-assistant-app',
    {
      enabled: false,
      jsonData: {
        readOnlySqlSources: ['zeta', 'alpha'],
        modelEndpoint: 'https://model.example/v1',
        added: { later: 1 },
      },
    },
  ]);
  expect(update.mock.calls[0]?.[1]).not.toHaveProperty('secureJsonData');
  expect(box(/Alpha/)).toBeChecked();
  expect(saveButton()).toBeDisabled();
});

it('saves nothing when the stored list changed meanwhile', async () => {
  show({ jsonData: {} }, { jsonData: { readOnlySqlSources: ['zeta'] } });
  fireEvent.click(box(/Alpha/));
  fireEvent.click(saveButton());
  await screen.findByText('The saved query settings changed. Review the current list and apply your edits again.');
  expect(update).not.toHaveBeenCalled();
  expect(box(/Zeta/)).toBeChecked();
  expect(box(/Alpha/)).not.toBeChecked();
});

it('keeps the edits when Grafana acknowledges but does not store the marked sources', async () => {
  show();
  update.mockImplementationOnce(async (_, data) => ({ ...META, ...data }));
  fireEvent.click(box(/Alpha/));
  fireEvent.click(saveButton());
  await screen.findByText(
    'Could not confirm that the query settings were saved. Reload the page before making more changes.'
  );
  expect(saveButton()).toBeEnabled();
});

it('reports a failed save and keeps the edits', async () => {
  show();
  update.mockRejectedValueOnce(new Error('fixture failure'));
  fireEvent.click(box(/Alpha/));
  fireEvent.click(saveButton());
  await screen.findByText(
    'Could not confirm that the query settings were saved. Reload the page before making more changes.'
  );
  expect(box(/Alpha/)).toBeChecked();
  expect(saveButton()).toBeEnabled();
});

it('shows a marked source that no longer exists and lets it be removed', async () => {
  show({ jsonData: { readOnlySqlSources: ['gone'] } });
  const gone = box(/gone \(no longer exists\)/);
  expect(gone).toBeChecked();
  fireEvent.click(gone);
  fireEvent.click(saveButton());
  await screen.findByText('Query settings saved.');
  expect(update.mock.calls[0]?.[1].jsonData).toEqual({ readOnlySqlSources: [] });
  expect(screen.queryByText(/no longer exists/)).not.toBeInTheDocument();
});

it('disables the button while saving', async () => {
  show();
  let finish: () => void = () => {};
  const saved: AppPluginMeta = { ...META, jsonData: { readOnlySqlSources: ['alpha'] } };
  update.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    mockGet.mockResolvedValue(saved);
    return saved;
  });
  fireEvent.click(box(/Alpha/));
  fireEvent.click(saveButton());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled());
  finish();
  await screen.findByText('Query settings saved.');
});

it('toggles a checkbox with the keyboard', async () => {
  const user = userEvent.setup();
  show();
  await user.tab();
  expect(screen.getByRole('link', { name: 'Open assistant' })).toHaveFocus();
  await user.tab();
  expect(box(/Alpha/)).toHaveFocus();
  await user.keyboard(' ');
  expect(box(/Alpha/)).toBeChecked();
  expect(saveButton()).toBeEnabled();
});
