import { createAlertingTools, defaultAlertingClient, type AlertingClient } from '../tools/alerting';
import { createDashboardTools } from '../tools/dashboard';
import {
  createQueryTools,
  readReadOnlySqlSources,
  SQL_SOURCE_TYPES,
  ToolFailure,
  type SqlMarkPolicy,
} from '../tools/query';
import { inTime } from './inTime';
import type { AssistantSource } from './source';
import { confirmCurrentSqlMark, MARK_READ_MS, UNCONFIRMED_MARK } from './sqlMark';

/**
 * Every tool that can run SQL of the model, for one session: they share the marks that it reads at the start of a turn,
 * which hold for this turn only.
 */
export function createQuerySource(grafana: AlertingClient = defaultAlertingClient): AssistantSource & SqlMarkPolicy {
  /**
   * Uids of the sources on which SQL of the model runs without a question. The user of the page comes from its boot data,
   * which stays the same until the page is loaded again; confirmUnseen asks Grafana for the user of the session.
   */
  let marks: string[] | undefined;
  let unreadable = false;
  let reads = 0;
  const policy: SqlMarkPolicy = {
    readOnlySqlSources: () => marks ?? [],
    async confirmUnseen(source, signal) {
      const snapshot = marks;
      try {
        if (snapshot?.includes(source.uid)) {
          await confirmCurrentSqlMark(source, signal, grafana);
          if (marks === snapshot && !signal.aborted) {
            return;
          }
        }
        throw new ToolFailure(UNCONFIRMED_MARK);
      } catch (error) {
        if (marks === snapshot) {
          marks = undefined;
        }
        throw error;
      }
    },
  };
  const { tools: queryTools, runsWithoutApproval } = createQueryTools({ ...policy, grafana });
  // the objects themselves, because a write tool remembers its card. more tools that need the marks go here
  const tools = [
    ...queryTools,
    ...createAlertingTools({ ...policy, client: grafana }),
    ...createDashboardTools({ ...policy }).tools,
  ];

  return {
    ...policy,
    async refresh(signal) {
      const read = ++reads;
      // a mark of an earlier turn can be gone by now
      marks = undefined;
      const next = await inTime(readReadOnlySqlSources(grafana, signal), MARK_READ_MS).catch(() => undefined);
      if (read === reads && !signal.aborted) {
        marks = next;
        unreadable = next === undefined;
      }
    },
    tools: () => tools,
    runsWithoutApproval,
    problem: () =>
      unreadable && grafana.listDataSources().some(({ type }) => SQL_SOURCE_TYPES.includes(type))
        ? 'The list of read-only SQL sources could not be read, so the assistant asks before every SQL query that it writes.'
        : undefined,
  };
}
