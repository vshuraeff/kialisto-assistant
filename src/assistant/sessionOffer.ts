import type { SessionDependencies } from '../agent';
import { askUserTool } from '../agent/askUser';
import { isActionName } from '../investigation/actions';
import type { createInvestigation } from '../investigation/source';
import type { SourceView } from './registry';

type Investigation = ReturnType<typeof createInvestigation>;

/**
 * What one session offers the model, read anew at each turn: ask_user, the tools of the sources without the actions of
 * an investigation, which the investigation itself gives, and the instructions of both. The lab evaluation builds its
 * requests with it too, so that it sends what the chat sends.
 */
export function sessionOffer(
  view: SourceView,
  investigation: Investigation,
  contextTokens: () => number
): Pick<SessionDependencies, 'tools' | 'instructions' | 'approvalPolicy'> {
  let offer = view.collect(contextTokens());
  return {
    tools() {
      offer = view.collect(contextTokens());
      return [
        askUserTool,
        ...offer.tools.filter(({ name }) => !isActionName(name) && name !== askUserTool.name),
        ...investigation.tools(),
      ];
    },
    instructions: () => [offer.instructions, investigation.instructions()].filter(Boolean).join('\n\n'),
    approvalPolicy: (tool, args) => offer.approvalPolicy(tool, args),
  };
}
