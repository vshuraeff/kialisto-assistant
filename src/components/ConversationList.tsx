import { css, cx } from '@emotion/css';
import React, { useRef, useState } from 'react';
import { dateTimeFormat, dateTimeFormatTimeAgo, type GrafanaTheme2, OrgRole } from '@grafana/data';
import { config as grafana } from '@grafana/runtime';
import { Button, Checkbox, ConfirmModal, Spinner, Text, useStyles2 } from '@grafana/ui';

import { viewer } from '../assistant/viewer';
import { deleteConversation, deletionStorage, isOnScreen, openConversation, queueDeletion } from '../chat/assistant';
import { toProblem } from '../chat/recorder';
import type { ConversationSummary } from '../contracts';
import { ArchiveIcon } from './ArchiveIcon';
import { ArchivedHistory } from './ArchivedHistory';
import { VolatileStorageNotice } from './VolatileStorageNotice';
import { explainHistoryOff, titleOf } from './historyProblem';
import { useChat } from './useChat';
import { useConversationList } from './useConversationList';
import { useLeaveConversation } from './useLeaveConversation';

interface Props {
  /** Called when a conversation is on screen after a click on it. */
  onOpen: () => void;
}

export function ConversationList({ onOpen }: Props) {
  const styles = useStyles2(getStyles);
  const { config, conversationId, deletion } = useChat();
  const { conversations, problem, off, retry } = useConversationList();
  const { askAndLeave, dialog } = useLeaveConversation();
  const [openingId, setOpeningId] = useState<string>();
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState<{ chat: ConversationSummary; storage: ReturnType<typeof deletionStorage> }>();
  const [deleting, setDeleting] = useState(false);
  const [failure, setFailure] = useState<string>();
  const regionRef = useRef<HTMLElement>(null);

  const admin = !!viewer() && grafana.bootData.user.orgRole === OrgRole.Admin;
  const personal = conversations?.filter(({ scope }) => scope === 'user') ?? [];
  const selectingPersonal = selecting && personal.length > 0;
  const selectedChats = personal.filter(({ id }) => selected.includes(id));

  const deleteShared = async () => {
    setPending(undefined);
    if (!pending || !admin || !pending.storage()) {
      return;
    }
    const { chat, storage } = pending;
    setFailure(undefined);
    setDeleting(true);
    regionRef.current?.focus();
    try {
      await deleteConversation({ id: chat.id, version: chat.version, mode: 'permanent' }, storage);
    } catch (error) {
      if (storage()) {
        setFailure(`Could not delete "${titleOf(chat)}". ${toProblem(error).message}`);
        retry();
      }
    } finally {
      setDeleting(false);
    }
  };

  const open = async (conversation: ConversationSummary) => {
    setFailure(undefined);
    setOpeningId(conversation.id);
    try {
      if (await openConversation(conversation.id)) {
        onOpen();
      }
    } catch (error) {
      setFailure(`"${titleOf(conversation)}" was not opened: ${toProblem(error).message}`);
    } finally {
      setOpeningId((current) => (current === conversation.id ? undefined : current));
    }
  };

  const archive = (chats: ConversationSummary[]) => {
    queueDeletion(chats);
    setSelecting(false);
    setSelected([]);
    regionRef.current?.focus();
  };

  return (
    <section ref={regionRef} className={styles.region} aria-label="Conversations" tabIndex={-1}>
      <header className={styles.heading}>
        <Text element="h2" variant="h6">
          Conversations
        </Text>
        {!off && personal.length > 0 && (
          <Button
            size="sm"
            variant="secondary"
            fill="text"
            aria-pressed={selecting}
            onClick={() => {
              setSelecting(!selecting);
              setSelected([]);
            }}
          >
            Select
          </Button>
        )}
      </header>
      <VolatileStorageNotice page="conversations" />
      {failure && (
        <div role="alert" className={styles.failure}>
          {failure}
        </div>
      )}
      {off ? (
        <p className={styles.secondary}>{explainHistoryOff(config.historyProblem ?? problem)}</p>
      ) : (
        <>
          {problem && (
            <div role="alert" className={styles.failure}>
              The list could not be loaded: {problem.message}
              <Button size="sm" variant="secondary" icon="sync" onClick={retry}>
                Try again
              </Button>
            </div>
          )}
          {!conversations && !problem && (
            <div className={styles.secondary} role="status">
              <Spinner inline size="sm" /> Loading
            </div>
          )}
          {conversations?.length === 0 && (
            <p className={styles.secondary}>No stored conversations yet. Your first message creates one.</p>
          )}
          {selectingPersonal && (
            <div>
              <Button
                size="sm"
                variant="secondary"
                icon={<ArchiveIcon />}
                disabled={!!deletion || selectedChats.length === 0}
                onClick={() => archive(selectedChats)}
              >
                Archive {selectedChats.length}
              </Button>
            </div>
          )}
          {conversations && conversations.length > 0 && (
            <ul className={styles.list}>
              {conversations.map((conversation) => {
                const isOpen = conversation.id === conversationId;
                const title = titleOf(conversation);
                return (
                  <li
                    key={conversation.id}
                    className={cx(styles.item, isOpen && styles.openItem, selecting && styles.selecting)}
                  >
                    <button
                      type="button"
                      className={styles.open}
                      aria-current={isOpen || undefined}
                      disabled={deletion?.ids.includes(conversation.id)}
                      title={title}
                      onClick={() => {
                        const show = () => void open(conversation);
                        if (isOnScreen(conversation.id)) {
                          show();
                        } else {
                          askAndLeave(show);
                        }
                      }}
                    >
                      <span className={styles.title}>{title}</span>
                      <span className={styles.time}>
                        {openingId === conversation.id ? (
                          'Opening'
                        ) : (
                          <time dateTime={conversation.updatedAt} title={dateTimeFormat(conversation.updatedAt)}>
                            {dateTimeFormatTimeAgo(conversation.updatedAt)}
                          </time>
                        )}
                      </span>
                    </button>
                    {conversation.scope === 'user' ? (
                      <div className={styles.actions}>
                        <Checkbox
                          aria-label={'Select "' + title + '"'}
                          value={selected.includes(conversation.id)}
                          disabled={!!deletion}
                          onChange={({ currentTarget: { checked } }) => {
                            setSelecting(true);
                            setSelected((ids) =>
                              checked ? [...ids, conversation.id] : ids.filter((id) => id !== conversation.id)
                            );
                          }}
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          fill="text"
                          icon={<ArchiveIcon />}
                          aria-label={`Archive "${title}"`}
                          tooltip="Archive"
                          disabled={!!deletion}
                          onClick={() => archive([conversation])}
                        />
                      </div>
                    ) : (
                      admin &&
                      !selectingPersonal && (
                        <Button
                          size="sm"
                          variant="destructive"
                          fill="text"
                          icon="trash-alt"
                          aria-label={`Delete permanently "${title}"`}
                          tooltip="Delete permanently"
                          disabled={!!deletion || deleting}
                          onClick={() => setPending({ chat: conversation, storage: deletionStorage() })}
                        />
                      )
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <ArchivedHistory />
        </>
      )}
      {dialog}
      {pending && admin && pending.storage() && (
        <ConfirmModal
          isOpen
          title="Delete this shared chat permanently?"
          body={`“${titleOf(pending.chat)}” will be deleted for everyone in this organization. This cannot be undone.`}
          confirmText="Delete permanently"
          confirmVariant="destructive"
          dismissText="Cancel"
          onConfirm={() => void deleteShared()}
          onDismiss={() => setPending(undefined)}
        />
      )}
    </section>
  );
}

const getStyles = (theme: GrafanaTheme2) => {
  const actions = css({
    display: 'flex',
    alignItems: 'center',
    width: 0,
    opacity: 0,
    overflow: 'clip',
    pointerEvents: 'none',
  });
  const showActions = { width: 'auto', opacity: 1, overflow: 'visible', pointerEvents: 'auto' } as const;
  return {
    region: css({
      display: 'flex',
      flexDirection: 'column',
      gap: theme.spacing(1),
      height: '100%',
      overflowY: 'auto',
      padding: theme.spacing(1.5, 1),
      '&:focus': { outline: 'none' },
      '& > p, & > div, & > header': { padding: theme.spacing(0, 1) },
    }),
    heading: css({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(1) }),
    secondary: css({ color: theme.colors.text.secondary, fontSize: theme.typography.sm.fontSize }),
    failure: css({
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-start',
      gap: theme.spacing(1),
      color: theme.colors.error.text,
      fontSize: theme.typography.sm.fontSize,
      overflowWrap: 'anywhere',
    }),
    list: css({ listStyle: 'none', margin: 0 }),
    item: css({
      display: 'flex',
      alignItems: 'center',
      padding: theme.spacing(0, 0.5),
      borderRadius: theme.shape.radius.default,
      '&:hover': { background: theme.colors.action.hover },
      [`&:hover .${actions}, &:focus-within .${actions}`]: showActions,
    }),
    actions,
    selecting: css({ [`& .${actions}`]: showActions }),
    openItem: css({ background: theme.colors.action.selected }),
    open: css({
      display: 'flex',
      flex: 1,
      flexDirection: 'column',
      minWidth: 0,
      padding: theme.spacing(0.75, 1),
      border: 0,
      background: 'none',
      textAlign: 'left',
    }),
    title: css({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
    time: css({ color: theme.colors.text.secondary, fontSize: theme.typography.sm.fontSize }),
  };
};
