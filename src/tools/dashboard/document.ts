import type { TimeRange } from '../../contracts';
import { isObject } from '../../contracts/parse';
import { DashboardError } from './error';
import { getIn, isSame, listOf, objectOf, omit, textOf, type JsonObject, type JsonPath } from './json';
import { COLUMNS, type Box } from './layout';
import { textFieldOf } from './queries';

/** `classic` is the spec of the API versions v0alpha1, v1beta1 and v1, `v2` that of v2beta1 and v2. */
export type DashboardFormat = 'classic' | 'v2';

/** A dashboard in the format it is stored in. Nothing here converts between the formats or changes a spec. */
export interface DashboardDocument {
  readonly format: DashboardFormat;
  readonly spec: JsonObject;
}

/** How a saved query names its data source. Old dashboards have only a name, and {} stands for the default one. */
export interface SavedDataSource {
  uid?: string;
  type?: string;
  name?: string;
}

export interface SavedQuery {
  refId: string;
  /** The data source that Grafana asks. In a classic panel that is the one of the panel, when it names a single one. */
  datasource: SavedDataSource;
  /** Grafana drops this query without an error. Then `datasource` is empty and does not stand for the default one. */
  notSent?: true;
  /** The data source written in the query itself, when Grafana does not use that one. */
  ignoredDatasource?: SavedDataSource;
  /**
   * The saved panel does not say with certainty what Grafana asks for this query, or for another one of the panel, or
   * which refId or hidden state it takes. Then nothing runs it as saved, and no card shows it.
   */
  uncertain?: true;
  hidden: boolean;
  /** PromQL, LogQL, SQL and so on, when the query has such a text. It is also in `settings`. */
  text?: string;
  /** Everything that the data source plugin defines, without refId, data source and hidden state. */
  settings: JsonObject;
  path: JsonPath;
}

export interface Place {
  kind: 'row' | 'tab';
  title: string;
  /** Only for a row that is closed when the dashboard opens. */
  collapsed?: true;
  /** Name of the variable that Grafana repeats the row or tab for. */
  repeat?: string;
}

export interface SavedPanel {
  /** Undefined for a panel without a number. Such a panel cannot be edited. */
  id?: number;
  title: string;
  description: string;
  /** Panel plugin id. Empty for a library panel, because its definition is stored elsewhere. */
  visualization: string;
  /** The rows and tabs around the panel, from the outside to the inside. */
  place: Place[];
  /** Undefined in an auto grid, where Grafana computes it. */
  box?: Box;
  queries: SavedQuery[];
  minInterval?: string;
  libraryPanel?: { uid: string; name: string };
  /** Name of the variable that Grafana repeats the panel for. */
  repeat?: string;
  path: JsonPath;
  /** The object with the box and, in v2, the name of the panel. Undefined when the layout does not show the panel. */
  itemPath?: JsonPath;
}

export interface SavedVariable {
  name: string;
  /** As classic JSON names it, for example `textbox`. */
  type: string;
  label: string;
  description: string;
  /** The row or tab that owns the variable. Empty for a variable of the whole dashboard. */
  place: Place[];
  /** The source of the values of a `query` variable. Its refId is empty. */
  query?: SavedQuery;
  path: JsonPath;
}

export interface SavedAnnotation {
  name: string;
  query: SavedQuery;
}

export interface DashboardContent {
  title: string;
  description: string;
  tags: string[];
  timeRange?: TimeRange;
  variables: SavedVariable[];
  /** In reading order of the rows and tabs. */
  panels: SavedPanel[];
  annotations: SavedAnnotation[];
}

interface FormatPaths {
  dashboard: Record<'title' | 'description' | 'tags' | 'from' | 'to' | 'variables' | 'annotations', JsonPath>;
  /** From the root of a panel. */
  panel: Record<
    'title' | 'description' | 'visualization' | 'pluginVersion' | 'options' | 'fieldConfig' | 'queries',
    JsonPath
  >;
  /** From the root of a query. */
  query: Record<'refId' | 'hidden' | 'settings', JsonPath>;
  /** From the root of a layout item. */
  box: Record<keyof Box, JsonPath>;
  /** From the root of a variable to its settings. */
  variable: JsonPath;
}

