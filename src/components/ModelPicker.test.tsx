import { afterAll, beforeEach, expect, it, vi, mock } from 'bun:test';
import React from 'react';
import { config } from '@grafana/runtime';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { chosenContextTokens, currentChoice } from '../chat/modelChoice';
import { PROVIDERS } from '../config/providers';
import type { Model, ProviderList } from '../contracts';
import { ModelPicker } from './ModelPicker';
import { mockSize } from './mockSize';

const mockGet = vi.fn();

mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet }),
}));

const offer: ProviderList = {
  defaultProvider: 'openai',
  providers: [
    { id: 'anthropic', label: 'Claude API (Anthropic)', ready: true, keySet: true, contextTokens: 200_000 },
    { id: 'openai', label: 'OpenAI API', ready: true, keySet: true, defaultModel: 'gpt-default' },
    { id: 'custom', label: 'Custom OpenAI-compatible', ready: false, keySet: false },
  ],
};

const models: Record<string, Model[]> = {
  anthropic: [
    { id: 'claude-a', displayName: 'Claude A', contextTokens: 100_000 },
    { id: 'claude-b', displayName: 'Claude B' },
  ],
  openai: [
    { id: 'gpt-default', displayName: 'GPT Default' },
    { id: 'gpt-other', displayName: 'GPT Other' },
  ],
  custom: [],
};

let user = 100;
const originalUser = { ...config.bootData.user };

/** Each test is another user, because the choice belongs to a user and an organization. */
function signIn(id = ++user, orgId = 1) {
  Object.assign(config.bootData.user, { isSignedIn: true, id, orgId, login: `user-${id}` });
}

function storageKey(id = user, orgId = 1) {
  return `vshuraeff-kialisto-app:model-choice:${id}:${orgId}`;
}

function serve(list: ProviderList = offer, failing: string[] = []) {
  mockGet.mockImplementation(async (path: string) => {
    if (path.endsWith('/providers')) {
      return list;
    }
    const provider = /models\?provider=(.+)$/.exec(path)?.[1] ?? '';
    if (failing.includes(provider)) {
      throw { status: 502, data: { error: { code: 'upstream_error', message: 'down' } } };
    }
    return { items: models[provider] ?? [] };
  });
}

function trigger() {
  return screen.getByRole('button', { name: /^Model: / });
}

async function openList() {
  fireEvent.click(trigger());
  return screen.findByRole('listbox');
}

function search() {
  return screen.getByRole('combobox', { name: 'Search models' });
}

async function shown() {
  render(<ModelPicker disabled={false} />);
  await waitFor(() => expect(trigger()).toBeInTheDocument());
  await waitFor(() => {
    const choice = currentChoice();
    expect(mockGet).toHaveBeenCalledWith(
      expect.stringMatching(/models\?provider=/),
      choice?.provider === 'openai' && choice.model ? { model: choice.model } : undefined,
      undefined,
      expect.anything()
    );
  });
}

beforeEach(() => {
  // jsdom has no layout. Give Grafana's virtual list a viewport and measurable rows.
  mockSize('clientHeight', () => 320);
  mockSize('offsetHeight', () => 48);
  vi.clearAllMocks();
  signIn();
  serve();
});

afterAll(() => {
  Object.assign(config.bootData.user, originalUser);
});

it('shows the default provider and model with the short name of the provider', async () => {
  await shown();
  await waitFor(() => expect(trigger()).toHaveTextContent('OpenAI · GPT Default'));
  // spaces that a flex item keeps
  expect(within(trigger()).getByText('·').textContent).toBe('\u00a0·\u00a0');
  expect(trigger()).toHaveAttribute('title', 'OpenAI API · gpt-default');
  expect(trigger()).toHaveAccessibleName('Model: OpenAI · GPT Default');
  expect(currentChoice()).toEqual({ provider: 'openai', model: 'gpt-default' });
  expect(window.localStorage.getItem(storageKey())).toBeNull();
});

