import { css } from '@emotion/css';
import React, { type ReactNode } from 'react';
import { type GrafanaTheme2, locationUtil } from '@grafana/data';
import { locationService } from '@grafana/runtime';
import { useStyles2 } from '@grafana/ui';

import { safeLink } from '../chat/links';

interface Props {
  /** Written by a model or a tool. */
  address: string;
  /** The link text without formatting. The address is shown when it says something else. */
  text: string;
  children: ReactNode;
}

/** A link when the address is safe to open, and plain text with the address otherwise. */
export function AddressLink({ address, text, children }: Props) {
  const styles = useStyles2(getStyles);
  const link = safeLink(address);
  const shown = link?.address ?? address;
  const note = withoutEndSlash(text) !== withoutEndSlash(shown) && <span className={styles.note}> ({shown})</span>;

  if (!link) {
    return (
      <>
        {children}
        {note}
      </>
    );
  }

  if (link.inGrafana) {
    const open = (event: React.MouseEvent) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      event.preventDefault();
      // grafana's own click handler on the document would navigate a second time
      event.stopPropagation();
      locationService.push(locationUtil.stripBaseFromUrl(link.address));
    };
    return (
      <>
        <a className={styles.link} href={locationUtil.assureBaseUrl(link.address)} onClick={open}>
          {children}
        </a>
        {note}
      </>
    );
  }

  // not an anchor: on a plain http page browsers look up the host of every anchor, and a host name can carry data out
  return (
    <>
      <button
        type="button"
        role="link"
        className={styles.link}
        onClick={() => window.open(link.address, '_blank', 'noopener,noreferrer')}
      >
        {children}
      </button>
      {note}
    </>
  );
}

function withoutEndSlash(address: string) {
  return address.endsWith('/') ? address.slice(0, -1) : address;
}

const getStyles = (theme: GrafanaTheme2) => ({
  link: css({
    display: 'inline',
    padding: 0,
    border: 0,
    background: 'none',
    font: 'inherit',
    textAlign: 'inherit',
    color: theme.colors.text.link,
    textDecoration: 'underline',
    overflowWrap: 'anywhere',
  }),
  note: css({
    color: theme.colors.text.secondary,
    overflowWrap: 'anywhere',
  }),
});
