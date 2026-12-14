import { expect, test } from 'bun:test';
import { diffDashboards, formatSpec } from './diff';
import {
  openDashboard,
  readDashboard,
  type DashboardDocument,
  type DashboardFormat,
  type SavedPanel,
} from './document';
import { applyEdits } from './edit';
import { getIn, removeIn, type JsonObject, type JsonPath } from './json';
import { applyPatch, expectNoOverlap, freeze, randomSource, resolve } from './testDashboards';
import { visibleText } from './visible';

const SEED = 20261211;
const ROUNDS = 400;

type Random = (below: number) => number;

test.each<DashboardFormat>(['classic', 'v2'])(
  'random edits of random %s dashboards change only what they name',
  (format) => {
    const random = randomSource(SEED);
    for (let round = 0; round < ROUNDS; round++) {
      // frozen, so a write to the input throws
      const before = openDashboard(format, freeze(JSON.parse(JSON.stringify(randomSpec(format, random)))));
      const copy = JSON.stringify(before.spec);
      const edit = randomEdit(before, random);
      const after = applyEdits(before, [edit], resolve);
      const where = `round ${round}: ${JSON.stringify(edit)}`;
      try {
        expect(JSON.stringify(before.spec)).toBe(copy);
        expectRestUntouched(before, after, edit);
        expectCompleteDiff(before, after);
        if (edit.action === 'add_panel') {
          const { panels } = readDashboard(after);
          const added = panels.find(({ title }) => title === 'Added')!;
          for (const { box } of panels.filter((panel) => panel !== added && placeOf(panel) === placeOf(added))) {
            expectNoOverlap(added.box && box ? [added.box, box] : []);
          }
          if (edit.after_panel_id === undefined) {
            expectOpenRow(after, added);
          }
        }
        expectRowsKept(before, after);
      } catch (error) {
        throw new Error(where, { cause: error });
      }
    }
  }
);

const placeOf = ({ place }: SavedPanel) => JSON.stringify(place);

interface RawPanel {
  id?: number;
  type: string;
  title: string;
  collapsed?: boolean;
  gridPos: { x: number; y: number; w: number; h: number };
  panels?: RawPanel[];
}

/** The panels of each classic row, found without the code under test. The lines count from the row. */
function rowsOf(panels: RawPanel[]): Map<unknown, { row: string; line: number }> {
  let row: RawPanel | undefined;
  const found = new Map<unknown, { row: string; line: number }>();
  for (const panel of panels) {
    row = panel.type === 'row' ? panel : row;
    for (const own of panel.type === 'row' ? (panel.panels ?? []) : [panel]) {
      const name = row ? `${row.title} ${row.collapsed === true}` : 'top';
      found.set(own.id, { row: name, line: own.gridPos.y - (row?.gridPos.y ?? 0) });
    }
  }
  return found;
}

/** No panel gets into another row, also not when Grafana sorts the panels by their lines before it makes the rows. */
function expectRowsKept(before: DashboardDocument, after: DashboardDocument): void {
  if (after.format === 'v2') {
    return;
  }
  const list = after.spec.panels as RawPanel[];
  const [old, next] = [rowsOf(before.spec.panels as RawPanel[]), rowsOf(list)];
  const sorted = rowsOf([...list].sort((a, b) => a.gridPos.y - b.gridPos.y || a.gridPos.x - b.gridPos.x));
  const changed = new Set([...next].filter(([id, { line }]) => old.get(id)?.line !== line).map(([, { row }]) => row));
  // only the row that the edit is about has panels on other lines than before
  expect(changed.size).toBeLessThanOrEqual(1);
  for (const { id, place } of readDashboard(after).panels) {
    const row = next.get(id)?.row;
    expect(place.length > 0 ? `${place[0].title} ${place[0].collapsed === true}` : 'top').toBe<typeof row>(row);
    expect(sorted.get(id)?.row).toBe(row);
    expect(old.get(id)?.row ?? row).toBe(row);
  }
  expectNoOverlap(list.map(({ gridPos: { x, y, w, h } }) => ({ x, y, width: w, height: h })));
}

