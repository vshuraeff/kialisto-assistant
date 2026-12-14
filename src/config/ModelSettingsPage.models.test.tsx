import { describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';

import { type ProviderTestResponse } from '../contracts';
import {
  mockGet,
  mockPost,
  update,
  savedProviders,
  working,
  show,
  section,
  status,
  defaultProvider,
  enable,
  edit,
  openAdvanced,
  save,
  chooseDefault,
  loadModels,
  runCheck,
  passCheck,
  written,
  key,
  CUSTOM,
} from './modelSettingsFixtures';

describe('tool evidence in Check', () => {
  const label = 'Ollama (local)';
  const model = 'no-tools';
  const rejected = {
    models: [{ id: model, tools: false, incompatible: true }],
    testedModel: model,
    chatProblem: { code: 'model_incompatible', message: 'No tools' },
  };
  const unknown = {
    models: [
      { id: model, chat: true },
      { id: 'other', tools: true },
    ],
    testedModel: model,
    reply: 'OK',
  };
  it.each([
    ['openai', 'OpenAI API'],
    ['openrouter', 'OpenRouter'],
    ['custom', CUSTOM],
  ] as const)('requires proof for the exact changed %s default', async (id, name) => {
    show({
      ...savedProviders(
        {
          [id]: { enabled: true, defaultModel: 'old', ...(id === 'custom' && { endpoint: 'https://m.example/v1' }) },
        },
        id
      ),
      secureJsonFields: { [`providerCredential.${id}`]: true },
    });
    chooseDefault(name, model);
    mockPost.mockResolvedValueOnce(unknown);
    await runCheck(name);
    expect(section(name).getByRole('status')).toHaveTextContent(/could not confirm tool support/);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    mockPost.mockResolvedValueOnce({ ...unknown, testedTools: true, reply: undefined });
    await runCheck(name);
    expect(section(name).getByRole('status')).toHaveTextContent('Tool support confirmed.');
    mockPost.mockResolvedValueOnce(unknown);
    await runCheck(name);
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({ providers: { [id]: { defaultModel: model } } });
  });

  it.each(['model_not_allowed', 'model_incompatible'])(
    'revokes a pass after %s even if text replies resume',
    async (code) => {
      const name = 'OpenAI API';
      show(savedProviders({ openai: { enabled: true, defaultModel: model } }, 'openai'));
      edit(name, 'API key', key);
      await passCheck(name, model);
      mockPost.mockResolvedValueOnce({
        models: [{ id: model, tools: true }],
        testedModel: model,
        chatProblem: { code, message: 'Unavailable' },
      });
      await runCheck(name);
      mockPost.mockResolvedValueOnce(unknown);
      await runCheck(name);
      await act(async () => save());
      expect(update).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['ollama-local', label, 'Server address', 'http://gpu.example:11434'],
    ['ollama-local', label, 'Private CA certificate', ''],
    ['ollama-cloud', 'Ollama Cloud', 'API key', 'draft-fixture'],
  ] as const)('restores a draft refusal after editing %s %s %s', async (id, name, field, value) => {
    show({
      ...savedProviders(
        {
          [id]: {
            enabled: true,
            defaultModel: model,
            ...(id === 'ollama-local' && { endpoint: 'http://localhost:11434/v1' }),
          },
        },
        id
      ),
      secureJsonFields: { 'providerCredential.ollama-cloud': true },
    });
    if (id === 'ollama-local') {
      edit(name, 'Server address', 'http://gpu.example:11434');
      openAdvanced(name);
    } else {
      edit(name, field, value);
    }
    mockPost.mockResolvedValueOnce(rejected);
    await runCheck(name);
    edit(name, field, value ? value.slice(0, -1) : 'x');
    expect(section(name).queryByText(/selected model is incompatible/)).toBeNull();
    edit(name, field, value);
    expect(section(name).getByText(/selected model is incompatible/)).toBeInTheDocument();
    mockPost.mockResolvedValueOnce(unknown);
    await runCheck(name);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText(/This model cannot use the assistant’s tools/)).toBeInTheDocument();
  });

  it('clears draft tool refusals on reset', async () => {
    show({
      ...savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1', defaultModel: model } }, 'custom'),
      secureJsonFields: { 'providerCredential.custom': true },
    });
    openAdvanced(CUSTOM);
    edit(CUSTOM, 'Private CA certificate', 'draft');
    mockPost.mockResolvedValueOnce(rejected);
    await runCheck(CUSTOM);
    const card = section(CUSTOM);
    expect(card.getByText(/selected model is incompatible/)).toBeInTheDocument();
    fireEvent.click(card.getByRole('button', { name: 'Reset' }));
    enable(CUSTOM);
    edit(CUSTOM, 'Server address', 'http://m.example/v1');
    openAdvanced(CUSTOM);
    edit(CUSTOM, 'Private CA certificate', 'draft');
    chooseDefault(CUSTOM, model);
    expect(card.queryByText(/selected model is incompatible/)).toBeNull();
  });

  it('clears an OpenAI missing model only when that model answers', async () => {
    const name = 'OpenAI API';
    show({
      ...savedProviders({ openai: { enabled: true, defaultModel: model } }, 'openai'),
      secureJsonFields: { 'providerCredential.openai': true },
    });
    mockPost.mockResolvedValueOnce({
      models: [],
      testedModel: model,
      chatProblem: { code: 'model_not_allowed', message: 'Missing' },
    });
    await runCheck(name);
    mockPost.mockResolvedValueOnce({ ...unknown, testedModel: 'other' });
    await runCheck(name);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText(/The provider could not find this model/)).toBeInTheDocument();
    mockPost.mockResolvedValueOnce(unknown);
    await runCheck(name);
    save();
    await screen.findByText('Model settings saved.');
  });

  it('keeps proven tools across an inconclusive retry', async () => {
    show(
      savedProviders(
        { 'ollama-local': { enabled: true, endpoint: 'http://localhost:11434/v1', defaultModel: model } },
        'ollama-local'
      ),
      { models: { 'ollama-local': rejected.models } }
    );
    await section(label).findByText(/selected model is incompatible/);
    mockPost.mockResolvedValueOnce({ ...unknown, testedTools: true });
    await runCheck(label);
    mockPost.mockRejectedValueOnce({ status: 502 });
    await runCheck(label);
    save();
    await screen.findByText('Model settings saved.');
  });

  it('hides a rejected model from the picker after an unknown result', async () => {
    show(
      savedProviders(
        { 'ollama-local': { enabled: true, defaultModel: model, endpoint: 'http://localhost:11434/v1' } },
        'ollama-local'
      )
    );
    mockPost.mockResolvedValueOnce(rejected);
    await runCheck(label);
    mockPost.mockResolvedValueOnce(unknown);
    await runCheck(label);
    openAdvanced(label);
    const card = section(label);
    fireEvent.click(card.getByRole('radio', { name: 'Only selected models' }));
    expect(card.getByRole('checkbox', { name: /other/ })).toBeInTheDocument();
    expect(card.queryByRole('checkbox', { name: /No tools/ })).toBeNull();
  });

  it.each(['O1 prior refusal', 'O2 saved list'])(
    '%s survives unknown Ollama details until tools are confirmed',
    async (source) => {
      const saved = source === 'O2 saved list';
      show(
        savedProviders(
          {
            'ollama-local': {
              enabled: true,
              endpoint: 'http://localhost:11434/v1',
              defaultModel: saved ? model : 'llama',
            },
          },
          'ollama-local'
        ),
        { models: { 'ollama-local': saved ? rejected.models : [] } }
      );
      if (saved) {
        await section(label).findByText(
          'The selected model is incompatible with the assistant. Select another model or check again.'
        );
      } else {
        chooseDefault(label, model);
        mockPost.mockResolvedValueOnce(rejected);
        await runCheck(label);
      }
      await act(async () => save());
      expect(update).not.toHaveBeenCalled();
      mockPost.mockResolvedValueOnce(unknown);
      await runCheck(label);
      await act(async () => save());
      expect(update).not.toHaveBeenCalled();
      expect(screen.getByText(/This model cannot use the assistant’s tools/)).toBeInTheDocument();
      mockPost.mockResolvedValueOnce({ ...unknown, models: [{ id: model, tools: true }] });
      await runCheck(label);
      save();
      await screen.findByText('Model settings saved.');
    }
  );
  it('leaves the default empty when a catalog loads after an address change', async () => {
    show(savedProviders({ 'ollama-local': { enabled: true, endpoint: 'http://localhost:11434/v1' } }, 'ollama-local'), {
      models: { 'ollama-local': rejected.models },
    });
    await act(async () => undefined);
    edit(label, 'Server address', 'http://gpu.example:11434');
    mockPost.mockResolvedValueOnce({ models: unknown.models });
    await loadModels(label);
    expect(section(label).getByRole('combobox', { name: 'Default model' })).toHaveValue('');
    expect(section(label).getByRole('button', { name: 'Check' })).toBeDisabled();
  });
  it('O3 scopes a learned OpenAI refusal to the saved key and restores it on undo', async () => {
    const name = 'OpenAI API';
    show({
      ...savedProviders({ openai: { enabled: true, defaultModel: 'gpt-x' } }, 'openai'),
      secureJsonFields: { 'providerCredential.openai': true },
    });
    const ok = { models: [{ id: 'gpt-x', chat: true }], testedModel: 'gpt-x', reply: 'OK' };
    mockPost.mockResolvedValueOnce({ ...ok, chatProblem: rejected.chatProblem });
    await runCheck(name);
    const warning = /selected model is incompatible/;
    expect(section(name).getByText(warning)).toBeInTheDocument();
    edit(name, 'API key', 'replacement-fixture');
    expect(section(name).queryByText(warning)).toBeNull();
    mockPost.mockResolvedValueOnce(ok);
    await runCheck(name);
    edit(name, 'API key', '');
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    expect(section(name).getByText(warning)).toBeInTheDocument();
    edit(name, 'API key', 'refused-fixture');
    mockPost.mockResolvedValueOnce({ ...ok, chatProblem: rejected.chatProblem });
    await runCheck(name);
    expect(section(name).getByText(warning)).toBeInTheDocument();
    mockPost.mockResolvedValueOnce({ ...ok, testedTools: true });
    edit(name, 'API key', 'another-fixture');
    expect(section(name).queryByText(warning)).toBeNull();
    fireEvent.paste(section(name).getByLabelText(/^API key/));
    expect(mockPost).toHaveBeenCalledTimes(3);
    await runCheck(name);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(4));
    save();
    await screen.findByText('Model settings saved.');
  });
  it('accepts recorded tool use on the current connection and keeps a draft refusal until then', async () => {
    const name = 'OpenAI API';
    show({
      ...savedProviders({ openai: { enabled: true, defaultModel: model } }, 'openai'),
      secureJsonFields: { 'providerCredential.openai': true },
    });
    edit(name, 'API key', 'replacement-fixture');
    mockPost.mockResolvedValueOnce(rejected);
    await runCheck(name);
    mockPost.mockImplementationOnce(() => new Promise(() => undefined));
    await runCheck(name);
    enable(name);
    enable(name);
    mockPost.mockResolvedValueOnce(unknown);
    await runCheck(name);
    await act(async () => save());
    expect(update).not.toHaveBeenCalled();
    mockPost.mockResolvedValueOnce({ ...unknown, testedTools: true });
    await runCheck(name);
    save();
    await screen.findByText('Model settings saved.');
  });
});

