import type { DataSource, GrafanaClient } from './grafana';
import { SQL_SOURCE_TYPES } from './policy';
import { ToolFailure } from './request';
import { quoted, quotedName } from './text';

/** The only type whose tables can be read with structured reads. */
export const POSTGRES = 'grafana-postgresql-datasource';

const TOOLS_OF_TYPE = new Map<string, string[]>([
  ['prometheus', ['find_metrics', 'list_labels', 'query_prometheus']],
  ['loki', ['list_labels', 'list_log_streams', 'query_loki']],
  ['tempo', ['list_labels', 'query_tempo']],
  ...SQL_SOURCE_TYPES.map((type): [string, string[]] => [
    type,
    type === POSTGRES ? ['list_sql_tables', 'read_sql_table', 'run_sql'] : ['run_sql'],
  ]),
]);

export function toolsOfType(type: string): string[] {
  return TOOLS_OF_TYPE.get(type) ?? ['run_datasource_query'];
}

/** `type` is a part of the type name, so "postgres" finds grafana-postgresql-datasource. */
export function listDataSources(grafana: GrafanaClient, type = ''): DataSource[] {
  return grafana.listDataSources().filter((source) => source.type.toLowerCase().includes(type.trim().toLowerCase()));
}

/** Finds the source by its uid, else by its exact name when only one has it. The type comes from the list of the page. */
export function findDataSource(grafana: GrafanaClient, uidOrName: string): DataSource {
  const sources = grafana.listDataSources();
  const byName = sources.filter(({ name }) => name === uidOrName);
  const found = sources.find(({ uid }) => uid === uidOrName) ?? (byName.length === 1 ? byName[0] : undefined);
  if (found) {
    return found;
  }
  const reason = byName.length > 1 ? 'Several data sources have the name' : 'There is no data source with the uid';
  throw new ToolFailure(`${reason} ${quoted(uidOrName, 100)}. Call list_datasources and send a uid from its answer.`);
}

/** The source of a tool that works on its own types only. */
export function findSourceFor(grafana: GrafanaClient, uidOrName: string, tool: string): DataSource {
  const source = findDataSource(grafana, uidOrName);
  const fitting = toolsOfType(source.type);
  if (!fitting.includes(tool)) {
    throw new ToolFailure(
      `${tool} does not work on ${describeSource(source)}. The tools for this data source: ${fitting.join(', ')}.`
    );
  }
  return source;
}

export function describeSource({ uid, name, type }: DataSource): string {
  return `data source ${quotedName(name)} (type ${quotedName(type)}, uid ${quotedName(uid)})`;
}
