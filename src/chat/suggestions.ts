import type { Mention } from '../agent/session';
import { type Draft, mentionText, type SlashCommand } from './assistant';

/** The word in front of the caret that asks for a list. */
export interface Trigger {
  kind: 'mention' | 'command';
  query: string;
  /** Where the word starts, with its @ or slash. */
  start: number;
}

export interface Suggestion {
  key: string;
  label: string;
  detail: string;
  /** The draft after the user picks this entry. */
  draft: Draft;
  caret: number;
}

export const MAX_SUGGESTIONS = 8;

/** A command counts only at the start of the text, a mention at the start of any word. */
export function findTrigger(text: string, caret: number): Trigger | undefined {
  const before = text.slice(0, caret);
  const command = /^\/(\S*)$/.exec(before);
  if (command) {
    return { kind: 'command', query: command[1], start: 0 };
  }
  const mention = /(?:^|\s)@([^\s@]*)$/.exec(before);
  return mention ? { kind: 'mention', query: mention[1], start: caret - mention[1].length - 1 } : undefined;
}

export function suggestCommands(commands: SlashCommand[], trigger: Trigger, draft: Draft): Suggestion[] {
  const end = trigger.start + trigger.query.length + 1;
  return commands
    .filter(({ name }) => name.startsWith(trigger.query.toLowerCase()))
    .slice(0, MAX_SUGGESTIONS)
    .map(({ name, description, prompt }) => ({
      key: name,
      label: `/${name}`,
      detail: description,
      draft: { ...draft, text: prompt + draft.text.slice(end) },
      caret: prompt.length,
    }));
}

export function suggestMentions(found: Mention[], trigger: Trigger, draft: Draft): Suggestion[] {
  const before = draft.text.slice(0, trigger.start);
  const after = draft.text.slice(trigger.start + trigger.query.length + 1);
  return found.slice(0, MAX_SUGGESTIONS).map((mention) => {
    const start = `${before}${mentionText(mention)} `;
    return {
      key: [mention.kind, mention.datasourceUid, mention.dashboardUid, mention.id].join('|'),
      label: mention.label,
      // two data sources can have a metric with one name
      detail: [mention.kind, mention.datasourceUid].filter(Boolean).join(', '),
      draft: { text: start + after.trimStart(), mentions: [...draft.mentions, mention] },
      caret: start.length,
    };
  });
}
