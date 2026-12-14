import { dataFrameToJSON, FieldType, type DataFrame } from '@grafana/data';

import {
  boundText,
  toolResult,
  type PanelDisplay,
  type ReadTool,
  type ToolContext,
  type ToolResult,
} from '../../contracts';
import { queryRunsWithoutApproval, ToolFailure, type ResolvedRange } from '../query';
import { describeFrames } from '../query/frames';
import { escapeHidden, fitLines, quoted, quotedName, SourceText } from '../query/text';
import { rangeText, TIME_PARAMETERS } from '../query/timeRange';
import { panelFor, reportFailures } from '../query/toolKit';
import { findFolder, loadDashboard, searchDashboards, type StoredDashboard } from './access';
import { isExpression, PATHS, readDashboard, type SavedPanel } from './document';
import { DashboardError } from './error';
import { getIn, objectOf, textOf } from './json';
import type { OpenPage, UnsavedEdits } from './openPage';
import { readPanelData, type PanelAnswer, type PanelReader } from './panelData';
import { summarizeDashboard, summarizePanel } from './summary';
import type { GivenValues } from './variableChanges';
import { PLUGIN_VERSION } from './visualizations';

/** The most that one search asks for. */
const MAX_FOUND = 200;
const MAX_NAMES = 20;
/** A browser draws more series slowly, and nobody can read them. */
const MAX_DRAWN_SERIES = 100;

export const DASHBOARD_PARAMETER = {
  type: 'string',
  description: 'The uid from find_dashboards. Leave out to use the dashboard that is open on the page.',
};

export interface ReadToolDependencies extends PanelReader {
  page: OpenPage;
}

export function createReadTools(dependencies: ReadToolDependencies): ReadTool[] {
  const { server, page } = dependencies;

  const findDashboards: ReadTool<{ search?: string; tag?: string; folder?: string }> = {
    name: 'find_dashboards',
    effect: 'read',
    description: 'Finds saved dashboards and gives their uid, title, folder and tags. Call it when you need a uid.',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'A part of the title.' },
        tag: { type: 'string', description: 'Only dashboards with exactly this tag.' },
        folder: { type: 'string', description: 'Only this folder: its uid or its exact title.' },
      },
      additionalProperties: false,
    },
    execute: ({ search, tag, folder }, context) =>
      reportFailures(context, async () => {
        const place = folder ? await findFolder(server, folder, context.signal) : undefined;
        const found = await searchDashboards(
          server,
          { search, tag, folderUid: place?.uid, limit: MAX_FOUND },
          context.signal
        );
        if (found.length === 0) {
          throw new ToolFailure(
            'The user sees no dashboard that fits. Use one shorter word, or leave out tag and folder.'
          );
        }
        const text = new SourceText();
        const lines = found.map(
          ({ uid, title, folder: own, tags }) =>
            `uid ${quotedName(uid)}, title ${text.quoted(title)}${own ? `, folder ${text.quoted(own)}` : ''}${tags.length > 0 ? `, tags ${text.json(tags)}` : ''}`
        );
        const narrow = 'Use a longer search text, a tag or a folder.';
        const head = [
          found.length < MAX_FOUND
            ? `${found.length} dashboards.`
            : `≥ ${MAX_FOUND} dashboards, and these are only the first of them. ${narrow}`,
        ];
        const bounded = fitLines(head, lines, context.maxResultChars, (shown) => `Only ${shown} are shown. ${narrow}`);
        const { truncated } = text.finish(bounded);
        return {
          ...toolResult(bounded.text, { maxChars: context.maxResultChars }),
          truncated: truncated || found.length === MAX_FOUND,
        };
      }),
  };

  const readDashboardTool: ReadTool<{ dashboard?: string; panel?: number }> = {
    name: 'read_dashboard',
    effect: 'read',
    description:
      'Reads a saved dashboard: its panels with their ids, its queries and variables. With panel it gives all settings of that one panel. It does not give data.',
    parameters: {
      type: 'object',
      properties: {
        dashboard: DASHBOARD_PARAMETER,
        panel: { type: 'integer', description: 'The id of one panel, from an earlier answer.' },
      },
      additionalProperties: false,
    },
    execute: ({ dashboard, panel }, context) =>
      reportFailures(context, async () => {
        const stored = await load(dashboard, context);
        const edits = page.unsavedEdits(stored.uid);
        if (panel !== undefined) {
          findPanel(stored, panel);
        }
        const head = [
          `Saved dashboard, uid ${quotedName(stored.uid)}.`,
          ...(edits.state === 'no' ? [] : ['The page may have unsaved edits, and they are not in this text.']),
          ...(stored.readOnly === undefined ? [] : [stored.readOnly]),
        ].join(' ');
        const room = Math.max(0, context.maxResultChars - head.length - 1);
        const write = (maxChars: number) =>
          panel === undefined
            ? summarizeDashboard(stored.document, maxChars)
            : summarizePanel(stored.document, panel, maxChars);
        const text = write(room);
        return {
          ...toolResult(`${head}\n${text}`, { maxChars: context.maxResultChars }),
          truncated: text.length < write(Infinity).length,
        };
      }),
  };

  const readPanelDataTool: ReadTool<{
    dashboard?: string;
    panel: number;
    from?: string;
    to?: string;
    variables?: GivenValues;
  }> = {
    name: 'read_panel_data',
    effect: 'read',
    description:
      'Reads data displayed by an open panel, or runs its queries when they need no approval. For other queries it gives a dashboard link and points to the query tools. Lines that start with Warning or Error, and failed queries, are problems to report to the user.',
    parameters: {
      type: 'object',
      properties: {
        dashboard: DASHBOARD_PARAMETER,
        panel: { type: 'integer', description: 'The id of the panel, from read_dashboard.' },
        from: {
          ...TIME_PARAMETERS.from,
          description: 'Start, for example now-1h. Leave out for the time range of the panel.',
        },
        to: { ...TIME_PARAMETERS.to, description: 'End, for example now. Leave out for the time range of the panel.' },
        variables: {
          type: 'object',
          description:
            'Only to use other values than the present ones, for example {"job": "api"} or {"job": ["api", "web"]}.',
          additionalProperties: { type: ['string', 'array'], items: { type: 'string' } },
        },
      },
      required: ['panel'],
      additionalProperties: false,
    },
    execute: ({ dashboard, panel: id, ...changes }, context) =>
      reportFailures(context, async () => {
        const stored = await load(dashboard, context);
        const panel = findPanel(stored, id);
        const open = page.panels(stored.uid, id);
        const { document } = stored;
        let answer: PanelAnswer;
        try {
          answer = await readPanelData(
            dependencies,
            { ...changes, dashboardUid: stored.uid, document, panel, open },
            context.signal
          );
        } catch (error) {
          if (context.signal.aborted || !(error instanceof ToolFailure || error instanceof DashboardError)) {
            throw error;
          }
          const search = page.isOpen(stored.uid) ? page.search() : undefined;
          return toolResult(
            `${error.message} Open the linked panel in Grafana, or call list_datasources to find the query tool for its data source.`,
            {
              maxChars: context.maxResultChars,
              isError: true,
              display: panelLink(stored.uid, panel, undefined, search),
            }
          );
        }
        const onPage = page.isOpen(stored.uid)
          ? { search: page.search(), edits: page.unsavedEdits(stored.uid) }
          : undefined;
        return panelResult(stored, panel, answer, onPage, context.maxResultChars);
      }),
  };

  return [findDashboards, readDashboardTool, readPanelDataTool];

  function load(dashboard: string | undefined, context: ToolContext): Promise<StoredDashboard> {
    return loadDashboard(server, requireUid(dashboard, context), context.signal);
  }
}

