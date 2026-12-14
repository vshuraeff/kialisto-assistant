import type { PanelChange, QueryDescription } from './description';
import {
  isExpression,
  MIXED,
  PATHS,
  readQueries,
  type DashboardFormat,
  type SavedDataSource,
  type SavedQuery,
} from './document';
import { DashboardError } from './error';
import { getIn, objectOf, setIn, type JsonPath } from './json';
import { changedQuerySettings, finishQuery, newQuerySettings, type DataSourceRef } from './queries';
import { knownDataSource, requireDataSource, type ResolveDataSource } from './sources';
import { quoted } from './visible';
import { QUERYLESS } from './visualizations';

interface Entry {
  query: unknown;
  /** What Grafana has to ask for this query. Undefined for one that it did not send before and that stays as it is. */
  source: SavedDataSource | undefined;
}

/** Changes the queries and data sources that `change` names. Every other query stays as it is. */
export function changeQueries(
  format: DashboardFormat,
  panel: unknown,
  saved: SavedQuery[],
  change: PanelChange,
  visualization: string,
  resolve: ResolveDataSource
): unknown {
  const { datasource, queries = [], remove_queries: removed = [] } = change;
  if (datasource === undefined && queries.length === 0 && removed.length === 0) {
    return panel;
  }
  if (QUERYLESS.has(visualization) && (visualization === 'text' || datasource !== undefined || queries.length > 0)) {
    throw new DashboardError(
      `A ${visualization} panel has no data source and no queries.` +
        (visualization === 'text' ? ' Send only text.' : '')
    );
  }
  const missing = removed.find((refId) => !saved.some((query) => query.refId === refId));
  if (missing !== undefined) {
    throw new DashboardError(`There is no query ${quoted(missing, 60)} to remove. ${listQueries(saved)}`);
  }
  const described = withRefIds(queries, saved);
  const kept = saved.filter(({ refId }) => !removed.includes(refId));
  const source = datasource === undefined ? undefined : requireDataSource(datasource, resolve);
  const common = commonSource(kept);
  if (source && common === 'several' && kept.some(({ refId }) => !described.get(refId)?.datasource)) {
    throw new DashboardError(
      `The queries of this panel read from several data sources. Send datasource inside each query. ${listQueries(saved)}`
    );
  }

  const entries = kept.map((query): Entry => {
    const raw = getIn(panel, [...PATHS[format].panel.queries, saved.indexOf(query)]);
    const description = described.get(query.refId);
    const own = description?.datasource;
    const next = own ? requireDataSource(own, resolve) : isExpression(query.datasource) ? undefined : source;
    return {
      query: changeQuery(format, raw, query, description ?? {}, next, visualization, resolve),
      source: next ?? (query.notSent ? undefined : query.datasource),
    };
  });
  for (const [refId, description] of described) {
    if (!saved.some((query) => query.refId === refId)) {
      const own = description.datasource;
      const next = own ? requireDataSource(own, resolve) : (source ?? sourceOfOthers(common, resolve));
      // as the panel writes it, so that a data source without a type or uid does not look like another one
      const asWritten = own || source || common === 'several' ? next : (common ?? next);
      entries.push({ query: newQuery(format, refId, next, description, visualization), source: asWritten });
    }
  }
  if (entries.length === 0 && removed.length === 0) {
    throw new DashboardError('The panel has no query. Send queries together with datasource.');
  }
  const changed = setIn(
    panel,
    PATHS[format].panel.queries,
    entries.map(({ query }) => query)
  );
  // with several data sources in the saved queries each one names its own already
  const result = format === 'classic' && common !== 'several' ? withPanelSource(changed, entries, common) : changed;
  const [before, after] = [panel, result].map((side) =>
    readQueries(format, side, []).flatMap(({ refId, notSent }) => (notSent ? [refId] : []))
  );
  const dropped = after.find((refId) => !before.includes(refId));
  if (dropped !== undefined) {
    throw new DashboardError(
      `The panel would read from several data sources. Send datasource inside each query. Grafana does not send query ${quoted(dropped, 60)} without one.`
    );
  }
  return result;
}

function listQueries(saved: SavedQuery[]): string {
  return saved.length > 0
    ? `Queries of the panel: ${saved.map(({ refId }) => quoted(refId, 60)).join(', ')}.`
    : 'The panel has no query.';
}

function withRefIds(queries: QueryDescription[], saved: SavedQuery[]): Map<string, QueryDescription> {
  const described = new Map<string, QueryDescription>();
  const named = [...saved.map(({ refId }) => refId), ...queries.map(({ ref_id }) => ref_id)];
  for (const query of queries) {
    let refId = query.ref_id;
    if (refId === undefined && saved.length > 0) {
      if (saved.length > 1 || queries.length > 1) {
        throw new DashboardError(
          `Give each query a ref_id: an existing one changes that query, a new letter adds a query. ${listQueries(saved)}`
        );
      }
      refId = saved[0].refId;
    }
    refId ??= nextRefId([...named, ...described.keys()]);
    if (!/^\w{1,20}$/.test(refId) && !saved.some((other) => other.refId === refId)) {
      throw new DashboardError(`${quoted(refId, 60)} is not a ref_id. Use a letter such as A.`);
    }
    if (described.has(refId) || saved.filter((other) => other.refId === refId).length > 1) {
      throw new DashboardError(`There are several queries with the ref_id ${quoted(refId, 60)}. Each needs its own.`);
    }
    described.set(refId, query);
  }
  return described;
}

function nextRefId(taken: ReadonlyArray<string | undefined>): string {
  for (let number = 0; ; number++) {
    const letter = String.fromCharCode(65 + (number % 26));
    const refId = number < 26 ? letter : `${letter}${Math.floor(number / 26)}`;
    if (!taken.includes(refId)) {
      return refId;
    }
  }
}