async function checkRejectedDefault() {
  show(
    savedProviders(
      { custom: { enabled: true, endpoint: 'http://models.example/v1', defaultModel: 'text-only' } },
      'custom'
    ),
    {
      check: {
        models: [{ id: 'usable' }],
        testedModel: 'text-only',
        chatProblem: { code: 'model_incompatible', message: "This model can't work with the assistant." },
      },
    }
  );
  const card = section(CUSTOM);
  fireEvent.click(card.getByRole('button', { name: 'Check' }));
  expect(await card.findByText(/The test chat with Text only failed/)).toBeInTheDocument();
  return card;
}

it('blocks saving a default rejected by Check even when its model row was omitted', async () => {
  await checkRejectedDefault();
  save();
  expect(await screen.findByText(/Choose a different model for Custom OpenAI-compatible/)).toBeInTheDocument();
  expect(update).not.toHaveBeenCalled();

  chooseDefault(CUSTOM, 'usable');
  await passCheck(CUSTOM, 'usable');
  save();
  await screen.findByText('Model settings saved.');
  expect(written().jsonData).toMatchObject({ providers: { custom: { defaultModel: 'usable' } } });
});

it('keeps a Custom tools rejection even after a chat reply and a list', async () => {
  const card = await checkRejectedDefault();
  let answer: (value: ProviderTestResponse) => void = () => undefined;
  mockPost.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  fireEvent.click(card.getByRole('button', { name: 'Check again' }));
  expect(card.getByText('Testing connection…')).toBeInTheDocument();
  save();
  expect(card.getByText(/Waiting for the check/)).toBeInTheDocument();
  expect(update).not.toHaveBeenCalled();

  await act(async () => answer({ models: [{ id: 'text-only' }], testedModel: 'text-only', reply: 'OK' }));
  await act(async () => save());
  expect(update).not.toHaveBeenCalled();
  expect(screen.getByText(/This model cannot use the assistant’s tools/)).toBeInTheDocument();
  mockPost.mockResolvedValueOnce({ models: [{ id: 'text-only', tools: true }], testedModel: 'text-only', reply: 'OK' });
  await runCheck(CUSTOM);
  save();
  await screen.findByText('Model settings saved.');
});

