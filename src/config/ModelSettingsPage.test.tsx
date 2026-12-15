import { describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

import { parseStatus, type ProviderTestResponse } from '../contracts';
import unconfigured from './testdata/status-unconfigured.json';
import {
  mockPost,
  update,
  legacyData,
  savedProviders,
  working,
  show,
  section,
  status,
  defaultProvider,
  enable,
  edit,
  openAdvanced,
  selectModel,
  save,
  chooseDefault,
  loadModels,
  runCheck,
  passCheck,
  written,
  key,
  CUSTOM,
} from './modelSettingsFixtures';

it('links back to the assistant workspace', async () => {
  show({});
  expect(await screen.findByRole('link', { name: 'Open assistant' })).toHaveAttribute(
    'href',
    '/a/vshuraeff-kialisto-app'
  );
});

it('parses the exact status shape emitted by the unconfigured Go resource', () => {
  const status = parseStatus(unconfigured);
  expect(status.model.ready).toBe(false);
  expect(status.model.contextTokens).toBeGreaterThan(0);
  expect(status.pluginVersion).not.toBe('');
});

it('keeps a known incompatible saved model out of the assistant choices', async () => {
  show(savedProviders({ custom: { enabled: true, defaultModel: 'text-only' } }, 'custom'), {
    models: { custom: [{ id: 'text-only', tools: false }, { id: 'unknown-model' }] },
  });
  const card = section(CUSTOM);
  expect(
    await card.findByText('The selected model is incompatible with the assistant. Select another model or check again.')
  ).toBeInTheDocument();
  expect(card.getByRole('combobox', { name: 'Default model' })).toHaveValue('Text only');
  openAdvanced(CUSTOM);
  fireEvent.click(card.getByRole('radio', { name: 'Only selected models' }));
  expect(card.getByRole('checkbox', { name: /Unknown model/ })).toBeInTheDocument();
  expect(card.queryByRole('checkbox', { name: /Text only/ })).not.toBeInTheDocument();
  fireEvent.click(card.getByRole('button', { name: 'Clear saved model' }));
  expect(card.queryByRole('button', { name: 'Clear saved model' })).not.toBeInTheDocument();
});

describe('Save with several providers', () => {
  const router = 'OpenRouter';
  const down = { models: [], modelsProblem: { code: 'upstream_unreachable', message: 'Offline' } };
  const model = 'vendor/chat';

  function connected(enabled = true) {
    show({
      ...savedProviders(
        {
          custom: { enabled: true, endpoint: 'https://models.example/v1', defaultModel: 'other' },
          openrouter: { enabled, defaultModel: model },
        },
        'custom'
      ),
      secureJsonFields: { 'providerCredential.openrouter': true },
    });
    return section(router);
  }

  async function blocked(reason: RegExp) {
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(reason);
  }

  it.each([
    ['upstream_auth_failed', /Settings were not saved. openrouter.ai rejected the API key/],
    ['destination_denied', /Settings were not saved. Grafana blocks connections to openrouter.ai/],
    ['upstream_timeout', /Settings were not saved. OpenRouter did not answer. Check again later/],
  ] as const)('explains a failed replacement key check (%s)', async (code, reason) => {
    connected();
    edit(router, 'API key', key);
    mockPost.mockResolvedValueOnce({ models: [], modelsProblem: { code, message: 'Failed' } });
    await runCheck(router);
    await blocked(reason);
  });

  it('refuses a hand-typed non-tool ID with a saved OpenRouter key before Check', async () => {
    connected();
    chooseDefault(router, 'mistralai/pixtral-large-2502');
    await blocked(/Settings were not saved. In OpenRouter, press “Check”/);
    expect(mockPost).not.toHaveBeenCalled();
    mockPost.mockResolvedValueOnce({
      models: [],
      testedModel: 'mistralai/pixtral-large-2502',
      chatProblem: { code: 'model_incompatible', message: 'No tools' },
    });
    await runCheck(router);
    expect(mockPost.mock.calls[0][1]).toEqual({ provider: 'openrouter', model: 'mistralai/pixtral-large-2502' });
    await blocked(/Choose a different model for OpenRouter/);
  });

  it('refuses a rejected default when the provider goes down and Check retries with a new key', async () => {
    connected();
    mockPost.mockResolvedValueOnce({
      models: [],
      testedModel: model,
      chatProblem: { code: 'model_incompatible', message: 'No tools' },
    });
    await runCheck(router);
    await blocked(/Choose a different model for OpenRouter/);
    edit(router, 'API key', key);
    mockPost.mockResolvedValueOnce(down);
    await runCheck(router);
    expect(mockPost.mock.calls[1][1]).toEqual({ provider: 'openrouter', model, key });
    await blocked(/Settings were not saved. OpenRouter did not answer. Check again later/);
  });

  it('keeps a rejection through a 200 with no tested model', async () => {
    connected();
    mockPost.mockResolvedValueOnce({
      models: [],
      testedModel: model,
      chatProblem: { code: 'model_not_allowed', message: 'Missing' },
    });
    await runCheck(router);
    mockPost.mockResolvedValueOnce(down);
    await runCheck(router);
    await blocked(/Choose a different model for OpenRouter/);
  });

  it('keeps another provider’s pending check when a check stops early in the same batch', async () => {
    const card = connected();
    enable('OpenAI API');
    mockPost.mockImplementationOnce(() => new Promise(() => undefined));
    await act(async () => {
      card.getByRole('button', { name: 'Check' }).click();
      section('OpenAI API').getByRole('button', { name: 'Refresh models' }).click();
    });
    expect(section('OpenAI API').getByText('Enter an API key first.')).toBeInTheDocument();
    expect(card.getByText(/Waiting for the check/)).toBeInTheDocument();
  });

  it('waits for the first check even on an unchanged provider', async () => {
    const card = connected();
    mockPost.mockImplementationOnce(() => new Promise(() => undefined));
    await runCheck(router);
    expect(card.getByText(/Waiting for the check/)).toBeInTheDocument();
    await blocked(/Settings were not saved. Waiting for the check of OpenRouter/);
  });

  it('keeps a pass on timeout but discards it on key replacement', async () => {
    connected();
    edit(router, 'API key', key);
    await passCheck(router, model);
    mockPost.mockResolvedValueOnce({
      models: [],
      testedModel: model,
      chatProblem: { code: 'upstream_timeout', message: 'Timed out' },
    });
    await runCheck(router);
    expect(section(router).queryByText(/could not be checked/)).not.toBeInTheDocument();
    edit(router, 'API key', 'different-fixture');
    await blocked(/Settings were not saved. In OpenRouter, press “Check”/);
    await passCheck(router, model);
    mockPost.mockRejectedValueOnce({ status: 503 });
    await runCheck(router);
    save();
    await screen.findByText('Model settings saved.');
  });

  it('allows another check after the transport cancels the first one', async () => {
    const card = connected();
    edit(router, 'API key', key);
    mockPost.mockRejectedValueOnce({ name: 'AbortError' });
    await runCheck(router);
    await blocked(/Settings were not saved. OpenRouter could not be checked/);
    expect(card.getByRole('button', { name: 'Check again' })).toBeEnabled();
  });

  it('does not accept a response that tested a different default', async () => {
    connected();
    edit(router, 'API key', key);
    await passCheck(router, 'other');
    await blocked(/Settings were not saved. OpenRouter could not be checked/);
  });

  it('cannot save a changed default by switching the provider off', async () => {
    connected();
    chooseDefault(router, 'changed');
    enable(router);
    await blocked(/Settings were not saved. Enable OpenRouter, then press “Check”/);
    enable(router);
    await passCheck(router, 'changed');
    enable(router);
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({
      providers: { openrouter: { enabled: false, defaultModel: 'changed' } },
    });
  });

  it('rejects an acknowledged provider change that was not stored', async () => {
    const { persisted } = show({
      ...savedProviders({ openrouter: { enabled: false, defaultModel: model } }),
      secureJsonFields: { 'providerCredential.openrouter': true },
    });
    enable(router);
    await passCheck(router, model);
    update.mockImplementationOnce(async (_, data) => ({ ...persisted(), ...data }));
    save();
    await screen.findByText(
      'Could not confirm that the model settings were saved. Reload the page before making more changes.'
    );
  });

  it('requires a check on enabling a provider with stored settings', async () => {
    connected(false);
    enable(router);
    await blocked(/Settings were not saved. In OpenRouter, press “Check”/);
    await passCheck(router, model);
    save();
    await screen.findByText('Model settings saved.');
  });

  it.each([
    ['Server address', 'https://models.example/new/v1'],
    ['Private CA certificate', 'new-ca'],
  ])('invalidates a pass on a %s edit', async (field, value) => {
    connected();
    await passCheck(CUSTOM, 'other');
    openAdvanced(CUSTOM);
    edit(CUSTOM, field, value);
    await blocked(/Settings were not saved. In Custom OpenAI-compatible, press “Check”/);
  });

  it('requires a fresh test for a list selection changed after Check', async () => {
    const card = connected();
    await passCheck(router, model);
    const field = card.getByRole('combobox', { name: 'Default model' });
    await selectModel(field, 'GPT 4.1');
    await blocked(/Settings were not saved. In OpenRouter, press “Check again”/);
    await passCheck(router, 'gpt-4.1');
    expect(mockPost.mock.calls[1][1].model).toBe('gpt-4.1');
    save();
    await screen.findByText('Model settings saved.');
  });

  it('keeps the default model check when the allowlist changes during the request', async () => {
    connected();
    enable('Ollama (local)');
    chooseDefault('Ollama (local)');
    const card = section('Ollama (local)');
    let answer: (value: ProviderTestResponse) => void = () => undefined;
    mockPost.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await runCheck('Ollama (local)');
    openAdvanced('Ollama (local)');
    fireEvent.click(card.getByRole('radio', { name: 'Only selected models' }));
    const add = card.getByLabelText('Add model ID');
    fireEvent.change(add, { target: { value: 'gpt-5.2-mini' } });
    fireEvent.keyDown(add, { key: 'Enter' });
    await act(async () => answer(working));
    expect(card.getByRole('combobox', { name: 'Default model' })).toHaveValue('GPT 5.2 mini');
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toHaveProperty('providers.ollama-local.models', ['gpt-5.2-mini']);
  });

  it('requires default membership but allows more models after Check', async () => {
    const card = connected();
    openAdvanced(router);
    fireEvent.click(card.getByRole('radio', { name: 'Only selected models' }));
    const add = card.getByLabelText('Add model ID');
    for (const value of ['alternative', model, 'extra']) {
      fireEvent.change(add, { target: { value } });
      fireEvent.keyDown(add, { key: 'Enter' });
      if (value === 'alternative') {
        await blocked(/Settings were not saved. Add the default model/);
      } else if (value === model) {
        await passCheck(router, model);
        expect(mockPost.mock.calls[0][1].models).toEqual(['alternative', model]);
      }
    }
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toHaveProperty('providers.openrouter.models', ['alternative', model, 'extra']);
    expect(mockPost).toHaveBeenCalledTimes(1);
  });
});

describe('a failed model list', () => {
  const router = 'OpenRouter';
  const noTools = 'vendor/no-tools';
  const listFailed = { code: 'upstream_error', message: 'The model provider is overloaded. Try again in a moment.' };

  function chatOnly(testedModel: string) {
    return { models: [], modelsProblem: listFailed, testedModel, reply: 'OK', latencyMs: 5 };
  }

  function routerSaved() {
    show(
      {
        ...savedProviders({ openrouter: { enabled: true, defaultModel: 'vendor/chat' } }, 'openrouter'),
        secureJsonFields: { 'providerCredential.openrouter': true },
      },
      { models: { openrouter: [{ id: 'vendor/chat' }] } }
    );
    return section(router);
  }

  it('keeps an earlier rejection when the list fails but the chat answers', async () => {
    routerSaved();
    chooseDefault(router, noTools);
    mockPost.mockResolvedValueOnce({
      models: [{ id: noTools, chat: false, incompatible: true }],
      testedModel: noTools,
      chatProblem: { code: 'model_incompatible', message: 'No tools' },
    });
    await runCheck(router);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    mockPost.mockResolvedValueOnce(chatOnly(noTools));
    await runCheck(router);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText(/Choose a different model for OpenRouter/)).toBeInTheDocument();
  });

  it('needs a working list to authorize a new OpenRouter default', async () => {
    routerSaved();
    chooseDefault(router, noTools);
    mockPost.mockResolvedValueOnce({ ...chatOnly(noTools), testedTools: true });
    await runCheck(router);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Settings were not saved. The model list for OpenRouter could not be read. Check again later/)
    ).toBeInTheDocument();
  });

  it('keeps the saved incompatible mark when only the chat answers', async () => {
    show(
      {
        ...savedProviders({ openrouter: { enabled: true, defaultModel: noTools } }, 'openrouter'),
        secureJsonFields: { 'providerCredential.openrouter': true },
      },
      { models: { openrouter: [{ id: noTools, chat: false, incompatible: true }, { id: 'vendor/chat' }] } }
    );
    await section(router).findByText(
      'The selected model is incompatible with the assistant. Select another model or check again.'
    );
    mockPost.mockResolvedValueOnce(chatOnly(noTools));
    await runCheck(router);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps a rejection after typing and clearing the key until a full check passes', async () => {
    routerSaved();
    mockPost.mockResolvedValueOnce({
      models: [],
      testedModel: 'vendor/chat',
      chatProblem: { code: 'model_incompatible', message: 'No tools' },
    });
    await runCheck(router);
    edit(router, 'API key', 'x');
    edit(router, 'API key', '');
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    mockPost.mockResolvedValueOnce({
      models: [{ id: 'vendor/chat', tools: true }],
      testedModel: 'vendor/chat',
      reply: 'OK',
    });
    await runCheck(router);
    save();
    await screen.findByText('Model settings saved.');
  });

  it.each(['missing', 'offline'])('requires tool proof after a Custom %s failure', async (reason) => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'https://m.example/v1', defaultModel: 'a' } }, 'custom'));
    chooseDefault(CUSTOM, 'needed');
    mockPost.mockResolvedValueOnce({
      models: [],
      modelsProblem: listFailed,
      testedModel: 'needed',
      chatProblem: {
        code: reason === 'missing' ? 'model_not_allowed' : 'upstream_unreachable',
        message: 'Unavailable',
      },
    });
    await runCheck(CUSTOM);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    mockPost.mockResolvedValueOnce(chatOnly('needed'));
    await runCheck(CUSTOM);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    mockPost.mockResolvedValueOnce({ ...chatOnly('needed'), testedTools: true });
    await runCheck(CUSTOM);
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({ providers: { custom: { defaultModel: 'needed' } } });
  });
  it('does not downgrade a tools refusal to a missing model', async () => {
    show(
      savedProviders({ custom: { enabled: true, endpoint: 'https://m.example/v1', defaultModel: noTools } }, 'custom')
    );
    for (const code of ['model_incompatible', 'model_not_allowed']) {
      mockPost.mockResolvedValueOnce({
        models: [],
        testedModel: noTools,
        chatProblem: { code, message: 'Unavailable' },
      });
      await runCheck(CUSTOM);
    }
    mockPost.mockResolvedValueOnce(chatOnly(noTools));
    await runCheck(CUSTOM);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText(/This model cannot use the assistant’s tools/)).toBeInTheDocument();
  });
  it('R3 names the failed list after a new key replaces the rejected one', async () => {
    routerSaved();
    mockPost.mockResolvedValueOnce({
      models: [],
      testedModel: 'vendor/chat',
      chatProblem: { code: 'model_incompatible', message: 'No tools' },
    });
    await runCheck(router);
    edit(router, 'API key', 'replacement-fixture');
    mockPost.mockResolvedValueOnce(chatOnly('vendor/chat'));
    await runCheck(router);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText(/Settings were not saved. The model list for OpenRouter/)).toBeInTheDocument();
  });
  it('allows an explicit Custom model on a server without a model list', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'https://m.example/v1' } }, 'custom'));
    chooseDefault(CUSTOM, 'typed');
    mockPost.mockResolvedValueOnce(chatOnly('typed'));
    await runCheck(CUSTOM);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Settings were not saved. Custom OpenAI-compatible could not be checked/)
    ).toBeInTheDocument();
    mockPost.mockResolvedValueOnce({ ...chatOnly('typed'), testedTools: true });
    await runCheck(CUSTOM);
    mockPost.mockRejectedValueOnce({ status: 503 });
    await runCheck(CUSTOM);
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({ providers: { custom: { defaultModel: 'typed' } } });
  });

  it('requires an explicit Custom id when the list fails even with tool proof', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'https://m.example/v1' } }, 'custom'));
    mockPost.mockResolvedValueOnce({ models: [], modelsProblem: chatOnly('other').modelsProblem });
    await loadModels(CUSTOM);
    expect(section(CUSTOM).getByRole('button', { name: 'Check' })).toBeDisabled();
    expect(section(CUSTOM).getByRole('combobox', { name: 'Default model' })).toHaveValue('');
  });

  it.each(['saved list', 'prior check'])('a Custom chat alone cannot undo a rejection from the %s', async (source) => {
    show(
      savedProviders({ custom: { enabled: true, endpoint: 'https://m.example/v1', defaultModel: noTools } }, 'custom'),
      {
        models: { custom: [{ id: noTools, incompatible: source === 'saved list' }] },
      }
    );
    if (source === 'prior check') {
      mockPost.mockResolvedValueOnce({
        models: [],
        testedModel: noTools,
        chatProblem: { code: 'model_incompatible', message: 'No tools' },
      });
      await runCheck(CUSTOM);
    }
    mockPost.mockResolvedValueOnce(chatOnly(noTools));
    await runCheck(CUSTOM);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
  });
});

