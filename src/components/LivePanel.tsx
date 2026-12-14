import { css } from '@emotion/css';
import React, { type ReactNode, useContext, useState } from 'react';
import { type GrafanaTheme2, LoadingState, locationUtil } from '@grafana/data';
import { config, hasPermission, PanelRenderer } from '@grafana/runtime';
import { IconButton, LinkButton, PanelChrome, Spinner, useStyles2 } from '@grafana/ui';

import { describeRange, explorePath, findDataProblem, toPanelRequest } from '../chat/panelRequest';
import type { PanelDisplay } from '../contracts';
import { useElementWidth } from './useElementWidth';
import { useInView } from './useInView';
import { usePanelData } from './usePanelData';
import { useChat } from './useChat';
import { chatHref, InGrafanaTree } from './workspace';

const HEIGHT = 280;
/** Narrower than this, the time range goes under the title, so that the title keeps its room. */
const RANGE_BESIDE_TITLE_PX = 600;

/** These read contexts of Grafana that a React root of a plugin does not have. */
const NEEDS_GRAFANA_TREE: ReadonlySet<string> = new Set(['table', 'logs', 'traces']);

/** Draws a panel of a tool result with live data, on a page and in the docked panel. */
export function LivePanel({ display }: { display: PanelDisplay }) {
  // a copy of the same display must not start its queries again, and another display must not show the old data
  return <PanelOfDisplay key={JSON.stringify(display)} display={display} />;
}

function PanelOfDisplay({ display }: { display: PanelDisplay }) {
  const styles = useStyles2(getStyles);
  const [request] = useState(() => toPanelRequest(display));
  const { conversationId } = useChat();
  const needsPage = !useContext(InGrafanaTree) && NEEDS_GRAFANA_TREE.has(request.visualization);
  const [run, setRun] = useState(0);
  const [elementRef, width] = useElementWidth<HTMLDivElement>();
  const inView = useInView(elementRef);
  const { data, problem, loading, blocked, checked } = usePanelData(request, {
    active: inView && width > 0 && !needsPage,
    run,
    elementRef,
  });
  const needsDashboard = Boolean(request.problem || blocked);
  const drawable = !needsDashboard && !needsPage;
  // the query runner of 13.4 reports some failures only in the old field
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const queryError = data?.error?.message ?? data?.errors?.[0]?.message;

  const drawBody = (innerWidth: number, innerHeight: number): ReactNode => {
    if (request.problem ?? problem) {
      // grafana runs the saved panel on its dashboard. a list of dashboards would not help with this one
      return (
        <div className={styles.message}>
          {request.problem ?? problem}
          {needsDashboard && request.dashboardUid && (
            <LinkButton
              size="sm"
              variant="secondary"
              href={locationUtil.assureBaseUrl(`/d/${encodeURIComponent(request.dashboardUid)}`)}
            >
              Open the dashboard
            </LinkButton>
          )}
        </div>
      );
    }
    if (needsPage) {
      return (
        <div className={styles.message}>
          A panel of the type &quot;{request.visualization}&quot; needs a whole page.
          <LinkButton size="sm" variant="secondary" href={chatHref(conversationId)}>
            Open the workspace page
          </LinkButton>
        </div>
      );
    }
    if (!data) {
      return (
        <div className={styles.message}>
          <Spinner /> Loading
        </div>
      );
    }
    const dataProblem = findDataProblem(request, data);
    if (dataProblem) {
      return (
        <div className={styles.message}>
          {data.state === LoadingState.Error ? `The query failed: ${queryError ?? 'no reason was given'}` : dataProblem}
        </div>
      );
    }
    return (
      <PanelRenderer
        pluginId={request.visualization}
        title={request.title}
        data={data}
        options={request.options}
        fieldConfig={request.fieldConfig}
        width={innerWidth}
        height={innerHeight}
      />
    );
  };

  const range = !request.problem && <span className={styles.range}>{describeRange(request.rawRange)}</span>;
  const rangeBeside = width >= RANGE_BESIDE_TITLE_PX;
  const chrome = {
    // a text title gets the whole text as its tooltip when it is cut
    title: request.title,
    description: request.description,
    titleItems: rangeBeside && range,
    subHeaderContent: !rangeBeside && range,
    loadingState: drawable && inView && loading && !problem ? LoadingState.Loading : undefined,
    statusMessage: queryError,
    actions: (
      <>
        {drawable && <IconButton name="sync" tooltip="Refresh" disabled={loading} onClick={() => setRun(run + 1)} />}
        {!needsDashboard && checked && <ExploreLink path={explorePath(request)} />}
      </>
    ),
  };

  return (
    <div ref={elementRef} style={drawable ? { height: HEIGHT } : undefined}>
      {width > 0 &&
        (drawable ? (
          <PanelChrome {...chrome} width={width} height={HEIGHT}>
            {drawBody}
          </PanelChrome>
        ) : (
          // a panel that never gets data is as high as its message, which can wrap into many lines
          <PanelChrome {...chrome}>{drawBody(width, 0)}</PanelChrome>
        ))}
    </div>
  );
}

function ExploreLink({ path }: { path: string | undefined }) {
  if (!path || !config.exploreEnabled || !hasPermission('datasources:explore')) {
    return null;
  }
  return (
    <LinkButton
      size="sm"
      variant="secondary"
      fill="text"
      icon="compass"
      href={locationUtil.assureBaseUrl(path)}
      tooltip="Open in Explore"
      aria-label="Open in Explore"
    />
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  range: css({
    alignSelf: 'center',
    color: theme.colors.text.secondary,
    fontSize: theme.typography.sm.fontSize,
    whiteSpace: 'nowrap',
  }),
  message: css({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'safe center',
    gap: theme.spacing(1),
    height: '100%',
    overflowY: 'auto',
    color: theme.colors.text.secondary,
    textAlign: 'center',
    overflowWrap: 'anywhere',
  }),
});
