import { arrayOf, boolean, jsonObject, nonEmptyString, object, optional, string } from '../../contracts/parse';
import { getJson, pathSegment, send, ToolFailure } from '../query/request';
import { quoted } from '../query/text';
import { mapOf, readAnswer, withOthers } from './answers';
import { REFUSED, refusedOn, type AlertingClient } from './client';
import { omitAddresses } from './contactPoints';

const API = 'rules.alerting.grafana.app/v1beta1';
const MAX_SEQUENCE_PAGES = 20;

/** An annotation of a rule, which Grafana repeats as a label. */
export const FOLDER = 'grafana.app/folder';

interface RuleExpression {
  datasourceUID?: string;
  relativeTimeRange?: { from: string; to: string };
  model: Record<string, unknown>;
  /** Its result decides whether the rule fires. */
  source?: boolean;
}

interface KnownSpec {
  title: string;
  trigger: { interval: string };
  for?: string;
  keepFiringFor?: string;
  paused?: boolean;
  noDataState?: string;
  execErrState?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  notificationSettings?: { receiver?: string; routingTree?: string } & Record<string, unknown>;
  expressions: Record<string, RuleExpression>;
}

/** With the fields that are not known here. */
export type RuleSpec = KnownSpec & Record<string, unknown>;

/** An alert rule as the route for single rules gives it. */
export interface AlertRule {
  /** The name that the other tools and routes use. */
  uid: string;
  /** Another rule that gets the same uid later has another one. */
  id: string;
  /** Grows with every change. */
  version: string;
  folderUid: string;
  metadata: Record<string, unknown>;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  spec: RuleSpec;
}

// a field may be missing, but one in another form must not pass for a missing one: it can be the mark of an owner
const parseSpec = withOthers(
  object<KnownSpec>({
    title: string,
    trigger: withOthers(object<KnownSpec['trigger']>({ interval: string })),
    for: optional(string),
    keepFiringFor: optional(string),
    paused: optional(boolean),
    noDataState: optional(string),
    execErrState: optional(string),
    labels: optional(mapOf(string)),
    annotations: optional(mapOf(string)),
    notificationSettings: optional(
      withOthers(
        object<{ receiver?: string; routingTree?: string }>({
          receiver: optional(string),
          routingTree: optional(string),
        })
      )
    ),
    expressions: mapOf(
      withOthers(
        object<RuleExpression>({
          datasourceUID: optional(string),
          relativeTimeRange: optional(withOthers(object<{ from: string; to: string }>({ from: string, to: string }))),
          model: jsonObject,
          source: optional(boolean),
        })
      )
    ),
  })
);

interface KnownMetadata {
  name: string;
  uid: string;
  resourceVersion: string;
  labels?: Record<string, string>;
  annotations: Record<string, string> & { [FOLDER]: string };
}

const parseRule = object<{ metadata: KnownMetadata & Record<string, unknown>; spec: RuleSpec }>({
  metadata: withOthers(
    object<KnownMetadata>({
      name: nonEmptyString,
      uid: nonEmptyString,
      resourceVersion: nonEmptyString,
      labels: optional(mapOf(string)),
      annotations: (value, path) => ({
        ...mapOf(string)(value, path),
        ...object<{ [FOLDER]: string }>({ [FOLDER]: nonEmptyString })(value, path),
      }),
    })
  ),
  spec: parseSpec,
});

export type MergePatch = Record<string, unknown>;

const resourcePath = (client: AlertingClient, kind: string) =>
  `/apis/${API}/namespaces/${pathSegment(client.namespace())}/${kind}`;
const rulePath = (client: AlertingClient, uid: string) => `${resourcePath(client, 'alertrules')}/${pathSegment(uid)}`;
const DRY_RUN = '?dryRun=All';

export const groupOf = ({ labels }: Pick<AlertRule, 'labels'>): string | undefined => labels['grafana.com/group'];

export const readSpec = (spec: unknown): RuleSpec => readAnswer(parseSpec, spec, 'the settings of an alert rule');

function readRule(answer: unknown, expectedUid: string, afterWrite = false): AlertRule {
  const { metadata, spec } = readAnswer(parseRule, answer, 'an alert rule', afterWrite);
  const { name: uid, uid: id, resourceVersion: version, labels = {}, annotations } = metadata;
  if (uid !== expectedUid) {
    throw new ToolFailure(
      `Grafana answered with the rule ${quoted(uid)} instead of ${quoted(expectedUid)}.`,
      afterWrite
    );
  }
  return { uid, id, version, folderUid: annotations[FOLDER], metadata, labels, annotations, spec };
}

export async function getRule(client: AlertingClient, uid: string, signal: AbortSignal): Promise<AlertRule> {
  const path = rulePath(client, uid);
  const answer = await send((deadline) => client.get(path, deadline).catch(refusedOn(404)), signal);
  if (answer === REFUSED) {
    throw new ToolFailure(
      `There is no Grafana-managed alert rule with the uid ${quoted(uid, 100)}. Call list_alert_rules for the uids. Recording rules are not supported.`
    );
  }
  return readRule(answer, uid);
}

