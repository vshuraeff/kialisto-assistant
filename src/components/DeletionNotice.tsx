import { css } from '@emotion/css';
import React from 'react';
import type { GrafanaTheme2 } from '@grafana/data';
import { Button, Stack, useStyles2 } from '@grafana/ui';

import { clearDeletionError, undoDeletion } from '../chat/assistant';
import { useChat } from './useChat';

export function DeletionNotice() {
  const { deletion, deletionError } = useChat();
  const styles = useStyles2(getStyles);
  if (!deletion && !deletionError) {
    return null;
  }
  const count = deletion?.ids.length ?? 0;
  const chats = count === 1 ? '1 chat' : count + ' chats';
  return (
    <div className={styles.notice}>
      <Stack alignItems="center" justifyContent="space-between" gap={1}>
        {deletionError ? (
          <span role="alert">{deletionError}</span>
        ) : (
          <span role="status">
            {deletion?.undoable ? 'Archiving ' + chats + ' in a few seconds.' : 'Archiving ' + chats + '…'}
            {deletion?.undoable &&
              ' The summary model receives chat excerpts. You and your organization’s admins can see the title and summary.'}
          </span>
        )}
        {deletion?.undoable && (
          <Button size="sm" variant="secondary" onClick={undoDeletion}>
            Undo
          </Button>
        )}
        {deletionError && (
          <Button size="sm" variant="secondary" onClick={clearDeletionError}>
            Dismiss
          </Button>
        )}
      </Stack>
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  notice: css({
    padding: theme.spacing(1, 2),
    borderBottom: '1px solid ' + theme.colors.border.weak,
    background: theme.colors.background.secondary,
    overflowWrap: 'anywhere',
  }),
});
