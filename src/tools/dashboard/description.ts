import { canonicalJson, findMismatch } from '../../agent/schema';
import type { JsonSchema, ObjectSchema, PanelDisplay } from '../../contracts';
import { valueKind } from '../query/queryShape';
import { pointLimits } from '../query/request';
import { DashboardError } from './error';
import type { JsonObject } from './json';
import { describeQuery, droppedSettings, groupingLabels } from './queries';
import { applySettings, newLook, QUERYLESS, unitName } from './visualizations';
import { escapeJson, quoted } from './visible';

// the schemas use only the keywords that src/agent/schema.ts checks. every object is flat and names all its fields.

export const VISUALIZATIONS = [
  'timeseries',
  'stat',
  'gauge',
  'bargauge',
  'barchart',
  'piechart',
  'table',
  'logs',
  'heatmap',
  'state-timeline',
  'text',
  'geomap',
  'histogram',
  'status-history',
  'candlestick',
  'trend',
  'xychart',
  'nodeGraph',
  'flamegraph',
  'traces',
  'logstable',
  'canvas',
  'debug',
  'alertlist',
  'annolist',
  'dashlist',
  'news',
  'live',
] as const;
export type Visualization = (typeof VISUALIZATIONS)[number];

const SIZES = ['quarter', 'third', 'half', 'full'] as const;
export type Size = (typeof SIZES)[number];
const COLORS = ['green', 'yellow', 'orange', 'red', 'blue', 'purple', 'transparent'] as const;
const CLEARABLE = ['description', 'unit', 'min', 'max', 'decimals', 'thresholds', 'display_name'] as const;
/** What a legend shows for each series. last is the last value that is not empty. */
export const LEGEND_VALUES = ['mean', 'max', 'min', 'last', 'sum'] as const;
const OVERRIDE_MATCHES = ['name', 'regex', 'query'] as const;
const VARIABLE_TYPES = ['query', 'custom', 'constant', 'interval', 'datasource'] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];
const ACTIONS = [
  'add_panel',
  'update_panel',
  'remove_panel',
  'set_dashboard',
  'add_variable',
  'update_variable',
  'remove_variable',
] as const;

export interface QueryDescription {
  ref_id?: string;
  query?: string;
  query_object?: JsonObject;
  series_name?: string;
  datasource?: string;
  hidden?: boolean;
}

type Color = (typeof COLORS)[number];

interface ThresholdDescription {
  value?: number;
  color: Color;
}

/** Settings for the series that `pattern` finds. */
export interface OverrideDescription {
  match: (typeof OVERRIDE_MATCHES)[number];
  pattern: string;
  display_name?: string;
  unit?: string;
  color?: Color;
  axis?: 'left' | 'right';
  draw?: 'line' | 'dashed' | 'bars' | 'points';
  hidden?: boolean;
}

/** A text in place of a value. Exactly one of value, from and to, pattern and empty says which values. */
export interface MappingDescription {
  value?: string;
  from?: number;
  to?: number;
  pattern?: string;
  empty?: boolean;
  text: string;
  color?: Color;
}

export interface LinkDescription {
  title: string;
  url: string;
}

/**
 * How a panel shows its data: the same fields for a live panel of a query tool, add_panel and create_dashboard, so a
 * panel keeps its look on the way to a dashboard.
 */
export interface PanelLook {
  description?: string;
  unit?: string;
  min?: number;
  max?: number;
  decimals?: number;
  thresholds?: ThresholdDescription[];
  threshold_mode?: 'absolute' | 'percentage';
  threshold_style?: 'off' | 'line' | 'area';
  stacking?: 'none' | 'normal' | 'percent';
  legend?: 'bottom' | 'right' | 'hidden';
  legend_mode?: 'list' | 'table';
  legend_values?: Array<(typeof LEGEND_VALUES)[number]>;
  display_name?: string;
  overrides?: OverrideDescription[];
  mappings?: MappingDescription[];
  links?: LinkDescription[];
}

