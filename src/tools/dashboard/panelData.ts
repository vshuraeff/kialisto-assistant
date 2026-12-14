import { dateMath, dateTime, rangeUtil, type DateTime, type TimeRange } from '@grafana/data';

import type { PanelQuery } from '../../contracts';
import { resolveTimeRange, ToolFailure, type DataSource } from '../query';
import { quoted } from '../query/text';
import { loadLibraryPanel, type DashboardServer } from './access';
import {
  DASHBOARD,
  isExpression,
  panelMinInterval,
  PATHS,
  readDashboard,
  readLibraryQueries,
  type DashboardDocument,
  type SavedDataSource,
  type SavedPanel,
  type SavedQuery,
} from './document';
import { getIn, isSame, listOf, textOf, type JsonObject, type JsonPath } from './json';
import type { OpenPanel, PreviewContext } from './openPage';
import { fillText, placeholdersIn, type KnownVariable, type Placeholder, type Variables } from './placeholders';
import { finishQuery, isSqlType, textFieldOf } from './queries';
import {
  NothingRan,
  requireReadable,
  runPanelQueries,
  type QueryRuntime,
  type RunResult,
  type SqlMarks,
} from './runQueries';
import { savedValues } from './savedValues';
import { applyValues, chooseOpenPanel, requireIndependent, type GivenValues } from './variableChanges';

export interface PanelReader extends SqlMarks {
  server: DashboardServer;
  runtime: QueryRuntime;
}

export interface PanelRequest {
  dashboardUid?: string;
  document: DashboardDocument;
  panel: SavedPanel;
  /** The panel on the open page, once for each value when it is repeated. Empty for a dashboard that is not open. */
  open?: OpenPanel[];
  /** use current selections with the proposed definition, never the page's query runner */
  preview?: PreviewContext;
  /** What the model sends in place of the present values. */
  variables?: GivenValues;
  from?: string;
  to?: string;
  /** When the queries have to end, in milliseconds since the epoch. What came until then is the answer. */
  endsAt?: number;
}

export interface PanelAnswer extends RunResult {
  /** Displayed data, fresh queries of the open panel, or fresh queries of the supplied definition. */
  from: 'page' | 'open-query' | 'query';
  range: TimeRange;
  /** Only the variables that the panel uses. */
  values: ReadonlyMap<string, KnownVariable>;
  /** As they were sent, with their data sources. Empty for data of the page. */
  queries: PanelQuery[];
  /** The refId of each query that Grafana never sends. */
  notSent: string[];
  /** Whether the panel has transformations. The data is after them when it is from the page, else before them. */
  hasTransformations: boolean;
  /** Set when the panel counts its time range from its own settings. */
  hasOwnRange: boolean;
  /** The panel has no special query settings or requested time range. */
  isPlain: boolean;
  /** Names the panel in an address. */
  pathId: string;
}

/** The parts of a panel that decide about its data, whatever format it is stored in. */
interface Source {
  queries: SavedQuery[];
  maxDataPoints?: number;
  minInterval?: string;
  hasTransformations: boolean;
  hasOwnRange: boolean;
  /** Not yet in the range. */
  timeFrom?: string;
  timeShift?: string;
}

/**
 * The data of one panel. Throws a ToolFailure with the reason when it cannot be had with certainty: where a value is
 * missing Grafana takes the one of another open dashboard, or sends a wrong query, and reports no error.
 */
