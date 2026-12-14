import { isObject, oneOf, tolerant } from '../../contracts/parse';
import { frameRows } from './frames';
import type { DataSource, GrafanaClient } from './grafana';
import { getResource, pathSegment, runQuery, ToolFailure } from './request';
import { sqlQuery } from './sqlQuery';
import { listColumnsSql, listTablesSql, RELATION_KINDS, type RelationKind } from './sqlCatalog';
import type { Compiled, DiscoveredTable } from './sqlRead';
import type { ResolvedRange } from './timeRange';

/** The most names that one call asks for. */
const MAX_NAMES = 1000;

export interface Names {
  names: string[];
  /** False when the source can have more. */
  complete: boolean;
}

export interface Metric {
  name: string;
  type?: string;
  unit?: string;
  help?: string;
}

interface Scope {
  range: ResolvedRange;
  /** `{job="api"}`, or a TraceQL filter for Tempo. */
  selector?: string;
}

const seconds = ({ fromMs, toMs }: ResolvedRange) => ({
  start: String(Math.floor(fromMs / 1000)),
  end: String(Math.ceil(toMs / 1000)),
});
const nanoseconds = ({ fromMs, toMs }: ResolvedRange) => ({ start: `${fromMs}000000`, end: `${toMs}000000` });

// loki leaves `data` out when there is nothing
const dataOf = ({ data }: Record<string, unknown>): unknown[] => (Array.isArray(data) ? data : []);

function bounded(values: unknown[], limit = MAX_NAMES): Names {
  const names = values.filter((value) => typeof value === 'string');
  return { names: names.slice(0, limit), complete: names.length < limit };
}

/** `search` can hold several words: a name has to contain each of them, in any case and order. */
export async function searchMetrics(
  grafana: GrafanaClient,
  source: DataSource,
  { search, range }: { search: string; range: ResolvedRange },
  signal: AbortSignal
): Promise<{ metrics: Metric[]; complete: boolean }> {
  const [{ names, complete }, metadata] = await Promise.all([
    findMetricNames(grafana, source, { search, range }, signal),
    getMetadata(grafana, source, signal),
  ]);
  return { metrics: names.map((name) => ({ name, ...describeMetric(name, metadata) })), complete };
}

/** `searchMetrics` without the metadata, which can take megabytes. */
export async function findMetricNames(
  grafana: GrafanaClient,
  source: DataSource,
  {
    search,
    range,
    exact = false,
    limit = MAX_NAMES,
  }: { search: string; range: ResolvedRange; exact?: boolean; limit?: number },
  signal: AbortSignal
): Promise<Names> {
  const words = search.split(/\s+/).filter(Boolean);
  const matchers = words.map(
    (word) => `__name__=~${JSON.stringify(`(?i).*${word.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}.*`)}`
  );
  const answer = await getResource(
    grafana,
    source,
    'api/v1/label/__name__/values',
    {
      ...seconds(range),
      limit: String(limit),
      'match[]': exact
        ? `{__name__=${JSON.stringify(search)}}`
        : matchers.length > 0
          ? `{${matchers.join(',')}}`
          : undefined,
    },
    signal
  );
  return bounded(dataOf(answer), limit);
}

export async function metricDetails(grafana: GrafanaClient, source: DataSource, name: string, signal: AbortSignal) {
  const metadata = await getMetadata(grafana, source, signal, name);
  if (Object.hasOwn(metadata, name)) {
    return describeMetric(name, metadata);
  }
  const family = metricFamily(name);
  return family === name ? {} : describeMetric(name, await getMetadata(grafana, source, signal, family));
}

async function getMetadata(grafana: GrafanaClient, source: DataSource, signal: AbortSignal, metric?: string) {
  try {
    const { data } = await getResource(
      grafana,
      source,
      'api/v1/metadata',
      { limit: metric ? '1' : '10000', limit_per_metric: '1', metric },
      signal
    );
    return isObject(data) ? data : {};
  } catch (error) {
    // some servers that speak the Prometheus API have no metadata. the names are useful without it
    if (error instanceof ToolFailure) {
      return {};
    }
    throw error;
  }
}

const metricFamily = (name: string) => name.replace(/_(bucket|count|sum)$/, '');

function describeMetric(name: string, metadata: Record<string, unknown>): Omit<Metric, 'name'> {
  const own = (key: string) => (Object.hasOwn(metadata, key) ? metadata[key] : undefined);
  // the metadata of a histogram stands under the name without the suffix
  const entries = own(name) ?? own(metricFamily(name));
  const entry: unknown = Array.isArray(entries) ? entries[0] : undefined;
  const known = (value: unknown) => (typeof value === 'string' && value && value !== 'unknown' ? value : undefined);
  return isObject(entry) ? { type: known(entry.type), unit: known(entry.unit), help: known(entry.help) } : {};
}

