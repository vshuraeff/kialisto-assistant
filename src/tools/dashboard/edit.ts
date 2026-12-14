import {
  parseDashboard,
  parseEdit,
  plainDescription,
  requireTime,
  type DashboardEdit,
  type DashboardSettings,
  type PanelChange,
  type PanelDescription,
  type Size,
  VISUALIZATIONS,
} from './description';
import {
  layoutChildren,
  occupiedBox,
  openDashboard,
  PATHS,
  readBox,
  readDashboard,
  type DashboardDocument,
  type DashboardFormat,
  type SavedPanel,
  type SavedQuery,
} from './document';
import { DashboardError } from './error';
import {
  getIn,
  insertAt,
  isSame,
  lastIndexWhere,
  listOf,
  objectOf,
  removeIn,
  setIn,
  type JsonObject,
  type JsonPath,
} from './json';
import { bottom, packRows, placeAfter, resize, type Box, type Placement } from './layout';
import { changeQueries } from './panelQueries';
import { isSqlType } from './queries';
import { requireDataSource, type ResolveDataSource } from './sources';
import { addVariable, findVariable, updateVariable } from './variables';
import {
  applySettings,
  changeVisualization,
  newLook,
  PLUGIN_VERSION,
  QUERYLESS,
  usualSize,
  type Look,
} from './visualizations';
import { quoted } from './visible';

/** The classic schema of Grafana 13.4. */
export const SCHEMA_VERSION = 42;

const WIDTHS: Record<Size, number> = { quarter: 6, third: 8, half: 12, full: 24 };

/** Builds a new dashboard from a DASHBOARD_SCHEMA description. It has no uid unless one is given. */
export function createDashboard(description: unknown, resolve: ResolveDataSource, uid?: string): DashboardDocument {
  const { variables = [], panels, ...settings } = parseDashboard(description);
  const start = openDashboard('classic', {
    ...(uid !== undefined && { uid }),
    title: '',
    tags: [],
    schemaVersion: SCHEMA_VERSION,
    time: { from: 'now-6h', to: 'now' },
    templating: { list: [] },
    panels: [],
  });
  let spec = changeDashboard(start, settings);
  for (const variable of variables) {
    spec = addVariable({ format: 'classic', spec }, variable, resolve);
  }
  const boxes = packRows(
    panels.map(({ visualization, size }) => ({
      ...usualSize(visualization),
      ...(size && { width: WIDTHS[size] }),
      isFixed: size !== undefined,
    }))
  );
  const built = panels.map((panel, index) =>
    inPart(`Panel ${index + 1}`, () =>
      setBox('classic', newPanel('classic', index + 1, panel, resolve, boxes[index].width), boxes[index])
    )
  );
  return { format: 'classic', spec: { ...spec, panels: built } };
}

/**
 * Applies EDIT_SCHEMA changes in order and gives a new document. It changes what the edits name and nothing else, or
 * throws a DashboardError and changes nothing. Two exceptions in update_panel keep generated text true: a description
 * that still equals the default of the panel before the change becomes the default after it (withDefaultDescription),
 * and a series name that still equals the grouping of the old query follows a new query (changedQuerySettings).
 */
export function applyEdits(document: DashboardDocument, edits: unknown, resolve: ResolveDataSource): DashboardDocument {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new DashboardError('edits must be a list with one or more changes.');
  }
  // several new panels after the same one keep the order of the edits
  const lastAfter = new Map<number, number>();
  return edits.reduce<DashboardDocument>(
    (current, value, index) =>
      inPart(`Edit ${index + 1}`, () => ({
        format: current.format,
        spec: applyEdit(current, parseEdit(value), resolve, lastAfter),
      })),
    document
  );
}

/** Says which part of a longer description an error belongs to. */
function inPart<T>(part: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw error instanceof DashboardError ? new DashboardError(`${part}: ${error.message}`) : error;
  }
}

