import { ToolFailure } from '../query/request';
import { quoted } from '../query/text';
import type { AlertingClient } from './client';
import { findSequence, getRule, requireSameRule, type AlertRule } from './ruleApi';

const PROVENANCE = 'grafana.com/provenance';
const MANAGER_MARKS = ['grafana.app/managedBy', 'grafana.app/managerId'];

/** What Grafana 13.4.0 writes on a rule that people edit. Everything else can be the mark of another owner. */
const KNOWN_METADATA = [
  ...['name', 'namespace', 'uid', 'resourceVersion', 'generation', 'creationTimestamp'],
  ...['labels', 'annotations', 'managedFields'],
];
const KNOWN_ANNOTATIONS = [
  PROVENANCE,
  ...['grafana.app/folder', 'grafana.app/createdBy', 'grafana.app/updatedBy', 'grafana.app/updatedTimestamp'],
  ...['grafana.app/message', 'grafana.com/updatedBy', 'grafana.com/updateTimestamp'],
];
const KNOWN_LABELS = ['grafana.app/folder', 'grafana.com/group', 'grafana.com/group-index'];

/**
 * Why the rule must not be changed, as the end of a sentence about it. Grafana accepts such a change on the route for
 * single rules, also for a provisioned rule, so this is the only check.
 */
export async function findLock(
  client: AlertingClient,
  rule: AlertRule,
  signal: AbortSignal
): Promise<string | undefined> {
  return findMark(rule) ?? (await findMembership(client, rule.uid, signal));
}

export async function requireUnlocked(client: AlertingClient, rule: AlertRule, signal: AbortSignal): Promise<void> {
  refuseLocked(rule.uid, await findLock(client, rule, signal));
}

/**
 * The same check right before the write, and whether the rule is still the one of the card. The sequences can have many
 * pages, so they come first: nothing may stand between reading the rule and the write.
 */
export async function recheckRule(client: AlertingClient, shown: AlertRule, signal: AbortSignal): Promise<void> {
  refuseLocked(shown.uid, await findMembership(client, shown.uid, signal));
  const now = await getRule(client, shown.uid, signal);
  refuseLocked(shown.uid, findMark(now));
  requireSameRule(shown, now);
}

function refuseLocked(uid: string, lock: string | undefined): void {
  if (lock) {
    throw new ToolFailure(
      `The rule ${quoted(uid)} cannot be changed or deleted here, because ${lock}. It has to be changed where it comes from. Tell the user.`
    );
  }
}

async function findMembership(
  client: AlertingClient,
  ruleUid: string,
  signal: AbortSignal
): Promise<string | undefined> {
  try {
    const sequence = await findSequence(client, ruleUid, signal);
    return sequence === undefined ? undefined : `it is a member of the rule sequence ${quoted(sequence)}`;
  } catch (error) {
    if (error instanceof ToolFailure) {
      return `it is not known whether it belongs to a rule sequence (${error.message})`;
    }
    throw error;
  }
}

function findMark({ metadata, annotations, labels, spec }: AlertRule): string | undefined {
  if (annotations[PROVENANCE]) {
    return `it is provisioned (provenance ${quoted(annotations[PROVENANCE])})`;
  }
  const manager = MANAGER_MARKS.find((name) => annotations[name]);
  if (manager) {
    return `it is managed by ${quoted(annotations[manager])}`;
  }
  // names with two underscores in front belong to grafana, for example __grafana_origin on the rule of a plugin
  const ownerLabel = Object.entries(spec.labels ?? {}).find(([name]) => name.startsWith('__'));
  if (ownerLabel) {
    return `it has the label ${quoted(ownerLabel[0])} with the value ${quoted(ownerLabel[1])}, so a plugin or Grafana itself owns it`;
  }
  const unknown =
    findUnknown(metadata, KNOWN_METADATA) ??
    findUnknown(annotations, KNOWN_ANNOTATIONS) ??
    findUnknown(labels, KNOWN_LABELS);
  return unknown === undefined ? undefined : `it has the mark ${quoted(unknown)}, whose meaning is not known here`;
}

function findUnknown(marks: Record<string, unknown>, known: readonly string[]): string | undefined {
  return Object.keys(marks).find((name) => !known.includes(name));
}
