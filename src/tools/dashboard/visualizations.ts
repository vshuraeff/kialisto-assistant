import { getValueFormats, stringToJsRegex } from '@grafana/data';

import type { MappingDescription, OverrideDescription, PanelChange, PanelLook, Visualization } from './description';
import { DashboardError } from './error';
import { getIn, listOf, objectOf, removeIn, setIn, type JsonObject, type JsonPath } from './json';
import { quoted } from './visible';

/** The options below are those of this version. Grafana uses it to migrate options of older panels. */
export const PLUGIN_VERSION = '13.4.0';

/** The parts of a panel that its visualization reads. */
export interface Look {
  options: JsonObject;
  /** `defaults` and `overrides`. */
  fieldConfig: JsonObject;
}

interface Kind {
  /** Usual size in the grid of 24 columns. */
  width: number;
  height: number;
  options: JsonObject;
  custom?: JsonObject;
}

const REDUCE = { calcs: ['lastNotNull'], fields: '', values: false };
const LEGEND = { showLegend: true, displayMode: 'list', placement: 'bottom', calcs: [] };
/** The values of each series beside its name, as most dashboards show them. */
const VALUE_LEGEND = { ...LEGEND, displayMode: 'table', calcs: ['mean', 'max', 'lastNotNull'] };
const TOOLTIP = { mode: 'multi', sort: 'desc' };

// Grafana fills in the defaults of the plugin, so only what differs or what a setting builds on is here
const KINDS: Record<Visualization, Kind> = {
  timeseries: {
    width: 12,
    height: 8,
    options: { legend: VALUE_LEGEND, tooltip: TOOLTIP },
    custom: { fillOpacity: 10 },
  },
  stat: { width: 6, height: 5, options: { reduceOptions: REDUCE } },
  gauge: { width: 6, height: 6, options: { reduceOptions: REDUCE } },
  bargauge: { width: 12, height: 8, options: { reduceOptions: REDUCE, orientation: 'horizontal' } },
  barchart: { width: 12, height: 8, options: { legend: LEGEND, tooltip: TOOLTIP, stacking: 'none' } },
  piechart: {
    width: 8,
    height: 8,
    options: { reduceOptions: REDUCE, legend: { ...LEGEND, values: ['percent'] }, tooltip: TOOLTIP },
  },
  table: { width: 24, height: 9, options: { showHeader: true } },
  logs: { width: 24, height: 10, options: { showTime: true, wrapLogMessage: true, sortOrder: 'Descending' } },
  heatmap: { width: 12, height: 8, options: { legend: { show: true, placement: 'bottom' } } },
  'state-timeline': { width: 24, height: 7, options: { legend: LEGEND, tooltip: TOOLTIP } },
  text: { width: 24, height: 4, options: { mode: 'markdown', content: '' } },
  geomap: {
    width: 16,
    height: 10,
    options: {
      view: { id: 'fit', allLayers: true, padding: 16, maxZoom: 12 },
      layers: [{ type: 'markers', name: 'Locations', location: { mode: 'auto' }, config: { showLegend: true } }],
      tooltip: { mode: 'details' },
    },
  },
  histogram: { width: 12, height: 8, options: { legend: LEGEND, tooltip: TOOLTIP } },
  'status-history': { width: 16, height: 8, options: { legend: LEGEND, tooltip: TOOLTIP } },
  candlestick: { width: 16, height: 9, options: { legend: LEGEND, tooltip: TOOLTIP } },
  trend: { width: 12, height: 8, options: { legend: VALUE_LEGEND, tooltip: TOOLTIP } },
  xychart: { width: 12, height: 8, options: { mapping: 'auto', legend: LEGEND, tooltip: TOOLTIP } },
  nodeGraph: { width: 16, height: 10, options: {} },
  flamegraph: { width: 24, height: 10, options: {} },
  traces: { width: 24, height: 10, options: {} },
  logstable: { width: 24, height: 10, options: {} },
  canvas: { width: 16, height: 10, options: {} },
  debug: { width: 12, height: 8, options: {} },
  alertlist: { width: 12, height: 8, options: {} },
  annolist: { width: 12, height: 8, options: {} },
  dashlist: { width: 12, height: 8, options: {} },
  news: { width: 12, height: 8, options: {} },
  live: { width: 12, height: 8, options: {} },
};