function applyEdit(
  document: DashboardDocument,
  edit: DashboardEdit,
  resolve: ResolveDataSource,
  lastAfter: Map<number, number>
): JsonObject {
  const { action, panel_id = 0, after_panel_id: after, panel = {}, variable = { name: '' }, ...settings } = edit;
  switch (action) {
    case 'add_panel': {
      const id = nextPanelId(document);
      const anchor = after === undefined ? undefined : (lastAfter.get(after) ?? after);
      if (after !== undefined) {
        lastAfter.set(after, id);
      }
      return addPanel(document, id, panel as PanelDescription, anchor, resolve);
    }
    case 'update_panel':
      return updatePanel(document, panel_id, panel, resolve);
    case 'remove_panel':
      return removePanel(document, panel_id);
    case 'set_dashboard':
      return changeDashboard(document, settings);
    case 'add_variable':
      return addVariable(document, variable, resolve);
    case 'update_variable':
      return updateVariable(document, variable, resolve);
    case 'remove_variable':
      return removeIn(document.spec, findVariable(document, variable.name).path) as JsonObject;
  }
}

function changeDashboard({ format, spec }: DashboardDocument, settings: DashboardSettings): JsonObject {
  const { title, description, tags, time_from, time_to } = settings;
  if (title?.trim() === '') {
    throw new DashboardError('title is empty. Write a title.');
  }
  const paths = PATHS[format].dashboard;
  const changes: Array<[JsonPath, unknown]> = [
    [paths.title, title],
    [paths.description, description],
    [paths.tags, tags],
    [paths.from, time_from && requireTime(time_from, 'time_from')],
    [paths.to, time_to && requireTime(time_to, 'time_to')],
  ];
  return changes
    .filter(([, value]) => value !== undefined)
    .reduce<unknown>((result, [path, value]) => setIn(result, path, value), spec) as JsonObject;
}

function findPanel(document: DashboardDocument, id: number): SavedPanel {
  const { panels } = readDashboard(document);
  const found = panels.filter((panel) => panel.id === id);
  if (found.length !== 1) {
    const names = panels.slice(0, 30).map((panel) => `${panel.id ?? 'without id'} ${quoted(panel.title, 60)}`);
    throw new DashboardError(
      found.length > 1
        ? `Several panels have the id ${id}. Change them in Grafana.`
        : `There is no panel with the id ${id}. ${names.length > 0 ? `Panels: ${names.join(', ')}` : 'The dashboard has none'}.`
    );
  }
  return found[0];
}

/**
 * Rows count too: in classic JSON they share the ids with the panels. So do ids that a query or an annotation still
 * names after the panel is gone, because they would mean the new one.
 */
function nextPanelId(document: DashboardDocument): number {
  const { format, spec } = document;
  const panels =
    format === 'v2'
      ? Object.values(objectOf(spec.elements)).map((element) => getIn(element, ['spec']))
      : listOf(spec.panels).flatMap((panel) => [panel, ...listOf(getIn(panel, ['panels']))]);
  const saved = readDashboard(document);
  const filter = [...(format === 'v2' ? ['spec'] : []), 'filter', 'ids'];
  const named = [
    ...saved.panels.flatMap(({ queries }) => queries.map(({ settings }) => settings.panelId)),
    ...saved.annotations.flatMap(({ query }) => listOf(getIn(spec, [...query.path, ...filter]))),
  ];
  const ids = [...panels.map((panel) => getIn(panel, ['id'])), ...named].map(Number).filter(Number.isSafeInteger);
  return ids.reduce((highest, id) => Math.max(highest, id), 0) + 1;
}

