import { expect, test } from 'bun:test';
import type { StoredDashboard } from './access';
import { ChangeMemory } from './changeMemory';

const change = (uid: string, message = '', generation = 2) => ({
  saved: { uid, objectUid: 'o', resourceVersion: '1', generation },
  message,
  savedAt: 0,
});

test('the last change of each dashboard, until it is forgotten', () => {
  const memory = new ChangeMemory();
  const before = { uid: 'a' } as StoredDashboard;
  memory.remember(change('a'));
  memory.remember({ ...change('a', '', 3), before });
  memory.remember(change('b'));
  expect(memory.find('a')).toEqual({ ...change('a', '', 3), before });
  memory.forget('a');
  expect([memory.find('a'), memory.find('b')?.saved.uid]).toEqual([undefined, 'b']);
});

test('at most 20 dashboards, and the one that was saved last stays the longest', () => {
  const memory = new ChangeMemory();
  Array.from({ length: 20 }, (_, index) => memory.remember(change(`d${index}`)));
  memory.remember(change('d0', '', 3));
  memory.remember(change('new'));
  expect(['d0', 'd1', 'd2', 'new'].map((uid) => memory.find(uid) !== undefined)).toEqual([true, false, true, true]);
});

test('at most 10 million characters, also when one change alone is larger', () => {
  const memory = new ChangeMemory();
  const large = 'x'.repeat(4_000_000);
  ['a', 'b', 'c'].forEach((uid) => memory.remember(change(uid, large)));
  expect(['a', 'b', 'c'].map((uid) => memory.find(uid) !== undefined)).toEqual([false, true, true]);
  memory.remember(change('huge', large.repeat(3)));
  expect(['b', 'c', 'huge'].map((uid) => memory.find(uid))).toEqual([undefined, undefined, undefined]);
});
