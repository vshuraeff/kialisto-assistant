import { expect, test } from 'bun:test';
import type { JsonSchema } from '../contracts';
import { canonicalJson, findMismatch } from './schema';

test.each<[string, JsonSchema, unknown, string | undefined]>([
  ['a type', { type: 'string' }, 5, 'arguments must be of type string'],
  ['one of several types', { type: ['string', 'null'] }, null, undefined],
  ['an array is not an object', { type: 'object' }, [], 'arguments must be of type object'],
  ['an integer', { type: 'integer' }, 1.5, 'arguments must be of type integer'],
  ['a number is not converted from text', { type: 'number' }, '5', 'arguments must be of type number'],
  ['an unknown type is ignored', { type: 'date' }, 5, undefined],
  ['a missing property', { required: ['a'] }, {}, 'arguments.a is required'],
  ['an inherited name is missing too', { required: ['toString'] }, {}, 'arguments.toString is required'],
  [
    'a nested property',
    { properties: { a: { items: { type: 'string' } } } },
    { a: ['x', 1] },
    'arguments.a[1] must be of type string',
  ],
  [
    'an unknown property',
    { properties: {}, additionalProperties: false },
    { b: 1 },
    'arguments.b is not a known property',
  ],
  [
    'an inherited name is unknown too',
    { properties: {}, additionalProperties: false },
    { constructor: 1 },
    'arguments.constructor is not a known property',
  ],
  [
    'a schema for other properties',
    { additionalProperties: { type: 'string' } },
    { b: 1 },
    'arguments.b must be of type string',
  ],
  [
    'the property that holds the action, one level too deep',
    {
      required: ['action'],
      properties: { action: {}, panel: { properties: { title: {} }, additionalProperties: false } },
    },
    { action: 'x', panel: { action: 'x' } },
    'arguments.panel.action is not a known property. action is a property of arguments, not of arguments.panel',
  ],
  [
    'an unknown property that the parent does not have',
    { properties: { panel: { properties: { title: {} }, additionalProperties: false } } },
    { panel: { other: 1 } },
    'arguments.panel.other is not a known property',
  ],
  ['an enum', { enum: ['a', 'b'] }, 'c', 'arguments must be one of ["a","b"]'],
  ['an enum with an object', { enum: [{ a: 1, b: 2 }] }, { b: 2, a: 1 }, undefined],
  ['a minimum', { minimum: 1 }, 0, 'arguments cannot be less than 1'],
  ['a maximum', { maximum: 1 }, 2, 'arguments must be at most 1'],
  ['a short text', { minLength: 1 }, '', 'the length of arguments cannot be less than 1'],
  ['the length counts characters', { maxLength: 1 }, '\u{1F44B}', undefined],
  ['a long text', { maxLength: 1 }, 'ab', 'the length of arguments must be at most 1'],
  ['unknown keywords are ignored', { pattern: '^x$', oneOf: [] }, 'y', undefined],
])('%s', (_, schema, value, problem) => {
  expect(findMismatch(value, schema)).toBe(problem);
});

test('the canonical text does not depend on the order of keys', () => {
  expect(canonicalJson({ b: [{ d: 1, c: 2 }], a: 1 })).toBe('{"a":1,"b":[{"c":2,"d":1}]}');
});