/** `width`: of its place in the grid, which decides where its legend fits. */
function newPanel(
  format: DashboardFormat,
  id: number,
  description: PanelDescription,
  resolve: ResolveDataSource,
  width: number
): unknown {
  const { visualization, datasource, queries = [], text, thresholds } = description;
  const usesQueries = !QUERYLESS.has(visualization);
  if (
    visualization === 'text' ? text === undefined : usesQueries && visualization !== 'canvas' && queries.length === 0
  ) {
    throw new DashboardError(
      visualization === 'text'
        ? 'A text panel needs text.'
        : `A ${visualization} panel needs queries with one or more entries.`
    );
  }
  const sources = [datasource, ...queries.map((query) => query.datasource)].filter((uid) => uid !== undefined);
  const isSql = sources.length > 0 && sources.every((uid) => isSqlType(requireDataSource(uid, resolve).type));
  const { options, fieldConfig } = newLook(visualization, {
    rowsAreItems: isSql,
    hasThresholds: thresholds !== undefined,
    isWide: width === WIDTHS.full,
  });
  const start =
    format === 'classic'
      ? {
          id,
          type: visualization,
          title: '',
          // replaced by the one of the queries
          ...(usesQueries && { datasource: {} }),
          gridPos: {},
          fieldConfig,
          options,
          pluginVersion: PLUGIN_VERSION,
          ...(usesQueries && { targets: [] }),
        }
      : {
          kind: 'Panel',
          spec: {
            id,
            title: '',
            links: [],
            data: { kind: 'QueryGroup', spec: { queries: [], transformations: [], queryOptions: {} } },
            vizConfig: {
              kind: 'VizConfig',
              group: visualization,
              version: PLUGIN_VERSION,
              spec: { options, fieldConfig },
            },
          },
        };
  // a description of only spaces would leave the info icon empty
  const described = description.description?.trim() ? description.description : plainDescription(description);
  return changePanel(format, start, visualization, [], { ...description, description: described }, resolve);
}

/** Changes the named settings of a panel, except its size, which belongs to the layout. */
function changePanel(
  format: DashboardFormat,
  panel: unknown,
  visualization: string,
  queries: SavedQuery[],
  change: PanelChange,
  resolve: ResolveDataSource
): unknown {
  const paths = PATHS[format].panel;
  const { title, description, clear = [], visualization: next = visualization } = change;
  const changes: Array<[JsonPath, unknown]> = [];
  if (title !== undefined) {
    changes.push([paths.title, title]);
  }
  if (description !== undefined) {
    changes.push([paths.description, description]);
  }
  const look: Look = {
    options: objectOf(getIn(panel, paths.options)),
    fieldConfig: objectOf(getIn(panel, paths.fieldConfig)),
  };
  let changed = look;
  if (change.visualization !== undefined && change.visualization !== visualization) {
    changed = changeVisualization(look, visualization, change.visualization);
    changes.push([paths.visualization, next], [paths.pluginVersion, PLUGIN_VERSION]);
  }
  changed = applySettings(changed, next, change);
  for (const part of ['options', 'fieldConfig'] as const) {
    if (!isSame(changed[part], look[part])) {
      changes.push([paths[part], changed[part]]);
    }
  }
  const result = changes.reduce((current, [path, value]) => setIn(current, path, value), panel);
  return changeQueries(
    format,
    clear.includes('description') ? removeIn(result, paths.description) : result,
    queries,
    change,
    next,
    resolve
  );
}

function updatePanel(
  document: DashboardDocument,
  id: number,
  change: PanelChange,
  resolve: ResolveDataSource
): JsonObject {
  const { format, spec } = document;
  const saved = findPanel(document, id);
  const fields = Object.keys(change);
  if (fields.length === 0) {
    throw new DashboardError('panel is empty. Send the settings to change.');
  }
  const refused = saved.libraryPanel && fields.find((field) => field !== 'title' && field !== 'size');
  if (refused) {
    throw new DashboardError(
      `Panel ${id} is the library panel ${quoted(saved.libraryPanel?.name ?? '')}. Its ${refused} is shared with other dashboards and cannot be changed here. Only title and size can.`
    );
  }
  const panel = getIn(spec, saved.path);
  if (format === 'v2' && !saved.libraryPanel && getIn(panel, ['spec', 'vizConfig', 'kind']) !== 'VizConfig') {
    throw new DashboardError(`Panel ${id} has a shape that cannot be changed here. Change it in Grafana.`);
  }
  // Grafana shows a panel without a type as a timeseries
  const changed = changePanel(format, panel, saved.visualization || 'timeseries', saved.queries, change, resolve);
  const result = withDefaultDescription(document, setIn(spec, saved.path, changed) as JsonObject, saved, change);
  return change.size ? resizePanel(format, result, saved, WIDTHS[change.size]) : result;
}

