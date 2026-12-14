import { arrayOf, boolean, jsonObject, object, oneOf, optional, string, type Parser } from '../../contracts/parse';
import { list, named, number, readAnswer } from '../alerting/answers';
import type { GrafanaClient } from '../query/grafana';
import { getJson, pathSegment } from '../query/request';

export interface Dashboard {
  uid: string;
  title: string;
  /** Read later, and only when the call names a panel or a variable: all others can stay in a form that is not known. */
  panels?: unknown[];
  templating?: { list?: unknown[] };
}

const parseAnswer = (uid: string) =>
  object<{ dashboard: Dashboard }>({
    dashboard: object<Dashboard>({
      uid: oneOf([uid]),
      title: string,
      panels: optional(list),
      templating: optional(object<{ list?: unknown[] }>({ list: optional(list) })),
    }),
  });

/** Rejects when there is no such dashboard, or the user cannot read it. */
export async function readDashboard(grafana: GrafanaClient, uid: string, signal: AbortSignal): Promise<Dashboard> {
  const answer = await getJson(grafana, `/api/dashboards/uid/${pathSegment(uid)}`, signal);
  // this route gives the classic format also for a dashboard that was saved in the new one
  return readAnswer(parseAnswer(uid), answer, 'the dashboard').dashboard;
}

interface Panel {
  id: number;
  type: string;
}

const parsePanel = object<Panel>({ id: number, type: string });

export function readPanelIds({ panels = [] }: Dashboard): number[] {
  // a closed row holds its panels
  const parseRow: Parser<Panel[]> = (value, path) => {
    const { panels: inside } = object<{ panels?: Panel[] }>({ panels: optional(arrayOf(parsePanel)) })(value, path);
    return [parsePanel(value, path), ...(inside ?? [])];
  };
  return readAnswer(arrayOf(parseRow), panels, 'the panels of the dashboard')
    .flat()
    .filter(({ type }) => type !== 'row')
    .map(({ id }) => id);
}

/** What the saved dashboard offers for a variable. */
export interface Variable {
  values: string[];
  /** Takes several values at once. */
  multi: boolean;
  /** Has the choice "All". */
  includeAll: boolean;
}

interface StoredVariable {
  multi?: boolean;
  includeAll?: boolean;
  options?: string[][];
  current?: string[];
}

/** The value of an option: a text, or a list of them for several. An option without a value offers none. */
const parseValue: Parser<string[]> = (value, path = '$') => {
  const { value: saved } = jsonObject(value, path);
  return saved === undefined ? [] : arrayOf(string)([saved].flat(), path);
};

const parseVariable = object<StoredVariable>({
  multi: optional(boolean),
  includeAll: optional(boolean),
  options: optional(arrayOf(parseValue)),
  current: optional(parseValue),
});

export function readVariableNames({ templating }: Dashboard): string[] {
  return readAnswer(arrayOf(named), templating?.list ?? [], 'the variables of the dashboard').map(({ name }) => name);
}

/** Of the variable at this place of the names. */
export function readVariable({ templating }: Dashboard, index: number): Variable {
  const stored = readAnswer(parseVariable, templating?.list?.[index], 'a variable of the dashboard');
  const { multi = false, includeAll = false, options = [], current = [] } = stored;
  return { values: [...new Set([...options.flat(), ...current])], multi, includeAll };
}