/** The data source that all queries read from. Undefined when Grafana sends none of them. */
function commonSource(queries: SavedQuery[]): SavedDataSource | 'several' | undefined {
  const sources = queries.flatMap(({ datasource, notSent }) =>
    notSent || isExpression(datasource) ? [] : [datasource]
  );
  return sources.some((source) => !isSameSource(source, sources[0])) ? 'several' : sources[0];
}

function isSameSource(a: SavedDataSource, b: SavedDataSource): boolean {
  return a.uid === b.uid && a.name === b.name && a.type === b.type;
}

function sourceOfOthers(common: SavedDataSource | 'several' | undefined, resolve: ResolveDataSource): DataSourceRef {
  const source = common === undefined || common === 'several' ? undefined : knownDataSource(common, resolve);
  if (!source) {
    throw new DashboardError('A query has no data source. Send datasource with a uid from list_datasources.');
  }
  return source;
}

function newQuery(
  format: DashboardFormat,
  refId: string,
  source: DataSourceRef,
  description: QueryDescription,
  visualization: string
): unknown {
  const settings = newQuerySettings(source.type, description, visualization);
  const hidden = description.hidden === true;
  if (format === 'classic') {
    const query = finishQuery(settings, refId, source);
    return hidden ? { ...query, hide: true } : query;
  }
  return {
    kind: 'PanelQuery',
    spec: {
      refId,
      hidden,
      query: { kind: 'DataQuery', group: source.type, version: 'v0', datasource: { name: source.uid }, spec: settings },
    },
  };
}

function changeQuery(
  format: DashboardFormat,
  raw: unknown,
  saved: SavedQuery,
  description: QueryDescription,
  next: DataSourceRef | undefined,
  visualization: string,
  resolve: ResolveDataSource
): unknown {
  const { refId, datasource, settings, hidden } = saved;
  const writesText = description.query !== undefined || description.query_object !== undefined;
  const type = knownDataSource(datasource, resolve)?.type ?? datasource.type;
  if (next && next.type !== type) {
    if (!writesText) {
      throw new DashboardError(
        `Query ${quoted(refId)} is written for the type ${quoted(type ?? 'unknown')}, and ${quoted(next.uid)} has the type ${quoted(next.type)}. Send the query again with its ref_id, in the language of the new type.`
      );
    }
    return newQuery(format, refId, next, { hidden, ...description }, visualization);
  }
  const paths = PATHS[format].query;
  // grafana takes them from the settings of a v2 query when they are there, and not from the parts that this writes
  const own = objectOf(getIn(raw, paths.settings));
  const isOwn = (key: string) => format === 'v2' && Object.hasOwn(own, key);
  if ((next && isOwn('datasource')) || (description.hidden !== undefined && isOwn('hide'))) {
    throw new DashboardError(
      `Query ${quoted(refId)} names its data source or hidden state inside its settings, and this tool cannot change that there. Ask the user to change the query in Grafana.`
    );
  }
  const changes: Array<[JsonPath, unknown]> = [];
  if (writesText || description.series_name !== undefined) {
    if (type === undefined) {
      throw new DashboardError(`The data source of query ${quoted(refId)} is not known. Send datasource too.`);
    }
    const wanted = changedQuerySettings(type, description, settings);
    for (const [key, value] of Object.entries(wanted)) {
      if (getIn(settings, [key]) !== value) {
        changes.push([[...paths.settings, key], value]);
      }
    }
  }
  if (description.hidden !== undefined && description.hidden !== hidden) {
    changes.push([paths.hidden, description.hidden]);
  }
  const changed = changes.reduce((result, [path, value]) => setIn(result, path, value), raw);
  return next ? withSource(format, changed, next) : changed;
}

function withSource(format: DashboardFormat, query: unknown, { uid, type }: SavedDataSource): unknown {
  const [uidPath, typePath] =
    format === 'classic'
      ? [
          ['datasource', 'uid'],
          ['datasource', 'type'],
        ]
      : [
          ['spec', 'query', 'datasource', 'name'],
          ['spec', 'query', 'group'],
        ];
  const changed = setIn(query, uidPath, uid);
  return type === undefined ? changed : setIn(changed, typePath, type);
}

/** Grafana asks the data source of a classic panel for all its queries, unless that one is the mixed data source. */
function withPanelSource(panel: unknown, entries: Entry[], before: SavedDataSource | undefined): unknown {
  const ofPanel = getIn(panel, ['datasource']);
  const sources = entries.flatMap(({ source }) => (source && !isExpression(source) ? [source] : []));
  const [first] = sources;
  if (first === undefined || ofPanel === MIXED || getIn(ofPanel, ['uid']) === MIXED) {
    return panel;
  }
  if (sources.every((source) => isSameSource(source, first))) {
    const isSaved = getIn(ofPanel, ['uid']) === first.uid && getIn(ofPanel, ['type']) === first.type;
    // a panel without a data source needs none here, because each query names its own
    return isSaved || ofPanel === undefined || ofPanel === null || (before && isSameSource(before, first))
      ? panel
      : setIn(panel, ['datasource'], { type: first.type, uid: first.uid });
  }
  const queries = entries.map(({ query, source }) => {
    if (source?.name !== undefined) {
      return setIn(query, ['datasource'], source.name);
    }
    return source?.uid === undefined ? query : withSource('classic', query, source);
  });
  return setIn(setIn(panel, ['datasource'], { type: 'mixed', uid: MIXED }), PATHS.classic.panel.queries, queries);
}
