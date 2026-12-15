import { parseErrorBody, type ErrorBody } from './errors';
import {
  arrayOf,
  boolean,
  nonEmptyString,
  object,
  oneOf,
  optional,
  positiveInteger,
  tolerant,
  type Shape,
} from './parse';

const MODEL_WIRES = ['chat_completions', 'messages', 'responses'] as const;

export interface ComponentStatus {
  ready: boolean;
  /** Present when `ready` is false. Its code says what to fix. */
  problem?: ErrorBody;
}

const STORAGE_KINDS = ['postgres', 'mysql', 'memory'] as const;
export type StorageKind = (typeof STORAGE_KINDS)[number];

export interface StorageStatus extends ComponentStatus {
  kind?: StorageKind;
  volatile?: boolean;
}

export interface ModelStatus extends ComponentStatus {
  /** True when an API key is stored. A local endpoint can work without one. */
  keySet: boolean;
  defaultModel?: string;
  /** Context size from the settings, in tokens. */
  contextTokens: number;
  contextConfigured?: boolean;
  /** True when the model is not ready only because its default model is not offered, or because it has no default and
   * offers several models: a turn that names a model of its list works. */
  otherModels?: boolean;
}

/** Answer of GET /v1/status, for every signed-in user. It does not name the endpoint. */
export interface Status {
  usageGap?: { startedMs: number; endedMs?: number; note: string };
  pluginVersion: string;
  settingsUpdated?: string;
  model: ModelStatus;
  storage: StorageStatus;
}

/** Item of GET /v1/models. */
export interface Model {
  id: string;
  /** The name that the provider gives the model. Without it the browser makes a name of the id. */
  displayName?: string;
  /** Only when the model server reports it. */
  contextTokens?: number;
  reportedTokens?: number;
  contextExpiresAt?: number;
  /** The release of the model in Unix seconds, when the model server reports it. */
  created?: number;
  /** Whether the model is suggested in the picker. */
  chat?: boolean;
  /** True when provider evidence rules out the model. */
  incompatible?: boolean;
  /** Absent when support is unknown. */
  tools?: boolean;
  reasoning?: boolean;
  images?: boolean;
  wire?: (typeof MODEL_WIRES)[number];
}

const componentShape: Shape<ComponentStatus> = { ready: boolean, problem: optional(parseErrorBody) };

export const parseStatus = object<Status>({
  usageGap: optional(
    object<{ startedMs: number; endedMs?: number; note: string }>({
      startedMs: positiveInteger,
      endedMs: optional(positiveInteger),
      note: nonEmptyString,
    })
  ),
  pluginVersion: nonEmptyString,
  settingsUpdated: optional(nonEmptyString),
  model: object<ModelStatus>({
    ...componentShape,
    keySet: boolean,
    defaultModel: optional(nonEmptyString),
    contextTokens: positiveInteger,
    contextConfigured: optional(boolean),
    otherModels: optional(boolean),
  }),
  storage: object<StorageStatus>({
    ...componentShape,
    kind: optional(oneOf(STORAGE_KINDS)),
    volatile: optional(boolean),
  }),
});

/** Answer of GET /v1/models. `truncated`: the provider offers more models than `items` holds. */
export interface ModelList {
  items: Model[];
  truncated?: boolean;
  card?: ModelCard;
}

export interface ModelCard {
  id: string;
  contextTokens: number;
  maxInputTokens?: number;
}

export const parseModel = object<Model>({
  id: nonEmptyString,
  displayName: optional(nonEmptyString),
  contextTokens: optional(positiveInteger),
  reportedTokens: optional(positiveInteger),
  contextExpiresAt: optional(positiveInteger),
  created: optional(positiveInteger),
  chat: optional(boolean),
  incompatible: optional(boolean),
  tools: optional(boolean),
  reasoning: optional(boolean),
  images: optional(boolean),
  wire: tolerant(oneOf(MODEL_WIRES)),
});

export const parseModelList = object<ModelList>({
  items: arrayOf(parseModel),
  truncated: optional(boolean),
  card: tolerant(
    object<ModelCard>({
      id: nonEmptyString,
      contextTokens: positiveInteger,
      maxInputTokens: optional(positiveInteger),
    })
  ),
});
