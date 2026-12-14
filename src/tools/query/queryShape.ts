import { STRING } from './promqlUnit';

// a light reader of PromQL and LogQL: it splits a query into pieces and finds the parts at the top level, enough to
// tell what the series and the values of the whole query are. what it does not know counts as unknown.

interface Token {
  kind: 'word' | 'number' | 'operator' | 'open' | 'close' | 'comma' | 'other';
  text: string;
}

const MAX_CHARS = 4000;

const TOKEN = new RegExp(
  [
    String.raw`(?<space>\s+|#[^\n]*)`,
    // texts, label matchers and ranges say nothing about the shape
    String.raw`(?<other>${STRING}|\{(?:[^{}"'\`]|${STRING})*\}|\[[^\[\]]*\])`,
    String.raw`(?<number>(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\w*)`,
    String.raw`(?<word>[a-z_:][\w:.]*)`,
    String.raw`(?<operator>==|!=|<=|>=|=~|!~|\|=|\|~|[-+*/%^<>|=!])`,
    String.raw`(?<open>\()|(?<close>\))|(?<comma>,)`,
  ].join('|'),
  'iy'
);

const WORD_OPERATORS = ['and', 'or', 'unless', 'atan2'];
const MATCHING = ['on', 'ignoring', 'group_left', 'group_right'];

function tokensOf(query: string): Token[] | undefined {
  if (query.length > MAX_CHARS) {
    return undefined;
  }
  const tokens: Token[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < query.length) {
    const start = TOKEN.lastIndex;
    const groups = TOKEN.exec(query)?.groups;
    const kind = KINDS.find((name) => groups?.[name] !== undefined);
    if (kind === undefined) {
      // a character that no piece starts with, such as an open brace without its end
      TOKEN.lastIndex = start + 1;
      tokens.push({ kind: 'other', text: query.charAt(start) });
    } else if (kind !== 'space') {
      const text = groups?.[kind] ?? '';
      const isOperator = kind === 'word' && WORD_OPERATORS.includes(text.toLowerCase());
      tokens.push({ kind: isOperator ? 'operator' : kind, text: isOperator ? text.toLowerCase() : text });
    }
  }
  return tokens;
}

const KINDS = ['space', 'other', 'number', 'word', 'operator', 'open', 'close', 'comma'] as const;

/** The position of the parenthesis that closes the one at `start`, or -1. */
function closing(tokens: Token[], start: number): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    const { kind } = tokens[index] ?? {};
    depth += kind === 'open' ? 1 : kind === 'close' ? -1 : 0;
    if (depth === 0) {
      return index;
    }
  }
  return -1;
}

type Node =
  | { kind: 'number'; value: number }
  | { kind: 'call'; name: string; grouping?: { isBy: boolean; labels: string[] | undefined }; args: Token[][] }
  | { kind: 'binary'; operators: string[]; hasMatching: boolean; hasBool: boolean; operands: Token[][] }
  // a unary minus before anything but a number: the same series, with the opposite values
  | { kind: 'negated'; inner: Node }
  | { kind: 'unknown' };

/** Splits at the commas of the top level. */
function split(tokens: Token[]): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    depth += token.kind === 'open' ? 1 : token.kind === 'close' ? -1 : 0;
    if (token.kind === 'comma' && depth === 0) {
      parts.push([]);
    } else {
      parts[parts.length - 1]?.push(token);
    }
  }
  return parts;
}

/** The names in a grouping such as (job, instance), or undefined for anything else. */
function labelsIn(tokens: Token[]): string[] | undefined {
  const parts = split(tokens);
  return parts.every((part) => part.length === 1 && part[0]?.kind === 'word')
    ? parts.flatMap((part) => part.map(({ text }) => text))
    : parts.length === 1 && parts[0]?.length === 0
      ? []
      : undefined;
}

