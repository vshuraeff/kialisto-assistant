import { beforeEach, expect, vi, mock } from 'bun:test';
import { mocked } from '../testMocks';
import React from 'react';
import { AppPlugin, PluginType, type AppPluginMeta } from '@grafana/data';
import { updateAppPluginSettings } from '@grafana/runtime';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { type Model, type ProviderTestResponse } from '../contracts';
import ModelSettingsPage from './ModelSettingsPage';

export const mockGet = vi.fn();
export const mockPost = vi.fn();

mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet, post: mockPost }),
  updateAppPluginSettings: vi.fn(),
}));

export const update = mocked(updateAppPluginSettings);

export const legacyData = {
  modelEndpoint: 'https://model.example/v1',
  defaultModel: 'fixture-model',
  contextTokens: 65536,
  modelCAPEM: 'fixture-pem',
  readOnlySqlSources: ['fixture-source'],
};

export function savedProviders(providers: Record<string, object>, defaultProvider?: string) {
  return { jsonData: { providers, ...(defaultProvider && { defaultProvider }), chatTimeoutSeconds: 600 } };
}

interface Options {
  /** What another tab stored in the meantime. */
  shared?: Partial<AppPluginMeta>;
  /** keySet of GET /v1/providers, by provider. */
  keySet?: Record<string, boolean>;
  /** What GET /v1/models answers for a provider, by provider: the models, or the failure that it throws. */
  models?: Record<string, Model[] | { status: number; data: unknown }>;
  /** What POST /v1/providers/test answers, or the failure that it throws. */
  check?: ProviderTestResponse | { status: number; data: unknown };
}

/** A check of OpenAI that worked, with a model that cannot chat. */
export const working: ProviderTestResponse = {
  models: [
    { id: 'gpt-4.1', created: 100, chat: true },
    { id: 'gpt-5.2-mini', created: 200, chat: true },
    { id: 'text-embedding-3-small', created: 300, chat: false },
  ],
  testedModel: 'gpt-5.2-mini',
  testedTools: true,
  reply: 'OK',
  latencyMs: 840,
};

export function show(
  before: Partial<AppPluginMeta>,
  { shared, keySet = {}, models = {}, check = working }: Options = {}
) {
  const plugin = new AppPlugin();
  plugin.meta = {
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
    secureJsonFields: {},
    ...before,
  };
  let persisted = { ...plugin.meta, ...shared };
  mockGet.mockImplementation(async (path: string) => {
    const provider = /\/models\?provider=(.+)$/.exec(path)?.[1];
    if (provider) {
      const answer = models[provider] ?? [{ id: `${provider}-advertised` }];
      if (!Array.isArray(answer)) {
        throw answer;
      }
      return { items: answer };
    }
    if (path.endsWith('/providers')) {
      const providers = Object.entries(keySet).map(([id, set]) => ({ id, label: id, ready: true, keySet: set }));
      return { defaultProvider: providers[0]?.id ?? '', providers };
    }
    return persisted;
  });
  update.mockImplementation(async (_id, data) => {
    const { secureJsonData = {}, ...settings } = data;
    const secureJsonFields = { ...persisted.secureJsonFields };
    for (const [field, value] of Object.entries(secureJsonData)) {
      secureJsonFields[field] = Boolean(value);
    }
    persisted = { ...persisted, ...settings, secureJsonFields };
    return persisted;
  });
  mockPost.mockReset().mockImplementation(async () => {
    if ('status' in check) {
      throw check;
    }
    return check;
  });
  render(<ModelSettingsPage plugin={plugin} query={{}} />);
  return { persisted: () => persisted };
}

function providerCard(label: string) {
  const card = screen.getByText(label, { selector: 'h3' }).closest('section');
  if (!card) {
    throw new Error(`Missing provider card for ${label}`);
  }
  return card;
}

export function section(label: string) {
  return within(providerCard(label));
}

export function status(label: string) {
  return providerCard(label).querySelector('h3 + span')?.textContent;
}

export function defaultProvider() {
  return screen.getByRole('combobox', { name: 'Default provider' });
}

export function enable(label: string) {
  fireEvent.click(section(label).getByRole('switch'));
}

export function edit(provider: string, field: string, value: string) {
  fireEvent.change(section(provider).getByLabelText(new RegExp(`^${field}`)), { target: { value } });
}

export function openAdvanced(label: string) {
  fireEvent.click(section(label).getByText('Advanced settings'));
}

export async function selectModel(field: HTMLElement, label: string) {
  fireEvent.click(field);
  fireEvent.change(field, { target: { value: label } });
  await act(async () => undefined);
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(field).toHaveValue(label));
}

export function save() {
  fireEvent.click(screen.getByText('Save model settings'));
}

export function chooseDefault(label: string, id = 'gpt-5.2-mini') {
  const field = section(label).getByRole('combobox', { name: 'Default model' });
  fireEvent.click(field);
  fireEvent.change(field, { target: { value: id } });
  fireEvent.keyDown(field, { key: 'Enter' });
}

export async function loadModels(label: string) {
  await act(async () => {
    fireEvent.click(section(label).getByRole('button', { name: 'Refresh models' }));
  });
}

export async function runCheck(label: string) {
  await act(async () => {
    fireEvent.click(section(label).getByText(/^Check( again)?$/));
  });
}

export async function passCheck(label: string, testedModel = 'gpt-5.2-mini') {
  mockPost.mockResolvedValueOnce({ ...working, testedModel });
  await runCheck(label);
}

export function written() {
  const data = update.mock.calls[0]?.[1];
  if (!data) {
    throw new Error('nothing was saved');
  }
  return data;
}

export const key = ['fixture', 'entered', 'credential'].join('-');
export const CUSTOM = 'Custom OpenAI-compatible';

beforeEach(() => {
  vi.clearAllMocks();
});
