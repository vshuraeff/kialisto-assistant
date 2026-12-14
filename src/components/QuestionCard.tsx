import { css } from '@emotion/css';
import React, { useEffect, useId, useState } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Button, Input, useStyles2 } from '@grafana/ui';

import {
  fixedQuestionOptions,
  MAX_QUESTION_SELECTIONS,
  VISIBLE_SEARCH_RESULTS,
  type DataQuestionOption,
  type QuestionOption,
  type UserAnswer,
} from '../agent/askUser';
import type { QuestionItem } from '../agent/session';
import { revealHidden } from '../chat/plainText';
import { APPROVAL_DELAY_MS } from './ApprovalCard';
import { isComposing } from './composition';

interface Props {
  item: QuestionItem;
  onAnswer: (answer: UserAnswer) => void;
  onOther: () => void;
}

const SEARCH_DELAY_MS = 200;

export function QuestionCard({
  item: { question, answer, typed, options, search, initialLookupFailed, checking, checkProblem, unavailable },
  onAnswer,
  onOther,
}: Props) {
  const styles = useStyles2(getStyles);
  const titleId = useId();
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState<QuestionOption[]>([]);
  const [query, setQuery] = useState(question.search ?? '');
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ attempt: number; options: DataQuestionOption[] | null }>();
  const { multiple, recommended } = question;
  const userQuery = query.trim();
  const shouldSearch =
    search !== undefined && (userQuery.length > 0 || (options?.length ?? 0) < 2 || initialLookupFailed);
  const initialFailure = initialLookupFailed && attempt === 0;
  const resultOptions = initialFailure
    ? null
    : shouldSearch && result?.attempt === attempt
      ? result.options
      : undefined;
  const ranked = userQuery ? [] : (options ?? fixedQuestionOptions(question));
  const seen = new Set(ranked.map(({ id }) => id));
  const found = (resultOptions ?? []).filter(({ id }) => {
    if (seen.has(id) || unavailable?.includes(id)) {
      return false;
    }
    seen.add(id);
    return true;
  });
  const current = [...ranked.filter(({ id }) => !unavailable?.includes(id)), ...found.slice(0, VISIBLE_SEARCH_RESULTS)];
  const picks = selected.filter(({ id }) => !unavailable?.includes(id));
  const ordered = [...current, ...picks.filter(({ id }) => !current.some((option) => option.id === id))].sort(
    (a, b) => Number(b.id === recommended) - Number(a.id === recommended)
  );
  const disabled = !ready || checking;
  const atSelectionLimit = !!search && picks.length >= MAX_QUESTION_SELECTIONS;

  useEffect(() => {
    const timer = setTimeout(() => setReady(true), APPROVAL_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!search || !shouldSearch || initialFailure) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void search(userQuery, controller.signal).then(
        (options) => {
          if (!controller.signal.aborted) {
            setResult({ attempt, options });
          }
        },
        () => {
          if (!controller.signal.aborted) {
            setResult({ attempt, options: null });
          }
        }
      );
    }, SEARCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [attempt, search, shouldSearch, userQuery, initialFailure]);

  const toggle = (option: QuestionOption) => {
    if (picks.some(({ id }) => id === option.id)) {
      setSelected(picks.filter(({ id }) => id !== option.id));
    } else if (!atSelectionLimit) {
      setSelected([...picks, option]);
    }
  };

  const submit = (options: QuestionOption[]) => {
    if (disabled || options.length === 0) {
      return;
    }
    if (search) {
      onAnswer({ refs: options.flatMap(({ ref }) => (ref ? [ref] : [])) });
    } else {
      onAnswer({ ids: options.map(({ id }) => id) });
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      disabled ||
      isComposing(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.repeat ||
      (event.target instanceof HTMLInputElement && event.target.type === 'search')
    ) {
      return;
    }
    const option = /^[1-6]$/.test(event.key) ? ordered[Number(event.key) - 1] : undefined;
    if (option) {
      event.preventDefault();
      if (multiple) {
        toggle(option);
      } else {
        setSelected([option]);
        submit([option]);
      }
    }
  };

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      className={styles.card}
      tabIndex={answer === undefined ? 0 : undefined}
      onKeyDown={answer === undefined ? onKeyDown : undefined}
    >
      <div id={titleId} className={styles.title}>
        {revealHidden(question.question)}
      </div>
      {answer !== undefined ? (
        <div>{answer === null ? 'Unanswered' : `${typed ? 'You answered' : 'You chose'}: ${revealHidden(answer)}`}</div>
      ) : (
        <>
          {search && (
            <>
              <Input
                type="search"
                aria-label={question.kind === 'datasource' ? 'Search data sources' : `Search ${question.kind}s`}
                value={query}
                onChange={({ currentTarget }) => {
                  setQuery(currentTarget.value);
                  setAttempt((count) => count + 1);
                }}
              />
              {shouldSearch && resultOptions === null && (
                <div className={styles.actions}>
                  <span role="status">
                    {initialFailure ? 'Could not check all choices.' : 'Search failed. You can type an answer.'}
                  </span>
                  <Button type="button" size="sm" variant="secondary" onClick={() => setAttempt((count) => count + 1)}>
                    Retry
                  </Button>
                </div>
              )}
              {shouldSearch && resultOptions === undefined && <div role="status">Searching…</div>}
              {resultOptions?.length === 0 && <div role="status">Nothing found, try other words</div>}
            </>
          )}
          <div className={styles.options}>
            {ordered.map((option, index) => {
              const { id, label, hint, sketch } = option;
              const checked = picks.some((value) => value.id === id);
              return (
                <label
                  key={id}
                  className={styles.option}
                  onClick={(event) => {
                    // arrows and space can select a radio without submitting it
                    if (!disabled && !multiple && event.detail > 0) {
                      setSelected([option]);
                      submit([option]);
                    }
                  }}
                >
                  <input
                    type={multiple ? 'checkbox' : 'radio'}
                    name={titleId}
                    checked={checked}
                    disabled={disabled || (!!multiple && !checked && atSelectionLimit)}
                    aria-labelledby={`${titleId}-${index}-label`}
                    aria-describedby={hint ? `${titleId}-${index}-hint` : undefined}
                    aria-keyshortcuts={index < 6 ? String(index + 1) : undefined}
                    onChange={() => (multiple ? toggle(option) : setSelected([option]))}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !isComposing(event)) {
                        event.preventDefault();
                        submit(multiple ? picks : [option]);
                      }
                    }}
                  />
                  {sketch && (
                    <svg className={styles.sketch} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                      <path
                        d={sketch}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                  <span>
                    <span id={`${titleId}-${index}-label`}>
                      <span>{revealHidden(label)}</span>
                      {id === recommended && <span className={styles.recommended}>Recommended</span>}
                    </span>
                    {hint && (
                      <span id={`${titleId}-${index}-hint`} className={styles.hint}>
                        {revealHidden(hint)}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
          {checking && <div role="status">Checking your selection…</div>}
          {checkProblem && (
            <div role="status">
              {checkProblem === 'unavailable'
                ? 'A selection is no longer available. Choose another or type an answer.'
                : 'Could not check your selection. Retry or type an answer.'}
            </div>
          )}
          <div className={styles.actions}>
            {(multiple || picks.length > 0) && (
              <Button type="button" size="sm" disabled={disabled || picks.length === 0} onClick={() => submit(picks)}>
                {checkProblem === 'failed' ? 'Retry' : 'Answer'}
              </Button>
            )}
            <Button type="button" size="sm" variant="secondary" disabled={!ready} onClick={onOther}>
              Other…
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  card: css({
    display: 'grid',
    containerType: 'inline-size',
    gap: theme.spacing(1),
    padding: theme.spacing(1),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  }),
  title: css({ fontWeight: theme.typography.fontWeightMedium }),
  sketch: css({ width: 24, height: 24, flex: '0 0 auto', color: theme.colors.text.secondary }),
  options: css({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    '@container (min-width: 520px)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' },
    gap: theme.spacing(0.5),
  }),
  option: css({
    display: 'flex',
    alignItems: 'flex-start',
    gap: theme.spacing(1),
    padding: theme.spacing(1),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    cursor: 'pointer',
    '&:hover, &:has(:checked)': { background: theme.colors.action.selected },
  }),
  recommended: css({ marginLeft: theme.spacing(1), color: theme.colors.text.secondary }),
  hint: css({ display: 'block', color: theme.colors.text.secondary }),
  actions: css({ display: 'flex', gap: theme.spacing(1) }),
});
