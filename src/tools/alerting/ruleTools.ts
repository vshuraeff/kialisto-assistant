import { toolResult, type ToolContext, type WriteTool } from '../../contracts';
import { isObject } from '../../contracts/parse';
import type { SqlMarkPolicy } from '../query/policy';
import { ToolFailure } from '../query/request';
import { escapeHidden, quoted, quotedName } from '../query/text';
import { DATASOURCE_PARAMETER } from '../query/toolKit';
import { approvedChange, DECIDED_IN_CARD, requireLine, requireReadable } from './approvedChange';
import type { AlertingClient } from './client';
import { readDuration } from './duration';
import { findFolder, nameFolder } from './folders';
import {
  createRule,
  deleteRule,
  getRule,
  groupOf,
  FOLDER,
  newRule,
  patchRule,
  readSpec,
  type AlertRule,
  type MergePatch,
} from './ruleApi';
import { cardChanges, changedSettings, ruleFields } from './ruleFields';
import { recheckRule, requireUnlocked } from './ruleGuard';
import {
  buildExpressions,
  changedParts,
  findRuleSource,
  OPERATORS,
  readCondition,
  REDUCERS,
  requireQuery,
  testCondition,
  type Condition,
} from './ruleQuery';
import { requireAsAsked } from './storedRule';

const MAX_TITLE = 190;
const DEFAULT_WINDOW = '10m';
const DEFAULT_INTERVAL = '1m';
const DEFAULT_PENDING = '5m';

export const RULE_UID_PARAMETER = { type: 'string', description: 'The uid from list_alert_rules.' };

/** What a new rule and a change have in common. */
interface RuleSettings {
  title?: string;
  query?: string;
  reducer?: string;
  operator?: string;
  threshold?: number;
  window?: string;
  interval?: string;
  pending_period?: string;
  labels?: Record<string, string>;
  summary?: string;
  description?: string;
  contact_point?: string;
}

const SETTINGS = {
  title: { type: 'string', description: 'Name of the rule.' },
  query: {
    type: 'string',
    description:
      'PromQL, LogQL that gives numbers, or SQL with one number column. Test it first with the query tool of the data source.',
  },
  reducer: {
    type: 'string',
    enum: REDUCERS,
    description: 'How the values of a series become one value. Default last.',
  },
  operator: { type: 'string', enum: OPERATORS, description: 'The rule fires when: value operator threshold.' },
  threshold: { type: 'number', description: 'The number that the value is compared with.' },
  window: { type: 'string', description: `How far back the query reads. Default ${DEFAULT_WINDOW}.` },
  interval: { type: 'string', description: `Time between two evaluations. Default ${DEFAULT_INTERVAL}.` },
  pending_period: {
    type: 'string',
    description: `How long the condition must hold before the rule fires, 0s for at once. Default ${DEFAULT_PENDING}.`,
  },
  labels: {
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Labels for routing, for example {"severity":"critical"}.',
  },
  summary: { type: 'string', description: 'One sentence for the notification.' },
  description: { type: 'string', description: 'Details for the notification.' },
  contact_point: {
    type: 'string',
    description: 'Name from list_alert_routing. Leave out to let the notification policies decide.',
  },
};

export const ruleLink = ({ uid, title }: { uid: string; title: string }) => ({
  kind: 'link' as const,
  title: escapeHidden(`Alert rule ${title}`),
  path: `/alerting/grafana/${encodeURIComponent(uid)}/view`,
});

const describeRule = (rule: AlertRule) => `Alert rule ${quotedName(rule.spec.title)} (uid ${quotedName(rule.uid)})`;

