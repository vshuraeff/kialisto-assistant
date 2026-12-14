import { MATCHERS, STRING } from './promqlUnit';

// titles of the panels of query tools for when the model writes none. each falls back to the query itself

const STRINGS = new RegExp(STRING, 'g');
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
  return metrics.size > 0 ? [...metrics].join(', ') : query;
}

/** The first stream selector of a LogQL query without quotes: service_name=api, level=error. */
export function logqlTitle(query: string): string {
  const selector = new RegExp(MATCHERS.source).exec(query)?.[0] ?? '';
  const matchers = [...selector.matchAll(/([\w.]+)\s*(=~|!~|!=|=)\s*(?:"((?:[^"\\]|\\.)*)"|`([^`]*)`)/g)];
  return matchers.length > 0
    ? matchers.map(([, label, operator, quoted, raw]) => `${label}${operator}${quoted ?? raw}`).join(', ')
    : query;
}

/** "Traces: status=error" for a single condition in braces, and "Traces: all" for {}. */
export function traceqlTitle(query: string): string {
  const text = query.trim();
  const inside = /^\{([^{}]*)\}$/.exec(text)?.[1]?.trim();
  return `Traces: ${inside === undefined ? text : inside || 'all'}`;
}
