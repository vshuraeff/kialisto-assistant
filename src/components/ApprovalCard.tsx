import { css, cx } from '@emotion/css';
import React, { useEffect, useId, useState } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Button, ErrorBoundaryAlert, Text, useStyles2 } from '@grafana/ui';

import { revealHidden } from '../chat/plainText';
import type { ApprovalPreview, SettingChange } from '../contracts';
import { DashboardComparison } from './DashboardComparison';
import { Disclosure } from './Disclosure';

interface Props {
  preview: ApprovalPreview;
  /** Absent once the decision was made. */
  onDecide?: (decision: 'approve' | 'reject') => void;
}

/** A card that appears under the pointer must not take a click that was meant for what was there before. */
export const APPROVAL_DELAY_MS = 500;

/** A longer value does not fit beside its setting in the docked panel. */
const MAX_SHORT_CHARS = 32;

/** What a call would change. All of it comes from a model or a tool, so it shows as plain text. */
export function ApprovalCard({ preview, onDecide }: Props) {
  const styles = useStyles2(getStyles);
  const titleId = useId();
  const [ready, setReady] = useState(false);
  const dashboard = onDecide && preview.dashboard;
  const { changes, dashboardSummary } = preview;
  // without any earlier value there is nothing to compare, and "Before: not set" in each line says nothing
  const compares = preview.changes.some(({ before }) => before !== null);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), APPROVAL_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  const settings = changes.length > 0 && (
    <dl className={styles.changes}>
      {changes.map((change, index) => (
        <Change key={index} change={change} compares={compares} />
      ))}
    </dl>
  );
  return (
    <div role="group" aria-labelledby={titleId} className={styles.card}>
      <div id={titleId} className={styles.title}>
        {revealHidden(preview.title)}
      </div>
      <div>
        Target: <Words text={revealHidden(preview.target)} />
      </div>
      {dashboard && (
        <ErrorBoundaryAlert title="The dashboard preview could not be shown">
          <DashboardComparison create={dashboard} />
        </ErrorBoundaryAlert>
      )}
      {dashboardSummary && (
        <>
          <div>{revealHidden(dashboardSummary.text)}</div>
          {dashboardSummary.note && <Text color="secondary">{revealHidden(dashboardSummary.note)}</Text>}
          {dashboardSummary.warnings.map((warning, index) => (
            <div key={index} className={styles.warning}>
              {revealHidden(warning)}
            </div>
          ))}
        </>
      )}
      {dashboardSummary || dashboard ? (
        <Disclosure label="Technical details">
          {dashboardSummary?.uid && <div>Dashboard UID: {revealHidden(dashboardSummary.uid)}</div>}
          <div className={styles.details}>{settings}</div>
          {preview.rawDiff && (
            <>
              <strong>JSON diff</strong>
              <Difference text={preview.rawDiff} />
            </>
          )}
        </Disclosure>
      ) : (
        <>
          {settings}
          {preview.rawDiff && (
            <Disclosure label="Technical details (JSON diff)">
              <Difference text={preview.rawDiff} />
            </Disclosure>
          )}
        </>
      )}
      {onDecide && (
        <div className={styles.actions}>
          <Button
            size="sm"
            type="button"
            disabled={!ready}
            aria-describedby={titleId}
            onClick={() => onDecide('approve')}
          >
            Approve
          </Button>
          <Button
            size="sm"
            type="button"
            variant="secondary"
            aria-describedby={titleId}
            onClick={() => onDecide('reject')}
          >
            Reject
          </Button>
        </div>
      )}
    </div>
  );
}

function Difference({ text }: { text: string }) {
  const styles = useStyles2(getStyles);
  return (
    <pre className={styles.diff} aria-label="Full difference" role="group">
      {revealHidden(text)
        .split(/(?<=\n)/)
        .map((line, index) => (
          <span
            key={index}
            className={line.startsWith('+') ? styles.added : line.startsWith('-') ? styles.removed : ''}
          >
            {line}
          </span>
        ))}
    </pre>
  );
}

function Change({ change: { setting, before, after }, compares }: { change: SettingChange; compares: boolean }) {
  const styles = useStyles2(getStyles);
  const sides = compares
    ? [
        { label: 'Before', value: before },
        { label: 'After', value: after },
      ]
    : [{ label: undefined, value: after }];
  const isLong = sides.some(({ value }) => value && (value.length > MAX_SHORT_CHARS || value.includes('\n')));
  return (
    <div className={cx(styles.change, !isLong && styles.shortChange)}>
      <dt className={styles.setting}>{revealHidden(setting)}</dt>
      {sides.map(({ label, value }, index) => (
        <dd key={index} className={styles.side}>
          {label && <span className={styles.label}>{label}</span>}{' '}
          {value ? (
            <span className={cx(styles.value, isLong && styles.longValue)}>
              <Words text={revealHidden(value)} />
            </span>
          ) : (
            <span className={styles.absent}>{value === null ? 'not set' : 'empty'}</span>
          )}
        </dd>
      ))}
    </div>
  );
}

/**
 * Keeps each word in one piece as long as it fits into a line. Without this a browser also breaks after a hyphen or a
 * slash, and then a name or a date in a query reads as two.
 */
function Words({ text }: { text: string }) {
  const styles = useStyles2(getStyles);
  return text.split(/(\s+)/).map((part, index) =>
    // the uneven parts are the blanks
    index % 2 === 0 && part ? (
      <span key={index} className={styles.word}>
        {part}
      </span>
    ) : (
      part
    )
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  card: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1),
    overflowWrap: 'anywhere',
  }),
  title: css({ fontWeight: theme.typography.fontWeightMedium }),
  warning: css({ color: theme.colors.warning.text }),
  details: css({ 'dt::first-letter': { textTransform: 'uppercase' } }),
  changes: css({ margin: 0, fontSize: theme.typography.sm.fontSize }),
  change: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(0.5),
    padding: theme.spacing(0.75, 0),
    borderBottom: `1px solid ${theme.colors.border.weak}`,
  }),
  // the setting on the left, and one line for each side on the right
  shortChange: css({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr)',
    columnGap: theme.spacing(1),
    dd: { gridColumn: 2 },
  }),
  setting: css({
    fontWeight: theme.typography.fontWeightRegular,
    color: theme.colors.text.secondary,
    whiteSpace: 'pre-wrap',
  }),
  side: css({ margin: 0 }),
  label: css({ display: 'inline-block', minWidth: '5em', color: theme.colors.text.secondary }),
  value: css({ whiteSpace: 'pre-wrap' }),
  longValue: css({
    display: 'block',
    padding: theme.spacing(0.75, 1),
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.secondary,
    fontFamily: theme.typography.fontFamilyMonospace,
  }),
  word: css({ display: 'inline-block', maxWidth: '100%' }),
  absent: css({ color: theme.colors.text.secondary, fontStyle: 'italic' }),
  diff: css({
    margin: 0,
    padding: theme.spacing(1),
    fontSize: theme.typography.sm.fontSize,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  added: css({ color: theme.colors.success.text }),
  removed: css({ color: theme.colors.error.text }),
  actions: css({ display: 'flex', gap: theme.spacing(1) }),
});
