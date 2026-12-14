import { toolResult, type ReadTool } from '../../contracts';
import { canFit, fitLines, quotedName, SourceText } from '../query/text';
import { isoTime, rangeText, resolveTimeRange, TIME_PARAMETERS, type TimeArguments } from '../query/timeRange';
import { boundedResult, reportFailures } from '../query/toolKit';
import { unreadableLines } from './answers';
import type { AlertingClient } from './client';
import { contactPointName, RECEIVER_LABEL, withoutAddresses } from './contactPoints';
import { normalDuration } from './duration';
import { describeFolder, findFolder, nameFolder } from './folders';
import { changeLine, listStateChanges, MAX_CHANGES } from './history';
import { writeMatcher, type Matcher } from './matchers';
import { listContactPoints, listPolicies } from './routing';
import { getRule, type AlertRule } from './ruleApi';
import { ruleFields } from './ruleFields';
import { findLock } from './ruleGuard';
import { readCondition } from './ruleQuery';
import { alertLines, describeTotals, listRuleStates, STATES, type RuleState } from './ruleStates';
import { ruleLink, RULE_UID_PARAMETER } from './ruleTools';
import { listSilences, SILENCE_STATES, type Silence } from './silenceApi';

const MAX_RULES = 100;
const MAX_ALERTS_IN_LIST = 5;
const MAX_ALERTS_OF_RULE = 50;
/** Long enough for nearly every query, so that the model sees all of it. */
const MAX_VALUE = 2000;

