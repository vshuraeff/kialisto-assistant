import { PLUGIN_ID } from '../../constants';
import { isObject } from '../../contracts/parse';
import { defaultGrafanaClient, type GrafanaClient } from './grafana';
import { parseReadOnlySqlSources, type SqlMarkPolicy } from './policy';
import { createReadTools } from './readTools';
import { getJson, ToolFailure } from './request';
import { createSqlTools } from './sqlTools';
import { createWriteTools, type QueryTools } from './writeTools';

export { findMetricNames, listLabels, listLabelValues, listLogStreams, listTables, searchMetrics } from './discovery';
export type { Metric, Names, SqlTable } from './discovery';
export { describeFrames } from './frames';
export { findCompiledRead } from './compiledReads';
export type { RelationKind } from './sqlCatalog';
export { defaultGrafanaClient, GrafanaError, type DataSource, type GrafanaClient } from './grafana';
export * from './policy';
export { getJson, runQueries, ToolFailure, type QueryAnswer } from './request';
export { findDataSource, listDataSources } from './sources';
export type { QueryTools };
export { resolveTimeRange, type ResolvedRange } from './timeRange';

export interface QueryToolDependencies extends SqlMarkPolicy {
  grafana?: GrafanaClient;
}

export function createQueryTools({
  readOnlySqlSources,
  confirmUnseen,
  grafana = defaultGrafanaClient,
}: QueryToolDependencies): QueryTools {
  const marked = () => {
    try {
      return readOnlySqlSources();
    } catch {
      // the same as no mark, so the user is asked
      return [];
    }
  };
  const policy = { readOnlySqlSources: marked, confirmUnseen };
  const { tools, runsWithoutApproval } = createWriteTools(grafana, policy);
  const all = [...createReadTools(grafana), ...createSqlTools(grafana, policy), ...tools];
  // set on the objects themselves, because runsWithoutApproval knows its tool by identity
  all.forEach((tool) => {
    tool.dropsEmptyTexts = true;
  });
  return { tools: all, runsWithoutApproval };
}

/** The sources marked in the settings of this plugin. Rejects when they cannot be read, and then every query has to ask. */
export async function readReadOnlySqlSources(grafana: GrafanaClient, signal: AbortSignal): Promise<string[]> {
  const settings = await getJson(grafana, `/api/plugins/${PLUGIN_ID}/settings`, signal);
  if (!isObject(settings)) {
    throw new ToolFailure('The settings of the plugin could not be read.');
  }
  return parseReadOnlySqlSources(settings.jsonData);
}
