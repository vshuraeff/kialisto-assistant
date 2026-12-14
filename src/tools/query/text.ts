import { boundText } from '../../contracts';

export type BoundedText = ReturnType<typeof boundText>;

const MAX_TEXT = 300;

/** Characters that change or hide what a reader sees: control, direction, zero-width and other invisible ones. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

export function findHidden(text: string): string | undefined {
  return HIDDEN.exec(text)?.[0];
}

/**
 * Text of a data source as one JSON string. Nothing in it can end the string, start a new line or look like a field
 * of our own output.
 */
export function quoted(text: string, maxChars = MAX_TEXT): string {
  const rest = text.length - maxChars;
  const shown = rest > 0 ? `${text.slice(0, maxChars)}... (+${rest} characters)` : text;
  return escapeHidden(JSON.stringify(shown));
}

/** A name that the model sends back later: a shortened one would be of no use. */
export function quotedName(name: string): string {
  return quoted(name, Infinity);
}

/** JSON has an escape for a control character, but not for the other hidden ones. */
export function escapeHidden(text: string): string {
  return text.replace(new RegExp(HIDDEN, 'gu'), (character) =>
    Array.from(
      { length: character.length },
      (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`
    ).join('')
  );
}

/**
 * Writes text of a data source into one result and remembers whether something was left out. `quoted` alone is for
 * messages and for text that cannot be too long.
 */
export class SourceText {
  constructor(public truncated = false) {}

  quoted(text: string, maxChars = MAX_TEXT): string {
    this.truncated ||= text.length > maxChars;
    return quoted(text, maxChars);
  }

  /** An object or a list as JSON, or as the start of its JSON in one string when it is long. */
  json(value: unknown): string {
    const json = escapeHidden(JSON.stringify(value));
    return json.length > MAX_TEXT ? this.quoted(json) : json;
  }

  /** Names that need no quotes stay bare, because a model copies them into a query. */
  name(name: string): string {
    return /^[a-zA-Z_][\w.:/-]{0,199}$/.test(name) ? name : this.quoted(name);
  }

  /** `{job="api", env="lab"}` */
  labels(labels: Record<string, unknown>): string {
    const pairs = Object.entries(labels).map(([name, value]) => `${this.name(name)}=${this.quoted(String(value))}`);
    return `{${pairs.join(', ')}}`;
  }

  /** The finished text, marked as truncated also when only a piece of a line is missing. */
  finish({ text, truncated }: BoundedText): BoundedText {
    return { text, truncated: truncated || this.truncated };
  }
}

/** A line takes at least three characters, so the rest of a huge answer cannot fit and is not worth writing. */
export function canFit<T>(items: T[], maxChars: number): T[] {
  return items.slice(0, Math.ceil(maxChars / 3));
}

/**
 * Joins lines up to `maxChars` and leaves out whole items from the end. `leftOut` says what is missing; it stands
 * before the items, because a later cut of the conversation takes the end.
 */
export function fitLines(
  head: string[],
  items: string[],
  maxChars: number,
  leftOut: (shown: number) => string
): BoundedText {
  const all = [...head, ...items].join('\n');
  if (all.length <= maxChars) {
    return { text: all, truncated: false };
  }
  // the numbers in the real line can have a few more digits
  let room = maxChars - [...head, leftOut(items.length)].join('\n').length - 8;
  let shown = 0;
  while (shown < items.length && items[shown].length + 1 <= room) {
    room -= items[shown].length + 1;
    shown++;
  }
  // half of one long line says more than nothing
  const cut = room - 50;
  const start =
    shown === 0 && cut > 50
      ? [`${items[0].slice(0, cut)} [line cut here, ${items[0].length - cut} characters left out]`]
      : [];
  const text = [...head, leftOut(shown), ...items.slice(0, shown), ...start].join('\n');
  return { text: boundText(text, maxChars).text, truncated: true };
}
