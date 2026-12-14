import { rangeUtil, type DataFrame } from '@grafana/data';

import type { PanelDisplay, PanelQuery, ReadTool, ToolResult } from '../../contracts';
import { listLabels, listLabelValues, listLogStreams, searchMetrics, type Metric } from './discovery';
import { describeFrames, isLogFrame, isSeriesFrame } from './frames';
import type { DataSource, GrafanaClient } from './grafana';
import { findPromqlUnit } from './promqlUnit';
import { MAX_POINTS, pointLimits, runQuery, ToolFailure } from './request';
import { findSourceFor, listDataSources, toolsOfType } from './sources';
import { canFit, fitLines, quoted, quotedName, SourceText } from './text';
import {
  isoTime,
  rangeText,
  resolveTimeRange,
  TIME_PARAMETERS,
  type ResolvedRange,
  type TimeArguments,
} from './timeRange';
import { logqlTitle, promqlTitle, queryTitle, traceqlTitle } from './panelTitles';
import { LOOK_PROPERTIES, QUERY_LOOK_PROPERTIES } from '../dashboard/description';
import { lookArguments, LOOK_FIELDS, withLook, type LookRequest } from './panelLook';
import { boundedResult, DATASOURCE_PARAMETER, panelFor, reportFailures, TITLE_PARAMETER } from './toolKit';
import { spanTable } from './trace';

/** A browser draws more series slowly, and nobody can read them. */
const MAX_DRAWN_SERIES = 100;
const DEFAULT_LINES = 100;
const MAX_LINES = 1000;
const DEFAULT_TRACES = 20;
const MAX_TRACES = 100;
const SPANS_PER_TRACE = 3;

interface DataSourceArguments extends TimeArguments {
  datasource: string;
}

interface QueryArguments extends DataSourceArguments {
  query: string;
  /** Of the panel. */
  title?: string;
}

/** A query of Prometheus or Loki, whose series get their names from a legendFormat. */
interface SeriesArguments extends QueryArguments {
  series_name?: string;
  step?: string;
}

const SERIES_NAME_PARAMETER = {
  type: 'string',
  description: 'Name of each series from its labels, such as {{job}} {{instance}}. Default: the labels that differ.',
};

