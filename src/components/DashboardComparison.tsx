import { css, cx } from '@emotion/css';
import React, { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { GrafanaTheme2 } from '@grafana/data';
import { PanelRenderer } from '@grafana/runtime';
import { Button, ErrorBoundaryAlert, Spinner, Text, useStyles2 } from '@grafana/ui';

import { findDataProblem, toPanelRequest } from '../chat/panelRequest';
import { revealHidden } from '../chat/plainText';
import { safeFrame } from '../chat/safeSettings';
import type { SavedPanel } from '../tools/dashboard/document';
import type { DashboardPreview } from '../tools/dashboard/previewPanels';
import { useElementWidth } from './useElementWidth';
import { useInView } from './useInView';
import { InGrafanaTree } from './workspace';

const PAGE_SIZE = 12;

export function DashboardComparison({ create }: { create: () => DashboardPreview }) {
  const styles = useStyles2(getStyles);
  const preview = useMemo(() => create(), [create]);
  const { dashboard, added, removed, changed, addedRows, removedRows } = preview.changes;
  return (
    <>
      {dashboard.length > 0 && (
        <ul className={styles.list}>
          {dashboard.map((line) => (
            <li key={line}>{revealHidden(line)}</li>
          ))}
        </ul>
      )}
      <Block
        title="Added"
        items={added}
        rows={addedRows}
        draw={(panel) => <Preview panel={panel} side="after" preview={preview} frame={styles.added} />}
      />
      <Block
        title="Removed"
        items={removed}
        rows={removedRows}
        draw={(panel) => <Preview panel={panel} side="before" preview={preview} frame={styles.removed} />}
      />
      <Block
        title="Changed"
        items={changed}
        draw={({ before, after, settings, movedOnly }) =>
          movedOnly ? (
            <div>
              <strong>{panelTitle(after)}</strong> · Moved or resized
            </div>
          ) : (
            <>
              <div className={styles.pair}>
                <Preview panel={before} pairedWith={after} side="before" preview={preview} label="Before" />
                <Preview panel={after} pairedWith={before} side="after" preview={preview} label="After" />
              </div>
              <div className={styles.settings}>{settings.join(' · ')}</div>
            </>
          )
        }
      />
    </>
  );
}

function Block<T>({
  title,
  items,
  rows = [],
  draw,
}: {
  title: string;
  items: T[];
  rows?: string[];
  draw: (item: T) => ReactNode;
}) {
  const styles = useStyles2(getStyles);
  const [expanded, setExpanded] = useState(false);
  if (!items.length && !rows.length) {
    return null;
  }
  return (
    <section className={styles.block} aria-label={title}>
      <Text element="h4" variant="h6">
        {title}
      </Text>
      {rows.map((row, i) => (
        <div key={i}>Row “{revealHidden(row)}”</div>
      ))}
      {(expanded ? items : items.slice(0, PAGE_SIZE)).map((item, i) => (
        <div key={i}>{draw(item)}</div>
      ))}
      {!expanded && items.length > PAGE_SIZE && (
        <Button size="sm" variant="secondary" fill="text" type="button" onClick={() => setExpanded(true)}>
          +{items.length - PAGE_SIZE} more
        </Button>
      )}
    </section>
  );
}

const panelTitle = (panel: SavedPanel) => revealHidden(panel.title || panel.libraryPanel?.name || 'Untitled panel');
type Result = Awaited<ReturnType<DashboardPreview['load']>>;

function previewHeight(panel: SavedPanel, width: number) {
  // grafana's 24-column grid uses 30px rows and an 8px gap. scale wide panels down for the chat.
  const scale = Math.min(1, width / ((panel.box?.width ?? 12) * 48));
  return Math.max(120, Math.round(((panel.box?.height ?? 8) * 38 - 8) * scale));
}

function Preview({
  panel,
  pairedWith,
  side,
  preview,
  frame,
  label,
}: {
  panel: SavedPanel;
  pairedWith?: SavedPanel;
  side: 'before' | 'after';
  preview: DashboardPreview;
  frame?: string;
  label?: string;
}) {
  const styles = useStyles2(getStyles);
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const visible = useInView(ref);
  const needsPage = !useContext(InGrafanaTree) && ['table', 'logs', 'traces'].includes(panel.visualization);
  const [loaded, setLoaded] = useState<{ panel: SavedPanel; result: Result | string }>();
  const result = loaded?.panel === panel ? loaded.result : undefined;
  const active = visible && width > 0 && !needsPage && result === undefined;
  useEffect(() => {
    if (!active) {
      return;
    }
    const controller = new AbortController();
    const finish = (result: Result | string) => {
      if (!controller.signal.aborted) {
        setLoaded({ panel, result });
      }
    };
    preview
      .load(panel, side, controller.signal)
      .then(finish, (error: unknown) =>
        finish(error instanceof Error && error.message ? error.message : 'The panel could not be loaded.')
      );
    return () => controller.abort();
  }, [active, panel, preview, side]);

  const title = panelTitle(panel);
  const type = revealHidden(panel.libraryPanel ? 'Library panel' : panel.visualization || 'Unknown visualization');
  const place = panel.place.map(({ title }) => revealHidden(title)).join(' / ');
  const height = Math.max(previewHeight(panel, width), pairedWith ? previewHeight(pairedWith, width) : 0);
  return (
    <div className={styles.column}>
      {label && <span className={styles.label}>{label}</span>}
      {place && <span className={styles.label}>{place}</span>}
      <div className={styles.title}>{title}</div>
      <div className={cx(styles.frame, frame)} ref={ref} style={{ height }}>
        <ErrorBoundaryAlert title={`${type} could not be drawn`}>
          {needsPage ? (
            <div className={styles.message}>{type} needs the workspace page.</div>
          ) : typeof result === 'string' ? (
            <div className={styles.message}>
              {type} · {revealHidden(result)}
            </div>
          ) : !result || !width ? (
            <div className={styles.message}>{visible && <Spinner />} Loading preview</div>
          ) : (
            <Drawing result={result} width={width} height={height - 4} type={type} />
          )}
        </ErrorBoundaryAlert>
      </div>
    </div>
  );
}

function Drawing({ result, width, height, type }: { result: Result; width: number; height: number; type: string }) {
  const styles = useStyles2(getStyles);
  if ('text' in result) {
    return <div className={styles.text}>{revealHidden(result.text)}</div>;
  }
  const request = toPanelRequest(result.display);
  const problem = request.problem ?? findDataProblem(request, result.data);
  if (problem) {
    return (
      <div className={styles.message}>
        {type} · {revealHidden(problem)}
      </div>
    );
  }
  return (
    <PanelRenderer
      pluginId={request.visualization}
      title={revealHidden(request.title)}
      options={request.options}
      fieldConfig={request.fieldConfig}
      width={width}
      height={height}
      timeZone={result.timeZone}
      data={{ ...result.data, series: result.data.series.map(safeFrame) }}
    />
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  list: css({ margin: 0, paddingLeft: theme.spacing(2.5) }),
  block: css({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: theme.spacing(1.5),
    marginTop: theme.spacing(1),
    '& > button': { justifySelf: 'start' },
  }),
  pair: css({ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: theme.spacing(1) }),
  column: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(0.5), minWidth: 0 }),
  label: css({ fontSize: theme.typography.sm.fontSize, color: theme.colors.text.secondary }),
  title: css({ fontWeight: theme.typography.fontWeightMedium, marginBottom: 'auto' }),
  frame: css({
    border: `2px solid ${theme.colors.border.medium}`,
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.primary,
    overflow: 'auto',
    minWidth: 0,
  }),
  added: css({ borderColor: theme.colors.success.main }),
  removed: css({ borderColor: theme.colors.error.main }),
  message: css({
    display: 'grid',
    alignContent: 'center',
    justifyItems: 'center',
    minHeight: '100%',
    padding: theme.spacing(1),
    textAlign: 'center',
    color: theme.colors.text.secondary,
  }),
  text: css({ whiteSpace: 'pre-wrap', padding: theme.spacing(1) }),
  settings: css({
    marginTop: theme.spacing(0.5),
    fontSize: theme.typography.sm.fontSize,
    color: theme.colors.text.secondary,
  }),
});
