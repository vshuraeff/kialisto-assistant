import type { AssistantTool } from '../../contracts';
import { defaultDashboardServer, type DashboardServer } from './access';
import { pageChanges, type ChangeMemory } from './changeMemory';
import { createOpenPage, type OpenPage } from './openPage';
import { createReadTools } from './readTools';
import { defaultQueryRuntime, type QueryRuntime, type SqlMarks } from './runQueries';
import { createWriteTools } from './writeTools';

export interface DashboardToolDependencies extends SqlMarks {
  server?: DashboardServer;
  runtime?: QueryRuntime;
  page?: OpenPage;
  /** What an undo needs. Shared by all conversations of the page. */
  changes?: ChangeMemory;
}

export function createDashboardTools({
  readOnlySqlSources,
  confirmUnseen,
  server = defaultDashboardServer,
  runtime = defaultQueryRuntime,
  page = createOpenPage(),
  changes = pageChanges,
}: DashboardToolDependencies): { tools: AssistantTool[] } {
  const marked = () => {
    try {
      return readOnlySqlSources();
    } catch {
      // the same as no mark, so nothing of the model runs
      return [];
    }
  };
  const dependencies = { readOnlySqlSources: marked, confirmUnseen, server, runtime, page, changes };
  const tools: AssistantTool[] = [...createReadTools(dependencies), ...createWriteTools(dependencies)];
  // no optional parameter of these tools clears a value with an empty text. inside of edits and dashboard it stays
  return { tools: tools.map((tool) => ({ ...tool, dropsEmptyTexts: true })) };
}