export const PATHS: Record<DashboardFormat, FormatPaths> = {
  classic: {
    dashboard: {
      title: ['title'],
      description: ['description'],
      tags: ['tags'],
      from: ['time', 'from'],
      to: ['time', 'to'],
      variables: ['templating', 'list'],
      annotations: ['annotations', 'list'],
    },
    panel: {
      title: ['title'],
      description: ['description'],
      visualization: ['type'],
      pluginVersion: ['pluginVersion'],
      options: ['options'],
      fieldConfig: ['fieldConfig'],
      queries: ['targets'],
    },
    query: { refId: ['refId'], hidden: ['hide'], settings: [] },
    box: { x: ['gridPos', 'x'], y: ['gridPos', 'y'], width: ['gridPos', 'w'], height: ['gridPos', 'h'] },
    variable: [],
  },
  v2: {
    dashboard: {
      title: ['title'],
      description: ['description'],
      tags: ['tags'],
      from: ['timeSettings', 'from'],
      to: ['timeSettings', 'to'],
      variables: ['variables'],
      annotations: ['annotations'],
    },
    panel: {
      title: ['spec', 'title'],
      description: ['spec', 'description'],
      visualization: ['spec', 'vizConfig', 'group'],
      pluginVersion: ['spec', 'vizConfig', 'version'],
      options: ['spec', 'vizConfig', 'spec', 'options'],
      fieldConfig: ['spec', 'vizConfig', 'spec', 'fieldConfig'],
      queries: ['spec', 'data', 'spec', 'queries'],
    },
    query: { refId: ['spec', 'refId'], hidden: ['spec', 'hidden'], settings: ['spec', 'query', 'spec'] },
    box: { x: ['spec', 'x'], y: ['spec', 'y'], width: ['spec', 'width'], height: ['spec', 'height'] },
    variable: ['spec'],
  },
};

/** Throws a DashboardError when `spec` does not have the shape of `format`. */
export function openDashboard(format: DashboardFormat, spec: unknown): DashboardDocument {
  if (!isObject(spec)) {
    throw new DashboardError('The dashboard is not a JSON object.');
  }
  const looksLikeV2 = isObject(spec.elements) && isObject(spec.layout);
  const hasV2Parts = spec.elements !== undefined || spec.layout !== undefined;
  const looksClassic =
    !hasV2Parts &&
    (Array.isArray(spec.panels) || (spec.panels === undefined && typeof spec.schemaVersion === 'number'));
  if (format === 'v2' ? !looksLikeV2 || spec.panels !== undefined : !looksClassic) {
    throw new DashboardError(`The dashboard does not have the shape of the ${format} format.`);
  }
  if (format === 'classic' && Array.isArray(spec.rows)) {
    throw new DashboardError(
      'The dashboard still has the row format from before Grafana 5. Open it in Grafana and save it once.'
    );
  }
  return { format, spec };
}

/** Definitions of library panels by uid: classic JSON in both formats. */
export type LibraryPanels = ReadonlyMap<string, JsonObject>;

/** A dashboard has only a reference to a library panel, so without its definition in `library` it has no queries. */
export function readDashboard({ format, spec }: DashboardDocument, library?: LibraryPanels): DashboardContent {
  const paths = PATHS[format].dashboard;
  const text = (path: JsonPath) => textOf(getIn(spec, path));
  const [from, to] = [text(paths.from), text(paths.to)];
  const sections = format === 'v2' ? readLayout(spec) : undefined;
  return {
    title: text(paths.title),
    description: text(paths.description),
    tags: listOf(getIn(spec, paths.tags)).filter((tag) => typeof tag === 'string'),
    ...(from && to && { timeRange: { from, to } }),
    variables: [{ path: [], place: [] }, ...(sections?.sections ?? [])].flatMap(({ path, place }) =>
      readVariables(format, spec, [...path, ...paths.variables], place)
    ),
    panels: (sections ? readElements(spec, sections.items) : readClassicPanels(spec)).map((panel) => {
      const definition = panel.libraryPanel && library?.get(panel.libraryPanel.uid);
      return definition
        ? {
            ...panel,
            queries: readLibraryQueries(definition, [...panel.path, 'libraryPanel']),
            minInterval: panelMinInterval('classic', definition),
          }
        : panel;
    }),
    annotations: [[], ...(sections?.sections ?? []).map(({ path }) => path)].flatMap((path) =>
      readAnnotations(format, spec, [...path, ...paths.annotations])
    ),
  };
}

