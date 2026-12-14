import { queryRunsWithoutApproval, SQL_SOURCE_TYPES, ToolFailure, type DataSource } from '../query';
import { quoted } from '../query/text';
import { withDeadline } from './deadline';
import type { ChangedQuery } from './diff';
import {
  isExpression,
  readDashboard,
  type DashboardDocument,
  type LibraryPanels,
  type SavedPanel,
  type SavedQuery,
} from './document';
import { isSame, setIn, type JsonObject } from './json';
import { readPanelData, type PanelAnswer, type PanelReader } from './panelData';
import { placeholdersIn } from './placeholders';
import { NothingRan, openSource, type QueryRuntime } from './runQueries';

/** What is known about a query before it is saved. The four never stand for each other. */
export type CheckResult =
  | { state: 'data' }
  | { state: 'empty' }
  /** `message` is text of the data source. */
  | { state: 'failed'; message: string }
  | { state: 'unchecked'; reason: string };

export interface CheckedQuery extends ChangedQuery {
  result: CheckResult;
  /** Warn that Grafana can run an unchecked query when it opens the dashboard. */
  warnOnOpen: boolean;
}

/** Panels that are checked at the same time. */
const PARALLEL = 4;
/** All queries of the panels that are checked for one card. */
const MAX_QUERIES = 60;
/** The run of a panel ends at the end of the checks with what has come. This stops what still waits before the run. */
const LATE_MS = 1000;

const unchecked = (reason: string): CheckResult => ({ state: 'unchecked', reason });
const NO_TIME = unchecked('no time');
const NO_PANEL = {
  variable: unchecked('the assistant does not run queries of variables'),
  annotation: unchecked('the assistant does not run queries of annotations'),
};

/** The source that Grafana asks. Undefined when a variable chooses it, because its value can change. */
function certainSource(runtime: QueryRuntime, { datasource }: SavedQuery): DataSource | undefined {
  return placeholdersIn(datasource).length > 0 ? undefined : runtime.findSource(datasource);
}

type PolicySource = Pick<PanelReader, 'runtime' | 'readOnlySqlSources'>;

/** Whether the user has to approve this query when the assistant runs it. True also when its source is not certain. */
function asksFirst({ runtime, readOnlySqlSources }: PolicySource, query: SavedQuery): boolean {
  if (query.notSent || isExpression(query.datasource)) {
    return false;
  }
  const datasource = certainSource(runtime, query);
  return !datasource || !queryRunsWithoutApproval({ origin: 'model', datasource }, readOnlySqlSources());
}

/** A load of the page also runs SQL on a marked source without the fresh proof of its mark that a check has. */
function runsUnprovenOnOpen(reader: PolicySource, query: SavedQuery): boolean {
  const isSent = !query.notSent && !isExpression(query.datasource);
  const type = isSent ? certainSource(reader.runtime, query)?.type : undefined;
  return asksFirst(reader, query) || SQL_SOURCE_TYPES.includes(type ?? '');
}

export function skipChecks(reader: PolicySource, queries: ChangedQuery[], reason: string): CheckedQuery[] {
  return queries.map((item) => ({
    ...item,
    result: unchecked(reason),
    warnOnOpen: runsUnprovenOnOpen(reader, item.query),
  }));
}

/**
 * Refuses queries whose data source Grafana would mix up with another one: the card would name the wrong one. It loads
 * the data sources and runs no query.
 */
export async function requireClearSources(
  runtime: QueryRuntime,
  queries: ChangedQuery[],
  signal: AbortSignal,
  endsAt: number
): Promise<void> {
  const sources = queries.flatMap(({ query }) =>
    query.notSent || isExpression(query.datasource) ? [] : [certainSource(runtime, query)]
  );
  const known = new Map(sources.flatMap((source) => (source ? [[source.uid, source]] : [])));
  const open = async (source: DataSource) => {
    try {
      await openSource(runtime, source);
    } catch (error) {
      // a source that cannot be loaded shows in the check of its queries
      if (error instanceof NothingRan) {
        throw new ToolFailure(`Nothing was saved: ${error.reason}. Tell the user to rename it.`);
      }
    }
  };
  await withDeadline<unknown>(
    () => Promise.all([...known.values()].map(open)),
    signal,
    () => new ToolFailure('Nothing was saved: Grafana did not load the data sources in time. Make the call again.'),
    Math.max(0, endsAt - Date.now())
  );
}

/**
 * Runs the new and changed panel queries that need no approval, until the moment `endsAt`. The other results say why a
 * query did not run. Rejects only when `signal` is aborted.
 */
