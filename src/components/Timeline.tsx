import { css } from '@emotion/css';
import React, { memo, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Banner, Button, ClipboardButton, Icon, Spinner, useStyles2 } from '@grafana/ui';

import { askUserTool } from '../agent/askUser';
import type {
  AgentSession,
  AssistantItem,
  ModelChoice,
  NoticeItem,
  SessionSnapshot,
  TimelineItem,
  UserItem,
} from '../agent/session';
import { type AssistantConfig, canSend } from '../chat/assistant';
import { describeChoice, providerLabel, useModelChoice } from '../chat/modelChoice';
import { Disclosure } from './Disclosure';
import { EmptyConversation } from './EmptyConversation';
import { Markdown } from './Markdown';
import { ProviderIcon } from './ProviderIcon';
import { QuestionCard } from './QuestionCard';
import { ToolCard } from './ToolCard';
import { groupToolCalls, ToolStrip } from './ToolStrip';
import { useChat } from './useChat';

interface Props {
  session: AgentSession;
  snapshot: SessionSnapshot;
  renderPanel: AssistantConfig['renderPanel'];
  focusComposer: () => void;
}

/** Closer to the end than this counts as being at the end. */
const END_TOLERANCE_PX = 24;

export function Timeline({ session, snapshot, renderPanel, focusComposer }: Props) {
  const styles = useStyles2(getStyles);
  const { config } = useChat();
  const { phase, error, canRetry } = snapshot;
  const items = snapshot.items.filter(
    (item) => !('modelOnly' in item && item.modelOnly) && (item.type !== 'tool' || item.name !== askUserTool.name)
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);

  // a question of the user starts a new turn, so the view goes to it from wherever it was
  const lastQuestion = items.filter((item) => item.type === 'user').at(-1)?.id;
  const [seenQuestion, setSeenQuestion] = useState(lastQuestion);
  if (seenQuestion !== lastQuestion) {
    setSeenQuestion(lastQuestion);
    setFollowing(true);
  }

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!following || !scroll) {
      return;
    }
    const goToEnd = () => {
      scroll.scrollTop = scroll.scrollHeight;
    };
    goToEnd();
    // the area also changes its size: the text field grows, the window gets smaller
    const observer = new ResizeObserver(goToEnd);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [following, snapshot]);

  const labels = turnLabels(items, phase === 'idle');

  // keep cards opened here as separate rows so closing them preserves focus and neighboring strips.
  const [standaloneIds, setStandaloneIds] = useState(() => new Set<string>());
  const keepStandalone = useCallback((id: string) => {
    setStandaloneIds((current) => (current.has(id) ? current : new Set(current).add(id)));
  }, []);

  const renderEntry = (item: TimelineItem, defaultOpen: boolean, onOpen?: typeof keepStandalone) => {
    switch (item.type) {
      case 'assistant':
        return <Answer item={item} onOpen={onOpen} />;
      case 'notice':
        return <Notice item={item} />;
      case 'tool':
        return (
          <ToolCard
            item={item}
            session={session}
            renderPanel={renderPanel ?? config.renderPanel}
            defaultOpen={defaultOpen}
            onOpen={onOpen}
          />
        );
      case 'user':
        return <Question item={item} />;
      case 'question':
        return (
          <QuestionCard
            item={item}
            onAnswer={(answer) => {
              if (session.answerQuestion(item.id, answer)) {
                focusComposer();
              }
            }}
            onOther={focusComposer}
          />
        );
    }
  };

  const checkPosition = () => {
    const scroll = scrollRef.current;
    if (scroll) {
      setFollowing(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= END_TOLERANCE_PX);
    }
  };

  const retry = canRetry && phase === 'idle' && (
    <Button size="sm" variant="secondary" icon="sync" disabled={!canSend(config)} onClick={() => void session.retry()}>
      Retry
    </Button>
  );

  return (
    <div className={styles.frame}>
      {/* live updates are off here: the chat announces finished answers itself */}
      <div
        ref={scrollRef}
        className={styles.scroll}
        role="log"
        aria-live="off"
        aria-label="Conversation"
        tabIndex={0}
        onScroll={checkPosition}
        // opening a card moves the end away without a scroll event
        onClick={() => requestAnimationFrame(checkPosition)}
      >
        <div className={styles.column}>
          {items.length === 0 && <EmptyConversation available />}
          {groupToolCalls(items, standaloneIds).map((row) => {
            const label = labels.get(row[row.length - 1].id);
            return (
              <React.Fragment key={row[0].id}>
                {row.length > 1 ? (
                  <ToolStrip items={row} renderEntry={renderEntry} renderReference={renderPanel} />
                ) : (
                  renderEntry(row[0], false, keepStandalone)
                )}
                {label && <TurnLabel choice={label} />}
              </React.Fragment>
            );
          })}
          {phase === 'streaming' && items.at(-1)?.type !== 'assistant' && <Working />}
          {error && (
            // without the element around it the banner grows to the height of the column
            <div>
              <Banner variant="error" title="The last turn failed" action={retry || undefined}>
                {error.message}
              </Banner>
            </div>
          )}
          {!error && retry && <div className={styles.stopped}>Stopped. {retry}</div>}
        </div>
      </div>
      {!following && (
        <Button
          className={styles.toEnd}
          size="sm"
          variant="secondary"
          icon="arrow-down"
          onClick={() => setFollowing(true)}
        >
          Latest
        </Button>
      )}
    </div>
  );
}

