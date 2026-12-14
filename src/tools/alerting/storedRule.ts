import { canonicalJson } from '../../agent/schema';
import { isObject } from '../../contracts/parse';
import { ToolFailure } from '../query/request';
import { quoted } from '../query/text';
import { withoutAddresses } from './contactPoints';
import { normalDuration } from './duration';
import type { AlertRule, RuleSpec } from './ruleApi';

/** Grafana 13.4.0 leaves these out of a rule, because the rule does the same without them. It adds nothing. */
const DEFAULTS: Record<string, unknown> = { for: '0s', paused: false, labels: {} };

type ComparedRule = Pick<AlertRule, 'folderUid' | 'labels' | 'spec'>;

/**
 * Grafana can accept a setting and store another one without a word. The whole rule is compared and not the lines of
 * the card, because the card leaves out what a person does not need. The answer to the write is compared too, because
 * the dry run does not show all that Grafana does with a rule.
 */
export function requireAsAsked(asked: ComparedRule, stored: AlertRule, afterWrite = false): void {
  const different = findDifference(comparable(asked), comparable(stored), []);
  if (different) {
    const { path, before, after } = different;
    throw new ToolFailure(
      afterWrite
        ? `Grafana took the change but did not store it as asked. ${path}: ${before} became ${after}. Read the rule ${quoted(stored.uid)} with get_alert_rule and tell the user.`
        : `Grafana would not store this as asked. ${path}: ${before} would become ${after}. Nothing was changed.`
    );
  }
}

/** With every duration that we write in one notation, and without the defaults. */
function comparable({ folderUid, labels, spec }: ComparedRule): Record<string, unknown> {
  const { trigger, for: pending, expressions } = spec;
  const settings: RuleSpec = {
    ...spec,
    trigger: { ...trigger, interval: normalDuration(trigger.interval) },
    ...(pending !== undefined && { for: normalDuration(pending) }),
    expressions: Object.fromEntries(
      Object.entries(expressions).map(([refId, { relativeTimeRange: range, ...others }]) => [
        refId,
        {
          ...others,
          ...(range && {
            relativeTimeRange: { ...range, from: normalDuration(range.from), to: normalDuration(range.to) },
          }),
        },
      ])
    ),
  };
  return {
    folder: folderUid,
    metadata: { labels },
    spec: Object.fromEntries(
      Object.entries(settings).filter(([name, value]) => canonicalJson(value) !== canonicalJson(DEFAULTS[name]))
    ),
  };
}

/** Each of them as text for the model. */
interface Difference {
  path: string;
  before: string;
  after: string;
}

function findDifference(before: unknown, after: unknown, path: string[]): Difference | undefined {
  if (!isObject(before) || !isObject(after)) {
    return canonicalJson(before) === canonicalJson(after)
      ? undefined
      : { path: quoted(path.join('.')), before: describe(before), after: describe(after) };
  }
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const own = (value: Record<string, unknown>) => (Object.hasOwn(value, name) ? value[name] : undefined);
    const different = findDifference(own(before), own(after), [...path, name]);
    if (different) {
      return different;
    }
  }
  return undefined;
}

// the name of a contact point can be an address
const describe = (value: unknown) =>
  value === undefined ? 'nothing' : quoted(withoutAddresses(typeof value === 'string' ? value : canonicalJson(value)));