/** A panel without a named neighbor goes into a closed row only when v2 leaves no other. */
function expectOpenRow({ format, spec }: DashboardDocument, { place, itemPath = [] }: SavedPanel): void {
  if (format === 'classic') {
    expect(place.some(({ collapsed }) => collapsed)).toBe(false);
    return;
  }
  itemPath.forEach((step, index) => {
    if (step === 'rows') {
      const open = (getIn(spec, itemPath.slice(0, index + 1)) as unknown[]).map(
        (row) => getIn(row, ['spec', 'collapse']) !== true
      );
      expect(itemPath[index + 1]).toBe(open.includes(true) ? open.lastIndexOf(true) : open.length - 1);
    }
  });
}

function expectRestUntouched(before: DashboardDocument, after: DashboardDocument, edit: RandomEdit): void {
  if (edit.action === 'set_dashboard') {
    const paths: JsonPath[] = [['title'], ['tags']];
    expect(JSON.stringify(without(after, paths))).toBe(JSON.stringify(without(before, paths)));
    return;
  }
  if (edit.action.endsWith('variable')) {
    const list: JsonPath = before.format === 'classic' ? ['templating', 'list'] : ['variables'];
    expect(JSON.stringify(without(after, [list]))).toBe(JSON.stringify(without(before, [list])));
    const others = (document: DashboardDocument) =>
      (getIn(document.spec, list) as unknown[])
        .filter(
          (variable) => !['a', 'added'].includes(String(getIn(variable, ['name']) ?? getIn(variable, ['spec', 'name'])))
        )
        .map((variable) => JSON.stringify(variable));
    expect(others(after)).toEqual(others(before));
    return;
  }
  const touched = edit.action === 'add_panel' ? undefined : edit.panel_id;
  const text = (document: DashboardDocument) =>
    readDashboard(document)
      .panels.filter(({ id, title }) => id !== touched && title !== 'Added')
      .map(({ id, path, itemPath, box, place }) => {
        const raw = getIn(document.spec, path);
        const item = getIn(document.spec, itemPath ?? []);
        // a panel can move down, but its width, its height, its column and its place stay
        return [id, box && { ...box, y: 0 }, place, noLine(raw), noLine(item)].map((part) => JSON.stringify(part));
      });
  expect(text(after)).toEqual(text(before));
  const places: JsonPath[] = before.format === 'classic' ? [['panels']] : [['elements'], ['layout']];
  expect(JSON.stringify(without(after, places))).toBe(JSON.stringify(without(before, places)));
  if (edit.action === 'update_panel') {
    const named = (document: DashboardDocument) => {
      const { path } = readDashboard(document).panels.find(({ id }) => id === edit.panel_id)!;
      const own: JsonPath = document.format === 'classic' ? [] : ['spec', 'vizConfig', 'spec'];
      const title: JsonPath = document.format === 'classic' ? ['title'] : ['spec', 'title'];
      const paths = [title, [...own, 'fieldConfig', 'defaults', 'unit'], ['gridPos']];
      return JSON.stringify(paths.reduce<unknown>((spec, part) => removeIn(spec, part), getIn(document.spec, path)));
    };
    expect(named(after)).toBe(named(before));
  }
}

function without({ spec }: DashboardDocument, paths: JsonPath[]): unknown {
  return paths.reduce<unknown>((rest, path) => removeIn(rest, path), spec);
}

function noLine(value: unknown): unknown {
  return removeIn(removeIn(value, ['gridPos', 'y']), ['spec', 'y']);
}

function expectCompleteDiff(before: DashboardDocument, after: DashboardDocument): void {
  const diff = diffDashboards(before, after);
  expect(applyPatch(formatSpec(before.spec).split('\n'), diff.rawDiff).join('\n')).toBe(formatSpec(after.spec));
  expect(diff.isEmpty).toBe(JSON.stringify(before.spec) === JSON.stringify(after.spec));
  expect(diff.changes.length > 0).toBe(!diff.isEmpty);
  const old = new Map(
    readDashboard(before).panels.flatMap(({ id, queries }) => queries.map((query) => [`${id} ${query.refId}`, query]))
  );
  for (const { id, queries } of readDashboard(after).panels) {
    for (const query of queries) {
      if (JSON.stringify(old.get(`${id} ${query.refId}`)?.settings) !== JSON.stringify(query.settings)) {
        expect(diff.queries).toContainEqual(expect.objectContaining({ kind: 'panel', panelId: id, query }));
        expect(diff.changes.some((change) => change.after?.includes(visibleText(query.text ?? '')))).toBe(true);
      }
    }
  }
}