it('keeps a rejected default blocked when a repeat Check fails', async () => {
  const card = await checkRejectedDefault();
  mockPost.mockRejectedValueOnce({ status: 429, data: { error: { code: 'too_many_requests', message: 'busy' } } });
  fireEvent.click(card.getByRole('button', { name: 'Check again' }));
  await card.findByText(/A provider check is already in progress/);
  save();
  expect(await screen.findByText(/Choose a different model for Custom OpenAI-compatible/)).toBeInTheDocument();
  expect(update).not.toHaveBeenCalled();
});

it('saves a manually chosen model with an unsuggested name', async () => {
  show(savedProviders({ custom: { enabled: true, endpoint: 'http://models.example/v1' } }, 'custom'), {
    models: { custom: [{ id: 'custom-embedding', chat: false }] },
  });
  chooseDefault(CUSTOM, 'custom-embedding');
  await passCheck(CUSTOM, 'custom-embedding');
  save();
  await screen.findByText('Model settings saved.');
  expect(written().jsonData).toMatchObject({ providers: { custom: { defaultModel: 'custom-embedding' } } });
});

describe('models', () => {
  it('keeps exceptions separate from allowed IDs across search, check and save', async () => {
    show(
      savedProviders(
        { custom: { enabled: true, endpoint: 'https://models.example/v1', defaultModel: 'gpt-5.2-mini' } },
        'custom'
      ),
      { models: { custom: working.models } }
    );
    openAdvanced(CUSTOM);
    const card = section(CUSTOM);
    expect(card.getByRole('radio', { name: 'All models except' })).toBeChecked();
    fireEvent.click(await card.findByRole('checkbox', { name: /GPT 4.1/ }));
    expect(card.getByText('1 excluded')).toBeVisible();
    edit(CUSTOM, 'Search models', 'mini');
    expect(card.queryByRole('checkbox', { name: /GPT 4.1/ })).toBeNull();
    const mini = card.getByRole('checkbox', { name: /GPT 5.2 mini/ });
    fireEvent.click(mini);
    expect(card.getByRole('button', { name: 'Check' })).toBeDisabled();
    save();
    expect(await screen.findByText(/Settings were not saved. Remove the default model/)).toBeVisible();
    expect(mockPost).not.toHaveBeenCalled();
    fireEvent.click(mini);
    await passCheck(CUSTOM);
    expect(mockPost.mock.calls[0][1]).not.toHaveProperty('models');
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toHaveProperty('providers.custom.excludedModels', ['gpt-4.1']);
    expect(written().jsonData).not.toHaveProperty('providers.custom.models');
    edit(CUSTOM, 'Search models', '');
    expect(card.getByRole('checkbox', { name: /GPT 4.1/ })).toBeChecked();
  });

  it('shows saved exclusions and saves edits to two providers together without another check', async () => {
    show(
      {
        ...savedProviders(
          {
            openai: { enabled: true, defaultModel: 'gpt-6-luna', excludedModels: ['gpt-6.3-astra'] },
            anthropic: {
              enabled: true,
              defaultModel: 'claude-haiku-5-5',
              excludedModels: ['claude-fable-5-2', 'claude-opus-4-8'],
            },
          },
          'openai'
        ),
        secureJsonFields: { 'providerCredential.openai': true, 'providerCredential.anthropic': true },
      },
      {
        keySet: { openai: true, anthropic: true },
        models: {
          openai: [{ id: 'gpt-6-luna', displayName: 'Shared model' }, { id: 'gpt-6-sol' }],
          anthropic: [{ id: 'claude-haiku-5-5', displayName: 'Shared model' }],
        },
      }
    );
    const claude = 'Claude API (Anthropic)';
    openAdvanced('OpenAI API');
    openAdvanced(claude);
    const a = section(claude);
    const o = section('OpenAI API');
    await a.findByRole('checkbox', { name: /Shared model/ });
    await o.findByRole('checkbox', { name: /Shared model/ });
    expect(o.getAllByRole('checkbox')[0]).toBe(o.getByRole('checkbox', { name: /gpt-6.3-astra/ }));
    expect(a.getAllByRole('checkbox')[0]).toBeChecked();
    expect(a.getAllByRole('checkbox')).toHaveLength(3);
    expect(o.getByRole('checkbox', { name: /Shared model/ })).not.toBeChecked();
    edit(claude, 'Search models', 'Fable 5.2');
    expect(a.getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.click(a.getByRole('checkbox', { name: /claude-fable-5-2/ }));
    edit(claude, 'Search models', '');
    const fable = a.getByRole('checkbox', { name: /claude-fable-5-2/ });
    expect(fable).not.toBeChecked();
    fireEvent.click(fable);
    expect(fable).toBeChecked();
    fireEvent.click(a.getByRole('checkbox', { name: /claude-opus-4-8/ }));
    fireEvent.click(o.getByRole('checkbox', { name: /gpt-6-sol/ }));
    save();
    await screen.findByText('Model settings saved.');
    expect(update).toHaveBeenCalledTimes(1);
    expect(written().jsonData).toHaveProperty('providers.openai.excludedModels', ['gpt-6.3-astra', 'gpt-6-sol']);
    expect(written().jsonData).toHaveProperty('providers.anthropic.excludedModels', ['claude-fable-5-2']);
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('remembers both lists across switches and saves even when chat lists only Luna', async () => {
    const { persisted } = show(
      {
        ...savedProviders(
          {
            openai: {
              enabled: true,
              defaultModel: 'gpt-6-luna',
              models: ['gpt-6-luna'],
              inactiveModels: ['gpt-6-astra'],
            },
            anthropic: { enabled: true, defaultModel: 'claude-haiku', excludedModels: ['claude-opus'] },
          },
          'openai'
        ),
        secureJsonFields: { 'providerCredential.openai': true, 'providerCredential.anthropic': true },
      },
      {
        keySet: { openai: true, anthropic: true },
        models: {
          openai: [{ id: 'gpt-6-luna', displayName: 'Shared model' }],
          anthropic: [{ id: 'claude-haiku', displayName: 'Shared model' }],
        },
      }
    );
    openAdvanced('OpenAI API');
    const card = section('OpenAI API');
    const luna = () => card.getByRole('checkbox', { name: /gpt-6-luna/ });
    const astra = () => card.getByRole('checkbox', { name: /gpt-6-astra/ });
    const switchTo = (name: string) => fireEvent.click(card.getByRole('radio', { name }));
    await card.findByRole('checkbox', { name: /Shared model/ });
    expect(luna()).toBeChecked();
    expect(astra()).not.toBeChecked();
    switchTo('All models except');
    expect(luna()).not.toBeChecked();
    expect(astra()).toBeChecked();
    edit('OpenAI API', 'Add model ID', 'gpt-6-sol');
    fireEvent.click(card.getByRole('button', { name: 'Add' }));
    switchTo('Only selected models');
    expect(card.getByRole('checkbox', { name: /gpt-6-sol/ })).not.toBeChecked();
    fireEvent.click(astra());
    switchTo('All models except');
    expect(card.getByRole('checkbox', { name: /gpt-6-sol/ })).toBeChecked();
    await act(async () => save());
    expect(persisted().jsonData).toHaveProperty('providers.openai.excludedModels', ['gpt-6-astra', 'gpt-6-sol']);
    expect(persisted().jsonData).not.toHaveProperty('providers.openai.models');
    switchTo('Only selected models');
    expect(luna()).toBeChecked();
    expect(astra()).toBeChecked();
    await act(async () => save());
    expect(persisted().jsonData).toHaveProperty('providers.openai.models', ['gpt-6-luna', 'gpt-6-astra']);
    expect(persisted().jsonData).not.toHaveProperty('providers.openai.excludedModels');
    switchTo('All models except');
    expect(astra()).toBeChecked();
    expect(card.getByRole('checkbox', { name: /gpt-6-sol/ })).toBeChecked();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('offers the models of a saved provider by name, and lists only enabled providers', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1' } }, 'custom'));
    openAdvanced(CUSTOM);
    fireEvent.click(section(CUSTOM).getByRole('radio', { name: 'Only selected models' }));
    expect(await section(CUSTOM).findByRole('checkbox', { name: /^Custom advertised/ })).not.toBeChecked();
    expect(mockGet).toHaveBeenCalledWith(
      expect.stringMatching(/\/models\?provider=custom$/),
      undefined,
      undefined,
      expect.anything()
    );
    // the backend lists models of enabled providers only
    expect(mockGet).not.toHaveBeenCalledWith(
      expect.stringMatching(/provider=openai/),
      undefined,
      undefined,
      expect.anything()
    );
  });

  it('keeps an allowlist of typed and ticked ids', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1', models: ['kept'] } }, 'custom'));
    openAdvanced(CUSTOM);
    expect(section(CUSTOM).getByRole('radio', { name: 'Only selected models' })).toBeChecked();
    const add = section(CUSTOM).getByLabelText('Add model ID');
    fireEvent.change(add, { target: { value: ' typed-model ' } });
    fireEvent.keyDown(add, { key: 'Enter' });
    fireEvent.click(await section(CUSTOM).findByRole('checkbox', { name: /^Custom advertised/ }));
    fireEvent.click(section(CUSTOM).getByRole('checkbox', { name: /^Kept/ }));
    edit(CUSTOM, 'Context window', '128000');
    chooseDefault(CUSTOM, 'typed-model');
    await passCheck(CUSTOM, 'typed-model');
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toEqual(
      expect.objectContaining({
        providers: expect.objectContaining({
          custom: {
            enabled: true,
            endpoint: 'http://m.example/v1',
            models: ['typed-model', 'custom-advertised'],
            defaultModel: 'typed-model',
            contextTokens: 128000,
            contextConfigured: true,
          },
        }),
      })
    );
  });

  it('offers all models again after "All models"', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1', models: ['kept'] } }, 'custom'));
    openAdvanced(CUSTOM);
    fireEvent.click(section(CUSTOM).getByRole('radio', { name: 'All models except' }));
    expect(section(CUSTOM).getByText('0 excluded')).toBeVisible();
    chooseDefault(CUSTOM);
    await passCheck(CUSTOM);
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({
      providers: { custom: { enabled: true, endpoint: 'http://m.example/v1' } },
    });
    expect(written().jsonData).not.toHaveProperty('providers.custom.models');
  });

  it('refuses to save "Selected models" without a ticked model', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1', models: ['kept'] } }, 'custom'));
    openAdvanced(CUSTOM);
    fireEvent.click(section(CUSTOM).getByRole('checkbox', { name: /^Kept/ }));
    save();
    expect(
      await section(CUSTOM).findByText(`Select one or more models for ${CUSTOM}, or choose All models except.`)
    ).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses a conversation length that is not a positive whole number', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1' } }, 'custom'));
    openAdvanced(CUSTOM);
    edit(CUSTOM, 'Context window', '-3');
    save();
    await screen.findByText(/Enter a positive whole number for the Custom OpenAI-compatible context window/);
    expect(update).not.toHaveBeenCalled();
  });

  it('says why the models of the saved settings could not be read', async () => {
    show(
      {
        ...savedProviders({ openai: { enabled: true } }, 'openai'),
        secureJsonFields: { 'providerCredential.openai': true },
      },
      {
        models: {
          openai: {
            status: 502,
            data: { error: { code: 'upstream_unreachable', message: 'The model hostname could not be resolved.' } },
          },
        },
      }
    );
    expect(
      await section('OpenAI API').findByText(
        'Could not load models using the saved settings. Could not reach api.openai.com. The model hostname could not be resolved. Check whether Grafana can reach this host.'
      )
    ).toBeInTheDocument();
  });
});