/** Label names of a Prometheus or Loki source, attribute names of a Tempo source. */
export async function listLabels(
  grafana: GrafanaClient,
  source: DataSource,
  { range, selector }: Scope,
  signal: AbortSignal
): Promise<Names> {
  const ask = (path: string, parameters: Record<string, string | undefined>) =>
    getResource(grafana, source, path, parameters, signal);
  const limit = String(MAX_NAMES);
  switch (source.type) {
    case 'prometheus':
      return bounded(dataOf(await ask('api/v1/labels', { ...seconds(range), limit, 'match[]': selector })));
    case 'loki':
      return bounded(dataOf(await ask('labels', { ...nanoseconds(range), query: selector })));
    case 'tempo': {
      const { scopes } = await ask('tags', { ...seconds(range), limit, q: selector });
      return bounded((Array.isArray(scopes) ? scopes : []).flatMap(readScope));
    }
    default:
      throw new ToolFailure('Only Prometheus, Loki and Tempo have labels.');
  }
}

/** Attributes carry their scope, as TraceQL writes them. Intrinsic fields have none. */
function readScope(scope: unknown): string[] {
  if (!isObject(scope) || !Array.isArray(scope.tags)) {
    return [];
  }
  return scope.tags.map((tag) => (scope.name === 'intrinsic' ? String(tag) : `${scope.name}.${tag}`));
}

/** The values of one label or attribute. */
export async function listLabelValues(
  grafana: GrafanaClient,
  source: DataSource,
  label: string,
  { range, selector }: Scope,
  signal: AbortSignal
): Promise<Names> {
  const ask = (path: string, parameters: Record<string, string | undefined>) =>
    getResource(grafana, source, path, parameters, signal);
  const limit = String(MAX_NAMES);
  switch (source.type) {
    case 'prometheus': {
      const path = `api/v1/label/${pathSegment(escapeLabel(label))}/values`;
      return bounded(dataOf(await ask(path, { ...seconds(range), limit, 'match[]': selector })));
    }
    case 'loki': {
      const path = `label/${pathSegment(label)}/values`;
      return bounded(dataOf(await ask(path, { ...nanoseconds(range), query: selector })));
    }
    case 'tempo': {
      const { tagValues } = await ask('tag-values', { tag: label, ...seconds(range), limit, q: selector });
      return bounded((Array.isArray(tagValues) ? tagValues : []).map((tag) => (isObject(tag) ? tag.value : undefined)));
    }
    default:
      throw new ToolFailure('Only Prometheus, Loki and Tempo have labels.');
  }
}

/** The form that Prometheus defines for a label name with other characters than letters, digits and underscores. */
function escapeLabel(label: string): string {
  return /^[a-zA-Z_]\w*$/.test(label)
    ? label
    : `U__${label.replace(/^\d|[^a-zA-Z0-9]/gu, (character) =>
        character === '_' ? '__' : `_${character.codePointAt(0)?.toString(16)}_`
      )}`;
}

/** The label sets of the Loki streams that fit `selector`, all of them: the route of Loki takes no limit. */
export async function listLogStreams(
  grafana: GrafanaClient,
  source: DataSource,
  { range, selector }: Scope,
  signal: AbortSignal
): Promise<Array<Record<string, unknown>>> {
  const answer = await getResource(grafana, source, 'series', { ...nanoseconds(range), 'match[]': selector }, signal);
  return dataOf(answer).filter(isObject);
}

// ---- postgresql

export interface SqlTable {
  schema: string;
  name: string;
  kind: RelationKind;
}

const parseKind = tolerant(oneOf(RELATION_KINDS));

/** `search` is a part of the table name. At most MAX_LISTED_TABLES. */
export async function listTables(
  grafana: GrafanaClient,
  source: DataSource,
  { search, range }: { search?: string; range: ResolvedRange },
  signal: AbortSignal
): Promise<SqlTable[]> {
  const rows = await readCatalog(grafana, source, listTablesSql(search), range, signal);
  return rows.map((row) => ({
    schema: String(row.schema_name),
    name: String(row.table_name),
    kind: parseKind(row.kind) ?? 'unknown',
  }));
}

/** The table with every column that the account of the source can see, or undefined when there is no such table. */
export async function findTable(
  grafana: GrafanaClient,
  source: DataSource,
  { name, range }: { name: string; range: ResolvedRange },
  signal: AbortSignal
): Promise<DiscoveredTable | undefined> {
  // a dot separates the schema, but it can also be a part of a name
  const dot = name.indexOf('.');
  const candidates = [
    ...(dot > 0 ? [{ schema: name.slice(0, dot), name: name.slice(dot + 1) }] : []),
    { schema: 'public', name },
  ];
  for (const candidate of candidates) {
    const rows = await readCatalog(grafana, source, listColumnsSql(candidate), range, signal);
    if (rows.length > 0) {
      return {
        schema: String(rows[0].schema_name),
        name: String(rows[0].table_name),
        kind: parseKind(rows[0].kind) ?? 'unknown',
        columns: rows.map((row) => ({
          name: String(row.column_name),
          dataType: String(row.data_type),
          isBuiltIn: row.is_built_in === true,
        })),
      };
    }
  }
  return undefined;
}

async function readCatalog(
  grafana: GrafanaClient,
  source: DataSource,
  compiled: Compiled<{ sql: string }>,
  range: ResolvedRange,
  signal: AbortSignal
): Promise<Array<Record<string, unknown>>> {
  if (!compiled.ok) {
    throw new ToolFailure(compiled.message);
  }
  const hint = 'The list of tables could not be read.';
  const [frame] = await runQuery(grafana, sqlQuery(source, compiled.sql), range, signal, hint);
  return frame ? frameRows(frame) : [];
}