/** What a panel should look like. In an update every field is optional, and only the named ones change. */
export interface PanelChange extends PanelLook {
  title?: string;
  visualization?: Visualization;
  datasource?: string;
  queries?: QueryDescription[];
  size?: Size;
  map_coordinates?: { latitude: string; longitude: string };
  text?: string;
  remove_queries?: string[];
  clear?: Array<(typeof CLEARABLE)[number]>;
}

export interface PanelDescription extends Omit<PanelChange, 'remove_queries' | 'clear'> {
  title: string;
  visualization: Visualization;
}

export interface VariableDescription {
  name: string;
  type?: VariableType;
  label?: string;
  description?: string;
  values?: string[];
  value?: string;
  datasource?: string;
  query?: string;
  query_object?: JsonObject;
  regex?: string;
  datasource_type?: string;
  multi?: boolean;
  include_all?: boolean;
}

export interface DashboardSettings {
  title?: string;
  description?: string;
  tags?: string[];
  time_from?: string;
  time_to?: string;
}

export interface DashboardDescription extends DashboardSettings {
  title: string;
  variables?: VariableDescription[];
  panels: PanelDescription[];
}

/** One change. `action` decides which other fields belong to it. */
export interface DashboardEdit extends DashboardSettings {
  action: (typeof ACTIONS)[number];
  panel_id?: number;
  after_panel_id?: number;
  panel?: PanelChange;
  variable?: VariableDescription;
}

function describedObject(
  description: string,
  properties: Record<string, JsonSchema>,
  required?: string[]
): ObjectSchema {
  return { type: 'object', description, properties, ...(required && { required }), additionalProperties: false };
}

const text = (description: string): JsonSchema => ({ type: 'string', description });
const choice = (values: readonly string[], description: string): JsonSchema => ({
  type: 'string',
  enum: [...values],
  description,
});

const QUERY_SCHEMA = describedObject('One query.', {
  ref_id: text('Letter of the query, for example A. Needed to change one of several queries.'),
  query: text(
    'PromQL, LogQL, TraceQL or SQL, as the data source needs it. SQL for a timeseries needs a column named time.'
  ),
  query_object: {
    type: 'object',
    description: 'Only for other data source types, instead of query: the fields of the query of that type.',
  },
  series_name: text('Name of each series for Prometheus and Loki, for example {{instance}}.'),
  datasource: text('A data source uid, only when it is not the one of the panel.'),
  hidden: { type: 'boolean', description: 'true: the query runs, but the panel does not show it.' },
});

const UNIT_TEXT = 'Grafana unit id: s, ms, percent (0 to 100), percentunit (0 to 1), bytes, reqps, short.';
const COLOR: JsonSchema = { type: 'string', enum: [...COLORS] };
const STRING: JsonSchema = { type: 'string' };
const NUMBER: JsonSchema = { type: 'number' };

