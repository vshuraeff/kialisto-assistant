import type { PanelQuery } from '../../contracts';
import { seriesShape } from '../query/queryShape';
import type { QueryDescription, Visualization } from './description';
import { DashboardError } from './error';
import type { JsonObject } from './json';
import { quoted } from './visible';

/** A data source as Grafana reports it. */
export type DataSourceRef = PanelQuery['datasource'];

/** The field that holds the query text, for the types whose query object this file builds. */
const TEXT_FIELDS: ReadonlyMap<string, string> = new Map([
  ['prometheus', 'expr'],
  ['loki', 'expr'],
  ['tempo', 'query'],
  ['grafana-postgresql-datasource', 'rawSql'],
  ['mysql', 'rawSql'],
  ['mssql', 'rawSql'],
]);

// the backend reads field names without regard to case, so a variant could replace the real one
const OWN_FIELDS = ['refid', 'datasource', 'datasourceid', 'hide', 'key'];

/** The traces of a new Tempo panel. */
const PANEL_TRACES = 20;

/** Where schema v2 keeps a variable query that is plain text. */
export const V2_TEXT_KEY = '__legacyStringValue';

export function isSqlType(type: string): boolean {
  return TEXT_FIELDS.get(type) === 'rawSql';
}

/** The name of the field with the text a person reads. A type we do not know can have none. */
export function textFieldOf(type: string | undefined, settings: JsonObject): string | undefined {
  return [TEXT_FIELDS.get(type ?? ''), 'rawSql', 'expr', 'query', V2_TEXT_KEY].find(
    (field) => field !== undefined && Object.hasOwn(settings, field) && typeof settings[field] === 'string'
  );
}

/** A complete query object. `refId` and `datasource` come last, so that no setting can replace them. */
export function finishQuery(settings: JsonObject, refId: string, { uid, type }: DataSourceRef): PanelQuery {
  return { ...withoutOwnFields(settings), refId, datasource: { uid, type } };
}

function withoutOwnFields(settings: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(settings).filter(([field]) => !OWN_FIELDS.includes(field.toLowerCase())));
}

/** A complete query in the form that a new panel takes, the reverse of `newQuerySettings`. */
export function describeQuery({ refId, datasource, ...settings }: PanelQuery): QueryDescription {
  const field = TEXT_FIELDS.get(datasource.type);
  const [text, legend] = [field && settings[field], settings.legendFormat];
  const common = { ref_id: refId, datasource: datasource.uid, ...(settings.hide === true && { hidden: true }) };
  if (field === undefined) {
    return { ...common, query_object: withoutOwnFields(settings) };
  }
  return {
    ...common,
    ...(typeof text === 'string' && { query: text }),
    // an empty one keeps the names of the source, where a dashboard would name the series by the grouping
    ...(field === 'expr' && typeof legend === 'string' && { series_name: legend }),
  };
}

/**
 * What a query of a tool result sets that `describeQuery` cannot carry, because add_panel has no field for it, in words
 * for the model. `usualStepMs` is the step that the tools take for the time range of the result, so another one was
 * asked for.
 */
export function droppedSettings(
  { refId, datasource, ...settings }: PanelQuery,
  visualization: string,
  usualStepMs: number | undefined
): string[] {
  const { maxLines, limit, intervalMs, instant } = settings;
  const hasStep =
    (datasource.type === 'prometheus' && instant !== true) || (datasource.type === 'loki' && visualization !== 'logs');
  return [
    ...(datasource.type === 'loki' && visualization === 'logs' && typeof maxLines === 'number'
      ? [`query ${refId} reads at most ${maxLines} log lines`]
      : []),
    ...(datasource.type === 'tempo' && typeof limit === 'number' && limit !== PANEL_TRACES
      ? [`query ${refId} finds at most ${limit} traces`]
      : []),
    ...(hasStep && usualStepMs !== undefined && typeof intervalMs === 'number' && intervalMs !== usualStepMs
      ? [`query ${refId} has a step of ${intervalMs / 1000} s`]
      : []),
  ];
}

/** The settings of a new query, without refId and data source. */
export function newQuerySettings(type: string, query: QueryDescription, visualization: string): JsonObject {
  const changes = querySettings(type, query);
  if (Object.keys(changes).length === 0 || (TEXT_FIELDS.has(type) && query.query === undefined)) {
    const field = TEXT_FIELDS.has(type) ? 'query' : 'query_object';
    throw new DashboardError(`A query is empty. Send ${field} for the data source type ${quoted(type)}.`);
  }
  const legendFormat =
    // a table and a bar chart read the labels as columns
    query.series_name === undefined &&
    !['table', 'logs', 'logstable', 'barchart', 'geomap', 'nodeGraph'].includes(visualization)
      ? defaultSeriesName(type, query.query ?? '')
      : undefined;
  return {
    ...defaultsFor(type, visualization as Visualization),
    ...(legendFormat !== undefined && { legendFormat }),
    ...changes,
  };
}

