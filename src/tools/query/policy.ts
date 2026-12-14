import { arrayOf, nonEmptyString, object, tolerant } from '../../contracts/parse';
import type { DataSource } from './grafana';
import { ToolFailure } from './request';
import type { RelationKind } from './sqlCatalog';

/** Per-session SQL permissions. The turn snapshot controls the card, the fresh check controls dispatch. */
export interface SqlMarkPolicy {
  readOnlySqlSources(): readonly string[];
  confirmUnseen(source: DataSource, signal: AbortSignal): Promise<void>;
}

/** Who wrote the query. Our code sets it, never the model. */
export type QueryOrigin =
  /** A read of one relation, built by our code from discovered names. */
  | 'compiled'
  /** Free-form queries, including queries taken from a Grafana panel or a stored display. */
  | 'model';

/** Their query languages cannot write. */
const READ_ONLY_TYPES: readonly string[] = ['prometheus', 'loki', 'tempo'];

/** The types that the operator can mark as read-only. */
export const SQL_SOURCE_TYPES: readonly string[] = ['grafana-postgresql-datasource', 'mysql', 'mssql'];

/**
 * The only place that decides whether a query may run without the approval of the user. It never looks at the
 * query text: no filter on SQL text can show that a statement has no side effects.
 * `datasource` is what the page knows from Grafana about the uid, not what the model claims.
 * `relation` is the kind of what a compiled query reads, as the database reports it. Only a table and a materialized
 * view give stored rows. Everything else can run code of the owner of the database, and so can a kind that nobody
 * named. A caller whose query uses a column with such code leaves `relation` out.
 */
export function queryRunsWithoutApproval(
  query: { origin: QueryOrigin; relation?: RelationKind; datasource: { uid: string; type: string } },
  readOnlySqlSources: readonly string[]
): boolean {
  const { uid, type } = query.datasource;
  const isMarked = SQL_SOURCE_TYPES.includes(type) && readOnlySqlSources.includes(uid);
  switch (query.origin) {
    case 'compiled':
      return query.relation === 'table' || query.relation === 'materialized view' || isMarked;
    case 'model':
      return READ_ONLY_TYPES.includes(type) || isMarked;
    default:
      return false;
  }
}

/** Grafana answered for the user and organization of the page, and the source is not in the list of read-only ones. */
export class SourceNotMarked extends ToolFailure {}

const parseSettings = tolerant(
  object<{ readOnlySqlSources: string[] }>({ readOnlySqlSources: arrayOf(nonEmptyString) })
);

/** Uids of the sources that the operator marked as read-only. One bad entry empties the list, so the user is asked. */
export function parseReadOnlySqlSources(jsonData: unknown): string[] {
  return parseSettings(jsonData)?.readOnlySqlSources ?? [];
}
