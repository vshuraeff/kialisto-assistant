import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { selectRunModel } from './model.mjs';

const provider = { ready: false, defaultModel: 'gone', contextTokens: 8192 };
const visible = { id: 'visible', contextTokens: 4096 };

test('an explicit model can be hidden even when the picker has no alternatives', () => {
  const expected = { model: 'hidden', contextTokens: 8192 };
  assert.deepEqual(selectRunModel({ ...provider, otherModels: true }, 'hidden', [visible]), expected);
  assert.deepEqual(selectRunModel(provider, 'hidden', []), expected);
});

test('a missing default still needs an alternative and successful discovery', () => {
  for (const requested of [undefined, ' ', 'gone']) {
    assert.equal(selectRunModel(provider, requested, [visible]), undefined);
  }
  assert.equal(selectRunModel(provider, 'hidden', undefined), undefined);
  assert.equal(selectRunModel(provider, 'bad', [{ id: 'bad', incompatible: true }]), undefined);
});

test('listed models keep their context size and a ready default survives a failed list request', () => {
  assert.deepEqual(selectRunModel(provider, 'visible', [visible]), { model: 'visible', contextTokens: 4096 });
  assert.deepEqual(selectRunModel({ ready: true, defaultModel: 'ok', contextTokens: 8192 }, undefined, undefined), {
    model: 'ok',
    contextTokens: 8192,
  });
});
