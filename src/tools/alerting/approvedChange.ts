import { toolResult, type ApprovalPreview, type ToolContext, type ToolResult, type WriteTool } from '../../contracts';
import { findInvisible } from '../query/approvedText';
import { ToolFailure } from '../query/request';
import { ShownCards } from '../query/shownCards';
import { escapeHidden } from '../query/text';

/** One change, ready to be sent. Its request is fixed before the user sees the card, so the two cannot differ. */
interface PreparedChange {
  card: ApprovalPreview;
  /** Throws a ToolFailure when the object is no longer what the card showed, or may not be changed. */
  check(signal: AbortSignal): Promise<void>;
  /** Sends the one request that changes something. */
  send(context: ToolContext): Promise<ToolResult>;
}

/**
 * For the description of each of these tools. Without it a model asks in the chat for an approval that only the card
 * gives.
 */
export const DECIDED_IN_CARD =
  'Do not ask for a confirmation in the chat: the call shows a card, and the user decides there.';

interface Definition<Args extends object> extends Pick<
  WriteTool<Args>,
  'name' | 'description' | 'parameters' | 'dropsEmptyTexts'
> {
  /** Must not change anything. */
  prepare(args: Args, context: ToolContext): Promise<PreparedChange>;
}

/** A tool that sends nothing but the change of the card that the user approved in the same turn. */
export function approvedChange<Args extends object>({ prepare, ...tool }: Definition<Args>): WriteTool<Args> {
  const cards = new ShownCards<PreparedChange>();
  return {
    ...tool,
    effect: 'write',
    preview: async (args, context) => {
      cards.forget(context.signal);
      const change = await prepare(args, context);
      cards.keep(context.signal, args, change);
      const { changes, ...card } = change.card;
      return {
        ...card,
        changes: changes.map(({ setting, before, after }) => ({
          setting,
          before: showHidden(before),
          after: showHidden(after),
        })),
      };
    },
    execute: async (args, context) => {
      const change = cards.take(context.signal, args);
      const fail = (message: string) => toolResult(message, { maxChars: context.maxResultChars, isError: true });
      if (!change) {
        return fail('Nothing was changed: the user has not seen this change. Make the call again.');
      }
      try {
        await change.check(context.signal);
      } catch (error) {
        if (error instanceof ToolFailure) {
          return fail(`Nothing was changed. ${error.message}`);
        }
        throw error;
      }
      try {
        return await change.send(context);
      } catch (error) {
        // the loop records a rejected write as unknown, so that it is not repeated blindly
        if (error instanceof ToolFailure && !error.outcomeUnknown) {
          return fail(error.message);
        }
        throw error;
      }
    },
  };
}

/** Our own text has no hidden characters, but what is stored already can have them. Lines stay lines. */
function showHidden(text: string | null): string | null {
  return text === null ? null : text.replace(/[^\n\t]+/g, (part) => escapeHidden(part));
}

/** Refuses a text of the model that a person cannot check in the card. */
export function requireReadable(field: string, text: string): void {
  const problem = findInvisible(text);
  if (problem) {
    throw new ToolFailure(`${field} was not accepted: ${problem} Write it again without that.`);
  }
}

export function requireLine(field: string, text: string): void {
  requireReadable(field, text);
  if (/[\n\t]/.test(text)) {
    throw new ToolFailure(`${field} was not accepted: it has to be one line.`);
  }
}