export const QUERYLESS: ReadonlySet<string> = new Set(['text', 'alertlist', 'annolist', 'dashlist', 'news', 'live']);

export function usualSize(visualization: Visualization): { width: number; height: number } {
  const { width, height } = KINDS[visualization];
  return { width, height };
}

/** What makes thresholds visible in a new panel. The other types show them without it. */
const THRESHOLD_DEFAULTS: Partial<Record<Visualization, JsonObject>> = {
  timeseries: { custom: { fillOpacity: 10, thresholdsStyle: { mode: 'line' } } },
  barchart: { custom: { thresholdsStyle: { mode: 'line' } } },
  table: { custom: { cellOptions: { type: 'color-text' } } },
  'state-timeline': { color: { mode: 'thresholds' } },
};

interface NewLookOptions {
  /** Its data has one row for each slice or bar, as SQL gives it. */
  rowsAreItems?: boolean;
  hasThresholds?: boolean;
  /** As wide as the dashboard, so that a legend table fits beside the chart. */
  isWide?: boolean;
}

/** The look of a new panel. */
export function newLook(
  visualization: Visualization,
  { rowsAreItems = false, hasThresholds = false, isWide = false }: NewLookOptions = {}
): Look {
  const { options: usual, custom } = KINDS[visualization];
  const showsItems = visualization === 'piechart' || visualization === 'bargauge';
  const defaults = custom ? { custom } : {};
  const options =
    isWide && visualization === 'timeseries' ? { ...usual, legend: { ...VALUE_LEGEND, placement: 'right' } } : usual;
  return {
    options: showsItems && rowsAreItems ? { ...options, reduceOptions: { ...REDUCE, values: true } } : options,
    fieldConfig: {
      defaults: hasThresholds ? { ...defaults, ...THRESHOLD_DEFAULTS[visualization] } : defaults,
      overrides: [],
    },
  };
}

const SERIES: readonly string[] = ['timeseries', 'barchart', 'state-timeline', 'status-history', 'trend'];
const REDUCED: readonly string[] = ['stat', 'gauge', 'bargauge', 'piechart'];

/** Options with the same meaning in several visualizations. Every other option belongs to one of them. */
const SHARED_OPTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ['legend', [...SERIES, 'piechart']],
  ['tooltip', [...SERIES, 'piechart']],
  ['timezone', ['timeseries', 'state-timeline']],
  ['reduceOptions', REDUCED],
  ['orientation', [...REDUCED, 'barchart']],
  ['text', [...REDUCED, 'barchart']],
]);
const SHARED_CUSTOM: ReadonlyMap<string, readonly string[]> = new Map([
  ['hideFrom', [...SERIES, 'piechart', 'heatmap']],
  ['fillOpacity', SERIES],
  ['lineWidth', SERIES],
  ['gradientMode', ['timeseries', 'barchart']],
  ['thresholdsStyle', ['timeseries', 'barchart']],
  ...['Placement', 'Label', 'Width', 'SoftMin', 'SoftMax', 'GridShow', 'CenteredZero', 'ColorMode', 'BorderShow'].map(
    (name): [string, readonly string[]] => [`axis${name}`, SERIES]
  ),
]);

function sharedPart(value: unknown, shared: ReadonlyMap<string, readonly string[]>, from: string, to: string) {
  const isShared = (key: string) => [from, to].every((type) => shared.get(key)?.includes(type));
  return Object.fromEntries(Object.entries(objectOf(value)).filter(([key]) => isShared(key)));
}

