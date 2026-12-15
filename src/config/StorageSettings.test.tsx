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

const status = {
  pluginVersion: '0.3.0',
  model: { ready: true, keySet: true, contextTokens: 4096 },
  storage: { ready: true, kind: 'memory', volatile: true },
};

function show(
  role = OrgRole.Admin,
  enabled = true,
  keyProvided = true,
  stored = false,
  initial?: AppPluginMeta['jsonData']
) {
  vi.resetAllMocks();
  config.bootData.user.orgRole = role;
  const plugin = new AppPlugin();
  plugin.meta = { ...META, jsonData: initial ?? { storage }, secureJsonFields: { storageKey: stored } };
  const persisted = { ...plugin.meta, jsonData: initial ?? { storage, readOnlySqlSources: ['metrics'] } };
  mockGet.mockImplementation(async (url: string) => {
    if (url.endsWith('/status')) {
      return status;
    }
    if (url.endsWith('/policy')) {
      return { enabled, keyProvided, defaultKind: 'memory' };
    }
    return persisted;
  });
  update.mockImplementation(async (_, { jsonData, secureJsonData }) => {
    const fields = { ...persisted.secureJsonFields };
    for (const [name, value] of Object.entries(secureJsonData ?? {})) {
      fields[name] = Boolean(value);
    }
    if (jsonData && Object.keys(jsonData).length) {
      persisted.jsonData = jsonData;
    }
    persisted.secureJsonFields = fields;
    return persisted;
  });
  render(<StorageSettings plugin={plugin} query={{}} />);
}

it('tests before saving and keeps the password out of public settings', async () => {
  show();
  const save = screen.getByRole('button', { name: 'Save storage settings' });
  expect(save).toBeDisabled();
  mockPost.mockResolvedValue({ ready: true });
  fireEvent.click(await screen.findByText('Advanced'));
  fireEvent.change(await screen.findByLabelText(/CA certificate/), { target: { value: 'test-ca' } });
  fireEvent.change(screen.getByLabelText('Database password'), { target: { value: 'fixture' } });
  fireEvent.click(screen.getByText('Test connection'));
  await screen.findByText(/Connection successful/);
  expect(mockPost).toHaveBeenCalledWith(
    '/api/plugins/fixture-assistant-app/resources/v1/storage/test',
    { storage: { ...storage, kind: 'postgres', tls: 'verify' }, password: 'fixture', ca: 'test-ca' },
    { showErrorAlert: false }
  );
  fireEvent.change(screen.getByLabelText('Server address'), { target: { value: 'new.example.com' } });
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByText('Test connection'));
  await screen.findByText(/Connection successful/);
  fireEvent.click(save);
  await screen.findByText('Storage settings saved.');
  const changed = { ...storage, host: 'new.example.com', tls: 'verify', kind: 'postgres' };
  expect(update).toHaveBeenCalledWith(META.id, {
    enabled: true,
    jsonData: { storage: changed, readOnlySqlSources: ['metrics'] },
    secureJsonData: { storageCredential: expect.any(String) },
  });
  const saved = update.mock.calls[0][1].secureJsonData?.storageCredential;
  expect(JSON.parse(String(saved))).toEqual({ storage: changed, password: 'fixture', ca: 'test-ca' });
  expect(screen.getByLabelText('Database password')).toHaveValue('');
  expect(screen.getByLabelText(/CA certificate/)).toHaveValue('');
});

it('clears the override and its credential together', async () => {
  show();
  await screen.findByText('Test connection');
  fireEvent.click(screen.getByText('Installation default'));
  fireEvent.click(screen.getByRole('button', { name: 'Save storage settings' }));
  await screen.findByText('Storage settings saved.');
  expect(update).toHaveBeenCalledWith(META.id, {
    enabled: true,
    jsonData: { readOnlySqlSources: ['metrics'] },
    secureJsonData: { storageCredential: '' },
  });
});

it.each([storage, { kind: 'memory' }])('removes the only public override %j', async (override) => {
  show(OrgRole.Admin, true, true, false, { storage: override });
  fireEvent.click(await screen.findByText('Installation default'));
  fireEvent.click(screen.getByText('Save storage settings'));
  await screen.findByText('Storage settings saved.');
  expect(update.mock.calls[0][1].jsonData).toEqual({ usageRetentionDays: 90 });
});