function numberAt(value: unknown, path: JsonPath): number | undefined {
  const found = getIn(value, path);
  return typeof found === 'number' ? found : undefined;
}

export function readBox(format: DashboardFormat, item: unknown): Box | undefined {
  const paths = PATHS[format].box;
  const [x, y, width, height] = [paths.x, paths.y, paths.width, paths.height].map((path) => numberAt(item, path));
  return x === undefined || y === undefined || width === undefined || height === undefined
    ? undefined
    : { x, y, width, height };
}

/** The room that Grafana needs for a box: a repeated panel can fill its lines, and a row always does. */
export function occupiedBox(format: DashboardFormat, item: unknown): Box | undefined {
  const box = readBox(format, item);
  const repeats = textOf(getIn(item, format === 'classic' ? ['repeat'] : ['spec', 'repeat', 'value'])) !== '';
  const isRow = format === 'classic' && getIn(item, ['type']) === 'row';
  return box && (repeats || isRow) ? { ...box, x: 0, width: COLUMNS } : box;
}

/** Grafana fills in the data sources of such a classic dashboard when it opens it. */
function isOldSpec({ schemaVersion }: JsonObject): boolean {
  return typeof schemaVersion === 'number' && schemaVersion < 36;
}

function readPanel(
  format: DashboardFormat,
  spec: JsonObject,
  path: JsonPath,
  item: { path?: JsonPath; place: Place[] }
): SavedPanel {
  const panel = getIn(spec, path);
  const paths = PATHS[format].panel;
  const [id, library] = [['id'], ['libraryPanel']].map((name) =>
    getIn(panel, format === 'classic' ? name : ['spec', ...name])
  );
  const layoutItem = item.path && getIn(spec, item.path);
  const repeat = textOf(getIn(layoutItem, format === 'classic' ? ['repeat'] : ['spec', 'repeat', 'value']));
  const box = readBox(format, layoutItem);
  const minInterval = panelMinInterval(format, panel);
  return {
    ...(Number.isSafeInteger(id) && { id: Number(id) }),
    title: textOf(getIn(panel, paths.title)),
    description: textOf(getIn(panel, paths.description)),
    visualization: isObject(library) ? '' : textOf(getIn(panel, paths.visualization)),
    place: item.place,
    ...(box && { box }),
    queries: readQueries(format, panel, path, isOldSpec(spec)),
    ...(minInterval && { minInterval }),
    ...(isObject(library) && { libraryPanel: { uid: textOf(library.uid), name: textOf(library.name) } }),
    ...(repeat && { repeat }),
    path,
    ...(item.path && { itemPath: item.path }),
  };
}

export function panelMinInterval(format: DashboardFormat, definition: unknown): string | undefined {
  const path = format === 'v2' ? ['spec', 'data', 'spec', 'queryOptions', 'interval'] : ['interval'];
  return textOf(getIn(definition, path)) || undefined;
}

function readClassicPanels(spec: JsonObject): SavedPanel[] {
  let row: Place[] = [];
  return listOf(spec.panels).flatMap((panel, index) => {
    const path = ['panels', index];
    if (!isObject(panel)) {
      return [];
    }
    if (panel.type !== 'row') {
      return [readPanel('classic', spec, path, { path, place: row })];
    }
    // grafana 13.4 counts what follows a collapsed row to that row too, like the panels inside it
    const place = [rowOrTab('row', panel.title, panel.collapsed, panel.repeat)];
    row = place;
    return listOf(panel.panels).flatMap((inner, position) => {
      const innerPath = [...path, 'panels', position];
      return isObject(inner) ? [readPanel('classic', spec, innerPath, { path: innerPath, place })] : [];
    });
  });
}