/** Drops what belongs to the old visualization only. Unit, limits, thresholds, colors and mappings stay. */
export function changeVisualization({ options, fieldConfig }: Look, from: string, to: Visualization): Look {
  const custom = {
    ...KINDS[to].custom,
    ...sharedPart(getIn(fieldConfig, ['defaults', 'custom']), SHARED_CUSTOM, from, to),
  };
  const withCustom = Object.hasOwn(objectOf(fieldConfig.defaults), 'custom') || Object.keys(custom).length > 0;
  return {
    options: { ...KINDS[to].options, ...sharedPart(options, SHARED_OPTIONS, from, to) },
    fieldConfig: {
      ...fieldConfig,
      ...(withCustom && { defaults: { ...objectOf(fieldConfig.defaults), custom } }),
      ...(Array.isArray(fieldConfig.overrides) && {
        overrides: fieldConfig.overrides.flatMap((override) => sharedOverride(override, from, to)),
      }),
    },
  };
}

function sharedOverride(override: unknown, from: string, to: string): unknown[] {
  const properties = listOf(getIn(override, ['properties']));
  const kept = properties.filter((property) => {
    const id = getIn(property, ['id']);
    const key = typeof id === 'string' && id.startsWith('custom.') ? id.split('.')[1] : undefined;
    return key === undefined || [from, to].every((type) => SHARED_CUSTOM.get(key)?.includes(type));
  });
  if (kept.length === properties.length) {
    return [override];
  }
  return kept.length > 0 ? [setIn(override, ['properties'], kept)] : [];
}

type Setting = Exclude<keyof PanelLook, 'description'> | 'text' | 'map_coordinates';

const WITHOUT_VALUES: readonly string[] = ['logs', 'logstable', 'traces', 'debug', ...QUERYLESS];
const only =
  (...types: string[]) =>
  (visualization: string) =>
    types.includes(visualization);
const allBut =
  (...types: string[]) =>
  (visualization: string) =>
    !types.includes(visualization);

/** A setting without effect is refused: the model would tell the user that it did something. In the order to apply. */
const WORKS_WITH: Record<Setting, (visualization: string) => boolean> = {
  unit: allBut(...WITHOUT_VALUES),
  decimals: allBut(...WITHOUT_VALUES),
  min: allBut(...WITHOUT_VALUES, 'piechart', 'state-timeline'),
  max: allBut(...WITHOUT_VALUES, 'piechart', 'state-timeline'),
  thresholds: allBut(...WITHOUT_VALUES, 'piechart', 'heatmap'),
  threshold_mode: allBut(...WITHOUT_VALUES, 'piechart', 'heatmap'),
  threshold_style: only('timeseries', 'barchart'),
  stacking: only('timeseries', 'barchart'),
  legend: only(...SERIES, 'piechart', 'heatmap', 'histogram', 'candlestick', 'xychart'),
  legend_mode: only('timeseries', 'barchart', 'piechart', 'trend', 'histogram', 'candlestick', 'xychart'),
  legend_values: only('timeseries', 'barchart', 'trend', 'histogram', 'candlestick', 'xychart'),
  // in a table it would give every column the same name
  display_name: only(...SERIES, ...REDUCED),
  // a heatmap colors buckets by their value and draws no series of their own
  overrides: allBut(...WITHOUT_VALUES, 'heatmap'),
  mappings: allBut(...WITHOUT_VALUES, 'heatmap'),
  links: allBut(...WITHOUT_VALUES),
  text: only('text'),
  map_coordinates: only('geomap'),
};

const SETTINGS = Object.keys(WORKS_WITH) as Setting[];