/** The dashboard that the model names, else the one that was open when the user sent the message. */
export function requireUid(dashboard: string | undefined, { page }: ToolContext): string {
  const uid = dashboard ?? page.dashboardUid;
  if (!uid) {
    throw new ToolFailure(
      'No dashboard is open on the page. Find one with find_dashboards and send its uid in dashboard.'
    );
  }
  return uid;
}

function findPanel({ document }: StoredDashboard, id: number): SavedPanel {
  const { panels } = readDashboard(document);
  const found = panels.filter((panel) => panel.id === id);
  if (found.length === 1) {
    return found[0];
  }
  const names = panels
    .filter((panel) => panel.id !== undefined)
    .slice(0, MAX_NAMES)
    .map((panel) => `${panel.id} ${quoted(panel.title, 60)}`);
  const more = panels.length - names.length;
  const list = `The panels: ${names.join(', ')}${more > 0 ? ` and ${more} more, see read_dashboard` : ''}.`;
  throw new ToolFailure(
    found.length > 1
      ? `${found.length} panels have the id ${id}, so it names none of them. Ask the user to save the dashboard once in Grafana.`
      : `The dashboard has no panel with the id ${id}. ${panels.length > 0 ? list : 'It has no panels.'}`
  );
}

function panelResult(
  stored: StoredDashboard,
  panel: SavedPanel,
  answer: PanelAnswer,
  /** Undefined for a dashboard that is not open. */
  onPage: { search: string; edits: UnsavedEdits } | undefined,
  maxChars: number
): ToolResult {
  const { frames, notSent, values, isPartial, hasTransformations } = answer;
  const errors = answer.errors.map(
    ({ refId, message }) => `${refId ? `Query ${quoted(refId, 60)}` : 'A query'} failed: ${quoted(message, 500)}.`
  );
  // a query that failed gives a frame without rows
  if (errors.length > 0 && frames.every(({ length }) => length === 0)) {
    throw new ToolFailure(errors.join(' '));
  }
  const text = new SourceText();
  const range: ResolvedRange = { fromMs: answer.range.from.valueOf(), toMs: answer.range.to.valueOf() };
  const isPage = answer.from === 'page';
  const transformed = isPage ? 'after its transformations' : 'before its transformations, which were not applied';
  const used = [...values].map(([name, { value, isRaw }]) => {
    const list = [value].flat();
    const shown = list.slice(0, MAX_NAMES).map((item) => text.quoted(item, 100));
    const more = list.length - shown.length;
    text.truncated ||= more > 0;
    return `${text.name(name)} = ${isRaw ? 'All, written as ' : ''}${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
  });
  const head = [
    `Panel ${panel.id} ${text.quoted(panel.title)} of the dashboard ${text.quoted(readDashboard(stored.document).title)}.`,
    `${isPage ? 'This is what the open page shows' : `The queries${answer.from === 'open-query' ? ' of the open page' : ''} ran for this call`}${hasTransformations ? `: the data of the panel ${transformed}` : ''}.`,
    ...(isPage && onPage?.edits.state !== 'no' ? ['The page may have unsaved edits, and they are in this data.'] : []),
    `Time range: ${rangeText(range)}${answer.hasOwnRange ? ', set by the panel itself' : ''}.`,
    ...(used.length > 0 ? [`Values of the variables: ${used.join('; ')}.`] : []),
    ...(notSent.length > 0
      ? [
          `Never sent by Grafana, because they name no data source: query ${notSent.map((refId) => text.quoted(refId, 60)).join(', ')}.`,
        ]
      : []),
    ...(isPartial ? ['The data source was still sending when the time was over, so the data is not complete.'] : []),
    ...errors,
  ];
  const bounded = text.finish(
    describeFrames(frames.map(withReadableCells), {
      maxChars,
      head,
      empty: 'No data.',
      narrow: 'Read it with a shorter time range, or query the data source yourself.',
      asTable: panel.visualization === 'table',
    })
  );
  const display =
    (onPage === undefined ? closedDisplay(stored, panel, answer, range) : undefined) ??
    panelLink(stored.uid, panel, answer.pathId, onPage?.search);
  return { ...toolResult(bounded.text, { maxChars, display }), truncated: bounded.truncated || isPartial };
}

/** The rows inside a cell, such as the spans of a trace, as the text of the query tools expects them. */
function withReadableCells(frame: DataFrame): DataFrame {
  return frame.fields.some(({ type }) => type === FieldType.nestedFrames)
    ? {
        ...frame,
        fields: frame.fields.map((field) =>
          field.type === FieldType.nestedFrames
            ? {
                ...field,
                values: field.values.map((frames: unknown) =>
                  Array.isArray(frames) ? frames.map((inner: DataFrame) => dataFrameToJSON(inner)) : frames
                ),
              }
            : field
        ),
      }
    : frame;
}

/**
 * A live panel in the conversation. Undefined when it would not draw the same that the model has read, and for a query
 * that needs an approval or a mark: the conversation runs it again each time it is opened, whatever is saved by then.
 */
function closedDisplay(
  { uid, document }: StoredDashboard,
  panel: SavedPanel,
  { from, queries, values, frames, errors, isPartial, isPlain }: PanelAnswer,
  range: ResolvedRange
): PanelDisplay | undefined {
  const setting = (name: 'options' | 'fieldConfig' | 'pluginVersion') =>
    getIn(document.spec, [...panel.path, ...PATHS[document.format].panel[name]]);
  const isPlainQuery = queries.every(
    ({ hide, datasource }) =>
      !hide &&
      !isExpression(datasource) &&
      datasource.uid === queries[0].datasource.uid &&
      queryRunsWithoutApproval({ origin: 'model', datasource }, [])
  );
  const isComplete = errors.length === 0 && !isPartial && frames.length <= MAX_DRAWN_SERIES;
  // the options of an older version would have to be converted first
  const isPresent = panel.visualization && majorOf(setting('pluginVersion')) === majorOf(PLUGIN_VERSION);
  return from === 'query' &&
    queries.length > 0 &&
    values.size === 0 &&
    isPlain &&
    isPlainQuery &&
    isComplete &&
    isPresent
    ? {
        ...panelFor(panel.title, panel.visualization, queries[0], range),
        dashboardUid: uid,
        queries,
        options: objectOf(setting('options')),
        fieldConfig: objectOf(setting('fieldConfig')),
      }
    : undefined;
}

const majorOf = (version: unknown) => textOf(version).split('.')[0];

/** With the time range and the variables of the page. A value of the model never gets into an address. */
function panelLink(uid: string, panel: SavedPanel, pathId = `panel-${panel.id}`, pageSearch = '') {
  const parameters = new URLSearchParams(
    [...new URLSearchParams(pageSearch)].filter(([name]) => /^(from|to|timezone|var-.*)$/.test(name))
  );
  parameters.set('viewPanel', pathId);
  return {
    kind: 'link' as const,
    title: escapeHidden(boundText(panel.title || `Panel ${panel.id}`, 80).text),
    path: `/d/${encodeURIComponent(uid)}?${parameters}`,
  };
}
