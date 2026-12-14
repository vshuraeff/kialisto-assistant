import { expect, it, vi, mock } from 'bun:test';
import { mocked } from '../testMocks';
import React from 'react';
import { AppPlugin, OrgRole, PluginType, type AppPluginMeta } from '@grafana/data';
import { config, updateAppPluginSettings } from '@grafana/runtime';
import { fireEvent, render, screen } from '@testing-library/react';

import StorageSettings from './StorageSettings';

const mockGet = vi.fn();
const mockPost = vi.fn();
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet, post: mockPost }),
  updateAppPluginSettings: vi.fn(),
}));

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

const storage = { host: 'db.example.com', port: 5432, database: 'records', user: 'assistant' };
const update = mocked(updateAppPluginSettings);

function show(role = OrgRole.Admin, enabled = true) {
  vi.resetAllMocks();
  config.bootData.user.orgRole = role;
  const plugin = new AppPlugin();
  plugin.meta = { ...META, jsonData: { storage } };
  mockGet
    .mockResolvedValueOnce({ enabled })
    .mockResolvedValue({ ...META, jsonData: { storage, readOnlySqlSources: ['metrics'] } });
  update.mockResolvedValue(plugin.meta);
  render(<StorageSettings plugin={plugin} query={{}} />);
}

it('tests before saving and keeps the password out of public settings', async () => {
  show();
  const save = screen.getByRole('button', { name: 'Save storage settings' });
  expect(save).toBeDisabled();
  mockPost.mockResolvedValue({ ready: true });
  fireEvent.change(await screen.findByLabelText(/CA certificate/), { target: { value: 'test-ca' } });
  fireEvent.change(screen.getByLabelText('Database password'), { target: { value: 'fixture' } });
  fireEvent.click(screen.getByText('Test connection'));
  await screen.findByText(/Connection successful/);
  expect(mockPost).toHaveBeenCalledWith(
    '/api/plugins/fixture-assistant-app/resources/v1/storage/test',
    { storage, password: 'fixture', ca: 'test-ca' },
    { showErrorAlert: false }
  );
  fireEvent.change(screen.getByLabelText('Server address'), { target: { value: 'new.example.com' } });
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByText('Test connection'));
  await screen.findByText(/Connection successful/);
  fireEvent.click(save);
  await screen.findByText('Storage settings saved.');
  const changed = { ...storage, host: 'new.example.com' };
  expect(update).toHaveBeenCalledWith(META.id, {
    enabled: true,
    jsonData: { storage: changed, readOnlySqlSources: ['metrics'] },
    secureJsonData: { storageCredential: JSON.stringify({ storage: changed, password: 'fixture', ca: 'test-ca' }) },
  });
  expect(screen.getByLabelText('Database password')).toHaveValue('');
  expect(screen.getByLabelText(/CA certificate/)).toHaveValue('');
});

it('clears the override and its credential together', async () => {
  show();
  await screen.findByText('Test connection');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Save storage settings' }));
  await screen.findByText('Storage settings saved.');
  expect(update).toHaveBeenCalledWith(META.id, {
    enabled: true,
    jsonData: { readOnlySqlSources: ['metrics'] },
    secureJsonData: { storageCredential: '' },
  });
});

it('hides controls from a viewer', () => {
  show(OrgRole.Viewer);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

it('explains a disabled organization connection and lets an admin remove the old override', async () => {
  show(OrgRole.Admin, false);
  await screen.findByText(/server administrator must allow/);
  expect(screen.queryByText('Test connection')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getByRole('button', { name: 'Save storage settings' })).toBeEnabled();
  expect(screen.getByRole('checkbox')).toBeDisabled();
});

it('saves retention without changing the connection or its credential', async () => {
  show(OrgRole.Admin, false);
  await screen.findByText(/server administrator must allow/);
  const field = screen.getByLabelText(/Request retention/);
  expect(field).toHaveValue(90);
  fireEvent.change(field, { target: { value: '14' } });
  fireEvent.click(screen.getByText('Save retention period'));
  await screen.findByText('Retention period saved.');
  expect(update).toHaveBeenCalledWith(META.id, {
    enabled: true,
    jsonData: { storage, readOnlySqlSources: ['metrics'], usageRetentionDays: 14 },
  });
});
