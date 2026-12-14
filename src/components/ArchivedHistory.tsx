import { css, cx } from '@emotion/css';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { dateTimeFormat, dateTimeFormatTimeAgo, type GrafanaTheme2 } from '@grafana/data';
import { getBackendSrv, isFetchError } from '@grafana/runtime';
import { Button, ConfirmModal, Dropdown, IconButton, Menu, Modal, Stack, useStyles2 } from '@grafana/ui';

import { isOtherUser, OTHER_USER, viewer } from '../assistant/viewer';
import { refreshHistory } from '../chat/assistant';
import { requestOptions } from '../chat/backendStorage';
import { listedModelName, useModelChoice } from '../chat/modelChoice';
import { exactCost, money, summaryLabel, type UsageTotal } from '../chat/usage';
import { isProviderId, specOf } from '../config/providers';
import { PLUGIN_ID } from '../constants';
import { type Conversation, parseConversation } from '../contracts';
import { titleOf } from './historyProblem';
import { useChat } from './useChat';

interface ArchivedChat {
  conversationId: string;
  deletedMs: number;
  title: string;
  digest: string;
  provider: string;
  model: string;
  total: UsageTotal;
  hasContent: boolean;
}

interface ArchivedPage {
  items: ArchivedChat[];
  count: number;
  nextCursor?: string;
}

const route = '/api/plugins/' + PLUGIN_ID + '/resources/v1/deleted-chats';

function itemPath({ conversationId, deletedMs }: ArchivedChat, suffix = '') {
  return `${route}/${encodeURIComponent(conversationId)}${suffix}?${new URLSearchParams({ deletedMs: String(deletedMs) })}`;
}

export function ArchivedHistory() {
  const { deletion } = useChat();
  const page = viewer();
  if (!page) {
    return null;
  }
  if (deletion && !deletion.undoable) {
    return <p role="status">Updating archived chats…</p>;
  }
  return <ArchivedList key={JSON.stringify([page.key, page.login])} viewerKey={page.key} login={page.login} />;
}

