import type { ChatChoice, ChatChunk, ChatDelta, ChatUsage, ToolCall, ToolCallDelta } from './chat';
import { parseErrorBody, type ErrorBody } from './errors';
import { isObject, tolerant } from './parse';

/** Limit in UTF-8 bytes. A single data line includes the "data: " prefix and excludes the line ending. */
export const MAX_STREAM_EVENT_SIZE = 1 << 20;

export type MalformedReason = 'invalid_json' | 'invalid_shape' | 'too_large';

/**
 * `error` and `done` end the stream. After `malformed` the stream goes on, but text or a part of a
 * tool call may be missing from the turn.
 */
export type StreamEvent =
  | { type: 'chunk'; chunk: ChatChunk }
  | { type: 'error'; error: ErrorBody }
  | { type: 'malformed'; reason: MalformedReason }
  | { type: 'done' };

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SPACE = 0x20;
const COLON = 0x3a;
const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf];
const DATA_FIELD = Array.from('data:', (char) => char.charCodeAt(0));

/**
 * Incremental decoder for a chat stream. Feed it whatever the network returns, cut at any byte, and call
 * `finish` when the body ends. It never throws on bad input.
 *
 * Some servers never send [DONE], so a turn is complete after a `done` event or a finish_reason. With
 * neither, the answer was cut off: do not run its tool calls.
 */
export class ChatStreamDecoder {
  // bytes and not text, so that the size limit means the same as in pkg/contract/stream.go
  private line: number[] = [];
  private data: number[] = [];
  private highSurrogate = '';
  private tooLarge = false;
  private afterFirstLine = false;
  private afterCarriageReturn = false;
  private ended = false;

  push(chunk: string | Uint8Array): StreamEvent[] {
    return this.read(typeof chunk === 'string' ? this.encode(chunk) : chunk);
  }

  /** Returns the event that the server did not close with a blank line, if any. */
  finish(): StreamEvent[] {
    // a closing line break ends the last line and a second one ends the event
    const events = this.push('\n\n\n');
    this.ended = true;
    return events;
  }

  private encode(chunk: string): Uint8Array {
    // a text cut inside a surrogate pair continues in the next chunk
    const text = this.highSurrogate + chunk;
    const end = /[\uD800-\uDBFF]$/.test(text) ? text.length - 1 : text.length;
    this.highSurrogate = text.slice(end);
    return new TextEncoder().encode(text.slice(0, end));
  }

  private read(bytes: Uint8Array): StreamEvent[] {
    const events: StreamEvent[] = [];
    for (const byte of bytes) {
      if (this.ended) {
        break;
      }
      const closesCrLf = byte === LINE_FEED && this.afterCarriageReturn;
      this.afterCarriageReturn = byte === CARRIAGE_RETURN;
      if (closesCrLf) {
        continue;
      }
      if (byte !== LINE_FEED && byte !== CARRIAGE_RETURN) {
        this.addToLine(byte);
      } else if (this.line.length > 0) {
        this.endLine();
      } else {
        const event = this.endEvent();
        if (event) {
          events.push(event);
          this.ended = event.type === 'done' || event.type === 'error';
        }
      }
    }
    return events;
  }

  private addToLine(byte: number) {
    if (this.line.length + this.data.length >= MAX_STREAM_EVENT_SIZE) {
      this.tooLarge = true;
      this.data = [];
    }
    if (this.tooLarge) {
      // an oversized event is dropped, but its lines must still count as not blank
      this.line = [COLON];
    } else {
      this.line.push(byte);
    }
  }

  private endLine() {
    const line = (!this.afterFirstLine && cutPrefix(this.line, BYTE_ORDER_MARK)) || this.line;
    this.afterFirstLine = true;
    this.line = [];
    const value = cutPrefix(line, DATA_FIELD);
    if (!value) {
      return;
    }
    if (this.data.length > 0) {
      this.data.push(LINE_FEED);
    }
    for (const byte of cutPrefix(value, [SPACE]) ?? value) {
      this.data.push(byte);
    }
  }

  private endEvent(): StreamEvent | undefined {
    const { data, tooLarge } = this;
    this.data = [];
    this.tooLarge = false;
    if (tooLarge) {
      return { type: 'malformed', reason: 'too_large' };
    }
    if (data.length === 0) {
      return undefined;
    }
    return parseStreamData(new TextDecoder('utf-8', { ignoreBOM: true }).decode(Uint8Array.from(data)));
  }
}