/** The fields of PanelLook. Query tools read them themselves, so that a mistake in one does not stop the query. */
export const LOOK_PROPERTIES = {
  description: text('What it shows and how to read it, in one or two plain sentences.'),
  unit: text(UNIT_TEXT),
  min: { type: 'number', description: 'Lowest value of the axis or scale.' },
  max: { type: 'number', description: 'Highest value of the axis or scale.' },
  decimals: { type: 'integer', minimum: 0, maximum: 10, description: 'Digits after the decimal point.' },
  thresholds: {
    type: 'array',
    description: 'Colors by value, lowest first. The first one without value is the base color.',
    items: describedObject(
      'A step.',
      { value: { type: 'number', description: 'Where the color starts.' }, color: COLOR },
      ['color']
    ),
  },
  threshold_mode: choice(['absolute', 'percentage'], 'percentage: values are percent of min to max.'),
  threshold_style: choice(['off', 'line', 'area'], 'How a timeseries or barchart draws thresholds.'),
  stacking: choice(['none', 'normal', 'percent'], 'Stacks the series of a timeseries or barchart.'),
  legend: choice(['bottom', 'right', 'hidden'], 'Where the legend is. right suits a wide panel.'),
  legend_mode: choice(['list', 'table'], 'table: a row for each series, legend_values as columns.'),
  legend_values: {
    type: 'array',
    items: { type: 'string', enum: [...LEGEND_VALUES] },
    description: 'Values of each series in the legend, such as ["mean","max","last"].',
  },
  display_name: text('Name of each series from labels, such as ${__field.labels.pod}. Not the raw label set.'),
  overrides: {
    type: 'array',
    description: 'Settings for some series.',
    items: describedObject(
      'Series that match.',
      {
        match: choice(OVERRIDE_MATCHES, 'By series name, regex on it, or query letter.'),
        pattern: text('The name, the letter, or a regex found anywhere in the name; ^ and $ anchor it.'),
        display_name: STRING,
        unit: STRING,
        color: COLOR,
        axis: choice(['left', 'right'], 'Axis side in a timeseries or barchart, for another unit.'),
        draw: choice(['line', 'dashed', 'bars', 'points'], 'In a timeseries. dashed suits a limit.'),
        hidden: { type: 'boolean', description: 'Not in chart, legend and tooltip.' },
      },
      ['match', 'pattern']
    ),
  },
  mappings: {
    type: 'array',
    description: 'Texts for values, such as states. Each needs value, from and to, pattern or empty.',
    items: describedObject(
      'A mapping.',
      {
        value: STRING,
        from: NUMBER,
        to: NUMBER,
        pattern: text('Regex found anywhere in the value; then $ in text is a replacement token.'),
        empty: { type: 'boolean', description: 'For no value.' },
        text: STRING,
        color: COLOR,
      },
      ['text']
    ),
  },
  links: {
    type: 'array',
    description: 'Links from the values, such as to a dashboard with details.',
    items: describedObject(
      'A link.',
      {
        title: STRING,
        url: text(
          'A path in Grafana or an http(s) address. Its path and query can hold ${__field.labels.NAME}, ${__value.raw}, ${__url_time_range}.'
        ),
      },
      ['title', 'url']
    ),
  },
} satisfies Record<keyof PanelLook, JsonSchema>;

const QUERY_LOOK = ['description', 'unit', 'decimals', 'thresholds', 'legend', 'legend_mode', 'legend_values'] as const;

/** The look fields that a query tool takes. The others work in add_panel and update_panel. */
export const QUERY_LOOK_FIELDS: ReadonlyArray<keyof PanelLook> = QUERY_LOOK;
export const QUERY_LOOK_PROPERTIES: Record<string, JsonSchema> = Object.fromEntries(
  QUERY_LOOK.map((field) => [field, LOOK_PROPERTIES[field]])
);

const PANEL_PROPERTIES: Record<string, JsonSchema> = {
  title: text('Short title.'),
  visualization: choice(
    VISUALIZATIONS,
    'Use the requested Grafana panel. geomap needs numeric latitude and longitude columns, geohash or lookup codes. Check the query first. candlestick needs time and OHLC, trend and xychart numeric axes, nodeGraph nodes/edges, flamegraph profile data, traces span data. debug and live require alpha plugins, logstable is hidden.'
  ),
  map_coordinates: describedObject(
    'Geomap marker layer only. Field names for custom coordinates. Omit for automatic detection.',
    { latitude: text('Latitude column.'), longitude: text('Longitude column.') },
    ['latitude', 'longitude']
  ),
  datasource: text(
    'Data source uid. Omit datasource and queries for text, alertlist, annolist, dashlist, news and live. Canvas can also start empty.'
  ),
  queries: { type: 'array', items: QUERY_SCHEMA, description: 'The queries. Usually one.' },
  size: choice(SIZES, 'Part of the dashboard width. Leave it out for a good default.'),
  ...LOOK_PROPERTIES,
  text: text('Markdown. Only for a text panel.'),
};

