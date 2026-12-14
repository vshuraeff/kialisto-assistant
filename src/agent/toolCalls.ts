import { boundText, type AssistantTool, type ObjectSchema, type ToolCall } from '../contracts';
import { isObject } from '../contracts/parse';
import { isQuestionTool, questionRefusal } from './askUser';
import { canonicalJson, findMismatch } from './schema';

type CallText = ToolCall['function'];
type CheckableTool = Pick<AssistantTool, 'name' | 'parameters' | 'dropsEmptyTexts' | 'checksOwnParameters'>;

/**
 * A call as the history keeps it. The model server and our backend accept `name` and `args` also when the model wrote
 * neither correctly, so a refused call does not block the next request.
 */
interface KeptCall {
  name: string;
  /** JSON text of an object, with every argument of the model. */
  written: string;
}
interface ValidCall<T> {
  tool: T;
  /** JSON text of an object. Policy, preview, card and execution all read this one text. */
  args: string;
  /** The same for calls that do the same. */
  key: string;
}
export type CheckedCall<T = AssistantTool> = KeptCall & (ValidCall<T> | { refusal: string });

const MAX_SHAPE_CHARS = 2000;

/** Finds the tool of a call and checks the arguments. Nothing is guessed, and only `dropsEmptyTexts` changes them. */
export function checkCall<T extends CheckableTool>({ name, arguments: text }: CallText, tools: T[]): CheckedCall<T> {
  const written = readArguments(text);
  const kept = { name: name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'unnamed_tool', written: written ?? '{}' };
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    const known = tools.map((candidate) => candidate.name).join(', ') || 'none';
    return { ...kept, refusal: `There is no tool with the name ${JSON.stringify(kept.name)}. Known tools: ${known}.` };
  }
  const given: Record<string, unknown> = JSON.parse(kept.written);
  const args = tool.dropsEmptyTexts ? withoutEmptyTexts(given, tool.parameters) : given;
  const question = isQuestionTool(tool);
  const problem =
    written === undefined
      ? 'the arguments are not one valid JSON object'
      : question
        ? undefined // the question handler normalizes and validates its own arguments
        : findMismatch(withoutOwnChecks(args, tool.checksOwnParameters), tool.parameters);
  if (problem !== undefined) {
    if (question) {
      return { ...kept, refusal: questionRefusal('Retry ask_user with one JSON object.') };
    }
    const shape = boundText(JSON.stringify(tool.parameters), MAX_SHAPE_CHARS).text;
    return {
      ...kept,
      refusal: `${name} did not run: ${problem}. Make the call again with one JSON object of this schema: ${shape}`,
    };
  }
  return { ...kept, tool, args: JSON.stringify(args), key: `${name} ${canonicalJson(args)}` };
}

function withoutOwnChecks(args: Record<string, unknown>, names: readonly string[] = []): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([name]) => !names.includes(name)));
}

function withoutEmptyTexts(
  args: Record<string, unknown>,
  { properties = {}, required = [] }: ObjectSchema
): Record<string, unknown> {
  const isLeftOut = ([name, value]: [string, unknown]) =>
    value === '' && Object.hasOwn(properties, name) && !required.includes(name);
  return Object.fromEntries(Object.entries(args).filter((entry) => !isLeftOut(entry)));
}

/**
 * Writes the arguments again, so that what is shown and kept is exactly what runs. With a key used twice, for example,
 * only the value that counts remains.
 */
function readArguments(text: string): string | undefined {
  try {
    const args: unknown = JSON.parse(text, (_, value) => {
      if (value === Infinity || value === -Infinity) {
        throw new RangeError('a number is too large');
      }
      return value;
    });
    return isObject(args) ? JSON.stringify(args) : undefined;
  } catch {
    return undefined;
  }
}

const CALL_KEYS = ['type', 'id', 'name', 'arguments', 'parameters'];
/** Keys of a tool call envelope that a call object does not have. */
const ENVELOPE_KEYS = ['function', 'index'];
/** What can come before a call that the model wrote: a tag with the name of the tool, or a mark of the call. */
const CALL_MARKS = ['<function=', '<tool_call>', '[TOOL_CALLS]'];

