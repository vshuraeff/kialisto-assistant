import React, { useEffect, useState, type SubmitEvent } from 'react';
import { css } from '@emotion/css';
import { OrgRole } from '@grafana/data';
import { config, getBackendSrv } from '@grafana/runtime';
import {
  Badge,
  Banner,
  Button,
  ConfirmModal,
  Field,
  Input,
  RadioButtonGroup,
  Stack,
  Switch,
  Text,
  TextArea,
  useStyles2,
} from '@grafana/ui';

import { requestOptions } from '../chat/backendStorage';
import { PLUGIN_ID } from '../constants';
import {
  ASSISTANT_MODES,
  SCOPES,
  parseList,
  parseQuickstart,
  parseRule,
  parseSkill,
  toErrorBody,
  type AssistantMode,
  type ErrorBody,
  type Parser,
  type Quickstart,
  type QuickstartFields,
  type Rule,
  type RuleFields,
  type Scope,
  type Skill,
  type SkillFields,
} from '../contracts';
import { isObject } from '../contracts/parse';
import { refreshKnowledgeAfterEdit } from '../knowledge/source';
import { useEditorDraft } from './useEditorDraft';

type RecordKind = 'rules' | 'skills' | 'quickstarts';
type Item = Rule | Skill | Quickstart;
type Fields = RuleFields | SkillFields | QuickstartFields;

const editors: Record<
  RecordKind,
  {
    label: string;
    title: string;
    purpose: string;
    example: string;
    parse: Parser<Item>;
  }
> = {
  rules: {
    label: 'preference',
    title: 'Reply preferences',
    purpose: 'Tell the assistant how you like it to answer across chats.',
    example: 'Start with a short summary and give times in UTC.',
    parse: parseRule,
  },
  skills: {
    label: 'command',
    title: 'Reusable commands',
    purpose:
      'Save steps for a task you repeat. Type / in chat to insert them, or let the assistant use them when relevant.',
    example: 'List firing alerts, group them by service and highlight new ones.',
    parse: parseSkill,
  },
  quickstarts: {
    label: 'starter',
    title: 'Conversation starters',
    purpose:
      'Add a button under Quickstarts in new chats. It fills in a message and selects a mode. You decide when to send it.',
    example: 'Which services had the most errors in the last hour?',
    parse: parseQuickstart,
  },
};
const scopeLabel: Record<Scope, string> = { user: 'Personal', org: 'Shared' };
const modeLabels: Record<AssistantMode, string> = {
  chat: 'Chat',
  dashboard: 'Dashboard',
  investigation: 'Investigation',
  learn: 'Learn',
};
const modeOptions = ASSISTANT_MODES.map((value) => ({ value, label: modeLabels[value] }));
const getStyles = () => ({
  root: css({ width: '100%', minWidth: 0 }),
  fieldset: css({ border: 0, margin: 0, padding: 0, minWidth: 0 }),
  modes: css({ flexWrap: 'wrap' }),
  name: css({ minWidth: 0, overflowWrap: 'anywhere' }),
});

interface Draft {
  scope: Scope;
  item?: Item;
  name: string;
  description: string;
  content: string;
  enabled: boolean;
  mode: AssistantMode;
}

type Lists = Partial<Record<Scope, { items: Item[] } | { error: ErrorBody }>>;

function newDraft(scope: Scope, item?: Item): Draft {
  const defaults: Draft = { scope, item, name: '', description: '', content: '', enabled: true, mode: 'chat' };
  if (!item) {
    return defaults;
  }
  if ('title' in item) {
    return { ...defaults, name: item.title, description: item.description, content: item.prompt, mode: item.mode };
  }
  return {
    ...defaults,
    name: item.name,
    content: item.content,
    enabled: item.enabled,
    description: 'description' in item ? item.description : '',
  };
}

function fieldsOf(kind: RecordKind, { name, description, content, enabled, mode }: Draft): Fields {
  switch (kind) {
    case 'rules':
      return { name, content, enabled };
    case 'skills':
      return { name, description, content, enabled };
    case 'quickstarts':
      return { title: name, description, prompt: content, mode };
  }
}

function itemName(item: Item): string {
  return 'title' in item ? item.title : item.name;
}

function requestError(error: unknown, fallback: string): ErrorBody {
  return isObject(error) && typeof error.status === 'number' && error.status > 0
    ? toErrorBody(error.status, error.data)
    : { code: 'internal', message: fallback };
}

