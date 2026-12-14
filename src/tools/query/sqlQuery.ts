import type { PanelQuery } from '../../contracts';
import type { DataSource } from './grafana';

/** The query object of the three SQL data sources of Grafana. The text goes out as it is. */
export function sqlQuery({ uid, type }: DataSource, sql: string): PanelQuery {
  return { refId: 'A', datasource: { uid, type }, rawSql: sql, rawQuery: true, editorMode: 'code', format: 'table' };
}