function ArchivedList({ viewerKey, login }: { viewerKey: string; login: string }) {
  const styles = useStyles2(getStyles);
  const [list, setList] = useState<ArchivedPage>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  const [dialog, setDialog] = useState<{ kind: 'open' | 'delete'; item: ArchivedChat }>();
  const lifetime = useRef<AbortController>(undefined);
  const sameViewer = useCallback(() => {
    const current = viewer();
    return current?.key === viewerKey && current.login === login;
  }, [viewerKey, login]);

  const handleFailure = useCallback((failure: unknown, message: string) => {
    if (isOtherUser(failure)) {
      setList(undefined);
      setDialog(undefined);
      setError(OTHER_USER);
    } else {
      setError(message);
    }
  }, []);

  const load = useCallback(
    (signal: AbortSignal, cursor?: string) => {
      if (!sameViewer()) {
        return;
      }
      const query = cursor ? '?' + new URLSearchParams({ cursor }) : '';
      getBackendSrv()
        .get<ArchivedPage>(route + query, undefined, undefined, { ...requestOptions(), abortSignal: signal })
        .then((page) => {
          if (!Array.isArray(page?.items)) {
            throw new Error('Invalid archive page');
          }
          if (!signal.aborted && sameViewer()) {
            setList((previous) => (cursor && previous ? { ...page, items: [...previous.items, ...page.items] } : page));
          }
        })
        .catch((failure) => {
          if (!signal.aborted && sameViewer()) {
            handleFailure(failure, 'Could not load archived chats.');
          }
        })
        .finally(() => {
          if (!signal.aborted && sameViewer()) {
            setBusy(false);
          }
        });
    },
    [handleFailure, sameViewer]
  );

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    load(controller.signal);
    return () => {
      controller.abort();
      lifetime.current = undefined;
    };
  }, [load]);

  function reload(cursor?: string) {
    if (lifetime.current && sameViewer()) {
      setBusy(true);
      setError(undefined);
      load(lifetime.current.signal, cursor);
    }
  }

  async function change(item: ArchivedChat, operation: 'restore' | 'delete') {
    const signal = lifetime.current?.signal;
    if (!signal || !sameViewer()) {
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const backend = getBackendSrv();
      if (operation === 'restore') {
        await backend.post(itemPath(item, '/restore'), undefined, requestOptions());
        if (sameViewer()) {
          refreshHistory();
        }
      } else {
        await backend.delete(itemPath(item), undefined, requestOptions());
      }
      if (!signal.aborted && sameViewer()) {
        setDialog(undefined);
        setList(
          (previous) =>
            previous && {
              ...previous,
              count: previous.count - 1,
              items: previous.items.filter(
                ({ conversationId, deletedMs }) =>
                  conversationId !== item.conversationId || deletedMs !== item.deletedMs
              ),
            }
        );
      }
    } catch (failure) {
      if (!signal.aborted && sameViewer()) {
        handleFailure(
          failure,
          operation === 'restore' ? 'Could not restore this chat.' : 'Could not delete this chat.'
        );
      }
    } finally {
      if (!signal.aborted && sameViewer()) {
        setBusy(false);
      }
    }
  }

  return (
    <>
      <details className={styles.section}>
        <summary className={styles.header}>{list ? `Archived (${list.count})` : 'Archived'}</summary>
        <div className={styles.body}>
          {error && !dialog && (
            <Stack gap={1} alignItems="center" wrap="wrap">
              <span role="alert">{error}</span>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => reload()}>
                Reload archived chats
              </Button>
            </Stack>
          )}
          {!list && busy && <p role="status">Loading archived chats…</p>}
          {list?.items.length === 0 && !list.nextCursor && <p>No archived chats.</p>}
          {!!list?.items.length && (
            <ul aria-label="Archived chats" className={styles.list}>
              {list.items.map((item) => (
                <ArchivedRow
                  key={JSON.stringify([item.conversationId, item.deletedMs])}
                  item={item}
                  busy={busy}
                  onOpen={() => {
                    setError(undefined);
                    setDialog({ kind: 'open', item });
                  }}
                  onRestore={() => void change(item, 'restore')}
                  onDelete={() => setDialog({ kind: 'delete', item })}
                />
              ))}
            </ul>
          )}
          {list?.nextCursor && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => reload(list.nextCursor)}>
              Load more
            </Button>
          )}
        </div>
      </details>
      {dialog?.kind === 'open' && (
        <ArchivedConversation
          item={dialog.item}
          busy={busy}
          error={error}
          sameViewer={sameViewer}
          onFailure={handleFailure}
          onDismiss={() => setDialog(undefined)}
          onRestore={() => void change(dialog.item, 'restore')}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmModal
          isOpen
          title="Delete this chat permanently?"
          body={`“${titleOf(dialog.item)}” and its summary will be permanently deleted.`}
          confirmText="Delete permanently"
          confirmVariant="destructive"
          dismissText="Cancel"
          disabled={busy}
          onConfirm={() => {
            void change(dialog.item, 'delete');
            setDialog(undefined);
          }}
          onDismiss={() => setDialog(undefined)}
        />
      )}
    </>
  );
}

interface RowProps {
  item: ArchivedChat;
  busy: boolean;
  onOpen: () => void;
  onRestore: () => void;
  onDelete: () => void;
}

function ArchivedRow({ item, busy, onOpen, onRestore, onDelete }: RowProps) {
  const styles = useStyles2(getStyles);
  const [expanded, setExpanded] = useState(false);
  const title = titleOf(item);
  const { models } = useModelChoice();
  const model = item.model && listedModelName(models, item.provider, item.model);
  const provider = model && (isProviderId(item.provider) ? specOf(item.provider).shortLabel : item.provider);
  const cost = money(item.total);
  const date = dateTimeFormat(item.deletedMs);
  const summary = summaryLabel(item.total);
  const meta = [date, provider, model, summary, exactCost(item.total)].filter(Boolean).join(' · ');
  const menu = (
    <Menu ariaLabel={`Actions for "${title}"`}>
      <Menu.Item label="Open" onClick={onOpen} />
      {item.hasContent && <Menu.Item label="Restore" onClick={onRestore} />}
      <Menu.Item label="Delete permanently" destructive onClick={onDelete} />
    </Menu>
  );

  return (
    <li className={styles.item}>
      <div className={styles.rowHeader}>
        <button
          type="button"
          className={cx(styles.textButton, styles.title)}
          title={title}
          disabled={busy}
          onClick={onOpen}
        >
          {title}
        </button>
        <Dropdown overlay={menu} placement="bottom-end">
          <IconButton name="ellipsis-h" aria-label={`Actions for "${title}"`} aria-haspopup="menu" disabled={busy} />
        </Dropdown>
      </div>
      <div className={styles.meta} title={meta}>
        <time dateTime={new Date(item.deletedMs).toISOString()} title={date}>
          {dateTimeFormatTimeAgo(item.deletedMs)}
        </time>
        {model && <span className={styles.model}>· {model}</span>}
        {!summary && <span className={styles.cost}>· {cost}</span>}
      </div>
      {summary && (
        <div title={exactCost(item.total)} className={styles.meta}>
          {summary} · {cost}
        </div>
      )}
      {item.digest && (
        <button
          type="button"
          className={cx(styles.textButton, styles.digest, !expanded && styles.clamped)}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {item.digest}
        </button>
      )}
    </li>
  );
}