export function createAlertingReadTools(client: AlertingClient): ReadTool[] {
  const listAlertRules: ReadTool<{ state?: string; folder?: string; search?: string }> = {
    name: 'list_alert_rules',
    effect: 'read',
    dropsEmptyTexts: true,
    description:
      'Lists the Grafana alert rules with uid, state, folder, group and labels, and their firing and pending alerts. Use state=firing to see what is wrong now.',
    parameters: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: STATES, description: 'Only rules in this state.' },
        folder: { type: 'string', description: 'Only rules of this folder: its uid or exact title.' },
        search: { type: 'string', description: 'Only rules whose title contains these words.' },
      },
      additionalProperties: false,
    },
    execute: ({ state, folder, search }, context) =>
      reportFailures(context, async () => {
        // grafana ignores a folder that it does not find, and would list the rules of all folders
        const inFolder = folder ? await findFolder(client, folder, context.signal) : undefined;
        const filter = { state, search, folderUid: inFolder?.uid, maxRules: MAX_RULES, maxAlerts: MAX_ALERTS_IN_LIST };
        const { rules, complete, unreadable } = await listRuleStates(client, filter, context.signal);
        const text = new SourceText(!complete || unreadable > 0);
        const head = [
          rules.length + unreadable > 0
            ? `${complete ? '' : '≥ '}${rules.length} rules. Alert rules of other alert managers and data sources are not supported and not listed.`
            : 'No Grafana-managed alert rule fits. Rules of data sources are not supported and not listed.',
          ...unreadableLines(unreadable, 'more rules or groups'),
        ];
        // what does not fit is cut from the end
        const lines = [...rules]
          .sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state))
          .map((rule) => ruleLines(rule, text).join('\n'));
        const narrow = (shown: number) => `Only ${shown} are shown. Send state, folder or search to see others.`;
        return boundedResult(
          text.finish(fitLines(head, lines, context.maxResultChars, narrow)),
          context.maxResultChars
        );
      }),
  };

  const getAlertRule: ReadTool<{ uid: string }> = {
    name: 'get_alert_rule',
    effect: 'read',
    description:
      'Shows one alert rule: queries, condition, interval, labels, annotations, notifications, its alerts now, and whether it can be changed. Call it before update_alert_rule and delete_alert_rule.',
    parameters: {
      type: 'object',
      properties: { uid: RULE_UID_PARAMETER },
      required: ['uid'],
      additionalProperties: false,
    },
    execute: ({ uid }, context) =>
      reportFailures(context, async () => {
        const { signal, maxResultChars } = context;
        const rule = await getRule(client, uid, signal);
        const [folder, lock, { rules }] = await Promise.all([
          nameFolder(client, rule.folderUid, signal),
          findLock(client, rule, signal),
          listRuleStates(client, { ruleUid: rule.uid, maxRules: 1, maxAlerts: MAX_ALERTS_OF_RULE }, signal),
        ]);
        const text = new SourceText();
        const now = rules.find((found) => found.uid === rule.uid);
        const head = [
          `Alert rule ${quotedName(rule.uid)}. ${describeLock(rule, lock, client)}`,
          now ? `state: ${stateText(now, text)}` : 'state: not known, because Grafana gave none that could be read',
        ];
        const sources = client.listDataSources();
        const fields = ruleFields(rule, { folder, sources, nameContactPoint: contactPointName }).map(
          ({ setting, value, isForeign }) => `${setting}: ${isForeign ? text.quoted(value, MAX_VALUE) : value}`
        );
        const alerts = now ? alertLines(now, text) : [];
        const lines = [...fields, ...(alerts.length > 0 ? ['alerts now:', ...alerts] : [])];
        const narrow = (shown: number) => `Only the first ${shown} of ${lines.length} lines are shown.`;
        const { text: shown, truncated } = text.finish(fitLines(head, lines, maxResultChars, narrow));
        const display = ruleLink({ uid: rule.uid, title: rule.spec.title });
        return { ...toolResult(shown, { maxChars: maxResultChars, display }), truncated };
      }),
  };

  const getAlertHistory: ReadTool<TimeArguments & { uid: string }> = {
    name: 'get_alert_history',
    effect: 'read',
    dropsEmptyTexts: true,
    description: 'Shows when the alerts of one rule changed their state, newest first.',
    parameters: {
      type: 'object',
      properties: { uid: RULE_UID_PARAMETER, ...TIME_PARAMETERS },
      required: ['uid'],
      additionalProperties: false,
    },
    execute: ({ uid, ...time }, context) =>
      reportFailures(context, async () => {
        const range = resolveTimeRange(time, context.timeRange);
        const rule = await getRule(client, uid, context.signal);
        const { changes, unreadable } = await listStateChanges(client, rule.uid, range, context.signal);
        const count = changes.length + unreadable;
        const text = new SourceText(unreadable > 0);
        const about = `${text.quoted(rule.spec.title)} from ${rangeText(range)}`;
        const head = [
          count > 0
            ? `${count >= MAX_CHANGES ? '≥ ' : ''}${count} changes of state of ${about}.`
            : `No change of state of ${about} is stored. Grafana can also be set up to keep no history, so this does not prove that nothing happened.`,
          ...unreadableLines(unreadable, 'of them'),
        ];
        const lines = canFit(changes, context.maxResultChars).map((change) => changeLine(change, text));
        const narrow = (shown: number) => `Only the newest ${shown} are shown. Send from and to for others.`;
        return boundedResult(
          text.finish(fitLines(head, lines, context.maxResultChars, narrow)),
          context.maxResultChars
        );
      }),
  };

  const listSilencesTool: ReadTool<{ include_expired?: boolean }> = {
    name: 'list_silences',
    effect: 'read',
    dropsEmptyTexts: true,
    description: 'Lists the active and pending silences with id, matchers, end, comment and author.',
    parameters: {
      type: 'object',
      properties: { include_expired: { type: 'boolean', description: 'true lists the ended ones too.' } },
      additionalProperties: false,
    },
    execute: ({ include_expired = false }, context) =>
      reportFailures(context, async () => {
        const { silences, unreadable } = await listSilences(client, context.signal);
        const shown = silences
          .filter(({ state }) => include_expired || state !== 'expired')
          .sort(
            (a, b) =>
              SILENCE_STATES.indexOf(a.state) - SILENCE_STATES.indexOf(b.state) ||
              Date.parse(b.endsAt) - Date.parse(a.endsAt)
          );
        const text = new SourceText(unreadable > 0);
        const head = [
          `${shown.length > 0 ? shown.length : 'No'} silences${include_expired ? '' : ' that are active or pending'}.`,
          ...unreadableLines(unreadable, 'more'),
        ];
        const lines = canFit(shown, context.maxResultChars).map((silence) => silenceLine(silence, text));
        const narrow = (count: number) => `Only ${count} are shown.`;
        return boundedResult(
          text.finish(fitLines(head, lines, context.maxResultChars, narrow)),
          context.maxResultChars
        );
      }),
  };

  const listAlertRouting: ReadTool = {
    name: 'list_alert_routing',
    effect: 'read',
    description:
      'Lists the contact points by name and type, and the notification policies that choose one by labels. The addresses are never shown.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (_, context) =>
      reportFailures(context, async () => {
        const text = new SourceText();
        const [contactPoints, trees] = await Promise.all([
          listContactPoints(client, text, context.signal),
          listPolicies(client, text, context.signal),
        ]);
        const { points } = contactPoints;
        text.truncated ||= contactPoints.unreadable + trees.unreadable > 0;
        const lines = [...points, ...trees.policies];
        const head = [
          `${points.length} contact points of Grafana. Other alert managers are not supported and not listed.`,
          ...unreadableLines(contactPoints.unreadable, 'more contact points'),
          ...unreadableLines(trees.unreadable, 'policy trees'),
        ];
        const narrow = (shown: number) => `Only the first ${shown} of ${lines.length} lines are shown.`;
        return boundedResult(
          text.finish(fitLines(head, lines, context.maxResultChars, narrow)),
          context.maxResultChars
        );
      }),
  };

  return [listAlertRules, getAlertRule, getAlertHistory, listSilencesTool, listAlertRouting];
}