it('keeps the list as wide as the search field when a model ID is long', async () => {
  mockSize('offsetWidth', () => 336);
  const id = 'vendor/very-long-model-id-with-a-dated-snapshot-2026-10-30';
  mockGet.mockImplementation(async (path: string) =>
    path.endsWith('/providers') ? offer : { items: path.endsWith('custom') ? [{ id, displayName: 'Small' }] : [] }
  );
  await shown();
  const list = await openList();
  await within(list).findByTitle(id);
  // jsdom exposes the size constraints but does not lay out the portal.
  const style = getComputedStyle(list);
  expect(Math.max(parseFloat(style.minWidth), parseFloat(style.inlineSize || style.width))).toBe(search().offsetWidth);
});

it('groups models by provider and marks the current model', async () => {
  await shown();
  const list = await openList();
  expect(search()).toHaveFocus();
  await within(list).findByRole('option', { name: 'Claude A' });
  expect(
    within(list)
      .getAllByRole('option')
      .map((item) => item.textContent)
  ).toEqual(['Claude A', 'Claude B', 'GPT Default', 'GPT Other']);
  expect(within(list).getByText('GPT Default')).toHaveAttribute('aria-current', 'true');
  expect(within(list).getByText('GPT Other')).toHaveAttribute('title', 'gpt-other');
  expect(within(list).getByRole('option', { name: 'GPT Other' })).toHaveAccessibleDescription('OpenAI API');
  expect(screen.getByText(/Custom OpenAI-compatible .*No models offered/)).toBeVisible();
});

it('keeps the pick of a user in the browser, for that user and organization only', async () => {
  await shown();
  const list = await openList();
  fireEvent.click(await within(list).findByRole('option', { name: 'Claude A' }));
  expect(currentChoice()).toEqual({ provider: 'anthropic', model: 'claude-a' });
  expect(trigger()).toHaveTextContent('Claude · Claude A');
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  expect(chosenContextTokens()).toBe(100_000);
  expect(JSON.parse(window.localStorage.getItem(storageKey()) ?? 'null')).toEqual({
    provider: 'anthropic',
    model: 'claude-a',
  });
  expect(window.localStorage.getItem(storageKey(user, 2))).toBeNull();
});

it('restores a stored pick', async () => {
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'anthropic', model: 'claude-b' }));
  await shown();
  await waitFor(() => expect(trigger()).toHaveTextContent('Claude · Claude B'));
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(currentChoice()).toEqual({ provider: 'anthropic', model: 'claude-b' });
  // the provider reports its context size, the model does not
  expect(chosenContextTokens()).toBe(200_000);
});

it('replaces a stored incompatible pick and refreshes hidden choices when the list opens', async () => {
  const incompatible = { id: 'gpt-text-only', displayName: 'GPT Text Only', tools: false };
  const previous = models.openai;
  models.openai = [...previous, incompatible];
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'openai', model: incompatible.id }));
  try {
    await shown();
    await waitFor(() => expect(currentChoice()).toEqual({ provider: 'openai', model: 'gpt-default' }));
    expect(screen.getByRole('status')).toHaveTextContent("GPT Text Only can't work with the assistant.");
    const list = await openList();
    await within(list).findByRole('option', { name: 'GPT Other' });
    expect(within(list).queryByRole('option', { name: 'GPT Text Only' })).not.toBeInTheDocument();
    fireEvent.click(within(list).getByRole('option', { name: 'GPT Default' }));
    models.openai = [...previous, { ...incompatible, tools: undefined }];
    const refreshed = await openList();
    expect(await within(refreshed).findByRole('option', { name: 'GPT Text Only' })).toBeInTheDocument();
  } finally {
    models.openai = previous;
  }
});

it('keeps the provider of a stored incompatible pick and asks for another model', async () => {
  const previous = models.anthropic;
  models.anthropic = [{ ...previous[0], incompatible: true, chat: false }, previous[1]];
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'anthropic', model: 'claude-a' }));
  serve({
    ...offer,
    providers: offer.providers.map((provider) =>
      provider.id === 'anthropic' ? { ...provider, ready: false, otherModels: true } : provider
    ),
  });
  try {
    await shown();
    await waitFor(() => expect(currentChoice()).toEqual({ provider: 'anthropic' }));
    expect(trigger()).toHaveTextContent('Claude · choose a model');
    expect(screen.getByRole('status')).toHaveTextContent(
      "Claude A can't work with the assistant. Choose another model."
    );
  } finally {
    models.anthropic = previous;
  }
});