export function createReadTools(grafana: GrafanaClient): ReadTool[] {
  const listDatasources: ReadTool<{ type?: string }> = {
    name: 'list_datasources',
    effect: 'read',
    description:
      'Lists the data sources with uid, name, type and the tools that work on each. Call it first: every other tool needs a uid.',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Only types that contain this text, for example prometheus or sql.' },
      },
      additionalProperties: false,
    },
    execute: ({ type }, context) =>
      reportFailures(context, async () => {
        const sources = listDataSources(grafana, type);
        if (sources.length === 0) {
          throw new ToolFailure(
            type
              ? `No data source has a type with ${quoted(type, 60)}. Call list_datasources without type.`
              : 'This user cannot query any data source.'
          );
        }
        const lines = sources.map(
          ({ uid, name, type: own }) =>
            `uid ${quotedName(uid)}, name ${quotedName(name)}, type ${quotedName(own)}, tools: ${toolsOfType(own).join(', ')}`
        );
        const head = [`${sources.length} data sources.`];
        const narrow = (shown: number) => `Only ${shown} are shown. Send type to see others.`;
        return boundedResult(fitLines(head, lines, context.maxResultChars, narrow), context.maxResultChars);
      }),
  };

  const findMetrics: ReadTool<DataSourceArguments & { search: string }> = {
    name: 'find_metrics',
    effect: 'read',
    description:
      'Finds Prometheus metrics by a part of their name, with type, unit and help. Use it before query_prometheus when you do not know the exact name.',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        search: { type: 'string', description: 'Part of the name. Several words must all occur: "http duration".' },
        ...TIME_PARAMETERS,
      },
      required: ['datasource', 'search'],
      additionalProperties: false,
    },
    execute: ({ datasource, search, ...time }, context) =>
      reportFailures(context, async () => {
        const source = findSourceFor(grafana, datasource, 'find_metrics');
        const range = resolveTimeRange(time, context.timeRange);
        const { metrics, complete } = await searchMetrics(grafana, source, { search, range }, context.signal);
        const text = new SourceText(!complete);
        const head = [
          metrics.length > 0
            ? `${complete ? '' : '≥ '}${metrics.length} metrics from ${rangeText(range)}.`
            : `No metric name contains ${text.quoted(search, 60)} from ${rangeText(range)}. Try one shorter word, or a longer time range.`,
        ];
        const narrow = (shown: number) => `Only ${shown} are shown. Use a longer search text.`;
        const lines = metrics.map((metric) => metricLine(metric, text));
        return boundedResult(
          text.finish(fitLines(head, lines, context.maxResultChars, narrow)),
          context.maxResultChars
        );
      }),
  };

  const listLabelsTool: ReadTool<DataSourceArguments & { label?: string; selector?: string }> = {
    name: 'list_labels',
    effect: 'read',
    description:
      'Lists the label names of a Prometheus or Loki source or the attribute names of a Tempo source. With label it lists the values of that one. Use it to write a correct filter. Leave out label and selector when you do not need them.',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        label: { type: 'string', description: 'A name from an earlier answer, to get its values.' },
        selector: {
          type: 'string',
          description:
            'Only data that fits, for example up{job="api"}, {job="api"}, or {resource.service.name="api"} for Tempo.',
        },
        ...TIME_PARAMETERS,
      },
      required: ['datasource'],
      additionalProperties: false,
    },
    execute: ({ datasource, label, selector, ...time }, context) =>
      reportFailures(context, async () => {
        const source = findSourceFor(grafana, datasource, 'list_labels');
        const range = resolveTimeRange(time, context.timeRange);
        const scope = { range, selector };
        const { names, complete } = label
          ? await listLabelValues(grafana, source, label, scope, context.signal)
          : await listLabels(grafana, source, scope, context.signal);
        const text = new SourceText(!complete);
        const what = label ? `values of ${text.quoted(label, 100)}` : 'names';
        const head = [
          names.length > 0
            ? `${complete ? '' : '≥ '}${names.length} ${what} from ${rangeText(range)}.`
            : `No ${what} from ${rangeText(range)}. Check ${label ? 'the name with list_labels without label' : 'the selector'}, or use a longer time range.`,
        ];
        const narrow = (shown: number) => `Only ${shown} are shown. Send a selector to get fewer.`;
        if (label && source.type === 'tempo') {
          head.push('In TraceQL the values of status and kind have no quotes: status=error. Other texts have quotes.');
        }
        const lines = names.map((name) => (label ? text.quoted(name) : text.name(name)));
        return boundedResult(
          text.finish(fitLines(head, lines, context.maxResultChars, narrow)),
          context.maxResultChars
        );
      }),
  };

  const listStreams: ReadTool<DataSourceArguments & { selector: string }> = {
    name: 'list_log_streams',
    effect: 'read',
    description:
      'Lists the Loki log streams that fit a selector, each with all its labels. Use it to see which logs exist before query_loki.',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        selector: { type: 'string', description: 'Label filter such as {service_name="api"}. See list_labels.' },
        ...TIME_PARAMETERS,
      },
      required: ['datasource', 'selector'],
      additionalProperties: false,
    },
    execute: ({ datasource, selector, ...time }, context) =>
      reportFailures(context, async () => {
        const source = findSourceFor(grafana, datasource, 'list_log_streams');
        const range = resolveTimeRange(time, context.timeRange);
        const streams = await listLogStreams(grafana, source, { selector, range }, context.signal);
        const text = new SourceText();
        const head = [
          streams.length > 0
            ? `${streams.length} streams from ${rangeText(range)}.`
            : `No stream fits ${text.quoted(selector)} from ${rangeText(range)}. Check names and values with list_labels.`,
        ];
        const narrow = (shown: number) => `Only ${shown} are shown. Add a label to the selector.`;
        const lines = canFit(streams, context.maxResultChars).map((labels) => text.labels(labels));
        return boundedResult(
          text.finish(fitLines(head, lines, context.maxResultChars, narrow)),
          context.maxResultChars
        );
      }),
  };

  const queryPrometheus: ReadTool<SeriesArguments & { instant?: boolean }> = {
    name: 'query_prometheus',
    effect: 'read',
    description:
      'Runs a PromQL query and shows it as a chart to the user. Gives statistics of each series. Find names with find_metrics and list_labels first.',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        query: {
          type: 'string',
          description: 'PromQL, for example sum by (job) (rate(http_requests_total[$__rate_interval])).',
        },
        instant: { type: 'boolean', description: 'true: only the value at the end of the time range, as a table.' },
        step: { type: 'string', description: 'Time between two points, for example 1m. Leave out for a good default.' },
        title: TITLE_PARAMETER,
        series_name: SERIES_NAME_PARAMETER,
        ...QUERY_LOOK_PROPERTIES,
        ...TIME_PARAMETERS,
      },
      required: ['datasource', 'query'],
      additionalProperties: false,
    },
    checksOwnParameters: LOOK_FIELDS,
    execute: ({ datasource, query, title, instant = false, step, series_name, from, to, ...look }, context) =>
      reportFailures(context, async () => {
        const source = findSourceFor(grafana, datasource, 'query_prometheus');
        const range = resolveTimeRange({ from, to }, context.timeRange);
        refuseVariables(query, source);
        const { intervalMs } = stepFor(range, step);
        const panelQuery: PanelQuery = {
          ...reference(source),
          expr: query,
          instant,
          range: !instant,
          format: instant ? 'table' : 'time_series',
          editorMode: 'code',
          interval: `${intervalMs / 1000}s`,
          intervalMs,
          maxDataPoints: MAX_POINTS,
        };
        const hint = 'Correct the PromQL. Check names with find_metrics and list_labels.';
        const frames = await runQuery(grafana, panelQuery, range, context.signal, hint);
        // a unit of a table would also format each label that reads as a number, such as a port or a status code
        const unit = instant ? undefined : findPromqlUnit(query);
        const about = instant ? `at ${isoTime(range.toMs)}` : `from ${rangeText(range)}, step ${intervalMs / 1000} s`;
        return show(frames, {
          head: `PromQL result ${about}.`,
          empty:
            'No series. Check the metric with find_metrics and the labels with list_labels, or use a longer time range.',
          narrow: 'Aggregate with sum by (...) or topk(10, ...), or filter by a label.',
          panel: panelFor(
            queryTitle(title, query, promqlTitle(query)),
            instant ? 'table' : 'timeseries',
            panelQuery,
            range
          ),
          look: {
            given: lookArguments(look),
            namingSource: 'prometheus',
            seriesName: series_name,
            unit,
            queryText: query,
          },
          maxChars: context.maxResultChars,
        });
      }),
  };

  const queryLoki: ReadTool<SeriesArguments & { limit?: number }> = {
    name: 'query_loki',
    effect: 'read',
    description:
      'Runs a LogQL query: log lines, or numbers such as count_over_time. Shows the result to the user. Find labels with list_labels first.',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        query: {
          type: 'string',
          description:
            'LogQL, for example {service_name="api"} |= "error", or sum by (level) (count_over_time({service_name="api"}[5m])).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LINES,
          description: `Maximum number of log lines, newest first. Default ${DEFAULT_LINES}.`,
        },
        step: {
          type: 'string',
          description: 'Only for numbers: time between two points, for example 1m. Leave out for log lines.',
        },
        title: TITLE_PARAMETER,
        series_name: SERIES_NAME_PARAMETER,
        ...QUERY_LOOK_PROPERTIES,
        ...TIME_PARAMETERS,
      },
      required: ['datasource', 'query'],
      additionalProperties: false,
    },
    checksOwnParameters: LOOK_FIELDS,
    execute: ({ datasource, query, title, limit = DEFAULT_LINES, step, series_name, from, to, ...look }, context) =>
      reportFailures(context, async () => {
        const source = findSourceFor(grafana, datasource, 'query_loki');
        const range = resolveTimeRange({ from, to }, context.timeRange);
        refuseVariables(query, source);
        const { intervalMs } = stepFor(range, step);
        const panelQuery: PanelQuery = {
          ...reference(source),
          expr: query,
          queryType: 'range',
          direction: 'backward',
          maxLines: limit,
          editorMode: 'code',
          step: `${intervalMs / 1000}s`,
          intervalMs,
          maxDataPoints: MAX_POINTS,
        };
        const hint = 'Correct the LogQL. Check labels with list_labels.';
        const frames = await runQuery(grafana, panelQuery, range, context.signal, hint);
        const isLogs = frames.some(isLogFrame);
        const lines = isLogs ? frames.reduce((sum, { length }) => sum + length, 0) : 0;
        return show(frames, {
          head:
            `LogQL result from ${rangeText(range)}${isLogs ? '' : `, step ${intervalMs / 1000} s`}.` +
            (lines >= limit ? ` The limit of ${limit} lines was reached, so older lines can exist.` : ''),
          empty: 'Nothing found. Check the labels with list_labels, use a shorter filter text or a longer time range.',
          narrow: 'Add a filter such as |= "text", a lower limit, or count lines with count_over_time.',
          panel: panelFor(
            queryTitle(title, query, logqlTitle(query)),
            isLogs ? 'logs' : 'timeseries',
            panelQuery,
            range
          ),
          look: { given: lookArguments(look), namingSource: 'loki', seriesName: series_name, queryText: query },
          maxChars: context.maxResultChars,
        });
      }),
  };

  const queryTempo: ReadTool<QueryArguments & { limit?: number }> = {
    name: 'query_tempo',
    effect: 'read',
    description:
      'Searches traces with TraceQL, or shows the spans of one trace when query is a trace id. Shows the result to the user. Find attributes with list_labels first.',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        query: {
          type: 'string',
          description:
            'TraceQL, for example {resource.service.name="api" && status=error && duration>100ms}, or a trace id from an earlier answer. status and kind have no scope, and their values no quotes. There is no order by, limit or field list.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_TRACES,
          description: `Maximum number of traces. Default ${DEFAULT_TRACES}.`,
        },
        title: TITLE_PARAMETER,
        description: LOOK_PROPERTIES.description,
        ...TIME_PARAMETERS,
      },
      required: ['datasource', 'query'],
      additionalProperties: false,
    },
    checksOwnParameters: ['description'],
    execute: ({ datasource, query, title, limit = DEFAULT_TRACES, from, to, ...look }, context) =>
      reportFailures(context, async () => {
        const source = findSourceFor(grafana, datasource, 'query_tempo');
        const range = resolveTimeRange({ from, to }, context.timeRange);
        refuseVariables(query, source);
        const id = query.trim();
        // a TraceQL query always has braces
        const isId = /^[\da-f]{1,32}$/i.test(id);
        const panelQuery: PanelQuery = isId
          ? { ...reference(source), queryType: 'traceId', query: id }
          : { ...reference(source), queryType: 'traceql', query, limit, spss: SPANS_PER_TRACE, tableType: 'traces' };
        const hint = isId
          ? 'Check the id, or use a longer time range.'
          : 'Correct the TraceQL. A failed span is status=error, without quotes and without a scope. Other attributes need a scope, such as span.http.method. There is no order by, limit or field list. Check attributes with list_labels.';
        const frames = await runQuery(grafana, panelQuery, range, context.signal, hint);
        const found = frames[0]?.length ?? 0;
        return show(isId ? frames.map(spanTable) : frames, {
          head:
            (isId
              ? `Trace ${id}, spans with an error first, then the longest.`
              : `Traces from ${rangeText(range)}.${found > 0 ? ` The column nested holds at most ${SPANS_PER_TRACE} of the spans that fit.` : ''}`) +
            (!isId && found >= limit ? ` The limit of ${limit} traces was reached, so more can exist.` : ''),
          empty: 'No trace found. Check attributes with list_labels, or use a longer time range.',
          narrow: isId ? 'Search spans with TraceQL instead.' : 'Use a lower limit or another condition.',
          panel: panelFor(
            queryTitle(title, query, isId ? `Trace ${id}` : traceqlTitle(query)),
            isId ? 'traces' : 'table',
            panelQuery,
            range
          ),
          look: { given: lookArguments(look), queryText: query },
          maxChars: context.maxResultChars,
        });
      }),
  };

  return [listDatasources, findMetrics, listLabelsTool, listStreams, queryPrometheus, queryLoki, queryTempo];
}

