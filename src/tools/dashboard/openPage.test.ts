import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { installClock, clock, restoreClock } from '../../testClock';
import { dateTime, LoadingState } from '@grafana/data';

import {
  dashboardScene,
  fakePage,
  PAGE_RANGE,
  SceneObject,
  scenePanel,
  sceneVariable,
  sceneVariables,
  SHOWN,
  UNCHANGED,
} from './testPage';

const PROM = { uid: 'lab-prometheus', type: 'prometheus' };

describe('unsaved edits', () => {
  const edits = (scene: unknown, pathname = '/d/dash/title') => {
    const page = fakePage(scene);
    page.location.pathname = pathname;
    return page.unsavedEdits('dash').state;
  };

  test.each<[string, string, unknown]>([
    ['no', 'view mode, where the comparison is wrong', dashboardScene([], {}, { hasChanges: true })],
    ['no', 'edit mode without a change', dashboardScene([], { isEditing: true })],
    ['yes', 'a change that the mark does not show yet', dashboardScene([], { isEditing: true }, { hasChanges: true })],
    ...['hasTimeChanges', 'hasVariableValueChanges', 'hasRefreshChange', 'hasFolderChanges'].map(
      (flag): [string, string, unknown] => [
        'yes',
        `${flag} that the mark does not show yet`,
        dashboardScene([], { isEditing: true }, { ...UNCHANGED, [flag]: true }),
      ]
    ),
    [
      'yes',
      'a change beside parts that are missing',
      dashboardScene([], { isEditing: true }, { hasTimeChanges: true }),
    ],
    ...Object.keys(UNCHANGED).map((flag): [string, string, unknown] => [
      'unknown',
      `edit mode without ${flag}`,
      dashboardScene([], { isEditing: true }, { ...UNCHANGED, [flag]: undefined }),
    ]),
    ['no', 'view mode after the edit mode', dashboardScene([], { isEditing: false })],
    ['unknown', 'view mode without a mark', dashboardScene([], { isDirty: undefined })],
    [
      'unknown',
      'the end of the edit mode without a mark',
      dashboardScene([], { isEditing: false, isDirty: undefined }),
    ],
    ['yes', 'the mark outside of the edit mode', dashboardScene([], { isDirty: true })],
    ['yes', 'only the mark', dashboardScene([], { isEditing: true, isDirty: true }, null)],
    ['unknown', 'edit mode without a comparison', dashboardScene([], { isEditing: true }, null)],
    ['unknown', 'edit mode without a mark', dashboardScene([], { isEditing: true, isDirty: undefined })],
    ['unknown', 'another shape of the mode', dashboardScene([], { isEditing: 'true' })],
    ['unknown', 'nothing on the page of this dashboard', undefined],
    ['unknown', 'an object of another shape', { state: 1 }],
    ['unknown', 'a scene that is not active', new SceneObject({ uid: 'dash' }, false)],
    ['unknown', 'the scene of another dashboard', dashboardScene([], { uid: 'other' })],
  ])('%s: %s', (expected, _, scene) => {
    expect(edits(scene)).toBe<typeof expected>(expected);
  });

  test('a page that shows another dashboard, or none, has no edits of this one', () => {
    expect(edits(undefined, '/explore')).toBe('no');
    expect(edits(dashboardScene([], { uid: 'other', isEditing: true, isDirty: true }), '/d/other')).toBe('no');
    expect(edits(undefined, '/d/dash-2/x')).toBe('no');
  });

  test('a comparison that throws counts as not known', () => {
    const scene = dashboardScene([], { isEditing: true });
    Object.assign(scene, {
      getDashboardChanges: () => {
        throw new Error('changed in another version');
      },
    });
    expect(edits(scene)).toBe('unknown');
  });
});