/**
 * A description equal to the default text of the panel before the change, the one plainDescription gives for its
 * visualization, queries and unit, is replaced by the default after it, so that it does not name a grouping or a unit
 * that the panel no longer has. A panel left without queries has no default, so the text is cleared. The approval shows
 * the replacement or the clearing as a change of the description. Any other text, a description sent in the change and
 * a cleared one stay as they are.
 */
function withDefaultDescription(
  { format, spec: before }: DashboardDocument,
  after: JsonObject,
  saved: SavedPanel,
  change: PanelChange
): JsonObject {
  if (change.description !== undefined || change.clear?.includes('description')) {
    return after;
  }
  const old = defaultDescription(format, before, saved);
  if (saved.description !== old) {
    return after;
  }
  const [panel] = readDashboard({ format, spec: after }).panels.filter(({ path }) => isSame(path, saved.path));
  const next = panel && defaultDescription(format, after, panel);
  const path = [...saved.path, ...PATHS[format].panel.description];
  // without queries there is no default, and the old text names a grouping that is gone
  return objectOf(next === undefined ? removeIn(after, path) : setIn(after, path, next));
}

function defaultDescription(format: DashboardFormat, spec: JsonObject, panel: SavedPanel): string | undefined {
  // Grafana shows a panel without a type as a timeseries
  const visualization = VISUALIZATIONS.find((name) => name === (panel.visualization || 'timeseries'));
  const unit = getIn(spec, [...panel.path, ...PATHS[format].panel.fieldConfig, 'defaults', 'unit']);
  return visualization === undefined
    ? undefined
    : plainDescription({
        visualization,
        queries: panel.queries.map(({ text }) => (text === undefined ? {} : { query: text })),
        unit: typeof unit === 'string' ? unit : undefined,
      });
}

function removePanel(document: DashboardDocument, id: number): JsonObject {
  const { path } = findPanel(document, id);
  let spec = removeIn(document.spec, path);
  if (document.format === 'v2') {
    const name = path[path.length - 1];
    for (let item = findItem(spec, ['layout'], name); item; item = findItem(spec, ['layout'], name)) {
      spec = removeIn(spec, item);
    }
  }
  return spec as JsonObject;
}

/** The first place where a v2 layout shows the element. */
function findItem(spec: unknown, path: JsonPath, name: string | number): JsonPath | undefined {
  const layout = layoutChildren(getIn(spec, path));
  for (const [index, child] of (layout?.children ?? []).entries()) {
    const own = [...path, 'spec', layout?.list ?? '', index];
    if (layout?.list === 'items') {
      if (getIn(child, ['spec', 'element', 'name']) === name) {
        return own;
      }
    } else {
      const inner = findItem(spec, [...own, 'spec', 'layout'], name);
      if (inner) {
        return inner;
      }
    }
  }
  return undefined;
}

function setBox(format: DashboardFormat, item: unknown, box: Box): unknown {
  const paths = PATHS[format].box;
  return (['height', 'width', 'x', 'y'] as const).reduce(
    (result, key) => (getIn(result, paths[key]) === box[key] ? result : setIn(result, paths[key], box[key])),
    item
  );
}

/** The items that share their lines with a panel, and what stands below all of them. */
interface Section {
  /** In classic JSON also the row itself, with the panels inside it and those that follow it. */
  own: JsonPath[];
  below: JsonPath[];
  /** Where an item at the end goes in the list. */
  end: number;
}

