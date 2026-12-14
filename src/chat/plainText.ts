/**
 * Makes characters visible that change how text reads without showing themselves, such as a right-to-left override.
 * For text the user decides on: what the card shows must be what runs.
 */
export function revealHidden(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char === '\n' || char === '\t' ? char : `\\u{${char.codePointAt(0)?.toString(16)}}`
  );
}
