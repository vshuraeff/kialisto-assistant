import { expect } from 'bun:test';
import { strictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  AutoGridLayoutKind,
  GridLayoutKind,
  PanelKind,
  RowsLayoutKind,
  Spec,
  TabsLayoutKind,
} from '@grafana/schema/apis/dashboard.grafana.app/v2';

import { openDashboard, type DashboardDocument } from './document';
import type { JsonObject } from './json';
import type { Box } from './layout';

const TYPES = new Map([
  ['prom', 'prometheus'],
  ['prom-2', 'prometheus'],
  ['loki', 'loki'],
  ['tempo', 'tempo'],
  ['pg', 'grafana-postgresql-datasource'],
  ['my', 'mysql'],
  ['ms', 'mssql'],
  ['test', 'grafana-testdata-datasource'],
]);

export function resolve(uid: string) {
  const type = TYPES.get(uid === 'Orders DB' ? 'pg' : uid);
  return type === undefined ? undefined : { uid: uid === 'Orders DB' ? 'pg' : uid, type };
}

export function readFixture(name: string) {
  return JSON.parse(readFileSync(join(__dirname, '../../../testdata/dashboards', name), 'utf8'));
}

/** Rows, a collapsed row, a repeated and a library panel, a mixed data source, an expression and legacy names. */
export function classicSample(): DashboardDocument {
  return openDashboard('classic', freeze(readFixture('classic.json')));
}

export function classicWith(panels: JsonObject[], rest: JsonObject = {}): DashboardDocument {
  return openDashboard('classic', freeze({ title: 'Test', schemaVersion: 42, ...rest, panels }));
}

function promPanel(id: number, title: string, expr: string): PanelKind {
  return {
    kind: 'Panel',
    spec: {
      id,
      title,
      links: [],
      data: {
        kind: 'QueryGroup',
        spec: {
          queries: [
            {
              kind: 'PanelQuery',
              spec: {
                refId: 'A',
                hidden: false,
                query: {
                  kind: 'DataQuery',
                  group: 'prometheus',
                  version: 'v0',
                  datasource: { name: 'prom' },
                  spec: { expr, legendFormat: 'all' },
                },
              },
            },
          ],
          transformations: [],
          queryOptions: { interval: '1m' },
        },
      },
      vizConfig: {
        kind: 'VizConfig',
        group: 'timeseries',
        version: '13.4.0',
        spec: {
          options: { legend: { showLegend: true, placement: 'bottom' } },
          fieldConfig: { defaults: { unit: 'short', custom: { drawStyle: 'line' } }, overrides: [] },
        },
      },
    },
  };
}

const reference = (name: string) => ({ kind: 'ElementReference' as const, name });

export const GRID: GridLayoutKind = {
  kind: 'GridLayout',
  spec: {
    items: [
      { kind: 'GridLayoutItem', spec: { x: 0, y: 0, width: 12, height: 8, element: reference('panel-1') } },
      {
        kind: 'GridLayoutItem',
        spec: {
          x: 0,
          y: 8,
          width: 8,
          height: 6,
          element: reference('cpu'),
          repeat: { mode: 'variable', value: 'env', direction: 'h' },
        },
      },
      { kind: 'GridLayoutItem', spec: { x: 0, y: 14, width: 12, height: 8, element: reference('shared') } },
    ],
  },
};

export const AUTO_GRID: AutoGridLayoutKind = {
  kind: 'AutoGridLayout',
  spec: {
    maxColumnCount: 3,
    columnWidthMode: 'standard',
    rowHeightMode: 'standard',
    items: ['panel-1', 'cpu', 'shared'].map((name) => ({
      kind: 'AutoGridLayoutItem',
      spec: { element: reference(name) },
    })),
  },
};

export const ROWS: RowsLayoutKind = {
  kind: 'RowsLayout',
  spec: {
    rows: [
      {
        kind: 'RowsLayoutRow',
        spec: {
          title: 'First',
          collapse: false,
          layout: {
            kind: 'GridLayout',
            spec: {
              items: [
                { kind: 'GridLayoutItem', spec: { x: 0, y: 0, width: 24, height: 8, element: reference('panel-1') } },
              ],
            },
          },
        },
      },
      {
        kind: 'RowsLayoutRow',
        spec: {
          title: 'Second',
          collapse: true,
          repeat: { mode: 'variable', value: 'env' },
          layout: {
            kind: 'AutoGridLayout',
            spec: {
              columnWidthMode: 'standard',
              rowHeightMode: 'standard',
              items: ['cpu', 'shared'].map((name) => ({
                kind: 'AutoGridLayoutItem',
                spec: { element: reference(name) },
              })),
            },
          },
          variables: [
            {
              kind: 'CustomVariable',
              spec: {
                name: 'zone',
                query: 'a,b',
                current: { text: 'a', value: 'a' },
                options: [],
                multi: false,
                includeAll: false,
                hide: 'dontHide',
                skipUrlSync: false,
                allowCustomValue: true,
              },
            },
          ],
        },
      },
    ],
  },
};

