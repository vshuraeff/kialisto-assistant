import { expect, test } from 'bun:test';
import type { ToolCallDelta } from './chat';
import { isObject } from './parse';
import { ChatTurnAccumulator } from './stream';

function assemble(pieces: ToolCallDelta[]) {
  const accumulator = new ChatTurnAccumulator('call');
  for (const piece of pieces) {
    accumulator.add({ choices: [{ index: 0, delta: { tool_calls: [piece] }, finish_reason: null }] });
  }
  return accumulator.snapshot().toolCalls.map(({ id, function: fn }) => ({ id, ...fn }));
}

test.each(['', '{"expr":'])('a late ID without an index binds to the pending call (%j)', (first) => {
  expect(
    assemble([
      { index: 0, function: { name: 'find', arguments: first } },
      { id: 'a', function: { name: 'find', arguments: first ? '"up"}' : '{}' } },
    ])
  ).toEqual([{ id: 'a', name: 'find', arguments: first ? '{"expr":"up"}' : '{}' }]);
});

test.each([
  ['stop', '{}'],
  ['length', ''],
])('interleaved calls, one without arguments, after finish_reason %s', (finish_reason, missing) => {
  const accumulator = new ChatTurnAccumulator('call');
  const pieces: ToolCallDelta[] = [
    { index: 0, id: 'a', function: { name: 'find' } },
    { index: 1, id: 'b', function: { name: 'find', arguments: '{"expr":' } },
    { index: 2, id: 'c', function: { name: 'list_metrics', arguments: '{}' } },
    { index: 1, function: { arguments: '"up"}' } },
  ];
  pieces.forEach((piece) =>
    accumulator.add({ choices: [{ index: 0, delta: { tool_calls: [piece] }, finish_reason: null }] })
  );
  accumulator.add({ choices: [{ index: 0, delta: {}, finish_reason }] });
  expect(accumulator.snapshot().toolCalls.map(({ function: fn }) => fn.arguments)).toEqual([
    missing,
    '{"expr":"up"}',
    '{}',
  ]);
});

test.each([undefined, 'find'])('a known ID absorbs a complete arguments replay (name %j)', (name) => {
  const args = '{"expr":"up"}';
  expect(
    assemble([
      { index: 0, id: 'a', function: { name: 'find', arguments: args } },
      { index: 0, id: 'b', function: { name: 'list_metrics', arguments: '{}' } },
      { index: 1, id: 'a', function: { name, arguments: args } },
    ])
  ).toEqual([
    { id: 'a', name: 'find', arguments: args },
    { id: 'b', name: 'list_metrics', arguments: '{}' },
  ]);
});

test('a known ID keeps different arguments after a complete object, so that the call is invalid', () => {
  expect(
    assemble([
      { index: 0, id: 'a', function: { name: 'find', arguments: '{"expr":"up"}' } },
      { index: 0, id: 'a', function: { name: 'find', arguments: '{"expr":"down"}' } },
    ])
  ).toEqual([{ id: 'a', name: 'find', arguments: '{"expr":"up"}{"expr":"down"}' }]);
});

test('arguments can arrive before a name, with a repeat and a late ID', () => {
  const args = '{"expr":"up"}';
  expect(
    assemble([
      { index: 0, function: { arguments: args } },
      { function: { arguments: args } },
      { id: 'a', function: { name: 'find' } },
    ])
  ).toEqual([{ id: 'a', name: 'find', arguments: args }]);
});

test('different calls with the same arguments stay distinct when their IDs differ', () => {
  const fn = { name: 'find', arguments: '{}' };
  expect(
    assemble([
      { index: 0, id: 'a', function: fn },
      { index: 0, id: 'b', function: fn },
    ])
  ).toEqual([
    { id: 'a', ...fn },
    { id: 'b', ...fn },
  ]);
});

test('ambiguous anonymous text after a complete object invalidates the call', () => {
  expect(
    assemble([{ function: { name: 'find', arguments: '{}' } }, { function: { arguments: '{"other":1}' } }])
  ).toEqual([{ id: 'call_0', name: 'find', arguments: '{}{"other":1}' }]);
});

const calls = [
  { name: 'find', arguments: '{}' },
  { name: 'find', arguments: '{"a":1}' },
  { name: 'find', arguments: '{"a":{"b":2}}' },
  { name: 'list_metrics', arguments: '{"a":1}' },
  { name: 'list_metrics', arguments: '{}' },
];
const timings = ['none', 'first', 'all', 'late'] as const;
const names = ['once', 'repeat', 'split', 'grow'] as const;
const splits = ['whole', 'cut', 'emptyFirst', 'emptyLast'] as const;

interface Style {
  index: (typeof timings)[number];
  id: (typeof timings)[number];
  name: (typeof names)[number];
  args: (typeof splits)[number];
  shared: boolean;
}