export async function checkQueries(
  reader: PanelReader,
  {
    document,
    dashboardUid,
    queries,
    library,
  }: { document: DashboardDocument; dashboardUid?: string; queries: ChangedQuery[]; library?: LibraryPanels },
  signal: AbortSignal,
  endsAt: number
): Promise<CheckedQuery[]> {
  const results = new Map<ChangedQuery, CheckResult>();
  const checks: Array<() => Promise<void>> = [];
  let count = 0;
  for (const panel of readDashboard(document, library).panels) {
    const changed = queries.filter(
      ({ kind, query }) => kind === 'panel' && panel.queries.some(({ path }) => isSame(path, query.path))
    );
    // a source that a variable chooses is not known here. runPanelQueries looks at the chosen one and refuses the same
    const isRefused = (query: SavedQuery) =>
      asksFirst(reader, query) && certainSource(reader.runtime, query) !== undefined;
    const hasGap = panel.queries.some(isRefused);
    const whyNot = (query: SavedQuery): string | undefined => {
      if (query.notSent) {
        return 'Grafana never sends this query, because it names no data source';
      }
      if (isRefused(query)) {
        return 'a query of the assistant needs an approval on this data source';
      }
      return hasGap && isExpression(query.datasource)
        ? 'it calculates with the result of a query that was not checked'
        : undefined;
    };
    const waiting = changed.filter((item) => {
      const reason = whyNot(item.query);
      if (reason !== undefined) {
        results.set(item, unchecked(reason));
      }
      return reason === undefined;
    });
    const sent = panel.queries.filter((query) => whyNot(query) === undefined);
    if (waiting.length === 0 || count + sent.length > MAX_QUERIES) {
      continue;
    }
    count += sent.length;
    checks.push(async () => {
      const read = await checkPanel(
        reader,
        { ...withDefinition(document, { ...panel, queries: sent }, library), dashboardUid },
        signal,
        endsAt
      );
      waiting.forEach((item) => results.set(item, read(item.query)));
    });
  }
  const runNext = async () => {
    for (let check = checks.shift(); check; check = checks.shift()) {
      await check();
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, runNext));
  return queries.map((item) => {
    const result = item.kind === 'panel' ? (results.get(item) ?? NO_TIME) : NO_PANEL[item.kind];
    return { ...item, result, warnOnOpen: result.state === 'unchecked' && runsUnprovenOnOpen(reader, item.query) };
  });
}

/**
 * A library panel with its definition in the place of the reference. Otherwise the read would load the definition once
 * more, and that can be another one than the card shows.
 */
function withDefinition(
  document: DashboardDocument,
  panel: SavedPanel,
  library: LibraryPanels | undefined
): { document: DashboardDocument; panel: SavedPanel } {
  const definition = panel.libraryPanel && library?.get(panel.libraryPanel.uid);
  if (!definition) {
    return { document, panel };
  }
  const { format, spec } = document;
  const { transformations } = definition;
  // beside the queries the read looks only at the settings for time and points, which have the same names in v2
  const own =
    format === 'classic' ? definition : { spec: { data: { spec: { queryOptions: definition, transformations } } } };
  return {
    document: { format, spec: setIn(spec, panel.path, own) as JsonObject },
    panel: { ...panel, libraryPanel: undefined },
  };
}

/** The panel of the new document alone: what the open page shows is the state before the change. */
async function checkPanel(
  reader: PanelReader,
  request: { document: DashboardDocument; dashboardUid?: string; panel: SavedPanel },
  signal: AbortSignal,
  endsAt: number
): Promise<(query: SavedQuery) => CheckResult> {
  const left = endsAt - Date.now();
  if (left <= 0) {
    return () => NO_TIME;
  }
  try {
    const answer = await withDeadline<PanelAnswer | undefined>(
      (deadline) => readPanelData(reader, { ...request, endsAt }, deadline),
      signal,
      () => undefined,
      left + LATE_MS
    );
    return (query) => (answer ? readResult(answer, query, request.panel.queries) : NO_TIME);
  } catch (error) {
    if (signal.aborted) {
      throw signal.reason;
    }
    const result: CheckResult =
      error instanceof NothingRan
        ? unchecked(error.reason)
        : { state: 'failed', message: error instanceof Error ? error.message : 'the data source cannot be loaded' };
    return () => result;
  }
}

function readResult(
  { frames, errors, isPartial }: PanelAnswer,
  { refId, hidden }: SavedQuery,
  sent: SavedQuery[]
): CheckResult {
  const own = errors.find((error) => error.refId === refId);
  if (own) {
    return { state: 'failed', message: own.message };
  }
  if (hidden) {
    return unchecked('the panel hides this query, so Grafana gives no result of it');
  }
  const isNamed = (item: { refId?: string }) => sent.some((query) => query.refId === item.refId);
  const isAlone = sent.filter((query) => !query.hidden).length === 1;
  const filled = frames.filter(({ length }) => length > 0);
  if (filled.some((frame) => isAlone || frame.refId === refId)) {
    return { state: 'data' };
  }
  // the rest can still come
  if (isPartial) {
    return NO_TIME;
  }
  const unnamed = errors.find((error) => !isNamed(error));
  if (unnamed) {
    return { state: 'failed', message: unnamed.message };
  }
  return filled.every(isNamed)
    ? { state: 'empty' }
    : unchecked('the answer does not say which query its data belongs to');
}

export function describeResult(result: CheckResult): string {
  switch (result.state) {
    case 'data':
      return 'has data';
    case 'empty':
      return 'no data';
    case 'failed':
      return `failed: ${quoted(result.message, 500)}`;
    case 'unchecked':
      return `not checked: ${result.reason}`;
  }
}
