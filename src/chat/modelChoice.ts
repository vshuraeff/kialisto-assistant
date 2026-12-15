import { useSyncExternalStore } from 'react';
import { getBackendSrv } from '@grafana/runtime';

import type { ModelChoice } from '../agent/session';
import { BACKEND_LIMIT_MS, inTime } from '../assistant/inTime';
import { viewer } from '../assistant/viewer';
import { canChat, isIncompatible, modelName } from '../config/modelNames';
import { isProviderId, specOf } from '../config/providers';
import { PLUGIN_ID } from '../constants';
import {
  parseModelList,
  parseProviderList,
  type ErrorBody,
  type Model,
  type ModelCard,
  type Provider,
  type ProviderList,
} from '../contracts';
import { nonEmptyString, object, optional, tolerant } from '../contracts/parse';
import { answer, requestOptions } from './backendStorage';
import { toProblem } from './recorder';

// the provider and model that the user picked for the chat. the panel and the workspace page are separate react
// roots, so the state lives here, like the state of the chat.

const RESOURCES = `/api/plugins/${PLUGIN_ID}/resources/v1`;

export interface ModelChoiceState {
  /** The enabled providers. Absent until they were read. */
  offer?: ProviderList;
  /** Why the providers could not be read. */
  problem?: ErrorBody;
  /** The models of a provider, once they were read. */
  models: Record<string, Model[]>;
  openAICard?: ModelCard;
  /** Why the models of a provider could not be read. */
  modelProblems: Record<string, ErrorBody>;
  /** The providers whose list holds only the first models that they offer, so that a model it lacks can still be offered. */
  truncated: Record<string, boolean>;
  /** What the next turn asks for. Absent until the providers are known: the backend then uses its default. */
  choice?: ModelChoice;
  /** The earlier choice, when it is no longer offered and the default took its place. */
  replaced?: ModelChoice;
  replacedIncompatible?: boolean;
}

let state: ModelChoiceState = { models: {}, modelProblems: {}, truncated: {} };
const listeners = new Set<() => void>();
let readingOffer: Promise<void> | undefined;
const readingModels = new Map<string, { model?: string; reading: Promise<void>; refreshAt: number }>();
/** Limits from this page's chats can precede discovery or name a model past the catalog cutoff. */
const learned = new Map<string, Model>();
/** The last choice of this page, for a browser that keeps nothing, and the user and organization it belongs to. */
let picked: ModelChoice | undefined;
let pickedBy: string | undefined;

function update(change: Partial<ModelChoiceState>) {
  state = { ...state, ...change };
  listeners.forEach((listener) => listener());
}

