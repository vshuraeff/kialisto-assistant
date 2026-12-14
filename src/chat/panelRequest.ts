import {
  dateMath,
  dateTime,
  dateTimeFormat,
  type FieldConfigSource,
  textUtil,
  FieldType,
  type PanelData,
  rangeUtil,
  type TimeRange,
} from '@grafana/data';
import { isExpressionReference } from '@grafana/runtime';

import { type PanelDisplay, type PanelQuery, parseToolDisplay } from '../contracts';
import { isObject, tolerant } from '../contracts/parse';
import { restoreBarAxes } from '../tools/dashboard/description';
import { safeSettings } from './safeSettings';

/** What Grafana needs to query and draw a panel, taken from a display that a tool or a stored record holds. */
export interface PanelRequest {
  title: string;
  visualization: string;
  datasource: { uid?: string };
  queries: PanelQuery[];
  rawRange: PanelDisplay['timeRange'];
  dashboardUid?: string;
  options: Record<string, unknown>;
  fieldConfig: FieldConfigSource;
  /** HTML for the info icon: the description of the look as plain text. */
  description?: string;
  /** Why it cannot be drawn. Nothing is queried then. */
  problem?: string;
}

/**
 * Only visualizations that show data and nothing else. Others load pages, feeds, maps or images from addresses in
 * their options, or come from plugins whose behavior is not known here.
 */
export const VISUALIZATIONS: ReadonlySet<string> = new Set([
  ...['timeseries', 'trend', 'barchart', 'bargauge', 'gauge', 'stat', 'piechart', 'histogram', 'heatmap'],
  ...['state-timeline', 'status-history', 'candlestick', 'xychart', 'table', 'logs', 'traces'],
]);

const MIXED_SOURCE = { uid: '-- Mixed --' };

/** Settings for the narrow card of a live panel. Those of the display win. */
const CARD_SETTINGS: Partial<Record<string, { options?: Record<string, unknown>; custom?: Record<string, unknown> }>> =
  {
    // grafana gives each table column at least 150 pixels, so a card would cut the third column off
    table: { custom: { minWidth: 80 } },
    logs: { options: { wrapLogMessage: true } },
  };

const INVALID_DISPLAY: PanelRequest = {
  title: 'Panel',
  visualization: '',
  datasource: {},
  queries: [],
  rawRange: { from: '', to: '' },
  options: {},
  fieldConfig: { defaults: {}, overrides: [] },
  problem: 'The definition of this panel is not valid.',
};