/** What the tokens of one expression are at their top level. */
function nodeOf(input: Token[]): Node {
  let tokens = input;
  // parentheses around the whole expression change nothing
  while (tokens[0]?.kind === 'open' && closing(tokens, 0) === tokens.length - 1) {
    tokens = tokens.slice(1, -1);
  }
  const operands: Token[][] = [[]];
  const operators: string[] = [];
  let [depth, hasMatching, hasBool] = [0, false, false];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) {
      break;
    }
    const current = operands[operands.length - 1] ?? [];
    const last = current[current.length - 1];
    // a sign at the start of an operand belongs to it
    const isBinary = depth === 0 && token.kind === 'operator' && last !== undefined && last.kind !== 'operator';
    depth += token.kind === 'open' ? 1 : token.kind === 'close' ? -1 : 0;
    if (!isBinary) {
      current.push(token);
      continue;
    }
    operators.push(token.text);
    operands.push([]);
    // bool and the matching of the series, each with its label list
    for (let next = tokens[index + 1]; next?.kind === 'word'; next = tokens[index + 1]) {
      const modifier = next.text.toLowerCase();
      if (modifier === 'bool') {
        hasBool = true;
      } else if (MATCHING.includes(modifier)) {
        hasMatching = true;
      } else {
        break;
      }
      index++;
      if (tokens[index + 1]?.kind === 'open' && modifier !== 'bool') {
        index = closing(tokens, index + 1);
      }
      // a list that is never closed
      if (index < 0) {
        return { kind: 'unknown' };
      }
    }
  }
  if (operators.length > 0) {
    return { kind: 'binary', operators, hasMatching, hasBool, operands };
  }
  return singleNode(tokens);
}

function singleNode(tokens: Token[]): Node {
  const [first, second] = tokens;
  if (first?.kind === 'operator' && ['-', '+'].includes(first.text)) {
    const inner = nodeOf(tokens.slice(1));
    if (first.text === '+') {
      return inner;
    }
    return inner.kind === 'number' ? { kind: 'number', value: -inner.value } : { kind: 'negated', inner };
  }
  if (first?.kind === 'number' && tokens.length === 1 && Number.isFinite(Number(first.text))) {
    return { kind: 'number', value: Number(first.text) };
  }
  if (first?.kind !== 'word' || second === undefined) {
    return { kind: 'unknown' };
  }
  const name = first.text.toLowerCase();
  const groupingAt = (at: number) => {
    const word = tokens[at]?.text.toLowerCase();
    const end = closing(tokens, at + 1);
    return (word === 'by' || word === 'without') && tokens[at + 1]?.kind === 'open' && end > 0
      ? { grouping: { isBy: word === 'by', labels: labelsIn(tokens.slice(at + 2, end)) }, end }
      : undefined;
  };
  // sum by (job) (x), or sum(x) by (job), or rate(x[5m])
  const before = groupingAt(1);
  const argsStart = before === undefined ? 1 : before.end + 1;
  const argsEnd = tokens[argsStart]?.kind === 'open' ? closing(tokens, argsStart) : -1;
  const after = before === undefined && argsEnd > 0 ? groupingAt(argsEnd + 1) : undefined;
  const end = after?.end ?? argsEnd;
  if (argsEnd < 0 || end !== tokens.length - 1) {
    return { kind: 'unknown' };
  }
  const grouping = (before ?? after)?.grouping;
  const args = split(tokens.slice(argsStart + 1, argsEnd));
  return { kind: 'call', name, ...(grouping && { grouping }), args };
}

const nodeOfQuery = (query: string): Node => {
  const tokens = tokensOf(query);
  return tokens === undefined ? { kind: 'unknown' } : nodeOf(tokens);
};

/** A single stream and its measure, including inside an aggregation, scaling or comparison. */
export function logShape(query: string) {
  const tokens = tokensOf(query) ?? [];
  const selectors = tokens.filter(({ kind, text }) => kind === 'other' && text.startsWith('{'));
  if (selectors.length !== 1) {
    return {};
  }
  const measure = tokens.find(
    ({ kind, text }, index) =>
      kind === 'word' && (text === 'rate' || text === 'count_over_time') && tokens[index + 1]?.kind === 'open'
  );
  return { selector: selectors[0].text, aggregation: measure?.text };
}

/**
 * Aggregations that make one series of each group of their grouping. topk, bottomk, limitk and limit_ratio keep the
 * selected series with their own labels, and count_values adds a label, so they are not among them.
 */
const FOLDING = ['sum', 'avg', 'min', 'max', 'count', 'stddev', 'stdvar', 'group', 'quantile'];
/** Range aggregations of LogQL over unwrapped values that make one series of each group, only with a grouping. */
const FOLDING_WHEN_GROUPED = [
  'avg_over_time',
  'min_over_time',
  'max_over_time',
  'stddev_over_time',
  'stdvar_over_time',
  'quantile_over_time',
  'first_over_time',
  'last_over_time',
];