/** A new panel. */
export const PANEL_SCHEMA: ObjectSchema = describedObject('A panel.', PANEL_PROPERTIES, ['title', 'visualization']);

/** Changes of an existing panel. */
export const PANEL_CHANGE_SCHEMA: ObjectSchema = describedObject(
  'The settings of the panel. add_panel needs title and visualization. update_panel changes only what is sent here: overrides, mappings, links and legend_values each replace the whole list when sent, stay when left out, and [] empties them. A default description, or a series name that matches the old grouping, follows the change.',
  {
    ...PANEL_PROPERTIES,
    remove_queries: {
      type: 'array',
      items: { type: 'string' },
      description: 'Only for update_panel: letters of queries to delete.',
    },
    clear: {
      type: 'array',
      items: { type: 'string', enum: [...CLEARABLE] },
      description: 'Only for update_panel: settings to go back to the default.',
    },
  }
);

export const VARIABLE_SCHEMA: ObjectSchema = describedObject(
  'A dashboard variable. A query uses it as $name.',
  {
    name: text('Letters, digits and _ only.'),
    type: choice(VARIABLE_TYPES, 'Needed for a new variable. query reads its values from a data source.'),
    label: text('Name that the user sees.'),
    description: text('What the variable is for.'),
    values: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      description: 'For custom: the values to choose from. For interval: durations such as 1m, 1h.',
    },
    value: text('For constant: the value.'),
    datasource: text('For query: the uid of the data source.'),
    query: text('For query: for example label_values(up, job) for Prometheus, or SQL.'),
    query_object: { type: 'object', description: 'For query on other data source types, instead of query.' },
    regex: text('For query and datasource: keeps only the values that match.'),
    datasource_type: text('For datasource: the type to choose from, for example prometheus.'),
    multi: { type: 'boolean', description: 'true: the user can select several values.' },
    include_all: { type: 'boolean', description: 'true: adds the choice All.' },
  },
  ['name']
);

const SETTINGS_PROPERTIES: Record<string, JsonSchema> = {
  title: text('Title of the dashboard.'),
  description: text('Description of the dashboard.'),
  tags: { type: 'array', items: { type: 'string' }, description: 'All tags. They replace the earlier ones.' },
  time_from: text('Start of the default time range, for example now-6h or 2026-01-31T08:00:00Z.'),
  time_to: text('End of the default time range, for example now.'),
};

/** A new dashboard. */
export const DASHBOARD_SCHEMA: ObjectSchema = describedObject(
  'A dashboard.',
  {
    ...SETTINGS_PROPERTIES,
    variables: { type: 'array', items: VARIABLE_SCHEMA, description: 'Variables. Each needs a type.' },
    panels: { type: 'array', items: PANEL_SCHEMA, description: 'The panels in reading order.' },
  },
  ['title', 'panels']
);

/** One change of a dashboard. */
export const EDIT_SCHEMA: ObjectSchema = describedObject(
  'One change.',
  {
    action: choice(ACTIONS, 'What to do. set_dashboard changes title, description, tags or time range.'),
    panel_id: { type: 'integer', description: 'For update_panel and remove_panel: the id of the panel.' },
    after_panel_id: {
      type: 'integer',
      description:
        'For add_panel: the id of the panel before the new one. Without it the panel goes to the end of the last open row.',
    },
    panel: PANEL_CHANGE_SCHEMA,
    variable: VARIABLE_SCHEMA,
    ...SETTINGS_PROPERTIES,
  },
  ['action']
);

const FIELDS_OF_ACTION: Record<DashboardEdit['action'], { needs: string[]; allows: string[] }> = {
  add_panel: { needs: ['panel'], allows: ['after_panel_id'] },
  update_panel: { needs: ['panel_id', 'panel'], allows: [] },
  remove_panel: { needs: ['panel_id'], allows: [] },
  set_dashboard: { needs: [], allows: Object.keys(SETTINGS_PROPERTIES) },
  add_variable: { needs: ['variable'], allows: [] },
  update_variable: { needs: ['variable'], allows: [] },
  remove_variable: { needs: ['variable'], allows: [] },
};

