import { canonicalJson } from '../../agent/schema';
import { arrayOf, boolean, nonEmptyString, object, oneOf, optional, string } from '../../contracts/parse';
import { getJson } from '../query/request';
import type { SourceText } from '../query/text';
import { list, mapOf, number, readAnswer, readItems } from './answers';
import type { AlertingClient } from './client';
import { listFiringAlerts } from './silenceApi';

// the segment "grafana" means the rules of Grafana itself. the rules of a data source have its uid here
const API = '/api/prometheus/grafana/api/v1/rules';
/** A rule without a group has one of its own, with this name in front of the uid of the rule. */
const OWN_GROUP = 'no_group_for_rule_';
/** The values stand in another answer, with about 1 KB for each alert. */
const MAX_ALERTS_WITH_VALUES = 500;

export const STATES = ['firing', 'pending', 'recovering', 'nodata', 'error', 'normal'];

export interface RuleState {
  uid: string;
  title: string;
  isRecording: boolean;
  state: string;
  health: string;
  lastError?: string;
  isPaused: boolean;
  /** Somebody else than a user of the alerting pages owns the rule. */
  isLocked: boolean;
  folder: { uid: string; title: string };
  group?: string;
  intervalSeconds: number;
  labels: Record<string, string>;
  /** Number of alerts by their state. */
  totals: Record<string, number>;
  /** Not all of them when there are many. Without the normal ones. */
  alerts: RuleAlert[];
}

interface RuleAlert {
  state: string;
  activeAt: string;
  labels: Record<string, string>;
  /** The result of each query and expression as JSON. Grafana gives it for firing alerts only. */
  values?: string;
}

interface StoredGroup {
  name: string;
  file: string;
  folderUid: string;
  interval: number;
  rules: unknown[];
}

interface StoredRule {
  uid: string;
  name: string;
  type?: string;
  state?: string;
  health: string;
  lastError?: string;
  isPaused?: boolean;
  provenance?: string;
  labels?: Record<string, string>;
  totals?: Record<string, number>;
  alerts?: Array<{ state: string; activeAt: string; labels?: Record<string, string> }>;
}

const parseRules = object<{ status: string; data: { groups: unknown[]; groupNextToken?: string } }>({
  status: oneOf(['success']),
  data: object<{ groups: unknown[]; groupNextToken?: string }>({ groups: list, groupNextToken: optional(string) }),
});
const parseGroup = object<StoredGroup>({
  name: string,
  file: string,
  folderUid: string,
  interval: number,
  rules: list,
});
const parseRule = object<StoredRule>({
  uid: nonEmptyString,
  name: string,
  type: optional(string),
  state: optional(string),
  health: string,
  lastError: optional(string),
  isPaused: optional(boolean),
  provenance: optional(string),
  labels: optional(mapOf(string)),
  totals: optional(mapOf(number)),
  alerts: optional(
    arrayOf(
      object<NonNullable<StoredRule['alerts']>[number]>({
        state: string,
        activeAt: string,
        labels: optional(mapOf(string)),
      })
    )
  ),
});

interface Filter {
  ruleUid?: string;
  folderUid?: string;
  /** Words that the title has to contain. */
  search?: string;
  state?: string;
  maxRules: number;
  maxAlerts: number;
}

/** `unreadable` counts the rules, and the groups of them, in a form that is not known. */
export async function listRuleStates(
  client: AlertingClient,
  { ruleUid, folderUid, search, state, maxRules, maxAlerts }: Filter,
  signal: AbortSignal
): Promise<{ rules: RuleState[]; complete: boolean; unreadable: number }> {
  const parameters = new URLSearchParams({
    limit_alerts: String(maxAlerts),
    rule_limit: String(maxRules),
    ...(ruleUid && { rule_uid: ruleUid }),
    ...(folderUid && { folder_uid: folderUid }),
    ...(search && { 'search.rule_name': search }),
    ...(state && { state }),
  });
  const answer = await getJson(client, `${API}?${parameters}`, signal);
  const { data } = readAnswer(parseRules, answer, 'the list of rules');
  const groups = readItems(parseGroup, data.groups);
  const read = groups.known.map((group) => {
    const { known, unreadable } = readItems(parseRule, group.rules);
    return { rules: known.map((rule) => ruleState(group, rule)), unreadable };
  });
  const rules = read.flatMap((group) => group.rules);
  await addValues(client, rules, signal);
  return {
    rules,
    complete: !data.groupNextToken,
    unreadable: read.reduce((sum, { unreadable }) => sum + unreadable, groups.unreadable),
  };
}

