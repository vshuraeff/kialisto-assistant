import { css } from '@emotion/css';
import React from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { ClipboardButton, useStyles2 } from '@grafana/ui';

interface Props {
  code: string;
  language?: string;
}

export function CodeBlock({ code, language }: Props) {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.block}>
      <div className={styles.header}>
        <span className={styles.language}>{language}</span>
        <ClipboardButton
          size="sm"
          fill="text"
          variant="secondary"
          icon="copy"
          aria-label="Copy code"
          getText={() => code}
        />
      </div>
      <pre className={styles.code}>{code}</pre>
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  block: css({
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.canvas,
  }),
  header: css({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(1),
    paddingLeft: theme.spacing(1),
    borderBottom: `1px solid ${theme.colors.border.weak}`,
  }),
  language: css({
    ...theme.typography.sm,
    color: theme.colors.text.secondary,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  code: css({
    margin: 0,
    padding: theme.spacing(1),
    border: 0,
    background: 'none',
    color: theme.colors.text.primary,
    fontFamily: theme.typography.fontFamilyMonospace,
    fontSize: theme.typography.sm.fontSize,
    // the panel is narrow, and wrapped lines need no second scroll area
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
});
