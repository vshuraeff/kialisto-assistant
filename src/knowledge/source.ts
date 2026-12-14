import { config, getBackendSrv } from '@grafana/runtime';

import { untilAborted } from '../agent/modelRequest';
import type { AssistantSource } from '../assistant/source';
import { OTHER_USER } from '../assistant/viewer';
import { requestOptions } from '../chat/backendStorage';
import { PLUGIN_ID } from '../constants';
import {
  SCOPES,
  parseList,
  parseQuickstart,
  parseRule,
  parseSkill,
  toErrorBody,
  toolResult,
  type Parser,
  type Quickstart,
  type ReadTool,
  type Rule,
  type Scope,
  type Skill,
} from '../contracts';
import { isObject } from '../contracts/parse';

type Records = { rules: Rule; skills: Skill; quickstarts: Quickstart };
type Kind = keyof Records;
type Load<T> = { items?: T[]; failure?: 'identity' | 'other user' | 'forbidden' | 'unavailable' };
type ScopedRecords = { [K in Kind]?: Load<Records[K]> };

const kinds = ['rules', 'skills', 'quickstarts'] as const;
const parsers: { [K in Kind]: Parser<Records[K]> } = {
  rules: parseRule,
  skills: parseSkill,
  quickstarts: parseQuickstart,
};
const root = `/api/plugins/${PLUGIN_ID}/resources/v1`;
const REFRESH_MS = 2800;
const MAX_RULE_CHARS = 8000;
const MAX_SKILL_INDEX_CHARS = 3000;
const empty: Record<Scope, ScopedRecords> = { user: {}, org: {} };
const listeners = new Set<() => void>();

let scopeKey: string | undefined;
let records = empty;
const emptyKnowledge = prepareKnowledge(empty);
let knowledge = emptyKnowledge;
let revision = 0;

function identity() {
  const { orgId, id, isSignedIn } = config.bootData.user;
  return JSON.stringify([orgId, id, isSignedIn]);
}

function publish() {
  listeners.forEach((listener) => listener());
}

function currentRecords() {
  return scopeKey === identity() ? records : empty;
}

function currentKnowledge() {
  return scopeKey === identity() ? knowledge : emptyKnowledge;
}

function effectiveSkills(found: typeof records): Skill[] {
  const enabledByName = new Map<string, Skill>();
  for (const skill of [...(found.org.skills?.items ?? []), ...(found.user.skills?.items ?? [])]) {
    if (skill.enabled) {
      enabledByName.set(skill.name, skill);
    }
  }
  return [...enabledByName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function failureKind(error: unknown): NonNullable<Load<never>['failure']> {
  if (isObject(error) && typeof error.status === 'number') {
    const code = toErrorBody(error.status, error.data).code;
    if (code === 'identity_changed') {
      return 'other user';
    }
    if (code === 'identity_missing' || error.status === 401) {
      return 'identity';
    }
    if (code === 'forbidden' || error.status === 403) {
      return 'forbidden';
    }
  }
  return 'unavailable';
}

async function refresh(signal: AbortSignal) {
  if (signal.aborted) {
    return;
  }
  const key = identity();
  if (scopeKey !== key) {
    scopeKey = key;
    records = { user: {}, org: {} };
    knowledge = emptyKnowledge;
    publish();
  }
  const request = ++revision;
  if (!config.bootData.user.isSignedIn) {
    return;
  }
  const previous = records;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(REFRESH_MS)]);
  const [user, org] = await Promise.all([loadScope('user'), loadScope('org')]);
  if (!signal.aborted && request === revision && key === identity()) {
    records = { user, org };
    knowledge = prepareKnowledge(records);
    publish();
  }

  async function loadScope(scope: Scope): Promise<ScopedRecords> {
    const [rules, skills, quickstarts] = await Promise.all([
      load(scope, 'rules'),
      load(scope, 'skills'),
      load(scope, 'quickstarts'),
    ]);
    return { rules, skills, quickstarts };
  }

  async function load<K extends Kind>(scope: Scope, kind: K): Promise<Load<Records[K]>> {
    try {
      const body = await untilAborted(
        getBackendSrv().get<unknown>(`${root}/${kind}?scope=${scope}`, undefined, undefined, {
          ...requestOptions(),
          abortSignal: deadline,
        }),
        deadline
      );
      const { items } = parseList(parsers[kind])(body);
      if (items.some((item) => item.scope !== scope)) {
        throw new Error('Unexpected record scope');
      }
      return { items };
    } catch (error) {
      const failure = failureKind(error);
      const items = failure === 'unavailable' ? previous[scope][kind]?.items : undefined;
      return { items, failure };
    }
  }
}

function scopeName(scope: Scope) {
  return scope === 'org' ? 'Organization' : 'Personal';
}

