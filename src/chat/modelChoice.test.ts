import { beforeEach, describe, expect, it, vi, mock } from 'bun:test';

import { config } from '@grafana/runtime';

import type { ProviderList } from '../contracts';
import {
  choose,
  chosenContextTokens,
  getModelChoice,
  learnContextLimit,
  listedModelName,
  modelContext,
  readModels,
  readProviders,
} from './modelChoice';
import { deferred } from './scriptedSession';

const mockGet = vi.fn();
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet }),
}));

const offer: ProviderList = {
  defaultProvider: 'custom',
  providers: [{ id: 'custom', label: 'Custom OpenAI-compatible', ready: true, keySet: false }],
};

beforeEach(() => {
  Object.assign(config.bootData.user, { isSignedIn: true, id: 7, orgId: 1, login: 'reader', orgRole: 'Viewer' });
});

it('uses a catalog name only from an own model array', () => {
  const model = { id: 'gpt-5', displayName: 'Catalog name' };
  const catalog = { constructor: [model] };
  const inherited = {};
  Object.setPrototypeOf(inherited, catalog);
  const malformed = Object.defineProperty({}, 'constructor', { value: {} });
  expect(listedModelName(catalog, 'constructor', model.id)).toBe(model.displayName);
  expect(listedModelName(inherited, 'constructor', model.id)).toBe('GPT 5');
  expect(listedModelName(malformed, 'constructor', model.id)).toBe('GPT 5');
});