export const TABS: TabsLayoutKind = {
  kind: 'TabsLayout',
  spec: {
    tabs: [
      { kind: 'TabsLayoutTab', spec: { title: 'Overview', layout: ROWS } },
      { kind: 'TabsLayoutTab', spec: { title: 'Empty', layout: { kind: 'RowsLayout', spec: { rows: [] } } } },
    ],
  },
};

/** Typed by the published schema, so a sample cannot have a shape that the typings do not allow. */
function v2Spec(layout: Spec['layout']): Spec {
  return {
    title: 'Shop',
    description: 'Sales and errors',
    cursorSync: 'Off',
    preload: false,
    tags: ['shop'],
    annotations: [],
    links: [],
    timeSettings: {
      from: 'now-3h',
      to: 'now',
      autoRefresh: '',
      autoRefreshIntervals: ['5s'],
      hideTimepicker: false,
      fiscalYearStartMonth: 0,
    },
    variables: [
      {
        kind: 'CustomVariable',
        spec: {
          name: 'env',
          query: 'prod,staging',
          current: { text: 'prod', value: 'prod' },
          options: [],
          multi: false,
          includeAll: false,
          hide: 'dontHide',
          skipUrlSync: false,
          allowCustomValue: true,
        },
      },
      {
        kind: 'QueryVariable',
        spec: {
          name: 'job',
          query: {
            kind: 'DataQuery',
            group: 'prometheus',
            version: 'v0',
            datasource: { name: 'prom' },
            spec: { __legacyStringValue: 'label_values(up{env="$env"}, job)' },
          },
          definition: 'label_values(up{env="$env"}, job)',
          current: { text: 'api', value: 'api' },
          options: [],
          multi: false,
          includeAll: false,
          regex: '',
          sort: 'disabled',
          refresh: 'onDashboardLoad',
          hide: 'dontHide',
          skipUrlSync: false,
          allowCustomValue: true,
        },
      },
    ],
    elements: {
      'panel-1': promPanel(1, 'Requests', 'sum(rate(requests_total{job="$job"}[5m]))'),
      cpu: promPanel(5, 'CPU', 'cpu{zone="$zone"}'),
      shared: {
        kind: 'LibraryPanel',
        spec: { id: 6, title: 'Shared', libraryPanel: { uid: 'lib-1', name: 'Shared CPU' } },
      },
    },
    layout,
  };
}

export function v2Sample(layout: Spec['layout'] = GRID): DashboardDocument {
  return openDashboard('v2', freeze(JSON.parse(JSON.stringify(v2Spec(layout)))));
}

/** Any write to a frozen input throws in a module. */
export function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export function expectNoOverlap(boxes: Box[]): void {
  const taken = new Set<string>();
  for (const { x, y, width, height } of boxes) {
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x + width).toBeLessThanOrEqual(24);
    for (let column = x; column < x + width; column++) {
      for (let line = y; line < y + height; line++) {
        const cell = `${column},${line}`;
        if (taken.has(cell)) {
          throw new Error(`Panels overlap at ${cell}`);
        }
        taken.add(cell);
      }
    }
  }
}

/** Numbers from 0 to `below` - 1, the same ones in each run. */
export function randomSource(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

/** Applies a unified diff as another program would, and checks each line that it names. */
export function applyPatch(before: string[], patch: string): string[] {
  const result: string[] = [];
  let position = 0;
  for (const line of patch === '' ? [] : patch.split('\n')) {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(line);
    if (header) {
      const start = Number(header[1]) - (header[2] === '0' ? 0 : 1);
      result.push(...before.slice(position, start));
      position = start;
      strictEqual(result.length, Number(header[3]) - (header[4] === '0' ? 0 : 1));
    } else if (line.startsWith('+')) {
      result.push(line.slice(1));
    } else {
      strictEqual(before[position], line.slice(1));
      if (line.startsWith(' ')) {
        result.push(before[position]);
      }
      position++;
    }
  }
  return [...result, ...before.slice(position)];
}