export function toPanelRequest(value: unknown): PanelRequest {
  const display = tolerant(parseToolDisplay)(value);
  if (display?.kind !== 'panel') {
    return INVALID_DISPLAY;
  }
  const { title, visualization, queries, timeRange, options, fieldConfig = {}, look } = restoreBarAxes(display);
  const sources = new Set(queries.filter((query) => !isExpressionReference(query.datasource)).map(sourceOf));
  const { defaults, overrides } = fieldConfig;
  const card = CARD_SETTINGS[visualization];
  const safeDefaults = safeObject(defaults);
  return {
    title: title.trim() || 'Untitled panel',
    visualization,
    datasource: sources.size > 1 ? MIXED_SOURCE : { uid: [...sources][0] },
    queries,
    rawRange: timeRange,
    ...(display.dashboardUid && { dashboardUid: display.dashboardUid }),
    // grafana puts the description into the page as HTML. code spans are the only markdown that it keeps
    ...(typeof look?.description === 'string' &&
      look.description.trim() !== '' && {
        description: textUtil.escapeHtml(look.description).replace(/`([^`]+)`/g, '<code>$1</code>'),
      }),
    options: { ...card?.options, ...safeObject(options) },
    fieldConfig: {
      defaults: card?.custom
        ? { ...safeDefaults, custom: { ...card.custom, ...(isObject(safeDefaults.custom) && safeDefaults.custom) } }
        : safeDefaults,
      overrides: Array.isArray(overrides) ? overrides.filter(isOverride).map(safeOverride) : [],
    },
    problem: findProblem(visualization, sources, timeRange),
  };
}

function sourceOf({ datasource }: PanelQuery) {
  return datasource.uid;
}

function findProblem(visualization: string, sources: ReadonlySet<string>, timeRange: PanelDisplay['timeRange']) {
  if (!VISUALIZATIONS.has(visualization)) {
    return `Panels of the type "${visualization}" are not shown here.`;
  }
  // grafana would take its default source in place of an empty one
  if (sources.size === 0 || sources.has('')) {
    return 'This panel does not name its data source.';
  }
  return toTimeRange(timeRange) ? undefined : 'The time range of this panel is not valid.';
}

function safeObject(value: unknown) {
  const safe = safeSettings(value);
  return isObject(safe) ? safe : {};
}

type Override = FieldConfigSource['overrides'][number];

function isOverride(value: unknown): value is Override {
  return isObject(value) && isObject(value.matcher) && Array.isArray(value.properties);
}

function safeOverride({ matcher, properties }: Override): Override {
  const safe = safeSettings(properties);
  return { matcher, properties: Array.isArray(safe) ? safe : [] };
}

/** Relative ranges are read again at every query. Undefined when the range is not valid. */
export function toTimeRange({ from, to }: PanelDisplay['timeRange']): TimeRange | undefined {
  const raw = { from: toTimeInput(from), to: toTimeInput(to) };
  if (!dateMath.isValid(raw.from) || !dateMath.isValid(raw.to)) {
    return undefined;
  }
  const range = rangeUtil.convertRawToRange(raw);
  return range.from.isBefore(range.to) ? range : undefined;
}

/** "Last 1 hour", or two moments in the time zone of the user. The second one has no date when it is the same. */
export function describeRange(rawRange: PanelDisplay['timeRange']): string {
  const range = toTimeRange(rawRange);
  if (!range || typeof range.raw.from === 'string' || typeof range.raw.to === 'string') {
    return rangeUtil.describeTimeRange(rawRange);
  }
  const [from, to] = [range.from, range.to].map((moment) => dateTimeFormat(moment, { format: 'YYYY-MM-DD HH:mm' }));
  const dateLength = 'YYYY-MM-DD '.length;
  return `${from} to ${from.slice(0, dateLength) === to.slice(0, dateLength) ? to.slice(dateLength) : to}`;
}

/** Grafana reads a number in a text as a year, and not as milliseconds. */
function toTimeInput(value: string) {
  return /^\d+$/.test(value) ? dateTime(Number(value)) : value;
}

/** Address inside Grafana that shows the queries in Explore. Undefined when there is nothing to query. */
export function explorePath({ datasource, queries, rawRange }: PanelRequest) {
  if (!datasource.uid) {
    return undefined;
  }
  const panes = JSON.stringify({ panel: { datasource: datasource.uid, queries, range: rawRange } });
  return `/explore?${new URLSearchParams({ schemaVersion: '1', panes }).toString()}`;
}

type Need = 'a time field' | 'a number field' | '2 number fields' | 'a text or time field';

/** Without these fields a visualization shows a message of core, which the docked panel has not the context for. */
const NEEDS: Partial<Record<string, Need[]>> = {
  timeseries: ['a time field', 'a number field'],
  candlestick: ['a time field', 'a number field'],
  'state-timeline': ['a time field'],
  'status-history': ['a time field'],
  barchart: ['a text or time field', 'a number field'],
  trend: ['2 number fields'],
  xychart: ['2 number fields'],
  histogram: ['a number field'],
  heatmap: ['a number field'],
  gauge: ['a number field'],
  bargauge: ['a number field'],
  piechart: ['a number field'],
};

/** Says why data cannot be drawn. Undefined when it can. */
export function findDataProblem({ visualization, options }: PanelRequest, { series }: PanelData) {
  if (series.every((frame) => frame.length === 0)) {
    return 'No data in this time range.';
  }
  const count = (type: FieldType) =>
    series.flatMap(({ fields }) => fields).filter((field) => field.type === type).length;
  // a panel that names its fields can show text in place of numbers
  const namesFields = isObject(options.reduceOptions) && Boolean(options.reduceOptions.fields);
  const isMet: Record<Need, boolean> = {
    'a time field': count(FieldType.time) > 0,
    'a number field': count(FieldType.number) > 0 || namesFields,
    '2 number fields': count(FieldType.number) > 1,
    'a text or time field': count(FieldType.string) + count(FieldType.time) > 0,
  };
  const missing = NEEDS[visualization]?.find((need) => !isMet[need]);
  return missing && `A panel of the type "${visualization}" needs ${missing} in its data.`;
}