function prepareKnowledge(found: typeof records) {
  const enabledRules = [...(found.org.rules?.items ?? []), ...(found.user.rules?.items ?? [])].filter(
    ({ enabled }) => enabled
  );
  const rules = fitSection(
    enabledRules,
    'Saved rules',
    'rule',
    MAX_RULE_CHARS,
    ({ scope, name, content }) => `[${scopeName(scope)} rule] ${name}\n${content}`
  );
  const skills = fitSection(
    effectiveSkills(found),
    'Saved skills (use load_skill with the exact name)',
    'skill',
    MAX_SKILL_INDEX_CHARS,
    ({ name, description }) => `${name} — ${description}`
  );
  return {
    instructions: [rules.text, skills.text].filter(Boolean).join('\n\n'),
    skills: skills.selected,
    omittedRules: rules.omitted,
    omittedSkills: skills.omitted.length,
  };
}

function fitSection<T>(
  items: T[],
  heading: string,
  noun: 'rule' | 'skill',
  limit: number,
  format: (item: T) => string
) {
  const selected: T[] = [];
  const omitted: T[] = [];
  if (!items.length) {
    return { selected, omitted, text: '' };
  }
  const intro = `${heading}\n\n`;
  const footer = (count: number) =>
    `Omitted ${count} saved ${noun}${count === 1 ? '' : 's'} because of the size limit.`;
  const entries = items.map((item) => ({ item, block: `${format(item)}\n\n` }));
  const completeLength = entries.reduce((total, { block }) => total + block.length, intro.length);
  let used = intro.length + (completeLength > limit ? footer(items.length).length : 0);
  const visible: string[] = [];
  for (const { item, block } of entries) {
    if (used + block.length > limit) {
      omitted.push(item);
    } else {
      used += block.length;
      visible.push(block);
      selected.push(item);
    }
  }
  return {
    selected,
    omitted,
    text: (intro + visible.join('') + (omitted.length ? footer(omitted.length) : '')).trimEnd(),
  };
}

const loadSkill: ReadTool<{ name: string }> = {
  name: 'load_skill',
  effect: 'read',
  readsState: false,
  description: 'Read a saved assistant skill document by its exact command name, without the slash.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string', description: 'Exact saved skill name without the slash.' } },
    required: ['name'],
    additionalProperties: false,
  },
  async execute({ name }, { maxResultChars }) {
    const skill = currentKnowledge().skills.find((item) => item.name === name);
    return toolResult(skill?.content ?? 'No available skill has that name.', {
      maxChars: maxResultChars,
      isError: !skill,
    });
  },
};

function problem() {
  const found = currentRecords();
  const { omittedRules, omittedSkills } = currentKnowledge();
  const messages: string[] = [];
  const scopedLoads = SCOPES.flatMap((scope) => kinds.map((kind) => found[scope][kind]));
  if (scopedLoads.some((load) => load?.failure === 'other user')) {
    messages.push(OTHER_USER);
  }
  if (kinds.some((kind) => found.user[kind]?.failure === 'identity')) {
    messages.push('Grafana could not verify your private identity. Personal records are unavailable.');
  }
  if (kinds.some((kind) => found.org[kind]?.failure === 'identity')) {
    messages.push('Grafana could not verify access to shared assistant records.');
  }
  if (scopedLoads.some((load) => load?.failure === 'forbidden')) {
    messages.push('Some assistant records are unavailable because access was refused.');
  }
  if (SCOPES.some((scope) => found[scope].rules?.failure === 'unavailable')) {
    const lastKnown = SCOPES.some(
      (scope) =>
        found[scope].rules?.failure === 'unavailable' && found[scope].rules?.items?.some(({ enabled }) => enabled)
    );
    const anyEnabled = SCOPES.some((scope) => found[scope].rules?.items?.some(({ enabled }) => enabled));
    messages.push(
      lastKnown
        ? 'Some saved rules could not be refreshed. Chat is using the last loaded rules where available.'
        : anyEnabled
          ? 'Some saved rules could not be loaded. Chat is using the rules that were available.'
          : 'Saved rules could not be loaded. Chat is continuing without them.'
    );
  }
  if (
    SCOPES.some(
      (scope) => found[scope].skills?.failure === 'unavailable' || found[scope].quickstarts?.failure === 'unavailable'
    )
  ) {
    messages.push('Some skills or quickstarts could not be refreshed.');
  }
  if (omittedRules.length) {
    const names = omittedRules.map(({ name, scope }) => `${scopeName(scope)} “${name}”`);
    messages.push(`Chat omitted these saved rules because of the size limit. ${names.join(', ')}.`);
  }
  if (omittedSkills) {
    messages.push(
      `Chat omitted ${omittedSkills} saved skill${omittedSkills === 1 ? '' : 's'} because of the size limit.`
    );
  }
  return messages.length ? messages.join(' ') : undefined;
}

export const knowledgeSource = {
  refresh,
  instructions: () => currentKnowledge().instructions,
  tools: () => (currentKnowledge().skills.length ? [loadSkill] : []),
  commands: () =>
    currentKnowledge().skills.map(({ name, description, content }) => ({ name, description, prompt: content })),
  quickstarts() {
    const found = currentRecords();
    return SCOPES.flatMap((scope) => found[scope].quickstarts?.items ?? []);
  },
  problem,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
} satisfies AssistantSource;

export function refreshKnowledgeAfterEdit() {
  // editors can open before a chat has requested saved context.
  if (scopeKey === identity()) {
    void refresh(new AbortController().signal);
  }
}
