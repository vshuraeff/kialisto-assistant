import type { JsonSchema } from '../contracts';
import { isObject } from '../contracts/parse';

const TYPE_CHECKS: Record<string, (value: unknown) => boolean> = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number',
  integer: Number.isInteger,
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
};

/**
 * Describes the first place where `value` does not fit `schema`, or returns undefined. It knows the keywords that
 * our tools use and ignores the rest, so a schema of an MCP server can be stricter than this check.
 */
export function findMismatch(
  value: unknown,
  schema: JsonSchema,
  path = 'arguments',
  parent?: Parent
): string | undefined {
  // a schema can be a plain boolean at any level below the root
  if (!isObject(schema)) {
    return undefined;
  }
  const types = [schema.type ?? []].flat();
  if (types.length > 0 && !types.some((type) => TYPE_CHECKS[type]?.(value) ?? true)) {
    return `${path} must be of type ${types.join(' or ')}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => canonicalJson(allowed) === canonicalJson(value))) {
    return `${path} must be one of ${JSON.stringify(schema.enum)}`;
  }
  if (typeof value === 'number') {
    return findRangeMismatch(value, schema.minimum, schema.maximum, path);
  }
  if (typeof value === 'string') {
    return findRangeMismatch(Array.from(value).length, schema.minLength, schema.maxLength, `the length of ${path}`);
  }
  if (Array.isArray(value)) {
    return firstOf(value, (item, index) => schema.items && findMismatch(item, schema.items, `${path}[${index}]`));
  }
  return isObject(value) ? findPropertyMismatch(value, schema, path, parent) : undefined;
}

/** The object that holds the one in question, to tell the model when a property is one level too deep. */
interface Parent {
  path: string;
  names: string[];
}

function findRangeMismatch(size: number, minimum: unknown, maximum: unknown, name: string): string | undefined {
  if (typeof minimum === 'number' && size < minimum) {
    return `${name} cannot be less than ${minimum}`;
  }
  return typeof maximum === 'number' && size > maximum ? `${name} must be at most ${maximum}` : undefined;
}

function findPropertyMismatch(
  value: Record<string, unknown>,
  schema: JsonSchema,
  path: string,
  parent: Parent | undefined
): string | undefined {
  const { properties = {}, required = [], additionalProperties } = schema;
  const missing = required.find((name) => !Object.hasOwn(value, name));
  if (missing !== undefined) {
    return `${path}.${missing} is required`;
  }
  return firstOf(Object.entries(value), ([name, item]) => {
    if (Object.hasOwn(properties, name)) {
      return findMismatch(item, properties[name], `${path}.${name}`, { path, names: Object.keys(properties) });
    }
    if (additionalProperties === false) {
      // a place and not an advice: the schema does not know which properties the other values allow there
      const hint = parent?.names.includes(name) ? `. ${name} is a property of ${parent.path}, not of ${path}` : '';
      return `${path}.${name} is not a known property${hint}`;
    }
    return isObject(additionalProperties) ? findMismatch(item, additionalProperties, `${path}.${name}`) : undefined;
  });
}

function firstOf<T>(items: T[], find: (item: T, index: number) => string | undefined): string | undefined {
  for (const [index, item] of items.entries()) {
    const found = find(item, index);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/** The same text for equal values, whatever the order of their keys. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    isObject(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item
  );
}