type RandomEdit = { action: string; panel_id?: number } & JsonObject;

function randomEdit(document: DashboardDocument, random: Random): RandomEdit {
  const { panels, variables } = readDashboard(document);
  const ids = panels.flatMap(({ id, itemPath }) => (id !== undefined && itemPath ? [id] : []));
  const id = ids[random(ids.length)];
  const hasBox = panels.some((panel) => panel.id === id && panel.box);
  const names = variables.map(({ name }) => name);
  const choices: RandomEdit[] = [
    { action: 'set_dashboard', title: `T${random(3)}`, tags: ['x'] },
    { action: 'add_variable', variable: { name: 'added', type: 'custom', values: ['1', '2'] } },
    { action: 'add_panel', panel: addedPanel(random) },
    ...(names.includes('a')
      ? [
          { action: 'update_variable', variable: { name: 'a', label: `L${random(2)}` } },
          { action: 'remove_variable', variable: { name: 'a' } },
        ]
      : []),
    ...(id === undefined
      ? []
      : [
          { action: 'add_panel', after_panel_id: id, panel: addedPanel(random) },
          { action: 'add_panel', after_panel_id: id, panel: addedPanel(random) },
          {
            action: 'update_panel',
            panel_id: id,
            panel: { title: `Panel ${random(4)}`, unit: ['s', 'short'][random(2)] },
          },
          { action: 'remove_panel', panel_id: id },
          ...(hasBox
            ? [{ action: 'update_panel', panel_id: id, panel: { size: ['quarter', 'half', 'full'][random(3)] } }]
            : []),
        ]),
  ];
  return choices[random(choices.length)];
}

function addedPanel(random: Random): JsonObject {
  const size = ['quarter', 'third', 'half', 'full'][random(4)];
  const queries = [{ query: `up{n="${random(1000)}"} # \u202e` }];
  return { title: 'Added', visualization: ['stat', 'timeseries'][random(2)], datasource: 'prom', queries, size };
}

/** Values that no reader expects. */
function oddValue(random: Random): unknown {
  return JSON.parse(
    ['null', '0', '""', '[]', '{}', '{"__proto__":{"a":1}}', '[[1],{"constructor":null}]', '"\\u202e\\\\u202e\\n"'][
      random(8)
    ]
  );
}

function withOddFields(value: JsonObject, random: Random): JsonObject {
  const entries = Object.entries(value);
  for (const key of ['__proto__', 'constructor', 'x', 'toString']) {
    if (random(6) === 0) {
      entries.splice(random(entries.length + 1), 0, [key, oddValue(random)]);
    }
  }
  return Object.fromEntries(entries);
}

function randomSpec(format: DashboardFormat, random: Random): JsonObject {
  return format === 'classic' ? randomClassic(random) : randomV2(random);
}

/** Lines of panels that do not overlap. */
function randomGrid(count: number, random: Random): Array<{ x: number; y: number; w: number; h: number }> {
  let [x, y, high] = [0, 0, 0];
  return Array.from({ length: count }, () => {
    const [w, h] = [[6, 8, 12, 24][random(4)], 2 + random(8)];
    if (x + w > 24) {
      [x, y, high] = [0, y + high + random(2), 0];
    }
    const box = { x, y, w, h };
    x += w + random(2) * 6;
    high = Math.max(high, h);
    return box;
  });
}

function randomPanel(id: number, random: Random): { title: string; options: JsonObject; fieldConfig: JsonObject } {
  return {
    title: `Panel ${id % 4}`,
    options: withOddFields({ legend: { showLegend: true } }, random),
    fieldConfig: { defaults: withOddFields({ unit: 'short' }, random), overrides: [] },
  };
}