function rowOrTab(kind: Place['kind'], title: unknown, collapsed: unknown, repeatFor: unknown): Place {
  const repeat = textOf(repeatFor);
  return {
    kind,
    title: textOf(title),
    ...(kind === 'row' && collapsed === true && { collapsed }),
    ...(repeat && { repeat }),
  };
}

interface LayoutSection {
  path: JsonPath;
  place: Place[];
}

interface LayoutContent {
  /** By element name. */
  items: Map<string, LayoutSection>;
  /** Rows and tabs: the paths of their settings. They can have variables and annotations of their own. */
  sections: LayoutSection[];
}

/** The children of a v2 layout, with the name of their list. Undefined for a kind we do not know. */
export function layoutChildren(layout: unknown): { list: 'items' | 'rows' | 'tabs'; children: unknown[] } | undefined {
  const lists = { GridLayout: 'items', AutoGridLayout: 'items', RowsLayout: 'rows', TabsLayout: 'tabs' } as const;
  const kind = textOf(getIn(layout, ['kind']));
  if (!Object.hasOwn(lists, kind)) {
    return undefined;
  }
  const list = lists[kind as keyof typeof lists];
  return { list, children: listOf(getIn(layout, ['spec', list])) };
}

function readLayout(spec: JsonObject): LayoutContent {
  const content: LayoutContent = { items: new Map(), sections: [] };
  const visit = (path: JsonPath, place: Place[]) => {
    const layout = layoutChildren(getIn(spec, path));
    layout?.children.forEach((child, index) => {
      const childPath = [...path, 'spec', layout.list, index];
      if (layout.list === 'items') {
        const name = textOf(getIn(child, ['spec', 'element', 'name']));
        if (!content.items.has(name)) {
          content.items.set(name, { path: childPath, place });
        }
        return;
      }
      const kind = layout.list === 'rows' ? 'row' : 'tab';
      const [title, collapsed] = ['title', 'collapse'].map((name) => getIn(child, ['spec', name]));
      const inner = [...place, rowOrTab(kind, title, collapsed, getIn(child, ['spec', 'repeat', 'value']))];
      content.sections.push({ path: [...childPath, 'spec'], place: inner });
      visit([...childPath, 'spec', 'layout'], inner);
    });
  };
  visit(['layout'], []);
  return content;
}

function readElements(spec: JsonObject, items: LayoutContent['items']): SavedPanel[] {
  const elements = objectOf(spec.elements);
  const shown = [...items.keys()].filter((name) => Object.hasOwn(elements, name));
  const others = Object.keys(elements).filter((name) => !items.has(name));
  return [...shown, ...others].map((name) =>
    readPanel('v2', spec, ['elements', name], items.get(name) ?? { place: [] })
  );
}

export const MIXED = '-- Mixed --';
/** The source of a panel that shows the data of another panel. */
export const DASHBOARD = '-- Dashboard --';
const EXPRESSION = '__expr__';

/** Undefined when nothing is written, which stands for the default data source. */
function classicDataSource(value: unknown): SavedDataSource | undefined {
  if (typeof value === 'string' && value !== '') {
    return { name: value };
  }
  const [uid, type] = [textOf(getIn(value, ['uid'])), textOf(getIn(value, ['type']))];
  return uid || type ? { ...(uid && { uid }), ...(type && { type }) } : undefined;
}

const isEmpty = (source: SavedDataSource) => Object.keys(source).length === 0;

const isSameSource = (a: SavedDataSource, b: SavedDataSource) =>
  (['uid', 'type', 'name'] as const).every((key) => a[key] === b[key]);

/** Grafana takes a type `datasource` without a uid for its own built-in source. */
function withBuiltIn(source: SavedDataSource): SavedDataSource {
  return source.type === 'datasource' && source.uid === undefined ? { ...source, uid: 'grafana' } : source;
}

function isMixed({ uid, type, name }: SavedDataSource): boolean {
  return uid === MIXED || name === MIXED || type === 'mixed';
}