describe('a panel on the page', () => {
  const only = (panel: SceneObject, state = {}) => fakePage(dashboardScene([panel], state)).panels('dash', 1)[0];

  test('what it shows, with its queries and its place', () => {
    const panel = scenePanel({ runner: { maxDataPoints: 50, minInterval: '30s' } });
    expect(only(panel)).toMatchObject({
      pathId: 'panel-1',
      scene: panel,
      queries: [{ refId: 'A', datasource: PROM, text: 'up' }],
      shown: [SHOWN],
      hasTransformations: false,
      hasOwnRange: false,
      range: PAGE_RANGE,
      timeZone: 'utc',
      maxDataPoints: 50,
      minInterval: '30s',
      isFiltered: false,
    });
  });

  const done = { state: LoadingState.Done, series: [SHOWN], timeRange: PAGE_RANGE };
  test.each<[string, Parameters<typeof scenePanel>[0]]>([
    ['still loads', { data: { ...done, state: LoadingState.Loading } }],
    ['still gets data', { data: { ...done, state: LoadingState.Streaming } }],
    ['failed', { data: { ...done, state: LoadingState.Error } }],
    [
      'has another time range',
      { data: { ...done, timeRange: { ...PAGE_RANGE, to: dateTime('2026-01-01T02:00:00Z') } } },
    ],
    ['was off the screen when something changed', { isStale: true }],
    ['does not say whether it is current', { isStale: null }],
    ['has data of another shape', { data: { ...done, series: 'none' } }],
  ])('gives no data when it %s', (_, panel) => {
    expect(only(scenePanel(panel))).toMatchObject({ queries: [{ refId: 'A' }], range: PAGE_RANGE });
    expect(only(scenePanel(panel)).shown).toBeUndefined();
  });

  test('a failed query gives its errors and no data', () => {
    const failed = { ...done, series: [], state: LoadingState.Error, errors: [{ refId: 'A', message: 'bad' }] };
    expect(only(scenePanel({ data: failed }))).toMatchObject({ errors: [{ refId: 'A', message: 'bad' }] });
    expect(only(scenePanel({ data: failed })).shown).toBeUndefined();
    // the rows of the other queries come with a run of all of them
    expect(only(scenePanel({ data: { ...failed, series: [SHOWN] } })).errors).toBeUndefined();
    // a failure of another time range is not the one of this panel
    const old = { ...failed, timeRange: { ...PAGE_RANGE, to: dateTime('2026-01-01T02:00:00Z') } };
    expect(only(scenePanel({ data: old })).errors).toBeUndefined();
  });

  test('is found by its id, once for each repetition', () => {
    const panels = [
      scenePanel({ pathId: 'a$panel-1' }),
      scenePanel({ key: 'panel-1-clone-1', pathId: 'b$panel-1' }),
      scenePanel({ key: 'panel-11' }),
      scenePanel({ key: 'panel-2' }),
    ];
    const page = fakePage(dashboardScene(panels));
    expect(page.panels('dash', 1).map(({ pathId }) => pathId)).toEqual(['a$panel-1', 'b$panel-1']);
    expect([page.isOpen('dash'), page.isOpen('other')]).toEqual([true, false]);
    expect(page.panels('other', 1)).toEqual([]);
    expect(fakePage(undefined).panels('dash', 1)).toEqual([]);
  });

  test('the shown version is a whole number of the open dashboard, or not known', () => {
    const version = (state: Record<string, unknown>, uid = 'dash') =>
      fakePage(dashboardScene([], state)).shownVersion(uid);
    expect([version({ version: 3 }), version({ version: 3 }, 'other'), version({ version: undefined })]).toEqual([
      3,
      undefined,
      undefined,
    ]);
    expect(version({ version: 'x' })).toBeUndefined();
  });

  test('transformations are noticed', () => {
    expect(only(scenePanel({ transformations: [{ id: 'reduce' }] }))).toMatchObject({
      hasTransformations: true,
      shown: [SHOWN],
      queries: [{ refId: 'A' }],
    });
    expect(only(scenePanel({ transformations: [] })).hasTransformations).toBe(false);
  });

  test('a time range of its own counts only once it is computed', () => {
    const own = { ...PAGE_RANGE, from: dateTime('2026-01-01T00:30:00Z') };
    const state = { value: own, timeFrom: '30m' };
    const computed = only(scenePanel({ timeRange: new SceneObject(state) }));
    expect(computed).toMatchObject({ range: own, hasOwnRange: true });
    expect(computed.timeFrom).toBeUndefined();
    expect(computed.shown).toBeUndefined();
    const waiting = only(scenePanel({ timeRange: new SceneObject(state, false) }));
    expect(waiting).toMatchObject({ range: PAGE_RANGE, hasOwnRange: true, timeFrom: '30m' });
    expect(waiting.shown).toBeUndefined();
  });

  test('without queries or a time range it is not there', () => {
    expect(only(scenePanel({ queries: 'none' }))).toBeUndefined();
    expect(only(scenePanel(), { $timeRange: new SceneObject({ value: { from: 1, to: {} } }) })).toBeUndefined();
  });

  test('the nearest variable counts, with all that a query needs', () => {
    const variables = sceneVariables(
      sceneVariable('job', ['a', 'b'], { isMulti: true, includeAll: true, text: ['A', 'B'] }),
      sceneVariable('all', { formatter: () => '.*' }, { isMulti: true, allValue: '.*', text: ['All'] }),
      sceneVariable('flag', true),
      sceneVariable('late', 'x', { loading: true }),
      sceneVariable('odd', { some: 'object' }),
      sceneVariable('missing', undefined, { allValue: '.*' }),
      sceneVariable('filters', '', { type: 'adhoc', filters: [] })
    );
    const panel = scenePanel({
      variables: sceneVariables(sceneVariable('job', 'a', { isMulti: true, type: 'system' })),
    });
    const { variables: read, isFiltered } = only(panel, { $variables: variables });
    expect(Object.fromEntries(read)).toEqual({
      job: { takesList: true, isEscaped: true, value: 'a' },
      all: { takesList: true, isEscaped: true, value: '.*', isRaw: true, text: 'All' },
      flag: { takesList: false, isEscaped: false, value: 'true' },
      late: { takesList: false, isEscaped: false, unknown: 'the page is still loading its values' },
      odd: { takesList: false, isEscaped: false, unknown: 'the page does not give its value' },
      missing: { takesList: false, isEscaped: false, unknown: 'the page does not give its value' },
    });
    expect(isFiltered).toBe(false);
  });

  test.each([
    sceneVariable('f', '', { type: 'adhoc', filters: [{ key: 'a' }] }),
    sceneVariable('g', '', { type: 'groupby', value: ['job'] }),
  ])('filters are noticed', (filter) => {
    expect(only(scenePanel(), { $variables: sceneVariables(filter) }).isFiltered).toBe(true);
  });
});