export function createRuleTools(client: AlertingClient, marks: SqlMarkPolicy): WriteTool[] {
  const fieldsOf = (rule: Pick<AlertRule, 'labels' | 'spec'>, folder: Awaited<ReturnType<typeof findFolder>>) =>
    ruleFields(rule, { folder, sources: client.listDataSources() });

  const createAlertRule = approvedChange<
    RuleSettings & {
      folder: string;
      datasource: string;
      title: string;
      query: string;
      operator: string;
      threshold: number;
    }
  >({
    name: 'create_alert_rule',
    description: `Creates a Grafana alert rule. ${DECIDED_IN_CARD} Call list_datasources first, and list_alert_rules to see if such a rule exists.`,
    dropsEmptyTexts: true,
    parameters: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Uid or exact title of the folder for the rule.' },
        datasource: DATASOURCE_PARAMETER,
        ...SETTINGS,
      },
      required: ['title', 'folder', 'datasource', 'query', 'operator', 'threshold'],
      additionalProperties: false,
    },
    prepare: async (args, { signal }) => {
      const condition = changeCondition(
        {
          source: findRuleSource(client, args.datasource),
          query: '',
          window: DEFAULT_WINDOW,
          reducer: REDUCERS[0],
          operator: args.operator,
          threshold: args.threshold,
        },
        args
      );
      const settings = buildSettings({
        ...args,
        interval: args.interval || DEFAULT_INTERVAL,
        pending_period: args.pending_period || DEFAULT_PENDING,
      });
      if (!settings.title) {
        throw new ToolFailure('The title is empty.');
      }
      const folder = await findFolder(client, args.folder, signal);
      const body = newRule(
        folder.uid,
        mergePatch(
          {},
          { ...settings, noDataState: 'NoData', execErrState: 'Error', expressions: buildExpressions(condition) }
        )
      );
      const asked = { folderUid: folder.uid, labels: { [FOLDER]: folder.uid }, spec: readSpec(body.spec) };
      requireAsAsked(asked, await createRule(client, body, { dryRun: true, signal }));
      const test = await testCondition(client, condition, marks, signal);
      const { name: uid } = body.metadata;
      return {
        card: {
          title: 'Create an alert rule',
          target: `Alert rule ${quotedName(settings.title)} (new uid ${quotedName(uid)})`,
          changes: [...cardChanges([], fieldsOf(asked, folder)), { setting: 'test', before: null, after: test }],
        },
        // nothing exists yet that could have changed
        check: async () => undefined,
        send: async (context) => {
          requireAsAsked(asked, await createRule(client, body, { dryRun: false, signal: context.signal }), true);
          return done(context, `The alert rule was created with the uid ${quotedName(uid)}. ${test}`, {
            uid,
            title: args.title,
          });
        },
      };
    },
  });

  const updateAlertRule = approvedChange<RuleSettings & { uid: string; paused?: boolean }>({
    name: 'update_alert_rule',
    dropsEmptyTexts: true,
    description: `Changes a Grafana alert rule. ${DECIDED_IN_CARD} Send only the settings that change, and the summary and description too when they name an old value. Call get_alert_rule first.`,
    parameters: {
      type: 'object',
      properties: {
        uid: RULE_UID_PARAMETER,
        ...SETTINGS,
        labels: {
          ...SETTINGS.labels,
          description: 'Labels to add or change. The other labels stay. An empty text removes the label.',
        },
        paused: {
          type: 'boolean',
          description: 'true stops the evaluation, false starts it again. Only together with another change.',
        },
      },
      required: ['uid'],
      additionalProperties: false,
    },
    prepare: async ({ uid, paused, ...args }, { signal }) => {
      const rule = await getRule(client, uid, signal);
      await requireUnlocked(client, rule, signal);
      const group = groupOf(rule);
      if (args.interval && group !== undefined) {
        // grafana answers with success and keeps the old interval
        throw new ToolFailure(
          `The interval belongs to the evaluation group ${quoted(group)}, and Grafana does not change it for one rule. The user can change it for the whole group in the alerting pages of Grafana.`
        );
      }
      const condition = changesCondition(args) ? requireSimple(rule, client) : undefined;
      const next = condition && changeCondition(condition, args);
      const patch: MergePatch = {
        ...buildSettings(args),
        ...(paused !== undefined && { paused }),
        ...(condition && next && { expressions: changedParts(buildExpressions(condition), buildExpressions(next)) }),
      };
      const folder = await nameFolder(client, rule.folderUid, signal);
      const asked = { ...rule, spec: readSpec(mergePatch(rule.spec, patch)) };
      const before = fieldsOf(rule, folder);
      const after = fieldsOf(asked, folder);
      const changed = changedSettings(before, after);
      if (changed.length === 0) {
        throw new ToolFailure('The rule already has these settings, so there is nothing to change.');
      }
      if (changed.every((setting) => setting === 'paused')) {
        // grafana answers with success and keeps the old state
        throw new ToolFailure(
          'Grafana does not store a change of paused when nothing else changes. The user can pause or resume the rule in the alerting pages of Grafana.'
        );
      }
      requireAsAsked(asked, await patchRule(client, rule, patch, { dryRun: true, signal }));
      const test = next && (await testCondition(client, next, marks, signal));
      return {
        card: {
          title: 'Change an alert rule',
          target: describeRule(rule),
          changes: [...cardChanges(before, after), ...(test ? [{ setting: 'test', before: null, after: test }] : [])],
        },
        check: (now) => recheckRule(client, rule, now),
        send: async (context) => {
          requireAsAsked(asked, await patchRule(client, rule, patch, { dryRun: false, signal: context.signal }), true);
          const text = `The alert rule ${quotedName(uid)} was changed: ${changed.join(', ')}.${test ? ` ${test}` : ''}`;
          return done(context, text, { uid, title: args.title || rule.spec.title });
        },
      };
    },
  });

  const deleteAlertRule = approvedChange<{ uid: string }>({
    name: 'delete_alert_rule',
    description: `Deletes a Grafana alert rule. ${DECIDED_IN_CARD} To stop its notifications for some time use create_silence.`,
    parameters: {
      type: 'object',
      properties: { uid: RULE_UID_PARAMETER },
      required: ['uid'],
      additionalProperties: false,
    },
    prepare: async ({ uid }, { signal }) => {
      const rule = await getRule(client, uid, signal);
      await requireUnlocked(client, rule, signal);
      const folder = await nameFolder(client, rule.folderUid, signal);
      return {
        card: {
          title: 'Delete an alert rule',
          target: describeRule(rule),
          changes: cardChanges(fieldsOf(rule, folder), []),
        },
        check: (now) => recheckRule(client, rule, now),
        send: async (context) => {
          await deleteRule(client, rule, context.signal);
          return toolResult(`The alert rule ${quotedName(uid)} was deleted.`, { maxChars: context.maxResultChars });
        },
      };
    },
  });

  return [createAlertRule, updateAlertRule, deleteAlertRule];
}