/** Where a setting is in a Look. */
function settingPath(setting: Setting, visualization: string): JsonPath {
  const defaults = ['fieldConfig', 'defaults'];
  switch (setting) {
    case 'thresholds':
    case 'mappings':
    case 'links':
      return [...defaults, setting];
    case 'threshold_mode':
      return [...defaults, 'thresholds', 'mode'];
    case 'threshold_style':
      return [...defaults, 'custom', 'thresholdsStyle', 'mode'];
    case 'stacking':
      return visualization === 'barchart' ? ['options', 'stacking'] : [...defaults, 'custom', 'stacking'];
    case 'legend':
      return ['options', 'legend'];
    case 'legend_mode':
      return ['options', 'legend', 'displayMode'];
    case 'legend_values':
      return ['options', 'legend', 'calcs'];
    case 'display_name':
      return [...defaults, 'displayName'];
    case 'overrides':
      return ['fieldConfig', 'overrides'];
    case 'text':
      return ['options', 'content'];
    case 'map_coordinates':
      return ['options', 'layers', 0, 'location'];
    default:
      return visualization === 'heatmap' ? ['options', 'yAxis', setting] : [...defaults, setting];
  }
}

/** Changes the named settings and nothing else. */
export function applySettings(look: Look, visualization: string, change: PanelChange): Look {
  let result: unknown = look;
  for (const setting of SETTINGS.filter((name) => change[name] !== undefined)) {
    requireFit(setting, visualization);
    const path = settingPath(setting, visualization);
    result = setIn(result, path, settingValue(setting, visualization, change, getIn(result, path), result));
  }
  for (const setting of change.clear ?? []) {
    if (setting !== 'description') {
      requireFit(setting, visualization);
      result = removeIn(result, settingPath(setting, visualization));
    }
  }
  return result as Look;
}

function requireFit(setting: Setting, visualization: string): void {
  if (!WORKS_WITH[setting](visualization)) {
    const fitting = KNOWN.filter(WORKS_WITH[setting]).join(', ');
    throw new DashboardError(
      `${setting} has no effect on a panel of type ${quoted(visualization)}. Leave it out. It works with: ${fitting}.`
    );
  }
}

const KNOWN = Object.keys(KINDS);

function settingValue(
  setting: Setting,
  visualization: string,
  change: PanelChange,
  existing: unknown,
  look: unknown
): unknown {
  switch (setting) {
    case 'map_coordinates': {
      if (getIn(look, ['options', 'layers', 0, 'type']) !== 'markers') {
        throw new DashboardError('The first Geomap layer must be a marker layer to set map_coordinates.');
      }
      const latitude = change.map_coordinates?.latitude;
      const longitude = change.map_coordinates?.longitude;
      if (!latitude?.trim() || !longitude?.trim() || latitude === longitude) {
        throw new DashboardError('Send two distinct field names for latitude and longitude.');
      }
      return { mode: 'coords', latitude, longitude };
    }
    case 'unit':
      return requireUnit(change.unit ?? '');
    case 'thresholds':
      return {
        mode: change.threshold_mode ?? getIn(existing, ['mode']) ?? 'absolute',
        steps: thresholdSteps(change.thresholds ?? []),
      };
    case 'threshold_mode':
      if (getIn(look, [...settingPath('thresholds', visualization), 'steps']) === undefined) {
        throw new DashboardError('threshold_mode needs thresholds. Send them too.');
      }
      return change.threshold_mode;
    case 'stacking':
      return visualization === 'barchart'
        ? change.stacking
        : { group: 'A', ...objectOf(existing), mode: change.stacking };
    case 'legend':
      return legendOptions(visualization, change.legend, objectOf(existing));
    case 'legend_values':
      return (change.legend_values ?? []).map((value) => (value === 'last' ? 'lastNotNull' : value));
    case 'overrides':
      return (change.overrides ?? []).map((override) => overrideOf(override, visualization));
    case 'mappings':
      return (change.mappings ?? []).map(mappingOf);
    case 'links':
      return (change.links ?? []).map(({ title, url }) => ({
        title: requireText(title, 'A link needs a title.'),
        url: requireLink(url),
      }));
    default:
      return change[setting];
  }
}

