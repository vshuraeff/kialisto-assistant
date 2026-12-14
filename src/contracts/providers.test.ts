import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  ChatStreamDecoder,
  ChatTurnAccumulator,
  ContractError,
  MAX_STREAM_EVENT_SIZE,
  parseChatMessage,
  parseConversation,
  parseProviderList,
  PROVIDER_IDS,
  type ChatTurn,
  type StreamEvent,
} from './index';

test('the providers come in the order of the settings', () => {
  expect(PROVIDER_IDS).toEqual(['anthropic', 'openai', 'openrouter', 'ollama-cloud', 'ollama-local', 'custom']);
});

test('GET /v1/providers is read without unknown fields', () => {
  const body = {
    defaultProvider: 'anthropic',
    providers: [
      {
        id: 'anthropic',
        label: 'Claude API (Anthropic)',
        ready: true,
        keySet: true,
        defaultModel: 'm',
        contextTokens: 200000,
      },
      {
        id: 'custom',
        label: 'Custom OpenAI-compatible',
        ready: false,
        problem: { code: 'not_configured', message: 'Enter a URL.' },
        keySet: false,
        url: 'https://must-not-leak.example',
      },
    ],
  };
  expect(parseProviderList(body)).toEqual<unknown>({
    defaultProvider: 'anthropic',
    providers: [
      body.providers[0],
      {
        id: 'custom',
        label: 'Custom OpenAI-compatible',
        ready: false,
        problem: { code: 'not_configured', message: 'Enter a URL.' },
        keySet: false,
      },
    ],
  });
  expect(() =>
    parseProviderList({ defaultProvider: 'x', providers: [{ id: 'x', label: 'X', ready: 'yes', keySet: false }] })
  ).toThrow(ContractError);
});

test('an assistant message keeps its provider state, also in a stored conversation', () => {
  const message = { role: 'assistant', content: 'a', providerState: 'opaque' };
  expect(parseChatMessage(message)).toEqual<typeof message>(message);
  expect(() => parseChatMessage({ ...message, providerState: 3 })).toThrow(ContractError);
  const time = '2026-01-01T00:00:00Z';
  const record = {
    id: 'c',
    scope: 'user',
    version: 1,
    createdAt: time,
    updatedAt: time,
    title: 'T',
    mode: 'chat',
    entries: [{ id: 'e', createdAt: time, message, provider: 'anthropic', model: 'm' }],
  };
  expect(parseConversation(record)).toEqual<typeof record>(record);
});

function decode(text: string): StreamEvent[] {
  const decoder = new ChatStreamDecoder();
  return [...decoder.push(text), ...decoder.finish()];
}

test('the final frame of an answer can carry the provider state, with or without choices', () => {
  const frames = [
    { choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], providerState: 'first' },
    { providerState: 'last' },
  ];
  const events = decode([...frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`), 'data: [DONE]\n\n'].join(''));
  expect(events).toEqual<unknown>([
    { type: 'chunk', chunk: frames[0] },
    { type: 'chunk', chunk: frames[1] },
    { type: 'chunk', chunk: { choices: [], providerState: 'last' } },
    { type: 'done' },
  ]);
  const accumulator = new ChatTurnAccumulator('call');
  events.forEach((event) => event.type === 'chunk' && accumulator.add(event.chunk));
  expect(accumulator.snapshot()).toMatchObject({ content: 'hi', finishReason: 'stop', providerState: 'last' });
});

test('a provider state that is not text is no state', () => {
  expect(decode(`data: ${JSON.stringify({ providerState: 7 })}\n\n`)).toEqual([
    { type: 'malformed', reason: 'invalid_shape' },
  ]);
  const accumulator = new ChatTurnAccumulator('call');
  accumulator.add({ choices: [] });
  expect(accumulator.snapshot()).not.toHaveProperty('providerState');
});

test('the Responses adapter produces an ordinary browser tool turn with opaque state', () => {
  const wire = readFileSync(join(__dirname, '../../testdata/contract/responses-stream.sse'), 'utf8');
  const events = decode(wire);
  const accumulator = new ChatTurnAccumulator('call');
  for (const event of events) {
    if (event.type === 'chunk') {
      accumulator.add(event.chunk);
    }
  }
  expect(events.at(-1)).toEqual({ type: 'done' });
  const turn = accumulator.snapshot();
  expect(turn).toMatchObject({
    content: 'Checking.\n\nLooking up latency.',
    reasoning: 'Choosing a tool.',
    finishReason: 'tool_calls',
    toolCalls: [
      { id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: '{"query":"latency"}' } },
    ],
  });
  expect(
    parseChatMessage({
      role: 'assistant',
      content: turn.content,
      tool_calls: turn.toolCalls,
      providerState: turn.providerState,
    })
  ).toMatchObject({
    providerState: expect.stringContaining('Z0FBQUFBX1Qt_YQ=='),
  });
});

interface StateFixture {
  frames: Array<{ name: string; providerState: string; wire: string }>;
  limit: { before: string; repeat: string; times: number; after: string };
  stream: { chunks: string[]; events: StreamEvent[]; turn: ChatTurn };
}

const stateFixture: StateFixture = JSON.parse(
  readFileSync(join(__dirname, '../../testdata/contract/stream-state.json'), 'utf8')
);

describe('the provider state frames of the backend', () => {
  test.each(stateFixture.frames)('$name', ({ providerState, wire }) => {
    expect(decode(wire)).toEqual([{ type: 'chunk', chunk: { choices: [], providerState } }]);
  });

  test('a frame at the size limit is read whole', () => {
    const { before, repeat, times, after } = stateFixture.limit;
    const state = before + repeat.repeat(times) + after;
    const line = `data: ${JSON.stringify({ providerState: state })}`;
    expect(Buffer.byteLength(line)).toBe(MAX_STREAM_EVENT_SIZE);
    const [event, ...rest] = decode(`${line}\n\n`);
    expect(rest).toEqual([]);
    expect(event?.type === 'chunk' && event.chunk.providerState === state).toBe(true);
  });

  test('the state of a stream goes to its turn', () => {
    const { chunks, events, turn } = stateFixture.stream;
    expect(decode(chunks.join(''))).toEqual(events);
    const accumulator = new ChatTurnAccumulator('call');
    events.forEach((event) => event.type === 'chunk' && accumulator.add(event.chunk));
    expect(accumulator.snapshot()).toEqual(turn);
  });
});
