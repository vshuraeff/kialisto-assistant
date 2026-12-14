/** Units of Grafana: bytes, bytes per second, seconds, and a ratio that is shown in percent. */
export type PromqlUnit = 'bytes' | 'binBps' | 's' | 'percentunit';

interface Measure {
  unit: PromqlUnit;
  /** The values count observations, and only a quantile of the buckets has the unit. */
  isBucket: boolean;
}

const UNITS = new Map<string, PromqlUnit>([
  ['bytes', 'bytes'],
  ['seconds', 's'],
  ['ratio', 'percentunit'],
]);

const MAX_CHARS = 2000;

/** A text in quotes of PromQL and LogQL. */
export const STRING = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\`[^\`]*\``;
/** The label matchers in braces. */
export const MATCHERS = new RegExp(String.raw`\{(?:[^{}"'\`]|${STRING})*\}`, 'g');
const NUMBER = String.raw`\s*\d*\.?\d+\s*,`;
const GROUPING = String.raw`(?:(?:by|without)\s*\([\w\s,]*\)\s*)?`;
const SERIES = String.raw`\s*(\w+)\s*\[[^\[\]:]+\]\s*`;

const AGGREGATION = new RegExp(
  String.raw`^(?:(?:sum|avg|min|max)\s*${GROUPING}\(|(?:topk|quantile)\s*${GROUPING}\(${NUMBER})(.*?)\)\s*${GROUPING}$`,
  's'
);
const HISTOGRAM_QUANTILE = new RegExp(String.raw`^histogram_quantile\s*\(${NUMBER}(.*)\)$`, 's');
// the others count, tell a time or give a square
const OVER_TIME = new RegExp(
  String.raw`^(?:(?:avg|min|max|sum|last)_over_time\s*\(|quantile_over_time\s*\(${NUMBER})${SERIES}\)$`
);
const RATE = new RegExp(String.raw`^(rate|irate|increase)\s*\(${SERIES}\)$`);

/**
 * The unit of the values of a PromQL query, when the name of its metric and every function around it leave no doubt. A
 * wrong unit is worse than none, so everything that is not listed here has none.
 */
export function findPromqlUnit(query: string): PromqlUnit | undefined {
  if (query.length > MAX_CHARS) {
    return undefined;
  }
  // the labels can hold any text, and they do not change the unit
  const measure = measureOf(query.replace(MATCHERS, ' '));
  return measure?.isBucket ? undefined : measure?.unit;
}

/** Takes off one function after the other. A rest that is not one whole expression fits no pattern. */
function measureOf(text: string): Measure | undefined {
  const expression = text.trim();
  const aggregated = AGGREGATION.exec(expression)?.[1];
  if (aggregated !== undefined) {
    return measureOf(aggregated);
  }
  const buckets = HISTOGRAM_QUANTILE.exec(expression)?.[1];
  if (buckets !== undefined) {
    const measure = measureOf(buckets);
    return measure?.isBucket ? { ...measure, isBucket: false } : undefined;
  }
  const [, rate, counter] = RATE.exec(expression) ?? [];
  if (rate) {
    const measure = measureOfMetric(counter);
    if (measure?.isBucket) {
      return measure;
    }
    return measure?.unit === 'bytes' && rate !== 'increase' ? { unit: 'binBps', isBucket: false } : undefined;
  }
  return measureOfMetric(OVER_TIME.exec(expression)?.[1] ?? expression);
}

function measureOfMetric(name: string): Measure | undefined {
  // _count is a number of observations. a moment in seconds since 1970 would show as 56 years
  const [, word, suffix] =
    /^(?!(?:\w*_)?time(?:stamp)?_seconds)\w*?(?<![^\W_])(bytes|seconds|ratio)(?:_(total|sum|bucket))?$/.exec(name) ??
    [];
  const unit = UNITS.get(word);
  return unit && { unit, isBucket: suffix === 'bucket' };
}
