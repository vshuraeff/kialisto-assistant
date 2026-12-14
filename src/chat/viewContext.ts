import { locationService } from '@grafana/runtime';

import type { PageContext, PanelQuery, TimeRange } from '../contracts';
import { isObject } from '../contracts/parse';

/** For a page without a time range in its address. */
const DEFAULT_TIME_RANGE: TimeRange = { from: 'now-1h', to: 'now' };

/** Reads page and time range from the address of the page, where Grafana keeps both. */
export function captureView(): { page: PageContext; timeRange: TimeRange } {
  const { pathname } = locationService.getLocation();
  const search = locationService.getSearch();

  if (pathname === '/explore') {
    const pane = firstExplorePane(search.get('panes'));
    const range = isObject(pane.range) ? pane.range : {};
    return {
      page: {
        explore: {
          ...(typeof pane.datasource === 'string' && { datasourceUid: pane.datasource }),
          queries: Array.isArray(pane.queries) ? pane.queries.filter(isPanelQuery) : [],
        },
      },
      timeRange: toTimeRange(range.from, range.to),
    };
  }

  const dashboardUid = /^\/d\/([^/]+)/.exec(pathname)?.[1];
  const panel = search.get('viewPanel') ?? search.get('editPanel') ?? search.get('inspect');
  // the address holds "4", "panel-4", or a longer key that contains "panel-4" for a repeated panel
  const panelId = /(?:^|panel-)(\d+)/.exec(panel ?? '')?.[1];
  return {
    page: {
      ...(dashboardUid && { dashboardUid }),
      ...(dashboardUid && panelId && { panelId: Number(panelId) }),
    },
    timeRange: toTimeRange(search.get('from'), search.get('to')),
  };
}

function firstExplorePane(panes: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(panes ?? '');
    const pane = isObject(parsed) ? Object.values(parsed)[0] : undefined;
    return isObject(pane) ? pane : {};
  } catch {
    return {};
  }
}

function isPanelQuery(query: unknown): query is PanelQuery {
  return (
    isObject(query) &&
    typeof query.refId === 'string' &&
    isObject(query.datasource) &&
    typeof query.datasource.uid === 'string' &&
    typeof query.datasource.type === 'string'
  );
}

function toTimeRange(from: unknown, to: unknown): TimeRange {
  const start = toTimeExpression(from);
  const end = toTimeExpression(to);
  return start && end ? { from: start, to: end } : DEFAULT_TIME_RANGE;
}

/** Grafana writes absolute times as ISO dates or as epoch milliseconds. Tools take only the second form. */
function toTimeExpression(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return undefined;
  }
  const text = String(value);
  const isDate = /^\d{4}-\d{2}-\d{2}T/.test(text) && !Number.isNaN(Date.parse(text));
  return isDate ? String(Date.parse(text)) : text;
}