it('keeps an explicit retention period when clearing the override', async () => {
  show(OrgRole.Admin, true, true, false, { storage, usageRetentionDays: 14 });
  fireEvent.click(await screen.findByText('Installation default'));
  fireEvent.click(screen.getByText('Save storage settings'));
  await screen.findByText('Storage settings saved.');
  expect(update.mock.calls[0][1].jsonData).toEqual({ usageRetentionDays: 14 });
});

it('rejects an acknowledged removal if the override is still stored', async () => {
  show();
  fireEvent.click(await screen.findByText('Installation default'));
  update.mockImplementationOnce(async (_, data) => ({ ...META, ...data }));
  fireEvent.click(screen.getByText('Save storage settings'));
  await screen.findByText(
    'Could not confirm that the storage settings were saved. Reload the page before making more changes.'
  );
  expect(screen.queryByText('Storage settings saved.')).not.toBeInTheDocument();
});

it('rejects extra fields on a stored memory override', async () => {
  show();
  fireEvent.click(await screen.findByRole('radio', { name: /^In-memory/ }));
  update.mockImplementationOnce(async (_, data) => {
    mockGet.mockResolvedValueOnce({ ...META, jsonData: { ...data.jsonData, storage: { kind: 'memory', ...storage } } });
    return { ...META, ...data };
  });
  fireEvent.click(screen.getByText('Save storage settings'));
  await screen.findByText(
    'Could not confirm that the storage settings were saved. Reload the page before making more changes.'
  );
});

it('rejects a different SQL address even if the kind and credential flag match', async () => {
  show();
  mockPost.mockResolvedValue({ ready: true });
  fireEvent.change(await screen.findByLabelText('Database password'), { target: { value: 'fixture' } });
  fireEvent.click(screen.getByText('Test connection'));
  await screen.findByText(/Connection successful/);
  update.mockImplementationOnce(async (_, data) => {
    mockGet.mockResolvedValueOnce({
      ...META,
      jsonData: { ...data.jsonData, storage: { ...storage, kind: 'postgres', tls: 'verify', port: 9999 } },
      secureJsonFields: { storageCredential: true },
    });
    return { ...META, ...data };
  });
  fireEvent.click(screen.getByText('Save storage settings'));
  await screen.findByText(
    'Could not confirm that the storage settings were saved. Reload the page before making more changes.'
  );
});

it('rejects an acknowledged retention change if the old value remains', async () => {
  show();
  fireEvent.change(await screen.findByLabelText(/Request retention/), { target: { value: '14' } });
  update.mockImplementationOnce(async (_, data) => ({ ...META, ...data }));
  fireEvent.click(screen.getByText('Save retention period'));
  await screen.findByText(
    'Could not confirm that the storage settings were saved. Reload the page before making more changes.'
  );
});

