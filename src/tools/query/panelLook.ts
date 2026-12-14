import { FieldType, renderLegendFormat, type DataFrame, type Field } from '@grafana/data';

import type { PanelDisplay } from '../../contracts';
import {
  barAxes,
  LOOK_PROPERTIES,
  plainDescription,
  QUERY_LOOK_FIELDS,
  readLook,
  VISUALIZATIONS,
  type PanelLook,
} from '../dashboard/description';
import { autoSeriesName, groupingLabels, LABEL_NAME, labelsName } from '../dashboard/queries';
import { applySettings, newLook } from '../dashboard/visualizations';
import { isSeriesFrame } from './frames';
import { seriesShape } from './queryShape';
import type { SqlRead } from './sqlRead';
import { quoted } from './text';

/**
 * The parameters of a query tool that it reads itself. It shows only QUERY_LOOK_FIELDS to the model; another look field
 * is left out with a note, so that it does not stop the query.
 */
export const LOOK_FIELDS: readonly string[] = Object.keys(LOOK_PROPERTIES);

/** The look fields among the arguments of a tool. */
export function lookArguments(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([name]) => LOOK_FIELDS.includes(name)));
}

const SHOWN_NAMES = 5;
const SHOWN_NOTES = 3;

export interface LookRequest {
  /** The look fields among the arguments of the tool. Each is checked here. */
  given: Record<string, unknown>;
  frames: DataFrame[];
  /** The type of the data source, when it names its series with a legendFormat, as Prometheus and Loki do. */
  namingSource?: 'prometheus' | 'loki';
  /** series_name of the model. */
  seriesName?: string;
  /** A unit that the query itself shows. */
  unit?: string;
  /** Only these SQL result columns can take a currency unit. */
  currencyFields?: string[];
  bars?: SqlRead['bars'];
  /** The text of the query. */
  queryText: string;
}

/**
 * The live panel with the look of the model, and good defaults from the data where the model sent nothing: names of the
 * series from their labels, a legend with values and a description. The same code makes a dashboard panel, so add_panel
 * gives it the same look. `line` tells the model what the panel got.
 */
export function withLook(panel: PanelDisplay, request: LookRequest): { panel: PanelDisplay; line: string } {
  const visualization = VISUALIZATIONS.find((name) => name === panel.visualization);
  const [query, ...others] = panel.queries;
  if (visualization === undefined || query === undefined) {
    return { panel, line: '' };
  }
  const { look, notes } = readLook(request.given, visualization, QUERY_LOOK_FIELDS);
  if (request.currencyFields && look.unit?.startsWith('currency')) {
    const unit = look.unit;
    delete look.unit;
    if (request.currencyFields.length > 0) {
      look.overrides = request.currencyFields.map((pattern) => ({ match: 'name', pattern, unit }));
    } else {
      notes.push('no monetary columns for the currency unit');
    }
  }
  const fields = request.frames.filter(isSeriesFrame).flatMap(({ fields }) => fields.filter(isNumber));
  if (visualization === 'table' && request.namingSource === 'prometheus') {
    // the prometheus data source turns the labels into columns for an instant table
    const labels = new Set(fields.flatMap(({ labels }) => Object.keys(labels ?? {})));
    const metrics = new Set(fields.map(({ labels }) => labels?.__name__));
    labels.delete('__name__');
    look.overrides = [
      { match: 'name', pattern: '__name__', ...(metrics.size > 1 ? { display_name: 'Metric' } : { hidden: true }) },
      { match: 'name', pattern: 'Time', hidden: true },
      ...Array.from(labels)
        .filter((key) => LABEL_NAME.test(key))
        .map((pattern) => ({
          match: 'name' as const,
          pattern,
          display_name: pattern.charAt(0).toUpperCase() + pattern.slice(1).replaceAll('_', ' '),
        })),
    ];
  }
  if (request.bars) {
    look.overrides = request.bars.series.map(({ pattern, display_name }) => ({
      match: 'name',
      pattern,
      display_name,
      ...look.overrides?.find((override) => override.pattern === pattern),
    }));
    look.overrides = barAxes(look.overrides);
  }
  const isChart = visualization === 'timeseries' || visualization === 'barchart';
  const naming =
    isChart && request.namingSource !== undefined && request.seriesName === undefined
      ? seriesNaming(fields, request.namingSource, request.queryText, panel.title)
      : { legendFormat: request.seriesName, groups: groupingLabels(request.queryText) ?? observedLabels(fields) };
  const legendFormat = isChart ? naming.legendFormat : request.seriesName;
  const unit = look.unit ?? request.unit;
  // a description of only spaces would leave the info icon empty
  const given = look.description?.trim() ? look.description : undefined;
  const full: PanelLook = {
    ...(isChart && {
      legend_mode: (request.bars?.series.length ?? fields.length) > 1 ? 'table' : 'list',
      legend_values: ['mean', 'max', 'last'],
    }),
    ...(unit !== undefined && { unit }),
    ...look,
    description:
      given ??
      plainDescription(
        { visualization, queries: [{ query: request.queryText }], unit },
        request.bars?.groups ?? naming.groups
      ),
  };
  const { options, fieldConfig } = applySettings(
    newLook(visualization, { hasThresholds: full.thresholds !== undefined }),
    visualization,
    full
  );
  const names = fields.map((field) => nameOf(field, legendFormat, fields));
  return {
    panel: {
      ...panel,
      queries: [{ ...query, ...(legendFormat !== undefined && { legendFormat }) }, ...others],
      options,
      fieldConfig,
      look: { ...full },
    },
    line: lookLine(full, { names, legendFormat, isMade: given === undefined, notes }),
  };
}

const isNumber = ({ type }: Field) => type === FieldType.number;