/** An expression calculates with the results of other queries and reads no data source. */
export function isExpression({ uid, type, name }: SavedDataSource): boolean {
  return [uid, type, name].includes(EXPRESSION);
}

/** True for the data source of a classic panel that Grafana asks for all its queries. A type alone is not enough. */
function countsForAll(ofPanel: SavedDataSource): boolean {
  return (ofPanel.uid ?? ofPanel.name) !== undefined && !isMixed(ofPanel);
}

/**
 * `path` is where `panel` stands, for the paths of its queries. `isOld` is for dashboards from before the classic schema
 * version 36, see `isOldSpec`.
 */
export function readQueries(format: DashboardFormat, panel: unknown, path: JsonPath, isOld = false): SavedQuery[] {
  const queries = listOf(getIn(panel, PATHS[format].panel.queries));
  const queriesPath = [...path, ...PATHS[format].panel.queries];
  if (format === 'v2') {
    return readV2Queries(queries, queriesPath);
  }
  const own = queries.map((query) => classicDataSource(getIn(query, ['datasource'])) ?? {});
  const written = own.map(withBuiltIn);
  const sources = classicSources(panel, own, isOld).map(withBuiltIn);
  // one query with a data source makes the panel a mixed one, and that asks nothing for a query without any
  const dropsEmpty = !isOld && sources.some((source) => !isEmpty(source) && !isExpression(source));
  return queries.map((query, index) => {
    const source = sources[index];
    const notSent = isMixed(source) || (dropsEmpty && isEmpty(source));
    return savedQuery(
      {
        datasource: notSent ? {} : source,
        settings: omit(objectOf(query), ['refId', 'datasource', 'hide']),
        ...(!isEmpty(written[index]) && { ignored: written[index] }),
        notSent,
      },
      {
        refId: textOf(getIn(query, ['refId'])),
        hidden: getIn(query, ['hide']) === true,
        path: [...queriesPath, index],
      }
    );
  });
}

/** The source in the settings of a v2 query: undefined when they name none, UNCLEAR when Grafana can read it two ways. */
const UNCLEAR = 'unclear';

/**
 * Grafana 13.4 makes a v2 query to `{refId, hide, datasource, ...settings}`, so the settings can name their own. The
 * panel asks one source for all queries, unless the parts outside the settings name several sources: then each query
 * asks its own, and one without a source is never sent.
 */
function readV2Queries(queries: unknown[], path: JsonPath): SavedQuery[] {
  const paths = PATHS.v2.query;
  const outer = queries.map((query) => v2Query(getIn(query, ['spec', 'query'])).datasource);
  const settings = queries.map((query) => objectOf(getIn(query, paths.settings)));
  const own = settings.map(ownSource);
  const written = own.map((source, index) => (source === undefined || source === UNCLEAR ? outer[index] : source));
  const ofPanel = panelSource(outer, written);
  const asksEach = isMixed(ofPanel);
  const asked = written.map((source) =>
    withBuiltIn(asksEach || (source !== null && isExpression(source)) ? (source ?? {}) : ofPanel)
  );
  const isCertain =
    !own.includes(UNCLEAR) &&
    !(isExpression(ofPanel) && written.some((source) => source === null || !isExpression(source))) &&
    settings.every(
      ({ refId, hide }) =>
        (refId === undefined || typeof refId === 'string') && (hide === undefined || typeof hide === 'boolean')
    );
  return queries.map((query, index) => {
    const source = asked[index];
    const notSent = asksEach && (isEmpty(source) || isMixed(source));
    const { refId, hide } = settings[index];
    const ignored = [written[index], outer[index]]
      .map((other) => other && withBuiltIn(other))
      .find((other) => other && !isEmpty(other) && !isSameSource(other, source));
    const read = savedQuery(
      { datasource: notSent ? {} : source, settings: settings[index], ...(ignored && { ignored }), notSent },
      {
        refId: typeof refId === 'string' ? refId : textOf(getIn(query, paths.refId)),
        hidden: typeof hide === 'boolean' ? hide : getIn(query, paths.hidden) === true,
        path: [...path, index],
      }
    );
    return isCertain ? read : { ...read, uncertain: true };
  });
}

