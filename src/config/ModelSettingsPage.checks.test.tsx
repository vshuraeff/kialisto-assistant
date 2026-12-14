import { describe, expect, it } from 'bun:test';
import { installClock, clock, restoreClock } from '../testClock';
import { type AppPluginMeta } from '@grafana/data';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';

import { MAX_PROVIDER_TEST_SIZE, type ProviderTestResponse } from '../contracts';
import {
  mockPost,
  update,
  legacyData,
  savedProviders,
  working,
  show,
  section,
  status,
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

describe('API keys', () => {
  it.each([
    ['Claude API (Anthropic)', 'anthropic', 'https://api.anthropic.com'],
    ['OpenAI API', 'openai', 'https://api.openai.com'],
    ['OpenRouter', 'openrouter', 'https://openrouter.ai'],
    ['Ollama Cloud', 'ollama-cloud', 'https://ollama.com'],
  ])('binds the key of %s to its fixed origin', async (label, id, origin) => {
    show({ jsonData: {} });
    enable(label);
    expect(section(label).queryByLabelText(/^Server address/)).not.toBeInTheDocument();
    edit(label, 'API key', key);
    chooseDefault(label);
    await passCheck(label);
    save();
    await screen.findByText('Model settings saved.');
    expect(written().secureJsonData).toEqual({ [`providerCredential.${id}`]: JSON.stringify({ origin, key }) });
    expect(written().jsonData).toEqual(
      expect.objectContaining({
        providers: expect.objectContaining({ [id]: { enabled: true, defaultModel: working.testedModel } }),
        defaultProvider: id,
      })
    );
    expect(section(label).getByLabelText(/^API key/)).toHaveValue('');
  });

  it.each([
    ['Ollama (local)', 'ollama-local', 'http://ollama.internal:11434/v1', 'http://ollama.internal:11434'],
    [CUSTOM, 'custom', 'https://vllm.example:8443/openai/v1', 'https://vllm.example:8443'],
  ])('binds the key of %s to the origin of its URL', async (label, id, url, origin) => {
    show({ jsonData: {} });
    enable(label);
    edit(label, 'Server address', url);
    edit(label, 'API key', key);
    chooseDefault(label);
    await passCheck(label);
    save();
    await screen.findByText('Model settings saved.');
    expect(written().secureJsonData).toEqual({ [`providerCredential.${id}`]: JSON.stringify({ origin, key }) });
    expect(written().jsonData).toEqual(
      expect.objectContaining({
        providers: expect.objectContaining({
          [id]: { enabled: true, endpoint: url, defaultModel: working.testedModel },
        }),
      })
    );
  });

  it('suggests the usual address of a local Ollama, without the path of its API', () => {
    show({ jsonData: {} });
    enable('Ollama (local)');
    expect(section('Ollama (local)').getByLabelText(/^Server address/)).toHaveValue('http://localhost:11434');
  });

  it('shows and saves the URL that the backend uses for a local Ollama enabled without one', async () => {
    show(savedProviders({ 'ollama-local': { enabled: true } }, 'ollama-local'));
    expect(section('Ollama (local)').getByLabelText(/^Server address/)).toHaveValue('http://localhost:11434');
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({
      providers: { 'ollama-local': { enabled: true, endpoint: 'http://localhost:11434/v1' } },
    });
  });

  it('takes an emptied URL of a local Ollama as the one that the backend uses, with its key', async () => {
    show({
      ...savedProviders({ 'ollama-local': { enabled: true, endpoint: 'http://localhost:11434/v1' } }, 'ollama-local'),
      secureJsonFields: { 'providerCredential.ollama-local': true },
    });
    edit('Ollama (local)', 'Server address', ' ');
    expect(
      section('Ollama (local)').queryByText('The saved key will be removed when you save.')
    ).not.toBeInTheDocument();
    save();
    await screen.findByText('Model settings saved.');
    expect(written()).not.toHaveProperty('secureJsonData');
    expect(written().jsonData).toMatchObject({
      providers: { 'ollama-local': { enabled: true, endpoint: 'http://localhost:11434/v1' } },
    });
  });

  it('refuses to enable a provider that needs a key without one', async () => {
    show({ jsonData: {} });
    enable('OpenRouter');
    save();
    await screen.findByText('Enter an API key for OpenRouter.');
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps a stored key and shows that it is set', async () => {
    show({
      ...savedProviders({ anthropic: { enabled: true } }, 'anthropic'),
      secureJsonFields: { 'providerCredential.anthropic': true },
    });
    expect(
      section('Claude API (Anthropic)').getByText(
        'Leave blank to keep the saved API key. Enter a new key to replace it.'
      )
    ).toBeInTheDocument();
    save();
    await screen.findByText('Model settings saved.');
    expect(written()).not.toHaveProperty('secureJsonData');
  });

  it.each(['https://other.example/v1', 'http://model.example/v1', 'https://model.example:8443/v1'])(
    'clears the stored key when the origin changes to %s',
    async (url) => {
      show({
        ...savedProviders({ custom: { enabled: true, endpoint: 'https://model.example/v1' } }, 'custom'),
        secureJsonFields: { 'providerCredential.custom': true },
      });
      edit(CUSTOM, 'Server address', url);
      expect(section(CUSTOM).getByText('The saved key will be removed when you save.')).toBeInTheDocument();
      chooseDefault(CUSTOM);
      await passCheck(CUSTOM);
      save();
      await screen.findByText('Model settings saved.');
      expect(written().secureJsonData).toEqual({ 'providerCredential.custom': '' });
    }
  );

  it('keeps the key on a path-only edit', async () => {
    show({
      ...savedProviders({ custom: { enabled: true, endpoint: 'https://model.example/v1' } }, 'custom'),
      secureJsonFields: { 'providerCredential.custom': true },
    });
    edit(CUSTOM, 'Server address', 'https://MODEL.example:443/custom/v1');
    chooseDefault(CUSTOM);
    await passCheck(CUSTOM);
    save();
    await screen.findByText('Model settings saved.');
    expect(written()).not.toHaveProperty('secureJsonData');
    expect(written().jsonData).toMatchObject({
      providers: { custom: { endpoint: 'https://model.example/custom/v1' } },
    });
  });

  it('explains when the backend does not use a stored key', async () => {
    show(
      {
        ...savedProviders({ custom: { enabled: true, endpoint: 'https://model.example/v1' } }, 'custom'),
        secureJsonFields: { 'providerCredential.custom': true },
      },
      { keySet: { custom: false } }
    );
    await section(CUSTOM).findByText('The saved key cannot be used for this provider.');
    expect(section(CUSTOM).queryByText(/Leave blank to keep the saved API key/)).not.toBeInTheDocument();
  });
});

describe('checks', () => {
  function paste(label: string, value: string) {
    const field = section(label).getByLabelText(/^API key/);
    fireEvent.change(field, { target: { value } });
    fireEvent.paste(field);
  }

  function checkStatus(label: string) {
    return section(label).getByRole('status');
  }

  it('never tests Astra at the top of the catalog and checks only the selected model on click', async () => {
    show({ jsonData: {} });
    const label = 'OpenAI API';
    enable(label);
    const card = section(label);
    paste(label, key);
    expect(mockPost).not.toHaveBeenCalled();
    expect(card.getByRole('button', { name: 'Check' })).toBeDisabled();
    mockPost.mockResolvedValueOnce({ models: [{ id: 'gpt-6.3-astra', created: 500, chat: true }, ...working.models] });
    await act(async () => {
      fireEvent.blur(card.getByLabelText(/^API key/));
    });
    expect(mockPost).toHaveBeenCalledWith(
      '/api/plugins/fixture-assistant-app/resources/v1/providers/models',
      { provider: 'openai', key },
      expect.anything()
    );
    expect(checkStatus(label)).not.toHaveTextContent(/verified|Tool support confirmed/);
    const model = card.getByRole('combobox', { name: 'Default model' });
    expect(model).toHaveValue('');
    expect(card.getByRole('button', { name: 'Check' })).toBeDisabled();
    await selectModel(model, 'GPT 5.2 mini');
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(card.getByText(/test request to gpt-5.2-mini/)).toBeVisible();
    let answer: (value: ProviderTestResponse) => void = () => undefined;
    mockPost.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await runCheck(label);
    await waitFor(() => expect(checkStatus('OpenAI API')).toHaveTextContent('Checking API key…'));
    expect(section('OpenAI API').getByRole('button', { name: 'Check again' })).toBeDisabled();
    answer(working);
    await waitFor(() =>
      expect(checkStatus('OpenAI API')).toHaveTextContent(
        'API key verified. 2 models available. Test reply from GPT 5.2 mini in 840 ms: "OK"'
      )
    );
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost).toHaveBeenCalledWith(
      '/api/plugins/fixture-assistant-app/resources/v1/providers/test',
      { provider: 'openai', key, model: 'gpt-5.2-mini' },
      expect.objectContaining({ showErrorAlert: false })
    );
    expect(screen.getByText('You have unsaved changes.')).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();

    // the models are offered by name, and one that cannot chat is not. the dropdown takes the same list, whose rows
    // jsdom does not draw
    openAdvanced('OpenAI API');
    fireEvent.click(section('OpenAI API').getByRole('radio', { name: 'Only selected models' }));
    expect(
      section('OpenAI API')
        .getAllByRole('checkbox')
        .map((box) => box.closest('label')?.textContent)
    ).toEqual(['GPT 5.2 minigpt-5.2-mini', 'GPT 4.1gpt-4.1']);
    fireEvent.click(section('OpenAI API').getByRole('radio', { name: 'All models except' }));

    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({
      providers: { openai: { enabled: true, defaultModel: 'gpt-5.2-mini' } },
    });
    expect(written().secureJsonData).toEqual({
      'providerCredential.openai': JSON.stringify({ origin: 'https://api.openai.com', key }),
    });
  });

  it('requires a fresh check after changing the model selected from the catalog', async () => {
    const label = 'OpenAI API';
    const id = 'openai';
    const first = {
      models: [
        { id: 'ergo', chat: true },
        { id: 'muse-spark-open', chat: true },
      ],
      testedModel: 'ergo',
      testedTools: true,
      latencyMs: 2010,
    };
    show({}, { check: first });
    enable(label);
    const card = section(label);
    paste(label, key);
    mockPost.mockResolvedValueOnce({ models: first.models });
    await loadModels(label);
    await selectModel(card.getByRole('combobox', { name: 'Default model' }), 'Ergo');
    await runCheck(label);
    await waitFor(() => expect(checkStatus(label)).toHaveTextContent('Tested Ergo'));
    expect(status(label)).toContain('Unsaved key');
    const field = card.getByRole('combobox', { name: 'Default model' });
    await waitFor(() => expect(field).toHaveValue('Ergo'));
    await selectModel(field, 'Muse spark open');
    expect(checkStatus(label)).not.toHaveTextContent(/Tested Ergo|Tool support confirmed/);
    const prompt = `In ${label}, press “Check again” to test Muse spark open before saving.`;
    expect(card.getByText(prompt)).toBeVisible();
    save();
    const bar = screen.getByRole('group', { name: 'Save changes' });
    expect(bar).toContainElement(screen.getByRole('button', { name: 'Save model settings' }));
    expect(within(bar).getByRole('alert')).toHaveTextContent('Settings were not saved. ' + prompt);
    expect(update).not.toHaveBeenCalled();
    expect(mockPost).toHaveBeenCalledTimes(2);
    mockPost.mockResolvedValueOnce({ ...first, testedModel: 'muse-spark-open' });
    await runCheck(label);
    expect(mockPost.mock.calls[2][1]).toMatchObject({ provider: id, model: 'muse-spark-open' });
    expect(checkStatus(label)).toHaveTextContent('Tested Muse spark open');
    await act(async () => save());
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({ providers: { [id]: { defaultModel: 'muse-spark-open' } } });
    expect(status(label)).toContain('Key set');
  });

  it('keeps a chosen model and tests it', async () => {
    show({ jsonData: {} }, { check: { ...working, testedModel: 'gpt-4.1' } });
    enable('OpenAI API');
    chooseDefault('OpenAI API', 'gpt-4.1');
    paste('OpenAI API', key);
    expect(mockPost).not.toHaveBeenCalled();
    const card = section('OpenAI API');
    card.getByLabelText(/^API key/).focus();
    expect(fireEvent.mouseDown(card.getByRole('button', { name: 'Check' }))).toBe(false);
    await runCheck('OpenAI API');
    expect(mockPost).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(checkStatus('OpenAI API')).toHaveTextContent('Test reply from GPT 4.1'));
    expect(mockPost).toHaveBeenCalledWith(
      expect.stringMatching(/\/providers\/test$/),
      { provider: 'openai', key, model: 'gpt-4.1' },
      expect.anything()
    );
  });

  it('keeps checks scoped to the selected provider when model names match', async () => {
    const openai = 'OpenAI API';
    const router = 'OpenRouter';
    const models = [{ id: 'gpt-5.2-mini', displayName: 'Shared model', chat: true }];
    show(
      savedProviders(
        {
          openai: { enabled: true, defaultModel: 'gpt-5.2-mini' },
          openrouter: { enabled: true, defaultModel: 'openai/gpt-5.2-mini' },
        },
        'openrouter'
      ),
      { models: { openai: models, openrouter: [{ ...models[0], id: 'openai/gpt-5.2-mini' }] } }
    );
    await act(async () => undefined);
    for (const label of [openai, router]) {
      expect(section(label).getByRole('combobox', { name: 'Default model' })).toHaveValue('Shared model');
    }
    paste(openai, key);
    mockPost.mockResolvedValueOnce({ models });
    const input = section(openai).getByLabelText(/^API key/);
    input.focus();
    expect(fireEvent.mouseDown(section(openai).getByRole('button', { name: 'Refresh models' }))).toBe(false);
    await loadModels(openai);
    expect(mockPost.mock.calls[0][1]).toEqual({ provider: 'openai', key });
    await runCheck(openai);
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[1][1]).toEqual({ provider: 'openai', key, model: 'gpt-5.2-mini' });
    expect(section(router).queryByRole('status')).toBeNull();
  });

  it('checks the saved key without sending one', async () => {
    show({
      ...savedProviders({ anthropic: { enabled: true, defaultModel: 'claude-fixture' } }, 'anthropic'),
      secureJsonFields: { 'providerCredential.anthropic': true },
    });
    fireEvent.click(section('Claude API (Anthropic)').getByRole('button', { name: 'Check' }));
    await waitFor(() => expect(checkStatus('Claude API (Anthropic)')).toHaveTextContent('API key verified.'));
    expect(mockPost).toHaveBeenCalledWith(
      expect.any(String),
      { provider: 'anthropic', model: 'claude-fixture' },
      expect.anything()
    );
    // the button checks again with the same inputs
    fireEvent.click(section('Claude API (Anthropic)').getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
  });

  it('names the models of an unsaved allowlist that the check found unable to work', async () => {
    show({ jsonData: {} }, { check: { ...working, incompatibleModels: ['gpt-4.1-batch'] } });
    enable('OpenAI API');
    openAdvanced('OpenAI API');
    fireEvent.click(section('OpenAI API').getByRole('radio', { name: 'Only selected models' }));
    const add = section('OpenAI API').getByLabelText('Add model ID');
    for (const id of ['gpt-4.1-batch', 'gpt-5.2-mini']) {
      fireEvent.change(add, { target: { value: id } });
      fireEvent.keyDown(add, { key: 'Enter' });
    }
    paste('OpenAI API', key);
    chooseDefault('OpenAI API');
    await runCheck('OpenAI API');
    await waitFor(() =>
      expect(checkStatus('OpenAI API')).toHaveTextContent('Incompatible models in the selection: gpt-4.1-batch.')
    );
    expect(mockPost).toHaveBeenCalledWith(
      expect.any(String),
      { provider: 'openai', key, model: 'gpt-5.2-mini', models: ['gpt-4.1-batch', 'gpt-5.2-mini'] },
      expect.anything()
    );
    // the model stays out of the choices, and its row in the allowlist says why
    const card = section('OpenAI API');
    expect(card.getByText('Incompatible with the assistant')).toBeInTheDocument();
    expect(card.getAllByRole('checkbox')).toHaveLength(3);
    fireEvent.click(card.getByRole('checkbox', { name: /batch/i }));
    expect(checkStatus('OpenAI API')).toHaveTextContent('API key verified.');
    expect(checkStatus('OpenAI API')).not.toHaveTextContent('Incompatible models in the selection');
  });

  it('refuses to save a default that a running check then names as unable to work', async () => {
    show({ jsonData: {} });
    enable('OpenAI API');
    openAdvanced('OpenAI API');
    const card = section('OpenAI API');
    fireEvent.click(card.getByRole('radio', { name: 'Only selected models' }));
    const add = card.getByLabelText('Add model ID');
    for (const id of ['gpt-4.1-batch', 'gpt-5.2-mini']) {
      fireEvent.change(add, { target: { value: id } });
      fireEvent.keyDown(add, { key: 'Enter' });
    }
    let answer: (value: ProviderTestResponse) => void = () => undefined;
    mockPost.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    paste('OpenAI API', key);
    chooseDefault('OpenAI API');
    await runCheck('OpenAI API');
    await waitFor(() => expect(checkStatus('OpenAI API')).toHaveTextContent('Checking API key…'));
    // chosen while the check runs; its answer names the model but does not list it
    chooseDefault('OpenAI API', 'gpt-4.1-batch');
    await act(async () => answer({ ...working, incompatibleModels: ['gpt-4.1-batch'] }));
    expect(
      card.getByText('The selected model is incompatible with the assistant. Select another model or check again.')
    ).toBeInTheDocument();
    save();
    expect(await screen.findByText(/Choose a different model for OpenAI API/)).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    [
      'more ids than a check takes',
      Array.from({ length: 1001 }, (_, i) => (i === 0 ? 'gpt-5.2-mini' : `model-${i}`)),
      'it has more than 1000 models',
    ],
    ['an id that is too long', ['gpt-5.2-mini', 'm'.repeat(513)], 'it contains a model ID longer than 512 characters'],
  ])('checks without an allowlist of %s and says so', async (_name, models, reason) => {
    show(savedProviders({ openai: { enabled: true, defaultModel: 'gpt-5.2-mini', models } }, 'openai'));
    paste('OpenAI API', key);
    await runCheck('OpenAI API');
    await waitFor(() =>
      expect(checkStatus('OpenAI API')).toHaveTextContent(`The model list was skipped because ${reason}.`)
    );
    expect(mockPost).toHaveBeenCalledWith(
      expect.any(String),
      { provider: 'openai', key, model: 'gpt-5.2-mini' },
      expect.anything()
    );
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText(/Settings were not saved. Shorten the list of allowed models/)).toBeInTheDocument();
  });

  it('checks without an allowlist that the certificate leaves no room for, and says so', async () => {
    const caPEM = 'A'.repeat(MAX_PROVIDER_TEST_SIZE - 200);
    show(
      savedProviders(
        {
          custom: {
            enabled: true,
            defaultModel: 'gpt-5.2-mini',
            endpoint: 'https://models.example/v1',
            caPEM,
            models: ['m'.repeat(512), 'gpt-5.2-mini'],
          },
        },
        'custom'
      )
    );
    fireEvent.click(section(CUSTOM).getByRole('button', { name: 'Check' }));
    await waitFor(() =>
      expect(checkStatus(CUSTOM)).toHaveTextContent(
        'The model list was skipped because it is too large to send with the check.'
      )
    );
    expect(mockPost).toHaveBeenCalledWith(
      expect.any(String),
      { provider: 'custom', endpoint: 'https://models.example/v1', caPEM, model: 'gpt-5.2-mini' },
      expect.anything()
    );
  });

  it('does not send a check that is too large even without the allowlist', async () => {
    show(
      savedProviders(
        {
          custom: {
            enabled: true,
            defaultModel: 'gpt-5.2-mini',
            endpoint: 'https://models.example/v1',
            caPEM: 'A'.repeat(MAX_PROVIDER_TEST_SIZE),
          },
        },
        'custom'
      )
    );
    fireEvent.click(section(CUSTOM).getByRole('button', { name: 'Check' }));
    expect(checkStatus(CUSTOM)).toHaveTextContent(
      'The key or the certificate of Custom OpenAI-compatible is too large to check.'
    );
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('says that the backend found the check too large', async () => {
    show(
      { jsonData: {} },
      { check: { status: 413, data: { error: { code: 'payload_too_large', message: 'too large' } } } }
    );
    enable('OpenAI API');
    paste('OpenAI API', key);
    chooseDefault('OpenAI API');
    await runCheck('OpenAI API');
    await waitFor(() =>
      expect(checkStatus('OpenAI API')).toHaveTextContent(
        'The settings are too large to check. Shorten the certificate or the list of allowed models.'
      )
    );
  });

  it('checks without the saved key while its removal waits for the save', async () => {
    show({
      ...savedProviders(
        { custom: { enabled: true, endpoint: 'http://m.example/v1', defaultModel: 'gpt-4.1' } },
        'custom'
      ),
      secureJsonFields: { 'providerCredential.custom': true },
    });
    const request = { provider: 'custom', endpoint: 'http://m.example/v1', caPEM: '', model: 'gpt-4.1' };
    fireEvent.click(section(CUSTOM).getByRole('button', { name: 'Reset' }));
    enable(CUSTOM);
    expect(section(CUSTOM).getByLabelText(/^Server address/)).toHaveValue('');
    expect(section(CUSTOM).getByRole('combobox', { name: 'Default model' })).toHaveValue('');
    edit(CUSTOM, 'Server address', request.endpoint);
    chooseDefault(CUSTOM, request.model);
    fireEvent.click(section(CUSTOM).getByRole('button', { name: 'Check' }));
    await waitFor(() => expect(checkStatus(CUSTOM)).toHaveTextContent('Connection successful.'));
    expect(mockPost).toHaveBeenLastCalledWith(
      expect.any(String),
      { ...request, withoutStoredKey: true },
      expect.anything()
    );
  });

  it('checks the unsaved address and certificate of a local server', async () => {
    show({ jsonData: {} });
    enable('Ollama (local)');
    edit('Ollama (local)', 'Server address', 'http://ollama.internal:11434');
    openAdvanced('Ollama (local)');
    edit('Ollama (local)', 'Private CA certificate', ' fixture-ca ');
    fireEvent.blur(section('Ollama (local)').getByLabelText(/^Server address/));
    fireEvent.blur(section('Ollama (local)').getByLabelText(/^Private CA certificate/));
    expect(mockPost).not.toHaveBeenCalled();
    chooseDefault('Ollama (local)');
    await runCheck('Ollama (local)');
    await waitFor(() => expect(checkStatus('Ollama (local)')).toHaveTextContent('Connection successful.'));
    expect(mockPost).toHaveBeenCalledWith(
      expect.any(String),
      {
        provider: 'ollama-local',
        endpoint: 'http://ollama.internal:11434/v1',
        model: 'gpt-5.2-mini',
        caPEM: 'fixture-ca',
      },
      expect.anything()
    );
  });

  it.each<[string, ProviderTestResponse, string]>([
    [
      'a host that cannot be found',
      {
        models: [],
        modelsProblem: { code: 'upstream_unreachable', message: 'The model hostname could not be resolved.' },
      },
      'Could not reach api.openai.com. The model hostname could not be resolved. Check whether Grafana can reach this host.',
    ],
    [
      'a rejected key',
      {
        models: [],
        modelsProblem: { code: 'upstream_auth_failed', message: 'The model endpoint rejected authentication.' },
      },
      'api.openai.com rejected the API key. Verify the full key or generate a new one.',
    ],
    [
      'no credit',
      {
        ...working,
        chatProblem: {
          code: 'upstream_error',
          message:
            'No credit left on the OpenAI API account, or it reached its spending limit. Add credit or raise the limit in the billing settings of the account, then try again.',
        },
      },
      'API key verified. 2 models available.The test chat with GPT 5.2 mini failed: No credit left on the OpenAI API account',
    ],
    [
      'a model that stops before it answers',
      { ...working, reply: undefined, testedTools: undefined },
      'Check could not confirm tool support. Try again or choose another model.',
    ],
  ])('says what went wrong in plain words: %s', async (_name, check, text) => {
    show({ jsonData: {} }, { check });
    enable('OpenAI API');
    paste('OpenAI API', key);
    chooseDefault('OpenAI API');
    await runCheck('OpenAI API');
    await waitFor(() => expect(checkStatus('OpenAI API')).toHaveTextContent(text));
    expect(checkStatus('OpenAI API').textContent).not.toMatch(/upstream_|_error|_failed/);
  });

  it('does not substitute another model after a failed chat', async () => {
    show(
      { jsonData: {} },
      {
        check: {
          ...working,
          chatProblem: {
            code: 'model_not_allowed',
            message:
              'The model "gpt-5.2-mini" did not take the test chat. Pick another model for the assistant and check again.',
          },
        },
      }
    );
    enable('OpenAI API');
    paste('OpenAI API', key);
    chooseDefault('OpenAI API');
    await runCheck('OpenAI API');
    await waitFor(() => expect(checkStatus('OpenAI API')).toHaveTextContent('Pick another model'));
    expect(section('OpenAI API').getByRole('combobox', { name: 'Default model' })).toHaveValue('GPT 5.2 mini');
  });

  it('says that a check of the provider is already running', async () => {
    show({ jsonData: {} }, { check: { status: 429, data: { error: { code: 'too_many_requests', message: 'busy' } } } });
    enable('OpenAI API');
    paste('OpenAI API', key);
    chooseDefault('OpenAI API');
    await runCheck('OpenAI API');
    await waitFor(() =>
      expect(checkStatus('OpenAI API')).toHaveTextContent(
        'A provider check is already in progress. Wait for it to finish before trying again.'
      )
    );
  });

  it('drops the answer of a check whose key changed meanwhile', async () => {
    show({ jsonData: {} });
    enable('OpenAI API');
    let answer: (value: ProviderTestResponse) => void = () => undefined;
    mockPost.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    paste('OpenAI API', key);
    chooseDefault('OpenAI API');
    await runCheck('OpenAI API');
    await waitFor(() => expect(checkStatus('OpenAI API')).toHaveTextContent('Checking API key…'));
    edit('OpenAI API', 'API key', 'another-key');
    await act(async () => answer(working));
    expect(section('OpenAI API').queryByRole('status')).not.toBeInTheDocument();
    expect(section('OpenAI API').getByRole('combobox', { name: 'Default model' })).toHaveValue('GPT 5.2 mini');
  });

  it('forgets a check when the key changes', async () => {
    show({ jsonData: {} });
    enable('OpenAI API');
    paste('OpenAI API', key);
    chooseDefault('OpenAI API');
    await runCheck('OpenAI API');
    await waitFor(() => expect(checkStatus('OpenAI API')).toHaveTextContent('API key verified.'));
    edit('OpenAI API', 'API key', 'another-key');
    expect(section('OpenAI API').queryByRole('status')).not.toBeInTheDocument();
    mockPost.mockResolvedValueOnce({ models: working.models });
    await act(async () => {
      fireEvent.blur(section('OpenAI API').getByLabelText(/^API key/));
    });
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/providers\/models$/),
      { provider: 'openai', key: 'another-key' },
      expect.anything()
    );
    await runCheck('OpenAI API');
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(mockPost).toHaveBeenLastCalledWith(
      expect.any(String),
      { provider: 'openai', key: 'another-key', model: 'gpt-5.2-mini' },
      expect.anything()
    );
  });
});