interface Naming {
  legendFormat: string | undefined;
  /** The labels that tell the series apart, for the description. */
  groups: string[];
}

/**
 * The name of each series when the model sends none: the grouping of an aggregation that folds each group into one
 * series, then the labels that every series has with different values, then the title for a query that always gives
 * one series. Each must tell the series of the data apart. Otherwise the source names them itself, Prometheus by the
 * labels that differ. A query such as topk by (job) can give more series of a job later, so one series now does not
 * name it after the title.
 */
function seriesNaming(fields: Field[], source: 'prometheus' | 'loki', query: string, title: string): Naming {
  const grouping = groupingLabels(query);
  const observed = observedLabels(fields);
  const candidates: Naming[] = [
    ...(grouping === undefined ? [] : [{ legendFormat: labelsName(grouping), groups: grouping }]),
    ...(observed.length > 0 ? [{ legendFormat: labelsName(observed), groups: observed }] : []),
    // braces would read as a label
    ...(seriesShape(query).kind === 'single' && fields.length <= 1
      ? [{ legendFormat: title.replace(/[{}]/g, ''), groups: [] }]
      : []),
  ];
  return (
    candidates.find(({ legendFormat, groups }) => tellsApart(fields, legendFormat, groups)) ?? {
      // an empty name keeps the names of Loki, also when a dashboard panel is made from this one
      legendFormat: autoSeriesName(source) ?? '',
      groups: [],
    }
  );
}

/** The labels that every one of several series has, with values that differ, when their values tell them apart. */
function observedLabels(fields: Field[]): string[] {
  const shared = sharedLabels(fields).filter((name) => new Set(fields.map(({ labels }) => labels?.[name])).size > 1);
  return fields.length > 1 && shared.length > 0 && tellsApart(fields, labelsName(shared), shared) ? shared : [];
}

/** Every series has every label of the name, and the names differ. */
function tellsApart(fields: Field[], legendFormat: string | undefined, groups: string[]): boolean {
  const hasLabels = fields.every(({ labels }) => groups.every((name) => labels?.[name] !== undefined));
  const names = fields.map((field) => nameOf(field, legendFormat, fields));
  return hasLabels && new Set(names).size === names.length;
}

/** Labels that every series has, in the order of the first one. A legendFormat cannot hold odd names of some sources. */
function sharedLabels(fields: Field[]): string[] {
  return Object.keys(fields[0]?.labels ?? {}).filter(
    (name) => LABEL_NAME.test(name) && fields.every(({ labels }) => labels?.[name] !== undefined)
  );
}

/** Labels whose values differ between the series, a missing one counted as a value. */
function differingLabels(fields: Field[]): string[] {
  const names = [...new Set(fields.flatMap(({ labels }) => Object.keys(labels ?? {})))];
  return names.filter(
    (name) =>
      LABEL_NAME.test(name) && name !== '__name__' && new Set(fields.map(({ labels }) => labels?.[name])).size > 1
  );
}

/** The name as Grafana shows it, from a legendFormat, from the labels that differ for Auto, or from all labels. */
function nameOf(field: Field, template: string | undefined, all: Field[]): string {
  const { name, labels = {} } = field;
  if (template === '__auto' && all.length > 1) {
    const pairs = differingLabels(all).map((key) => `${key}="${labels[key] ?? ''}"`);
    return pairs.length > 0 ? `{${pairs.join(', ')}}` : name;
  }
  if (template === undefined || template === '' || template === '__auto') {
    const { __name__: metric = '', ...others } = labels;
    const pairs = Object.entries(others).map(([key, value]) => `${key}="${value}"`);
    return pairs.length > 0 ? `${metric}{${pairs.join(', ')}}` : metric || name;
  }
  return renderLegendFormat(template, labels).trim() || name;
}

interface LineParts {
  names: string[];
  legendFormat: string | undefined;
  /** The description is the plain one of the tool. */
  isMade: boolean;
  notes: string[];
}

/** One line for the model about the look that the panel got, and what of its look was left out. */
function lookLine(look: PanelLook, { names, legendFormat, isMade, notes }: LineParts): string {
  const parts = [
    ...(names.length > 0
      ? [
          `series ${names
            .slice(0, SHOWN_NAMES)
            .map((name) => quoted(name, 40))
            .join(', ')}${names.length > SHOWN_NAMES ? ` and ${names.length - SHOWN_NAMES} more` : ''}` +
            (legendFormat === undefined ? '' : ` (series_name ${quoted(legendFormat, 60)})`),
        ]
      : []),
    ...(look.legend_mode === undefined
      ? []
      : [
          look.legend === 'hidden'
            ? 'legend hidden'
            : `legend ${look.legend_mode} at the ${look.legend ?? 'bottom'}` +
              (look.legend_values?.length ? ` with ${look.legend_values.join(', ')}` : ''),
        ]),
    ...(look.unit === undefined ? [] : [`unit ${quoted(look.unit, 40)}`]),
    ...(look.overrides ?? []).flatMap(({ unit, pattern }) =>
      unit ? [`unit ${quoted(unit, 40)} for ${quoted(pattern, 40)}`] : []
    ),
    ...(look.thresholds === undefined ? [] : ['thresholds set']),
    `description${isMade ? ' (made by the tool, send description for a better one)' : ''} ${quoted(look.description ?? '', 200)}`,
  ];
  const leftOut = notes.slice(0, SHOWN_NOTES).map((note) => (note.length > 200 ? `${note.slice(0, 197)}...` : note));
  return (
    `The panel shows ${parts.join('; ')}.` +
    (leftOut.length > 0
      ? ` Left out of the look: ${leftOut.join('; ')}${notes.length > SHOWN_NOTES ? ` and ${notes.length - SHOWN_NOTES} more` : ''}.`
      : '')
  );
}