/**
 * Finds a call that the model wrote as text, because its server does not translate calls. The whole message has to be
 * the call, bare or in one fenced block. The question handler checks its own argument fields after this step.
 * An answer that only quotes a call is text. A message that starts as a question is a question also when it is cut or
 * its arguments are no JSON object, so that the refusal asks the model again and the markup is not shown.
 */
export function readTextCall(message: string, tools: CheckableTool[]): CallText | undefined {
  const trimmed = message.trim();
  const text = (/^```\w*\s([\s\S]*)```$/.exec(trimmed)?.[1] ?? trimmed).trim();
  const named = /^<function=([\w-]+)>([\s\S]*)<\/function>$/.exec(text);
  const call = named
    ? { name: named[1], arguments: named[2] }
    : readCallObject(/^<tool_call>([\s\S]*)<\/tool_call>$/.exec(text)?.[1] ?? text.replace(/^\[TOOL_CALLS\]/, ''));
  if (call && 'tool' in checkCall(call, tools)) {
    return call;
  }
  // Trailing prose breaks the whole-message rule. Retry a leading question instead of executing a quoted example.
  const start = call ?? messageStart(message);
  const isQuestion =
    typeof start === 'object' && tools.some((tool) => tool.name === start.name && isQuestionTool(tool));
  return isQuestion ? { name: start.name, arguments: call?.arguments ?? '' } : undefined;
}

/** How a message starts that is still being written: as a call of the named tool, maybe as a call, or as text. */
export type CallStart = { name: string } | 'maybe' | 'text';

// Bound the draft scan after whitespace and wrappers. The completed reader checks the whole message.
export function readCallStart(message: string): CallStart {
  return messageStart(message, 4096);
}

function messageStart(message: string, limit?: number): CallStart {
  let text = message.trimStart();
  const fence = /^```\w{0,32}\s/.exec(text);
  if (fence) {
    text = text.slice(fence[0].length).trimStart();
  } else if (/^`{1,3}\w{0,32}$/.test(text)) {
    return 'maybe';
  }
  const mark = CALL_MARKS.find((candidate) => candidate !== '<function=' && text.startsWith(candidate));
  if (mark) {
    text = text.slice(mark.length).trimStart();
  }
  text = text.slice(0, limit);
  if (CALL_MARKS.some((candidate) => candidate.startsWith(text))) {
    return 'maybe';
  }
  const tag = /^<function=([\w-]*)(>?)/.exec(text);
  if (tag) {
    return tag[2] ? { name: tag[1] } : tag[0] === text ? 'maybe' : 'text';
  }
  return startOfCallObject(text);
}

interface OpenValue {
  isArray: boolean;
  /** An object that readCallObject reads as the call. */
  isCall: boolean;
  /** An object that can hold the call in its key `function`, as readCallObject reads it, whatever other keys it has. */
  isOuter: boolean;
  /** An outer object with `"type": "function"`, which can have keys of any name. */
  isTyped?: boolean;
  key?: string;
  expectsKey: boolean;
}