it('cancels the hidden check on switch off and ignores its late answer after a save conflict', async () => {
  show(
    savedProviders(
      { custom: { enabled: true, defaultModel: 'gpt-5.2-mini', endpoint: 'https://old.example/v1' } },
      'custom'
    ),
    {
      shared: savedProviders({ custom: { enabled: true, endpoint: 'https://new.example/v1' } }, 'custom'),
    }
  );
  const card = section(CUSTOM);
  let answer: (value: ProviderTestResponse) => void = () => undefined;
  mockPost.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  fireEvent.click(card.getByRole('button', { name: 'Check' }));
  expect(card.getByText('Testing connection…')).toBeInTheDocument();
  const signal = mockPost.mock.calls[0][2].abortSignal;
  enable(CUSTOM);
  expect(signal.aborted).toBe(true);
  save();
  await screen.findByText(/The saved model settings changed/);
  await act(async () => answer(working));
  expect(card.getByRole('button', { name: 'Check' })).toBeInTheDocument();
  expect(card.getByRole('combobox', { name: 'Default model' })).toHaveValue('');
});

it.each<Partial<AppPluginMeta>>([
  { jsonData: { modelEndpoint: 'https://other.example/v1' } },
  { secureJsonFields: { 'providerCredential.custom': true } },
])('refreshes externally changed settings before writing', async (latest) => {
  show({ jsonData: legacyData }, { shared: latest });
  edit(CUSTOM, 'Server address', 'https://model.example/changed/v1');
  await passCheck(CUSTOM, 'fixture-model');
  save();
  await screen.findByText('The saved model settings changed. Review the current values and apply your edits again.');
  expect(update).not.toHaveBeenCalled();
  expect(section(CUSTOM).getByLabelText(/^Server address/)).toHaveValue(
    latest.jsonData?.modelEndpoint ?? 'https://model.example/v1'
  );
});

