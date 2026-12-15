import { css } from '@emotion/css';
import React, { useRef } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Button, useStyles2 } from '@grafana/ui';

import type { AgentSession, SessionSnapshot } from '../agent/session';
import { type AssistantConfig, historyStorage, queueDeletion } from '../chat/assistant';
import { revealHidden } from '../chat/plainText';
import { ArchiveIcon } from './ArchiveIcon';
import { Composer } from './Composer';
import { ChatUsage } from './ChatUsage';
import { EmptyConversation } from './EmptyConversation';
import { explainUnsaved } from './historyProblem';
import { ReadinessNotice } from './ReadinessNotice';
import { getScreenReaderOnlyStyle } from './screenReader';
import { SourceProblems } from './SourceProblems';
import { Timeline } from './Timeline';
import { UnsavedConversations } from './UnsavedConversations';
import { useChat } from './useChat';
import { useSnapshot } from './useSnapshot';

interface Props {
  /** Puts the focus into the text field when the chat appears. */
  autoFocus?: boolean;
  /** Takes the place of the configured function, for a page that shows the panels somewhere else. */
  renderPanel?: AssistantConfig['renderPanel'];
}

/** The chat that the docked panel and the workspace page share. It fills its parent. */
export default function ChatView({ autoFocus = false, renderPanel }: Props) {
  const styles = useStyles2(getStyles);
  const { session, conversationKey, config } = useChat();
  return (
    <div className={styles.chat}>
      {/* the page has only a first level above the chat, and answers start at the third */}
      <h2 className={styles.screenReaderOnly}>Conversation</h2>
      <UnsavedConversations />
      <ReadinessNotice />
      {session && (
        <OpenConversation key={conversationKey} session={session} autoFocus={autoFocus} renderPanel={renderPanel} />
      )}
      {!session && !config.readiness && <EmptyConversation available={false} />}
    </div>
  );
}

interface OpenConversationProps {
  session: AgentSession;
  autoFocus: boolean;
  renderPanel: AssistantConfig['renderPanel'];
}

function OpenConversation({ session, autoFocus, renderPanel }: OpenConversationProps) {
  const styles = useStyles2(getStyles);
  const { historyProblem, usageNote, archiveTarget, config, deletion } = useChat();
  const snapshot = useSnapshot(session);
  const textRef = useRef<HTMLTextAreaElement>(null);

  return (
    <>
      <div role="group" aria-label="Chat actions" className={styles.actions}>
        {session.usageId && snapshot.entries.length > 0 && (
          <ChatUsage id={session.usageId} idle={snapshot.phase === 'idle'} />
        )}
        {archiveTarget && historyStorage(config) && (
          <Button
            icon={<ArchiveIcon />}
            size="sm"
            variant="secondary"
            fill="text"
            disabled={!!deletion}
            onClick={() => queueDeletion([archiveTarget])}
          >
            Archive chat
          </Button>
        )}
      </div>
      <Timeline
        session={session}
        snapshot={snapshot}
        renderPanel={renderPanel}
        focusComposer={() => textRef.current?.focus()}
      />
      <div role="status" className={styles.screenReaderOnly}>
        {announcement(snapshot)}
      </div>
      <SourceProblems />
      {usageNote && <div className={styles.history}>{usageNote}</div>}
      {historyProblem && <div className={styles.history}>{explainUnsaved(historyProblem)}</div>}
      <Composer session={session} snapshot={snapshot} autoFocus={autoFocus} textRef={textRef} />
    </>
  );
}

const MAX_ANNOUNCED_CHARS = 1000;

/** Changes once for each step of a turn, so a screen reader reads a finished answer and not every token. */
function announcement({ phase, items, error, canRetry }: SessionSnapshot) {
  if (phase === 'awaiting-answer') {
    const waiting = items.find((item) => item.type === 'question' && item.answer === undefined);
    return waiting?.type === 'question'
      ? `Question from the assistant: ${revealHidden(waiting.question.question)}`
      : '';
  }
  if (phase === 'awaiting-approval') {
    const waiting = items.find((item) => item.type === 'tool' && item.state === 'awaiting-approval');
    return `Approval needed: ${waiting?.type === 'tool' ? waiting.preview?.title : ''}`;
  }
  if (phase !== 'idle') {
    return 'The assistant is working';
  }
  if (error) {
    // the error has its own alert
    return '';
  }
  if (canRetry) {
    return 'Stopped';
  }
  const last = items.at(-1);
  const isCut = last?.type === 'notice' && last.kind === 'length-limit';
  const answer = isCut ? items.at(-2) : last;
  if (answer?.type !== 'assistant') {
    return '';
  }
  // without the marks of Markdown, which a screen reader would spell out
  const text = answer.text.replace(/[*`#|]+/g, '').slice(0, MAX_ANNOUNCED_CHARS);
  return isCut ? `Incomplete answer: ${text}` : text;
}

const getStyles = (theme: GrafanaTheme2) => ({
  chat: css({ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }),
  screenReaderOnly: getScreenReaderOnlyStyle(),
  actions: css({
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: theme.spacing(1),
    padding: theme.spacing(0.5, 2),
    '&:empty': { display: 'none' },
  }),
  history: css({
    padding: theme.spacing(0.5, 2),
    borderTop: `1px solid ${theme.colors.border.weak}`,
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
    textAlign: 'center',
  }),
});
