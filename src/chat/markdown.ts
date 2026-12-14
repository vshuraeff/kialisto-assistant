import { Lexer, type MarkedToken, type Token } from 'marked';

// the lexer needs quadratic time for some inputs, and a tool result can hold text that an attacker wrote
const MAX_CHARS = 50_000;
const MAX_INLINE_CHARS = 5_000;
const DEEP_QUOTE = /^(?:[ \t]*>){50}/m;

/** Gives undefined when the text is too long or too deeply nested to format. Show it as plain text then. */
export function parseMarkdown(text: string, streaming: boolean): MarkedToken[] | undefined {
  if (text.length > MAX_CHARS || DEEP_QUOTE.test(text)) {
    return undefined;
  }
  try {
    if (!streaming) {
      return lex(text);
    }
    const settled = withoutPartialMarker(text);
    const tokens = lex(settled);
    const tableStart = tokens.at(-1)?.type === 'paragraph' ? settled.search(PARTIAL_TABLE) : -1;
    return tableStart < 0 ? tokens : lex(settled.slice(0, tableStart));
  } catch {
    // nesting in other forms can still overflow the stack of the lexer
    return undefined;
  }
}

function lex(text: string) {
  // own options, because other code in the page can change the defaults of marked
  const lexer = new Lexer({ gfm: true, breaks: true });
  lexer.blockTokens(text.replace(/\r\n?/g, '\n'), lexer.tokens);
  for (const { src, tokens } of lexer.inlineQueue) {
    if (src.length > MAX_INLINE_CHARS) {
      tokens.push({ type: 'text', raw: src, text: src });
    } else {
      lexer.inlineTokens(src, tokens);
    }
  }
  return markedTokens(lexer.tokens);
}

/** Without extensions the lexer makes only the token types that marked declares. */
export function markedTokens(tokens: Token[]) {
  return tokens as MarkedToken[];
}

// a last line of markers alone is still open: "-" would turn the paragraph above into a heading until the list item comes
const LONE_MARKER = /^[ \t>]*(?:[-=*+_#~`]+|\d{1,9}[.)]?)[ \t]*$/;
const OPENING_FENCE = /^[ \t>]*(?:`{3}|~{3})[^`]*$/;
// a header row is a paragraph until its delimiter row is complete
const PARTIAL_TABLE = /(?<![^\n])[ \t>]*\|[^\n]*(?:\n[ \t>|:-]*)?$/;

function withoutPartialMarker(text: string) {
  const lineStart = text.lastIndexOf('\n') + 1;
  const line = text.slice(lineStart);
  return LONE_MARKER.test(line) || OPENING_FENCE.test(line) ? text.slice(0, lineStart) : text;
}