function cutPrefix(bytes: number[], prefix: number[]): number[] | undefined {
  return prefix.every((byte, position) => bytes[position] === byte) ? bytes.slice(prefix.length) : undefined;
}

function parseStreamData(data: string): StreamEvent {
  if (/^[ \t\n]*\[DONE\][ \t\n]*$/.test(data)) {
    return { type: 'done' };
  }
  let frame: unknown;
  try {
    frame = JSON.parse(data);
  } catch {
    return { type: 'malformed', reason: 'invalid_json' };
  }
  if (isObject(frame) && isPresent(frame.error)) {
    return { type: 'error', error: tolerant(parseErrorBody)(frame.error) ?? upstreamError(frame.error) };
  }
  const chunk = isObject(frame) ? readChunk(frame) : undefined;
  return chunk ? { type: 'chunk', chunk } : { type: 'malformed', reason: 'invalid_shape' };
}

function upstreamError(error: unknown): ErrorBody {
  const message = isObject(error) ? error.message : error;
  return {
    code: 'upstream_error',
    message: typeof message === 'string' && message !== '' ? message : 'The model server reported an error',
  };
}

// the readers below return undefined for a frame that cannot be used. metadata of a wrong type is left
// out, while content, reasoning and arguments of a wrong type reject the frame, because dropping them
// would silently change the answer. pkg/contract/stream.go applies the same rules.

function readChunk(frame: Record<string, unknown>): ChatChunk | undefined {
  const usage = readUsage(frame.usage);
  const providerState = isText(frame.providerState) ? frame.providerState : undefined;
  if (!isPresent(frame.choices) && !usage && !providerState) {
    return undefined;
  }
  const choices = readArray(frame.choices, readChoice);
  return (
    choices && {
      ...(isText(frame.id) && { id: frame.id }),
      ...(isText(frame.model) && { model: frame.model }),
      choices,
      ...(usage && { usage }),
      ...(providerState && { providerState }),
    }
  );
}

function readChoice(choice: unknown): ChatChoice | undefined {
  if (!isObject(choice)) {
    return undefined;
  }
  const delta = isPresent(choice.delta) ? readDelta(choice.delta) : {};
  return (
    delta && {
      index: isCount(choice.index) ? choice.index : 0,
      delta,
      finish_reason: isText(choice.finish_reason) ? choice.finish_reason : null,
    }
  );
}

function readDelta(delta: unknown): ChatDelta | undefined {
  if (!isObject(delta)) {
    return undefined;
  }
  const { content } = delta;
  const reasoning = isPresent(delta.reasoning_content) ? delta.reasoning_content : delta.reasoning;
  const toolCalls = readArray(delta.tool_calls, readToolCallDelta);
  if (!toolCalls || !isOptionalString(content) || !isOptionalString(reasoning)) {
    return undefined;
  }
  return {
    ...(isPresent(content) && { content }),
    ...(isPresent(reasoning) && { reasoning_content: reasoning }),
    ...(toolCalls.length > 0 && { tool_calls: toolCalls }),
  };
}

function readToolCallDelta(call: unknown): ToolCallDelta | undefined {
  if (!isObject(call)) {
    return undefined;
  }
  const fn = isPresent(call.function) ? call.function : {};
  if (!isObject(fn)) {
    return undefined;
  }
  // some servers send the arguments as an object instead of JSON text
  const args = isObject(fn.arguments) ? JSON.stringify(fn.arguments) : fn.arguments;
  if (!isOptionalString(args)) {
    return undefined;
  }
  return {
    ...(isCount(call.index) && { index: call.index }),
    ...(isText(call.id) && { id: call.id }),
    ...((isText(fn.name) || isPresent(args)) && {
      function: { ...(isText(fn.name) && { name: fn.name }), ...(isPresent(args) && { arguments: args }) },
    }),
  };
}

function readUsage(usage: unknown): ChatUsage | undefined {
  if (!isObject(usage) || !isCount(usage.prompt_tokens) || !isCount(usage.completion_tokens)) {
    return undefined;
  }
  const { prompt_tokens, completion_tokens, total_tokens } = usage;
  return {
    prompt_tokens,
    completion_tokens,
    total_tokens: isCount(total_tokens) ? total_tokens : prompt_tokens + completion_tokens,
  };
}

