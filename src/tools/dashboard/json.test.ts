import { expect, test } from 'bun:test';
import { readDashboard } from './document';
import { getIn, omit, removeIn, setIn } from './json';
import { v2Sample } from './testDashboards';

const data = JSON.parse('{"a": {"__proto__": {"x": 1}, "b": [1, 2]}, "constructor": 3}');
const text = (value: unknown) => JSON.stringify(value);

test('names such as __proto__ are data', () => {
  expect(getIn({}, ['__proto__'])).toBeUndefined();
  expect(getIn({}, ['toString'])).toBeUndefined();
  expect(getIn(data, ['a', '__proto__', 'x'])).toBe(1);
  expect(text(setIn(data, ['a', '__proto__', 'x'], 2))).toBe('{"a":{"__proto__":{"x":2},"b":[1,2]},"constructor":3}');
  expect(text(setIn(data, ['a', 'b', 0], 5))).toBe('{"a":{"__proto__":{"x":1},"b":[5,2]},"constructor":3}');
  expect(text(removeIn(data, ['a', 'b']))).toBe('{"a":{"__proto__":{"x":1}},"constructor":3}');
  expect(text(removeIn(data, ['a', '__proto__']))).toBe('{"a":{"b":[1,2]},"constructor":3}');
  expect(text(omit(data.a, ['b']))).toBe('{"__proto__":{"x":1}}');
  expect(({} as Record<string, unknown>).x).toBeUndefined();
});

test('a layout that names a missing element __proto__ shows no panel for it', () => {
  const element = { kind: 'ElementReference' as const, name: '__proto__' };
  const item = { kind: 'GridLayoutItem' as const, spec: { x: 0, y: 0, width: 1, height: 1, element } };
  const { panels } = readDashboard(v2Sample({ kind: 'GridLayout', spec: { items: [item] } }));
  expect(panels.map(({ title }) => title)).toEqual(['Requests', 'CPU', 'Shared']);
});