describe('cards', () => {
  it('shows each provider icon and names its switch for assistive technology', () => {
    show({ jsonData: {} });
    expect(screen.getAllByRole('switch').map((item) => item.getAttribute('aria-label'))).toEqual([
      'Enable Claude API (Anthropic)',
      'Enable OpenAI API',
      'Enable OpenRouter',
      'Enable Ollama Cloud',
      'Enable Ollama (local)',
      'Enable Custom OpenAI-compatible',
    ]);
    expect(screen.getByRole('switch', { name: 'Enable Ollama (local)' })).not.toBeChecked();
    const glyphs = Array.from(document.querySelectorAll('section h3')).map((title) => [
      title.textContent,
      title.querySelector('svg[aria-hidden="true"]')?.getAttribute('data-glyph'),
    ]);
    expect(glyphs).toEqual([
      ['Claude API (Anthropic)', 'anthropic'],
      ['OpenAI API', 'openai'],
      ['OpenRouter', 'openrouter'],
      ['Ollama Cloud', 'ollama'],
      ['Ollama (local)', 'ollama'],
      ['Custom OpenAI-compatible', 'neutral'],
    ]);
    expect(screen.getByRole('group', { name: 'Ollama Cloud' })).toBeInTheDocument();
  });

  it('shows only the header of a provider that is off, with its state', () => {
    show({ jsonData: {} });
    expect(status('Claude API (Anthropic)')).toBe('Off · No key');
    expect(status('Ollama (local)')).toBe('Off');
    expect(section('Claude API (Anthropic)').queryByLabelText(/^API key/)).not.toBeInTheDocument();
    expect(section('Claude API (Anthropic)').queryByText(/pay-as-you-go/)).not.toBeInTheDocument();
    enable('Claude API (Anthropic)');
    expect(status('Claude API (Anthropic)')).toBe('On · default · No key');
    expect(section('Claude API (Anthropic)').getByText(/pay-as-you-go/)).toBeInTheDocument();
  });

  it('shows the key field and a link to get a key, and keeps the rest under Advanced settings', () => {
    show({ jsonData: {} });
    enable('OpenAI API');
    const card = section('OpenAI API');
    expect(card.getByLabelText(/^API key/)).toBeInTheDocument();
    expect(card.getByRole('link', { name: /Get a key/ })).toHaveAttribute(
      'href',
      'https://platform.openai.com/api-keys'
    );
    expect(card.getByText('Models load when you leave this field. No test message is sent.')).toBeInTheDocument();
    const advanced = card.getByRole('button', { name: 'Advanced settings' });
    expect(advanced).toHaveAttribute('aria-expanded', 'false');
    for (const hidden of [/^Context window/, /^Custom model ID/, /^Add model ID/]) {
      expect(card.queryByLabelText(hidden)).not.toBeInTheDocument();
    }
    expect(card.queryByText('Models available in chat')).not.toBeInTheDocument();
    fireEvent.click(advanced);
    expect(advanced).toHaveAttribute('aria-expanded', 'true');
    expect(card.getByLabelText(/^Context window/)).toBeInTheDocument();
    expect(card.getByText('Models available in chat')).toBeInTheDocument();
    // a provider with a fixed URL has no certificate field
    expect(card.queryByLabelText(/^Private CA certificate/)).not.toBeInTheDocument();
  });

  it('asks a local server for a key only when it needs one, and keeps the certificate under Advanced settings', () => {
    show({ jsonData: {} });
    enable('Ollama (local)');
    const card = section('Ollama (local)');
    expect(card.getByLabelText(/^API key \(optional\)/)).toBeInTheDocument();
    expect(card.queryByLabelText(/^Private CA certificate/)).not.toBeInTheDocument();
    openAdvanced('Ollama (local)');
    expect(card.getByLabelText(/^Private CA certificate/)).toBeInTheDocument();
  });

  it('accepts an exact ID in Default model without a separate field', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1', defaultModel: 'old' } }, 'custom'));
    const field = section(CUSTOM).getByRole('combobox', { name: 'Default model' });
    expect(field).toHaveValue('Old');
    openAdvanced(CUSTOM);
    expect(section(CUSTOM).queryByLabelText('Custom model ID')).not.toBeInTheDocument();
    expect(section(CUSTOM).queryByRole('button', { name: 'Use this model' })).not.toBeInTheDocument();
    chooseDefault(CUSTOM, ' typed-model ');
    await waitFor(() => expect(field).toHaveValue('Typed model'));
    await passCheck(CUSTOM, 'typed-model');
    save();
    await screen.findByText('Model settings saved.');
    expect(written().jsonData).toMatchObject({ providers: { custom: { defaultModel: 'typed-model' } } });
  });

  it('shows unsaved changes until they are saved', async () => {
    show(savedProviders({ custom: { enabled: true, endpoint: 'http://m.example/v1' } }, 'custom'));
    expect(screen.queryByText('You have unsaved changes.')).not.toBeInTheDocument();
    edit(CUSTOM, 'Server address', 'http://m.example/other/v1');
    expect(screen.getByText('You have unsaved changes.')).toBeInTheDocument();
    chooseDefault(CUSTOM);
    await passCheck(CUSTOM);
    save();
    await screen.findByText('Model settings saved.');
    expect(screen.queryByText('You have unsaved changes.')).not.toBeInTheDocument();
  });
});

