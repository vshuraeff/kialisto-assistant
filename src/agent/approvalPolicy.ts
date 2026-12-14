import type { AssistantTool } from '../contracts';

/**
 * Returns true when the call runs without asking the user. It is the only place that decides this, for reads too, so
 * a policy with exceptions starts from `defaultApprovalPolicy`. `args` were validated against the schema of the tool.
 */
export type ApprovalPolicy = (tool: AssistantTool, args: object) => boolean;

export const defaultApprovalPolicy: ApprovalPolicy = (tool) => tool.effect === 'read';
