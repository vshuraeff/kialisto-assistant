import { describe, expect, test } from 'bun:test';
import type { RowsLayoutKind } from '@grafana/schema/apis/dashboard.grafana.app/v2';

import { diffDashboards } from './diff';
import { readDashboard, type DashboardDocument } from './document';
import { applyEdits } from './edit';
import { setIn, type JsonObject } from './json';
import { summarizeDashboard } from './summary';
import { classicWith, resolve, v2Sample } from './testDashboards';

const edit = (document: DashboardDocument, ...edits: object[]) => applyEdits(document, edits, resolve);
const add = (after_panel_id?: number, size = 'full') => ({
  action: 'add_panel',
  panel: { title: 'New', visualization: 'stat', datasource: 'prom', queries: [{ query: 'up' }], size },
  ...(after_panel_id !== undefined && { after_panel_id }),
});
const resize = (panel_id: number, size: string) => ({ action: 'update_panel', panel_id, panel: { size } });

const panel = (id: number, y: number, h = 4, w = 24, x = 0): JsonObject => ({
  id,
  title: `P${id}`,
  type: 'stat',
  gridPos: { x, y, w, h },
});
const row = (title: string, y: number, collapsed: boolean, panels: JsonObject[] = []): JsonObject => ({
  id: 100 + y,
  type: 'row',
  title,
  collapsed,
  gridPos: { x: 0, y, w: 24, h: 1 },
  panels,
});

/** Each panel with its line and the rows around it, a star for a collapsed one. */
const places = (document: DashboardDocument) =>
  readDashboard(document).panels.map(({ title, box, place }) =>
    [title, box?.y, ...place.map((around) => `${around.title}${around.collapsed ? '*' : ''}`)].join(' ')
  );
const rowLines = ({ spec }: DashboardDocument) =>
  (spec.panels as Array<{ title: string; type: string; gridPos: { y: number } }>).flatMap(({ title, type, gridPos }) =>
    type === 'row' ? [`${title} ${gridPos.y}`] : []
  );

describe('classic', () => {
  test('what follows a collapsed row belongs to it, also when it is empty', () => {
    const document = classicWith([
      panel(1, 0),
      row('R', 4, true, [panel(2, 5)]),
      panel(3, 5),
      row('Empty', 9, true),
      panel(4, 10),
      row('Open', 14, false),
      panel(5, 15),
    ]);
    expect(places(document)).toEqual(['P1 0', 'P2 5 R*', 'P3 5 R*', 'P4 10 Empty*', 'P5 15 Open']);
    expect(summarizeDashboard(document, 10_000)).toContain(
      'panel 4 "P4", type "stat", in collapsed row "Empty", 24x4 at 0,10\npanel 5 "P5", type "stat", in row "Open", '
    );
  });

  test.each<[string, JsonObject[], string[], string[]]>([
    [
      'before several closed rows at the end',
      [row('Open', 0, false), panel(1, 1), row('A', 5, true, [panel(2, 6)]), row('B', 6, true, [panel(3, 7)])],
      ['P1 1 Open', 'New 5 Open', 'P2 11 A*', 'P3 12 B*'],
      ['Open 0', 'A 10', 'B 11'],
    ],
    [
      'in the last open row, not in a closed one before it or after it',
      [row('A', 0, true), row('Open', 1, false), row('B', 2, true), panel(1, 3)],
      ['New 2 Open', 'P1 8 B*'],
      ['A 0', 'Open 1', 'B 7'],
    ],
    [
      'at the top, when all rows are closed',
      [panel(1, 0), row('A', 4, true, [panel(2, 5)]), panel(3, 5), row('B', 9, true)],
      ['P1 0', 'New 4', 'P2 10 A*', 'P3 10 A*'],
      ['A 9', 'B 14'],
    ],
    [
      'at the top, when there is nothing but closed rows',
      [row('A', 0, true, [panel(1, 1)]), row('B', 1, true)],
      ['New 0', 'P1 6 A*'],
      ['A 5', 'B 6'],
    ],
    [
      'in the last row, when that is open',
      [row('A', 0, true, [panel(1, 1)]), row('Open', 1, false)],
      ['P1 1 A*', 'New 2 Open'],
      ['A 0', 'Open 1'],
    ],
  ])('a new panel goes %s', (_, panels, expected, rows) => {
    const changed = edit(classicWith(panels), add());
    expect(places(changed)).toEqual(expected);
    expect(rowLines(changed)).toEqual(rows);
  });

  const closed = classicWith([
    row('A', 0, true, [panel(1, 1, 20)]),
    panel(2, 1),
    row('B', 5, true, [panel(3, 6)]),
    panel(4, 6),
  ]);

  test('a named panel after a closed row takes the new one with it, below all that the row holds', () => {
    const changed = edit(closed, add(2));
    expect(places(changed)).toEqual(['P1 1 A*', 'P2 1 A*', 'New 21 A*', 'P3 27 B*', 'P4 27 B*']);
    expect(rowLines(changed)).toEqual(['A 0', 'B 26']);
    expect(diffDashboards(closed, changed).changes[0]).toMatchObject({
      setting: 'Panel "New"',
      after: 'stat panel in collapsed row "A"',
    });
  });

  test('a new panel inside a closed row moves what follows that row only when it is in the way', () => {
    expect(rowLines(edit(closed, add(1)))).toEqual(['A 0', 'B 5']);
    const high = classicWith([row('A', 0, true, [panel(1, 1, 2)]), panel(2, 3), row('B', 7, true), panel(3, 8)]);
    const changed = edit(high, add(1));
    expect(places(changed)).toEqual(['P1 1 A*', 'New 3 A*', 'P2 8 A*', 'P3 13 B*']);
    expect(rowLines(changed)).toEqual(['A 0', 'B 12']);
  });

  test('a panel that grows does not pass the next row', () => {
    const document = classicWith([
      panel(1, 0, 8, 12),
      panel(2, 0, 4, 12, 12),
      row('A', 8, true, [panel(3, 9)]),
      panel(4, 9, 4, 12),
      panel(5, 9, 2, 12, 12),
      row('B', 13, true),
    ]);
    const top = edit(document, resize(2, 'full'));
    expect(places(top)).toEqual(['P1 0', 'P2 8', 'P3 13 A*', 'P4 13 A*', 'P5 13 A*']);
    expect(rowLines(top)).toEqual(['A 12', 'B 17']);
    const inClosed = edit(document, resize(5, 'full'));
    expect(places(inClosed)).toEqual(['P1 0', 'P2 0', 'P3 9 A*', 'P4 9 A*', 'P5 13 A*']);
    expect(rowLines(inClosed)).toEqual(['A 8', 'B 15']);
  });

  test('a removed panel leaves the others in their rows', () => {
    const changed = edit(closed, { action: 'remove_panel', panel_id: 2 }, { action: 'remove_panel', panel_id: 3 });
    expect(places(changed)).toEqual(['P1 1 A*', 'P4 6 B*']);
  });

  test('the diff says when a row is closed or opened, and when a panel gets into one', () => {
    const before = classicWith([row('A', 0, false), panel(1, 1)]);
    const after = classicWith([row('A', 0, true), panel(1, 1)]);
    expect(diffDashboards(before, after).changes).toContainEqual({
      setting: 'Panel "P1": place',
      before: 'in row "A"',
      after: 'in collapsed row "A"',
    });
    const moved = classicWith([panel(1, 1), row('A', 5, true)]);
    expect(diffDashboards(moved, after).changes).toContainEqual({
      setting: 'Panel "P1": place',
      before: 'outside of any row',
      after: 'in collapsed row "A"',
    });
  });
});