describe('settings of an earlier version', () => {
  it.each([
    { jsonData: { ...legacyData, contextTokens: 32768 } },
    savedProviders(
      {
        custom: {
          enabled: true,
          endpoint: 'https://model.example/v1',
          defaultModel: 'fixture-model',
          contextTokens: 32768,
        },
      },
      'custom'
    ),
  ])('clears an inherited default and saves an explicit size %#', async (settings) => {
    show(settings);
    openAdvanced(CUSTOM);
    const field = () => section(CUSTOM).getByLabelText(/^Context window/);
    expect(field()).toHaveValue(null);
    edit(CUSTOM, 'Context window', '32768');
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({
      providers: { custom: { contextTokens: 32768, contextConfigured: true } },
    });
    expect(field()).toHaveValue(32768);
  });
  it('reopens an intentionally saved 32768', () => {
    show(
      savedProviders(
        {
          custom: {
            enabled: true,
            endpoint: 'https://model.example/v1',
            contextTokens: 32768,
            contextConfigured: true,
          },
        },
        'custom'
      )
    );
    openAdvanced(CUSTOM);
    expect(section(CUSTOM).getByLabelText(/^Context window/)).toHaveValue(32768);
  });
  it('shows the endpoint as the custom provider, enabled and default', () => {
    show({ jsonData: legacyData });
    expect(screen.getByText('These settings come from an earlier version.')).toBeInTheDocument();
    expect(section(CUSTOM).getByRole('switch')).toBeChecked();
    expect(section(CUSTOM).getByLabelText(/^Server address/)).toHaveValue('https://model.example/v1');
    // a saved model that the list lacks shows by a name made of its id
    expect(section(CUSTOM).getByRole('combobox', { name: 'Default model' })).toHaveValue('Fixture model');
    expect(defaultProvider()).toHaveValue(CUSTOM);
    expect(status(CUSTOM)).toBe('On · default');
  });

  it('saves the provider shape and keeps unrelated and earlier fields', async () => {
    show({ jsonData: legacyData });
    save();
    await screen.findByText('Model settings saved.');
    const { jsonData } = written();
    expect(jsonData).toEqual({
      ...legacyData,
      providers: expect.objectContaining({
        custom: {
          enabled: true,
          endpoint: 'https://model.example/v1',
          defaultModel: 'fixture-model',
          contextTokens: 65536,
          contextConfigured: true,
          caPEM: 'fixture-pem',
        },
        anthropic: { enabled: false },
      }),
      defaultProvider: 'custom',
      chatTimeoutSeconds: 600,
    });
    expect(written()).not.toHaveProperty('secureJsonData');
  });

  it('keeps the key of the earlier settings, which the backend uses for the custom provider', async () => {
    show({ jsonData: legacyData, secureJsonFields: { modelCredential: true } });
    expect(status(CUSTOM)).toBe('On · default · Key set');
    expect(
      section(CUSTOM).getByText('Leave blank to keep the saved API key. Enter a new key to replace it.')
    ).toBeInTheDocument();
    save();
    await screen.findByText('Model settings saved.');
    expect(written()).not.toHaveProperty('secureJsonData');
  });

  it('replaces the key of the earlier settings with a new key', async () => {
    show({ jsonData: legacyData, secureJsonFields: { modelCredential: true } });
    edit(CUSTOM, 'API key', key);
    await passCheck(CUSTOM, 'fixture-model');
    save();
    await screen.findByText('Model settings saved.');
    expect(written().secureJsonData).toEqual({
      'providerCredential.custom': JSON.stringify({ origin: 'https://model.example', key }),
      modelCredential: '',
    });
  });

  it('still shows the key of the earlier settings after a save with the custom provider off', async () => {
    show({ jsonData: legacyData, secureJsonFields: { modelCredential: true } });
    enable(CUSTOM);
    expect(status(CUSTOM)).toBe('Off · Key set');
    save();
    await screen.findByText('Model settings saved.');
    expect(written()).not.toHaveProperty('secureJsonData');
    expect(written().jsonData).toMatchObject({ providers: { custom: { enabled: false } } });
    expect(screen.queryByText('These settings come from an earlier version.')).not.toBeInTheDocument();

    expect(status(CUSTOM)).toBe('Off · Key set');
    enable(CUSTOM);
    expect(status(CUSTOM)).toBe('On · default · Key set');
    expect(
      section(CUSTOM).getByText('Leave blank to keep the saved API key. Enter a new key to replace it.')
    ).toBeInTheDocument();
    expect(section(CUSTOM).getByRole('button', { name: 'Reset' })).toBeInTheDocument();
  });

  it('shows the key of the earlier settings in the provider shape too', () => {
    show({
      ...savedProviders({ custom: { enabled: false, endpoint: 'https://model.example/v1' } }),
      secureJsonFields: { modelCredential: true },
    });
    expect(status(CUSTOM)).toBe('Off · Key set');
  });

  it('clears the earlier key too when the custom key is reset', async () => {
    const state = show({ jsonData: legacyData, secureJsonFields: { modelCredential: true } });
    fireEvent.click(section(CUSTOM).getByRole('button', { name: 'Reset' }));
    save();
    await screen.findByText('Model settings saved.');
    expect(written().secureJsonData).toEqual({ 'providerCredential.custom': '', modelCredential: '' });
    expect(state.persisted().secureJsonFields?.modelCredential).toBe(false);
    for (const field of ['modelEndpoint', 'defaultModel', 'contextTokens', 'modelCAPEM']) {
      expect(written().jsonData).not.toHaveProperty(field);
    }
    expect(written().jsonData).toMatchObject({
      readOnlySqlSources: ['fixture-source'],
      providers: { custom: { enabled: false } },
    });
  });

  it('enables nothing on a new install', () => {
    show({ jsonData: {} });
    expect(screen.queryByRole('combobox', { name: 'Default provider' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('switch').filter((item) => (item as HTMLInputElement).checked)).toHaveLength(0);
    expect(screen.queryByText('These settings come from an earlier version.')).not.toBeInTheDocument();
  });
});

it('saves a connected summary model separately from the chat default and returns to automatic', async () => {
  show(savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1', defaultModel: 'main' } }, 'custom'), {
    models: {
      custom: [
        { id: 'main', chat: true },
        { id: 'tiny', chat: true },
        { id: 'embed', chat: false },
      ],
    },
  });
  const pick = async (name: string) => {
    const combo = screen.getByRole('combobox', { name: 'Summary model' });
    fireEvent.click(combo);
    fireEvent.change(combo, { target: { value: name } });
    await act(async () => undefined);
    fireEvent.keyDown(combo, { key: 'ArrowDown' });
    fireEvent.keyDown(combo, { key: 'Enter' });
    save();
    await screen.findByText('Model settings saved.');
  };
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Summary model' })).toHaveValue('Automatic'));
  await pick('Tiny');
  expect(written().jsonData).toMatchObject({
    summaryModel: { provider: 'custom', model: 'tiny' },
    providers: { custom: { defaultModel: 'main' } },
  });
  await pick('Automatic');
  await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
  expect(update.mock.calls[1][1].jsonData).not.toHaveProperty('summaryModel');
});

describe('default provider', () => {
  it('offers only enabled providers', () => {
    show(
      savedProviders(
        { openai: { enabled: true }, custom: { enabled: true, endpoint: 'http://m.example/v1' } },
        'custom'
      )
    );
    expect(defaultProvider()).toHaveValue(CUSTOM);
    expect(status('OpenAI API')).toBe('On · No key');
    expect(status(CUSTOM)).toBe('On · default');
  });

  it('takes another enabled provider as the default', async () => {
    show({
      ...savedProviders(
        { openai: { enabled: true }, custom: { enabled: true, endpoint: 'http://m.example/v1' } },
        'custom'
      ),
      secureJsonFields: { 'providerCredential.openai': true },
    });
    fireEvent.click(defaultProvider());
    fireEvent.change(defaultProvider(), { target: { value: 'OpenAI' } });
    await act(async () => undefined);
    fireEvent.keyDown(defaultProvider(), { key: 'ArrowDown' });
    fireEvent.keyDown(defaultProvider(), { key: 'Enter' });
    await waitFor(() => expect(status('OpenAI API')).toBe('On · default · Key set'));
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({ defaultProvider: 'openai' });
  });

  it('moves to another enabled provider when the default is turned off', async () => {
    show({
      ...savedProviders(
        { openai: { enabled: true }, custom: { enabled: true, endpoint: 'http://m.example/v1' } },
        'custom'
      ),
      secureJsonFields: { 'providerCredential.openai': true },
    });
    enable(CUSTOM);
    expect(defaultProvider()).toHaveValue('OpenAI API');
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toEqual(
      expect.objectContaining({
        defaultProvider: 'openai',
        providers: expect.objectContaining({ custom: { enabled: false, endpoint: 'http://m.example/v1' } }),
      })
    );
  });

  it('is left out when no provider is enabled', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1' } }, 'custom'));
    enable(CUSTOM);
    expect(screen.getByText(/Enable at least one provider/)).toBeInTheDocument();
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).not.toHaveProperty('defaultProvider');
  });
});