function ownSource(settings: JsonObject): SavedDataSource | null | typeof UNCLEAR | undefined {
  if (!Object.hasOwn(settings, 'datasource')) {
    return undefined;
  }
  const { datasource } = settings;
  if (datasource === null) {
    return null;
  }
  const [uid, type] = [getIn(datasource, ['uid']), getIn(datasource, ['type'])];
  const isText = (value: unknown) => value === undefined || typeof value === 'string';
  // a name or an empty object would be looked up in another way than the parts outside the settings
  return isObject(datasource) && isText(uid) && isText(type) && (uid || type)
    ? { ...(uid && { uid: String(uid) }), ...(type && { type: String(type) }) }
    : UNCLEAR;
}

/** What getPanelDataSource and then the query runner of Grafana 13.4 ask for a v2 panel. {} is the default source. */
function panelSource(outer: SavedDataSource[], written: Array<SavedDataSource | null>): SavedDataSource {
  const sources = outer.filter((source) => !isExpression(source));
  const [first = {}] = sources;
  const shared = outer.filter(({ uid }) => uid === DASHBOARD).length;
  if (shared > 1 || sources.some(({ uid, type }) => uid !== first.uid || type !== first.type)) {
    return { uid: MIXED, type: 'mixed' };
  }
  if (first.uid === DASHBOARD) {
    return { uid: DASHBOARD, type: 'datasource' };
  }
  // an expression in front would else stand for the panel
  if (first.uid !== undefined && sources.length < outer.length) {
    return first;
  }
  // the first query that is not null decides, also one that names nothing
  return written.find((source) => source !== null) ?? {};
}

/**
 * Grafana does not convert a library panel like the panels of a dashboard, and fills in missing data sources in another
 * way. So this throws a DashboardError unless both ways ask the same sources.
 */
export function readLibraryQueries(definition: JsonObject, path: JsonPath): SavedQuery[] {
  const queries = readRunnerQueries(definition, path);
  if (!Array.isArray(definition.targets ?? []) || queries.some(({ uncertain }) => uncertain)) {
    throw new DashboardError('Its queries cannot be read with certainty.');
  }
  return queries;
}

/** Sources are certain only where the runner and the classic conversion agree. */
export function readRunnerQueries(definition: JsonObject, path: JsonPath): SavedQuery[] {
  const { targets, datasource } = definition;
  const queries = readQueries('classic', definition, path);
  const ofPanel = classicDataSource(datasource) ?? {};
  const asked = queries.filter((query) => !isExpression(query.datasource)).map((query) => query.datasource);
  const isClear =
    asked.length === 0 ||
    countsForAll(ofPanel) ||
    (isMixed(ofPanel)
      ? asked.every(({ uid, name }) => uid !== undefined || name !== undefined)
      : (datasource ?? null) === null && asked.every((source) => isSame(source, asked[0])));
  const malformed = listOf(targets).some((target) => {
    const hide = getIn(target, ['hide']);
    return ownSource(objectOf(target)) === UNCLEAR || (hide !== undefined && typeof hide !== 'boolean');
  });
  const validPanelSource = typeof datasource === 'string' || ownSource(definition) !== UNCLEAR;
  return isClear && validPanelSource && !malformed && queries.every(({ refId }) => refId)
    ? queries
    : queries.map((query) => ({ ...query, uncertain: true }));
}

function classicSources(panel: unknown, written: SavedDataSource[], isOld: boolean): SavedDataSource[] {
  // an old panel without a data source gets the last one that a query names, else the default one
  const filledIn = isOld
    ? (written.filter((source) => countsForAll(source) && !isExpression(source)).at(-1) ?? {})
    : undefined;
  const ofPanel = withBuiltIn(classicDataSource(getIn(panel, ['datasource'])) ?? filledIn ?? {});
  if (countsForAll(ofPanel) || ofPanel === filledIn) {
    return written.map((own) => (isExpression(own) ? own : ofPanel));
  }
  return isOld && !isMixed(ofPanel) ? written.map((own) => (isEmpty(own) ? ofPanel : own)) : written;
}

