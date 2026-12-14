import { vi } from 'bun:test';
import {
  parseConversation,
  toolResult,
  type AssistantMode,
  type ChatMessage,
  type ChatRequest,
  type ConversationEntry,
  type PanelDisplay,
  type ReadTool,
  type StreamEvent,
  type ToolCallDelta,
  type WriteTool,
} from '../contracts';
import { createOpenSession, type SessionDependencies } from './index';
import type { SessionTool, UserQuestion } from './askUser';
import { canonicalJson } from './schema';
import type { AgentSession, ToolItem, UserInput } from './session';

// a session with scripted answers. it checks on its own what has to hold in every test: each request and each
// snapshot is valid, and a write runs only after a decision for exactly its arguments.

type Answer = StreamEvent[] | ((request: ChatRequest, signal: AbortSignal) => AsyncIterable<StreamEvent>);

export const done: StreamEvent = { type: 'done' };

export function piece(delta: {
  content?: string;
  reasoning_content?: string;
  tool_calls?: ToolCallDelta[];
}): StreamEvent {
  return { type: 'chunk', chunk: { choices: [{ index: 0, delta, finish_reason: null }] } };
}

/** Ends the answer as a server does at its length limit. */
export const cut: StreamEvent = {
  type: 'chunk',
  chunk: { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
};

export function says(content: string): StreamEvent[] {
  return [piece({ content }), done];
}

/** Arguments given as text go out as they are. */
export function calls(...made: Array<[name: string, args: object | string, id?: string]>): StreamEvent[] {
  const deltas = made.map(([name, args, id = `${name}-${index++}`], position) => ({
    index: position,
    id,
    function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  }));
  return [piece({ tool_calls: deltas }), done];
}
let index = 0;

export const question = {
  question: 'Which chart should I use?',
  options: [
    { id: 'line-internal', label: 'Line chart' },
    { id: 'bar-internal', label: 'Bar chart', hint: 'Compare totals' },
  ],
  recommended: 'bar-internal',
} satisfies UserQuestion;

export function usage(prompt: number, completion: number): StreamEvent {
  return {
    type: 'chunk',
    chunk: {
      choices: [],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
    },
  };
}

/** Gives the events, and then nothing until the turn ends. */
export function hangsAfter(...events: StreamEvent[]): Answer {
  return async function* () {
    yield* events;
    await new Promise(() => undefined);
  };
}

export interface FindArgs {
  text: string;
}
export interface RenameArgs {
  uid: string;
  title: string;
}

export function findTool(execute: ReadTool<FindArgs>['execute'] = async ({ text }) => ok(`found ${text}`)) {
  const tool: ReadTool<FindArgs> = {
    name: 'find',
    description: 'Find dashboards',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1 } },
      required: ['text'],
      additionalProperties: false,
    },
    effect: 'read',
    execute: vi.fn(execute),
  };
  return tool;
}

export function renameTool(execute: WriteTool<RenameArgs>['execute'] = async ({ title }) => ok(`renamed to ${title}`)) {
  const tool: WriteTool<RenameArgs> = {
    name: 'rename',
    description: 'Rename a dashboard',
    parameters: {
      type: 'object',
      properties: { uid: { type: 'string' }, title: { type: 'string' } },
      required: ['uid', 'title'],
    },
    effect: 'write',
    preview: vi.fn(async ({ uid, title }) => ({
      title: 'Rename dashboard',
      target: `Dashboard ${uid}`,
      changes: [{ setting: 'title', before: 'Old', after: title }],
    })),
    execute: vi.fn(execute),
  };
  return tool;
}

export function testPanel(title: string): PanelDisplay {
  return {
    kind: 'panel',
    title,
    visualization: 'timeseries',
    queries: [{ refId: 'A', datasource: { uid: 'prom', type: 'prometheus' } }],
    timeRange: { from: 'now-1h', to: 'now' },
  };
}

export function ok(text: string) {
  return toolResult(text, { maxChars: 10_000 });
}

export function input(text: string, change: Partial<UserInput> = {}): UserInput {
  return { text, mentions: [], view: { page: {}, timeRange: { from: 'now-1h', to: 'now' } }, ...change };
}

interface Options extends Partial<SessionDependencies> {
  script: Answer[];
  offered?: SessionTool[];
  contextTokens?: number;
  mode?: AssistantMode;
  entries?: ConversationEntry[];
}

