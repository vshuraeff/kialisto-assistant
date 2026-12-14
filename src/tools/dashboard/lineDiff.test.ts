import { expect, test } from 'bun:test';
import { unifiedDiff } from './lineDiff';
import { applyPatch, randomSource } from './testDashboards';

const lines = (text: string) => (text === '' ? [] : text.split(' '));

test.each([
  ['a b c', 'a b c', ''],
  ['', '', ''],
  ['', 'a b', '@@ -0,0 +1,2 @@\n+a\n+b'],
  ['a b', '', '@@ -1,2 +0,0 @@\n-a\n-b'],
  ['a b c', 'a x c', '@@ -1,3 +1,3 @@\n a\n-b\n+x\n c'],
  [
    '1 2 3 4 5 6 7 8 9 10 11 12 13',
    '1 2 3 4 x 5 6 7 8 9 10 11 12 13 y',
    '@@ -2,6 +2,7 @@\n 2\n 3\n 4\n+x\n 5\n 6\n 7\n@@ -11,3 +12,4 @@\n 11\n 12\n 13\n+y',
  ],
])('from "%s" to "%s"', (before, after, expected) => {
  expect(unifiedDiff(lines(before), lines(after))).toBe(expected);
});

test('the diff is shortest, and complete also when it has to be coarse', () => {
  const random = randomSource(11);
  const list = () => Array.from({ length: random(30) }, () => 'abcd'[random(4)]);
  for (let round = 0; round < 500; round++) {
    const [before, after] = [list(), list()];
    const fine = unifiedDiff(before, after);
    expect(applyPatch(before, fine)).toEqual(after);
    expect(fine.split('\n').filter((line) => /^[+-]/.test(line))).toHaveLength(
      before.length + after.length - 2 * longestCommon(before, after)
    );
    expect(applyPatch(before, unifiedDiff(before, after, random(4)))).toEqual(after);
  }
});

test('two very large texts with nothing in common do not take long', () => {
  const [before, after] = ['a', 'b'].map((name) => Array.from({ length: 60_000 }, (_, i) => `${name}${i}`));
  const start = Date.now();
  const diff = unifiedDiff(before, after);
  expect(Date.now() - start).toBeLessThan(5000);
  expect(diff).toBe(
    ['@@ -1,60000 +1,60000 @@', ...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)].join('\n')
  );
});

function longestCommon(a: string[], b: string[]): number {
  let row = new Array<number>(b.length + 1).fill(0);
  for (const item of a) {
    const next = [0];
    b.forEach((other, i) => next.push(item === other ? row[i] + 1 : Math.max(row[i + 1], next[i])));
    row = next;
  }
  return row[b.length];
}