/** The tool of a call object that is still being written, by the keys that readCallObject takes. */
function startOfCallObject(text: string): CallStart {
  const open: OpenValue[] = [];
  // An outer name is provisional. A later function object supplies the name of an enveloped call.
  let start: CallStart = 'maybe';
  let nested: string | undefined;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    const parent = open.at(-1);
    if (/\s/.test(char) || char === ':') {
      continue;
    }
    if (!parent) {
      if (char !== '{' && char !== '[') {
        return 'text';
      }
      open.push({ isArray: char === '[', isCall: char === '{', isOuter: true, expectsKey: char === '{' });
      continue;
    }
    // an array at the root holds the call object, and an object first has a key
    const holdsCall = parent.isArray && open.length === 1;
    // readCallObject takes a list with one call only
    if ((holdsCall && !'{]'.includes(char)) || (parent.expectsKey && !'"}'.includes(char))) {
      return 'text';
    }
    if (char === ',') {
      parent.expectsKey = !parent.isArray;
    } else if (char === '}' || char === ']') {
      open.pop();
      if (parent.isOuter && parent.isCall && typeof start === 'object') {
        return start;
      }
      if (open.length === 0) {
        return start === 'maybe' ? 'text' : start;
      }
    } else if (char === '{' || char === '[') {
      const isCall = char === '{' && (holdsCall || (parent.isOuter && parent.key === 'function'));
      if (isCall && !holdsCall) {
        // A later type can confirm a call. In untyped JSON a nested "function" object can therefore hide
        // text that was already on screen until the rest of the object arrives.
        start = 'maybe';
      }
      open.push({ isArray: char === '[', isCall, isOuter: holdsCall, expectsKey: char === '{' });
    } else if (char === '"') {
      const end = endOfString(text, at);
      const keys = parent.isOuter ? [...CALL_KEYS, ...ENVELOPE_KEYS] : CALL_KEYS;
      // the keys of a call, and of an envelope until its type is known; then any key
      const checked = (parent.isCall || parent.isOuter) && !parent.isTyped;
      if (end < 0) {
        const typed = text.slice(at + 1);
        if (checked && parent.expectsKey && !keys.some((key) => key.startsWith(typed))) {
          return 'text';
        }
        break;
      }
      const value = readString(text.slice(at, end + 1));
      if (parent.expectsKey) {
        parent.key = value;
        parent.expectsKey = false;
        if (checked && !keys.includes(value ?? '')) {
          if (!parent.isOuter) {
            return 'text';
          }
          // Stream ordinary JSON, but keep scanning for a later envelope after metadata of any name.
          start = 'text';
        }
        if (!CALL_KEYS.includes(value ?? '')) {
          // a key of its own, such as an index: the object can only hold the call
          parent.isCall = false;
        }
      } else if (parent.isCall && parent.key === 'name') {
        if (value === undefined) {
          return 'text';
        }
        if (parent.isOuter) {
          start = { name: value };
        } else if (open.at(-2)?.isTyped) {
          return { name: value };
        } else {
          // A later type can identify this as an envelope. Without it the nested object is ordinary JSON.
          nested = value;
        }
      } else if (parent.isOuter && (parent.key === 'function' || (parent.key === 'type' && value !== 'function'))) {
        // no envelope: it is of another type, or what it holds is no object
        parent.isOuter = false;
        if (!parent.isCall) {
          return 'text';
        }
      } else if (parent.isOuter && parent.key === 'type') {
        if (nested !== undefined) {
          return { name: nested };
        }
        parent.isTyped = true;
        if (start === 'text') {
          start = 'maybe';
        }
      }
      at = end;
    }
  }
  return open.some((value) => value.isTyped) ? 'maybe' : start;
}

/** The position of the quote that ends the string which starts at a position, or -1 while it is open. */
function endOfString(text: string, start: number): number {
  for (let at = start + 1; at < text.length; at++) {
    if (text[at] === '\\') {
      at++;
    } else if (text[at] === '"') {
      return at;
    }
  }
  return -1;
}

function readString(written: string): string | undefined {
  try {
    return JSON.parse(written);
  } catch {
    return undefined;
  }
}

function readCallObject(text: string): CallText | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (Array.isArray(value) && value.length === 1) {
    [value] = value;
  }
  if (isObject(value) && value.type === 'function' && isObject(value.function)) {
    value = value.function;
  }
  if (!isObject(value) || !Object.keys(value).every((key) => CALL_KEYS.includes(key))) {
    return undefined;
  }
  const { name, arguments: args = value.parameters } = value;
  if (typeof name !== 'string' || (!isObject(args) && typeof args !== 'string')) {
    return undefined;
  }
  return { name, arguments: isObject(args) ? JSON.stringify(args) : args };
}