export function RecordEditors({ kind }: { kind: RecordKind }) {
  const user = config.bootData.user;
  return (
    <Editors
      key={JSON.stringify([kind, user.orgId, user.id, user.orgRole, user.isSignedIn])}
      kind={kind}
      admin={user.isSignedIn && user.orgRole === OrgRole.Admin}
    />
  );
}

function Editors({ kind, admin }: { kind: RecordKind; admin: boolean }) {
  const { parse, label, title, purpose, example } = editors[kind];
  const resource = `/api/plugins/${PLUGIN_ID}/resources/v1/${kind}`;
  const styles = useStyles2(getStyles);

  const [lists, setLists] = useState<Lists>({});
  const [refresh, setRefresh] = useState(0);
  const [draft, setDraft] = useState<Draft>();
  const [deleting, setDeleting] = useState<Item>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ErrorBody>();
  const [notice, setNotice] = useState('');
  const [createUnconfirmed, setCreateUnconfirmed] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const canMutate = (scope: Scope) => scope === 'user' || admin;
  const stale = problem?.code === 'version_conflict' || problem?.code === 'not_found';
  const dirty = Boolean(
    draft && JSON.stringify(fieldsOf(kind, draft)) !== JSON.stringify(fieldsOf(kind, newDraft(draft.scope, draft.item)))
  );
  useEditorDraft(dirty, busy);

  useEffect(() => {
    const abort = new AbortController();
    for (const scope of SCOPES) {
      getBackendSrv()
        .get<unknown>(`${resource}?scope=${scope}`, undefined, undefined, {
          ...requestOptions(),
          abortSignal: abort.signal,
        })
        .then((body) => {
          if (!abort.signal.aborted) {
            const { items } = parseList(parse)(body);
            setLists((lists) => ({ ...lists, [scope]: { items } }));
          }
        })
        .catch((failure) => {
          if (!abort.signal.aborted) {
            setLists((lists) => ({
              ...lists,
              [scope]: { error: requestError(failure, `Could not load ${scopeLabel[scope].toLowerCase()} ${label}s.`) },
            }));
          }
        });
    }
    return () => abort.abort();
  }, [resource, parse, label, refresh]);

  function reloadLists() {
    setLists({});
    setRefresh((value) => value + 1);
  }

  function reportFailure(error: unknown, fallback: string) {
    const failure = requestError(error, fallback);
    setProblem(failure);
    if (failure.code === 'version_conflict' || failure.code === 'not_found' || failure.code === 'identity_missing') {
      reloadLists();
    }
    return failure;
  }

  function updateList(scope: Scope, id: string, replacement?: Item) {
    setLists((lists) => {
      const list = lists[scope];
      if (!list || 'error' in list) {
        return lists;
      }
      const others = list.items.filter((item) => item.id !== id);
      return { ...lists, [scope]: { items: replacement ? [replacement, ...others] : others } };
    });
  }

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || busy || !canMutate(draft.scope) || stale || createUnconfirmed) {
      return;
    }
    const { scope, item } = draft;
    const fields = fieldsOf(kind, draft);
    setBusy(true);
    setProblem(undefined);
    setNotice('');
    try {
      const backend = getBackendSrv();
      const saved = parse(
        item
          ? await backend.put<unknown>(
              `${resource}/${encodeURIComponent(item.id)}`,
              { ...fields, version: item.version },
              requestOptions()
            )
          : await backend.post<unknown>(resource, { ...fields, scope }, requestOptions())
      );
      updateList(scope, saved.id, saved);
      refreshKnowledgeAfterEdit();
      setDraft(undefined);
      setNotice(`Saved ${label}.`);
    } catch (error) {
      const failure = reportFailure(error, `Could not confirm the ${label} was saved. Your draft is still open.`);
      if (!item && failure.code === 'internal') {
        setCreateUnconfirmed(true);
        reloadLists();
        refreshKnowledgeAfterEdit();
      }
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!deleting || busy || !canMutate(deleting.scope)) {
      return;
    }
    const { id, scope, version } = deleting;
    setBusy(true);
    setProblem(undefined);
    setNotice('');
    try {
      await getBackendSrv().delete(
        `${resource}/${encodeURIComponent(id)}?version=${version}`,
        undefined,
        requestOptions()
      );
      updateList(scope, id);
      refreshKnowledgeAfterEdit();
      setNotice(`Deleted ${label}.`);
    } catch (error) {
      reportFailure(error, `Could not confirm the ${label} was deleted.`);
    } finally {
      setBusy(false);
      setDeleting(undefined);
    }
  }

  function open(next: Draft) {
    setDraft(next);
    setProblem(undefined);
    setNotice('');
  }

  function closeDraft() {
    setConfirmDiscard(false);
    setDraft(undefined);
    setProblem(undefined);
    setCreateUnconfirmed(false);
  }

  const quickstart = kind === 'quickstarts';
  const skill = kind === 'skills';
  const readOnly = draft !== undefined && !canMutate(draft.scope);

  return (
    <div className={styles.root}>
      <Stack direction="column" gap={2}>
        <Stack direction="column" gap={0.5}>
          <Stack alignItems="center" wrap="wrap">
            <Text element="h3" variant="h5">
              {title}
            </Text>
            <Badge text="Optional" color="blue" />
          </Stack>
          <Text color="secondary">{purpose}</Text>
        </Stack>
        {problem && (
          <Banner variant="error" title={problem.message}>
            {stale &&
              (draft
                ? 'Your draft is still open. Copy your edits before closing, then reopen the saved record to work from the current version.'
                : 'Review the refreshed list before trying again.')}
            {createUnconfirmed && 'Close this draft and check the refreshed list before creating another record.'}
          </Banner>
        )}
        {notice && <Banner variant="success" title={notice} />}
        {draft ? (
          <form onSubmit={save} autoComplete="off">
            <Stack direction="column" gap={2}>
              <Text element="h4" variant="h6">
                {draft.item ? (readOnly ? 'View' : 'Edit') : 'New'} {label}
              </Text>
              <Text color="secondary">
                {draft.scope === 'user'
                  ? 'Personal · Visible only to you'
                  : 'Shared with everyone in this organization'}
                {readOnly && ' · Only organization admins can make changes'}
              </Text>
              <fieldset disabled={busy} className={styles.fieldset}>
                <Field
                  label={quickstart ? 'Title' : 'Name'}
                  description={
                    skill
                      ? 'For /alert-summary, enter alert-summary. Use up to 64 lowercase letters, digits or hyphens. Start with a letter or digit.'
                      : quickstart
                        ? 'The button label in a new chat.'
                        : 'A short label, such as Time format.'
                  }
                >
                  <Input
                    value={draft.name}
                    readOnly={readOnly}
                    required
                    pattern={skill ? '[a-z0-9][a-z0-9\\-]{0,63}' : undefined}
                    onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
                  />
                </Field>
                {(skill || quickstart) && (
                  <Field
                    label="Description"
                    description={
                      skill
                        ? 'Describe when to use this command so you and the assistant can find it.'
                        : 'Optional hint below the button.'
                    }
                  >
                    <Input
                      value={draft.description}
                      readOnly={readOnly}
                      required={skill}
                      onChange={(event) => setDraft({ ...draft, description: event.currentTarget.value })}
                    />
                  </Field>
                )}
                <Field label={quickstart ? 'Starting message' : skill ? 'Steps' : 'Instruction'}>
                  <TextArea
                    rows={6}
                    placeholder={example}
                    required
                    readOnly={readOnly}
                    value={draft.content}
                    onChange={(event) => setDraft({ ...draft, content: event.currentTarget.value })}
                  />
                </Field>
                {quickstart ? (
                  <Field
                    label="Mode"
                    description="Use Chat for questions, Dashboard to build panels, Investigation to find causes or Learn for explanations."
                  >
                    <RadioButtonGroup
                      aria-label="Mode"
                      className={styles.modes}
                      size="sm"
                      options={modeOptions}
                      value={draft.mode}
                      disabled={readOnly || busy}
                      onChange={(mode) => setDraft({ ...draft, mode })}
                    />
                  </Field>
                ) : (
                  <Field
                    label="Enabled"
                    description={
                      skill
                        ? 'Turn off to keep these steps without offering them in chat.'
                        : 'Turn off to save this preference without applying it.'
                    }
                  >
                    <Switch
                      value={draft.enabled}
                      disabled={readOnly || busy}
                      onChange={(event) => setDraft({ ...draft, enabled: event.currentTarget.checked })}
                    />
                  </Field>
                )}
              </fieldset>
              <Stack gap={1} wrap="wrap">
                {!readOnly && (
                  <Button type="submit" disabled={busy || stale || createUnconfirmed}>
                    {busy ? 'Saving…' : `Save ${label}`}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => (dirty ? setConfirmDiscard(true) : closeDraft())}
                >
                  {readOnly || stale || createUnconfirmed ? 'Close' : 'Cancel'}
                </Button>
              </Stack>
            </Stack>
          </form>
        ) : (
          SCOPES.map((scope) => {
            const list = lists[scope];
            const canEdit = canMutate(scope);
            return (
              <Stack key={scope} direction="column" gap={1}>
                <Stack alignItems="center" justifyContent="space-between" gap={1} wrap="wrap">
                  <Text element="h4" variant="h6">
                    {scopeLabel[scope]}
                  </Text>
                  {canEdit && (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="plus"
                      aria-label={`New ${scopeLabel[scope].toLowerCase()} ${label}`}
                      disabled={!list || 'error' in list || busy}
                      onClick={() => open(newDraft(scope))}
                    >
                      New {label}
                    </Button>
                  )}
                </Stack>
                <Text color="secondary" variant="bodySmall">
                  {scope === 'user'
                    ? skill
                      ? 'Only you see these. An enabled personal command takes priority over a shared one with the same name.'
                      : 'Only you see and use these.'
                    : admin
                      ? 'Your changes apply to everyone in this organization.'
                      : 'Shared with everyone here. Only organization admins can make changes.'}
                </Text>
                {!list ? (
                  <Text color="secondary">Loading {label}s…</Text>
                ) : 'error' in list ? (
                  <Banner
                    variant="warning"
                    title={
                      scope === 'user' && list.error.code === 'identity_missing'
                        ? 'Private identity unavailable'
                        : `Could not load ${scopeLabel[scope].toLowerCase()} ${label}s`
                    }
                  >
                    <Stack direction="column" alignItems="flex-start" gap={1}>
                      <span>{list.error.message}</span>
                      <Button size="sm" variant="secondary" onClick={reloadLists}>
                        Retry
                      </Button>
                    </Stack>
                  </Banner>
                ) : !list.items.length ? (
                  <Stack direction="column" gap={0.5}>
                    <Text>
                      No {scopeLabel[scope].toLowerCase()} {label}s.
                    </Text>
                    {scope === 'user' && (
                      <Text color="secondary">
                        {quickstart
                          ? 'Type your own question or save one like'
                          : skill
                            ? 'Write the steps in chat or save a command like'
                            : 'Use the usual reply style or add a preference like'}{' '}
                        “{example}”
                      </Text>
                    )}
                  </Stack>
                ) : (
                  <Stack role="list" direction="column" gap={1}>
                    {list.items.map((item) => {
                      const name = itemName(item);
                      return (
                        <Stack
                          role="listitem"
                          key={item.id}
                          alignItems="center"
                          justifyContent="space-between"
                          gap={1}
                          wrap="wrap"
                        >
                          <div className={styles.name}>
                            <Text weight="medium">{name}</Text>{' '}
                            <Text color="secondary" variant="bodySmall">
                              {'enabled' in item ? (item.enabled ? 'Enabled' : 'Disabled') : modeLabels[item.mode]}
                            </Text>
                          </div>
                          <Stack gap={1} wrap="wrap">
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={busy}
                              aria-label={`${canEdit ? 'Edit' : 'View'} ${name}`}
                              onClick={() => open(newDraft(scope, item))}
                            >
                              {canEdit ? 'Edit' : 'View'}
                            </Button>
                            {canEdit && (
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                aria-label={`Delete ${name}`}
                                onClick={() => setDeleting(item)}
                              >
                                Delete
                              </Button>
                            )}
                          </Stack>
                        </Stack>
                      );
                    })}
                  </Stack>
                )}
              </Stack>
            );
          })
        )}
      </Stack>
      {confirmDiscard && (
        <ConfirmModal
          isOpen
          title="Discard unsaved changes?"
          body="Your changes to this record will be lost."
          confirmText="Discard changes"
          confirmVariant="destructive"
          onConfirm={closeDraft}
          onDismiss={() => setConfirmDiscard(false)}
        />
      )}
      {deleting && (
        <ConfirmModal
          isOpen
          title={`Delete ${label}?`}
          body={`Permanently delete “${itemName(deleting)}” from ${scopeLabel[deleting.scope].toLowerCase()} ${label}s?`}
          confirmText="Delete"
          confirmVariant="destructive"
          disabled={busy}
          onConfirm={remove}
          onDismiss={() => {
            if (!busy) {
              setDeleting(undefined);
            }
          }}
        />
      )}
    </div>
  );
}
