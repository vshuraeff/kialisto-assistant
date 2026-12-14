import { ToolFailure } from './request';
import { escapeHidden, findHidden } from './text';

const MAX_CHARS = 20_000;
const MAX_BLANKS = 60;
const MAX_EMPTY_LINES = 3;
const TAB_WIDTH = 8;
// the braille blank is no space for unicode, but nothing of it is visible
const BLANKS = /[\t\p{Zs}\u2800]+/gu;

/**
 * Refuses a text that a person cannot check in the approval card: what is seen there has to be all that runs. It says
 * nothing about what the text does.
 */
export function requireVisible(text: string): void {
  const problem = findInvisible(text);
  if (problem) {
    throw new ToolFailure(`The query was not accepted: ${problem} Write it again without that.`);
  }
}

/** Why a person cannot check the text, as the end of a sentence about it. */
export function findInvisible(text: string): string | undefined {
  if (text.length > MAX_CHARS) {
    return `it has ${text.length} characters, and the limit is ${MAX_CHARS}.`;
  }
  const hidden = findHidden(text.replace(/[\n\t]/g, ''));
  if (hidden) {
    return `it holds the invisible character ${escapeHidden(hidden)}.`;
  }
  if (
    Array.from(text.matchAll(BLANKS)).some(
      ([run]) => run.length + (run.split('\t').length - 1) * (TAB_WIDTH - 1) > MAX_BLANKS
    )
  ) {
    return `it holds more than ${MAX_BLANKS} blanks in a row.`;
  }
  if (`\n${text.replace(BLANKS, '')}\n`.includes('\n'.repeat(MAX_EMPTY_LINES + 2))) {
    return `it holds more than ${MAX_EMPTY_LINES} empty lines in a row.`;
  }
  return undefined;
}