describe('a typed key and an address without https', () => {
  function paste(label: string, value: string) {
    const field = section(label).getByLabelText(/^API key/);
    fireEvent.change(field, { target: { value } });
    fireEvent.paste(field);
    fireEvent.blur(field);
  }

  it.each([
    'http://models.example.com/v1',
    // the backend looks up such a name in DNS and its search domains, so it can be another computer
    'http://models.localhost:8000/v1',
  ])('is not sent on its own to %s, only when the administrator presses Check', async (endpoint) => {
    installClock();
    try {
      show(savedProviders({ custom: { enabled: true, defaultModel: 'gpt-5.2-mini', endpoint } }, 'custom'));
      paste(CUSTOM, key);
      await act(() => clock.runAllAsync());
      expect(mockPost).not.toHaveBeenCalled();
      expect(section(CUSTOM).getByText(/This server uses unencrypted HTTP/)).toBeVisible();
      // leaving the address field does not send it either
      fireEvent.blur(section(CUSTOM).getByLabelText(/^Server address/));
      expect(mockPost).not.toHaveBeenCalled();
      fireEvent.click(section(CUSTOM).getByRole('button', { name: 'Check' }));
      await act(() => clock.runAllAsync());
      expect(mockPost).toHaveBeenCalledWith(
        '/api/plugins/fixture-assistant-app/resources/v1/providers/test',
        { provider: 'custom', key, model: 'gpt-5.2-mini', endpoint, caPEM: '' },
        expect.anything()
      );
    } finally {
      restoreClock();
    }
  });

  it.each([
    'http://localhost:11434/v1',
    'http://127.0.0.1:8000/v1',
    'http://[::1]:8000/v1',
    'https://models.example.com/v1',
  ])('loads only the catalog on blur for %s', async (endpoint) => {
    show(savedProviders({ custom: { enabled: true, defaultModel: 'gpt-5.2-mini', endpoint } }, 'custom'));
    mockPost.mockResolvedValueOnce({ models: working.models });
    await act(async () => {
      paste(CUSTOM, key);
    });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith(
      expect.stringMatching(/\/providers\/models$/),
      { provider: 'custom', key, endpoint, caPEM: '' },
      expect.anything()
    );
  });
});