export async function readPanelData(
  reader: PanelReader,
  request: PanelRequest,
  signal: AbortSignal
): Promise<PanelAnswer> {
  const { document, panel, open = [], from, to } = request;
  const { page, rest } = chooseOpenPanel(
    open,
    request.variables ?? {},
    new Set(open.flatMap((candidate) => [...queryVariables(candidate)]))
  );
  if (!page && open.length > 0) {
    throw new NothingRan('no repeated panel on the page has that combination of variable values');
  }
  const source = page ?? (await savedSource(reader.server, document, panel, signal));
  const notSent = source.queries.filter((query) => query.notSent).map(({ refId }) => refId);
  const used = queryVariables(source);
  const present = page?.variables ?? closedVariables(reader.runtime, document, panel, request.preview);
  const repeats = page ? [] : repeatsOf(panel);
  const { values, changed } = applyValues(present, rest, used, repeats);
  requireIndependent(document, used, changed);

  const isOtherRange = from !== undefined || to !== undefined;
  const clock = readClock(document, page ?? request.preview);
  const base = page?.range ?? request.preview?.range ?? savedRange(document, clock);
  const range = isOtherRange ? otherRange({ from, to }, base) : ownRange(base, source, clock);
  const common = {
    range,
    notSent,
    hasTransformations: source.hasTransformations,
    hasOwnRange: source.hasOwnRange && !isOtherRange,
    isPlain: !(
      source.hasTransformations ||
      source.hasOwnRange ||
      source.maxDataPoints ||
      source.minInterval ||
      isOtherRange
    ),
    pathId: page?.pathId ?? pathOf(panel, repeats, changed.size > 0 ? new Map() : values),
  } as const;
  // a panel that failed on the page gives its failures and is not run again
  if ((page?.shown || page?.errors) && changed.size === 0 && !isOtherRange) {
    const known = [...values].flatMap(([name, variable]): Array<[string, KnownVariable]> =>
      used.has(name) && 'value' in variable ? [[name, variable]] : []
    );
    return {
      ...common,
      values: new Map(known),
      from: 'page',
      frames: requireReadable(page.shown ?? []),
      errors: page.errors ?? [],
      isPartial: false,
      queries: [],
    };
  }
  if (source.queries.some(({ uncertain }) => uncertain)) {
    throw new NothingRan(
      "Grafana's choice of the data source, refId or hidden state of a query of this panel cannot be read with certainty",
      'Ask the user to open the dashboard and view the panel.'
    );
  }
  const queries = source.queries.filter((query) => !query.notSent);
  if (queries.length === 0) {
    throw notSent.length > 0
      ? new NothingRan('Grafana sends no query of this panel, because none of them names a data source to ask')
      : new ToolFailure('This panel has no queries, so it has no data.');
  }
  if (page?.isFiltered || request.preview?.isFiltered) {
    throw new NothingRan(
      'the page has filters that only Grafana can add to the queries, and the panel shows no complete data now',
      'Ask the user to bring the panel on the screen, then call this again without variables, from and to.'
    );
  }

  const usedValues = requireKnown(values, used);
  const filled = page ? changed : usedValues;
  const complete = (query: SavedQuery): PanelQuery => {
    const datasource = findSource(reader.runtime, query, usedValues);
    const settings = fillQuery(query.settings, datasource.type, filled);
    return { ...finishQuery(settings, query.refId, datasource), ...(query.hidden && { hide: true }) };
  };
  const sent = queries.map(complete);
  const minInterval = source.minInterval && fillText(source.minInterval, writeSingle(usedValues));
  const scopedVars = Object.fromEntries(
    [...filled].map(([name, { value, text }]) => [name, { value, text: text ?? [value].flat().join(' + ') }])
  );
  if (!page) {
    requireComplete(sent, usedValues);
    requireUnfiltered(reader.runtime, document, sent, changed);
  }
  // Grafana evaluates expressions on its own dashboard. The assistant sends only concrete source queries.
  const result = await runPanelQueries(
    reader.runtime,
    reader,
    {
      queries: sent,
      range,
      timeZone: clock.timeZone,
      scopedVars: page ? { ...scopedVars, __sceneObject: { value: page.scene, text: '' } } : scopedVars,
      maxDataPoints: source.maxDataPoints,
      minInterval,
      panelId: panel.id,
      dashboardUid: request.dashboardUid,
      endsAt: request.endsAt,
    },
    signal
  );
  return {
    ...common,
    ...result,
    values: usedValues,
    from: page ? 'open-query' : 'query',
    queries: sent,
  };
}

function queryVariables({ minInterval, queries }: Source): Set<string> {
  const querySettings = queries
    .filter(({ notSent }) => !notSent)
    .map(({ datasource, settings }) => [datasource, settings]);
  return new Set(placeholdersIn([minInterval, querySettings]).map(({ name }) => name));
}

