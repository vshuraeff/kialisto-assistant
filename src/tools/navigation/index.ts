import { config, locationService } from '@grafana/runtime';

import { explorePath, toPanelRequest } from '../../chat/panelRequest';
import { isWorkspacePath } from '../../components/workspace';
import {
  toolResult,
  type PanelQuery,
  type ReadTool,
  type TimeRange,
  type ToolContext,
  type ToolResult,
} from '../../contracts';
import { defaultGrafanaClient, type DataSource, type GrafanaClient } from '../query/grafana';
import { queryRunsWithoutApproval } from '../query/policy';
import { refuseVariables } from '../query/readTools';
import { ToolFailure } from '../query/request';
import { describeSource, findDataSource } from '../query/sources';
import { escapeHidden, quoted, quotedName } from '../query/text';
import { resolveTimeRange, TIME_PARAMETERS, type TimeArguments } from '../query/timeRange';
import { DATASOURCE_PARAMETER, panelFor, reportFailures } from '../query/toolKit';
import { readDashboard, readPanelIds, readVariable, readVariableNames, type Dashboard } from './dashboard';

const MAX_NAMES = 30;
const MAX_VALUE = 100;
/** How an address asks for all values of a variable. */
const ALL = '$__all';

/** Tools that show a page of this Grafana. Every address is built here from checked parts. */
export function createNavigationTools(grafana: GrafanaClient = defaultGrafanaClient): ReadTool[] {
  const openDashboard: ReadTool<
    TimeArguments & { uid: string; panel_id?: number; variables?: Record<string, string | string[]> }
  > = {
    name: 'open_dashboard',
    effect: 'read',
    readsState: false,
    dropsEmptyTexts: true,
    description:
      'Opens a dashboard of this Grafana for the user, or one panel of it. Needs the uid of the dashboard. When you have only its title and no tool finds the uid, ask the user to pick the dashboard with @ in the message.',
    parameters: {
      type: 'object',
      properties: {
        uid: {
          type: 'string',
          description:
            'The uid of the dashboard from an earlier answer, or the id of a dashboard in mentions. Not its title.',
        },
        panel_id: { type: 'integer', description: 'Shows only this panel. Leave out for the whole dashboard.' },
        variables: {
          type: 'object',
          additionalProperties: { type: ['string', 'array'], items: { type: 'string' } },
          description:
            'Values of dashboard variables by name, for example {"env":"prod"}. Only values that are saved in the dashboard. Leave out to let the user choose.',
        },
        ...TIME_PARAMETERS,
      },
      required: ['uid'],
      additionalProperties: false,
    },
    execute: ({ uid, panel_id, variables = {}, ...time }, context) =>
      reportFailures(context, async () => {
        const range = checkedRange(time, context.timeRange);
        const dashboard = await readDashboard(grafana, uid, context.signal);
        if (panel_id !== undefined) {
          requirePanel(dashboard, panel_id);
        }
        const values = Object.entries(variables).flatMap(([name, value]) =>
          offeredValues(dashboard, name, [value].flat()).map((single) => [name, single])
        );
        const parameters = new URLSearchParams([
          ['from', range.from],
          ['to', range.to],
          ...values.map(([name, value]) => [`var-${name}`, value]),
          ...(panel_id === undefined ? [] : [['viewPanel', `panel-${panel_id}`]]),
        ]);
        const path = `/d/${encodeURIComponent(uid)}?${parameters}`;
        return open(path, `Dashboard ${dashboard.title}`, `the dashboard ${quoted(dashboard.title)}`, context);
      }),
  };

  const openExplore: ReadTool<TimeArguments & { datasource: string; query: string }> = {
    name: 'open_explore',
    effect: 'read',
    readsState: false,
    dropsEmptyTexts: true,
    description:
      'Opens Explore for the user with a PromQL, LogQL or TraceQL query, which runs at once. Only for Prometheus, Loki and Tempo.',
    parameters: {
      type: 'object',
      properties: {
        datasource: DATASOURCE_PARAMETER,
        query: { type: 'string', description: 'The query in the language of the data source.' },
        ...TIME_PARAMETERS,
      },
      required: ['datasource', 'query'],
      additionalProperties: false,
    },
    execute: ({ datasource, query, ...time }, context) =>
      reportFailures(context, async () => {
        // without this right grafana sends the user to the home page, after the address was already the one of explore
        if (!config.bootData.user.permissions?.['datasources:explore']) {
          throw new ToolFailure('The user has no right to open Explore. Use the query tools and show the result here.');
        }
        const source = findDataSource(grafana, datasource);
        const range = checkedRange(time, context.timeRange);
        const panelQuery = exploreQuery(source, query);
        // no mark of the operator counts: the link stays in the conversation, also after a mark was removed
        if (!panelQuery || !queryRunsWithoutApproval({ origin: 'model', datasource: source }, [])) {
          throw new ToolFailure(
            `open_explore does not work on ${describeSource(source)}, because Explore runs the query without asking the user. It works on Prometheus, Loki and Tempo.`
          );
        }
        if (query.trim() === '') {
          throw new ToolFailure('The query is empty.');
        }
        refuseVariables(query, source);
        const panel = panelFor(query, 'table', panelQuery, resolveTimeRange(time, context.timeRange));
        const path = explorePath(toPanelRequest({ ...panel, timeRange: range }));
        if (!path) {
          throw new ToolFailure('Explore cannot show this query.');
        }
        return open(path, `Explore: ${panel.title}`, `Explore with ${describeSource(source)}`, context);
      }),
  };

  return [openDashboard, openExplore];
}