/** The section of the item at `position` in `list`. In classic JSON -1 stands for what comes before the first row. */
function sectionAt(format: DashboardFormat, spec: JsonObject, list: JsonPath, position: number): Section {
  const items = listOf(getIn(spec, format === 'v2' ? list : ['panels']));
  if (format === 'v2') {
    return { own: items.map((_, index) => [...list, index]), below: [], end: items.length };
  }
  const at = list.length === 1 ? position : Number(list[1]);
  const start = lastIndexWhere(items.slice(0, at + 1), isRow);
  const next = items.findIndex((item, index) => index > at && isRow(item));
  const end = next < 0 ? items.length : next;
  const paths = items.map((item, index): JsonPath[] => [
    ['panels', index],
    ...listOf(getIn(item, ['panels'])).map((_, inner) => ['panels', index, 'panels', inner]),
  ]);
  return { own: paths.slice(Math.max(0, start), end).flat(), below: paths.slice(end).flat(), end };
}

function isRow(item: unknown): boolean {
  return getIn(item, ['type']) === 'row';
}

function boxesOf(format: DashboardFormat, spec: JsonObject, paths: JsonPath[]): Box[] {
  return paths.map((path) => occupiedBox(format, getIn(spec, path))).filter((box) => box !== undefined);
}

function moveDown(format: DashboardFormat, spec: JsonObject, paths: JsonPath[], lines: number): JsonObject {
  return paths.reduce<JsonObject>((result, path) => {
    const box = readBox(format, getIn(spec, path));
    return box ? (setIn(result, [...path, ...PATHS[format].box.y], box.y + lines) as JsonObject) : result;
  }, spec);
}

/**
 * Makes room for the box that the item at `path` gets. Whatever is below the section has to stay below it: Grafana
 * sorts the panels of a v0alpha1 dashboard by their lines before it finds the row of each.
 */
function makeRoom(
  format: DashboardFormat,
  spec: JsonObject,
  { own, below }: Pick<Section, 'own' | 'below'>,
  { box, pushFrom = Infinity }: Placement,
  path: JsonPath
): JsonObject {
  const pushed = own.filter((other) => (readBox(format, getIn(spec, other))?.y ?? -Infinity) >= pushFrom);
  // what is inside a collapsed row takes no lines between the rows
  const onDashboard = (paths: JsonPath[]) => paths.filter((other) => other.length === 2);
  const bottoms = [
    ...boxesOf(format, spec, onDashboard(pushed)).map((other) => bottom(other) + box.height),
    ...onDashboard([path]).map(() => bottom(box)),
  ];
  const firstBelow = Math.min(...boxesOf(format, spec, onDashboard(below)).map(({ y }) => y));
  const missing = Math.max(...bottoms) - firstBelow;
  const moved = moveDown(format, spec, pushed, box.height);
  return missing > 0 ? moveDown(format, moved, below, missing) : moved;
}

function resizePanel(format: DashboardFormat, spec: JsonObject, saved: SavedPanel, width: number): JsonObject {
  const { box, itemPath = [] } = saved;
  if (!box) {
    throw new DashboardError(
      'size has no effect here, because the layout of this dashboard computes it. Leave it out.'
    );
  }
  const { own, below } = sectionAt(format, spec, itemPath.slice(0, -1), Number(itemPath.at(-1)));
  const others = own.filter((path) => !isSame(path, itemPath));
  const placement = resize(box, boxesOf(format, spec, others), width);
  const moved = makeRoom(format, spec, { own: others, below }, placement, itemPath);
  return setIn(moved, itemPath, setBox(format, getIn(spec, itemPath), placement.box)) as JsonObject;
}

