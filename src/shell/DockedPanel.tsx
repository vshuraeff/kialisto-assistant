import { css } from '@emotion/css';
import React, { lazy, Suspense, useLayoutEffect, useRef } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { ErrorBoundaryAlert, IconButton, LinkButton, Text, useStyles2, useTheme2 } from '@grafana/ui';

import { withAssistant } from '../assistant/withAssistant';
import { isComposing } from '../components/composition';
import { DeletionNotice } from '../components/DeletionNotice';
import { NewConversationButton } from '../components/NewConversationButton';
import { useChat } from '../components/useChat';
import { chatHref } from '../components/workspace';
import { PLUGIN_ID, PLUGIN_NAME } from '../constants';

// the plugin is preloaded on every page, and most pages never open the chat
const ChatView = lazy(() => withAssistant(() => import('../components/ChatView')));

export const PANEL_ELEMENT_ID = `${PLUGIN_ID}-panel`;
const TITLE_ELEMENT_ID = `${PLUGIN_ID}-panel-title`;
const PANEL_WIDTH = 400;

interface Props {
  top: number;
  autoFocus: boolean;
  onClose: () => void;
}

export function DockedPanel({ top, autoFocus, onClose }: Props) {
  const theme = useTheme2();
  const styles = useStyles2(getStyles);
  const panelRef = useRef<HTMLElement>(null);
  const { conversationId } = useChat();

  // before the effects of the chat, whose text field takes the focus from here
  useLayoutEffect(() => {
    if (autoFocus) {
      panelRef.current?.focus();
    }
  }, [autoFocus]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    // react also reports keys from menus, which are in the page outside this element and close on Escape themselves
    const inside = event.target instanceof Node && event.currentTarget.contains(event.target);
    if (event.key === 'Escape' && inside && !isComposing(event)) {
      event.stopPropagation();
      onClose();
    }
  };

  return (
    <>
      {/* a rule and not an inline style, so it also applies to a page element that core creates later */}
      <style>
        {`@media (min-width: ${theme.breakpoints.values.sm}px) {
          #pageContent { max-width: calc(100% - ${PANEL_WIDTH}px) !important; }
        }`}
      </style>
      <aside
        id={PANEL_ELEMENT_ID}
        ref={panelRef}
        className={styles.panel}
        style={{ top }}
        aria-labelledby={TITLE_ELEMENT_ID}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className={styles.header}>
          <Text element="h2" variant="h5" id={TITLE_ELEMENT_ID} truncate>
            {PLUGIN_NAME}
          </Text>
          <div className={styles.actions}>
            <NewConversationButton compact />
            <LinkButton
              size="sm"
              variant="secondary"
              fill="text"
              icon="expand-arrows-alt"
              href={chatHref(conversationId)}
              tooltip="Open the workspace page"
              aria-label="Open the workspace page"
            />
            <IconButton name="times" size="lg" tooltip={`Close ${PLUGIN_NAME}`} onClick={onClose} />
          </div>
        </div>
        <DeletionNotice />
        <div className={styles.body}>
          <ErrorBoundaryAlert title="The chat cannot be shown">
            <Suspense fallback={null}>
              <ChatView autoFocus={autoFocus} />
            </Suspense>
          </ErrorBoundaryAlert>
        </div>
      </aside>
    </>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  panel: css({
    position: 'fixed',
    right: 0,
    bottom: 0,
    width: PANEL_WIDTH,
    // too narrow to share, so the panel covers the page
    [theme.breakpoints.down('sm')]: { width: '100%' },
    zIndex: theme.zIndex.navbarFixed,
    display: 'flex',
    flexDirection: 'column',
    color: theme.colors.text.primary,
    background: theme.colors.background.primary,
    borderLeft: `1px solid ${theme.colors.border.weak}`,
    '&:focus': { outline: 'none' },
  }),
  header: css({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(1),
    padding: theme.spacing(1, 2),
    borderBottom: `1px solid ${theme.colors.border.weak}`,
  }),
  actions: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(0.5) }),
  body: css({
    flex: 1,
    minHeight: 0,
  }),
});
