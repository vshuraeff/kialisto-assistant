import { canonicalJson } from '../../agent/schema';
import { toolResult, type SettingChange, type WriteTool } from '../../contracts';
import { ToolFailure } from '../query/request';
import { quotedName, SourceText } from '../query/text';
import { isoTime, parseTime } from '../query/timeRange';
import { approvedChange, DECIDED_IN_CARD, requireReadable } from './approvedChange';
import type { AlertingClient } from './client';
import { parseMatcher, RULE_UID_LABEL, ruleMatcher, writeMatcher, type Matcher } from './matchers';
import { getRule } from './ruleApi';
import { RULE_UID_PARAMETER } from './ruleTools';
import {
  describeSilence,
  expireSilence,
  getSilence,
  listFiringAlerts,
  saveSilence,
  type Silence,
  type SilenceBody,
} from './silenceApi';

const MAX_NAMED_ALERTS = 10;

interface SilenceSettings {
  matchers?: string[];
  start?: string;
  end?: string;
  comment?: string;
}

const ID_PARAMETER = { type: 'string', description: 'The id from list_silences.' };
const SETTINGS = {
  matchers: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Conditions on the labels of an alert, one in each text: ["severity=warning", "job=~\\"api|web\\""]. All must fit.',
  },
  end: { type: 'string', description: 'When alerts notify again, for example now+2h or 2026-01-31T08:00:00Z.' },
  comment: { type: 'string', description: 'Why the alerts are silenced.' },
};
const START = 'When the silence begins, for example now+30m or 2026-01-31T08:00:00Z.';

