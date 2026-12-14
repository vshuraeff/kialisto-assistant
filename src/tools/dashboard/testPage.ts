import { vi } from 'bun:test';
import { type AnyMock } from '../../testMocks';
import {
  dateTime,
  LoadingState,
  toDataFrame,
  type DataQueryRequest,
  type DataSourceApi,
  type PanelData,
  type TimeRange,
} from '@grafana/data';

import type { DataSource } from '../query';
import { SOURCES } from '../query/testGrafana';
import { createOpenPage, type OpenPage } from './openPage';
import type { QueryRuntime } from './runQueries';

/** An object of the page of Grafana, as far as this plugin looks at it: the state is a getter. */
export class SceneObject {
  parent?: SceneObject;

  constructor(
    private readonly values: Record<string, unknown>,
    readonly isActive = true,
    methods: object = {}
  ) {
    Object.assign(this, methods);
    this.forEachChild((child) => {
      child.parent = this;
    });
  }

  get state() {
    return this.values;
  }

  forEachChild(visit: (child: SceneObject) => void) {
    Object.values(this.values)
      .flat()
      .forEach((value) => value instanceof SceneObject && visit(value));
  }
}

export const PAGE_RANGE: TimeRange = {
  from: dateTime('2026-01-01T00:00:00Z'),
  to: dateTime('2026-01-01T01:00:00Z'),
  raw: { from: 'now-1h', to: 'now' },
};

export function sceneVariable(name: string, value: unknown, state: Record<string, unknown> = {}): SceneObject {
  return new SceneObject({ name, type: 'custom', ...state }, true, { getValue: () => value });
}

export const sceneVariables = (...variables: SceneObject[]) => new SceneObject({ variables });

interface ScenePanel {
  key?: string;
  pathId?: string;
  datasource?: unknown;
  queries?: unknown;
  runner?: Record<string, unknown>;
  data?: object;
  /** True for a panel that did not run its queries because it is not on the screen. */
  isStale?: unknown;
  transformations?: unknown[];
  timeRange?: SceneObject;
  variables?: SceneObject;
}

export const SHOWN = toDataFrame({ refId: 'A', fields: [{ name: 'shown', values: [1, 2] }] });

export function scenePanel({
  key = 'panel-1',
  pathId = key,
  datasource = { uid: 'lab-prometheus', type: 'prometheus' },
  queries = [{ refId: 'A', expr: 'up' }],
  runner,
  data = { state: LoadingState.Done, series: [SHOWN], timeRange: PAGE_RANGE },
  isStale = false,
  transformations,
  timeRange,
  variables,
}: ScenePanel = {}): SceneObject {
  const queryRunner = new SceneObject({ datasource, queries, data, ...runner }, true, {
    _queryNotExecutedWhenOutOfView: isStale,
  });
  return new SceneObject(
    {
      key,
      pluginId: 'timeseries',
      $data: transformations ? new SceneObject({ $data: queryRunner, transformations, data }) : queryRunner,
      ...(timeRange && { $timeRange: timeRange }),
      ...(variables && { $variables: variables }),
    },
    true,
    { getPathId: () => pathId }
  );
}

export interface FakePage extends OpenPage {
  /** What the page shows. A test can replace it. */
  scene: unknown;
  location: { pathname: string; search: string };
  reload: AnyMock;
}

export function fakePage(scene?: unknown): FakePage {
  const reload = vi.fn();
  const page: FakePage = Object.assign(
    createOpenPage({ scene: () => page.scene, location: () => page.location, reload: () => reload() }),
    { scene, location: { pathname: '/', search: '' }, reload }
  );
  return page;
}

/** What the page reports in the edit mode while nothing is changed. */
export const UNCHANGED = {
  hasChanges: false,
  hasTimeChanges: false,
  hasVariableValueChanges: false,
  hasRefreshChange: false,
  hasFolderChanges: false,
};

export function dashboardScene(
  panels: SceneObject[],
  state: Record<string, unknown> = {},
  changes: unknown = UNCHANGED
): SceneObject {
  return new SceneObject(
    {
      uid: 'dash',
      version: 1,
      isDirty: false,
      $timeRange: new SceneObject({ value: PAGE_RANGE }, true, { getTimeZone: () => 'utc' }),
      body: new SceneObject({ panels }),
      ...state,
    },
    true,
    { getDashboardChanges: () => changes }
  );
}

/** Without the two sources whose names are the uids of others. */
const CLEAR_SOURCES = SOURCES.filter(({ uid }) => !uid.includes('decoy'));

type Packet = Partial<PanelData>;

export interface FakeRuntime extends QueryRuntime {
  sources: DataSource[];
  sent: DataQueryRequest[];
  /** What comes back. Undefined for a source that never answers. */
  packets?: Packet[];
  unsubscribe: AnyMock;
}

export const RESULT = toDataFrame({ refId: 'A', fields: [{ name: 'ran', values: [3] }] });

/** Finds sources as Grafana does: the settings by uid and then by name, the instance by name and then by uid. */
export function fakeRuntime(packets?: Packet[]): FakeRuntime {
  const runtime: FakeRuntime = {
    sources: [...CLEAR_SOURCES],
    sent: [],
    packets: packets ?? [{ state: LoadingState.Done, series: [RESULT] }],
    unsubscribe: vi.fn(),
    findSource: ({ uid, type, name }) => {
      const key = uid ?? name;
      return key === undefined || key === 'default'
        ? runtime.sources.find((source) => source.type === (type ?? 'grafana-testdata-datasource'))
        : (runtime.sources.find((source) => source.uid === key) ??
            runtime.sources.find((source) => source.name === key));
    },
    refreshSource: async (uid) => runtime.sources.find((source) => source.uid === uid),
    open: async (uid) => {
      const { sources } = runtime;
      return (sources.find(({ name }) => name === uid) ??
        sources.find((source) => source.uid === uid) ?? { uid, type: uid }) as unknown as DataSourceApi;
    },
    run: (_, request) => {
      runtime.sent.push(request);
      return {
        subscribe: (observer) => {
          runtime.packets?.forEach((packet) =>
            observer.next({ state: LoadingState.Done, series: [], timeRange: request.range, ...packet })
          );
          // grafana ends the stream after the last answer, also when that one is an error
          const { state = LoadingState.Done } = runtime.packets?.at(-1) ?? { state: LoadingState.Loading };
          if (state === LoadingState.Done || state === LoadingState.Error) {
            observer.complete();
          }
          return { unsubscribe: runtime.unsubscribe };
        },
      };
    },
  };
  return runtime;
}
