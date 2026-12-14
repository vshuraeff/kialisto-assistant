import { css } from '@emotion/css';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type GrafanaTheme2, ThemeContext } from '@grafana/data';
import { config, getAppEvents, ThemeChangedEvent } from '@grafana/runtime';
import { ToolbarButton, useStyles2 } from '@grafana/ui';

import { AssistantIcon } from '../components/AssistantIcon';
import { PLUGIN_NAME } from '../constants';
import { INITIAL_CHROME, watchChrome } from './chrome';
import { DockedPanel, PANEL_ELEMENT_ID } from './DockedPanel';
import { setPanelOpen, usePanelState } from './panelState';

interface Props {
  /** The element that this component keeps in Grafana's top bar and renders the button into. */
  buttonHost: HTMLElement;
}

/** The button and the docked panel. They live outside core's React tree and get none of its contexts. */
export function Shell({ buttonHost }: Props) {
  const theme = useGrafanaTheme();
  const [chrome, setChrome] = useState(INITIAL_CHROME);
  useEffect(() => watchChrome(buttonHost, setChrome), [buttonHost]);

  if (chrome.placement === 'hidden') {
    return null;
  }

  return (
    <ThemeContext.Provider value={theme}>
      <ButtonAndPanel top={chrome.headerHeight} buttonHost={chrome.placement === 'topbar' ? buttonHost : undefined} />
    </ThemeContext.Provider>
  );
}

function ButtonAndPanel({ top, buttonHost }: { top: number; buttonHost?: HTMLElement }) {
  const styles = useStyles2(getStyles);
  const { open, covered, takesFocus } = usePanelState();
  const buttonRef = useRef<HTMLButtonElement>(null);

  if (covered) {
    return null;
  }

  const button = (
    <ToolbarButton
      ref={buttonRef}
      variant={open ? 'active' : 'default'}
      tooltip={PLUGIN_NAME}
      aria-label={PLUGIN_NAME}
      aria-expanded={open}
      aria-controls={open ? PANEL_ELEMENT_ID : undefined}
      onClick={() => setPanelOpen(!open)}
    >
      <AssistantIcon />
    </ToolbarButton>
  );

  return (
    <>
      {buttonHost ? createPortal(button, buttonHost) : <div className={styles.floating}>{button}</div>}
      {open && (
        <DockedPanel
          top={top}
          autoFocus={takesFocus}
          onClose={() => {
            setPanelOpen(false);
            buttonRef.current?.focus();
          }}
        />
      )}
    </>
  );
}

function useGrafanaTheme() {
  const [theme, setTheme] = useState(config.theme2);
  useEffect(() => {
    const subscription = getAppEvents().subscribe(ThemeChangedEvent, (event) => setTheme(event.payload));
    return () => subscription.unsubscribe();
  }, []);
  return theme;
}

const getStyles = (theme: GrafanaTheme2) => ({
  floating: css({
    position: 'fixed',
    right: theme.spacing(2),
    bottom: theme.spacing(2),
    // same layer as the panel, which comes later and covers it, so it never sits on top of the panel content
    zIndex: theme.zIndex.navbarFixed,
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.secondary,
    boxShadow: theme.shadows.z2,
  }),
});
