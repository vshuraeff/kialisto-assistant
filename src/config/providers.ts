import { PROVIDER_IDS, type ProviderId } from '../contracts';
import { isObject } from '../contracts/parse';

export interface ProviderSpec {
  id: ProviderId;
  label: string;
  /** The name in the chat, where space is short. */
  shortLabel: string;
  /** The fixed base URL. Without it the administrator enters the URL. */
  base?: string;
  /** The address that the backend uses when none is saved, which the address field then shows. */
  defaultEndpoint?: string;
  /**
   * The path of the API below the address of the server. The address field shows the server only, and an address
   * without a path gets this one.
   */
  apiPath?: string;
  keyRequired: boolean;
  description: string;
  /** Where an administrator gets a key. */
  keyPage?: { href: string; label: string };
}

/** The origin of a key is the origin of the base URL. */
const SPECS: Record<ProviderId, Omit<ProviderSpec, 'id'>> = {
  anthropic: {
    label: 'Claude API (Anthropic)',
    shortLabel: 'Claude',
    base: 'https://api.anthropic.com',
    keyRequired: true,
    description: 'Use a Claude Console API key for pay-as-you-go access.',
    keyPage: { href: 'https://platform.claude.com/keys/api-keys', label: 'platform.claude.com/keys/api-keys' },
  },
  openai: {
    label: 'OpenAI API',
    shortLabel: 'OpenAI',
    base: 'https://api.openai.com/v1',
    keyRequired: true,
    description: 'Use an OpenAI platform API key for pay-as-you-go access.',
    keyPage: { href: 'https://platform.openai.com/api-keys', label: 'platform.openai.com/api-keys' },
  },
  openrouter: {
    label: 'OpenRouter',
    shortLabel: 'OpenRouter',
    base: 'https://openrouter.ai/api/v1',
    keyRequired: true,
    description: 'Use one OpenRouter API key to access models from multiple providers.',
    keyPage: { href: 'https://openrouter.ai/keys', label: 'openrouter.ai/keys' },
  },
  'ollama-cloud': {
    label: 'Ollama Cloud',
    shortLabel: 'Ollama Cloud',
    base: 'https://ollama.com/v1',
    keyRequired: true,
    description: 'Use an API key from your Ollama account to access cloud models.',
    keyPage: { href: 'https://ollama.com/settings/keys', label: 'ollama.com/settings/keys' },
  },
  'ollama-local': {
    label: 'Ollama (local)',
    shortLabel: 'Ollama',
    defaultEndpoint: 'http://localhost:11434',
    apiPath: '/v1',
    keyRequired: false,
    description: 'Connect to your own Ollama server. Enter an API key only if your proxy requires one.',
  },
  custom: {
    label: 'Custom OpenAI-compatible',
    shortLabel: 'Custom',
    keyRequired: false,
    description: 'Connect to an OpenAI-compatible chat API, such as vLLM or LM Studio.',
  },
};

export function specOf(id: ProviderId): ProviderSpec {
  return { id, ...SPECS[id] };
}

/** In the order of the settings. */
export const PROVIDERS: readonly ProviderSpec[] = PROVIDER_IDS.map(specOf);

/** jsonData.providers[id]. */
export interface ProviderSettings {
  enabled: boolean;
  /** Only for a provider without a fixed base URL. */
  endpoint?: string;
  defaultModel?: string;
  /** Empty or absent: every advertised model except excludedModels. */
  models?: string[];
  excludedModels?: string[];
  /** Selection for the other mode. Only models or excludedModels affects chat. */
  inactiveModels?: string[];
  contextTokens?: number;
  /** Only for a provider without a fixed base URL. */
  caPEM?: string;
}

export interface ProvidersSettings {
  providers: Record<ProviderId, ProviderSettings>;
  defaultProvider?: ProviderId;
  /** True for the settings of an earlier version, with one model endpoint and no providers. */
  legacy: boolean;
}

/** The secure field of a provider. It holds JSON text: {origin, key}. */
export function credentialField(id: ProviderId) {
  return `providerCredential.${id}`;
}

/** The secure field of the earlier versions, for the one endpoint that the custom provider takes over. */
export const LEGACY_CREDENTIAL = 'modelCredential';

export function byProvider<T>(make: (id: ProviderId) => T): Record<ProviderId, T> {
  return {
    anthropic: make('anthropic'),
    openai: make('openai'),
    openrouter: make('openrouter'),
    'ollama-cloud': make('ollama-cloud'),
    'ollama-local': make('ollama-local'),
    custom: make('custom'),
  };
}

export function isProviderId(value: unknown): value is ProviderId {
  return PROVIDER_IDS.some((id) => id === value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function count(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : undefined;
}

function readProvider(value: unknown): ProviderSettings {
  const source = isObject(value) ? value : {};
  const ids = (value: unknown) =>
    Array.isArray(value) ? [...new Set(value.flatMap((model) => text(model) ?? []))] : [];
  const models = ids(source.models);
  const excludedModels = ids(source.excludedModels);
  const inactiveModels = ids(source.inactiveModels);
  const endpoint = text(source.endpoint);
  const defaultModel = text(source.defaultModel);
  // The old settings page saved its default even when the field was untouched.
  const contextTokens =
    source.contextTokens === 32768 && source.contextConfigured !== true ? undefined : count(source.contextTokens);
  const caPEM = text(source.caPEM);
  return {
    enabled: source.enabled === true,
    ...(endpoint && { endpoint }),
    ...(defaultModel && { defaultModel }),
    ...(models.length > 0 && { models }),
    ...(excludedModels.length > 0 && { excludedModels }),
    ...(inactiveModels.length > 0 && { inactiveModels }),
    ...(contextTokens && { contextTokens }),
    ...(caPEM && { caPEM }),
  };
}

/** Without jsonData.providers, the endpoint of an earlier version is the custom provider, enabled and the default. */
export function readProvidersSettings(jsonData: Record<string, unknown> | undefined): ProvidersSettings {
  const data = jsonData ?? {};
  if (isObject(data.providers)) {
    const saved = data.providers;
    return {
      providers: byProvider((id) => readProvider(saved[id])),
      ...(isProviderId(data.defaultProvider) && { defaultProvider: data.defaultProvider }),
      legacy: false,
    };
  }
  const endpoint = text(data.modelEndpoint);
  const custom = readProvider({
    enabled: endpoint !== undefined,
    endpoint,
    defaultModel: data.defaultModel,
    contextTokens: data.contextTokens,
    caPEM: data.modelCAPEM,
  });
  return {
    providers: byProvider((id) => (id === 'custom' ? custom : { enabled: false })),
    ...(endpoint && { defaultProvider: 'custom' }),
    legacy: true,
  };
}