it('resets only the selected provider and clears its default and summary references', async () => {
  const other = { enabled: true, defaultModel: 'shared' };
  show({
    jsonData: {
      providers: {
        openai: other,
        custom: {
          enabled: true,
          defaultModel: 'shared',
          endpoint: 'https://m.example/v1',
          models: ['shared'],
          caPEM: 'fixture',
          contextTokens: 8192,
        },
      },
      defaultProvider: 'custom',
      summaryModel: { provider: 'custom', model: 'shared' },
    },
    secureJsonFields: { 'providerCredential.openai': true, 'providerCredential.custom': true },
  });
  const card = section(CUSTOM);
  openAdvanced(CUSTOM);
  edit(CUSTOM, 'API key', 'draft');
  mockPost.mockImplementationOnce(() => new Promise(() => undefined));
  await loadModels(CUSTOM);
  const signal = mockPost.mock.calls[0][2].abortSignal;
  fireEvent.click(card.getByRole('button', { name: 'Reset' }));
  expect(signal.aborted).toBe(true);
  expect(card.queryByLabelText(/^API key/)).toBeNull();
  expect(defaultProvider()).toHaveValue('OpenAI API');
  expect(update).not.toHaveBeenCalled();
  save();
  await screen.findByText('Model settings saved.');
  expect(written().secureJsonData).toEqual({ 'providerCredential.custom': '' });
  expect(written().jsonData).not.toHaveProperty('summaryModel');
  expect(written().jsonData).toMatchObject({ defaultProvider: 'openai', providers: { openai: other } });
  expect(written().jsonData).toHaveProperty('providers.custom', { enabled: false });
});