/** The fields of a schema in one line, with those of nested objects in brackets. */
function fieldList({ properties = {} }: JsonSchema): string {
  return Object.entries(properties)
    .map(([name, schema]) => {
      const inner = schema.items?.properties ?? schema.properties;
      return inner ? `${name} (${Object.keys(inner).join(', ')})` : name;
    })
    .join(', ');
}

function requireSchema(value: unknown, schema: ObjectSchema, name: string): void {
  const mismatch = findMismatch(value, schema, name);
  if (mismatch !== undefined) {
    throw new DashboardError(`${escapeJson(mismatch)}. Fields of ${name}: ${fieldList(schema)}.`);
  }
}

export function parseDashboard(value: unknown): DashboardDescription {
  requireSchema(value, DASHBOARD_SCHEMA, 'dashboard');
  return value as DashboardDescription;
}

export function parseEdit(value: unknown): DashboardEdit {
  requireSchema(value, EDIT_SCHEMA, 'edit');
  const edit = value as DashboardEdit;
  const { needs, allows } = FIELDS_OF_ACTION[edit.action];
  const given = Object.keys(edit).filter((field) => field !== 'action');
  const missing = needs.find((field) => !given.includes(field));
  if (missing !== undefined) {
    throw new DashboardError(`${edit.action} needs ${missing}.`);
  }
  const wrong = given.find((field) => ![...needs, ...allows].includes(field));
  if (wrong !== undefined) {
    throw new DashboardError(
      `${wrong} does not belong to ${edit.action}. Its fields: ${[...needs, ...allows].join(', ')}.`
    );
  }
  if (given.length === 0) {
    throw new DashboardError(`${edit.action} needs one or more of: ${allows.join(', ')}.`);
  }
  if (edit.action === 'add_panel') {
    requireSchema(edit.panel, PANEL_SCHEMA, 'panel');
  }
  return edit;
}

function isLookField(name: string): name is keyof PanelLook {
  return Object.hasOwn(LOOK_PROPERTIES, name);
}

function copyField<K extends keyof PanelLook>(field: K, value: PanelLook[K], to: PanelLook): void {
  to[field] = value;
}

/** Whether a value fits the schema of its field. A note says why it does not. */
function fitsSchema<K extends keyof PanelLook>(field: K, value: unknown, notes: string[]): value is PanelLook[K] {
  const mismatch = findMismatch(value, LOOK_PROPERTIES[field], field);
  if (mismatch !== undefined) {
    notes.push(escapeJson(mismatch));
  }
  return mismatch === undefined;
}

/**
 * The look fields of `value` that are valid and have an effect on the visualization. Each other one is left out, and
 * a note for the model says why, as for a field outside `fields`. The fields are read in the order of LOOK_PROPERTIES,
 * so thresholds come before threshold_mode.
 */
export function readLook(
  value: Record<string, unknown>,
  visualization: Visualization,
  fields: ReadonlyArray<keyof PanelLook> = Object.keys(LOOK_PROPERTIES).filter(isLookField)
): { look: PanelLook; notes: string[] } {
  const look: PanelLook = {};
  const notes: string[] = [];
  const names = (list: string[]) => list.map((name) => quoted(name, 40)).join(', ');
  const unknown = Object.keys(value).filter((name) => !isLookField(name));
  if (unknown.length > 0) {
    notes.push(`${names(unknown)} are no look fields`);
  }
  const elsewhere = Object.keys(value).filter((name) => isLookField(name) && !fields.includes(name));
  if (elsewhere.length > 0) {
    notes.push(`${names(elsewhere)} work only in add_panel and update_panel`);
  }
  let settings = newLook(visualization, { hasThresholds: value.thresholds !== undefined });
  for (const field of Object.keys(LOOK_PROPERTIES)
    .filter(isLookField)
    .filter((name) => fields.includes(name))) {
    const given = value[field];
    if (given === undefined || !fitsSchema(field, given, notes)) {
      continue;
    }
    const change: PanelLook = {};
    copyField(field, given, change);
    try {
      settings = applySettings(settings, visualization, change);
    } catch (error) {
      if (!(error instanceof DashboardError)) {
        throw error;
      }
      notes.push(error.message.replace(/\.$/, ''));
      continue;
    }
    copyField(field, given, look);
  }
  return { look, notes };
}

