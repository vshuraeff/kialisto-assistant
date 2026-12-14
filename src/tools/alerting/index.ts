import type { AssistantTool } from '../../contracts';
import type { SqlMarkPolicy } from '../query/policy';
import { defaultAlertingClient, type AlertingClient } from './client';
import { createAlertingReadTools } from './readTools';
import { createRuleTools } from './ruleTools';
import { createSilenceTools } from './silenceTools';

export { defaultAlertingClient, type AlertingClient };

export interface AlertingToolDependencies extends SqlMarkPolicy {
  client?: AlertingClient;
}

/** Register the tools as they are: a write tool remembers the card that it made for a turn. */
export function createAlertingTools({
  client = defaultAlertingClient,
  ...marks
}: AlertingToolDependencies): AssistantTool[] {
  return [...createAlertingReadTools(client), ...createRuleTools(client, marks), ...createSilenceTools(client)];
}
