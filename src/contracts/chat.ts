import {
  arrayOf,
  ContractError,
  jsonObject,
  nonEmptyString,
  nullable,
  object,
  oneOf,
  string,
  type Parser,
} from './parse';

// the chat types use the snake_case names of the public OpenAI-compatible API.
// every other contract type uses camelCase.

/** The JSON Schema keywords our code relies on. Others pass through unchanged. */
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  [keyword: string]: unknown;
}

/** Tool arguments are always an object. */
export interface ObjectSchema extends JsonSchema {
  type: 'object';
}

export interface ToolCall {
  id: string;
  type: 'function';
  /** `arguments` is the JSON text the model wrote. It can be invalid: parse and validate before use. */
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: ToolCall[];
      /** Opaque state of the provider that wrote this answer, sent back unchanged. See ChatChunk. */
      providerState?: string;
    }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ToolDefinition {
  type: 'function';
  /** `name` matches ^[a-zA-Z0-9_-]{1,64}$. */
  function: { name: string; description: string; parameters: ObjectSchema };
}

/** Body of POST /v1/chat. The answer is always a stream. */
export interface ChatRequest {
  messages: ChatMessage[];
  /** An id from GET /v1/providers. The default provider is used when absent. */
  provider?: string;
  /** An id from GET /v1/models of the provider. Its default model is used when absent. */
  model?: string;
  tools?: ToolDefinition[];
  tool_choice?: 'auto' | 'none' | 'required';
  temperature?: number;
  max_tokens?: number;
}

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/** A piece of a tool call. Local servers leave out `index`, `id` or both: see ChatTurnAccumulator. */
export interface ToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

export interface ChatDelta {
  content?: string;
  /** Model reasoning. Servers that name this field `reasoning` are normalized to this name. */
  reasoning_content?: string;
  tool_calls?: ToolCallDelta[];
}

export interface ChatChoice {
  index: number;
  delta: ChatDelta;
  /** Some servers report `stop` for a turn with tool calls: look at the calls, not at this value. */
  finish_reason: string | null;
}

/** The fields of a chat.completion.chunk frame that we use, normalized. */
export interface ChatChunk {
  id?: string;
  model?: string;
  /** Empty in a frame that carries only usage. */
  choices: ChatChoice[];
  usage?: ChatUsage;
  /**
   * Opaque to the browser. The final frame of an answer can carry it. It belongs on the assistant message of that answer
   * in later requests, as long as the message stays as the model wrote it and goes to the same provider and model.
   */
  providerState?: string;
}

const parseToolCall = object<ToolCall>({
  id: nonEmptyString,
  type: oneOf(['function']),
  function: object<ToolCall['function']>({ name: string, arguments: string }),
});

export const parseChatMessage: Parser<ChatMessage> = (value, path = '$') => {
  const source = jsonObject(value, path);
  const { role } = source;
  switch (role) {
    case 'system':
    case 'user':
      return { role, content: string(source.content, `${path}.content`) };
    case 'assistant':
      return {
        role,
        content: nullable(string)(source.content, `${path}.content`),
        ...(source.tool_calls !== undefined && {
          tool_calls: arrayOf(parseToolCall)(source.tool_calls, `${path}.tool_calls`),
        }),
        ...(source.providerState !== undefined && {
          providerState: string(source.providerState, `${path}.providerState`),
        }),
      };
    case 'tool':
      return {
        role,
        tool_call_id: nonEmptyString(source.tool_call_id, `${path}.tool_call_id`),
        content: string(source.content, `${path}.content`),
      };
    default:
      throw new ContractError(`${path}.role`, 'system | user | assistant | tool');
  }
};

export const parseObjectSchema: Parser<ObjectSchema> = (value, path = '$') => {
  const schema = jsonObject(value, path);
  return { ...schema, type: oneOf(['object'])(schema.type, `${path}.type`) };
};