async function savedSource(
  server: DashboardServer,
  document: DashboardDocument,
  panel: SavedPanel,
  signal: AbortSignal
): Promise<Source> {
  const { libraryPanel } = panel;
  const isV2 = document.format === 'v2' && !libraryPanel;
  const library = libraryPanel && (await loadLibraryPanel(server, libraryPanel.uid, signal));
  const definition = library ?? getIn(document.spec, panel.path);
  const data: JsonPath = isV2 ? ['spec', 'data', 'spec'] : [];
  const option = (name: string) => getIn(definition, [...data, ...(isV2 ? ['queryOptions'] : []), name]);
  const maxDataPoints = Number(option('maxDataPoints'));
  const [timeFrom, timeShift] = [textOf(option('timeFrom')), textOf(option('timeShift'))];
  return {
    queries: library ? readLibraryQueries(library, []) : panel.queries,
    ...(maxDataPoints > 0 && { maxDataPoints }),
    minInterval: libraryPanel ? panelMinInterval('classic', definition) : panel.minInterval,
    hasTransformations: listOf(getIn(definition, [...data, 'transformations'])).length > 0,
    hasOwnRange: Boolean(timeFrom || timeShift),
    timeFrom,
    timeShift,
  };
}

// ---- variables

const repeatsOf = (panel: SavedPanel) =>
  [...panel.place, panel].flatMap(({ repeat }) => (repeat === undefined ? [] : [repeat]));

/** In an address Grafana puts the values of a repeated row and panel before the panel. */
function pathOf({ id }: SavedPanel, repeats: string[], values: Variables): string {
  const own = repeats.map((name) => {
    const variable = values.get(name);
    return variable && 'value' in variable ? [variable.value].flat()[0] : undefined;
  });
  return [...(own.includes(undefined) ? [] : own), `panel-${id}`].join('$');
}

function closedVariables(
  runtime: QueryRuntime,
  document: DashboardDocument,
  panel: SavedPanel,
  preview?: PreviewContext
): Variables {
  const { variables, panels } = readDashboard(document);
  // the rows and tabs of one reading are the same objects for a panel and for a variable
  const place = panels.find(({ path }) => isSame(path, panel.path))?.place ?? [];
  const saved = savedValues(document, variables, place, (uid) => runtime.findSource({ uid }));
  return preview ? new Map([...saved].map(([name, value]) => [name, preview.variables.get(name) ?? value])) : saved;
}

function requireKnown(values: Variables, used: ReadonlySet<string>): ReadonlyMap<string, KnownVariable> {
  return new Map(
    [...values]
      .filter(([name]) => used.has(name))
      .map(([name, variable]) => {
        if ('unknown' in variable) {
          throw new NothingRan(
            `the value of the variable ${quoted(name, 60)} is not certain, because ${variable.unknown}`,
            'Send a value for it in variables, or ask the user to open the dashboard.'
          );
        }
        return [name, variable];
      })
  );
}

/** For a place that takes one value, such as the uid of a data source. */
function writeSingle(values: ReadonlyMap<string, KnownVariable>) {
  return ({ name }: Placeholder) => {
    const value = values.get(name)?.value;
    return Array.isArray(value) ? (value.length === 1 ? value[0] : undefined) : value;
  };
}

/** The data source with the uid and the type that Grafana has for it, so that nothing is left to choose later. */
function findSource(
  runtime: QueryRuntime,
  { refId, datasource }: SavedQuery,
  values: ReadonlyMap<string, KnownVariable>
): Pick<DataSource, 'uid' | 'type'> {
  if (isExpression(datasource)) {
    return { uid: '__expr__', type: '__expr__' };
  }
  const written: SavedDataSource = Object.fromEntries(
    Object.entries(datasource).map(([key, text]) => [key, fillText(text, writeSingle(values))])
  );
  if ((written.uid ?? written.name) === DASHBOARD) {
    throw new NothingRan(
      'this panel shows the data of another panel',
      'Read that panel, or ask the user to bring this one on the screen and call this without variables, from and to.'
    );
  }
  const source = placeholdersIn(written).length > 0 ? undefined : runtime.findSource(written);
  if (!source) {
    throw new NothingRan(
      `the data source of query ${quoted(refId, 60)} is not one that exists: ${quoted(JSON.stringify(written), 200)}`
    );
  }
  if (written.type && source.type !== written.type) {
    throw new NothingRan(`the data source of query ${quoted(refId, 60)} has a different type than the panel specifies`);
  }
  if (written.uid && written.uid !== 'default' && source.uid !== written.uid) {
    throw new NothingRan(`the data source of query ${quoted(refId, 60)} has a different uid than the panel specifies`);
  }
  return { uid: source.uid, type: source.type };
}

