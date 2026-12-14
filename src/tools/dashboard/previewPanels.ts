import { LoadingState, type PanelData } from '@grafana/data';
import { isPanelPluginInstalled } from '@grafana/runtime';

import { VISUALIZATIONS } from '../../chat/panelRequest';
import type { PanelDisplay } from '../../contracts';
import { ToolFailure } from '../query';
import { classifyDashboardChange, type DashboardChanges } from './changePreview';
import { withDeadline } from './deadline';
import { PATHS, type DashboardDocument, type SavedPanel } from './document';
import { getIn, objectOf, textOf, type JsonPath } from './json';
import { readPanelData } from './panelData';
import type { ReadToolDependencies } from './readTools';
import { NothingRan } from './runQueries';

const LIMIT = 4;
const PREVIEW_MS = 20_000;

type Result = { text: string } | { display: PanelDisplay; data: PanelData; timeZone?: string };

export interface DashboardPreview {
  changes: DashboardChanges;
  load(panel: SavedPanel, side: 'before' | 'after', signal: AbortSignal): Promise<Result>;
}

/** keep the same session policy as the checks on the approval card */
export function dashboardPreview(
  reader: ReadToolDependencies,
  before: DashboardDocument | null,
  after: DashboardDocument | null,
  dashboardUid?: string
): () => DashboardPreview {
  const active = new Set<Promise<void>>();
  let available = LIMIT;
  return () => ({
    changes: classifyDashboardChange(before, after),
    async load(panel, side, signal) {
      const document = side === 'before' ? before : after;
      if (!document || panel.libraryPanel) {
        throw new Error('Open the dashboard to view this library panel.');
      }
      // dispatch sends one request per data source, including for a mixed panel.
      const slots = Math.max(
        1,
        new Set(panel.queries.filter((q) => !q.notSent).map((q) => JSON.stringify(q.datasource))).size
      );
      if (slots > LIMIT) {
        throw new Error('This panel uses too many data sources for a preview.');
      }
      while (slots > available) {
        await Promise.race(active);
        signal.throwIfAborted();
      }
      signal.throwIfAborted();
      available -= slots;
      const task = withDeadline(
        (limited) => loadPanel(reader, document, panel, dashboardUid, limited),
        signal,
        () => new ToolFailure('The preview took too long.'),
        PREVIEW_MS
      );
      const done = task.then(release, release);
      active.add(done);
      function release() {
        available += slots;
        active.delete(done);
      }
      return task;
    },
  });
}

async function loadPanel(
  reader: ReadToolDependencies,
  document: DashboardDocument,
  panel: SavedPanel,
  dashboardUid: string | undefined,
  signal: AbortSignal
): Promise<Result> {
  const { title, visualization } = panel;
  const paths = PATHS[document.format].panel;
  const settings = (path: JsonPath) => objectOf(getIn(document.spec, [...panel.path, ...path]));
  const options = settings(paths.options);
  if (visualization === 'text') {
    // do not let proposed markdown or html load remote content
    return { text: textOf(options.content) || 'No text.' };
  }
  if (!visualization || !(await isPanelPluginInstalled(visualization))) {
    throw new Error('The visualization plugin is not installed.');
  }
  if (!VISUALIZATIONS.has(visualization)) {
    throw new Error('This visualization cannot be previewed here.');
  }
  signal.throwIfAborted();
  const preview = dashboardUid ? reader.page.previewContext(dashboardUid, panel.id) : undefined;
  const answer = await readPanelData(reader, { document, panel, dashboardUid, preview }, signal).catch(
    (error: unknown) => {
      if (error instanceof NothingRan) {
        throw new Error(error.approval ? 'This data source requires approval before a query can run.' : error.reason);
      }
      throw error;
    }
  );
  if (answer.errors.length) {
    throw new Error(`The query failed. ${answer.errors[0].message}`);
  }
  if (answer.hasTransformations) {
    throw new Error('Open the dashboard to see the transformed data.');
  }
  const { range, frames, queries } = answer;
  return {
    display: {
      kind: 'panel',
      title,
      visualization,
      queries,
      options,
      fieldConfig: settings(paths.fieldConfig),
      timeRange: { from: String(range.from.valueOf()), to: String(range.to.valueOf()) },
    },
    data: { state: LoadingState.Done, series: frames, timeRange: range },
    timeZone: preview?.timeZone,
  };
}
