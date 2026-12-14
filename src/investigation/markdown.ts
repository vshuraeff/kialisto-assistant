import { Lexer, marked, type Token } from 'marked';
import { markedTokens } from '../chat/markdown';
import { pageHostname, redactAddresses } from './addresses';

interface CitedText {
  text: string;
  sources: readonly number[];
}

interface InvestigationMarkdownReport {
  complete: boolean;
  hypotheses: ReadonlyArray<{
    number: number;
    text: string;
    status: string;
    observations?: ReadonlyArray<CitedText & { relation: 'supports' | 'refutes' }>;
  }>;
  statements: readonly CitedText[];
  removedEvidence?: ReadonlySet<number>;
}

/** Exports the report prose and local evidence numbers. Address-shaped text is withheld, including public addresses. */
export function exportInvestigationMarkdown({
  complete,
  hypotheses,
  statements,
  removedEvidence,
}: InvestigationMarkdownReport): string {
  const hostname = pageHostname();
  const cited = ({ text, sources }: CitedText, indent: number) => {
    const citations = sources
      .filter((source) => Number.isSafeInteger(source) && source > 0)
      .map((source) => (removedEvidence?.has(source) ? `${source} removed result` : source));
    return `${exportText(text, hostname, indent)}${citations.length ? ` [${citations.join(', ')}]` : ''}`;
  };

  return [
    '# Investigation report',
    '',
    complete ? 'Status: Complete' : 'Status: Incomplete',
    '',
    '## Hypotheses',
    '',
    ...hypotheses.flatMap(({ number, text, status, observations = [] }) => [
      `- Hypothesis ${number}: ${exportText(text, hostname, 2)} (${exportText(status, hostname, 2)})`,
      ...observations.map(
        (observation) => `  - ${observation.relation === 'supports' ? 'Supports' : 'Refutes'}: ${cited(observation, 4)}`
      ),
    ]),
    '',
    '## Findings',
    '',
    ...statements.map((statement) => `- ${cited(statement, 2)}`),
    '',
  ].join('\n');
}

function exportText(text: string, hostname: string | undefined, indent: number) {
  const normalized = text
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replaceAll('\t', ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, (char) => (char === '\n' ? char : ''));
  const prose = redactAddresses(withoutDestinations(normalized), hostname).trim();
  // use hard line breaks inside the fixed list items and escape model-controlled markdown syntax
  return (prose || '—')
    .split('\n')
    .map((line) => line.trim().replace(/[\\`*_{}\[\]<>()#+.!|&=~\-]/g, '\\$&'))
    .join(`  \n${' '.repeat(indent)}`);
}

function withoutDestinations(text: string) {
  const lexer = new Lexer({ gfm: true });
  // definitions are block tokens and must be registered before their references are read
  const blocks = lexer.blockTokens(text);
  let prose = text;
  marked.walkTokens(blocks, (token) => {
    if (token.type === 'def') {
      prose = prose.replace(token.raw, '');
    }
  });
  return inlineProse(lexer.inlineTokens(prose));
}

function inlineProse(tokens: Token[]): string {
  return markedTokens(tokens)
    .map((token) => {
      switch (token.type) {
        case 'link':
        case 'image':
          return inlineProse(token.tokens);
        case 'strong':
        case 'em':
        case 'del':
          return token.raw.replace(token.text, () => inlineProse(token.tokens));
        default:
          return token.raw;
      }
    })
    .join('');
}