function addPanel(
  { format, spec }: DashboardDocument,
  id: number,
  description: PanelDescription,
  after: number | undefined,
  resolve: ResolveDataSource
): JsonObject {
  const size = usualSize(description.visualization);
  const wanted = { ...size, width: description.size ? WIDTHS[description.size] : size.width };
  const panel = newPanel(format, id, description, resolve, wanted.width);
  const anchor = after === undefined ? undefined : findPanel({ format, spec }, after).itemPath;
  if (after !== undefined && !anchor) {
    throw new DashboardError(`The layout does not show panel ${after}. Leave after_panel_id out.`);
  }
  const index = anchor && Number(anchor[anchor.length - 1]);
  if (format === 'classic') {
    const list = anchor?.slice(0, -1) ?? ['panels'];
    // without an anchor not into a collapsed row, where nobody would see the new panel
    const position = lastIndexWhere(listOf(spec.panels), (item) => isRow(item) && getIn(item, ['collapsed']) !== true);
    return insertItem(format, spec, list, { anchor: index, position }, wanted, (box) => setBox(format, panel, box));
  }

  let name = `panel-${id}`;
  // a layout can name an element that does not exist, and would show the new panel there too
  while (Object.hasOwn(objectOf(spec.elements), name) || findItem(spec, ['layout'], name)) {
    name += '-new';
  }
  const withElement = setIn(spec, ['elements', name], panel) as JsonObject;
  const element = { kind: 'ElementReference', name };
  const end = anchor ? { spec: withElement, path: anchor.slice(0, -3) } : lastGrid(withElement, ['layout']);
  const list = [...end.path, 'spec', 'items'];
  if (getIn(end.spec, [...end.path, 'kind']) === 'AutoGridLayout') {
    const items = listOf(getIn(end.spec, list));
    const item = { kind: 'AutoGridLayoutItem', spec: { element } };
    return setIn(end.spec, list, insertAt(items, index === undefined ? items.length : index + 1, item)) as JsonObject;
  }
  return insertItem(format, end.spec, list, { anchor: index }, wanted, (box) => ({
    kind: 'GridLayoutItem',
    spec: { ...box, element },
  }));
}

/** The grid at the end of a v2 layout: that of the last tab, or of the last row that is not collapsed, if there is one. */
function lastGrid(spec: JsonObject, path: JsonPath): { spec: JsonObject; path: JsonPath } {
  const layout = layoutChildren(getIn(spec, path));
  if (!layout) {
    throw new DashboardError('This dashboard has a layout that cannot be changed here. Add the panel in Grafana.');
  }
  if (layout.list === 'items') {
    return { spec, path };
  }
  const open = lastIndexWhere(layout.children, (child) => getIn(child, ['spec', 'collapse']) !== true);
  const last = Math.max(0, open < 0 ? layout.children.length - 1 : open);
  const own = [...path, 'spec', layout.list, last];
  const grid = { kind: 'GridLayout', spec: { items: [] } };
  const first =
    layout.list === 'rows'
      ? { kind: 'RowsLayoutRow', spec: { title: 'New row', collapse: false, layout: grid } }
      : { kind: 'TabsLayoutTab', spec: { title: 'New tab', layout: grid } };
  const filled = layout.children.length > 0 ? spec : (setIn(spec, own, first) as JsonObject);
  return lastGrid(filled, [...own, 'spec', 'layout']);
}

/** Puts an item after the one at `anchor`, or at the end of the section at `position`. What is below a new line moves. */
function insertItem(
  format: DashboardFormat,
  spec: JsonObject,
  list: JsonPath,
  { anchor, position = -1 }: { anchor?: number; position?: number },
  size: { width: number; height: number },
  makeItem: (box: Box) => unknown
): JsonObject {
  const section = sectionAt(format, spec, list, anchor ?? position);
  const items = listOf(getIn(spec, list));
  const placement = placeAfter(
    boxesOf(format, spec, section.own),
    anchor === undefined ? undefined : occupiedBox(format, items[anchor]),
    size
  );
  let index = anchor === undefined ? section.end : anchor + 1;
  // classic JSON assigns a panel to the row before it in the list, so the order has to follow the lines
  while (index < items.length && !isRow(items[index]) && isAbove(items[index])) {
    index++;
  }
  const moved = makeRoom(format, spec, section, placement, [...list, index]);
  return setIn(moved, list, insertAt(listOf(getIn(moved, list)), index, makeItem(placement.box))) as JsonObject;

  function isAbove(item: unknown): boolean {
    return (readBox(format, item)?.y ?? Infinity) < placement.box.y;
  }
}
