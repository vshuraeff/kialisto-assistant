import { parseErrorBody, type ErrorBody } from './errors';
import { arrayOf, boolean, nonEmptyString, object, optional, positiveInteger, string } from './parse';
import { parseModel, type Model } from './status';

/** Every provider that an administrator can enable, in the order of the settings and of GET /v1/providers. */
export const PROVIDER_IDS = ['anthropic', 'openai', 'openrouter', 'ollama-cloud', 'ollama-local', 'custom'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** Item of GET /v1/providers. It never names a URL, an origin or a key. */
export interface Provider {
  id: string;
  label: string;
  ready: boolean;
  /** Present when `ready` is false. */
  problem?: ErrorBody;
  /** True when an API key is stored and bound to the origin of the provider. */
  keySet: boolean;
  defaultModel?: string;
  contextTokens?: number;
  contextConfigured?: boolean;
  /**
   * True when it is not ready only because it does not offer its default model, or has none and offers several: a turn
   * that names a model of its list works.
   */
  otherModels?: boolean;
}

/** Answer of GET /v1/providers, for every signed-in user: the enabled providers only. */
export interface ProviderList {
  defaultProvider: string;
  providers: Provider[];
}

export const parseProviderList = object<ProviderList>({
  defaultProvider: string,
  providers: arrayOf(
    object<Provider>({
      id: nonEmptyString,
      label: nonEmptyString,
      ready: boolean,
      problem: optional(parseErrorBody),
      keySet: boolean,
      defaultModel: optional(nonEmptyString),
      contextTokens: optional(positiveInteger),
      contextConfigured: optional(boolean),
      otherModels: optional(boolean),
    })
  ),
});

/**
 * Organization admins use POST /v1/providers/models to load the catalog and POST /v1/providers/test
 * to check the selected model. Only /test with an explicit `model` can send a chat request.
 * The stored key is used unless the form supplies a replacement or sets `withoutStoredKey`.
 * Configurable providers use the form's `endpoint` and `caPEM` when supplied, otherwise the saved values.
 * `models` is the draft allowlist to check for incompatible models.
 */
export interface ProviderTestRequest {
  provider: ProviderId;
  key?: string;
  endpoint?: string;
  caPEM?: string;
  model?: string;
  models?: string[];
  withoutStoredKey?: boolean;
}

/** The most models of the allowlist that a check takes, and the longest model id, in characters. */
export const MAX_PROVIDER_TEST_MODELS = 1000;
export const MAX_MODEL_ID_LENGTH = 512;
/**
 * The byte limit of the body of POST /v1/providers/test: 64 KiB for the key, the URL, the CA certificate and the model,
 * and room for the largest allowlist even when every character of it is sent as a \uXXXX escape of 6 bytes.
 */
export const MAX_PROVIDER_TEST_SIZE = 64 * 1024 + MAX_PROVIDER_TEST_MODELS * (MAX_MODEL_ID_LENGTH * 6 + 3);

/**
 * Answer of POST /v1/providers/test. `models` is every model that the provider lists, without the allowlist. The test
 * chat can finish without a text reply. Only the probe call or the tested model's catalog flag confirms tools.
 * The response never names a URL or a key.
 */
export interface ProviderTestResponse {
  models: Model[];
  modelsProblem?: ErrorBody;
  testedModel?: string;
  testedTools?: boolean;
  reply?: string;
  latencyMs?: number;
  chatProblem?: ErrorBody;
  /** The models of the allowlist of the request that the list of the provider shows can't work. */
  incompatibleModels?: string[];
}

export const parseProviderTestResponse = object<ProviderTestResponse>({
  models: arrayOf(parseModel),
  modelsProblem: optional(parseErrorBody),
  testedModel: optional(nonEmptyString),
  testedTools: optional(boolean),
  reply: optional(string),
  latencyMs: optional(positiveInteger),
  chatProblem: optional(parseErrorBody),
  incompatibleModels: optional(arrayOf(nonEmptyString)),
});