it('hides controls from a viewer', () => {
  show(OrgRole.Viewer);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

it('explains a disabled organization connection and lets an admin remove the old override', async () => {
  show(OrgRole.Admin, false);
  await screen.findByText(/server administrator must allow/);
  expect(screen.queryByText('Test connection')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Installation default'));
  expect(screen.getByRole('button', { name: 'Save storage settings' })).toBeEnabled();
  expect(screen.getByRole('radio', { name: 'PostgreSQL' })).toBeDisabled();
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

it('requires a valid key, tests it separately and saves it only in secure settings', async () => {
  show(OrgRole.Admin, true, false);
  const test = await screen.findByRole('button', { name: 'Test connection' });
  const save = screen.getByRole('button', { name: 'Save storage settings' });
  fireEvent.change(screen.getByLabelText('Database password'), { target: { value: 'fixture' } });
  expect(test).toBeDisabled();
  expect(save).toBeDisabled();
  const input = screen.getByLabelText(/Encryption key/);
  fireEvent.change(input, { target: { value: btoa('too short') } });
  expect(test).toBeDisabled();
  mockPost.mockResolvedValue({ ready: true });
  fireEvent.click(screen.getByText('Generate'));
  const key = input instanceof HTMLInputElement ? input.value : '';
  expect(atob(key).length).toBe(32);
  expect(save).toBeDisabled();
  fireEvent.click(test);
  await screen.findByText(/Connection successful/);
  expect(mockPost.mock.calls[0][1].key === key).toBe(true);
  fireEvent.click(save);
  await screen.findByText('Storage settings saved.');
  const saved = update.mock.calls[0][1];
  expect(saved.secureJsonData?.storageKey === key).toBe(true);
  expect(JSON.stringify(saved.jsonData).includes(key)).toBe(false);
  expect(String(saved.secureJsonData?.storageCredential).includes(key)).toBe(false);
  expect(input).toHaveValue('');
  expect(screen.queryByText(/Copy this key/)).not.toBeInTheDocument();
});

it('uses a saved key without resending it and invalidates the test on a TLS change', async () => {
  show(OrgRole.Admin, true, false, true);
  mockPost.mockResolvedValue({ ready: true });
  fireEvent.change(await screen.findByLabelText('Database password'), { target: { value: 'fixture' } });
  fireEvent.click(screen.getByText('Test connection'));
  await screen.findByText(/Connection successful/);
  expect(mockPost.mock.calls[0][1]).not.toHaveProperty('key');
  fireEvent.click(screen.getByText('Advanced'));
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getByRole('button', { name: 'Save storage settings' })).toBeDisabled();
  expect(screen.queryByLabelText(/CA certificate/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Test connection'));
  await screen.findByText(/Connection successful/);
  expect(mockPost.mock.calls[1][1].storage.tls).toBe('off');
  fireEvent.click(screen.getByText('Save storage settings'));
  await screen.findByText('Storage settings saved.');
  expect(update.mock.calls[0][1].secureJsonData).not.toHaveProperty('storageKey');
});

it('offers MySQL and saves an explicit memory choice without database fields', async () => {
  show();
  await screen.findByText('Test connection');
  expect(screen.getByRole('radio', { name: 'PostgreSQL' })).toBeChecked();
  fireEvent.click(screen.getByRole('radio', { name: 'MySQL' }));
  expect(screen.getByLabelText('Port')).toHaveValue(3306);
  fireEvent.click(screen.getByRole('radio', { name: /^In-memory/ }));
  expect(screen.queryByText('Generate')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Server address')).not.toBeInTheDocument();
  expect(screen.queryByText('Advanced')).not.toBeInTheDocument();
  expect(screen.queryByText('Test connection')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Save storage settings'));
  await screen.findByText('Storage settings saved.');
  expect(update).toHaveBeenCalledWith(META.id, {
    enabled: true,
    jsonData: { storage: { kind: 'memory' }, readOnlySqlSources: ['metrics'] },
    secureJsonData: { storageCredential: '' },
  });
});

it('tests and saves a MySQL address with a supplied database key', async () => {
  show(OrgRole.Admin, true, false);
  const test = await screen.findByRole('button', { name: 'Test connection' });
  fireEvent.click(screen.getByRole('radio', { name: 'MySQL' }));
  const key = btoa('x'.repeat(32));
  for (const [label, value] of [
    ['Server address', storage.host],
    ['Database name', storage.database],
    ['Database user', storage.user],
    ['Database password', 'fixture'],
    ['Encryption key', key],
  ]) {
    fireEvent.change(screen.getByLabelText(new RegExp(label)), { target: { value } });
  }
  mockPost.mockResolvedValue({ ready: true });
  fireEvent.click(test);
  await screen.findByText(/Connection successful/);
  const address = { ...storage, kind: 'mysql', port: 3306, tls: 'verify' };
  expect(mockPost.mock.calls[0][1]).toEqual({ storage: address, password: 'fixture', key });
  fireEvent.click(screen.getByText('Save storage settings'));
  await screen.findByText('Storage settings saved.');
  expect(update.mock.calls[0][1].jsonData).toMatchObject({ storage: address });
  expect(update.mock.calls[0][1].secureJsonData?.storageKey === key).toBe(true);
});

it('refuses a stale save after another administrator changes storage', async () => {
  show();
  await screen.findByText('Test connection');
  fireEvent.click(screen.getByText('Installation default'));
  mockGet.mockResolvedValueOnce({ ...META, jsonData: { storage: { kind: 'memory' } } });
  fireEvent.click(screen.getByText('Save storage settings'));
  await screen.findByText(/Storage settings changed/);
  expect(update).not.toHaveBeenCalled();
});

it('shows the active memory warning and replica guidance even when editing SQL settings', async () => {
  show();
  expect(await screen.findByText(/They are lost when Grafana or the plugin restarts/)).toBeVisible();
  expect(screen.getByText(/Do not use this mode with more than one Grafana replica/)).toBeVisible();
});
