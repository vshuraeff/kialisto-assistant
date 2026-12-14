import { css } from '@emotion/css';
import React, { useRef } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Button, useStyles2 } from '@grafana/ui';

import { discardUnsaved, historyStorage, openUnsaved, retryUnsaved } from '../chat/assistant';
import { explainLeftUnsaved } from './historyProblem';
import { useChat } from './useChat';
import { useLeaveConversation } from './useLeaveConversation';

/** Conversations that the user left and that exist only on this page. One that was never stored is in no list. */
export function UnsavedConversations() {
  const styles = useStyles2(getStyles);
  const { unsaved, config } = useChat();
  const { askAndLeave, dialog } = useLeaveConversation();
  const regionRef = useRef<HTMLDivElement>(null);

  const act = (action: () => void) => {
    // the button goes away with its conversation, and the focus must not fall out of the panel
    regionRef.current?.focus();
    action();
  };

  return (
    <div ref={regionRef} className={styles.region} tabIndex={-1}>
      {unsaved.map((conversation) => {
        const { key, problem } = conversation;
        return (
          <div key={key} role={problem && 'alert'} className={styles.item}>
            <span className={styles.text}>{explainLeftUnsaved(conversation)}</span>
            <div className={styles.actions}>
              <Button size="sm" variant="secondary" onClick={() => askAndLeave(() => act(() => openUnsaved(key)))}>
                Open
              </Button>
              {historyStorage(config) && (
                <Button size="sm" variant="secondary" icon="sync" onClick={() => act(() => retryUnsaved(key))}>
                  Try again
                </Button>
              )}
              <Button size="sm" variant="destructive" fill="outline" onClick={() => act(() => discardUnsaved(key))}>
                Discard
              </Button>
            </div>
          </div>
        );
      })}
      {dialog}
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  region: css({
    flexShrink: 0,
    maxHeight: '30%',
    overflowY: 'auto',
    '&:focus': { outline: 'none' },
  }),
  item: css({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(1),
    padding: theme.spacing(1, 2),
    borderBottom: `1px solid ${theme.colors.border.weak}`,
    background: theme.colors.warning.transparent,
    fontSize: theme.typography.sm.fontSize,
  }),
  text: css({ flex: '1 1 200px', overflowWrap: 'anywhere' }),
  actions: css({ display: 'flex', gap: theme.spacing(1) }),
});
