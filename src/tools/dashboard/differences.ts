import { isObject } from '../../contracts/parse';
import { getIn, type JsonObject, type JsonPath } from './json';

/** Steps that stay the same when an item of a list moves: the id or name of the item instead of its position. */
type Trail = readonly string[];

const ITEM_KEYS: ReadonlyArray<[name: string, path: JsonPath]> = [
  ['refId', ['refId']],
  ['id', ['id']],
  ['element', ['spec', 'element', 'name']],
  ['refId', ['spec', 'refId']],
  ['name', ['name']],
  ['name', ['spec', 'name']],
];

/** Names the items of lists that are compared with each other. Falls back to positions when the names are not unique. */
function itemSteps(lists: unknown[][]): (item: unknown, index: number) => string {
  const key = ITEM_KEYS.find(([, path]) =>
    lists.every((items) => {
      const names = items.map((item) => getIn(item, path));
      return names.every((name) => typeof name === 'string' || typeof name === 'number') && isUnique(names);
    })
  );
  return key ? (item) => `${key[0]}=${getIn(item, key[1])}` : (_, index) => `#${index}`;
}

function isUnique(items: readonly unknown[]): boolean {
  return new Set(items).size === items.length;
}

const MISSING = Symbol('missing');

interface Difference {
  trail: Trail;
  /** The specs that have something at this place. */
  sides: Side[];
}

export type Side = 'before' | 'after';

/**
 * Every place where two specs differ, down to single values: an added object counts with each value in it. Another
 * order of keys or items is a difference too. So the list is empty only when the JSON text is the same.
 */
export function findDifferences(before: unknown, after: unknown): Difference[] {
  const found: Difference[] = [];
  visit(before, after, []);
  return found;

  function visit(a: unknown, b: unknown, trail: Trail): void {
    if (a === b) {
      return;
    }
    const sides = [a, b].filter((side) => side !== MISSING);
    const add = (place: Trail) =>
      found.push({
        trail: place,
        sides: [...(a === MISSING ? [] : ['before' as const]), ...(b === MISSING ? [] : ['after' as const])],
      });
    const isList = sides.every(Array.isArray);
    if (!isList && !sides.every(isObject)) {
      add(trail);
      return;
    }
    const step = isList ? itemSteps(sides) : undefined;
    const [left, right] = [a, b].map((side) => children(side, step));
    if (sides.length === 1 && left.size + right.size === 0) {
      add(trail);
    }
    const common = [...left.keys()].filter((key) => right.has(key));
    const sameOrder = [...right.keys()].filter((key) => left.has(key)).every((key, index) => key === common[index]);
    if (!sameOrder) {
      add([...trail, ORDER]);
    }
    for (const key of new Set([...left.keys(), ...right.keys()])) {
      visit(left.has(key) ? left.get(key) : MISSING, right.has(key) ? right.get(key) : MISSING, [...trail, key]);
    }
  }
}

/** No setting can claim this step. */
const ORDER = '~order';

function children(value: unknown, step: ((item: unknown, index: number) => string) | undefined): Map<string, unknown> {
  if (value === MISSING) {
    return new Map();
  }
  return step
    ? new Map((value as unknown[]).map((item, index) => [step(item, index), item]))
    : new Map(Object.entries(value as JsonObject).map(([key, item]) => [`.${key}`, item]));
}

/** Collects the places that the user sees in words, and finds the differences that are none of them. */
export class Claims {
  private readonly trails = new Set<string>();
  /** Reading a long list again for each of its items would take too long. */
  private readonly steps = new Map<unknown, ReturnType<typeof itemSteps>>();

  /** `path` and everything in it is explained, as far as this side is concerned. */
  add(side: Side, spec: unknown, path: JsonPath): void {
    this.trails.add(JSON.stringify([side, ...this.trailOf(spec, path)]));
  }

  /** What is there on both sides has to be explained on both. */
  isExplained({ trail, sides }: Difference): boolean {
    const isClaimed = (side: Side) =>
      trail.some((_, index) => this.trails.has(JSON.stringify([side, ...trail.slice(0, index + 1)])));
    return trail.at(-1) !== ORDER && sides.every(isClaimed);
  }

  /** It fits the trails of `findDifferences` when `spec` is one of the two specs. */
  private trailOf(spec: unknown, path: JsonPath): Trail {
    let current = spec;
    return path.map((step) => {
      const list = current;
      current = getIn(current, [step]);
      if (typeof step !== 'number' || !Array.isArray(list)) {
        return `.${step}`;
      }
      const stepOf = this.steps.get(list) ?? itemSteps([list]);
      this.steps.set(list, stepOf);
      return stepOf(current, step);
    });
  }
}