it('clears the Anthropic model catalog and leaves the billing scope and Admin key intact', async () => {
  const label = 'Claude API (Anthropic)';
  const anthropicBilling = { keys: ['fixture-id'] };
  show({
    jsonData: {
      providers: { anthropic: { enabled: true } },
      defaultProvider: 'anthropic',
      anthropicBilling,
    },
    secureJsonFields: { 'providerCredential.anthropic': true, anthropicAdminKey: true },
  });
  const card = section(label);
  const picker = () => card.getByRole('combobox', { name: 'Default model' });
  await waitFor(() => expect(picker()).toHaveAttribute('placeholder', 'Choose a model'));
  fireEvent.click(card.getByRole('button', { name: 'Reset' }));
  expect(status(label)).toBe('Off · Reset pending');
  expect(update).not.toHaveBeenCalled();
  enable(label);
  expect(picker()).toHaveAttribute('placeholder', 'No models yet');
  enable(label);
  save();
  await screen.findByText('Model settings saved.');
  expect(written().jsonData).not.toHaveProperty('defaultProvider');
  expect(written().jsonData).toHaveProperty('anthropicBilling', anthropicBilling);
  expect(written().secureJsonData).toEqual({ 'providerCredential.anthropic': '' });
});

it('discards refreshed models on reset and ignores late catalog responses', async () => {
  const label = 'OpenAI API';
  let finish: (body: unknown) => void = () => undefined;
  mockGet
    .mockResolvedValueOnce({ providers: [] })
    .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  show({
    ...savedProviders({ openai: { enabled: true } }, 'openai'),
    secureJsonFields: { 'providerCredential.openai': true },
  });
  const card = section(label);
  const signal = mockGet.mock.calls.find(([path]) => path.endsWith('/models?provider=openai'))?.[3].abortSignal;
  mockPost.mockResolvedValueOnce({ models: working.models });
  await loadModels(label);
  expect(card.getByRole('combobox', { name: 'Default model' })).toHaveAttribute('placeholder', 'Choose a model');
  fireEvent.click(card.getByRole('button', { name: 'Reset' }));
  expect(signal.aborted).toBe(true);
  enable(label);
  await act(async () => finish({ items: working.models }));
  expect(card.getByRole('combobox', { name: 'Default model' })).toHaveAttribute('placeholder', 'No models yet');
  expect(card.getByRole('button', { name: 'Check' })).toBeDisabled();
  expect(mockPost).toHaveBeenCalledTimes(1);
});
