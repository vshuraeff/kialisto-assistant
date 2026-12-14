const CONTEXT_LINES = 3;
/** Most edits that are searched for the shortest diff. Above it the changed middle is shown as replaced as a whole. */
const MAX_EDITS = 1500;

/** A unified diff of two texts given as lines. Applied to `before` it always gives `after`. Empty when they are equal. */
export function unifiedDiff(before: readonly string[], after: readonly string[], maxEdits = MAX_EDITS): string {
  const lines = diffLines(before, after, maxEdits);
  const groups: Array<{ start: number; end: number }> = [];
  lines.forEach((line, index) => {
    if (line.startsWith(' ')) {
      return;
    }
    const last = groups.at(-1);
    if (last && index - last.end <= 2 * CONTEXT_LINES) {
      last.end = index;
    } else {
      groups.push({ start: index, end: index });
    }
  });

  const output: string[][] = [];
  let [oldLine, newLine, position] = [1, 1, 0];
  for (const { start, end } of groups) {
    const from = Math.max(0, start - CONTEXT_LINES);
    const hunk = lines.slice(from, end + 1 + CONTEXT_LINES);
    const removed = hunk.filter((line) => !line.startsWith('+')).length;
    const added = hunk.filter((line) => !line.startsWith('-')).length;
    oldLine += from - position;
    newLine += from - position;
    output.push([`@@ -${range(oldLine, removed)} +${range(newLine, added)} @@`], hunk);
    oldLine += removed;
    newLine += added;
    position = from + hunk.length;
  }
  return output.flat().join('\n');
}

/** An empty side names the line before it. */
function range(line: number, count: number): string {
  return `${count === 0 ? line - 1 : line},${count}`;
}

/** Every line of both texts, marked with a blank, - or +. */
function diffLines(before: readonly string[], after: readonly string[], maxEdits: number): string[] {
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) {
    head++;
  }
  let tail = 0;
  while (tail < shorter - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) {
    tail++;
  }
  const a = before.slice(head, before.length - tail);
  const b = after.slice(head, after.length - tail);
  return [
    ...before.slice(0, head).map((line) => ` ${line}`),
    ...(shortestEdit(a, b, maxEdits) ?? [...a.map((line) => `-${line}`), ...b.map((line) => `+${line}`)]),
    ...before.slice(before.length - tail).map((line) => ` ${line}`),
  ];
}

/**
 * The greedy algorithm of Myers (1986). It keeps the furthest x on each diagonal x - y, for a growing number of edits.
 * Undefined when the texts need more than `maxEdits`.
 */
function shortestEdit(a: readonly string[], b: readonly string[], maxEdits: number): string[] | undefined {
  const limit = Math.min(maxEdits, a.length + b.length);
  const center = limit + 1;
  const furthest = new Int32Array(2 * limit + 3);
  const history: Int32Array[] = [];
  for (let edits = 0; edits <= limit; edits++) {
    history.push(furthest.slice(center - edits - 1, center + edits + 2));
    for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
      const [left, right] = [furthest[center + diagonal - 1], furthest[center + diagonal + 1]];
      let x = isInsertion(diagonal, edits, left, right) ? right : left + 1;
      while (x < a.length && x - diagonal < b.length && a[x] === b[x - diagonal]) {
        x++;
      }
      furthest[center + diagonal] = x;
      if (x >= a.length && x - diagonal >= b.length) {
        return walkBack(a, b, history);
      }
    }
  }
  return undefined;
}

function isInsertion(diagonal: number, edits: number, left: number, right: number): boolean {
  return diagonal === -edits || (diagonal !== edits && left < right);
}

function walkBack(a: readonly string[], b: readonly string[], history: Int32Array[]): string[] {
  const lines: string[] = [];
  let [x, y] = [a.length, b.length];
  for (let edits = history.length - 1; edits >= 0; edits--) {
    const center = edits + 1;
    const diagonal = x - y;
    const [left, right] = [history[edits][center + diagonal - 1], history[edits][center + diagonal + 1]];
    const inserts = isInsertion(diagonal, edits, left, right);
    const start = edits === 0 ? 0 : inserts ? right : left + 1;
    while (x > start) {
      lines.push(` ${a[--x]}`);
      y--;
    }
    if (edits > 0) {
      lines.push(inserts ? `+${b[--y]}` : `-${a[--x]}`);
    }
  }
  return lines.reverse();
}
