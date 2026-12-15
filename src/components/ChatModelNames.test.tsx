import { beforeEach, expect, it, vi, mock } from 'bun:test';
import { mockSize } from './mockSize';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { config } from '@grafana/runtime';

import { choose } from '../chat/modelChoice';
import { openScripted } from '../chat/scriptedSession';
import type { TimelineItem } from '../agent/session';
import type { Model, ProviderList } from '../contracts';
import ChatView from './ChatView';

const mockGet = vi.fn();

mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet }),
}));

// the default provider has no default model, and its models have no names of the provider
const offer: ProviderList = {
  defaultProvider: 'ollama-local',
  providers: [
    { id: 'ollama-local', label: 'Ollama (local)', ready: true, keySet: false },
    { id: 'openai', label: 'OpenAI API', ready: true, keySet: true, defaultModel: 'gpt-5.2-mini' },
  ],
};
const models: Record<string, Model[]> = {
  'ollama-local': [{ id: 'glm-5.3-flash:cloud' }, { id: 'qwen3:8b' }],
  openai: [{ id: 'gpt-5.2-mini', displayName: 'GPT-5.2 mini' }],
};

let user = 900;

function serve(providers: ProviderList, catalog: Record<string, Model[]>) {
  mockGet.mockImplementation(async (path: string) => {
    const provider = new URL(path, 'http://localhost').searchParams.get('provider');
    return provider ? { items: catalog[provider] ?? [] } : providers;
  });
}

beforeEach(() => {
  Object.assign(config.bootData.user, { isSignedIn: true, id: ++user, orgId: 1, login: `user-${user}` });
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  serve(offer, models);
});

async function showChat(items: TimelineItem[] = []) {
  openScripted({ items });
  render(<ChatView />);
  const picker = await screen.findByRole('button', { name: /^Model: / });
  await waitFor(() => expect(picker).toHaveTextContent('Ollama · choose a model'));
}

it('names the model of a turn as the picker does, with its id only in the title', async () => {
  const answer = (id: string, provider: string, model: string) =>
    ({ type: 'assistant', id, text: id, reasoning: '', streaming: false, provider, model }) as const;
  await showChat([
    { type: 'user', id: 'u1', text: 'q1', mentions: [] },
    answer('a1', 'ollama-local', 'glm-5.3-flash:cloud'),
    { type: 'user', id: 'u2', text: 'q2', mentions: [] },
    answer('a2', 'ollama-local', 'retired-model'),
    { type: 'user', id: 'u3', text: 'q3', mentions: [] },
    // a provider whose list the chat has not read
    answer('a3', 'openai', 'gpt-5.2-mini'),
  ]);
  const log = within(screen.getByRole('log'));
  expect(log.getByText('Ollama · GLM 5.3 flash cloud')).toHaveAttribute(
    'title',
    'Ollama (local) · glm-5.3-flash:cloud'
  );
  expect(log.getByText('Ollama · Retired model')).toHaveAttribute('title', 'Ollama (local) · retired-model');
  expect(log.getByText('OpenAI · GPT 5.2 mini')).toHaveAttribute('title', 'OpenAI API · gpt-5.2-mini');
  // the mark of the provider comes before the name, hidden from readers, who read the name
  const glyphs = log
    .getAllByText(/ · /)
    .map((label) => label.querySelector('svg[aria-hidden="true"]')?.getAttribute('data-glyph'));
  expect(glyphs).toEqual(['ollama', 'ollama', 'openai']);
});

it('asks for a model next to the composer until one is picked', async () => {
  await showChat();
  expect(screen.getByText('Choose a model to start.')).toBeInTheDocument();
  act(() => choose({ provider: 'ollama-local', model: 'qwen3:8b' }));
  expect(screen.queryByText('Choose a model to start.')).not.toBeInTheDocument();
});

it('leaves the text of the model notice and of a fixed model to select', async () => {
  window.localStorage.setItem(
    `vshuraeff-kialisto-app:model-choice:${user}:1`,
    JSON.stringify({ provider: 'openrouter', model: 'gone' })
  );
  await showChat();
  const message = screen.getByRole('textbox', { name: 'Message' });
  const notice = screen.getByText(/is no longer offered/);
  // true: nothing cancelled the press, so the browser can start a selection
  expect(fireEvent.mouseDown(notice)).toBe(true);
  expect(message).not.toHaveFocus();
});

it('leaves the name of the only model to select', async () => {
  const single: ProviderList = { defaultProvider: 'openai', providers: [offer.providers[1]] };
  mockGet.mockImplementation(async (path: string) => (path.endsWith('/providers') ? single : { items: models.openai }));
  openScripted();
  render(<ChatView />);
  const label = await screen.findByText('GPT-5.2 mini');
  expect(fireEvent.mouseDown(label)).toBe(true);
  expect(screen.getByRole('textbox', { name: 'Message' })).not.toHaveFocus();
});

it('keeps the focus in the search field of a long model list', async () => {
  const many: Model[] = Array.from({ length: 12 }, (_, n) => ({ id: `model-${n + 1}` }));
  mockGet.mockImplementation(async (path: string) =>
    path.endsWith('/providers') ? offer : { items: path.endsWith('=ollama-local') ? many : models.openai }
  );
  await showChat();
  await userEvent.click(screen.getByRole('button', { name: /^Model: / }));
  const search = await screen.findByRole('combobox', { name: 'Search models' });
  await userEvent.click(search);
  expect(search).toHaveFocus();
  await userEvent.type(search, 'model-12');
  expect(search).toHaveValue('model-12');
});

it('keeps the provider in a narrow composer for a shared model name', async () => {
  const all = {
    ...offer,
    providers: [...offer.providers, { id: 'custom', label: 'Custom OpenAI-compatible', ready: true, keySet: false }],
  };
  const listed: Record<string, Model[]> = { ...models, custom: [{ id: 'glm-5.3-flash:cloud' }] };
  serve(all, listed);
  const width = mockSize('clientWidth', () => 380);
  global.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe() {
      this.callback([], this);
    }
    unobserve() {}
    disconnect() {}
  };
  try {
    openScripted();
    render(<ChatView />);
    const picker = await screen.findByRole('button', { name: /^Model: / });
    await waitFor(() => expect(picker).toHaveTextContent(/^choose a model$/));
    expect(picker).toHaveAccessibleName('Model: Ollama · choose a model');
    expect(picker).toHaveAttribute('title', 'Ollama (local) · choose a model');
    act(() => choose({ provider: 'ollama-local', model: 'glm-5.3-flash:cloud' }));
    await waitFor(() => expect(picker).toHaveTextContent('Ollama · GLM 5.3 flash cloud'));
    expect(picker).toHaveAccessibleName('Model: Ollama · GLM 5.3 flash cloud');
    act(() => choose({ provider: 'ollama-local', model: 'qwen3:8b' }));
    expect(picker).toHaveTextContent(/^Qwen3 8b$/);
    expect(picker).toHaveAccessibleName('Model: Ollama · Qwen3 8b');
  } finally {
    width.mockRestore();
  }
});