const MATCHERS = { name: 'byName', regex: 'byRegexp', query: 'byFrameRefID' } as const;
const DRAW_STYLES = {
  line: [{ id: 'custom.drawStyle', value: 'line' }],
  dashed: [
    { id: 'custom.drawStyle', value: 'line' },
    { id: 'custom.lineStyle', value: { fill: 'dash', dash: [10, 10] } },
  ],
  bars: [{ id: 'custom.drawStyle', value: 'bars' }],
  points: [{ id: 'custom.drawStyle', value: 'points' }],
};

/** One override of the field config, with the properties in the order of their fields. */
function overrideOf(
  { match, pattern, display_name, unit, color, axis, draw, hidden }: OverrideDescription,
  visualization: string
): JsonObject {
  requireText(pattern, 'The pattern of an override is empty.');
  if (axis !== undefined && visualization !== 'timeseries' && visualization !== 'barchart') {
    throw new DashboardError('axis of an override works only with timeseries or barchart. Leave it out.');
  }
  if (draw !== undefined && visualization !== 'timeseries') {
    throw new DashboardError('draw of an override works only with timeseries. Leave it out.');
  }
  if (hidden !== undefined && visualization !== 'table' && !SHARED_CUSTOM.get('hideFrom')?.includes(visualization)) {
    throw new DashboardError(`hidden of an override has no effect on a panel of type ${quoted(visualization)}.`);
  }
  const properties = [
    ...(display_name === undefined ? [] : [{ id: 'displayName', value: display_name }]),
    ...(unit === undefined ? [] : [{ id: 'unit', value: requireUnit(unit) }]),
    ...(color === undefined ? [] : [{ id: 'color', value: { mode: 'fixed', fixedColor: color } }]),
    ...(axis === undefined ? [] : [{ id: 'custom.axisPlacement', value: axis }]),
    ...(draw === undefined ? [] : DRAW_STYLES[draw]),
    ...(hidden === undefined
      ? []
      : visualization === 'table'
        ? [{ id: 'custom.hideFrom.viz', value: hidden }]
        : [{ id: 'custom.hideFrom', value: { legend: hidden, tooltip: hidden, viz: hidden } }]),
  ];
  if (properties.length === 0) {
    throw new DashboardError(
      `The override for ${quoted(pattern, 60)} changes nothing. Send display_name, unit, color, axis, draw or hidden.`
    );
  }
  return { matcher: { id: MATCHERS[match], options: match === 'regex' ? grafanaRegex(pattern) : pattern }, properties };
}

/** One value mapping. Grafana takes the first that fits, so `index` keeps the order of the model. */
function mappingOf({ value, from, to, pattern, empty, text, color }: MappingDescription, index: number): JsonObject {
  const result = { text, ...(color !== undefined && { color }), index };
  const kinds = [value !== undefined, from !== undefined || to !== undefined, pattern !== undefined, empty === true];
  if (kinds.filter(Boolean).length !== 1) {
    throw new DashboardError(
      `Mapping ${index + 1} needs exactly one of value, from and to, pattern, or empty. Example: {"value":"1","text":"Up"}.`
    );
  }
  if (value !== undefined) {
    return { type: 'value', options: { [value]: result } };
  }
  if (pattern !== undefined) {
    return { type: 'regex', options: { pattern: grafanaRegex(WHOLE_VALUE.join(pattern), pattern), result } };
  }
  if (empty === true) {
    return { type: 'special', options: { match: 'null+nan', result } };
  }
  if (from !== undefined && to !== undefined && from > to) {
    throw new DashboardError(`Mapping ${index + 1} has from above to.`);
  }
  return { type: 'range', options: { from: from ?? null, to: to ?? null, result } };
}

function requireText(text: string, problem: string): string {
  if (text.trim() === '') {
    throw new DashboardError(problem);
  }
  return text;
}

// grafana shows the text of a value mapping in place of the part that matches, so the match takes the whole value
const WHOLE_VALUE = ['^[\\s\\S]*?(?:', ')[\\s\\S]*$'] as const;