it('says that a model has to be picked when the provider has no default and offers several', async () => {
  serve({ ...offer, defaultProvider: 'anthropic' });
  await shown();
  await waitFor(() => expect(trigger()).toHaveTextContent('Claude · choose a model'));
  expect(currentChoice()).toEqual({ provider: 'anthropic' });
});

it('lists a provider that waits for a pick as ready, and its models can be picked', async () => {
  const problem = {
    code: 'model_not_allowed' as const,
    message: 'Select a model advertised by the configured endpoint.',
  };
  serve({
    ...offer,
    providers: offer.providers.map((provider) =>
      provider.id === 'anthropic' ? { ...provider, ready: false, problem, otherModels: true } : provider
    ),
  });
  await shown();
  const list = await openList();
  expect(await within(list).findByRole('option', { name: 'Claude B' })).toHaveAccessibleDescription(
    'Claude API (Anthropic)'
  );
  fireEvent.click(within(list).getByRole('option', { name: 'Claude B' }));
  expect(currentChoice()).toEqual({ provider: 'anthropic', model: 'claude-b' });
  expect(trigger()).toHaveTextContent('Claude · Claude B');
});

it('marks the only model of the picked provider, which answers without a pick', async () => {
  serve({ ...offer, defaultProvider: 'custom' });
  models.custom = [{ id: 'only-model' }];
  try {
    await shown();
    await waitFor(() => expect(trigger()).toHaveTextContent('Custom · Only model'));
    expect(currentChoice()).toEqual({ provider: 'custom' });
    const list = await openList();
    expect(await within(list).findByText('Only model')).toHaveAttribute('aria-current', 'true');
  } finally {
    models.custom = [];
  }
});

it('shows the only compatible model when the catalog also lists a model without tools', async () => {
  mockGet.mockResolvedValueOnce({ ...offer, defaultProvider: 'anthropic' }).mockResolvedValueOnce({
    items: [
      { id: 'text-only', tools: false },
      { id: 'claude-a', displayName: 'Claude A' },
    ],
  });
  await shown();
  await waitFor(() => expect(trigger()).toHaveTextContent('Claude · Claude A'));
});

it('is only a label when there is nothing to pick', async () => {
  serve({
    defaultProvider: 'custom',
    providers: [{ id: 'custom', label: 'Custom OpenAI-compatible', ready: true, keySet: false }],
  });
  models.custom = [{ id: 'only-model' }];
  try {
    render(<ModelPicker disabled={false} />);
    const label = await screen.findByTitle('Custom OpenAI-compatible · only-model');
    expect(label).toHaveTextContent('Model: Custom · Only model');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  } finally {
    models.custom = [];
  }
});

it('distinguishes duplicate names and searches all six providers without mounting a thousand items', async () => {
  const name = 'GLM 5.3 flash cloud';
  const providers = PROVIDERS.map(({ id, label }) => ({ id, label, ready: true, keySet: true }));
  const lists = Object.fromEntries(
    providers.map(({ id }) => {
      const items: Model[] = Array.from({ length: 167 }, (_, i) => ({ id: `${id}-model-${i}` }));
      if (id === 'custom') {
        items.push({ id: 'vendor/alias', displayName: name });
      } else if (id === 'ollama-local') {
        items.push({ id: 'glm-5.3-flash:cloud' });
      }
      return [id, items];
    })
  );
  mockGet.mockImplementation(async (path: string) =>
    path.endsWith('/providers')
      ? { providers, defaultProvider: 'custom' }
      : { items: lists[path.split('provider=')[1]] }
  );
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'custom', model: 'vendor/alias' }));
  render(<ModelPicker disabled={false} compact />);
  await waitFor(() => expect(trigger()).toHaveTextContent(`Custom · ${name}`));
  expect(trigger()).toHaveAttribute('title', 'Custom OpenAI-compatible · vendor/alias');
  const list = await openList();
  const field = search();
  expect(within(list).getAllByRole('option').length).toBeLessThan(100);
  fireEvent.change(field, { target: { value: 'openrouter-model-166' } });
  expect(await within(list).findByTitle('openrouter-model-166')).toBeVisible();
  mockGet.mockClear();
  fireEvent.change(field, { target: { value: 'glm 5.3' } });
  expect(within(list).getAllByRole('option')).toHaveLength(2);
  expect(mockGet).not.toHaveBeenCalled();
  expect(within(list).getByText(`${name} · Custom`)).toHaveAttribute('aria-current', 'true');
  await userEvent.click(within(list).getByRole('option', { name: `${name} · Ollama` }));
  expect(currentChoice()).toEqual({ provider: 'ollama-local', model: 'glm-5.3-flash:cloud' });
  expect(trigger()).toHaveTextContent(`Ollama · ${name}`);
  expect(trigger()).toHaveFocus();
});

