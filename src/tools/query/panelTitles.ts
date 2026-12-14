import { MATCHERS, STRING } from './promqlUnit';
import { logShape } from './queryShape';

const STRINGS = new RegExp(STRING, 'g');
const STRING_OR_SPACE = new RegExp(`${STRING}|\\s+`, 'g');
const STRING_OR_SELECTOR = new RegExp(`${STRING}|${MATCHERS.source}`, 'g');
const PUNCTUATION = /[{}()[\],=~!<>|&+*/%^@-]/;

/** Ignore formatting around operators and delimiters, but preserve spaces inside quoted values. */
function normalized(value: string): string {
  return value.trim().replace(STRING_OR_SPACE, (part: string, index: number, input: string) => {
    if (part.trim()) {
      return JSON.stringify(part.slice(1, -1));
    }
    return PUNCTUATION.test(input[index - 1]) || PUNCTUATION.test(input[index + part.length]) ? '' : ' ';
  });
}

function isLabelMatcher(part: string): boolean {
  return /^[.\w:]+\s*(?:=~?|!~|!=)\s*[^=\s{}][^\s{}]*$/.test(part.trim());
}

function copiesSelector(candidate: string, source: string): boolean {
  for (const { 0: token, index } of source.matchAll(STRING_OR_SELECTOR)) {
    if (!token.startsWith('{') || !token.slice(1, -1).replace(STRINGS, '""').split(',').some(isLabelMatcher)) {
      continue;
    }
    // the same text can occur in a quoted value elsewhere in the query
    const start = source.lastIndexOf(candidate, index);
    if (start >= 0 && start + candidate.length >= index + token.length) {
      return true;
    }
  }
  return false;
}

export function queryTitle(title: string | undefined, query: string, fallback: string): string {
  const text = title?.trim();
  if (!text) {
    return fallback;
  }
  const candidate = normalized(text);
  const source = normalized(query);
  if (source.includes(candidate) && (candidate.length >= 0.6 * source.length || copiesSelector(candidate, source))) {
    return fallback;
  }
  // the model can also give just the label matchers, with different quoting or values
  const bare = text.replace(STRINGS, '""');
  const labels = /^\{([^{}]*)\}$/.exec(bare)?.[1] ?? bare;
  return labels.split(',').every(isLabelMatcher) ? fallback : text;
}

/** Words of PromQL that read like a metric name. */
const PROMQL_WORDS = new Set(['bool', 'offset', 'and', 'or', 'unless', 'inf', 'nan']);

/** The metric names of a PromQL query: http_requests_total, up. */
export function promqlTitle(query: string): string {
  const bare = query
    .replace(MATCHERS, ' ')
    .replace(STRINGS, ' ')
    .replace(/#.*$/gm, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\b(?:by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)/g, ' ');
  // a name that a bracket follows is a function, and one after a digit is a part of a number or duration
  const names = bare.match(/(?<![\w:.])[a-zA-Z_:][\w:]*(?![\w:])(?!\s*\()/g) ?? [];
  const metrics = new Set(names.filter((name) => !PROMQL_WORDS.has(name.toLowerCase())));
  return metrics.size > 0 ? [...metrics].join(', ') : 'Prometheus metrics';
}

const LABEL_MATCHER = new RegExp(String.raw`([\w.]+)\s*(=~|!~|!=|=)\s*(${STRING})`, 'g');

export function logqlTitle(query: string): string {
  const { selector = '', aggregation } = logShape(query);
  const subject = aggregation === 'count_over_time' ? 'Log count' : aggregation === 'rate' ? 'Log rate' : 'Logs';
  for (const [, label, operator, value] of selector.matchAll(LABEL_MATCHER)) {
    const service = value.slice(1, -1);
    if (operator === '=' && ['service_name', 'service', 'app', 'job'].includes(label) && /^[\w./:-]+$/.test(service)) {
      return `${subject} for ${service}`;
    }
  }
  return subject;
}

export function traceqlTitle(query: string): string {
  if (/^\s*\{\s*\}\s*$/.test(query)) {
    return 'All traces';
  }
  // only simple conjunctions are conclusive. ignore operators and status text inside strings.
  const spans = query.replace(STRINGS, '""').split(/(?<=\})\s*&&\s*(?=\{)/);
  const requiresError = spans.every((span) => {
    const inside = /^\{([^{}]*)\}$/.exec(span.trim())?.[1];
    const conditions = inside?.split('&&').map((condition) => condition.trim()) ?? [];
    return (
      conditions.every((condition) => /^[\w.:]+\s*(?:=~?|!=|!~|[<>]=?)\s*(?:""|[\w.:-]+)$/.test(condition)) &&
      conditions.some((condition) => /^status\s*=\s*error$/.test(condition))
    );
  });
  return requiresError ? 'Traces with errors' : 'Matching traces';
}