/** The body of a new rule. Our code makes the uid, so an answer that got lost leaves a rule that can be found. */
export function newRule(folderUid: string, spec: Record<string, unknown>) {
  const uid = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
  return {
    apiVersion: API,
    kind: 'AlertRule',
    metadata: { name: uid, annotations: { [FOLDER]: folderUid } },
    spec,
  };
}

type NewRule = ReturnType<typeof newRule>;

interface WriteOptions {
  /** Grafana checks the rule and the rights, and answers with what it would store. */
  dryRun: boolean;
  signal: AbortSignal;
}

export async function createRule(
  client: AlertingClient,
  body: NewRule,
  { dryRun, signal }: WriteOptions
): Promise<AlertRule> {
  const path = `${resourcePath(client, 'alertrules')}${dryRun ? DRY_RUN : ''}`;
  const answer = await send((deadline) => client.post(path, body, deadline).catch(omitAddresses), signal);
  return readRule(answer, body.metadata.name, !dryRun);
}

/** Changes only the parts in `spec`, and only this version of the rule. */
export async function patchRule(
  client: AlertingClient,
  { uid, id, version }: AlertRule,
  spec: MergePatch,
  { dryRun, signal }: WriteOptions
): Promise<AlertRule> {
  const path = `${rulePath(client, uid)}${dryRun ? DRY_RUN : ''}`;
  const body = { metadata: { uid: id, resourceVersion: version }, spec };
  const answer = await send(
    (deadline) => client.patch(path, body, deadline).catch(refusedOn(409)).catch(omitAddresses),
    signal
  );
  if (answer === REFUSED) {
    throw changedMeanwhile();
  }
  const stored = readRule(answer, uid, !dryRun);
  if (stored.id !== id) {
    throw new ToolFailure(
      `Grafana answered with another instance of rule ${quoted(uid)}. Check the rule with the user.`,
      !dryRun
    );
  }
  return stored;
}

/** The route compares no version: the caller reads the rule right before. Nor is there a dry run here to rely on. */
export async function deleteRule(
  client: AlertingClient,
  { uid, id, version }: AlertRule,
  signal: AbortSignal
): Promise<void> {
  const answer = await send((deadline) => client.delete(rulePath(client, uid), deadline).catch(omitAddresses), signal);
  const deleted = readRule(answer, uid, true);
  if (deleted.id !== id || deleted.version !== version) {
    throw new ToolFailure(
      `Grafana deleted rule ${quoted(deleted.spec.title)} (${quoted(uid)}, immutable UID ${quoted(deleted.id)}, version ${quoted(deleted.version)}). The approval was for immutable UID ${quoted(id)}, version ${quoted(version)}. Check the deletion with the user before taking further action.`
    );
  }
}

export function requireSameRule(shown: AlertRule, now: AlertRule): void {
  if (shown.uid !== now.uid || shown.id !== now.id || shown.version !== now.version) {
    throw changedMeanwhile();
  }
}

function changedMeanwhile(): ToolFailure {
  return new ToolFailure(
    'Somebody changed this rule in the meantime, so the change was not made. Read it again with get_alert_rule, then make the call again.'
  );
}

interface RuleSequence {
  metadata: { name: string };
  spec: { recordingRules: Array<{ name: string }>; alertRules?: Array<{ name: string }> };
}

const parseName = object<{ name: string }>({ name: nonEmptyString });
const parseSequences = object<{ metadata: { continue?: string }; items: RuleSequence[] }>({
  metadata: object<{ continue?: string }>({ continue: optional(string) }),
  items: arrayOf(
    object<RuleSequence>({
      metadata: parseName,
      // grafana refuses a sequence without a recording rule, so only the other list can be missing
      spec: object<RuleSequence['spec']>({
        recordingRules: arrayOf(parseName),
        alertRules: optional(arrayOf(parseName)),
      }),
    })
  ),
});

/** The rule sequence that has this rule as a member. The rule itself does not show it. */
export async function findSequence(
  client: AlertingClient,
  ruleUid: string,
  signal: AbortSignal
): Promise<string | undefined> {
  let next = '';
  for (let page = 0; page < MAX_SEQUENCE_PAGES; page++) {
    const parameters = new URLSearchParams({ limit: '500', ...(next && { continue: next }) });
    const answer = await getJson(client, `${resourcePath(client, 'rulesequences')}?${parameters}`, signal);
    const { items, metadata } = readAnswer(parseSequences, answer, 'the list of rule sequences');
    const owner = items.find(({ spec: { recordingRules, alertRules = [] } }) =>
      [...recordingRules, ...alertRules].some(({ name }) => name === ruleUid)
    );
    if (owner) {
      return owner.metadata.name;
    }
    next = metadata.continue ?? '';
    if (!next) {
      return undefined;
    }
  }
  throw new ToolFailure('The list of rule sequences could not be read to its end.');
}