export function createSilenceTools(client: AlertingClient): WriteTool[] {
  const createSilence = approvedChange<SilenceSettings & { rule_uid?: string; end: string; comment: string }>({
    name: 'create_silence',
    description: `Stops the notifications of matching alerts for some time. ${DECIDED_IN_CARD} The rules keep running. Send rule_uid for the alerts of one rule, or matchers with labels from list_alert_rules.`,
    dropsEmptyTexts: true,
    parameters: {
      type: 'object',
      properties: {
        rule_uid: { ...RULE_UID_PARAMETER, description: 'Only alerts of this rule: the uid from list_alert_rules.' },
        ...SETTINGS,
        start: { type: 'string', description: `${START} Leave out to begin at once.` },
      },
      required: ['end', 'comment'],
      additionalProperties: false,
    },
    prepare: async ({ rule_uid, matchers = [], start, end, comment }, { signal }) => {
      if (comment.trim() === '') {
        throw new ToolFailure('The comment is empty. Say why the alerts are silenced.');
      }
      requireReadable('comment', comment);
      const rule = rule_uid ? await getRule(client, rule_uid, signal) : undefined;
      const fixed = {
        matchers: [...(rule ? [ruleMatcher(rule.uid)] : []), ...matchers.map(parseMatcher)],
        createdBy: client.userName(),
        comment,
      };
      const times = () => ({ startsAt: moment('start', start || 'now'), endsAt: moment('end', end) });
      // a time relative to now is counted again at the approval, so the body is made again in check
      let body: SilenceBody = { ...fixed, ...times() };
      requireSilence(body);
      const covered = await describeCovered(client, body.matchers, signal);
      return {
        card: {
          title: 'Create a silence',
          target: rule ? `Alerts of the rule ${quotedName(rule.spec.title)}` : 'Alerts that fit the matchers',
          changes: [
            ...silenceChanges(undefined, body),
            ...(start ? [] : [{ setting: 'note', before: null, after: 'It begins at once, when it is approved.' }]),
            ...relativeNotes(start, end, body),
            { setting: 'covers now', before: null, after: covered },
          ],
        },
        // nothing exists yet that could have changed, but the user can take longer than the silence lasts
        check: async () => {
          body = { ...fixed, ...times() };
          requireSilence(body);
        },
        send: async ({ signal: turn, maxResultChars }) => {
          const id = await saveSilence(client, body, turn);
          const text = `The silence was created with the id ${quotedName(id)}. It ends at ${body.endsAt}. When the user saw it, it covered ${covered}`;
          return toolResult(text, { maxChars: maxResultChars });
        },
      };
    },
  });

  const updateSilence = approvedChange<SilenceSettings & { id: string }>({
    name: 'update_silence',
    dropsEmptyTexts: true,
    description: `Changes an active or pending silence, for example to end it later. ${DECIDED_IN_CARD} Send only what changes. Call list_silences first.`,
    parameters: {
      type: 'object',
      properties: {
        id: ID_PARAMETER,
        ...SETTINGS,
        matchers: {
          ...SETTINGS.matchers,
          description: `Replaces all matchers, except the one for the rule. ${SETTINGS.matchers.description}`,
        },
        start: { type: 'string', description: `${START} Only for a silence that is still pending.` },
      },
      required: ['id'],
      additionalProperties: false,
    },
    prepare: async ({ id, matchers = [], start, end, comment }, { signal }) => {
      requireReadable('comment', comment ?? '');
      const silence = await getSilence(client, id, signal);
      requireLive(silence);
      if (start && silence.state !== 'pending') {
        throw new ToolFailure('The silence has already begun, so its start cannot change. Leave start out.');
      }
      const ofRule = silence.matchers.filter(({ name }) => name === RULE_UID_LABEL);
      const asked = matchers.map(parseMatcher);
      const fixed = {
        id: silence.id,
        // grafana refuses a change of the rule, and a model easily leaves it out
        matchers:
          asked.length === 0
            ? silence.matchers
            : asked.some(({ name }) => name === RULE_UID_LABEL)
              ? asked
              : [...ofRule, ...asked],
        createdBy: silence.createdBy,
        comment: comment || silence.comment,
      };
      const times = () => ({
        startsAt: start ? moment('start', start) : silence.startsAt,
        endsAt: end ? moment('end', end) : silence.endsAt,
      });
      let body: SilenceBody & { id: string } = { ...fixed, ...times() };
      requireSilence(body);
      const changes = silenceChanges(silence, body);
      if (changes.every(({ before, after }) => before === after)) {
        throw new ToolFailure('The silence already has these settings, so there is nothing to change.');
      }
      const covered = await describeCovered(client, body.matchers, signal);
      return {
        card: {
          title: 'Change a silence',
          target: describeSilence(silence),
          changes: [
            ...changes,
            ...relativeNotes(start, end, body),
            { setting: 'covers now', before: null, after: covered },
          ],
        },
        check: async (now) => {
          const { state } = await checkSilence(client, silence, now);
          // after the read, so that the moment is the one of the request
          body = { ...fixed, ...times() };
          if (state !== 'pending' && Date.parse(body.startsAt) !== Date.parse(silence.startsAt)) {
            throw new ToolFailure(
              'The silence has begun in the meantime, so its start cannot change. Make the call again without start.'
            );
          }
          requireSilence(body);
        },
        send: async ({ signal: turn, maxResultChars }) => {
          const saved = await saveSilence(client, body, turn);
          const text =
            saved === silence.id
              ? `The silence ${quotedName(saved)} was changed.`
              : `Grafana ended the silence ${quotedName(silence.id)} and made a new one with the changes: ${quotedName(saved)}.`;
          return toolResult(`${text} When the user saw it, it covered ${covered}`, { maxChars: maxResultChars });
        },
      };
    },
  });

  const expire = approvedChange<{ id: string }>({
    name: 'expire_silence',
    description: `Ends a silence now. ${DECIDED_IN_CARD} Its alerts notify again. Call list_silences first.`,
    parameters: {
      type: 'object',
      properties: { id: ID_PARAMETER },
      required: ['id'],
      additionalProperties: false,
    },
    prepare: async ({ id }, { signal }) => {
      const silence = await getSilence(client, id, signal);
      requireLive(silence);
      const covered = await describeCovered(client, silence.matchers, signal);
      return {
        card: {
          title: 'End a silence now',
          target: describeSilence(silence),
          changes: [...silenceChanges(silence, undefined), { setting: 'covers now', before: covered, after: null }],
        },
        check: async (now) => {
          await checkSilence(client, silence, now);
        },
        send: async ({ signal: turn, maxResultChars }) => {
          await expireSilence(client, silence.id, turn);
          return toolResult(`The silence ${quotedName(silence.id)} has ended.`, { maxChars: maxResultChars });
        },
      };
    },
  });

  return [createSilence, updateSilence, expire];
}