interface ViewerProps {
  item: ArchivedChat;
  busy: boolean;
  error?: string;
  sameViewer: () => boolean;
  onFailure: (failure: unknown, message: string) => void;
  onDismiss: () => void;
  onRestore: () => void;
}

function ArchivedConversation({ item, busy, error, sameViewer, onFailure, onDismiss, onRestore }: ViewerProps) {
  const styles = useStyles2(getStyles);
  const [conversation, setConversation] = useState<Conversation>();
  const [expired, setExpired] = useState(!item.hasContent);
  useEffect(() => {
    if (!item.hasContent || !sameViewer()) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    getBackendSrv()
      .get<unknown>(itemPath(item), undefined, undefined, { ...requestOptions(), abortSignal: signal })
      .then((body) => {
        if (!signal.aborted && sameViewer()) {
          setConversation(parseConversation(body));
        }
      })
      .catch((failure) => {
        if (!signal.aborted && sameViewer()) {
          if (isFetchError(failure) && failure.status === 404) {
            setExpired(true);
          } else {
            onFailure(failure, 'Could not open this archived chat.');
          }
        }
      });
    return () => controller.abort();
  }, [item, onFailure, sameViewer]);

  const entries = conversation?.entries.filter(
    ({ message }) => (message.role === 'user' || message.role === 'assistant') && message.content
  );
  return (
    <Modal isOpen title={titleOf(item)} onDismiss={onDismiss}>
      {error && <p role="alert">{error}</p>}
      {expired ? (
        <Stack direction="column" gap={1}>
          <p>The full chat is no longer available.</p>
          {item.digest && <p className={styles.message}>{item.digest}</p>}
        </Stack>
      ) : entries ? (
        <Stack direction="column" gap={2}>
          {entries.length === 0 && <p>This chat has no messages to display.</p>}
          {entries.map(({ id, message }) => (
            <div key={id}>
              <strong>{message.role === 'user' ? 'You' : 'Assistant'}</strong>
              <div className={styles.message}>{message.content}</div>
            </div>
          ))}
        </Stack>
      ) : (
        !error && <p role="status">Loading archived chat…</p>
      )}
      <Modal.ButtonRow>
        <Button variant="secondary" onClick={onDismiss}>
          Close
        </Button>
        {conversation && (
          <Button disabled={busy} onClick={onRestore}>
            Restore
          </Button>
        )}
      </Modal.ButtonRow>
    </Modal>
  );
}

const ellipsis = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;
const getStyles = (theme: GrafanaTheme2) => ({
  section: css({ padding: theme.spacing(0, 1) }),
  header: css({ cursor: 'pointer', padding: theme.spacing(0.5, 0) }),
  body: css({ padding: theme.spacing(0, 0.5), overflowWrap: 'anywhere' }),
  list: css({ listStyle: 'none', margin: 0 }),
  item: css({ padding: theme.spacing(0.75, 0), borderBottom: '1px solid ' + theme.colors.border.weak }),
  rowHeader: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(0.5) }),
  textButton: css({
    border: 0,
    padding: 0,
    background: 'none',
    color: theme.colors.text.primary,
    textAlign: 'left',
  }),
  title: css({ ...ellipsis, flex: 1, fontWeight: theme.typography.fontWeightMedium }),
  meta: css({
    display: 'flex',
    gap: theme.spacing(0.5),
    whiteSpace: 'nowrap',
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
  }),
  model: css(ellipsis),
  cost: css({ ...ellipsis, flexShrink: 0, maxWidth: '50%' }),
  digest: css({
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
    marginTop: theme.spacing(0.25),
    overflowWrap: 'anywhere',
  }),
  clamped: css`
    display: -webkit-box;
    overflow: hidden;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
  `,
  message: css({ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
});