/**
 * What a stored regex finds in Grafana 13.4, which reads it with stringToJsRegex, for the approval summary. `whole`:
 * the text must fit it as a whole. `anywhere`: a part of the text fits it. `contains`: a value mapping that this tool
 * wrote, which finds `pattern` anywhere and shows its text for the whole value. `raw`: a regex that words would not
 * say exactly, shown as Grafana reads it.
 */
export type StoredRegex =
  | { scope: 'whole' | 'contains'; pattern: string }
  | { scope: 'anywhere'; pattern: string; ignoresCase: boolean }
  | { scope: 'raw'; shown: string; isReadable: boolean };

export function readStoredRegex(stored: string, isMapping: boolean): StoredRegex {
  let regex: RegExp;
  try {
    regex = stringToJsRegex(stored);
  } catch {
    return { scope: 'raw', shown: stored, isReadable: false };
  }
  // an override reads an empty pattern as none, and a mapping as the empty text
  if (stored === '' && !isMapping) {
    return { scope: 'raw', shown: stored, isReadable: false };
  }
  if (!stored.startsWith('/')) {
    // grafana puts ^ and $ around it, which bind only to the first and the last alternative of a|b
    return hasOuterAlternative(stored)
      ? { scope: 'raw', shown: `/${regex.source}/`, isReadable: true }
      : { scope: 'whole', pattern: stored };
  }
  // g and y make a match start where the one before ended, m and s change what ^, $ and . find
  if (regex.flags !== '' && regex.flags !== 'i') {
    return { scope: 'raw', shown: stored, isReadable: true };
  }
  const pattern = stored.slice(1, stored.length - regex.flags.length - 1);
  const [start, end] = WHOLE_VALUE;
  const inner = pattern.slice(start.length, pattern.length - end.length);
  // only a pattern that is whole on its own is all of the group that the tool put around it
  if (isMapping && regex.flags === '' && pattern.startsWith(start) && pattern.endsWith(end) && compiles(inner)) {
    return { scope: 'contains', pattern: inner };
  }
  return { scope: 'anywhere', pattern, ignoresCase: regex.flags === 'i' };
}

/**
 * The replacement tokens in the text of a stored regex mapping, in their order. Grafana shows value.replace(regex, text),
 * so $$, $&, $`, $' and a group that the regex has, as $1 or $<name>, stand for something else. String.replace itself
 * reads each $, with a regex that has the same groups and also fits the empty text: there a token gives nothing, or $
 * for $$, and any other $ stays as it is.
 */
export function replacementTokens(stored: string, text: string): string[] {
  let probe: RegExp;
  try {
    const regex = stringToJsRegex(stored);
    probe = new RegExp(`${regex.source}|`, regex.flags);
  } catch {
    return [];
  }
  const isToken = (candidate: string) => ''.replace(probe, candidate) === (candidate === '$$' ? '$' : '');
  const tokens: string[] = [];
  for (let at = text.indexOf('$'); at >= 0; at = text.indexOf('$', at + 1)) {
    const named = text[at + 1] === '<' ? text.indexOf('>', at) : -1;
    // the longest form first, as String.replace reads $12 as group 12 when there is one
    const candidates = [text.slice(at, at + 3), text.slice(at, at + 2), named < 0 ? '' : text.slice(at, named + 1)];
    const token = candidates.find((candidate) => candidate.length > 1 && isToken(candidate));
    if (token !== undefined) {
      tokens.push(token);
      at += token.length - 1;
    }
  }
  return tokens;
}