export function openTestSession({
  script,
  offered = [],
  contextTokens = 100_000,
  mode = 'chat',
  entries = [],
  ...dependencies
}: Options) {
  const requests: ChatRequest[] = [];
  const problems: string[] = [];
  const approved = new Map<string, number>();
  let ids = 0;
  const prefix = `id${sessions++}`;

  const guard = (tool: SessionTool): SessionTool => {
    if (tool.effect === 'read') {
      return tool;
    }
    const { execute } = tool;
    return {
      ...tool,
      execute: (args, context) => {
        const key = JSON.stringify([tool.name, args]);
        const left = approved.get(key) ?? 0;
        if (left === 0 && !dependencies.approvalPolicy) {
          problems.push(`${key} ran without an approval`);
        }
        approved.set(key, left - 1);
        return execute(args, context);
      },
    };
  };

  const session: AgentSession = createOpenSession({
    chat: async function* (request, signal) {
      requests.push(structuredCloneJson(request));
      problems.push(...findRequestProblems(request.messages));
      const answer = script.shift();
      if (!answer) {
        throw new Error('the script has no more answers');
      }
      yield* typeof answer === 'function' ? answer(request, signal) : answer;
    },
    tools: () => offered.map(guard),
    instructions: () => '',
    limits: () => ({ contextTokens }),
    newId: () => `${prefix}-${ids++}`,
    now: () => Date.UTC(2026, 0, 1),
    ...dependencies,
  })({ mode, entries });

  session.subscribe(() => {
    const snapshot = session.getSnapshot();
    const keys = [snapshot.items, snapshot.entries].map((list) => new Set(list.map(({ id }) => id)).size);
    if (keys[0] !== snapshot.items.length || keys[1] !== snapshot.entries.length) {
      problems.push('an id is used twice');
    }
    problems.push(...findRequestProblems(snapshot.entries.map(({ message }) => message)));
    if (canonicalJson(reopen(snapshot.entries)) !== canonicalJson(snapshot.entries)) {
      problems.push('storage changes the entries');
    }
  });

  const items = () => session.getSnapshot().items;
  const tools = () => items().filter((item): item is ToolItem => item.type === 'tool');
  return {
    session,
    requests,
    problems,
    items,
    tools,
    states: () => tools().map(({ state }) => state),
    notices: () => items().flatMap((item) => (item.type === 'notice' ? [item.kind] : [])),
    /** Waits for an approval card, checks nothing else is waiting, and decides it. */
    decide: async (decision: 'approve' | 'reject') => {
      const card = await until(() => tools().find(({ state }) => state === 'awaiting-approval'));
      if (decision === 'approve') {
        const key = JSON.stringify([card.name, card.args]);
        approved.set(key, (approved.get(key) ?? 0) + 1);
      }
      session.decide(card.id, decision);
      return card;
    },
  };
}
let sessions = 0;

/** What storage gives back for these entries. */
export function reopen(entries: ConversationEntry[]): ConversationEntry[] {
  const time = '2026-01-01T00:00:00Z';
  const record = { id: 'c', scope: 'user', version: 1, createdAt: time, updatedAt: time, title: 'T', mode: 'chat' };
  return parseConversation(JSON.parse(JSON.stringify({ ...record, entries }))).entries;
}

export async function until<T>(find: () => T | undefined | false): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const found = find();
    if (found) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('the expected state did not come');
}

export function toolTexts(messages: ChatMessage[]): string[] {
  return messages.flatMap((message) => (message.role === 'tool' ? [message.content] : []));
}

function structuredCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

/** The rules of ChatMessage.validate in pkg/contract/chat.go, and what model servers refuse on top of them. */
function findRequestProblems(messages: ChatMessage[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  let open: string[] = [];
  for (const message of messages) {
    if (message.role !== 'tool' && open.length > 0) {
      problems.push(`no answer for ${open.join()}`);
      open = [];
    }
    if (message.role === 'assistant') {
      const made = message.tool_calls ?? [];
      if (message.content === null && made.length === 0) {
        problems.push('an assistant message without content and calls');
      }
      for (const { id, type, function: fn } of made) {
        if (id === '' || type !== 'function' || !/^[a-zA-Z0-9_-]{1,64}$/.test(fn.name)) {
          problems.push('a call without an id, type or valid name');
        }
        if (seen.has(id)) {
          problems.push(`call id ${id} is used twice`);
        }
        seen.add(id);
        open.push(id);
        if (!/^\{/.test(JSON.stringify(JSON.parse(fn.arguments)))) {
          problems.push('arguments are not an object');
        }
      }
    } else if (message.role === 'tool') {
      if (!open.includes(message.tool_call_id)) {
        problems.push(`an answer without a call: ${message.tool_call_id}`);
      }
      open = open.filter((id) => id !== message.tool_call_id);
    }
  }
  return open.length > 0 ? [...problems, `no answer for ${open.join()}`] : problems;
}
