import { canonicalJson } from '../../agent/schema';
import {
  PATHS,
  layoutChildren,
  readDashboard,
  type DashboardContent,
  type DashboardDocument,
  type Place,
  type SavedPanel,
} from './document';
import { getIn, listOf, objectOf, omit, textOf, type JsonPath } from './json';

export interface DashboardChanges {
  added: SavedPanel[];
  removed: SavedPanel[];
  changed: Array<{ before: SavedPanel; after: SavedPanel; settings: string[]; movedOnly: boolean }>;
  dashboard: string[];
  addedRows: string[];
  removedRows: string[];
}

export function classifyDashboardChange(
  before: DashboardDocument | null,
  after: DashboardDocument | null
): DashboardChanges {
  const old = before && readDashboard(before);
  const next = after && readDashboard(after);
  const { added, removed, matched } = pairItems(old?.panels ?? [], next?.panels ?? [], panelKey);
  const rows = pairItems(readRows(before), readRows(after), ({ key }) => key);
  const dashboard =
    before && after ? changedSettings(dashboardSettings(before, old), dashboardSettings(after, next)) : [];
  if (old && next && old.title !== next.title) {
    dashboard.unshift(`Dashboard title “${old.title}” → “${next.title}”`);
  }
  if (rows.matched.some(([a, b]) => differs(a.settings, b.settings))) {
    dashboard.push('Row settings changed');
  }
  const changed: DashboardChanges['changed'] = [];
  if (before && after) {
    for (const [a, b] of matched) {
      const oldPanel = panelSettings(before, a);
      const newPanel = panelSettings(after, b);
      const settings = changedSettings(oldPanel.settings, newPanel.settings);
      if (settings.length === 0 && differs(oldPanel.definition, newPanel.definition)) {
        settings.push('Panel settings');
      }
      if (settings.length || differs(panelPosition(before, a), panelPosition(after, b))) {
        changed.push({ before: a, after: b, settings, movedOnly: settings.length === 0 });
      }
    }
  }
  return {
    added,
    removed,
    changed,
    dashboard,
    addedRows: rows.added.map(titleOf),
    removedRows: rows.removed.map(titleOf),
  };
}

function differs(a: unknown, b: unknown): boolean {
  return a !== b && canonicalJson(a) !== canonicalJson(b);
}

function changedSettings(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return Object.keys(before).filter((key) => differs(before[key], after[key]));
}

function pairItems<T>(before: T[], after: T[], keyOf: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of before) {
    const key = keyOf(item);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  const remaining = new Set(before);
  const added: T[] = [];
  const matched: Array<[T, T]> = [];
  for (const item of after) {
    const previous = groups.get(keyOf(item))?.shift();
    if (previous === undefined) {
      added.push(item);
    } else {
      remaining.delete(previous);
      matched.push([previous, item]);
    }
  }
  return { added, removed: [...remaining], matched };
}

function panelKey({ path, id, title }: SavedPanel): string {
  if (path[0] === 'elements') {
    return `element:${path[1]}`;
  }
  return id === undefined ? `title:${title}` : `id:${id}`;
}

const places = (place: Place[]) => place.map(({ kind, title }) => [kind, title]);
const titleOf = ({ title }: { title: string }) => title || 'Untitled row';

function panelPosition({ format, spec }: DashboardDocument, panel: SavedPanel): unknown {
  const position =
    format === 'classic' ? getIn(spec, [...panel.path, 'gridPos']) : (panel.box ?? panel.itemPath?.at(-1));
  return [places(panel.place), position];
}

function panelSettings({ format, spec }: DashboardDocument, panel: SavedPanel) {
  const definition = getIn(spec, panel.path);
  const paths = PATHS[format].panel;
  const field = (path: JsonPath) => getIn(definition, path);
  const itemSettings =
    format === 'v2' && panel.itemPath
      ? omit(objectOf(getIn(spec, [...panel.itemPath, 'spec'])), ['x', 'y', 'width', 'height', 'element'])
      : {};
  const queryOptions =
    format === 'classic'
      ? ['datasource', 'interval', 'maxDataPoints', 'timeFrom', 'timeShift'].map((key) => field([key]))
      : field(['spec', 'data', 'spec', 'queryOptions']);
  return {
    settings: {
      Title: panel.title,
      'Visualization type': [panel.visualization, panel.libraryPanel],
      Query: [field(paths.queries), queryOptions],
      Unit: [field([...paths.fieldConfig, 'defaults', 'unit']), field([...paths.options, 'yAxis', 'unit'])],
      Thresholds: field([...paths.fieldConfig, 'defaults', 'thresholds']),
      Description: panel.description,
    },
    definition: [format === 'classic' ? omit(objectOf(definition), ['gridPos']) : definition, itemSettings],
  };
}

function dashboardSettings(
  document: DashboardDocument | null,
  content: DashboardContent | null
): Record<string, unknown> {
  const spec = document?.spec;
  const time =
    document?.format === 'v2'
      ? objectOf(spec?.timeSettings)
      : {
          time: spec?.time,
          timepicker: spec?.timepicker,
          timezone: spec?.timezone,
          refresh: spec?.refresh,
          weekStart: spec?.weekStart,
        };
  return {
    'Dashboard description changed': content?.description || '',
    'Dashboard tags changed': content?.tags ?? [],
    'Dashboard variables changed': (content?.variables ?? []).map(({ path, place }) => [
      places(place),
      getIn(spec, path),
    ]),
    'Dashboard time settings changed': time,
    'Dashboard links changed': listOf(spec?.links),
    'Dashboard annotations changed': listOf(
      getIn(spec, document?.format === 'v2' ? ['annotations'] : ['annotations', 'list'])
    ),
  };
}

interface Row {
  key: string;
  title: string;
  settings: unknown;
}

function readRows(document: DashboardDocument | null): Row[] {
  if (!document) {
    return [];
  }
  if (document.format === 'classic') {
    return listOf(document.spec.panels).flatMap((panel) => {
      const { id, type, title } = objectOf(panel);
      if (type !== 'row') {
        return [];
      }
      return [
        {
          key: typeof id === 'number' ? `id:${id}` : `title:${textOf(title)}`,
          title: textOf(title),
          settings: omit(objectOf(panel), ['panels', 'gridPos']),
        },
      ];
    });
  }
  const rows: Row[] = [];
  const visit = (layout: unknown, parents: string[]) => {
    const children = layoutChildren(layout);
    if (!children || children.list === 'items') {
      return;
    }
    for (const child of children.children) {
      const spec = objectOf(getIn(child, ['spec']));
      const title = textOf(spec.title);
      const place = [...parents, children.list, title];
      if (children.list === 'rows') {
        rows.push({ key: JSON.stringify(place), title, settings: omit(spec, ['layout', 'variables', 'annotations']) });
      }
      visit(spec.layout, place);
    }
  };
  visit(document.spec.layout, []);
  return rows;
}
