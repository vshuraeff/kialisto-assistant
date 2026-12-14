import { parseChatMessage, type ChatMessage } from './chat';
import {
  arrayOf,
  boolean,
  nonEmptyString,
  object,
  oneOf,
  optional,
  positiveInteger,
  string,
  timestamp,
  tolerant,
  type Parser,
  type Shape,
} from './parse';
import { parseToolDisplay, type ToolDisplay } from './tool';

export const SCOPES = ['user', 'org'] as const;
/** `user` records are private to their owner. `org` records are shared, and only an Admin changes them. */
export type Scope = (typeof SCOPES)[number];

export const ASSISTANT_MODES = ['chat', 'dashboard', 'investigation', 'learn'] as const;
export type AssistantMode = (typeof ASSISTANT_MODES)[number];

export type HypothesisDecision = 'rejected' | 'reopened';

/** Set by the server on every record. The owner and the org stay on the server. */
export interface StoredRecord {
  id: string;
  scope: Scope;
  /** Grows with every change. Send it back on update and delete. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** Body of a create request. */
export type CreateInput<Fields> = Fields & { scope: Scope };

/**
 * Body of an update request. It replaces all fields, so one that is missing or null is refused. An empty list
 * clears the stored one. The scope of a record never changes.
 */
export type UpdateInput<Fields> = Fields & { version: number };

export interface ListResponse<Item> {
  items: Item[];
}

/** An instruction added to every conversation. */
export interface RuleFields {
  name: string;
  content: string;
  enabled: boolean;
}
export interface Rule extends StoredRecord, RuleFields {}

/** A document the model can look up by its description, and the user can start as `/name`. */
export interface SkillFields {
  /** Matches ^[a-z0-9][a-z0-9-]{0,63}$. */
  name: string;
  description: string;
  content: string;
  enabled: boolean;
}
export interface Skill extends StoredRecord, SkillFields {}

/** A suggestion on the empty chat. */
export interface QuickstartFields {
  title: string;
  description: string;
  prompt: string;
  mode: AssistantMode;
}
export interface Quickstart extends StoredRecord, QuickstartFields {}

/** Only `message` goes to the model. The rest is for the UI. */
export interface ConversationEntry {
  usageId?: string;
  /** Made by the client, unique within the conversation. */
  id: string;
  createdAt: string;
  message: ChatMessage;
  reasoning?: string;
  /** The provider and model that wrote an assistant message, as the user picked them. */
  provider?: string;
  model?: string;
  display?: ToolDisplay;
  /** The latest decision on the hypothesis proposed by this tool result. */
  userDecision?: HypothesisDecision;
}

export interface ConversationFields {
  title: string;
  mode: AssistantMode;
  entries: ConversationEntry[];
}
export interface Conversation extends StoredRecord, ConversationFields {}

/** List item: a conversation without its entries. */
export type ConversationSummary = Omit<Conversation, 'entries'>;

export const storedRecordShape: Shape<StoredRecord> = {
  id: nonEmptyString,
  scope: oneOf(SCOPES),
  version: positiveInteger,
  createdAt: timestamp,
  updatedAt: timestamp,
};

export function parseList<Item>(parseItem: Parser<Item>): Parser<ListResponse<Item>> {
  return object<ListResponse<Item>>({ items: arrayOf(parseItem) });
}

export const parseRule = object<Rule>({
  ...storedRecordShape,
  name: string,
  content: string,
  enabled: boolean,
});

export const parseSkill = object<Skill>({
  ...storedRecordShape,
  name: string,
  description: string,
  content: string,
  enabled: boolean,
});

export const parseQuickstart = object<Quickstart>({
  ...storedRecordShape,
  title: string,
  description: string,
  prompt: string,
  mode: oneOf(ASSISTANT_MODES),
});

const summaryShape: Shape<ConversationSummary> = {
  ...storedRecordShape,
  title: string,
  mode: oneOf(ASSISTANT_MODES),
};

export const parseConversationSummary = object<ConversationSummary>(summaryShape);

export const parseConversation = object<Conversation>({
  ...summaryShape,
  entries: arrayOf(
    object<ConversationEntry>({
      usageId: tolerant(nonEmptyString),
      id: nonEmptyString,
      createdAt: timestamp,
      message: parseChatMessage,
      reasoning: optional(string),
      provider: tolerant(nonEmptyString),
      model: tolerant(nonEmptyString),
      // a display this version does not know, or that is not safe to show, must not hide the conversation
      display: tolerant(parseToolDisplay),
      userDecision: tolerant(oneOf(['rejected', 'reopened'] as const)),
    })
  ),
});
