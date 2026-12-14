import type { UnsavedConversation } from '../chat/assistant';
import type { ErrorBody } from '../contracts';

const UNKNOWN_USER = 'History is off because Grafana could not confirm who you are.';

export function titleOf({ title }: { title: string }) {
  return title.trim() || 'Untitled conversation';
}

/** For the open conversation. */
export function explainUnsaved({ code, message }: ErrorBody) {
  switch (code) {
    case 'identity_missing':
      return `${UNKNOWN_USER} You can keep chatting, but nothing is saved.`;
    case 'version_conflict':
      return 'This conversation was changed in another window. New messages here are not saved. Open it again from the list to continue it.';
    case 'not_found':
      return 'This conversation was archived in another window. New messages here are not saved.';
    default:
      return `This conversation is not saved: ${message}`;
  }
}

/** For a conversation that the user left. */
export function explainLeftUnsaved({ title, problem }: UnsavedConversation) {
  const name = `"${titleOf({ title })}" is not saved`;
  switch (problem?.code) {
    case undefined:
      return `${name}.`;
    case 'version_conflict':
      return `${name}: it was changed in another window. Try again saves it as a new conversation.`;
    case 'not_found':
      return `${name}: it was archived in another window. Try again saves it as a new conversation.`;
    default:
      return `${name}: ${problem?.message}`;
  }
}

/** For the list of conversations. */
export function explainHistoryOff(problem: ErrorBody | undefined) {
  if (problem?.code === 'identity_missing') {
    return `${UNKNOWN_USER} You can keep chatting.`;
  }
  return `History is off${problem ? `: ${problem.message}` : '.'} You can keep chatting, but nothing is saved.`;
}