/**
 * Writes the values into the query text of the types that treat a variable with several values in a special way.
 * Grafana would take that treatment from the open dashboard, and without one it writes a list that matches nothing.
 */
function fillQuery(settings: JsonObject, type: string, values: ReadonlyMap<string, KnownVariable>): JsonObject {
  const write = type === 'prometheus' || type === 'loki' ? writeRegex(type) : isSqlType(type) ? writeSql : undefined;
  const field = textFieldOf(type, settings);
  if (!write || field === undefined) {
    return settings;
  }
  const text = fillText(textOf(settings[field]), ({ name, suffix }) => {
    const variable = values.get(name);
    return variable && !suffix ? write(variable) : undefined;
  });
  return { ...settings, [field]: text };
}

const writeRegex =
  (type: 'prometheus' | 'loki') =>
  ({ value, isRaw, isEscaped }: KnownVariable): string => {
    if (isRaw || !isEscaped) {
      return String(value);
    }
    // once for the regular expression and once for the string around it
    const parts = [value].flat().map((item) => item.replace(/\\/g, '\\\\\\\\').replace(/[$^*{}[\]+?.()|]/g, '\\\\$&'));
    return parts.length > 1 && type === 'prometheus' ? `(${parts.join('|')})` : parts.join('|');
  };

const writeSql = ({ value }: KnownVariable): string =>
  Array.isArray(value) ? value.map((item) => `'${item.replaceAll("'", "''")}'`).join(',') : value;

/** Grafana knows them only on the page of a dashboard, and it would take those of another one. */
const PAGE_ONLY = /^__(dashboard|user|org|url\w*|all_variables|timezone)$/;
/** They write a list without help of the dashboard. */
const LIST_TYPES: readonly string[] = ['prometheus', 'loki', 'tempo', 'grafana-testdata-datasource'];

/** For a dashboard that is not open: each placeholder that is left has to mean the same as on its own page. */
function requireComplete(queries: PanelQuery[], values: ReadonlyMap<string, KnownVariable>): void {
  for (const { refId, datasource, ...settings } of queries) {
    for (const { name, suffix } of placeholdersIn(settings)) {
      // the source or its database replaces the other names with two _, and $1 is no variable
      const isResult = isExpression(datasource) && queries.some((query) => query.refId === name);
      const isLeftAlone = isResult || (/^(__|\d+$)/.test(name) && !PAGE_ONLY.test(name));
      const variable = values.get(name);
      const isClear =
        variable !== undefined &&
        !/^(\.|:(queryparam|distributed)\b)/.test(suffix) &&
        (suffix !== '' || !variable.isEscaped || LIST_TYPES.includes(datasource.type) || isSqlType(datasource.type));
      if (!isLeftAlone && !isClear) {
        throw new NothingRan(
          `query ${quoted(refId, 60)} uses ${quoted(name + suffix, 60)}, and its value is certain only while the dashboard is open`,
          'Ask the user to open it.'
        );
      }
    }
  }
}