describe('v2', () => {
  const rows = (...closed: boolean[]): RowsLayoutKind => ({
    kind: 'RowsLayout',
    spec: {
      rows: closed.map((collapse, index) => ({
        kind: 'RowsLayoutRow',
        spec: { title: `R${index}`, collapse, layout: { kind: 'GridLayout', spec: { items: [] } } },
      })),
    },
  });

  test.each<[string, boolean[], string]>([
    ['the last open one, before several closed ones', [false, false, true, true], 'R1'],
    ['an open one at the end', [true, false], 'R1'],
    ['the last one, when all are closed', [true, true], 'R1*'],
    ['the only one, closed', [true], 'R0*'],
  ])('a new panel goes into a row: %s', (_, closed, expected) => {
    const changed = edit(v2Sample(rows(...closed)), add());
    expect(places(changed).find((place) => place.startsWith('New'))).toBe(`New 0 ${expected}`);
  });

  test('tabs stay as they are: the last tab, and in it the last open row', () => {
    const layout = {
      kind: 'TabsLayout' as const,
      spec: {
        tabs: [rows(false), rows(false, true)].map((inner, index) => ({
          kind: 'TabsLayoutTab' as const,
          spec: { title: `T${index}`, layout: inner },
        })),
      },
    };
    expect(places(edit(v2Sample(layout), add())).find((place) => place.startsWith('New'))).toBe('New 0 T1 R0');
  });

  test('the diff and the summary name a closed row', () => {
    const before = v2Sample(rows(true));
    const changed = edit(before, add());
    expect(diffDashboards(before, changed).changes[0].after).toBe('stat panel in collapsed row "R0"');
    expect(summarizeDashboard(changed, 10_000)).toContain('"New", type "stat", in collapsed row "R0", 24x5 at 0,0');
    const opened = setIn(changed.spec, ['layout', 'spec', 'rows', 0, 'spec', 'collapse'], false) as JsonObject;
    expect(diffDashboards(changed, { format: 'v2', spec: opened }).changes).toContainEqual({
      setting: 'Panel "New": place',
      before: 'in collapsed row "R0"',
      after: 'in row "R0"',
    });
  });
});