function done(context: ToolContext, text: string, rule: { uid: string; title: string }) {
  return toolResult(text, { maxChars: context.maxResultChars, display: ruleLink(rule) });
}

const changesCondition = ({ query, reducer, operator, threshold, window }: RuleSettings) =>
  Boolean(query || reducer || operator || window) || threshold !== undefined;

function requireSimple({ spec }: AlertRule, client: AlertingClient): Condition {
  const condition = readCondition(spec.expressions, client.listDataSources());
  if (!condition) {
    throw new ToolFailure(
      'The queries of this rule have another structure than the one that these tools write, so query, reducer, operator, threshold and window cannot be changed here. The user can change them in the alerting pages of Grafana. The other settings can be changed here.'
    );
  }
  return condition;
}

/** Empty texts count as left out, because weak models fill every parameter. */
function changeCondition(condition: Condition, args: RuleSettings): Condition {
  const next = {
    source: condition.source,
    query: args.query || condition.query,
    reducer: args.reducer || condition.reducer,
    operator: args.operator || condition.operator,
    threshold: args.threshold ?? condition.threshold,
    window: args.window ? readDuration('window', args.window, 1) : condition.window,
  };
  requireQuery(next);
  return next;
}

/** The settings beside the query, as a part of a new rule and as a merge patch. */
function buildSettings({ title, interval, pending_period, labels, summary, description, contact_point }: RuleSettings) {
  if (title) {
    requireLine('title', title);
    if (title.length > MAX_TITLE) {
      throw new ToolFailure(`The title has ${title.length} characters, and the limit is ${MAX_TITLE}.`);
    }
  }
  if (contact_point) {
    requireLine('contact_point', contact_point);
  }
  const annotations = Object.entries({ summary, description }).filter(([name, text]) => {
    requireReadable(name, text ?? '');
    return text;
  });
  const written = Object.entries(labels ?? {}).map(([name, value]) => {
    requireLine('A label name', name);
    requireLine(`The label ${quoted(name)}`, value);
    if (name === '' || name.startsWith('__') || ['alertname', 'grafana_folder'].includes(name)) {
      throw new ToolFailure(`The label name ${quoted(name)} belongs to Grafana. Use another one.`);
    }
    return [name, value || null];
  });
  return {
    ...(title && { title }),
    ...(interval && { trigger: { interval: readDuration('interval', interval, 1) } }),
    ...(pending_period && { for: readDuration('pending_period', pending_period, 0) }),
    ...(written.length > 0 && { labels: Object.fromEntries(written) }),
    ...(annotations.length > 0 && { annotations: Object.fromEntries(annotations) }),
    // a rule has either a contact point or a policy tree
    ...(contact_point && {
      notificationSettings: { type: 'SimplifiedRouting', receiver: contact_point, routingTree: null },
    }),
  };
}

/** What a JSON merge patch makes of `target`. */
function mergePatch(target: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const merged = new Map(Object.entries(isObject(target) ? target : {}));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      merged.delete(key);
    } else {
      merged.set(key, isObject(value) ? mergePatch(merged.get(key), value) : value);
    }
  }
  return Object.fromEntries(merged);
}
