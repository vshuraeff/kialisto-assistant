import { css } from '@emotion/css';
import React, { type ReactNode, useId, useState } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Icon, useStyles2 } from '@grafana/ui';

interface Props {
  label: ReactNode;
  /** Rendered only while open, so long content costs nothing until someone asks for it. */
  children: ReactNode;
  /** Stands in for the content while it is closed. */
  summary?: ReactNode;
  buttonRef?: React.Ref<HTMLButtonElement>;
  defaultOpen?: boolean;
  onOpen?: () => void;
}

export function Disclosure({ label, children, summary, buttonRef, defaultOpen = false, onOpen }: Props) {
  const styles = useStyles2(getStyles);
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  return (
    <div>
      <button
        ref={buttonRef}
        type="button"
        className={styles.button}
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        onClick={() => {
          setOpen(!open);
          if (!open) {
            onOpen?.();
          }
        }}
      >
        <Icon name={open ? 'angle-down' : 'angle-right'} />
        {label}
      </button>
      {open ? (
        <div id={contentId} className={styles.content}>
          {children}
        </div>
      ) : (
        summary && <div className={styles.summary}>{summary}</div>
      )}
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  button: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(0.5),
    width: '100%',
    padding: 0,
    border: 0,
    background: 'none',
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
    textAlign: 'left',
    '&:hover': { color: theme.colors.text.primary },
  }),
  content: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1),
    paddingTop: theme.spacing(0.5),
  }),
  summary: css({
    paddingTop: theme.spacing(0.5),
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: theme.colors.text.secondary,
  }),
});
