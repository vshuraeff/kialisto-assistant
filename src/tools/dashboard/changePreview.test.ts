import { describe, expect, it } from 'bun:test';
import { classifyDashboardChange } from './changePreview';
import { openDashboard, type DashboardDocument } from './document';
import { removeIn, setIn, type JsonPath } from './json';
import { AUTO_GRID, TABS, classicWith, freeze, v2Sample } from './testDashboards';

function update(document: DashboardDocument, path: JsonPath, value: unknown) {
  return openDashboard(document.format, setIn(document.spec, path, value));
}

describe('classifyDashboardChange', () => {
  it('finds added and removed panels in classic rows and reports empty rows', () => {
    const before = classicWith([
      { id: 1, type: 'row', title: 'Old row', collapsed: true, panels: [{ id: 2, title: 'Old panel' }] },
      { id: 3, title: 'Kept' },
      { id: 4, type: 'row', title: 'Old empty row' },
    ]);
    const after = classicWith([
      { id: 5, type: 'row', title: 'New row', collapsed: true, panels: [{ id: 6, title: 'New panel' }] },
      { id: 3, title: 'Kept' },
      { id: 7, type: 'row', title: 'New empty row' },
    ]);
    const changes = classifyDashboardChange(before, after);
    expect(changes.added).toMatchObject([{ title: 'New panel', place: [{ title: 'New row' }] }]);
    expect(changes.removed).toMatchObject([{ title: 'Old panel', place: [{ title: 'Old row' }] }]);
    expect(changes.addedRows).toEqual(['New row', 'New empty row']);
    expect(changes.removedRows).toEqual(['Old row', 'Old empty row']);
  });

  it('reports classic visualization settings and separates resize-only changes', () => {
    const gridPos = { x: 0, y: 0, w: 12, h: 6 };
    const panel = { id: 1, title: 'CPU', type: 'timeseries', gridPos, targets: [{ refId: 'A', expr: 'up' }] };
    const other = { id: 2, title: 'Memory', type: 'stat', gridPos: { ...gridPos, x: 12 } };
    const before = classicWith([panel, other]);
    const after = classicWith([
      {
        ...panel,
        title: 'CPU utilization',
        type: 'gauge',
        targets: [{ refId: 'A', expr: 'cpu' }],
        fieldConfig: { defaults: { unit: 'percent', thresholds: { steps: [{ value: 80, color: 'red' }] } } },
      },
      { ...other, gridPos: { ...other.gridPos, w: 8 } },
    ]);
    const { changed } = classifyDashboardChange(before, after);
    expect(changed).toMatchObject([
      {
        before: { title: 'CPU' },
        after: { title: 'CPU utilization' },
        settings: ['Title', 'Visualization type', 'Query', 'Unit', 'Thresholds'],
        movedOnly: false,
      },
      { before: { id: 2 }, after: { id: 2 }, settings: [], movedOnly: true },
    ]);
  });

  it('matches unnumbered classic panels that keep their title after an insertion', () => {
    const kept = { title: 'Kept', type: 'stat' };
    const before = classicWith([{ title: 'Removed', type: 'stat' }, kept]);
    const after = classicWith([
      { ...kept, options: { colorMode: 'background' } },
      { title: 'Added', type: 'stat' },
    ]);
    const changes = classifyDashboardChange(before, after);
    expect(changes.added.map(({ title }) => title)).toEqual(['Added']);
    expect(changes.removed.map(({ title }) => title)).toEqual(['Removed']);
    expect(changes.changed).toMatchObject([
      { before: { title: 'Kept' }, after: { title: 'Kept' }, movedOnly: false, settings: ['Panel settings'] },
    ]);
  });

  it('reports ordinary dashboard changes without reporting panel changes', () => {
    const before = classicWith([]);
    const after = classicWith([], {
      title: 'Production',
      templating: { list: [{ name: 'env', type: 'custom', query: 'prod,staging' }] },
      time: { from: 'now-6h', to: 'now' },
      links: [{ title: 'Runbook', url: 'https://example.com/runbook' }],
    });
    expect(classifyDashboardChange(before, after)).toEqual({
      added: [],
      removed: [],
      changed: [],
      addedRows: [],
      removedRows: [],
      dashboard: [
        'Dashboard title “Test” → “Production”',
        'Dashboard variables changed',
        'Dashboard time settings changed',
        'Dashboard links changed',
      ],
    });
  });

  it('matches an unnumbered v2 element across a title change, and detects a grid move', () => {
    const sample = v2Sample();
    const path = ['elements', 'cpu', 'spec'];
    const before = openDashboard('v2', removeIn(sample.spec, [...path, 'id']));
    const renamed = update(before, [...path, 'title'], 'CPU usage');
    const after = update(renamed, ['layout', 'spec', 'items', 2, 'spec', 'y'], 20);
    const changes = classifyDashboardChange(before, after);
    expect(changes.added).toEqual([]);
    expect(changes.removed).toEqual([]);
    expect(changes.changed).toMatchObject([
      { before: { title: 'CPU' }, after: { title: 'CPU usage' }, settings: ['Title'], movedOnly: false },
      { before: { title: 'Shared' }, after: { title: 'Shared' }, settings: [], movedOnly: true },
    ]);
  });

  it('detects v2 query and unit changes without treating a layout item setting as a move', () => {
    const before = v2Sample();
    const panel = ['elements', 'panel-1', 'spec'];
    const queried = update(before, [...panel, 'data', 'spec', 'queries', 0, 'spec', 'query', 'spec', 'expr'], 'up');
    const unit = update(queried, [...panel, 'vizConfig', 'spec', 'fieldConfig', 'defaults', 'unit'], 'reqps');
    const after = update(unit, ['layout', 'spec', 'items', 1, 'spec', 'repeat', 'value'], 'job');
    expect(classifyDashboardChange(before, after).changed).toMatchObject([
      { after: { id: 1 }, settings: ['Query', 'Unit'], movedOnly: false },
      { after: { id: 5 }, settings: ['Panel settings'], movedOnly: false },
    ]);
  });

  it('detects ordering changes in v2 auto-grid placements', () => {
    const before = v2Sample(AUTO_GRID);
    const [first, second, third] = AUTO_GRID.spec.items;
    const after = update(before, ['layout', 'spec', 'items'], [second, first, third]);
    expect(classifyDashboardChange(before, after).changed).toMatchObject([
      { after: { id: 5 }, settings: [], movedOnly: true },
      { after: { id: 1 }, settings: [], movedOnly: true },
    ]);
  });

  it('classifies v2 creation and its undo including a row inside an otherwise empty tab', () => {
    const empty = {
      kind: 'RowsLayoutRow',
      spec: { title: 'Empty row', layout: { kind: 'AutoGridLayout', spec: { items: [] } } },
    };
    const doc = v2Sample(TABS);
    const document = update(doc, ['layout', 'spec', 'tabs', 1, 'spec', 'layout', 'spec', 'rows'], [empty]);
    const created = classifyDashboardChange(null, freeze(document));
    expect(created.added.map(({ title }) => title)).toEqual(['Requests', 'CPU', 'Shared']);
    expect(created.added[0].place).toMatchObject([{ title: 'Overview' }, { title: 'First' }]);
    expect(created.addedRows).toEqual(['First', 'Second', 'Empty row']);
    const undone = classifyDashboardChange(document, null);
    expect(undone.removed).toEqual(created.added);
    expect(undone.removedRows).toEqual(created.addedRows);
    expect(undone.changed).toEqual([]);
  });

  it('ignores JSON object member order', () => {
    const before = classicWith([{ id: 1, options: { a: 1, b: 2 } }]);
    const after = classicWith([{ options: { b: 2, a: 1 }, id: 1 }]);
    expect(classifyDashboardChange(before, after).changed).toEqual([]);
  });
});