/** The page adds saved filters and groupings to the queries of their data source. */
function requireUnfiltered(
  runtime: QueryRuntime,
  document: DashboardDocument,
  queries: PanelQuery[],
  changed: ReadonlyMap<string, unknown>
): void {
  const { variables } = readDashboard(document);
  const sourceKey = (path: JsonPath) =>
    getIn(document.spec, [...path, 'datasource', document.format === 'v2' ? 'name' : 'uid']);
  const hasValue = (value: unknown) =>
    [value].flat().some((item) => item !== undefined && item !== null && item !== '');
  const groups = variables.filter(({ type }) => type === 'groupby').reverse();
  for (const { path, place } of variables.filter(({ type }) => type === 'adhoc')) {
    const variable = getIn(document.spec, path);
    const settings = getIn(variable, PATHS[document.format].variable);
    // grafana merges the last group-by of the same variable list and source into the ad hoc filter
    const group = groups.find(
      (other) => isSame(other.path.slice(0, -1), path.slice(0, -1)) && sourceKey(other.path) === sourceKey(path)
    );
    const groupSettings = group && getIn(document.spec, [...group.path, ...PATHS[document.format].variable]);
    const hasFilters = [['filters'], ['baseFilters'], ['current', 'value']].some((key) =>
      hasValue(getIn(settings, key))
    );
    const hasGrouping = ['current', 'defaultValue'].some((key) => hasValue(getIn(groupSettings, [key, 'value'])));
    if (!hasFilters && !hasGrouping) {
      continue;
    }
    // grafana would take the value of a variable from the dashboard that is open
    const present = savedValues(document, variables, place, (uid) => runtime.findSource({ uid }));
    const known = [...present].flatMap(([name, value]): Array<[string, KnownVariable]> =>
      'value' in value && !changed.has(name) ? [[name, value]] : []
    );
    const saved = getIn(variable, ['datasource']);
    const key = textOf(saved) || textOf(getIn(saved, ['uid'])) || textOf(getIn(saved, ['name']));
    const uid = fillText(key, writeSingle(new Map(known)));
    const found = runtime.findSource({
      ...(uid && { uid }),
      type: textOf(getIn(saved, ['type'])) || textOf(getIn(variable, ['group'])),
    });
    const source = /\$|\[\[/.test(uid) ? undefined : found;
    if (queries.some(({ datasource }) => !source || source.uid === datasource.uid)) {
      throw new NothingRan(
        'the dashboard has saved filters or grouping that Grafana adds to the queries while it is open',
        'Ask the user to open it.'
      );
    }
  }
}

// ---- time

interface Clock {
  timeZone: string;
  fiscalYearStartMonth?: number;
}

function readClock({ format, spec }: DashboardDocument, page: PreviewContext | undefined): Clock {
  const settings = format === 'v2' ? spec.timeSettings : spec;
  const month = getIn(settings, ['fiscalYearStartMonth']);
  return {
    timeZone: page?.timeZone ?? (textOf(getIn(settings, ['timezone'])) || 'browser'),
    ...(typeof month === 'number' && { fiscalYearStartMonth: month }),
  };
}

function savedRange(document: DashboardDocument, { timeZone, fiscalYearStartMonth }: Clock): TimeRange {
  const raw = readDashboard(document).timeRange ?? { from: 'now-6h', to: 'now' };
  return requireRange(rangeUtil.convertRawToRange(raw, timeZone, fiscalYearStartMonth));
}

function requireRange(range: TimeRange): TimeRange {
  if (!range.from.isValid() || !range.to.isValid()) {
    throw new NothingRan('the saved time range cannot be read', 'Send from and to.');
  }
  return range;
}

function otherRange(given: { from?: string; to?: string }, base: TimeRange): TimeRange {
  const { fromMs, toMs } = resolveTimeRange(given, {
    from: String(base.from.valueOf()),
    to: String(base.to.valueOf()),
  });
  const [from, to] = [dateTime(fromMs), dateTime(toMs)];
  return { from, to, raw: { from, to } };
}

/** The time range of a panel with settings of its own, as Grafana counts it from the one of the dashboard. */
function ownRange(base: TimeRange, { timeFrom, timeShift }: Pick<Source, 'timeFrom' | 'timeShift'>, clock: Clock) {
  const readable = (text: string) => {
    const described = rangeUtil.describeTextRange(text);
    if (described.invalid) {
      throw new NothingRan('the time range that the panel sets for itself cannot be read', 'Send from and to.');
    }
    return described;
  };
  const toRange = (from: string, to: string) =>
    requireRange(rangeUtil.convertRawToRange({ from, to }, clock.timeZone, clock.fiscalYearStartMonth));
  let range = base;
  if (timeFrom && rangeUtil.isRelativeTimeRange(base.raw)) {
    const { from, to } = readable(timeFrom);
    range = toRange(String(from), String(to));
  }
  if (!timeShift) {
    return range;
  }
  // without this check a shift that nobody can read counts as none
  readable(`now-${timeShift}`);
  if (rangeUtil.isRelativeTimeRange(range.raw)) {
    return toRange(`${range.raw.from}-${timeShift}`, `${range.raw.to}-${timeShift}`);
  }
  const shifted = (time: DateTime, isEnd: boolean) =>
    dateTime(dateMath.parseDateMath(`-${timeShift}`, dateTime(time), isEnd) ?? NaN);
  const [from, to] = [shifted(range.from, false), shifted(range.to, true)];
  return requireRange({ from, to, raw: { from, to } });
}
