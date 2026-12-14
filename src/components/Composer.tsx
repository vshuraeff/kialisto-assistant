import { css, cx } from '@emotion/css';
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Button, Tooltip, styleMixins, TextArea, useStyles2 } from '@grafana/ui';

import type { AgentSession, SessionSnapshot } from '../agent/session';
import { type AssistantConfig, canSend, isChecking, sendDraft, setDraft } from '../chat/assistant';
import {
  asksForModel,
  chosenContext,
  UNKNOWN_CONTEXT,
  type ModelChoiceState,
  useModelChoice,
} from '../chat/modelChoice';
import { findTrigger, suggestCommands, suggestMentions, type Suggestion } from '../chat/suggestions';
import { isComposing } from './composition';
import { ModelPicker } from './ModelPicker';
import { ModeSelector } from './ModeSelector';
import { getScreenReaderOnlyStyle } from './screenReader';
import { useChat } from './useChat';
import { useElementWidth } from './useElementWidth';
import { useMentionSearch } from './useMentionSearch';

interface Props {
  session: AgentSession;
  snapshot: SessionSnapshot;
  autoFocus: boolean;
  textRef: React.RefObject<HTMLTextAreaElement | null>;
}

/** The field grows with its text up to this height, then it scrolls. */
const MAX_HEIGHT_PX = 200;
/** Below this width of the row of controls, the context usage and the model picker are short. */
const NARROW_ROW_PX = 480;

