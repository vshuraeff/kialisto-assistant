import { css } from '@emotion/css';
import React from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Icon, useStyles2 } from '@grafana/ui';

import { useChat } from './useChat';

/** Parts of the assistant that do not work while the chat does. It stays in the page, so that changes are read out. */
export function SourceProblems() {
  const styles = useStyles2(getStyles);
  const { problems = [] } = useChat().config;
  return (
    <div role="status" aria-label="Limits of the assistant" className={styles.region}>
      {problems.map((problem) => (
        <div key={problem} className={styles.problem}>
          <Icon name="info-circle" size="sm" /> {problem}
        </div>
      ))}
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  region: css({ flexShrink: 0, maxHeight: '20%', overflowY: 'auto' }),
  problem: css({
    maxWidth: 800,
    margin: '0 auto',
    padding: theme.spacing(0.5, 2),
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
    overflowWrap: 'anywhere',
  }),
});
