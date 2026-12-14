import { canonicalJson } from '../../agent/schema';
import type { SettingChange } from '../../contracts';
import type { DataSource } from '../query/grafana';
import { describeSource } from '../query/sources';
import { escapeHidden, quotedName } from '../query/text';
import { normalDuration } from './duration';
import { describeFolder, type Folder } from './folders';
import { groupOf, type AlertRule, type RuleSpec } from './ruleApi';
import { describeCondition, readCondition, splitModel } from './ruleQuery';

/** One setting of a rule, as the cards and get_alert_rule show it. */
interface RuleField {
  setting: string;
  value: string;
  /** Text that somebody wrote. The other values are built by our code and hold foreign names only in quotes. */
  isForeign?: boolean;
  /** Stands in each card, also when it stays as it is. */
  isContext?: boolean;
}

interface Names {
  folder: Folder;
  sources: DataSource[];
  /** How the name of the contact point is written. The user has to see the real one, and the model may not always. */
  nameContactPoint?: (name: string) => string;
}

// grafana gives the keys in another order than we send them
const toJson = (value: unknown) => escapeHidden(canonicalJson(value));
const isSet = (duration: string | undefined) => duration !== undefined && normalDuration(duration) !== '0s';

/** All settings of the rule. What has no line of its own stands in one as JSON, so nothing is left out. */
export function ruleFields(
  { labels, spec }: Pick<AlertRule, 'labels' | 'spec'>,
  { folder, sources, nameContactPoint = quotedName }: Names
): RuleField[] {
  const { title, trigger, for: pending, keepFiringFor, paused, expressions, ...rest } = spec;
  const { noDataState, execErrState, labels: own = {}, annotations = {}, notificationSettings, ...others } = rest;
  const group = groupOf({ labels });
  return [
    { setting: 'title', value: title, isForeign: true },
    { setting: 'folder', value: describeFolder(folder), isContext: true },
    {
      setting: 'evaluation group',
      value: group === undefined ? 'none, the rule has its own interval' : quotedName(group),
      isContext: true,
    },
    {
      setting: 'evaluated every',
      value: normalDuration(trigger.interval),
      isContext: true,
    },
    {
      setting: 'fires',
      value: isSet(pending) ? `after the condition was true for ${normalDuration(pending)}` : 'at once',
    },
    ...(isSet(keepFiringFor) ? [{ setting: 'keeps firing for', value: normalDuration(keepFiringFor) }] : []),
    { setting: 'paused', value: paused === true ? 'yes' : 'no' },
    ...queryFields(expressions, sources),
    ...(noDataState === undefined ? [] : [{ setting: 'without data', value: noDataState, isForeign: true }]),
    ...(execErrState === undefined ? [] : [{ setting: 'when the query fails', value: execErrState, isForeign: true }]),
    ...Object.entries(own).map(([name, value]) => ({ setting: `label ${quotedName(name)}`, value, isForeign: true })),
    ...Object.entries(annotations).map(([name, value]) => ({
      setting: `annotation ${quotedName(name)}`,
      value,
      isForeign: true,
    })),
    { setting: 'notifications', value: describeRouting(notificationSettings, nameContactPoint), isContext: true },
    ...Object.entries(others).map(([name, value]) => ({
      setting: `setting ${quotedName(name)}`,
      value: toJson(value),
    })),
  ];
}

function queryFields(expressions: RuleSpec['expressions'], sources: DataSource[]): RuleField[] {
  const condition = readCondition(expressions, sources);
  const shown = Object.entries(expressions).filter(([refId]) => !condition || refId === 'A');
  const [source] = Object.entries(expressions).find(([, expression]) => expression.source) ?? [];
  const other = source === undefined ? 'not marked in the rule' : `the result of ${quotedName(source)}`;
  return [
    ...shown.flatMap(([refId, expression]) => expressionFields(refId, expression, sources)),
    { setting: 'condition', value: condition ? describeCondition(condition) : other, isContext: true },
  ];
}

function expressionFields(
  refId: string,
  { datasourceUID, model, relativeTimeRange, source, ...others }: RuleSpec['expressions'][string],
  sources: DataSource[]
): RuleField[] {
  const name = quotedName(refId);
  const { text, others: settings } = splitModel(model);
  const fields: RuleField[] = [];
  if (datasourceUID !== undefined) {
    const known = sources.find(({ uid }) => uid === datasourceUID);
    const value = known ? describeSource(known) : `unknown data source, uid ${quotedName(datasourceUID)}`;
    fields.push({ setting: `data source of ${name}`, value });
  }
  if (text !== undefined) {
    fields.push({ setting: `query ${name}`, value: text, isForeign: true });
  }
  if (relativeTimeRange) {
    const { from, to } = relativeTimeRange;
    const end = isSet(to) ? ` up to ${normalDuration(to)} before the evaluation` : '';
    fields.push({ setting: `time range of ${name}`, value: `last ${normalDuration(from)}${end}` });
  }
  fields.push({ setting: `settings of ${name}`, value: toJson({ ...settings, ...others }) });
  return fields.map((field) => ({ ...field, isContext: true }));
}

function describeRouting(
  settings: RuleSpec['notificationSettings'],
  nameContactPoint: NonNullable<Names['nameContactPoint']>
): string {
  if (!settings) {
    return 'by the notification policies';
  }
  const { type, receiver, routingTree, ...others } = settings;
  const details = Object.keys(others).length > 0 ? `, with ${toJson(others)}` : '';
  if (receiver !== undefined) {
    return `to the contact point ${nameContactPoint(receiver)}${details}`;
  }
  return routingTree === undefined
    ? toJson(settings)
    : `by the notification policy tree ${quotedName(routingTree)}${details}`;
}

/** The lines of a card: what changes, and around it what the user needs to know about the rule. */
export function cardChanges(before: RuleField[], after: RuleField[]): SettingChange[] {
  const old = new Map(before.map(({ setting, value }) => [setting, value]));
  const changes = after
    .filter(({ setting, value, isContext }) => isContext || old.get(setting) !== value)
    .map(({ setting, value }) => ({ setting, before: old.get(setting) ?? null, after: value }));
  const removed = before
    .filter(({ setting }) => !after.some((field) => field.setting === setting))
    .map(({ setting, value }) => ({ setting, before: value, after: null }));
  return [...changes, ...removed];
}

export const changedSettings = (before: RuleField[], after: RuleField[]): string[] =>
  cardChanges(before, after)
    .filter((change) => change.before !== change.after)
    .map(({ setting }) => setting);