// query tools also generate field overrides from the result columns
const DISPLAY_FIELDS: ReadonlyArray<keyof PanelLook> = [...QUERY_LOOK_FIELDS, 'overrides'];

/** SQL bars have at most two units. Leave an explicit choice of axes alone. */
export function barAxes(series: OverrideDescription[]): OverrideDescription[] {
  if (series.some(({ axis }) => axis !== undefined) || !series.some(({ unit }) => unit !== series[0].unit)) {
    return series;
  }
  return series.map((field) => (field.unit === series[0].unit ? field : { ...field, axis: 'right' }));
}

/** Older conversation records have the series names and units but no axis placement. */
export function restoreBarAxes(panel: PanelDisplay): PanelDisplay {
  if (
    panel.visualization !== 'barchart' ||
    panel.dashboardUid !== undefined ||
    panel.queries[0]?.datasource.type !== 'grafana-postgresql-datasource' ||
    !panel.look?.overrides
  ) {
    return panel;
  }
  const { overrides } = readLook({ overrides: panel.look.overrides }, 'barchart', ['overrides']).look;
  if (!overrides || !overrides.every(({ match }) => match === 'name')) {
    return panel;
  }
  const series = barAxes(overrides);
  if (series === overrides) {
    return panel;
  }
  // only replace the exact generated overrides. the stored config may have its own axis or other edits.
  const base = { options: {}, fieldConfig: panel.fieldConfig ?? {} };
  const original = applySettings(base, 'barchart', { overrides });
  if (canonicalJson(original.fieldConfig.overrides) !== canonicalJson(panel.fieldConfig?.overrides)) {
    return panel;
  }
  const { fieldConfig } = applySettings(base, 'barchart', { overrides: series });
  return { ...panel, fieldConfig, look: { ...panel.look, overrides: series } };
}

/**
 * A panel of a tool result as add_panel and create_dashboard take it: the title, the visualization, the queries, in
 * their form for a dashboard, and the look.
 * Undefined when they cannot make it from queries: for a visualization that they do not know, a text panel, or a panel
 * without a query.
 */
export function describeDisplay(display: PanelDisplay): PanelDescription | undefined {
  const {
    title,
    visualization,
    queries: panelQueries,
    dashboardQueries: queries = panelQueries,
    look = {},
  } = restoreBarAxes(display);
  const known = queryVisualization(visualization);
  const [first] = queries;
  if (known === undefined || first === undefined) {
    return undefined;
  }
  const panelSource = first.datasource.uid;
  return {
    ...readLook(look, known, DISPLAY_FIELDS).look,
    title,
    visualization: known,
    datasource: panelSource,
    queries: queries.map(describeQuery).map(({ datasource, ...query }) => ({
      ...query,
      ...(datasource !== panelSource && { datasource }),
    })),
  };
}

/** What the queries and the look that describeDisplay takes set and add_panel cannot carry, in words for the model. */
export function describeDroppedSettings({
  visualization,
  timeRange,
  queries: panelQueries,
  dashboardQueries: queries = panelQueries,
  dashboardUid,
  look = {},
}: PanelDisplay): string[] {
  const known = queryVisualization(visualization);
  const lookNotes = known === undefined ? [] : readLook(look, known, DISPLAY_FIELDS).notes;
  const range = { fromMs: Number(timeRange.from), toMs: Number(timeRange.to) };
  // a query tool gives the moments of its range. the step of a dashboard panel does not come from the tools
  const usualStepMs =
    dashboardUid === undefined && Number.isFinite(range.fromMs) && Number.isFinite(range.toMs)
      ? pointLimits(range).intervalMs
      : undefined;
  return [...queries.flatMap((query) => droppedSettings(query, visualization, usualStepMs)), ...lookNotes];
}

