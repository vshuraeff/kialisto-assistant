import { ToolFailure } from '../query/request';
import { quoted, quotedName } from '../query/text';
import { requireLine } from './approvedChange';

/** One condition of a silence, as Grafana stores it. */
export interface Matcher {
  name: string;
  value: string;
  isRegex: boolean;
  isEqual: boolean;
}

/** The label that names the rule of an alert. */
export const RULE_UID_LABEL = '__alert_rule_uid__';

export const ruleMatcher = (uid: string): Matcher => ({
  name: RULE_UID_LABEL,
  value: uid,
  isRegex: false,
  isEqual: true,
});

const OPERATORS: Array<[operator: string, kind: Pick<Matcher, 'isEqual' | 'isRegex'>]> = [
  ['=~', { isEqual: true, isRegex: true }],
  ['!~', { isEqual: false, isRegex: true }],
  ['!=', { isEqual: false, isRegex: false }],
  ['=', { isEqual: true, isRegex: false }],
];

/** Reads `severity=critical`, `env!=prod`, `job=~"api|web"`. */
export function parseMatcher(text: string): Matcher {
  requireLine('A matcher', text);
  const [, name, operator, value] = /^\s*([^=!~"{},]+?)\s*(=~|!~|!=|=)\s*(.*?)\s*$/.exec(text) ?? [];
  const kind = OPERATORS.find(([known]) => known === operator)?.[1];
  if (!kind) {
    throw new ToolFailure(
      `This is not a matcher: ${quoted(text, 100)}. Write one label in each, such as severity=critical, env!=prod or job=~"api|web".`
    );
  }
  return { name, value: unquote(value), ...kind };
}

function unquote(value: string): string {
  if (!/^".*"$/.test(value)) {
    return value;
  }
  try {
    return String(JSON.parse(value));
  } catch {
    throw new ToolFailure(`The value of a matcher has quotes that do not fit: ${quoted(value, 100)}.`);
  }
}

/** Never shortened, in the notation that Grafana reads as a filter too. */
export function writeMatcher({ name, value, isEqual, isRegex }: Matcher): string {
  const operator = OPERATORS.find(([, kind]) => kind.isEqual === isEqual && kind.isRegex === isRegex)?.[0];
  return `${/^[a-zA-Z_]\w*$/.test(name) ? name : quotedName(name)}${operator}${quotedName(value)}`;
}