function reference({ uid, type }: DataSource): PanelQuery {
  return { refId: 'A', datasource: { uid, type } };
}

function metricLine({ name, type, unit, help }: Metric, text: SourceText): string {
  const details = [type, unit && `unit ${unit}`]
    .filter((detail) => detail !== undefined)
    .map((detail) => text.quoted(detail, 40));
  return [
    text.name(name),
    ...(details.length > 0 ? [`(${details.join(', ')})`] : []),
    ...(help ? [text.quoted(help)] : []),
  ].join(' ');
}

const bothForms = (names: string[]) => names.flatMap((name) => [`$${name}`, `\${${name}}`]);
const STEP_AND_RANGE = bothForms(['__interval', '__interval_ms', '__range', '__range_s', '__range_ms']);

/** What the backend of each data source replaces, in the versions that Grafana 13.4.0 brings. Tempo replaces nothing. */
const MACROS = new Map([
  ['prometheus', [...STEP_AND_RANGE, ...bothForms(['__rate_interval', '__rate_interval_ms'])]],
  ['loki', [...STEP_AND_RANGE, '$__auto']],
]);

/**
 * Our request goes to the backend, which knows its own macros only, while a panel in the browser replaces every
 * variable. So the two would show different data.
 */
export function refuseVariables(query: string, { type }: DataSource): void {
  const macros = MACROS.get(type) ?? [];
  // a dollar sign before a digit is a group of label_replace
  const variables = query.match(/\$[a-zA-Z_]\w*|\$\{\w[^}]*\}|\[\[\w+(:\w+)?\]\]/g) ?? [];
  const unknown = variables.find((variable) => !macros.includes(variable));
  if (unknown) {
    throw new ToolFailure(
      `The query holds the variable ${quoted(unknown, 60)}, which has no value here. Write the value itself.` +
        (macros.length > 0
          ? ` Only these are replaced: ${macros.filter((macro) => !macro.includes('{')).join(', ')}.`
          : '')
    );
  }
}