function readArray<T>(value: unknown, read: (item: unknown) => T | undefined): T[] | undefined {
  if (!isPresent(value)) {
    return [];
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.map(read).filter((item) => item !== undefined);
  return items.length === value.length ? items : undefined;
}

function isPresent<T>(value: T): value is NonNullable<T> {
  return value !== undefined && value !== null;
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return !isPresent(value) || typeof value === 'string';
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

/** The assistant turn built from the chunks received so far. */
export interface ChatTurn {
  content: string;
  reasoning: string;
  /** Can hold an unknown name or invalid arguments: check both before running a tool. */
  toolCalls: ToolCall[];
  finishReason: string | null;
  model?: string;
  usage?: ChatUsage;
  providerState?: string;
}

interface PendingCall {
  index?: number;
  id?: string;
  name: string;
  arguments: string;
}

/**
 * Builds one assistant turn. It joins tool calls also when the server leaves out their index or id, sends one
 * of them late, reuses one index for several calls, or splits or repeats the name.
 *
 * A server that splits a name so that the next piece starts with all of the name so far (`go`, `gopher` for
 * `gogopher`) cannot be told from one that repeats it, and is read as a repeat.
 */
export class ChatTurnAccumulator {
  private content = '';
  private reasoning = '';
  private readonly calls: PendingCall[] = [];
  private finishReason: string | null = null;
  private model?: string;
  private usage?: ChatUsage;
  private providerState?: string;

  /** `idPrefix` names calls that came without an id. Make it unique per turn within a conversation. */
  constructor(private readonly idPrefix: string) {}

  add(chunk: ChatChunk) {
    this.model = chunk.model ?? this.model;
    this.usage = chunk.usage ?? this.usage;
    this.providerState = chunk.providerState ?? this.providerState;
    // we never ask for more than one choice
    const choice = chunk.choices.find(({ index }) => index === 0);
    if (!choice) {
      return;
    }
    this.content += choice.delta.content ?? '';
    this.reasoning += choice.delta.reasoning_content ?? '';
    this.finishReason = choice.finish_reason ?? this.finishReason;
    choice.delta.tool_calls?.forEach((delta) => this.addToolCall(delta));
  }

  /** A new object on every call, so it can be used as React state. */
  snapshot(): ChatTurn {
    // some servers send nothing for a call without arguments. after a cut they are lost, which must stay invalid
    const noArguments = this.finishReason === 'length' ? '' : '{}';
    return {
      content: this.content,
      reasoning: this.reasoning,
      toolCalls: this.calls.map((call, position) => ({
        id: call.id ?? `${this.idPrefix}_${position}`,
        type: 'function',
        function: { name: call.name, arguments: call.arguments || noArguments },
      })),
      finishReason: this.finishReason,
      ...(this.model !== undefined && { model: this.model }),
      ...(this.usage && { usage: this.usage }),
      ...(this.providerState !== undefined && { providerState: this.providerState }),
    };
  }

  private addToolCall(delta: ToolCallDelta) {
    const { index, id, function: fn } = delta;
    const newestFirst = [...this.calls].reverse();
    const [newest] = newestFirst;
    const known = id === undefined ? undefined : newestFirst.find((call) => call.id === id);
    const candidate =
      known ??
      (index === undefined ? newest : newestFirst.find((call) => call.index === index)) ??
      (newest?.index === undefined ? newest : undefined);

    const args = fn?.arguments ?? '';
    const complete = candidate !== undefined && args.trim() !== '' && isCompleteObject(candidate.arguments);
    const repeat = complete && args === candidate.arguments;
    let call = candidate;
    if (!call || (!known && startsNewCall(call, delta, complete && !repeat))) {
      call = { name: '', arguments: '' };
      this.calls.push(call);
    }
    call.index ??= index;
    call.id ??= id;
    call.name = joinName(call.name, fn?.name ?? '');
    if (!repeat || call !== candidate) {
      call.arguments += args;
    }
  }
}

function startsNewCall(
  call: PendingCall,
  { id, function: fn }: ToolCallDelta,
  followsCompleteArguments: boolean
): boolean {
  if (fn?.name === undefined) {
    return false;
  }
  const hasOtherId = id !== undefined && call.id !== undefined && call.id !== id;
  const hasOtherName = call.name !== '' && call.name !== fn.name;
  return hasOtherId || (hasOtherName && call.arguments.trim() !== '') || followsCompleteArguments;
}

/** A piece is the next part of the name, the whole name again, or the name so far with its next part. */
function joinName(name: string, piece: string): string {
  return piece.startsWith(name) ? piece : name + piece;
}

function isCompleteObject(text: string): boolean {
  if (!text.trimEnd().endsWith('}')) {
    return false;
  }
  try {
    return isObject(JSON.parse(text));
  } catch {
    return false;
  }
}