const Question = memo(function Question({ item }: { item: UserItem }) {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.question} role="group" aria-label="You">
      {item.text}
      {item.mentions.length > 0 && (
        <div className={styles.secondary}>
          Context: {item.mentions.map(({ kind, label }) => `${label} (${kind})`).join(', ')}
        </div>
      )}
    </div>
  );
});

const Answer = memo(function Answer({ item, onOpen }: { item: AssistantItem; onOpen?: (id: string) => void }) {
  const styles = useStyles2(getStyles);
  const { text, reasoning, streaming } = item;
  if (!text && !reasoning) {
    return streaming ? <Working /> : null;
  }
  return (
    <div className={styles.answer} role="group" aria-label="Assistant">
      {reasoning && (
        <Disclosure label={streaming && !text ? 'Thinking' : 'Reasoning'} onOpen={() => onOpen?.(item.id)}>
          <div className={styles.secondary}>
            <Markdown text={reasoning} streaming={streaming} />
          </div>
        </Disclosure>
      )}
      {text && <Markdown text={text} streaming={streaming} />}
      {text && !streaming && (
        <div>
          <ClipboardButton
            size="sm"
            fill="text"
            variant="secondary"
            icon="copy"
            aria-label="Copy answer"
            getText={() => text}
          />
        </div>
      )}
    </div>
  );
});

/**
 * The provider and model of each finished turn, by the item that ends the turn: those of its last answer. A turn is the
 * question of the user and all that follows it up to the next question.
 */
function turnLabels(items: TimelineItem[], lastTurnFinished: boolean): Map<string, ModelChoice> {
  const labels = new Map<string, ModelChoice>();
  let last: string | undefined;
  let writer: ModelChoice | undefined;
  const end = () => {
    if (last && writer) {
      labels.set(last, writer);
    }
    writer = undefined;
  };
  for (const item of items) {
    if (item.type === 'user') {
      end();
    } else if (item.type === 'assistant' && item.provider) {
      writer = { provider: item.provider, ...(item.model && { model: item.model }) };
    }
    last = item.id;
  }
  if (lastTurnFinished) {
    end();
  }
  return labels;
}

function TurnLabel({ choice }: { choice: ModelChoice }) {
  const styles = useStyles2(getStyles);
  // the name of a provider that the short names do not know comes with the providers, later than a stored conversation
  useModelChoice();
  return (
    <div
      className={styles.turnLabel}
      title={`${providerLabel(choice.provider)}${choice.model ? ` · ${choice.model}` : ''}`}
    >
      <ProviderIcon provider={choice.provider} className={styles.turnIcon} />
      {describeChoice(choice)}
    </div>
  );
}

function Working() {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.secondary}>
      <Spinner inline size="sm" /> Working
    </div>
  );
}

const NOTICES: Record<NoticeItem['kind'], string> = {
  compacted: 'Earlier messages were shortened for the model to fit its context. Here they stay complete.',
  'step-limit': 'The assistant reached its limit of steps for one turn. Send a message to continue.',
  'repeated-call': 'The model repeated a tool call that had already given its result, so it did not run again.',
  'text-tool-fallback': 'The model wrote a tool call as text. It was read as a call.',
  'length-limit': 'The answer reached the length limit of the model server and is incomplete.',
};

function Notice({ item }: { item: NoticeItem }) {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.secondary}>
      <Icon name="info-circle" size="sm" /> {NOTICES[item.kind]}
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  frame: css({ position: 'relative', flex: 1, minHeight: 0 }),
  scroll: css({ height: '100%', overflowY: 'auto' }),
  column: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1.5),
    minHeight: '100%',
    maxWidth: 800,
    margin: '0 auto',
    padding: theme.spacing(2),
  }),
  toEnd: css({
    position: 'absolute',
    bottom: theme.spacing(1),
    left: '50%',
    transform: 'translateX(-50%)',
    boxShadow: theme.shadows.z2,
  }),
  question: css({
    padding: theme.spacing(1),
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.secondary,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  answer: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(0.5) }),
  turnLabel: css({
    marginTop: theme.spacing(-1),
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
    overflowWrap: 'anywhere',
  }),
  turnIcon: css({ verticalAlign: 'text-bottom', marginRight: theme.spacing(0.5) }),
  secondary: css({
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
  }),
  stopped: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    color: theme.colors.text.secondary,
  }),
});
