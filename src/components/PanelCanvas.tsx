import { css } from '@emotion/css';
import React, { memo, useCallback, useRef } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { Button, Text, useStyles2 } from '@grafana/ui';

import type { AgentSession, Mention, TimelineItem } from '../agent/session';
import { type AssistantConfig, type Draft, getChat, panelRequestText, removePanels } from '../chat/assistant';
import type { PanelDisplay } from '../contracts';
import { InvestigationReport } from '../investigation/InvestigationReport';
import { describeDisplay, describeDroppedSettings, type PanelDescription } from '../tools/dashboard/description';
import { isSqlType } from '../tools/dashboard/queries';
import { AddressLink } from './AddressLink';
import { PanelSlot } from './PanelSlot';
import { useSnapshot } from './useSnapshot';

interface Props {
  session: AgentSession;
  renderPanel: AssistantConfig['renderPanel'];
  /** Gets the element of each panel, so that the chat can lead to it. */
  elements: Map<PanelDisplay, HTMLElement>;
  /** Puts a request into the text field of the chat, which the user sends. Keep it the same function. */
  askInChat: (request: Draft) => void;
}

/**
 * Every query panel of the open conversation, in the order in which the tools returned them, and below them the links
 * to the dashboards and panels that the tools changed or read. A dashboard panel does not run here, because each live
 * place would run its queries again.
 */