function queryVisualization(visualization: string) {
  return VISUALIZATIONS.find((name) => name === visualization && !QUERYLESS.has(name));
}

const PLAIN_UNITS = ['short', 'none'];
const STATIC_DESCRIPTIONS: Partial<Record<Visualization, string>> = {
  alertlist: 'Shows alerts and their current states.',
  annolist: 'Lists annotations for the selected time range.',
  dashlist: 'Lists dashboards available to you.',
  news: 'Shows the latest items from the news feed.',
  live: 'Shows live updates from Grafana Live.',
  canvas: 'A canvas for arranging shapes, text and values.',
};

/** What one series is in each visualization, for a description. */
const ITEMS: Partial<Record<Visualization, string>> = {
  timeseries: 'line',
  barchart: 'bar',
  bargauge: 'bar',
  stat: 'value',
  gauge: 'gauge',
  piechart: 'slice',
  table: 'row',
  'state-timeline': 'row',
};

/**
 * Every panel gets a description for its info icon. Without one of the model it says in plain words what a series is
 * and what its values are, from the grouping of the query, or `groups` when the data shows them, and from the unit.
 * The query itself is on the query tab.
 */
export function plainDescription(
  { visualization, queries = [], unit }: Pick<PanelDescription, 'visualization' | 'queries' | 'unit'>,
  groups = groupingLabels(queries[0]?.query ?? '') ?? []
): string | undefined {
  const [first] = queries;
  if (first === undefined || QUERYLESS.has(visualization)) {
    return STATIC_DESCRIPTIONS[visualization];
  }
  if (visualization === 'geomap') {
    return 'Shows the locations returned by the query as markers on the map.';
  }
  if (visualization === 'logs' || visualization === 'logstable') {
    return 'Shows the log lines that the query finds.';
  }
  const item = ITEMS[visualization];
  const isOne = queries.length === 1;
  // only what the whole query proves: a ratio of two rates is not per second
  const { isPerSecond, quantile } = valueKind(isOne ? (first.query ?? '') : '');
  const values = [
    ...(quantile === undefined ? [] : [`percentile ${Number((quantile * 100).toFixed(1))}`]),
    // short and none are plain numbers, which says nothing
    ...(unit === undefined || PLAIN_UNITS.includes(unit)
      ? isPerSecond
        ? ['per second']
        : []
      : [`in ${readableUnit(unit)}`]),
  ];
  const sentences = [
    ...(item !== undefined && isOne && groups.length > 0 ? [`Each ${item} is one ${groups.join(' and ')}.`] : []),
    ...(values.length > 0 ? [`Values are ${values.join(', ')}.`] : []),
  ];
  if (sentences.length === 0) {
    return isOne ? 'Shows the result of the query.' : `Shows the results of ${queries.length} queries.`;
  }
  return sentences.join(' ');
}

/** The name of the unit picker, starting small unless it is an abbreviation, or the text of a unit of the model. */
function readableUnit(unit: string): string {
  const name = unitName(unit) ?? unit.replace(/^(?:suffix|prefix):/, '');
  return /^[A-Z][a-z]/.test(name) ? name.charAt(0).toLowerCase() + name.slice(1) : name;
}

/** Grafana stores relative times and ISO dates. */
export function requireTime(time: string, field: string): string {
  const isRelative = /^now([+-]\d+[smhdwMQy])*(\/[smhdwMQy])?$/.test(time);
  if (!isRelative && !(/^\d{4}-\d\d-\d\d/.test(time) && !Number.isNaN(Date.parse(time)))) {
    throw new DashboardError(
      `${field} is not a time: ${quoted(time, 60)}. Use for example now-6h, now or 2026-01-31T08:00:00Z.`
    );
  }
  return time;
}