it.each([9, 10, 16, 17])('searches all %i models by ID without paging', async (count) => {
  const items = Array.from({ length: count }, (_, i) => ({ id: `vendor/id-${i}`, displayName: `Item ${i}` }));
  const provider = { ...offer.providers[0], defaultModel: items[0].id };
  mockGet.mockImplementation(async (path: string) =>
    path.endsWith('/providers') ? { defaultProvider: provider.id, providers: [provider] } : { items }
  );
  await shown();
  const list = await openList();
  fireEvent.change(search(), { target: { value: items[count - 1].id } });
  expect(within(list).getByRole('option')).toHaveTextContent(`Item ${count - 1}`);
  await userEvent.keyboard('{Enter}');
  expect(currentChoice()).toEqual({ provider: provider.id, model: items[count - 1].id });
  expect(trigger()).toHaveFocus();
});

it('searches by provider and keeps identical model IDs distinct on a narrow panel', async () => {
  mockGet.mockImplementation(async (path: string) =>
    path.endsWith('/providers')
      ? { ...offer, providers: offer.providers.map((p) => ({ ...p, defaultModel: 'same' })) }
      : { items: [{ id: 'same', displayName: 'Shared' }] }
  );
  render(<ModelPicker disabled={false} compact />);
  await waitFor(() => expect(trigger()).toHaveTextContent('OpenAI · Shared'));
  const list = await openList();
  const field = search();
  await userEvent.type(field, 'anthropic');
  expect(within(list).getByRole('option')).toHaveTextContent('Shared · Claude');
  await userEvent.keyboard('{Escape}');
  expect(trigger()).toHaveFocus();
  expect(currentChoice()?.provider).toBe('openai');
  await openList();
  await userEvent.type(search(), 'anthropic');
  await userEvent.keyboard('{Enter}');
  expect(currentChoice()).toEqual({ provider: 'anthropic', model: 'same' });
  expect(trigger()).toHaveTextContent('Claude · Shared');
});

it('closes on a second click and does not commit the highlighted row on blur', async () => {
  await shown();
  await userEvent.click(trigger());
  await userEvent.keyboard('{Home}');
  await userEvent.click(trigger());
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(currentChoice()).toEqual({ provider: 'openai', model: 'gpt-default' });
});

it('keeps the search as a late catalog adds a shared name', async () => {
  const late = Promise.withResolvers<{ items: Model[] }>();
  mockGet.mockImplementation(async (path: string) => {
    if (path.endsWith('/providers')) {
      return offer;
    }
    return path.endsWith('anthropic') ? late.promise : { items: path.endsWith('openai') ? models.openai : [] };
  });
  render(<ModelPicker disabled={false} compact />);
  await waitFor(() => expect(trigger()).toHaveTextContent(/^GPT Default$/));
  const list = await openList();
  await userEvent.type(search(), 'gpt');
  await act(async () => late.resolve({ items: [{ id: 'other', displayName: 'gpt   DEFAULT' }] }));
  expect(search()).toHaveValue('gpt');
  expect(trigger()).toHaveTextContent('OpenAI · GPT Default');
  expect(within(list).getByText('GPT Default · OpenAI')).toHaveAttribute('aria-current', 'true');
});