function stepFor(range: ResolvedRange, step: string | undefined): { intervalMs: number } {
  if (step === undefined) {
    return pointLimits(range);
  }
  const intervalMs = /^\d{1,6}(ms|[smhdw])$/.test(step) ? rangeUtil.intervalToMs(step) : 0;
  if (intervalMs < 1000) {
    throw new ToolFailure(
      `step is not a duration of 1s or longer: ${quoted(step, 60)}. Leave it out, or use a value such as 30s, 5m or 1h.`
    );
  }
  if ((range.toMs - range.fromMs) / intervalMs > MAX_POINTS) {
    const usual = rangeUtil.secondsToHms(pointLimits(range).intervalMs / 1000);
    throw new ToolFailure(`The step ${step} gives more than ${MAX_POINTS} points. Leave it out, or use ${usual}.`);
  }
  return { intervalMs };
}

interface Shown {
  head: string;
  empty: string;
  narrow: string;
  panel: PanelDisplay;
  /** For a panel whose look the model can set. */
  look?: Omit<LookRequest, 'frames'>;
  maxChars: number;
}

function show(frames: DataFrame[], { head, empty, narrow, panel, look, maxChars }: Shown): ToolResult {
  const series = frames.filter(isSeriesFrame).reduce((sum, { fields }) => sum + fields.length - 1, 0);
  const isDrawn = frames.some(({ length }) => length > 0) && series <= MAX_DRAWN_SERIES;
  const lines = [head];
  if (series > MAX_DRAWN_SERIES) {
    lines.push(`The user sees no chart, because it would have ${series} series.`);
  }
  const shown = isDrawn && look ? withLook(panel, { ...look, frames }) : { panel, line: '' };
  if (shown.line) {
    lines.push(shown.line);
  }
  return boundedResult(
    describeFrames(frames, { maxChars, head: lines, empty, narrow }),
    maxChars,
    isDrawn ? shown.panel : undefined
  );
}