function requirePanel(dashboard: Dashboard, id: number): void {
  const ids = readPanelIds(dashboard);
  if (!ids.includes(id)) {
    throw new ToolFailure(
      `The dashboard has no panel with the id ${id}. Its panels have the ids ${ids.slice(0, MAX_NAMES).join(', ')}.`
    );
  }
}

/**
 * A panel can put the value of a variable into SQL as it is, also as the name of a table, and its query runs when the
 * page opens. So the model can only choose what somebody saved in the dashboard.
 */
function offeredValues(dashboard: Dashboard, name: string, values: string[]): string[] {
  const names = readVariableNames(dashboard);
  const index = names.indexOf(name);
  if (index < 0) {
    const known = names.slice(0, MAX_NAMES).map((other) => quotedName(other));
    throw new ToolFailure(
      `The dashboard has no variable ${quoted(name, MAX_VALUE)}. ${known.length > 0 ? `Its variables: ${known.join(', ')}.` : 'It has no variables.'}`
    );
  }
  const { values: saved, multi, includeAll } = readVariable(dashboard, index);
  const offered = [...(includeAll ? [ALL] : []), ...saved.filter((value) => value !== ALL)];
  const refused = values.find((value) => !offered.includes(value));
  if (refused === undefined && values.length > 0 && (multi || values.length === 1)) {
    return values;
  }
  const reason =
    refused !== undefined
      ? `the value ${quoted(refused, MAX_VALUE)} is not saved in the dashboard`
      : values.length === 0
        ? 'the list is empty'
        : 'it takes only one value';
  const shown = offered.slice(0, MAX_NAMES).map((value) => quoted(value, MAX_VALUE));
  const rest = offered.length - shown.length;
  const choices =
    shown.length > 0
      ? `Values that can be set: ${shown.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}.`
      : 'No value of it can be set here.';
  throw new ToolFailure(
    `The variable ${quoted(name, MAX_VALUE)} cannot be set like this: ${reason}. ${choices} For any other one leave the variable out, and the user can choose on the dashboard.`
  );
}

function exploreQuery({ uid, type }: DataSource, text: string): PanelQuery | undefined {
  const common = { refId: 'A', datasource: { uid, type } };
  switch (type) {
    case 'prometheus':
      return { ...common, expr: text, range: true, instant: false, editorMode: 'code' };
    case 'loki':
      return { ...common, expr: text, queryType: 'range', editorMode: 'code' };
    case 'tempo':
      return { ...common, query: text, queryType: 'traceql' };
    default:
      return undefined;
  }
}

/** A relative time stays relative, so that the page moves on with the time. */
function checkedRange(time: TimeArguments, fallback: TimeRange): TimeRange {
  const { fromMs, toMs } = resolveTimeRange(time, fallback);
  const { from = fallback.from, to = fallback.to } = time;
  return {
    from: from.includes('now') ? from.trim() : String(fromMs),
    to: to.includes('now') ? to.trim() : String(toMs),
  };
}

/** Goes to the page when the assistant stays visible beside it. The workspace page would be lost, so there a link is enough. */
function open(path: string, title: string, what: string, context: ToolContext): ToolResult {
  context.signal.throwIfAborted();
  const result = (text: string) =>
    toolResult(text, {
      maxChars: context.maxResultChars,
      display: { kind: 'link', title: escapeHidden(title), path },
    });
  const { pathname } = locationService.getLocation();
  if (isWorkspacePath(pathname)) {
    return result(
      `The user has a link to ${what}. The page was not opened, because the user is in the assistant workspace.`
    );
  }
  locationService.push(path);
  // grafana asks about unsaved changes of a dashboard, and stays on the page until the user decides
  return locationService.getLocation().pathname === path.split('?')[0]
    ? result(`The user now sees ${what}.`)
    : result(
        `Grafana did not open ${what} yet. It probably asks the user about unsaved changes. The user has a link to it too.`
      );
}