it('ignores Enter when a catalog refresh removes the highlighted last model', async () => {
  await shown();
  const refresh = Promise.withResolvers<{ items: Model[] }>();
  mockGet.mockImplementation(async (path: string) => {
    if (path.endsWith('/providers')) {
      return offer;
    }
    return path.endsWith('openai') ? refresh.promise : { items: [] };
  });
  const list = await openList();
  const last = await within(list).findByRole('option', { name: 'GPT Other' });
  await userEvent.keyboard('{End}');
  expect(search()).toHaveAttribute('aria-activedescendant', last.id);

  await act(async () => refresh.resolve({ items: [models.openai[0]] }));
  expect(within(list).getByRole('option')).toHaveTextContent('GPT Default');
  await userEvent.keyboard('{Enter}');
  expect(currentChoice()).toEqual({ provider: 'openai', model: 'gpt-default' });
  expect(search()).toHaveFocus();
});

it('returns focus to the button after navigating with the keyboard', async () => {
  await shown();
  await openList();
  await screen.findByRole('option', { name: 'Claude B' });
  await userEvent.keyboard('{Home}{ArrowDown}{Enter}');
  expect(currentChoice()).toEqual({ provider: 'anthropic', model: 'claude-b' });
  expect(trigger()).toHaveFocus();
});

it('falls back to the default with a notice when the provider is no longer offered', async () => {
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'openrouter', model: 'gone' }));
  await shown();
  expect(trigger()).toHaveTextContent('OpenAI · GPT Default');
  expect(screen.getByRole('status')).toHaveTextContent(
    'OpenRouter · Gone is no longer offered. The chat now uses OpenAI · GPT Default.'
  );
  expect(JSON.parse(window.localStorage.getItem(storageKey()) ?? 'null')).toEqual({
    provider: 'openai',
    model: 'gpt-default',
  });
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

it('falls back when the model is no longer offered by its provider', async () => {
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'anthropic', model: 'claude-retired' }));
  await shown();
  await screen.findByText(/Claude · Claude retired is no longer offered/);
  expect(currentChoice()).toEqual({ provider: 'openai', model: 'gpt-default' });
});

it('keeps a pick whose models could not be read', async () => {
  serve(offer, ['anthropic']);
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'anthropic', model: 'claude-b' }));
  await shown();
  await act(async () => undefined);
  expect(currentChoice()).toEqual({ provider: 'anthropic', model: 'claude-b' });
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  const list = await openList();
  expect(await screen.findByRole('alert')).toHaveTextContent('Claude API (Anthropic)');
  expect(within(list).getByText('Claude b')).toHaveAttribute('aria-current', 'true');
  expect(within(list).getByRole('option', { name: 'GPT Other' })).toBeVisible();
  serve();
  await userEvent.tab();
  expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(await within(list).findByRole('option', { name: 'Claude A' })).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(search()).toHaveFocus();
  expect(currentChoice()).toEqual({ provider: 'anthropic', model: 'claude-b' });
});

it('keeps a pick that a list of only the first models of its provider lacks, and marks it in the list', async () => {
  mockGet.mockImplementation(async (path: string) => {
    if (path.endsWith('/providers')) {
      return offer;
    }
    const provider = /models\?provider=(.+)$/.exec(path)?.[1] ?? '';
    return { items: models[provider] ?? [], truncated: provider === 'anthropic' };
  });
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'anthropic', model: 'claude-later' }));
  await shown();
  await act(async () => undefined);
  expect(currentChoice()).toEqual({ provider: 'anthropic', model: 'claude-later' });
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  const list = await openList();
  expect(await within(list).findByText('Claude later')).toHaveAttribute('aria-current', 'true');
});

it('cannot be changed while a turn runs', async () => {
  render(<ModelPicker disabled />);
  await waitFor(() => expect(trigger()).toBeDisabled());
});