interface QueryParts {
  datasource: SavedDataSource;
  settings: JsonObject;
  ignored?: SavedDataSource;
  notSent?: boolean;
}

function v2Query(query: unknown): QueryParts {
  const [uid, type] = [textOf(getIn(query, ['datasource', 'name'])), textOf(getIn(query, ['group']))];
  return { datasource: { ...(uid && { uid }), ...(type && { type }) }, settings: objectOf(getIn(query, ['spec'])) };
}

/**
 * The query of a v2 variable or annotation. Grafana asks the source outside the settings, but sends the settings with
 * the query, and a source named there could take it over.
 */
function v2RunQuery(query: unknown, rest: Pick<SavedQuery, 'refId' | 'hidden' | 'path'>): SavedQuery {
  const read = savedQuery(v2Query(query), rest);
  return Object.hasOwn(read.settings, 'datasource') ? { ...read, uncertain: true } : read;
}

function savedQuery(
  { datasource, settings, ignored, notSent }: QueryParts,
  rest: Pick<SavedQuery, 'refId' | 'hidden' | 'path'>
): SavedQuery {
  const field = textFieldOf(datasource.type, settings);
  return {
    ...rest,
    datasource,
    ...(notSent && { notSent }),
    ...(ignored && !isSameSource(ignored, datasource) && { ignoredDatasource: ignored }),
    ...(field !== undefined && { text: textOf(settings[field]) }),
    settings,
  };
}

const V2_VARIABLE_TYPES: ReadonlyMap<string, string> = new Map([
  ['QueryVariable', 'query'],
  ['CustomVariable', 'custom'],
  ['ConstantVariable', 'constant'],
  ['IntervalVariable', 'interval'],
  ['DatasourceVariable', 'datasource'],
  ['TextVariable', 'textbox'],
  ['GroupByVariable', 'groupby'],
  ['AdhocVariable', 'adhoc'],
  ['SwitchVariable', 'switch'],
]);

function readVariables(format: DashboardFormat, spec: JsonObject, path: JsonPath, place: Place[]): SavedVariable[] {
  return listOf(getIn(spec, path)).flatMap((variable, index) => {
    if (!isObject(variable)) {
      return [];
    }
    const settings = objectOf(getIn(variable, PATHS[format].variable));
    const kind = textOf(variable.kind);
    const type = format === 'classic' ? textOf(variable.type) : (V2_VARIABLE_TYPES.get(kind) ?? kind);
    const own = [...path, index];
    return [
      {
        name: textOf(settings.name),
        type,
        label: textOf(settings.label),
        description: textOf(settings.description),
        place,
        ...(type === 'query' && {
          query:
            format === 'classic'
              ? savedQuery(
                  {
                    datasource: classicDataSource(settings.datasource) ?? {},
                    settings: isObject(settings.query) ? settings.query : { query: settings.query },
                  },
                  { refId: '', hidden: false, path: own }
                )
              : v2RunQuery(settings.query, { refId: '', hidden: false, path: own }),
        }),
        path: own,
      },
    ];
  });
}

function readAnnotations(format: DashboardFormat, spec: JsonObject, path: JsonPath): SavedAnnotation[] {
  return listOf(getIn(spec, path)).flatMap((annotation, index) => {
    if (!isObject(annotation)) {
      return [];
    }
    const rest = { refId: '', hidden: false, path: [...path, index] };
    if (format === 'v2') {
      const query = v2RunQuery(getIn(annotation, ['spec', 'query']), rest);
      return [{ name: textOf(getIn(annotation, ['spec', 'name'])), query }];
    }
    const settings = omit(annotation, ['datasource', 'name']);
    const written = classicDataSource(annotation.datasource) ?? {};
    // without a type Grafana asks the default one. it looks a name up only in an old dashboard, and not a built-in one
    const isLookedUp = isOldSpec(spec) && written.name !== undefined && !written.name.startsWith('-- ');
    const datasource = written.type !== undefined || isLookedUp ? written : {};
    const ignored = isEmpty(written) ? undefined : written;
    return [{ name: textOf(annotation.name), query: savedQuery({ datasource, settings, ignored }, rest) }];
  });
}
