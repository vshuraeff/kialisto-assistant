import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  ChatStreamDecoder,
  ChatTurnAccumulator,
  MAX_STREAM_EVENT_SIZE,
  type ChatTurn,
  type StreamEvent,
} from './index';

interface StreamCase {
  name: string;
  chunks?: string[];
  chunksBase64?: string[];
  events: StreamEvent[];
  turn?: ChatTurn;
}

interface LimitCase {
  name: string;
  before: string;
  repeat: string;
  times: number;
  after: string;
  fits: boolean;
}

function readFixture(name: string) {
  return JSON.parse(readFileSync(join(__dirname, '../../testdata/contract', name), 'utf8'));
}

const cases: StreamCase[] = readFixture('streams.json');
const limits: { maxEventSize: number; cases: LimitCase[] } = readFixture('stream-limits.json');

function decode(chunks: Array<string | Uint8Array>): StreamEvent[] {
  const decoder = new ChatStreamDecoder();
  return [...chunks.flatMap((chunk) => decoder.push(chunk)), ...decoder.finish()];
}

describe.each(cases)('$name', ({ chunks = [], chunksBase64 = [], events, turn }) => {
  const bytes = [
    ...chunks.map((chunk) => Buffer.from(chunk)),
    ...chunksBase64.map((chunk) => Buffer.from(chunk, 'base64')),
  ];

  test('decodes', () => {
    expect(decode(bytes)).toEqual(events);
  });

  test('decodes the same from text', () => {
    expect(decode([Buffer.concat(bytes).toString()])).toEqual(events);
  });

  test('decodes the same when cut at every byte', () => {
    expect(decode(Array.from(Buffer.concat(bytes), (byte) => Uint8Array.of(byte)))).toEqual(events);
  });

  if (turn) {
    test('builds the turn', () => {
      const accumulator = new ChatTurnAccumulator('call');
      for (const event of decode(bytes)) {
        if (event.type === 'chunk') {
          accumulator.add(event.chunk);
        }
      }
      expect(accumulator.snapshot()).toEqual(turn);
    });
  }
});

test('keeps a nonzero choice index', () => {
  expect(decode(['data: {"choices":[{"index":2}]}\n\n'])).toMatchObject([
    { type: 'chunk', chunk: { choices: [{ index: 2 }] } },
  ]);
});

test('counts all data lines toward the event limit and reads the next event', () => {
  const padding = ' '.repeat(MAX_STREAM_EVENT_SIZE / 2);
  expect(decode([`data: ${padding}{"choices":\ndata: ${padding}[]}\n\ndata: [DONE]\n\n`])).toEqual([
    { type: 'malformed', reason: 'too_large' },
    { type: 'done' },
  ]);
});

test('both sides have the same size limit', () => {
  expect(MAX_STREAM_EVENT_SIZE).toBe(limits.maxEventSize);
});

test('the browser accepts the exact-limit frame from the Go encoder', () => {
  const fixture: {
    wireBefore: string;
    wireAfter: string;
    repeat: string;
    times: number;
    pad: string;
    contentPrefix: string;
    toolArguments: string;
  } = readFixture('stream-encode.json');
  const filler = fixture.repeat.repeat(fixture.times) + fixture.pad;
  const line = Buffer.from(fixture.wireBefore + filler + fixture.wireAfter);
  expect(line.length).toBe(MAX_STREAM_EVENT_SIZE);
  const [event, ...rest] = decode([line, Buffer.from('\n\n')]);
  expect(rest).toEqual([]);
  if (event?.type !== 'chunk') {
    throw new Error(`expected a decoded chunk, got ${event?.type}`);
  }
  const [choice] = event.chunk.choices;
  expect(choice.index).toBe(0);
  expect(choice.finish_reason).toBeNull();
  expect(choice.delta.content === fixture.contentPrefix + filler).toBe(true);
  expect(choice.delta.tool_calls).toEqual([{ function: { name: 'find', arguments: fixture.toolArguments } }]);
});

test('the browser reads the terminal error emitted on Go encoding overflow', () => {
  const fixture: { terminal: string } = readFixture('stream-encode.json');
  expect(decode([Buffer.from(fixture.terminal + 'data: [DONE]\n\n')])).toEqual([
    {
      type: 'error',
      error: { code: 'payload_too_large', message: 'the encoded stream event is larger than 1048576 bytes' },
    },
  ]);
});

describe.each(limits.cases)('$name', ({ before, repeat, times, after, fits }) => {
  const filler = repeat.repeat(times);
  const text = `${before}${filler}${after}\n\ndata: {"choices":[]}\n\n`;

  // an odd size that is no multiple of 3 puts most cuts inside a character, and inside a surrogate pair of the text
  const cut = <T extends string | Uint8Array>(body: T, size = 1021) =>
    Array.from({ length: Math.ceil(body.length / size) }, (_, i) => body.slice(i * size, (i + 1) * size) as T);

  test.each<[string, () => Array<string | Uint8Array>]>([
    ['bytes cut inside characters', () => cut(new Uint8Array(Buffer.from(text)))],
    ['text', () => [text]],
    ['text cut inside characters', () => cut(text)],
  ])('%s', (_, chunks) => {
    const [long, next, ...rest] = decode(chunks());
    expect(next).toEqual({ type: 'chunk', chunk: { choices: [] } });
    expect(rest).toEqual([]);
    // the long text is compared here and not by expect, because the diff of a failure takes minutes
    const content = long.type === 'chunk' ? long.chunk.choices[0].delta.content : undefined;
    expect({
      type: long.type,
      reason: long.type === 'malformed' ? long.reason : undefined,
      hasWholeText: content?.endsWith(filler) ?? false,
    }).toEqual(
      fits
        ? { type: 'chunk', reason: undefined, hasWholeText: true }
        : { type: 'malformed', reason: 'too_large', hasWholeText: false }
    );
  });
});

test('an event is available as soon as it is complete', () => {
  const decoder = new ChatStreamDecoder();
  expect(decoder.push('data: {"choices":[]}\r\n\r')).toEqual([{ type: 'chunk', chunk: { choices: [] } }]);
  expect(decoder.push('\n')).toEqual([]);
  expect(decoder.finish()).toEqual([]);
});

test('an oversized event is skipped', () => {
  const long = 'x'.repeat(MAX_STREAM_EVENT_SIZE / 2);
  expect(decode(['data: ', long, long, '\ndata: more\n\ndata: {"choices":[]}\n\n'])).toEqual([
    { type: 'malformed', reason: 'too_large' },
    { type: 'chunk', chunk: { choices: [] } },
  ]);
});

test('a snapshot does not change later', () => {
  const accumulator = new ChatTurnAccumulator('call');
  const add = (text: string) =>
    accumulator.add({
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: text } }] }, finish_reason: null },
      ],
    });
  add('{"a"');
  const before = accumulator.snapshot();
  add(':1}');
  expect(before.toolCalls[0].function.arguments).toBe('{"a"');
  expect(accumulator.snapshot().toolCalls[0].function.arguments).toBe('{"a":1}');
});