export function subscribeModelChoice(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getModelChoice() {
  return state;
}

export function useModelChoice() {
  return useSyncExternalStore(subscribeModelChoice, getModelChoice);
}

/** The provider and model of the next turn. */
export function currentChoice(): ModelChoice | undefined {
  return state.choice;
}

/**
 * True until the providers were read once, or could not be read. A choice that is absent after that is a fallback to
 * the default of the backend, while one that is absent before it may still be the stored pick of the user.
 */
export function isChoicePending(): boolean {
  return !state.offer && !state.problem;
}

/** Why a turn cannot be sent while the stored pick is not confirmed. */
export const UNCONFIRMED_PICK = 'The model list could not be loaded. Reload the models or try again later.';

/**
 * Why the providers could not be read, when the user has a stored pick and nothing confirmed it yet. A failed list is no
 * proof that the pick is gone, and a turn without a choice would go to the default provider, so none can be sent.
 */
export function unconfirmedPick(): ErrorBody | undefined {
  const { offer, problem, choice } = state;
  return !offer && !choice && problem && (readStored() ?? picked) ? problem : undefined;
}

/** True when the choice names a model that the list of its provider holds, or may hold after the models it shows. */
export function isPickOffered(): boolean {
  const { choice, models, truncated } = state;
  const listed = choice && modelsForProvider(models, choice.provider);
  const model = listed?.find(({ id }) => id === choice?.model);
  return (
    choice?.model !== undefined &&
    listed !== undefined &&
    !isRetiredDefault(chosenProvider(), choice.model) &&
    (model ? !isIncompatible(model) : providerEntry(truncated, choice.provider) === true)
  );
}

/** True for the default model of a provider that, by its whole list, does not offer it. */
function isRetiredDefault(provider: Provider | undefined, model: string | undefined): boolean {
  return provider?.otherModels === true && model !== undefined && model === provider.defaultModel;
}

/** The chosen provider as GET /v1/providers describes it. */
export function chosenProvider(): Provider | undefined {
  const { choice, offer } = state;
  return choice && offer?.providers.find(({ id }) => id === choice.provider);
}

export const UNKNOWN_CONTEXT = 'The size is unknown, so a safe default is used.';
const ADMIN_CONTEXT = 'The administrator set this size.';

export function modelContext(
  provider: Partial<Pick<Provider, 'id' | 'contextTokens' | 'contextConfigured'>>,
  id?: string,
  model?: Model,
  local?: Model,
  card?: ModelCard
): { tokens: number; source: string; maxInputTokens?: number } {
  const admin = provider.contextConfigured ? provider.contextTokens : undefined;
  const fallback = (provider.contextConfigured ? undefined : provider.contextTokens) ?? 32_768;
  const now = Date.now();
  const reported = [local, model].find(
    (row) => row?.reportedTokens && row.reportedTokens >= 8192 && row.contextExpiresAt && row.contextExpiresAt > now
  )?.reportedTokens;
  const listed = model?.contextTokens;
  const known = provider.id === 'openai' && listed === undefined && card?.id === id ? card : undefined;
  let context: { tokens: number; source: string };
  if (reported !== undefined) {
    context = {
      tokens: reported,
      source:
        admin !== undefined
          ? 'The provider reported a lower limit than the administrator set.'
          : 'The provider reported this limit when a request was too long.',
    };
  } else if (listed !== undefined) {
    context = { tokens: listed, source: 'This size comes from the provider’s model list.' };
  } else if (known !== undefined) {
    context = { tokens: known.contextTokens, source: 'This size comes from the OpenAI model card.' };
  } else {
    context = { tokens: fallback, source: UNKNOWN_CONTEXT };
  }
  if (admin !== undefined && admin <= context.tokens) {
    context = { tokens: admin, source: ADMIN_CONTEXT };
  }
  const input = known?.maxInputTokens;
  return input && input < context.tokens
    ? {
        ...context,
        maxInputTokens: input,
        source: `${context.source} Maximum input: ${input.toLocaleString('en')} tokens.`,
      }
    : context;
}

export function chosenContext() {
  const provider = chosenProvider();
  if (!provider) {
    return undefined;
  }
  const id = state.choice?.model ?? provider.defaultModel;
  return modelContext(
    provider,
    id,
    modelsForProvider(state.models, provider.id)?.find((row) => row.id === id),
    learned.get(JSON.stringify([provider.id, id])),
    state.openAICard
  );
}

export function chosenContextTokens(): number | undefined {
  return chosenContext()?.tokens;
}

/** Apply the rejection to the request's model immediately. Later catalog reads include the backend's learned limit. */
export function learnContextLimit(
  request: { provider?: string; model?: string },
  tokens: number,
  fixedPromptTokens = 0
) {
  const minimum =
    Number.isInteger(fixedPromptTokens) && fixedPromptTokens <= 10_000_000 ? Math.max(8192, fixedPromptTokens) : 8192;
  if (tokens < minimum) {
    return;
  }
  const provider = request.provider ?? state.offer?.defaultProvider;
  const model = request.model ?? state.offer?.providers.find((row) => row.id === provider)?.defaultModel;
  if (!provider || !model) {
    return;
  }
  const key = JSON.stringify([provider, model]);
  learned.delete(key);
  learned.set(key, { id: model, reportedTokens: tokens, contextExpiresAt: Date.now() + 3600000 });
  if (learned.size > 64) {
    for (const oldest of learned.keys()) {
      learned.delete(oldest);
      break;
    }
  }
  update({});
}

/** The name of a provider for the user. A provider that this version does not know keeps its id. */
export function providerLabel(id: string): string {
  return (
    state.offer?.providers.find((provider) => provider.id === id)?.label ?? (isProviderId(id) ? specOf(id).label : id)
  );
}

/** The short name of a provider, for the chat, where space is short. */
export function shortProviderLabel(id: string): string {
  return isProviderId(id) ? specOf(id).shortLabel : providerLabel(id);
}

/**
 * A provider and model as the user reads them: the short name of the provider and the name of the model that the picker
 * shows, which is made of the id when the list of its provider is not read or does not hold it.
 */
export function describeChoice({ provider, model }: ModelChoice): string {
  if (!model) {
    return shortProviderLabel(provider);
  }
  return `${shortProviderLabel(provider)} · ${listedModelName(state.models, provider, model)}`;
}

export function providerEntry<T>(entries: Record<string, T>, provider: string): T | undefined {
  return Object.hasOwn(entries, provider) ? entries[provider] : undefined;
}

export function modelsForProvider(models: ModelChoiceState['models'], provider: string): Model[] | undefined {
  const listed = providerEntry(models, provider);
  return Array.isArray(listed) ? listed : undefined;
}

export function listedModelName(models: ModelChoiceState['models'], provider: string, id: string) {
  return modelName(modelsForProvider(models, provider)?.find((model) => model.id === id) ?? { id });
}

/** True when the chosen provider has models but none that answers without a pick of the user. */
export function asksForModel({ offer, models, choice }: ModelChoiceState): boolean {
  const offered = choice && !choice.model ? modelsForProvider(models, choice.provider)?.filter(canChat) : undefined;
  if (!choice || !offered) {
    return false;
  }
  // a provider that does not offer its default model answers only with a model that the user picks
  const mustPick = offer?.providers.find(({ id }) => id === choice.provider)?.otherModels === true;
  return offered.length > 1 || (offered.length === 1 && mustPick);
}

/**
 * Reads the enabled providers again. What is known stays on screen until the answer comes. After a failed read the
 * backend reads the model lists past its cache.
 */
export function readProviders(): Promise<void> {
  if (pickedBy !== storageKey()) {
    // nothing of another user or organization stays
    pickedBy = storageKey();
    // storage is shared across tabs. restore once, then keep this tab's own selection.
    picked = readStored();
    learned.clear();
    readingModels.clear();
    update({
      offer: undefined,
      openAICard: undefined,
      problem: undefined,
      models: {},
      modelProblems: {},
      truncated: {},
      choice: undefined,
      replaced: undefined,
      replacedIncompatible: undefined,
    });
  }
  readingOffer ??= (async () => {
    // after a failed read, as when the user reloads the models, the backend reads the model lists past its cache
    const params = state.problem ? { reload: 'true' } : undefined;
    try {
      const request = getBackendSrv().get<unknown>(`${RESOURCES}/providers`, params, undefined, requestOptions());
      // a list that does not come in time is a list that could not be read: the default of the backend answers
      const offer = await answer(inTime(request, BACKEND_LIMIT_MS), parseProviderList);
      // the allowlist of a provider can have changed with its settings. the known models stay until the new ones come
      readingModels.clear();
      update({ offer, problem: undefined, modelProblems: {} });
      settle();
    } catch (error) {
      update({ problem: toProblem(error) });
    } finally {
      readingOffer = undefined;
    }
  })();
  return readingOffer;
}

/** Grafana rebuilds the endpoint and discards its reports when settings change. */
export async function refreshSettings() {
  await readingOffer;
  learned.clear();
  readingModels.clear();
  update({ offer: undefined, choice: undefined, openAICard: undefined, models: {}, truncated: {}, modelProblems: {} });
  await readProviders();
  if (state.choice) {
    await readModels(state.choice.provider);
  }
}

export function readModels(provider: string): Promise<void> {
  const known = readingModels.get(provider);
  const selected = provider === 'openai' && state.choice?.provider === provider;
  const model = selected ? (state.choice?.model ?? chosenProvider()?.defaultModel) : undefined;
  if (known && (!selected || (known.model === model && Date.now() < known.refreshAt))) {
    return known.reading;
  }
  const reading = Promise.resolve().then(async () => {
    try {
      const query = new URLSearchParams({ provider });
      if (model) {
        query.set('model', model);
      }
      const { items, truncated, card } = await answer(
        getBackendSrv().get<unknown>(`${RESOURCES}/models?${query}`, undefined, undefined, requestOptions()),
        parseModelList
      );
      const current = readingModels.get(provider);
      if (current?.reading !== reading) {
        return;
      }
      if (model && !items.find((row) => row.id === model)?.contextTokens) {
        current.refreshAt = Date.now() + (card ? 3_600_000 : 60_000);
      }
      for (const model of items) {
        if (model.reportedTokens) {
          learned.delete(JSON.stringify([provider, model.id]));
        }
      }
      update({
        ...(provider === 'openai' && {
          openAICard: card ?? (state.openAICard?.id === model ? state.openAICard : undefined),
        }),
        models: { ...state.models, [provider]: items },
        truncated: { ...state.truncated, [provider]: truncated ?? false },
      });
      settle();
    } catch (error) {
      if (readingModels.get(provider)?.reading === reading) {
        readingModels.delete(provider);
        update({ modelProblems: { ...state.modelProblems, [provider]: toProblem(error) } });
      }
    }
  });
  readingModels.set(provider, { model, reading, refreshAt: Infinity });
  return reading;
}

/** Reads the models of every enabled provider, for a list of them all. Lists that were read stay as they are. */
export function readAllModels() {
  state.offer?.providers.forEach(({ id }) => void readModels(id));
}

/** The user's pick. It applies from the next turn. */
export function choose(choice: ModelChoice) {
  picked = choice;
  store(choice);
  update({ choice, replaced: undefined, replacedIncompatible: undefined });
  void readModels(choice.provider);
}

export function dismissReplaced() {
  update({ replaced: undefined, replacedIncompatible: undefined });
}

/** Checks the stored choice against what is offered, and falls back to the default when it is gone. */
function settle() {
  const { offer, models } = state;
  if (!offer) {
    return;
  }
  const stored = picked;
  const provider = stored && offer.providers.find(({ id }) => id === stored.provider);
  const offered = provider && modelsForProvider(models, provider.id);
  const storedModel = offered?.find(({ id }) => id === stored?.model);
  const incompatible = storedModel !== undefined && isIncompatible(storedModel);
  // a list that holds only the first models of the provider is no proof that the pick is gone: the backend checks it
  const isGone =
    stored &&
    (!provider ||
      isRetiredDefault(provider, stored.model) ||
      incompatible ||
      (!storedModel && offered && stored.model && !providerEntry(state.truncated, provider.id)));
  if (stored && !isGone) {
    update({ choice: stored });
    void readModels(stored.provider);
    return;
  }
  const fallback =
    (incompatible ? provider : undefined) ??
    offer.providers.find(({ id }) => id === offer.defaultProvider) ??
    offer.providers.at(0);
  // a default model that the provider does not offer is no choice: the user picks one of its models
  const defaultModel =
    fallback && modelsForProvider(models, fallback.id)?.find(({ id }) => id === fallback.defaultModel);
  const model = !fallback?.otherModels && (!defaultModel || !isIncompatible(defaultModel)) && fallback?.defaultModel;
  const choice = fallback && { provider: fallback.id, ...(model && { model }) };
  if (isGone) {
    // replace only the missing pick, never a newer choice from another tab.
    picked = choice;
    const shared = readStored();
    if (shared?.provider === stored.provider && shared.model === stored.model) {
      store(choice);
    }
  }
  update({ choice, ...(isGone && { replaced: stored, replacedIncompatible: incompatible }) });
  if (choice) {
    void readModels(choice.provider);
  }
}

const parseStored = tolerant(object<ModelChoice>({ provider: nonEmptyString, model: optional(nonEmptyString) }));

/** Per user and organization, because each has other providers and models. */
function storageKey(): string | undefined {
  const page = viewer();
  return page && `${PLUGIN_ID}:model-choice:${page.userId}:${page.orgId}`;
}

function readStored(): ModelChoice | undefined {
  const key = storageKey();
  try {
    const text = key && window.localStorage.getItem(key);
    return text ? parseStored(JSON.parse(text)) : undefined;
  } catch {
    // storage can be off in the browser, and a value of another version is no choice
    return undefined;
  }
}

function store(choice: ModelChoice | undefined) {
  const key = storageKey();
  try {
    if (key && choice) {
      window.localStorage.setItem(key, JSON.stringify(choice));
    } else if (key) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // the choice then lasts as long as the page
  }
}