function render({ name, arguments: args }: (typeof calls)[number], position: number, style: Style): ToolCallDelta[] {
  const pieces = {
    whole: [args],
    cut: [args.slice(0, 1), args.slice(1, -1), args.slice(-1)].filter(Boolean),
    emptyFirst: ['', args],
    emptyLast: [args, ''],
  }[style.args];
  if ((style.name === 'split' || style.name === 'grow') && style.args !== 'emptyFirst') {
    pieces.unshift('');
  }
  const half = Math.ceil(name.length / 2);
  const sent = (when: Style['index'], i: number) =>
    when === 'all' || (when === 'first' && i === 0) || (when === 'late' && i > 0);
  return pieces.map((text, i) => ({
    ...(sent(style.index, i) && { index: style.shared ? 0 : position }),
    ...(sent(style.id, i) && { id: `id${position}` }),
    function: {
      arguments: text,
      ...(((style.name === 'once' && i === 0) || style.name === 'repeat') && { name }),
      ...((style.name === 'split' || style.name === 'grow') && i === 0 && { name: name.slice(0, half) }),
      ...(style.name === 'split' && i === 1 && { name: name.slice(half) }),
      ...(style.name === 'grow' && i === 1 && { name }),
    },
  }));
}

function isCallable(name: string, args: string) {
  try {
    return calls.some((call) => call.name === name) && isObject(JSON.parse(args));
  } catch {
    return false;
  }
}

test('assembles enumerated server styles and accounts for ambiguous output', () => {
  const styles: Style[] = timings.flatMap((index) =>
    timings.flatMap((id) =>
      names.flatMap((name) =>
        splits.flatMap((args) => [false, true].map((shared) => ({ index, id, name, args, shared })))
      )
    )
  );
  const sequences = [...calls.map((call) => [call]), ...calls.flatMap((a) => calls.map((b) => [a, b]))];
  const one = { exact: 0, refused: 0, wrong: 0 };
  const two = { exact: 0, refused: 0, wrong: 0 };
  const wrongStyles = new Set<string>();
  const unambiguousFailures = new Set<string>();
  let unambiguousCount = 0;
  for (const sequence of sequences) {
    const want = sequence.map((fn) => JSON.stringify(fn));
    for (const style of styles) {
      const { index, id, name, args, shared } = style;
      if (shared && (index === 'none' || sequence.length === 1)) {
        continue;
      }
      const description = `index ${index}${shared ? ' shared' : ''}, id ${id}, name ${name}, args ${args}`;
      const tally = sequence.length === 1 ? one : two;
      const pieces = sequence.map((fn, i) => render(fn, i, style));
      const result = assemble(pieces.flat());
      const got = result.map(({ name, arguments: args }) => JSON.stringify({ name, arguments: args }));
      const exact = got.length === want.length && got.every((call, i) => call === want[i]);
      if (
        sequence.length === 1 ||
        pieces.flat().every((piece) => piece.id !== undefined || (!shared && piece.index !== undefined))
      ) {
        unambiguousCount++;
        if (!exact || !result.every(({ id }, i) => id === (pieces[i].find((piece) => piece.id)?.id ?? `call_${i}`))) {
          unambiguousFailures.add(description);
        }
      }
      if (exact) {
        tally.exact++;
        continue;
      }
      const remaining = [...want];
      const wrong = result.some(({ name, arguments: args }, i) => {
        if (!isCallable(name, args)) {
          return false;
        }
        const match = remaining.indexOf(got[i]);
        if (match < 0) {
          return true;
        }
        remaining.splice(match, 1);
        return false;
      });
      tally[wrong ? 'wrong' : 'refused']++;
      if (wrong) {
        wrongStyles.add(description);
      }
    }
  }
  expect([...unambiguousFailures]).toEqual([]);
  expect(unambiguousCount).toBe(6380);
  expect({ one, two }).toEqual({
    one: { exact: 1280, refused: 0, wrong: 0 },
    two: { exact: 9980, refused: 1085, wrong: 135 },
  });
  expect([...wrongStyles].sort()).toEqual([
    'index all shared, id late, name repeat, args emptyLast',
    'index first shared, id late, name repeat, args emptyLast',
    'index late shared, id first, name once, args emptyFirst',
    'index late shared, id first, name repeat, args emptyFirst',
    'index late shared, id first, name repeat, args emptyLast',
    'index late shared, id late, name once, args emptyFirst',
    'index late shared, id late, name repeat, args emptyFirst',
    'index late shared, id late, name repeat, args emptyLast',
    'index late shared, id none, name once, args emptyFirst',
    'index late shared, id none, name repeat, args emptyFirst',
    'index late shared, id none, name repeat, args emptyLast',
    'index late, id late, name repeat, args emptyLast',
    'index late, id none, name repeat, args emptyLast',
    'index none, id late, name repeat, args emptyLast',
  ]);
});