function ruleState({ name, file, folderUid, interval }: StoredGroup, rule: StoredRule): RuleState {
  const { uid, state = 'no state', health, lastError, labels = {}, totals = {}, alerts = [] } = rule;
  return {
    uid,
    title: rule.name,
    isRecording: rule.type === 'recording',
    state: state === 'inactive' ? 'normal' : state,
    health,
    ...(lastError && { lastError }),
    isPaused: rule.isPaused === true,
    isLocked: Boolean(rule.provenance) || Object.keys(labels).some((label) => label.startsWith('__')),
    folder: { uid: folderUid, title: file },
    ...(!name.startsWith(OWN_GROUP) && { group: name }),
    intervalSeconds: interval,
    labels,
    totals,
    alerts: alerts
      .map((alert) => ({
        state: alert.state === 'Alerting' ? 'firing' : alert.state.toLowerCase(),
        activeAt: alert.activeAt,
        labels: alert.labels ?? {},
      }))
      .filter((alert) => !alert.state.startsWith('normal')),
  };
}

/** The list of rules gives only whether the condition is true, and not the number that was compared. */
async function addValues(client: AlertingClient, rules: RuleState[], signal: AbortSignal): Promise<void> {
  let room = MAX_ALERTS_WITH_VALUES;
  const asked = rules.filter(({ uid, totals, alerts }) => {
    const { alerting: count = 0 } = totals;
    if (count === 0 || count > room || alerts.length === 0 || !/^[\w-]+$/.test(uid)) {
      return false;
    }
    room -= count;
    return true;
  });
  if (asked.length === 0) {
    return;
  }
  const uids = asked.map(({ uid }) => uid).join('|');
  const firing = await listFiringAlerts(client, [`__alert_rule_uid__=~"${uids}"`], signal);
  const values = new Map(
    firing.map(({ labels, annotations }) => [alertKey(labels.__alert_rule_uid__, labels), annotations?.__values__])
  );
  for (const { uid, alerts } of asked) {
    for (const alert of alerts) {
      if (alert.state === 'firing') {
        alert.values = values.get(alertKey(uid, alert.labels));
      }
    }
  }
}

/** Without the labels that Grafana adds for its notifications, for example the uid of the rule. */
const ownLabels = (labels: Record<string, string>) =>
  Object.fromEntries(Object.entries(labels).filter(([name]) => !/^__(alert|grafana)_.*__$/.test(name)));

const alertKey = (ruleUid: string | undefined, labels: Record<string, string>) =>
  canonicalJson([ruleUid, ownLabels(labels)]);

/** One line for each alert that is not normal, and one for those that are missing. */
export function alertLines({ alerts, totals }: RuleState, text: SourceText): string[] {
  const all = Object.entries(totals)
    .filter(([state]) => !/^(normal|inactive)/.test(state))
    .reduce((sum, [, count]) => sum + count, 0);
  const lines = alerts.map((alert) => alertLine(alert, text));
  if (all <= alerts.length) {
    return lines;
  }
  text.truncated = true;
  return [...lines, `  ${all - alerts.length} more alerts are not shown`];
}

function alertLine({ state, activeAt, labels, values }: RuleAlert, text: SourceText): string {
  // both repeat the rule
  const { alertname, grafana_folder, ...others } = labels;
  return `  ${text.name(state)} since ${text.name(activeAt)} ${text.labels(ownLabels(others))}${values ? ` values ${text.quoted(values)}` : ''}`;
}

export function describeTotals({ totals }: RuleState, text: SourceText): string {
  return Object.entries(totals)
    .map(([state, count]) => `${count} ${text.name(state === 'alerting' ? 'firing' : state)}`)
    .join(', ');
}