/** Labels that a name can hold as {{label}}. Others would come from a source that sends odd names. */
export const LABEL_NAME = /^[a-zA-Z_][\w.]{0,99}$/;

/**
 * The labels of the outermost aggregation of a PromQL or LogQL query, as in sum by (job) (...) or sum(...) by (job),
 * when the aggregation folds each group into one series and nothing around it adds series. Then each series of the
 * result has its own values of them. topk by (job) keeps several series of a job, so it has none.
 */
export function groupingLabels(query: string): string[] | undefined {
  const shape = seriesShape(query);
  return shape.kind === 'grouped' && shape.labels.every((label) => LABEL_NAME.test(label)) ? shape.labels : undefined;
}

/** A legendFormat that names each series by the values of these labels. */
export const labelsName = (labels: string[]): string => labels.map((label) => `{{${label}}}`).join(' ');

/** Prometheus names each series by the labels that differ between the series, its Auto legend. Loki has none. */
export const autoSeriesName = (type: string): string | undefined => (type === 'prometheus' ? '__auto' : undefined);

/** The name of each series when the model sends none, before any data exists: the grouping, or else Auto. */
function defaultSeriesName(type: string, query: string): string | undefined {
  if (TEXT_FIELDS.get(type) !== 'expr') {
    return undefined;
  }
  const labels = groupingLabels(query);
  return labels === undefined ? autoSeriesName(type) : labelsName(labels);
}

/** An existing query with the named settings changed. */
export function changedQuerySettings(type: string, query: QueryDescription, existing: JsonObject): JsonObject {
  const changes = querySettings(type, query);
  if (query.query === undefined) {
    return { ...existing, ...changes };
  }
  const old = existing[TEXT_FIELDS.get(type) ?? ''];
  const oldGrouping = typeof old === 'string' ? groupingLabels(old) : undefined;
  // a name from the grouping of the old query can give several series of the new one the same name. such a name follows
  // the new query, as a description equal to the default does (withDefaultDescription in edit.ts); another one stays
  const isOldName = oldGrouping !== undefined && existing.legendFormat === labelsName(oldGrouping);
  return {
    ...existing,
    ...(isOldName && { legendFormat: defaultSeriesName(type, query.query) ?? '' }),
    ...changes,
    // the query builder of the editor would write its own text over ours
    ...(existing.editorMode === 'builder' && { editorMode: 'code' }),
    ...(existing.rawQuery === false && { rawQuery: true }),
    ...(type === 'tempo' && { queryType: 'traceql' }),
  };
}

function querySettings(type: string, { query, query_object, series_name }: QueryDescription): JsonObject {
  const field = TEXT_FIELDS.get(type);
  if (field === undefined) {
    if (query !== undefined || series_name !== undefined) {
      const wrong = query !== undefined ? 'query' : 'series_name';
      throw new DashboardError(
        `${wrong} does not work for the data source type ${quoted(type)}. Send query_object with the fields of this type.`
      );
    }
    return withoutOwnFields(query_object ?? {});
  }
  if (query_object !== undefined) {
    throw new DashboardError(
      `query_object does not work for the data source type ${quoted(type)}. Send query as text.`
    );
  }
  if (query?.trim() === '') {
    throw new DashboardError('A query is empty. Write the complete query text.');
  }
  if (series_name !== undefined && field !== 'expr') {
    throw new DashboardError(
      `series_name works only with Prometheus and Loki, not with the type ${quoted(type)}. Name the column in the query.`
    );
  }
  return {
    ...(query !== undefined && { [field]: query }),
    ...(series_name !== undefined && { legendFormat: series_name }),
  };
}

function defaultsFor(type: string, visualization: Visualization): JsonObject {
  switch (type) {
    case 'prometheus': {
      const instant = ['table', 'barchart', 'geomap', 'nodeGraph'].includes(visualization);
      const format = instant ? 'table' : visualization === 'heatmap' ? 'heatmap' : 'time_series';
      return { expr: '', range: !instant, instant, format, editorMode: 'code' };
    }
    case 'loki':
      return { expr: '', queryType: 'range', direction: 'backward', editorMode: 'code' };
    case 'tempo':
      return { query: '', queryType: 'traceql', limit: PANEL_TRACES, spss: 3, tableType: 'traces' };
    default:
      return isSqlType(type)
        ? {
            rawSql: '',
            rawQuery: true,
            editorMode: 'code',
            format: visualization === 'timeseries' || visualization === 'heatmap' ? 'time_series' : 'table',
          }
        : {};
  }
}
