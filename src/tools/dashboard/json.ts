import { isObject } from '../../contracts/parse';

export type JsonObject = Record<string, unknown>;
/** Property names and array positions from the root of a spec. */
export type JsonPath = ReadonlyArray<string | number>;

/** Undefined when a part of the path is missing or has another shape. Inherited properties do not count. */
export function getIn(value: unknown, path: JsonPath): unknown {
  let current = value;
  for (const step of path) {
    if (typeof step === 'number') {
      current = Array.isArray(current) ? current[step] : undefined;
    } else {
      current = isObject(current) && Object.hasOwn(current, step) ? current[step] : undefined;
    }
  }
  return current;
}

/** A copy of `value` with one other part. Keys keep their order, and missing parents are created. */
export function setIn(value: unknown, [step, ...rest]: JsonPath, next: unknown): unknown {
  if (step === undefined) {
    return next;
  }
  if (typeof step === 'number') {
    const items = listOf(value).slice();
    items[step] = setIn(items[step], rest, next);
    return items;
  }
  // spread and a computed key define own properties, so __proto__ stays plain data
  return { ...objectOf(value), [step]: setIn(getIn(value, [step]), rest, next) };
}

/** A copy of `value` without one property or item. The same value when there is nothing to remove. */
export function removeIn(value: unknown, path: JsonPath): unknown {
  const step = path.at(-1);
  if (step === undefined || getIn(value, path) === undefined) {
    return value;
  }
  const parent = getIn(value, path.slice(0, -1));
  const without = Array.isArray(parent)
    ? parent.filter((_, index) => index !== step)
    : Object.fromEntries(Object.entries(objectOf(parent)).filter(([key]) => key !== step));
  return setIn(value, path.slice(0, -1), without);
}

/** A copy without some keys. Object rest is not used for this: compiled for older browsers it loses `__proto__`. */
export function omit(value: JsonObject, keys: readonly string[]): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

export function insertAt<T>(items: readonly T[], index: number, item: T): T[] {
  return [...items.slice(0, index), item, ...items.slice(index)];
}

/** -1 when nothing fits. The `findLastIndex` of lists is newer than the JavaScript that this plugin is compiled for. */
export function lastIndexWhere<T>(items: readonly T[], fits: (item: T) => boolean): number {
  return items.reduce((last, item, index) => (fits(item) ? index : last), -1);
}

/** Equal text, so another order of keys counts as a difference. */
export function isSame(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

export function objectOf(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

export function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