function stateText(rule: RuleState, text: SourceText): string {
  const { state, health, lastError, isPaused } = rule;
  return [
    isPaused ? 'paused' : text.name(state),
    ...(health === 'ok' ? [] : [`health ${text.name(health)}${lastError ? ` ${text.quoted(lastError)}` : ''}`]),
    ...(Object.keys(rule.totals).length > 0 ? [`alerts: ${describeTotals(rule, text)}`] : []),
  ].join(', ');
}

function ruleLines(rule: RuleState, text: SourceText): string[] {
  const { uid, title, folder, group, intervalSeconds, labels, isRecording, isLocked } = rule;
  return [
    [
      `uid ${quotedName(uid)}, ${text.quoted(title)}`,
      stateText(rule, text),
      `folder ${describeFolder(folder)}`,
      group === undefined ? 'no group' : `group ${text.quoted(group)}`,
      `every ${normalDuration(`${intervalSeconds}s`)}`,
      ...(Object.keys(labels).length > 0 ? [`labels ${text.labels(labels)}`] : []),
      ...(isLocked ? ['provisioned or owned by a plugin, cannot be changed'] : []),
      ...(isRecording ? ['recording rule, the other tools do not support it'] : []),
    ].join(', '),
    ...alertLines(rule, text),
  ];
}

function describeLock(rule: AlertRule, lock: string | undefined, client: AlertingClient): string {
  if (lock) {
    return `It cannot be changed or deleted here, because ${lock}.`;
  }
  return readCondition(rule.spec.expressions, client.listDataSources())
    ? 'It can be changed with update_alert_rule.'
    : 'It can be changed with update_alert_rule, but not query, reducer, operator, threshold and window, because its queries have another structure.';
}

/** A matcher can choose the alerts of one contact point. */
function describeMatcher(matcher: Matcher): string {
  return matcher.name === RECEIVER_LABEL && withoutAddresses(matcher.value) !== matcher.value
    ? `${matcher.name} of ${contactPointName(matcher.value)}`
    : writeMatcher(matcher);
}

function silenceLine({ id, state, matchers, startsAt, endsAt, comment, createdBy }: Silence, text: SourceText): string {
  const time = (moment: string) => isoTime(Date.parse(moment));
  return [
    `id ${quotedName(id)}, ${text.name(state)}`,
    `${state === 'pending' ? `from ${time(startsAt)} ` : ''}until ${time(endsAt)}`,
    `matchers ${matchers.map(describeMatcher).join(' ')}`,
    `comment ${text.quoted(comment)}`,
    `by ${text.quoted(createdBy)}`,
  ].join(', ');
}
