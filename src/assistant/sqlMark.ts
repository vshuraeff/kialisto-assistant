import { isObject } from '../contracts/parse';
import type { PanelQuery } from '../contracts';
import {
  defaultGrafanaClient,
  findCompiledRead,
  getJson,
  readReadOnlySqlSources,
  SourceNotMarked,
  SQL_SOURCE_TYPES,
  ToolFailure,
  type DataSource,
  type GrafanaClient,
  type ResolvedRange,
} from '../tools/query';
import { TURN_WAIT_MS } from './inTime';
import { viewer } from './viewer';

export const MARK_READ_MS = TURN_WAIT_MS - 200;
export const UNCONFIRMED_MARK =
  'Nothing ran: the current user, organization and read-only SQL mark could not be confirmed. Make the call again for approval.';

/**
 * Asks Grafana for the user of the session, and with `read` for something else at the same time. Undefined when the
 * session does not have the user and organization of this page, or when either answer is missing.
 */
async function readForPage<T>(
  signal: AbortSignal,
  grafana: GrafanaClient,
  read: (signal: AbortSignal) => Promise<T>
): Promise<T | undefined> {
  const page = viewer();
  if (!page || signal.aborted) {
    return undefined;
  }
  const controller = new AbortController();
  const limited = AbortSignal.any([signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(), MARK_READ_MS);
  try {
    const [user, answer] = await Promise.all([getJson(grafana, '/api/user', limited), read(limited)]);
    const isPage =
      !limited.aborted &&
      viewer()?.key === page.key &&
      isObject(user) &&
      user.id === page.userId &&
      user.orgId === page.orgId;
    return isPage ? answer : undefined;
  } catch {
    // either unreadable answer requires approval
    return undefined;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Shared by a tool call and a stored panel. Both requests use the current Grafana session. */
export async function confirmCurrentSqlMark(
  source: Pick<DataSource, 'uid' | 'type'>,
  signal: AbortSignal,
  grafana: GrafanaClient = defaultGrafanaClient
): Promise<void> {
  const current = SQL_SOURCE_TYPES.includes(source.type)
    ? await readForPage(signal, grafana, (limited) => readReadOnlySqlSources(grafana, limited))
    : undefined;
  if (current?.includes(source.uid)) {
    return;
  }
  // the same text for the model: either way the call needs a card now
  throw current ? new SourceNotMarked(UNCONFIRMED_MARK) : new ToolFailure(UNCONFIRMED_MARK);
}

/**
 * For SQL of a panel in the workspace or the docked panel. A statement that read_sql_table compiled and ran without
 * approval on this page runs again with the same authority while the session has the user and organization of the
 * page, and while the data source and the catalog of its database give what the tool checked. Every other statement,
 * also the same one after the page was loaded again or after such a change, needs the read-only mark.
 */
export async function confirmPanelSql(
  panel: { queries: readonly PanelQuery[]; range: ResolvedRange },
  source: Pick<DataSource, 'uid' | 'type'>,
  signal: AbortSignal,
  grafana: GrafanaClient = defaultGrafanaClient
): Promise<void> {
  const isUnchanged = findCompiledRead(panel.queries, panel.range);
  if (!isUnchanged) {
    return confirmCurrentSqlMark(source, signal, grafana);
  }
  // a catalog that cannot be read counts as changed
  const unchanged = await readForPage(signal, grafana, (limited) => isUnchanged(limited).catch(() => false));
  if (unchanged === undefined) {
    throw new ToolFailure(UNCONFIRMED_MARK);
  }
  if (!unchanged) {
    return confirmCurrentSqlMark(source, signal, grafana);
  }
}