it('says when the providers cannot be read and reads them again', async () => {
  mockGet.mockRejectedValue({ status: 500, data: {} });
  render(<ModelPicker disabled={false} />);
  expect(screen.getByText('Loading models…')).toBeInTheDocument();
  const reload = await screen.findByRole('button', { name: 'Reload models' });
  expect(reload).toHaveAttribute('title', 'The model list could not be read. The default model answers.');
  serve();
  fireEvent.click(reload);
  await waitFor(() => expect(trigger()).toHaveTextContent('OpenAI · GPT Default'));
});

it('lists the models newest first, with each dated snapshot after its alias and read as a date', async () => {
  const listed: Record<string, Model[]> = {
    ...models,
    openai: [
      { id: 'gpt-4o-2024-11-20', created: 120 },
      { id: 'gpt-default', created: 300 },
      { id: 'gpt-4o', created: 100 },
    ],
  };
  mockGet.mockImplementation(async (path: string) =>
    path.endsWith('/providers') ? offer : { items: listed[/models\?provider=(.+)$/.exec(path)?.[1] ?? ''] ?? [] }
  );
  await shown();
  const list = await openList();
  await waitFor(() =>
    expect(
      within(list)
        .getAllByRole('option')
        .map((item) => item.textContent)
    ).toEqual(['Claude A', 'Claude B', 'GPT default', 'GPT 4o', 'GPT 4o (20 Nov 2024)'])
  );
});

const glyphOf = {
  anthropic: 'anthropic',
  openai: 'openai',
  openrouter: 'openrouter',
  'ollama-cloud': 'ollama',
  'ollama-local': 'ollama',
  custom: 'neutral',
};

function allProviders(readyAll = true) {
  const providers = PROVIDERS.map(({ id, label }) => ({ id, label, ready: readyAll || id !== 'custom', keySet: true }));
  mockGet.mockImplementation(async (path: string) =>
    path.endsWith('/providers')
      ? { providers, defaultProvider: 'openai' }
      : { items: [{ id: `${path.split('provider=')[1]}-model` }] }
  );
  return providers;
}

it('shows the provider mark on each option and identifies providers that are not ready', async () => {
  const providers = allProviders(false);
  await shown();
  const list = await openList();
  for (const { id, label } of providers) {
    const row = await within(list).findByTitle(`${id}-model`);
    expect(row.querySelector('svg')).toHaveAttribute('data-glyph', glyphOf[id]);
    expect(row.closest('[role="option"]')).toHaveAccessibleDescription(
      id === 'custom' ? `${label} (not ready)` : label
    );
  }
});

it.each([false, true])('shows the mark of the provider in the button label, compact %s', async (compact) => {
  allProviders();
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'ollama-local', model: 'ollama-local-model' }));
  render(<ModelPicker disabled={false} compact={compact} />);
  await waitFor(() => expect(trigger()).toHaveAccessibleName('Model: Ollama · Ollama local model'));
  const icon = trigger().querySelector('svg[data-glyph]');
  expect(icon).toHaveAttribute('data-glyph', 'ollama');
  expect(icon).toHaveAttribute('aria-hidden', 'true');
  expect(trigger()).toHaveAttribute('title', 'Ollama (local) · ollama-local-model');
  // a name that no other provider shares has no provider text in the compact form, but still the mark
  expect(trigger().querySelector('svg[data-glyph]')).toBeInTheDocument();
});

it('shows the mark beside the short name of a shared model in the compact form', async () => {
  const providers = allProviders();
  mockGet.mockImplementation(async (path: string) =>
    path.endsWith('/providers')
      ? { providers, defaultProvider: 'openai' }
      : { items: [{ id: 'same', displayName: 'Same model' }] }
  );
  window.localStorage.setItem(storageKey(), JSON.stringify({ provider: 'custom', model: 'same' }));
  render(<ModelPicker disabled={false} compact />);
  await waitFor(() => expect(trigger()).toHaveTextContent('Custom · Same model'));
  expect(trigger().querySelector('svg[data-glyph]')).toHaveAttribute('data-glyph', 'neutral');
  expect(trigger()).toHaveAccessibleName('Model: Custom · Same model');
});
