/** Characters that change or hide what a reader sees: control, direction, zero-width, unusual blanks. Not \n. */
const HIDDEN = '(?![\\n ])[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Z}\\p{Default_Ignorable_Code_Point}\\u2800]';
const EACH_HIDDEN = new RegExp(HIDDEN, 'gu');
const BACKSLASHES_OR_HIDDEN = new RegExp(`\\\\+|${HIDDEN}`, 'gu');
const STARTS_LIKE_ESCAPE = new RegExp(`^(?:u|${HIDDEN})`, 'u');

function escaped(character: string): string {
  return Array.from(
    { length: character.length },
    (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`
  ).join('');
}

/** For text that is JSON already. The result is JSON with the same meaning. */
export function escapeJson(json: string): string {
  return json.replace(EACH_HIDDEN, escaped);
}

/**
 * For text that a person reads: only line breaks stay. Backslashes before such a character or before the letter u are
 * doubled, so a hidden character and its escape written out never look the same.
 */
export function visibleText(text: string): string {
  return text.replace(BACKSLASHES_OR_HIDDEN, (found: string, offset: number) => {
    if (!found.startsWith('\\')) {
      return escaped(found);
    }
    const end = offset + found.length;
    return STARTS_LIKE_ESCAPE.test(text.slice(end, end + 2)) ? found + found : found;
  });
}

/** One JSON string. Nothing in it can end the string, start a line or look like a field of our own output. */
export function quoted(text: string, maxChars = Infinity): string {
  const rest = text.length - maxChars;
  return escapeJson(JSON.stringify(rest > 0 ? `${text.slice(0, maxChars)}... (+${rest} characters)` : text));
}

export function jsonText(value: unknown): string {
  return escapeJson(JSON.stringify(value));
}