export function PanelCanvas({ session, renderPanel, elements, askInChat }: Props) {
  const styles = useStyles2(getStyles);
  const snapshot = useSnapshot(session);
  const panels = panelsOf(snapshot.items);
  const links = linksOf(snapshot.items);
  const region = useRef<HTMLElement>(null);
  const remove = useCallback(
    (id?: string) => {
      removePanels(session, id);
      region.current?.focus({ preventScroll: true });
    },
    [session]
  );
  return (
    <section ref={region} tabIndex={-1} className={styles.region} aria-label="Panels">
      <InvestigationReport session={session} snapshot={snapshot} elements={elements} />
      <div className={styles.heading}>
        <Text element="h2" variant="h6">
          Panels
        </Text>
        {session.removePanels && panels.length > 1 && (
          <Button
            size="sm"
            variant="secondary"
            fill="text"
            disabled={snapshot.phase !== 'idle'}
            onClick={() => remove()}
          >
            Remove all panels
          </Button>
        )}
      </div>
      {panels.length === 0 && links.length === 0 && (
        <p className={styles.secondary}>
          Query results of this conversation appear here as live panels, and links to the dashboards and panels the
          assistant changed or read.
        </p>
      )}
      {panels.map(({ id, display }) => (
        <CanvasItem
          key={id}
          remove={session.removePanels && remove}
          busy={snapshot.phase !== 'idle'}
          id={id}
          display={display}
          renderPanel={renderPanel}
          elements={elements}
          askInChat={askInChat}
        />
      ))}
      {links.length > 0 && (
        <>
          <Text element="h3" variant="h6">
            Links
          </Text>
          <ul className={styles.links}>
            {links.map(({ path, title }) => (
              <li key={path}>
                <AddressLink address={path} text={title || path}>
                  {title || path}
                </AddressLink>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function panelsOf(items: TimelineItem[]) {
  return items.flatMap((item) =>
    item.type === 'tool' && item.result?.display?.kind === 'panel'
      ? [{ id: item.id, display: item.result.display }]
      : []
  );
}

/** One link for each address, with the title of the first result that named it. */
function linksOf(items: TimelineItem[]) {
  const titles = new Map<string, string>();
  for (const item of items) {
    const display = item.type === 'tool' ? item.result?.display : undefined;
    if (display?.kind === 'link' && !titles.has(display.path)) {
      titles.set(display.path, display.title);
    }
  }
  return Array.from(titles, ([path, title]) => ({ path, title }));
}

// the snapshot changes with every piece of an answer, and the panels do not
const CanvasItem = memo(function CanvasItem({
  remove,
  busy,
  id,
  display,
  renderPanel,
  elements,
  askInChat,
}: { id: string; display: PanelDisplay; busy: boolean; remove?: (id: string) => void } & Omit<Props, 'session'>) {
  const styles = useStyles2(getStyles);
  const panel = describeDisplay(display);
  return (
    <div
      className={styles.item}
      tabIndex={-1}
      ref={(element) => {
        if (element) {
          elements.set(display, element);
        }
        return () => {
          elements.delete(display);
        };
      }}
    >
      <PanelSlot display={display} renderPanel={renderPanel} />
      {(panel || remove) && (
        <div className={styles.actions}>
          {panel && (
            <Button
              size="sm"
              variant="secondary"
              fill="text"
              icon="plus"
              aria-label={`Add to dashboard: ${display.title}`}
              onClick={() => askInChat(addRequest(id, display, panel, getChat().draft))}
            >
              Add to dashboard
            </Button>
          )}
          {remove && (
            <Button
              size="sm"
              variant="secondary"
              fill="text"
              icon="trash-alt"
              aria-label={`Remove panel: ${display.title}`}
              disabled={busy}
              onClick={() => remove(id)}
            >
              Remove
            </Button>
          )}
        </div>
      )}
    </div>
  );
});

/**
 * Nothing is written without the user: the request goes into the text field, where the user names the dashboard and
 * sends it, and the model makes the change with the usual approval. The model never sees the display of a tool
 * result, so the request carries the panel itself, as a mention that the user does not have to read.
 */
function addRequest(id: string, display: PanelDisplay, panel: PanelDescription, draft: Draft): Draft {
  const { title, queries, dashboardQueries, dashboardUid } = display;
  // a statement of an older read compares its time with the moments of the panel
  const fixed = !dashboardQueries && queries.some(({ datasource }) => isSqlType(datasource.type));
  const dropped = describeDroppedSettings(display);
  // two panels can have one title, and each mention stays attached while its own text is in the draft
  const taken = new Set(draft.mentions.map(({ label }) => label));
  let label = title;
  for (let ordinal = 2; taken.has(label); ordinal++) {
    label = `${title} (${ordinal})`;
  }
  const mention: Mention = {
    kind: 'live panel',
    id,
    label,
    panel: { ...panel },
    note: [
      'The panel is in the form that add_panel of edit_dashboard and create_dashboard take.',
      fixed
        ? 'If its SQL compares the time with fixed moments, they stay the same on a dashboard.'
        : 'Its time range follows the time range of the dashboard.',
      ...(dashboardUid ? [`Its queries can use the variables of the dashboard with the UID ${dashboardUid}.`] : []),
      ...(dropped.length > 0
        ? [
            `add_panel has no field for these settings of the panel in the chat, so the panel on a dashboard goes ` +
              `without them: ${dropped.join('; ')}. Tell the user.`,
          ]
        : []),
    ].join(' '),
  };
  return { text: panelRequestText(mention), mentions: [mention] };
}

const getStyles = (theme: GrafanaTheme2) => ({
  region: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1.5),
    height: '100%',
    overflowY: 'auto',
    padding: theme.spacing(1.5, 2),
    overflowWrap: 'anywhere',
  }),
  item: css({
    flexShrink: 0,
    borderRadius: theme.shape.radius.default,
    // grafana removes the outline of an element that only a script can focus
    '&:focus': { boxShadow: `0 0 0 2px ${theme.colors.primary.border}` },
  }),
  heading: css({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }),
  actions: css({
    display: 'flex',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: theme.spacing(0.5),
    paddingTop: theme.spacing(0.5),
  }),
  links: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(0.5),
    margin: 0,
    paddingLeft: theme.spacing(2.5),
    fontSize: theme.typography.sm.fontSize,
  }),
  secondary: css({ color: theme.colors.text.secondary, fontSize: theme.typography.sm.fontSize }),
});
