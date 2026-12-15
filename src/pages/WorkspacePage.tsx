import { css, cx } from '@emotion/css';
import React, { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { type GrafanaTheme2, OrgRole, PageLayoutType } from '@grafana/data';
import { config as grafana, locationService, PluginPage, useChromeHeaderHeight } from '@grafana/runtime';
import { Button, ErrorBoundary, RadioButtonGroup, Text, useStyles2 } from '@grafana/ui';

import { viewer } from '../assistant/viewer';
import { type Draft, getChat, setDraft } from '../chat/assistant';
import ChatView from '../components/ChatView';
import { ConversationList } from '../components/ConversationList';
import { DeletionNotice } from '../components/DeletionNotice';
import { NewConversationButton } from '../components/NewConversationButton';
import { PanelCanvas } from '../components/PanelCanvas';
import { useChat } from '../components/useChat';
import { useElementWidth } from '../components/useElementWidth';
import { InGrafanaTree, SETTINGS_PATH, USAGE_PATH } from '../components/workspace';
import { PLUGIN_NAME } from '../constants';
import type { PanelDisplay } from '../contracts';
import { coverPanel } from '../shell/panelState';
import { leaveWorkspace } from '../shell/previousPage';
import { useChatUrl } from './useChatUrl';
import { MIN_PANELS_WIDTH, useSidebarWidth } from './useSidebarWidth';

// React caches a rejected import on the lazy component. Give each opening a fresh attempt.
const loadManagement = () => lazy(() => import('../management/Management'));

/** From this width on the list, the chat and the canvas fit side by side. */
const WIDE_PX = 1000;
const DOCK_LIST_PX = 900;
const MIN_CHAT_WIDTH = 320;

type Area = 'chat' | 'canvas';

const AREAS: Array<{ value: Area; label: string }> = [
  { value: 'chat', label: 'Chat' },
  { value: 'canvas', label: 'Panels' },
];

export default function WorkspacePage() {
  const styles = useStyles2(getStyles);
  const headerHeight = useChromeHeaderHeight() ?? 0;
  const { session, conversationKey, config } = useChat();
  const { link, dialog } = useChatUrl(!!session);
  const [rootRef, width] = useElementWidth<HTMLDivElement>();
  const pageViewer = viewer();
  const listId = useId();
  const canvasId = useId();
  const listPanel = useRef<HTMLElement>(null);
  const listButton = useRef<HTMLButtonElement>(null);
  const [listOpen, setListOpen] = useState(true);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [canvasOpen, setCanvasOpen] = useState(true);
  const [narrowArea, setNarrowArea] = useState<Area>('chat');
  const [Management, setManagement] = useState<ReturnType<typeof loadManagement> | null>(null);
  const managing = Management !== null;
  const manageButton = useRef<HTMLButtonElement>(null);
  const closeManagement = () => {
    flushSync(() => setManagement(null));
    manageButton.current?.focus();
  };
  const chatArea = useRef<HTMLDivElement>(null);
  const [elements] = useState(() => new Map<PanelDisplay, HTMLElement>());
  useEffect(coverPanel, []);

  const wide = width >= WIDE_PX;
  const listDocked = width >= DOCK_LIST_PX;
  const listShown = listDocked ? listOpen : overlayOpen;
  const listOverlays = !listDocked && overlayOpen;
  const panelsDocked = wide && canvasOpen && !!session;
  const list = useSidebarWidth(
    'conversation-list',
    pageViewer?.userId,
    panelsDocked ? Math.min(width / 2, width - MIN_CHAT_WIDTH - MIN_PANELS_WIDTH) : width / 2
  );
  const panels = useSidebarWidth(
    'panels',
    pageViewer?.userId,
    Math.min(width / 2, width - MIN_CHAT_WIDTH - (listShown ? list.width : 0))
  );
  const isShown = (area: Area) => (wide ? area !== 'canvas' || canvasOpen : area === narrowArea);
  const closeOverlay = () => {
    setOverlayOpen(false);
    listButton.current?.focus();
  };
  const toggleList = () => {
    if (listDocked) {
      setListOpen(!listOpen);
    } else if (overlayOpen) {
      closeOverlay();
    } else {
      flushSync(() => setOverlayOpen(true));
      listPanel.current?.focus();
    }
  };
  const showChat = () => {
    setNarrowArea('chat');
    if (listOverlays) {
      closeOverlay();
    }
  };

  const askInChat = useCallback((request: Draft) => {
    const { draft } = getChat();
    flushSync(() => {
      // the user can be writing something else
      setDraft({
        text: draft.text.trim() ? `${draft.text.trimEnd()}\n\n${request.text}` : request.text,
        mentions: [...draft.mentions, ...request.mentions],
      });
      setNarrowArea('chat');
    });
    const field = chatArea.current?.querySelector('textarea');
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  }, []);

  // a panel is live in the canvas only, because each place would run its queries
  const renderReference = useCallback(
    (display: PanelDisplay) => (
      <Button
        size="sm"
        variant="secondary"
        fill="text"
        icon="arrow-right"
        iconPlacement="right"
        onClick={() => {
          // a hidden element takes no focus
          flushSync(() => (wide ? setCanvasOpen(true) : setNarrowArea('canvas')));
          elements.get(display)?.scrollIntoView({ block: 'nearest' });
          elements.get(display)?.focus();
        }}
      >
        Panel: {display.title}
      </Button>
    ),
    [elements, wide]
  );

  return (
    <PluginPage layout={PageLayoutType.Custom}>
      <InGrafanaTree.Provider value={true}>
        <div ref={rootRef} className={styles.workspace} style={{ height: `calc(100vh - ${headerHeight}px)` }}>
          {dialog}
          {link === 'opening' && <div role="status">Opening chat…</div>}
          {link === 'unavailable' && <div role="alert">This chat is not available</div>}
          <div className={styles.toolbar}>
            {!managing && (
              <Button size="sm" variant="secondary" icon="arrow-left" onClick={leaveWorkspace}>
                Back
              </Button>
            )}
            <div className={styles.title}>
              <Text element="h1" variant="h5" truncate>
                {PLUGIN_NAME}
              </Text>
            </div>
            {!managing && (
              <Button
                ref={listButton}
                size="sm"
                variant="secondary"
                aria-controls={listId}
                aria-expanded={listShown}
                onClick={toggleList}
              >
                {listShown ? 'Hide conversations' : 'Show conversations'}
              </Button>
            )}
            {!managing && !wide && (
              <RadioButtonGroup
                size="sm"
                aria-label="Visible area"
                options={AREAS}
                value={narrowArea}
                onChange={(area) => {
                  setNarrowArea(area);
                  setOverlayOpen(false);
                }}
              />
            )}
            {!managing && <NewConversationButton compact={!wide} onStart={showChat} />}
            {!managing && wide && (
              <Button
                size="sm"
                variant="secondary"
                aria-expanded={canvasOpen}
                onClick={() => setCanvasOpen(!canvasOpen)}
              >
                {canvasOpen ? 'Hide panels' : 'Show panels'}
              </Button>
            )}
            {!managing && pageViewer && (
              <>
                <Button size="sm" variant="secondary" icon="graph-bar" onClick={() => locationService.push(USAGE_PATH)}>
                  Usage
                </Button>
                {grafana.bootData.user.orgRole === OrgRole.Admin && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="sliders-v-alt"
                    onClick={() => locationService.push(SETTINGS_PATH)}
                  >
                    Settings
                  </Button>
                )}
              </>
            )}
            {!managing && (
              <Button
                ref={manageButton}
                size="sm"
                variant="secondary"
                icon="cog"
                onClick={() => setManagement(loadManagement)}
              >
                Manage assistant
              </Button>
            )}
          </div>
          <DeletionNotice />
          {managing && (
            <ErrorBoundary>
              {({ error }) =>
                error ? (
                  <div>
                    <p role="alert">Assistant settings could not be loaded. Try again or reload the page.</p>
                    <Button autoFocus onClick={closeManagement}>
                      Back to workspace
                    </Button>
                  </div>
                ) : (
                  <Suspense fallback={<Text>Loading assistant settings…</Text>}>
                    <Management onClose={closeManagement} />
                  </Suspense>
                )
              }
            </ErrorBoundary>
          )}
          <div className={cx(styles.areas, (managing || link === 'opening') && styles.hidden)}>
            {listOverlays && (
              <button
                type="button"
                className={styles.backdrop}
                aria-label="Close conversation list"
                tabIndex={-1}
                onClick={closeOverlay}
              />
            )}
            <aside
              id={listId}
              ref={listPanel}
              aria-label="Conversation history"
              tabIndex={-1}
              hidden={!listShown}
              className={cx(styles.area, styles.list, !listDocked && styles.overlay)}
              style={listDocked ? { flexBasis: list.width } : undefined}
              onKeyDown={(event) => {
                if (
                  listOverlays &&
                  event.key === 'Escape' &&
                  !event.defaultPrevented &&
                  event.target instanceof Node &&
                  event.currentTarget.contains(event.target)
                ) {
                  event.stopPropagation();
                  closeOverlay();
                }
              }}
            >
              {listShown && <ConversationList onOpen={showChat} />}
              {listDocked && listShown && (
                <div
                  className={styles.resizeHandle}
                  aria-label="Resize conversation list"
                  aria-controls={listId}
                  {...list.resizeHandle}
                />
              )}
            </aside>
            {/* stays in the page, so that a look at the list does not close what the user opened in the chat */}
            <div ref={chatArea} className={cx(styles.area, !isShown('chat') && styles.hidden)} inert={listOverlays}>
              <ChatView renderPanel={renderReference} />
            </div>
            {/* stays in the page too, because a panel that comes back would run its queries again */}
            {session && (
              <div
                id={canvasId}
                className={cx(styles.area, wide && styles.canvas, !isShown('canvas') && styles.hidden)}
                style={wide ? { flexBasis: panels.width } : undefined}
                inert={listOverlays}
              >
                {panelsDocked && (
                  <div
                    className={styles.resizeHandle}
                    aria-label="Resize panels"
                    aria-controls={canvasId}
                    {...panels.resizeHandle}
                  />
                )}
                <PanelCanvas
                  key={conversationKey}
                  session={session}
                  renderPanel={config.renderPanel}
                  elements={elements}
                  askInChat={askInChat}
                />
              </div>
            )}
          </div>
        </div>
      </InGrafanaTree.Provider>
    </PluginPage>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  workspace: css({ display: 'flex', flexDirection: 'column', minHeight: 320 }),
  toolbar: css({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(1),
    padding: theme.spacing(1, 2),
    borderBottom: `1px solid ${theme.colors.border.weak}`,
  }),
  title: css({ flex: 1, minWidth: 0 }),
  areas: css({ display: 'flex', flex: 1, minHeight: 0, position: 'relative', isolation: 'isolate' }),
  // the content of an area does not widen the page: a panel is as wide as its area was when it was measured
  area: css({ flex: 1, minWidth: 0, contain: 'inline-size', isolation: 'isolate' }),
  hidden: css({ display: 'none' }),
  list: css({
    flex: '0 0 auto',
    position: 'relative',
    zIndex: 1,
    borderRight: `1px solid ${theme.colors.border.weak}`,
    '& > [role="separator"]': { right: -4 },
  }),
  resizeHandle: css({
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 8,
    cursor: 'col-resize',
    touchAction: 'none',
    '&:hover, &:focus-visible': { background: theme.colors.primary.border },
  }),
  overlay: css({
    position: 'absolute',
    inset: '0 auto 0 0',
    width: `min(360px, calc(100% - ${theme.spacing(4)}))`,
    background: theme.colors.background.primary,
    zIndex: 2,
  }),
  backdrop: css({
    position: 'absolute',
    inset: 0,
    border: 0,
    background: theme.colors.background.canvas,
    opacity: 0.6,
    zIndex: 1,
  }),
  canvas: css({
    flex: '0 0 auto',
    position: 'relative',
    borderLeft: `1px solid ${theme.colors.border.weak}`,
    '& > [role="separator"]': { left: -4 },
  }),
});
