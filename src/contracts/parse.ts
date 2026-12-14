/** Thrown when a value does not match its contract. `path` points at the offending field. */
export class ContractError extends Error {
  constructor(
    readonly path: string,
    readonly expected: string
  ) {
    super(`${path}: expected ${expected}`);
    this.name = 'ContractError';
  }
}

/** Returns the value typed, without unknown fields, or throws a ContractError. */
export type Parser<T> = (value: unknown, path?: string) => T;

/** One parser per field, so a field added to an interface does not compile until it is parsed. */
export type Shape<T> = { [K in keyof T]-?: Parser<T[K]> };

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function check<T>(expected: string, test: (value: unknown) => value is T): Parser<T> {
  return (value, path = '$') => {
    if (!test(value)) {
      throw new ContractError(path, expected);
    }
    return value;
  };
}

export const string = check('string', (value): value is string => typeof value === 'string');
export const nonEmptyString = check(
  'non-empty string',
  (value): value is string => typeof value === 'string' && value !== ''
);
export const boolean = check('boolean', (value): value is boolean => typeof value === 'boolean');
export const positiveInteger = check(
  'positive integer',
  (value): value is number => Number.isSafeInteger(value) && Number(value) > 0
);
export const timestamp = check(
  'RFC 3339 timestamp',
  (value): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value))
);
export const jsonObject = check('object', isObject);

export function matching(expected: string, pattern: RegExp): Parser<string> {
  return check(expected, (value): value is string => typeof value === 'string' && pattern.test(value));
}

export function oneOf<T extends string>(values: readonly T[]): Parser<T> {
  return check(values.join(' | '), (value): value is T => values.some((allowed) => allowed === value));
}

export function optional<T>(parse: Parser<T>): Parser<T | undefined> {
  return (value, path) => (value === undefined ? undefined : parse(value, path));
}

/** Gives undefined instead of an error for a value that does not match. */
export function tolerant<T>(parse: Parser<T>): Parser<T | undefined> {
  return (value, path) => {
    try {
      return parse(value, path);
    } catch {
      return undefined;
    }
  };
}

export function nullable<T>(parse: Parser<T>): Parser<T | null> {
  return (value, path) => (value === null ? null : parse(value, path));
}

export function arrayOf<T>(parse: Parser<T>): Parser<T[]> {
  return (value, path = '$') => {
    if (!Array.isArray(value)) {
      throw new ContractError(path, 'array');
    }
    return value.map((item, index) => parse(item, `${path}[${index}]`));
  };
}

export function object<T extends object>(shape: Shape<T>): Parser<T> {
  return (value, path = '$') => {
    const source = jsonObject(value, path);
    const result: Partial<T> = {};
    for (const key in shape) {
      const parsed = shape[key](source[key], `${path}.${key}`);
      if (parsed !== undefined) {
        result[key] = parsed;
      }
    }
    return result as T;
  };
}