/**
 * How many series a PromQL or LogQL query gives. `grouped`: one for each value of `labels`, the grouping of an
 * aggregation that folds each group into one series. `single`: always at most one. `open`: any other number, with
 * labels that the query does not say.
 */
export type SeriesShape = { kind: 'grouped'; labels: string[] } | { kind: 'single' } | { kind: 'open' };

const OPEN: SeriesShape = { kind: 'open' };

export function seriesShape(query: string): SeriesShape {
  return shapeOf(nodeOfQuery(query));
}

function shapeOf(node: Node): SeriesShape {
  switch (node.kind) {
    case 'number':
      return { kind: 'single' };
    case 'negated':
      return shapeOf(node.inner);
    case 'call': {
      const { name, grouping } = node;
      const labels = grouping?.isBy ? grouping.labels : undefined;
      if (FOLDING.includes(name) && grouping === undefined) {
        return { kind: 'single' };
      }
      if ((FOLDING.includes(name) || FOLDING_WHEN_GROUPED.includes(name)) && labels !== undefined) {
        return labels.length === 0 ? { kind: 'single' } : { kind: 'grouped', labels };
      }
      return OPEN;
    }
    case 'binary': {
      // the labels of both sides must be the same, so that every series meets its partner
      const shapes = node.operands.map((operand) => shapeOf(nodeOf(operand)));
      const grouped = shapes.filter((shape) => shape.kind === 'grouped');
      const [first] = grouped;
      const isSameGroups = grouped.every(
        (shape) => first !== undefined && [...shape.labels].sort().join() === [...first.labels].sort().join()
      );
      const others = node.operands.filter((_, index) => shapes[index]?.kind !== 'grouped');
      if (node.hasMatching || shapes.some((shape) => shape.kind === 'open') || !isSameGroups) {
        return OPEN;
      }
      if (first === undefined) {
        return { kind: 'single' };
      }
      // a series without labels meets none of the groups, a number meets each
      return others.every((operand) => nodeOf(operand).kind === 'number') ? first : OPEN;
    }
    default:
      return OPEN;
  }
}

/** Functions whose values are per second. increase gives the growth over its range, not per second. */
const PER_SECOND = ['rate', 'irate', 'deriv'];
/** Aggregations whose values are values of their input: the vector is the only argument or the second one. */
const KEEPING_VALUES = new Map([
  ['sum', 0],
  ['avg', 0],
  ['min', 0],
  ['max', 0],
  ['stddev', 0],
  ['topk', 1],
  ['bottomk', 1],
  ['limitk', 1],
  ['limit_ratio', 1],
  ['quantile', 1],
]);
/** Binary operators whose result has the values, and so the unit, of its sides: sums, differences and filters. */
const KEEPING_UNIT = ['+', '-', '==', '!=', '<', '>', '<=', '>=', 'and', 'or', 'unless'];

/** What the values of a PromQL query are, as far as the whole expression proves it. */
export interface ValueKind {
  isPerSecond: boolean;
  /** The quantile of histogram_quantile, from 0 to 1, when it is the outermost function and nothing negates it. */
  quantile?: number;
}

export function valueKind(query: string): ValueKind {
  const node = nodeOfQuery(query);
  const [phi, buckets, ...rest] = node.kind === 'call' && node.name === 'histogram_quantile' ? node.args : [];
  const quantile = phi !== undefined && buckets !== undefined && rest.length === 0 ? nodeOf(phi) : undefined;
  return {
    isPerSecond: isPerSecond(node),
    ...(quantile?.kind === 'number' && quantile.value >= 0 && quantile.value <= 1 && { quantile: quantile.value }),
  };
}

function isPerSecond(node: Node): boolean {
  switch (node.kind) {
    case 'call': {
      const { name, args } = node;
      if (PER_SECOND.includes(name)) {
        return args.length === 1;
      }
      const position = KEEPING_VALUES.get(name);
      const input = position === undefined || args.length !== position + 1 ? undefined : args[position];
      return input !== undefined && isPerSecond(nodeOf(input));
    }
    case 'negated':
      return isPerSecond(node.inner);
    case 'binary':
      // a ratio or a product has another unit, and bool gives 0 or 1
      return (
        !node.hasBool &&
        node.operators.every((operator) => KEEPING_UNIT.includes(operator)) &&
        node.operands.every((operand) => isPerSecond(nodeOf(operand)))
      );
    default:
      return false;
  }
}