function randomClassic(random: Random): JsonObject {
  let id = 0;
  const panel = (gridPos: object): JsonObject =>
    withOddFields(
      {
        id: ++id,
        type: 'timeseries',
        gridPos,
        datasource: [{ type: 'prometheus', uid: 'prom' }, 'Old name', null][random(3)],
        targets: Array.from({ length: random(3) }, (_, index) =>
          withOddFields({ refId: 'AB'[index], expr: `m${random(9)}{v="$a"}` }, random)
        ),
        ...randomPanel(id, random),
      },
      random
    );
  let line = 0;
  const grid = (count: number) => randomGrid(count, random).map((box) => ({ ...box, y: box.y + line }));
  const below = (boxes: ReturnType<typeof grid>) => {
    line = Math.max(line, ...boxes.map(({ y, h }) => y + h));
    return boxes.map(panel);
  };
  const top = below(grid(random(9)));
  const rows = Array.from({ length: random(5) }, (_, index) => {
    const gridPos = { x: 0, y: line++, w: 24, h: 1 };
    const collapsed = random(3) > 0;
    // these take no lines on the dashboard, so the panels after a closed row can stand on the same ones
    const inside = collapsed ? grid(random(4)).map(panel) : [];
    const row = { id: 90 + index, type: 'row', title: `Row ${index}`, gridPos, collapsed, panels: inside };
    return [row, ...below(grid(random(4)))];
  });
  return withOddFields(
    {
      title: 'T0',
      tags: ['x'],
      panels: [...top, ...rows.flat()],
      templating: {
        list: [
          withOddFields({ name: 'a', type: 'custom', query: 'x,y' }, random),
          { name: 'b', type: 'constant', query: '$a' },
        ],
      },
      schemaVersion: 39,
    },
    random
  );
}

function randomV2(random: Random): JsonObject {
  const elements: JsonObject = {};
  const element = () => {
    const id = Object.keys(elements).length + 1;
    const { title, ...config } = randomPanel(id, random);
    const query = {
      kind: 'DataQuery',
      group: 'prometheus',
      datasource: { name: 'prom' },
      spec: { expr: `m${random(9)}{v="$a"}` },
    };
    elements[`e${id}`] = {
      kind: 'Panel',
      spec: withOddFields(
        {
          id,
          title,
          data: {
            kind: 'QueryGroup',
            spec: { queries: [{ kind: 'PanelQuery', spec: { refId: 'A', hidden: false, query } }] },
          },
          vizConfig: { kind: 'VizConfig', group: 'timeseries', spec: config },
        },
        random
      ),
    };
    return { kind: 'ElementReference', name: `e${id}` };
  };
  const layout = (depth: number): JsonObject => {
    const kind = random(depth > 2 ? 2 : 4);
    if (kind === 0) {
      const items = randomGrid(1 + random(5), random).map(({ x, y, w, h }) => ({
        kind: 'GridLayoutItem',
        spec: withOddFields({ x, y, width: w, height: h, element: element() }, random),
      }));
      return { kind: 'GridLayout', spec: { items } };
    }
    if (kind === 1) {
      const items = Array.from({ length: 1 + random(3) }, () => ({
        kind: 'AutoGridLayoutItem',
        spec: { element: element() },
      }));
      return { kind: 'AutoGridLayout', spec: withOddFields({ items }, random) };
    }
    const [name, list] = kind === 2 ? ['RowsLayout', 'rows'] : ['TabsLayout', 'tabs'];
    const groups = Array.from({ length: 1 + random(3) }, () => ({
      kind: `${name}${kind === 2 ? 'Row' : 'Tab'}`,
      // each place has another title, because the test tells grids apart by it
      spec: withOddFields(
        {
          title: `Group ${random(1_000_000)}`,
          ...(kind === 2 && { collapse: random(3) > 0 }),
          layout: layout(depth + 1),
        },
        random
      ),
    }));
    return { kind: name, spec: { [list]: groups } };
  };
  const variable = (name: string, query: string) => ({
    kind: 'CustomVariable',
    spec: withOddFields({ name, query }, random),
  });
  return withOddFields(
    { title: 'T0', tags: ['x'], layout: layout(0), elements, variables: [variable('a', 'x,y'), variable('b', '$a')] },
    random
  );
}