export function Composer({ session, snapshot, autoFocus, textRef }: Props) {
  const styles = useStyles2(getStyles);
  const listId = useId();
  const { config, draft, conversationId, deletion } = useChat();
  const deletingChat = !!conversationId && deletion?.ids.includes(conversationId);
  const { searchMentions, commands } = config;
  const [caret, setCaret] = useState(draft.text.length);
  const [activeIndex, setActiveIndex] = useState(0);
  // closes the list until the text changes
  const [dismissedText, setDismissedText] = useState<string>();
  const nextCaret = useRef<number | undefined>(undefined);
  const [rowRef, rowWidth] = useElementWidth<HTMLDivElement>();
  const narrow = rowWidth > 0 && rowWidth < NARROW_ROW_PX;
  const choice = useModelChoice();
  const idle = snapshot.phase === 'idle';
  const answering = snapshot.phase === 'awaiting-answer';
  const questionId = answering
    ? snapshot.items.find((item) => item.type === 'question' && item.answer === undefined)?.id
    : undefined;

  const found = answering || dismissedText === draft.text ? undefined : findTrigger(draft.text, caret);
  const trigger = found && (found.kind === 'mention' ? searchMentions : commands) ? found : undefined;
  const search = useMentionSearch(searchMentions, trigger?.kind === 'mention' ? trigger.query : undefined);

  let suggestions: Suggestion[] = [];
  let listStatus = '';
  if (trigger?.kind === 'command') {
    suggestions = suggestCommands(commands ?? [], trigger, draft);
    listStatus = 'No such command';
  } else if (trigger) {
    suggestions = suggestMentions(search?.mentions ?? [], trigger, draft);
    listStatus = !search ? 'Searching' : search.mentions ? 'Nothing found' : 'The search failed';
  }
  const active = suggestions.at(Math.min(activeIndex, suggestions.length - 1));
  const optionId = (suggestion: Suggestion) => `${listId}-${suggestions.indexOf(suggestion)}`;

  useEffect(() => {
    // the chat can come seconds after the panel, and the user can be typing in the page by then
    const { activeElement, body } = document;
    if (autoFocus && (activeElement === body || textRef.current?.closest('aside')?.contains(activeElement))) {
      textRef.current?.focus();
    }
  }, [autoFocus, textRef]);

  useLayoutEffect(() => {
    const field = textRef.current;
    if (!field) {
      return;
    }
    field.style.height = 'auto';
    // the field has no border of its own, so its scroll height is the height of the text
    field.style.height = `${Math.min(field.scrollHeight, MAX_HEIGHT_PX)}px`;
    const scrolls = field.scrollHeight > MAX_HEIGHT_PX;
    field.style.overflowY = scrolls ? 'auto' : 'hidden';
    // a line between the text and the controls, where the text is cut
    field.toggleAttribute('data-scrolls', scrolls);
    if (nextCaret.current !== undefined) {
      field.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = undefined;
    }
    // the width counts too: the same text takes more lines in a narrower field
  }, [draft.text, textRef, rowWidth]);

  const pick = (suggestion: Suggestion) => {
    nextCaret.current = suggestion.caret;
    setCaret(suggestion.caret);
    setActiveIndex(0);
    setDraft(suggestion.draft);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing(event)) {
      return;
    }
    if (trigger && event.key === 'Escape') {
      // the panel would close on it
      event.stopPropagation();
      setDismissedText(draft.text);
      return;
    }
    if (active && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((suggestions.indexOf(active) + step + suggestions.length) % suggestions.length);
      return;
    }
    if (active && (event.key === 'Tab' || event.key === 'Enter') && !event.shiftKey) {
      event.preventDefault();
      pick(active);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendDraft(questionId);
    }
  };

  const placeholder = answering
    ? 'Type your answer'
    : ['Ask a question', searchMentions && '@ context', commands && '/ commands'].filter(Boolean).join(', ');

  return (
    <div className={styles.composer}>
      {trigger && (
        <div className={styles.popup}>
          {active ? (
            <ul id={listId} role="listbox" aria-label={trigger.kind === 'mention' ? 'Context' : 'Commands'}>
              {suggestions.map((suggestion) => (
                <li
                  key={suggestion.key}
                  id={optionId(suggestion)}
                  role="option"
                  aria-selected={suggestion === active}
                  className={cx(styles.option, suggestion === active && styles.activeOption)}
                  // keeps the focus in the text field
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(suggestion)}
                >
                  <span className={styles.optionLabel}>{suggestion.label}</span>
                  <span className={styles.secondary}>{suggestion.detail}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className={cx(styles.option, styles.secondary)} aria-hidden>
              {listStatus}
            </div>
          )}
        </div>
      )}
      <div role="status" className={styles.screenReaderOnly}>
        {trigger && (active ? `Suggestions: ${suggestions.length}. Up and Down choose, Enter inserts.` : listStatus)}
      </div>
      {/* one bordered surface, like a text field, that holds the text and its controls */}
      <div
        className={styles.surface}
        data-blank
        onMouseDown={(event) => {
          // a press on the blank parts of the surface puts the caret into the text, as in a plain text field. a
          // press on text, a control or a menu in a portal keeps its own behaviour
          if (event.target instanceof HTMLElement && event.target.dataset.blank !== undefined) {
            event.preventDefault();
            textRef.current?.focus();
          }
        }}
      >
        <TextArea
          ref={textRef}
          className={styles.field}
          rows={1}
          value={draft.text}
          placeholder={placeholder}
          aria-label="Message"
          aria-autocomplete="list"
          aria-controls={active && listId}
          aria-activedescendant={active && optionId(active)}
          onChange={({ currentTarget }) => {
            setCaret(currentTarget.selectionStart);
            setActiveIndex(0);
            setDismissedText(undefined);
            setDraft({ ...draft, text: currentTarget.value });
          }}
          onSelect={({ currentTarget }) => setCaret(currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
        />
        <div
          ref={rowRef}
          className={styles.controls}
          data-blank
          data-compact={(rowWidth > 0 && rowWidth < 320) || undefined}
        >
          <div className={styles.pickers} data-blank>
            <div className={styles.mode} data-blank>
              <ModeSelector mode={snapshot.mode} disabled={!idle} onChange={(mode) => session.setMode(mode)} />
            </div>
            <div className={styles.picker} data-blank>
              <ModelPicker disabled={!idle} compact={narrow} />
            </div>
          </div>
          <div className={styles.actions} data-blank>
            {/* with both Stop and Send in a narrow row, the model name keeps the room. a screen reader still reads it */}
            <ContextUsage
              selected={chosenContext() ?? config.statusContext}
              context={snapshot.context}
              short={narrow}
              hidden={narrow && answering}
            />
            {!idle && (
              <Button
                key="stop"
                size="sm"
                variant="secondary"
                icon="square-shape"
                aria-label="Stop"
                tooltip="Stop the assistant"
                tooltipPlacement="top"
                onClick={() => {
                  session.stop();
                  textRef.current?.focus();
                }}
              />
            )}
            {(idle || answering) && (
              <Button
                key="send"
                className={styles.send}
                size="sm"
                icon="arrow-up"
                aria-label={answering ? 'Send answer' : 'Send'}
                // with a tooltip the button stays focusable while it is disabled, so the reason can be read
                tooltip={deletingChat ? 'This chat is being archived.' : sendTip(config, choice, draft.text, answering)}
                tooltipPlacement="top"
                disabled={deletingChat || !draft.text.trim() || (!answering && !canSend(config))}
                onClick={() => {
                  sendDraft(questionId);
                  textRef.current?.focus();
                }}
              />
            )}
          </div>
        </div>
      </div>
      {idle && asksForModel(choice) && (
        <div role="status" className={styles.secondary}>
          Choose a model to start.
        </div>
      )}
    </div>
  );
}

/** What Send does, or why it cannot send yet. */
function sendTip(config: AssistantConfig, choice: ModelChoiceState, text: string, answering: boolean) {
  if (answering) {
    return text.trim() ? 'Send the answer (Enter)' : 'Type your answer first';
  }
  if (!canSend(config)) {
    if (config.readiness?.waitsForPick || asksForModel(choice)) {
      return 'Choose a model first';
    }
    return isChecking(config)
      ? 'Checking the model, one moment'
      : 'The assistant cannot answer now. The message above says why.';
  }
  return text.trim() ? 'Send (Enter). Shift+Enter starts a new line.' : 'Type a message first';
}

const tokenFormat = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

interface UsageProps {
  selected?: AssistantConfig['statusContext'];
  context: SessionSnapshot['context'];
  /** Without the unit, for a narrow row. */
  short: boolean;
  /** Only for a screen reader. */
  hidden: boolean;
}

function ContextUsage({
  selected,
  context: { usedTokens, limitTokens: previousLimit, estimated },
  short,
  hidden,
}: UsageProps) {
  const styles = useStyles2(getStyles);
  const [touched, setTouched] = useState(false);
  const limitTokens = selected?.tokens ?? previousLimit;
  const used = `${estimated && usedTokens > 0 ? '~' : ''}${tokenFormat.format(usedTokens)}`;
  const counts = `${used} of ${tokenFormat.format(limitTokens)}`;
  const usage = `${counts} tokens`;
  const tip = `${estimated ? 'The next request uses about' : 'The last request used'} ${usedTokens.toLocaleString('en')} tokens. This chat’s context limit is ${limitTokens.toLocaleString('en')} tokens. ${selected?.source ?? UNKNOWN_CONTEXT}`;
  const meter = (
    <span
      role="meter"
      aria-label="Context in use"
      aria-valuemin={0}
      aria-valuemax={limitTokens}
      aria-valuenow={Math.min(usedTokens, limitTokens)}
      aria-valuetext={usage}
      onTouchEnd={(event) => {
        event.currentTarget.focus();
        setTouched(true);
      }}
      onBlur={() => setTouched(false)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          setTouched(false);
        }
      }}
      aria-description={tip}
      className={cx(
        styles.usage,
        usedTokens > limitTokens * 0.8 && styles.highUsage,
        hidden && styles.screenReaderOnly
      )}
    >
      {short ? counts : usage}
    </span>
  );
  return hidden ? (
    meter
  ) : (
    <Tooltip content={tip} show={touched || undefined}>
      {meter}
    </Tooltip>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  composer: css({
    position: 'relative',
    width: '100%',
    maxWidth: 800,
    margin: '0 auto',
    padding: theme.spacing(1, 2, 1.5),
  }),
  screenReaderOnly: getScreenReaderOnlyStyle(),
  // the border, background and focus of a text field of grafana, around the text and the controls
  surface: css({
    display: 'flex',
    flexDirection: 'column',
    border: `1px solid ${theme.components.input.borderColor}`,
    borderRadius: theme.shape.radius.default,
    background: theme.components.input.background,
    cursor: 'text',
    '&:hover': { borderColor: theme.components.input.borderHover },
    // only the text: a control in the row shows its own focus
    '&:has(textarea:focus)': styleMixins.getFocusStyles(theme),
  }),
  field: css({
    '&, &:hover, &:focus': {
      border: 'none',
      background: 'transparent',
      boxShadow: 'none',
      outline: 'none',
    },
    resize: 'none',
    minHeight: 0,
    // the text starts where the labels of the controls below it start
    padding: theme.spacing(1, 1.5, 0.5),
    overflowY: 'hidden',
  }),
  controls: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    padding: theme.spacing(0.5),
    cursor: 'default',
    // Make room for both names when the compact picker needs a provider tag.
    '&[data-compact], &:has([data-shared-model])': {
      flexWrap: 'wrap',
      '& > :first-child': { flexBasis: theme.spacing(34) },
      '& > :last-child': { marginLeft: 'auto' },
    },
    'textarea[data-scrolls] + &': { borderTop: `1px solid ${theme.colors.border.weak}` },
  }),
  pickers: css({ display: 'flex', alignItems: 'center', flex: '1 1 auto', minWidth: 0, gap: theme.spacing(0.5) }),
  mode: css({ display: 'flex', flex: '0 1 auto', minWidth: 0 }),
  // in a narrow row the model name gives way first, down to a few letters, and only then the mode
  picker: css({ display: 'flex', flex: '0 1000 auto', minWidth: theme.spacing(10) }),
  actions: css({ display: 'flex', alignItems: 'center', flex: 'none', gap: theme.spacing(0.5) }),
  // the arrow of a small button is too thin to read as the main action
  send: css({ svg: { width: 16, height: 16 } }),
  usage: css({
    marginRight: theme.spacing(0.5),
    whiteSpace: 'nowrap',
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
    fontVariantNumeric: 'tabular-nums',
  }),
  highUsage: css({ color: theme.colors.warning.text }),
  popup: css({
    position: 'absolute',
    bottom: '100%',
    left: theme.spacing(2),
    right: theme.spacing(2),
    zIndex: 1,
    padding: theme.spacing(0.5),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.elevated,
    boxShadow: theme.shadows.z3,
    ul: { listStyle: 'none' },
  }),
  option: css({
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: theme.spacing(0, 1),
    padding: theme.spacing(0.5, 1),
    borderRadius: theme.shape.radius.default,
    cursor: 'pointer',
  }),
  activeOption: css({ background: theme.colors.action.selected }),
  optionLabel: css({ overflowWrap: 'anywhere' }),
  secondary: css({
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
  }),
});