function compiles(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

/** Whether a regex has a | outside of any group and character class. */
function hasOuterAlternative(source: string): boolean {
  let [depth, inClass] = [0, false];
  for (let index = 0; index < source.length; index++) {
    const char = source.charAt(index);
    if (char === '\\') {
      index++;
    } else if (inClass) {
      inClass = char !== ']';
    } else if (char === '[') {
      inClass = true;
    } else if (char === '(' || char === ')') {
      depth += char === '(' ? 1 : -1;
    } else if (char === '|' && depth === 0) {
      return true;
    }
  }
  return false;
}

/**
 * A regex of the model as Grafana stores it: between slashes, so that it is found anywhere in the text as JavaScript
 * finds it. Grafana reads a pattern without slashes as one that must match the whole text. `given` is the pattern of
 * the model, when `source` holds more.
 */
function grafanaRegex(source: string, given = source): string {
  const stored = `/${source}/`;
  try {
    new RegExp(given);
    stringToJsRegex(stored);
  } catch {
    throw new DashboardError(`${quoted(given, 60)} is not a valid regex.`);
  }
  return stored;
}

const ADDRESS_BASE = 'https://grafana.invalid';

/**
 * A path inside Grafana, or an http or https address. Other schemes run code or load data when the user clicks. Data
 * link variables can stand in the path and the query only: in the host or the first part of a path they could send the
 * click to another site.
 */
function requireLink(url: string): string {
  const refused = new DashboardError(
    `The link ${quoted(url, 80)} is no path in Grafana and no http(s) address with a fixed host. Variables go only in the path or the query. Example: /d/abc?\${__url_time_range}.`
  );
  // the host of an address, or the first part of a path
  const site = /^https?:\/\/([^/?#]*)/i.exec(url);
  const fixed = site === null ? /^\/([^/?#]*)/.exec(url)?.[1] : site[1];
  // browsers drop tabs and line breaks from an address and read a backslash as a slash. @ puts a user before the host
  if (/\s/.test(url) || fixed === undefined || (site !== null && fixed === '') || /[$\\{}[\]@]/.test(fixed)) {
    throw refused;
  }
  let parsed: URL;
  try {
    parsed = new URL(url, ADDRESS_BASE);
  } catch {
    throw refused;
  }
  // // and /\ lead to another site
  if (site === null && parsed.origin !== ADDRESS_BASE) {
    throw refused;
  }
  return url;
}

function legendOptions(visualization: string, legend: PanelChange['legend'], existing: JsonObject): JsonObject {
  const isShown = legend !== 'hidden';
  return {
    ...existing,
    [visualization === 'heatmap' ? 'show' : 'showLegend']: isShown,
    ...(isShown && { placement: legend }),
    // the way older dashboards hide it
    ...(isShown && existing.displayMode === 'hidden' && { displayMode: 'list' }),
  };
}

function thresholdSteps(thresholds: NonNullable<PanelChange['thresholds']>): JsonObject[] {
  const [first, ...others] = thresholds;
  if (first === undefined) {
    throw new DashboardError('thresholds is empty. Send one or more colors, or name thresholds in clear.');
  }
  const values = [...(first.value === undefined ? [] : [first]), ...others].map(({ value }) => value);
  if (values.some((value, index) => value === undefined || (index > 0 && value <= Number(values[index - 1])))) {
    throw new DashboardError(
      'thresholds must go from the lowest value to the highest, and only the first one can have no value. Example: [{"color":"green"},{"value":80,"color":"red"}].'
    );
  }
  // Grafana needs a base color from minus infinity on
  const base = first.value === undefined ? [] : [{ color: 'green', value: null }];
  return [...base, ...thresholds.map(({ color, value = null }) => ({ color, value }))];
}

/** The name of a unit in the unit picker of Grafana, such as "Requests/sec (rps)". */
export function unitName(unit: string): string | undefined {
  return getValueFormats()
    .flatMap(({ submenu }) => submenu)
    .find(({ value }) => value === unit)?.text;
}

/** A unit that Grafana does not know would be printed after each number as it is. */
function requireUnit(unit: string): string {
  if (unitName(unit) === undefined && !/^(suffix|prefix|time|si|count|currency):./.test(unit)) {
    throw new DashboardError(
      `unit is not a Grafana unit id: ${quoted(unit, 60)}. Examples: s, ms, percent (0 to 100), percentunit (0 to 1), bytes, reqps, short. For your own text write suffix:text.`
    );
  }
  return unit;
}