describe('show the saved version', () => {
  beforeEach(() => installClock());
  afterEach(() => restoreClock());

  const show = async (page: ReturnType<typeof fakePage>, ms: number, mayReload = true) => {
    let result: boolean | undefined;
    void page.showSavedVersion('dash', 2, mayReload).then((shown) => {
      result = shown;
    });
    await clock.tickAsync(ms);
    return result;
  };

  test('the page shows it by itself', async () => {
    const page = fakePage(dashboardScene([]));
    setTimeout(() => {
      page.scene = dashboardScene([], { version: 2 });
    }, 900);
    expect(await show(page, 1100)).toBe(true);
    expect(page.reload).not.toHaveBeenCalled();
  });

  test('else it is loaded again, and once more when the page had an old answer', async () => {
    const page = fakePage(dashboardScene([]));
    page.reload.mockImplementation(() => {
      if (page.reload.mock.calls.length === 2) {
        page.scene = dashboardScene([], { version: 2 });
      }
    });
    expect(await show(page, 1900)).toBeUndefined();
    expect(page.reload).not.toHaveBeenCalled();
    await clock.tickAsync(10_000);
    expect(page.reload).toHaveBeenCalledTimes(2);
  });

  test('without the right to load it, it only waits for the page to show it by itself', async () => {
    const shows = fakePage(dashboardScene([]));
    setTimeout(() => {
      shows.scene = dashboardScene([], { version: 2 });
    }, 900);
    expect(await show(shows, 1100, false)).toBe(true);
    const stays = fakePage(dashboardScene([]));
    expect(await show(stays, 10_000, false)).toBe(false);
    expect([shows.reload, stays.reload].map((reload) => reload.mock.calls.length)).toEqual([0, 0]);
  });

  test.each([
    ['unsaved edits', dashboardScene([], { isEditing: true, isDirty: true })],
    ['a mode that cannot be told', dashboardScene([], { isEditing: 'true' })],
    ['another time range', dashboardScene([], { isEditing: true }, { ...UNCHANGED, hasTimeChanges: true })],
    ['another value', dashboardScene([], { isEditing: true }, { ...UNCHANGED, hasVariableValueChanges: true })],
    ['no mark', dashboardScene([], { isDirty: undefined })],
    ['another dashboard', dashboardScene([], { uid: 'other' })],
  ])('never with %s', async (_, scene) => {
    const page = fakePage(scene);
    expect(await show(page, 10_000)).toBe(false);
    expect(page.reload).not.toHaveBeenCalled();
  });
});