const moment = (field: string, text: string) =>
  new Date(parseTime(field, text, Date.now(), field === 'end')).toISOString();

const UNIT_NAMES: Record<string, string> = { s: 'second', m: 'minute', h: 'hour', d: 'day', w: 'week' };

/** Says in the card that a time which the model wrote relative to now is counted from the approval. */
function relativeNotes(start: string | undefined, end: string | undefined, { startsAt, endsAt }: SilenceBody) {
  const note = (setting: string, text: string | undefined, shown: string, preposition: string) => {
    const written = text?.trim() ?? '';
    if (!/^now([-+/]|$)/.test(written)) {
      return [];
    }
    const offset = /^now(?:([-+])(\d+)([smhdw]))?$/.exec(written);
    const count = Number(offset?.[2]);
    const plain = !offset
      ? `${written} counted from the approval`
      : !offset[1]
        ? 'at the approval'
        : `${count} ${UNIT_NAMES[offset[3]]}${count === 1 ? '' : 's'} ${offset[1] === '+' ? 'from' : 'before'} the approval`;
    return [
      { setting, before: null, after: `${plain}; if approved now, ${preposition} ${isoTime(Date.parse(shown))}` },
    ];
  };
  return [...note('start note', start, startsAt, 'at'), ...note('end note', end, endsAt, 'until')];
}

function requireSilence({ matchers, startsAt, endsAt }: SilenceBody): void {
  if (matchers.length === 0) {
    throw new ToolFailure('Send rule_uid or one or more matchers. A silence for all alerts is not possible.');
  }
  if (Date.parse(endsAt) <= Date.now()) {
    throw new ToolFailure(`The end is in the past: ${endsAt}.`);
  }
  if (Date.parse(endsAt) <= Date.parse(startsAt)) {
    throw new ToolFailure(`The end ${endsAt} is not after the start ${startsAt}.`);
  }
}

function requireLive({ id, state }: Silence): void {
  if (state === 'expired') {
    throw new ToolFailure(`The silence ${quotedName(id)} has already ended. Use create_silence for a new one.`);
  }
}

/** Grafana compares nothing here. Between this and the write another change is possible for a moment. */
async function checkSilence(client: AlertingClient, shown: Silence, signal: AbortSignal): Promise<Silence> {
  const now = await getSilence(client, shown.id, signal);
  requireLive(now);
  // a pending silence becomes active by itself
  if (canonicalJson({ ...now, state: '' }) !== canonicalJson({ ...shown, state: '' })) {
    throw new ToolFailure(
      'Somebody changed this silence in the meantime. Read it again with list_silences, then make the call again.'
    );
  }
  return now;
}

function silenceChanges(before: SilenceBody | undefined, after: SilenceBody | undefined): SettingChange[] {
  const show: Array<[setting: string, read: (silence: SilenceBody) => string]> = [
    ['matchers', ({ matchers }) => matchers.map(writeMatcher).join('\n')],
    ['start', ({ startsAt }) => isoTime(Date.parse(startsAt))],
    ['end', ({ endsAt }) => isoTime(Date.parse(endsAt))],
    ['comment', ({ comment }) => comment],
    ['author', ({ createdBy }) => createdBy],
  ];
  return show.map(([setting, read]) => ({
    setting,
    before: before ? read(before) : null,
    after: after ? read(after) : null,
  }));
}

async function describeCovered(client: AlertingClient, matchers: Matcher[], signal: AbortSignal): Promise<string> {
  const alerts = await listFiringAlerts(client, matchers.map(writeMatcher), signal);
  if (alerts.length === 0) {
    return 'no firing alert.';
  }
  const text = new SourceText();
  const names = [...new Set(alerts.map(({ labels }) => labels.alertname ?? '(without a name)'))];
  const shown = names.slice(0, MAX_NAMED_ALERTS).map((name) => text.quoted(name));
  const rest = names.length - shown.length;
  return `${alerts.length} firing alerts of ${shown.join(', ')}${rest > 0 ? ` and ${rest} more rules` : ''}.`;
}
