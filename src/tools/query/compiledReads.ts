import { canonicalJson } from '../../agent/schema';
import { viewer } from '../../assistant/viewer';
import type { PanelQuery } from '../../contracts';
import type { ResolvedRange } from './timeRange';

/**
 * Asks the data source and its catalog again what the tool asked before it ran the statement. True when the answers
 * would let the tool run it again without the mark and without approval.
 */
export type CompiledReadCheck = (signal: AbortSignal) => Promise<boolean>;

/**
 * Panels whose statement read_sql_table compiled and ran without an approval on this page, with the check that a panel
 * runs before it sends the statement again. Only that tool adds to it, and only memory holds it: a conversation that
 * comes back from storage brings nothing, so its SQL needs the read-only mark again.
 */
const compiledReads = new Map<string, CompiledReadCheck>();

/** Grafana puts values of variables in place of these before a panel sends its query, so it would not send what ran. */
const PLACEHOLDER = /\$|\[\[/;

/** The user, organization and role of the page, and every field of every query. */
function keyOf(queries: readonly PanelQuery[], { fromMs, toMs }: ResolvedRange): string | undefined {
  const page = viewer();
  return page && canonicalJson([page.key, queries, fromMs, toMs]);
}

/**
 * Called by the tool after the policy let the read run without the mark and without approval. False when a panel could
 * not send the statement as it ran, and so must not show it.
 */
export function rememberCompiledRead(query: PanelQuery, range: ResolvedRange, check: CompiledReadCheck): boolean {
  if (PLACEHOLDER.test(JSON.stringify(query))) {
    return false;
  }
  const key = keyOf([query], range);
  if (key !== undefined) {
    compiledReads.set(key, check);
  }
  return true;
}

/** Only for the very queries and range that the tool remembered, on a page of the same user and organization. */
export function findCompiledRead(queries: readonly PanelQuery[], range: ResolvedRange): CompiledReadCheck | undefined {
  const key = keyOf(queries, range);
  return key === undefined ? undefined : compiledReads.get(key);
}
