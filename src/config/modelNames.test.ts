import { describe, expect, it } from 'bun:test';
import type { Model } from '../contracts';
import { modelName, readableModelId, sortModels } from './modelNames';

describe('names made of an id', () => {
  it.each([
    ['gpt-5.2-mini', 'GPT 5.2 mini'],
    ['upstage/solar-mini-4-5', 'Solar Mini 4.5'],
    ['gpt-4o-mini-2024-07-18', 'GPT 4o mini (18 Jul 2024)'],
    ['vendor/claude-x-20250929', 'Claude x (29 Sep 2025)'],
    ['model-2026-01-01', 'Model (1 Jan 2026)'],
    // no date: a month or a day that does not exist, or the four digits of a version
    ['gpt-5.5-2026-13-01', 'GPT 5.5 2026 13 01'],
    ['gpt-5.5-2026-02-30', 'GPT 5.5 2026 02 30'],
    ['gpt-4-0613', 'GPT 4 0613'],
  ])('%s reads as %s', (id, name) => {
    expect(readableModelId(id)).toBe(name);
  });

  it('the chat uses the same names', () => {
    expect(modelName({ id: 'gpt-5.5-2026-04-23' })).toBe('GPT 5.5 (23 Apr 2026)');
    expect(modelName({ id: 'gpt-5.5-2026-04-23', displayName: 'Named' })).toBe('Named');
  });
});

describe('the order of a model list', () => {
  it('puts the newest first, each alias before its dated snapshots, and models without a date last', () => {
    // in the order of the API of OpenAI, which is no order
    const listed: Model[] = [
      { id: 'gpt-5.4-mini', created: 300 },
      { id: 'gpt-4o-2024-11-20', created: 120 },
      { id: 'gpt-5.5-2026-01-10', created: 390 },
      { id: 'local-model' },
      { id: 'gpt-5.1', created: 200 },
      { id: 'gpt-5.5', created: 400 },
      { id: 'gpt-5.5-2026-04-23', created: 410 },
      { id: 'gpt-4o', created: 100 },
      { id: 'gpt-4o-2024-05-13', created: 90 },
    ];
    expect(sortModels(listed).map(({ id }) => id)).toEqual([
      'gpt-5.5',
      'gpt-5.5-2026-04-23',
      'gpt-5.5-2026-01-10',
      'gpt-5.4-mini',
      'gpt-5.1',
      'gpt-4o',
      'gpt-4o-2024-11-20',
      'gpt-4o-2024-05-13',
      'local-model',
    ]);
    // the list itself stays as it was
    expect(listed[0].id).toBe('gpt-5.4-mini');
  });

  it('places snapshots without their alias by their newest release', () => {
    expect(
      sortModels([
        { id: 'old', created: 100 },
        { id: 'snap-2025-01-01', created: 150 },
        { id: 'snap-2026-01-01', created: 250 },
        { id: 'new', created: 200 },
      ]).map(({ id }) => id)
    ).toEqual(['snap-2026-01-01', 'snap-2025-01-01', 'new', 'old']);
  });
});