describe('context size', () => {
  const openai = { id: 'openai', label: 'OpenAI', ready: true, keySet: true, contextTokens: 32768 };
  const id = 'gpt-6.2-sol';
  const card = { id, contextTokens: 765432, maxInputTokens: 654321 };
  it('keeps the latest pick when another card arrives late and retries a missing card', async () => {
    Object.assign(config.bootData.user, { id: 37 });
    const first = deferred<unknown>();
    const items = [{ id }, { id: 'other' }];
    let attempts = 0;
    mockGet.mockImplementation(async (path: string) => {
      if (path.endsWith('/providers')) {
        return { defaultProvider: 'openai', providers: [{ ...openai, defaultModel: id }] };
      }
      if (path.endsWith(`/models?provider=openai&model=${id}`)) {
        return first.promise;
      }
      return ++attempts === 1 ? { items } : { items, card: { id: 'other', contextTokens: 80000 } };
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      await readProviders();
      const initial = readModels('openai');
      choose({ provider: 'openai', model: 'other' });
      await readModels('openai');
      expect(mockGet).toHaveBeenCalledWith(
        expect.stringMatching(/\/models\?provider=openai&model=other$/),
        undefined,
        undefined,
        expect.anything()
      );
      expect(chosenContextTokens()).toBe(32768);
      clock.mockReturnValue(61000);
      await readModels('openai');
      expect(chosenContextTokens()).toBe(80000);
      first.resolve({ items, card });
      await initial;
      expect(chosenContextTokens()).toBe(80000);
      expect(attempts).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('uses only the matching OpenAI card and keeps the input limit separate', () => {
    expect(modelContext(openai, id, { id }, undefined, card)).toEqual({
      tokens: 765432,
      maxInputTokens: 654321,
      source: 'This size comes from the OpenAI model card. Maximum input: 654,321 tokens.',
    });
    expect(modelContext(openai, 'other', undefined, undefined, card).tokens).toBe(32768);
    expect(modelContext({ id: 'custom' }, id, undefined, undefined, card).tokens).toBe(32768);
  });
  it.each([id, 'gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-6.2-sol-2026-10-31', 'unknown'])(
    'uses a safe default for %s',
    (name) => {
      expect(modelContext(openai, name)).toEqual({
        tokens: 32768,
        source: 'The size is unknown, so a safe default is used.',
      });
    }
  );
  it('does not match custom providers by model name', () => {
    expect(modelContext({ ...openai, id: 'custom', contextTokens: undefined }, id).tokens).toBe(32768);
  });
  it('bounds local reports and forgets them when the user changes', async () => {
    mockGet.mockImplementation(async (path: string) =>
      path.endsWith('/providers') ? offer : { items: [], truncated: true }
    );
    await readProviders();
    for (let i = 0; i <= 64; i++) {
      learnContextLimit({ provider: 'custom', model: String(i) }, 10000 + i);
    }
    choose({ provider: 'custom', model: '0' });
    expect(chosenContextTokens()).toBe(32768);
    choose({ provider: 'custom', model: '64' });
    expect(chosenContextTokens()).toBe(10064);
    Object.assign(config.bootData.user, { id: 8 });
    await readProviders();
    choose({ provider: 'custom', model: '64' });
    expect(chosenContextTokens()).toBe(32768);
  });

  it('expires a reported size and restores the catalog', () => {
    const row = { id, contextTokens: 50000, reportedTokens: 8192, contextExpiresAt: Date.now() + 1000 };
    expect(modelContext(openai, id, row).tokens).toBe(8192);
    expect(modelContext(openai, id, { ...row, reportedTokens: 65536 }).tokens).toBe(65536);
    expect(modelContext(openai, id, { ...row, reportedTokens: 1 }).tokens).toBe(50000);
    expect(modelContext(openai, id, { ...row, contextExpiresAt: Date.now() }).tokens).toBe(50000);
    expect(modelContext(openai, id, row, { ...row, reportedTokens: 9000, contextExpiresAt: Date.now() }).tokens).toBe(
      8192
    );
  });
  it('rejects implausible reports and expires local limits after one hour', async () => {
    mockGet.mockImplementation(async (path: string) =>
      path.endsWith('/providers') ? offer : { items: [], truncated: true }
    );
    await readProviders();
    const choice = { provider: 'custom', model: 'example' };
    choose(choice);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      learnContextLimit(choice, 1);
      expect(chosenContextTokens()).toBe(32768);
      // This much system prompt and tool metadata alone would not fit.
      learnContextLimit(choice, 8192, 8193);
      expect(chosenContextTokens()).toBe(32768);
      learnContextLimit(choice, 10000, 10000001);
      expect(chosenContextTokens()).toBe(10000);
      learnContextLimit(choice, 9000, 9000.5);
      expect(chosenContextTokens()).toBe(9000);
      learnContextLimit(choice, 8192, 8192);
      expect(chosenContextTokens()).toBe(8192);
      learnContextLimit(choice, 1);
      expect(chosenContextTokens()).toBe(8192);
      clock.mockReturnValue(3601000);
      expect(chosenContextTokens()).toBe(32768);
    } finally {
      clock.mockRestore();
    }
  });
  it('prefers the catalog to the card', () => {
    expect(modelContext(openai, id, { id, contextTokens: 170000 }, undefined, card)).toEqual({
      tokens: 170000,
      source: 'This size comes from the provider’s model list.',
    });
  });
  it('respects even an explicit cap equal to the fallback', () => {
    const admin = { ...openai, contextConfigured: true };
    expect(modelContext(admin, 'unknown')).toEqual({ tokens: 32768, source: 'The administrator set this size.' });
    for (const model of [
      undefined,
      { id, contextTokens: 170000 },
      { id, reportedTokens: 65536, contextExpiresAt: Date.now() + 1000 },
    ]) {
      expect(modelContext(admin, id, model)).toEqual({ tokens: 32768, source: 'The administrator set this size.' });
    }
  });
  it('uses the listed window when it is below the administrator cap', () => {
    const provider = { ...openai, id: 'openrouter', contextConfigured: true, contextTokens: 200000 };
    expect(modelContext(provider, id, { id, contextTokens: 32768 })).toEqual({
      tokens: 32768,
      source: 'This size comes from the provider’s model list.',
    });
  });
  it('uses the safe fallback when the administrator cap is higher and the model size is unknown', () => {
    expect(modelContext({ ...openai, contextConfigured: true, contextTokens: 200000 }, 'unknown')).toEqual({
      tokens: 32768,
      source: 'The size is unknown, so a safe default is used.',
    });
  });
  it('caps the card window without losing a lower input limit', () => {
    expect(
      modelContext({ ...openai, contextConfigured: true, contextTokens: 700000 }, id, undefined, undefined, card)
    ).toEqual({
      tokens: 700000,
      maxInputTokens: 654321,
      source: 'The administrator set this size. Maximum input: 654,321 tokens.',
    });
  });
});

describe('reading the providers', () => {
  it('asks the backend to read the model lists past its cache only after a failed read', async () => {
    const providerReads: unknown[] = [];
    let fail = true;
    mockGet.mockImplementation(async (path: string, params?: unknown) => {
      if (path.endsWith('/providers')) {
        providerReads.push(params);
        if (fail) {
          throw { status: 503, data: {} };
        }
        return offer;
      }
      return { items: [] };
    });
    await readProviders();
    expect(getModelChoice().problem).toBeDefined();
    fail = false;
    // the reload of the picker after the failure
    await readProviders();
    expect(getModelChoice().offer).toEqual(offer);
    await readProviders();
    expect(providerReads).toEqual([undefined, { reload: 'true' }, undefined]);
  });
});
