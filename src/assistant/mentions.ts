import { untilAborted } from '../agent/modelRequest';
import type { Mention } from '../agent/session';
import type { AssistantConfig } from '../chat/assistant';
import { MAX_SUGGESTIONS } from '../chat/suggestions';
import { captureView } from '../chat/viewContext';
import { isObject } from '../contracts/parse';
import {
  findMetricNames,
  getJson,
  listDataSources,
  listLabels,
  resolveTimeRange,
  type DataSource,
  type GrafanaClient,
} from '../tools/query';
import { viewer } from './viewer';

/** The list waits for its slowest part, so a part that takes longer is left out. */
const PART_LIMIT_MS = 1500;
/** Each of them is asked for metrics after every pause in the typing. */
export const MAX_METRIC_SOURCES = 5;
/** One character fits almost every name. */
const MIN_METRIC_QUERY = 2;
/** The names of labels do not depend on the typed text. */
const LABELS_TTL_MS = 60_000;
const MAX_KEPT_LABELS = 20;
/** Longer than a search waits, so that a slow source has an answer for a later one. */
const LABELS_LIMIT_MS = 10_000;

/** The id of each mention is what the tools take: the uid of a data source or dashboard, the name of a metric or label. */
export function createMentionSearch(grafana: GrafanaClient): NonNullable<AssistantConfig['searchMentions']> {
  const findLabels = createLabelSearch(grafana);

  async function dashboards(filter: Record<string, string>, signal: AbortSignal): Promise<Mention[]> {
    const found = await findDashboards(grafana, filter, MAX_SUGGESTIONS, signal);
    return found.map(({ uid, title }) => ({ kind: 'dashboard', id: uid, label: title }));
  }

  async function findSources(search: string): Promise<Mention[]> {
    const sources = listDataSources(grafana).map(({ uid, name }) => ({
      kind: 'datasource' as const,
      id: uid,
      label: name,
    }));
    return matching(sources, search);
  }

  function findInPrometheus(search: string, signal: AbortSignal): Array<Promise<Mention[]>> {
    const sources = listDataSources(grafana)
      .filter(({ type }) => type === 'prometheus')
      .slice(0, MAX_METRIC_SOURCES);
    // called inside of each part, because it throws for a time range that nobody can read
    const scope = () => ({ search, range: resolveTimeRange({}, captureView().timeRange) });
    const toMentions = (kind: 'metric' | 'label', datasourceUid: string, names: string[]) =>
      matching(
        names.map((name) => ({ kind, id: name, label: name, datasourceUid })),
        search
      );
    return [
      ...sources.map(async (source) =>
        toMentions('metric', source.uid, (await findMetricNames(grafana, source, scope(), signal)).names)
      ),
      ...sources.map(async (source) => toMentions('label', source.uid, await findLabels(source, signal))),
    ];
  }

  /** What is likely meant before anything is typed. */
  function findFirst(signal: AbortSignal): Array<Promise<Mention[]>> {
    const { dashboardUid } = captureView().page;
    const starred = dashboards({ starred: 'true' }, signal);
    return [
      ...(dashboardUid ? [dashboards({ dashboardUIDs: dashboardUid }, signal)] : []),
      findSources(''),
      starred.then((found) => found.filter(({ id }) => id !== dashboardUid)),
    ];
  }

  return async (query, signal) => {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(PART_LIMIT_MS)]);
    const parts = query
      ? [
          findSources(query),
          dashboards({ query }, limited),
          ...(query.length >= MIN_METRIC_QUERY ? findInPrometheus(query, limited) : []),
        ]
      : findFirst(limited);
    const results = await Promise.allSettled(parts);
    const found = share(results.map((result) => (result.status === 'fulfilled' ? result.value : [])));
    if (found.length === 0 && results.some(({ status }) => status === 'rejected')) {
      // an empty list would say that there is no such name
      throw new Error('The search failed.');
    }
    return found;
  };
}

export async function findDashboards(
  grafana: GrafanaClient,
  filter: Record<string, string>,
  limit: number,
  signal: AbortSignal
) {
  const query = new URLSearchParams({ type: 'dash-db', limit: String(limit), ...filter });
  const found = await getJson(grafana, `/api/search?${query}`, signal);
  return (Array.isArray(found) ? found : []).flatMap((item: unknown) =>
    isObject(item) && typeof item.uid === 'string' && item.uid && typeof item.title === 'string' && item.title
      ? [
          {
            uid: item.uid,
            title: item.title,
            folder: (typeof item.folderTitle === 'string' && item.folderTitle) || 'General',
          },
        ]
      : []
  );
}

/** All label names of a Prometheus source in the time range of the page. Requests and answers are shared for a minute. */
function createLabelSearch(grafana: GrafanaClient) {
  const kept = new Map<string, { names: Promise<string[]>; until: number }>();

  return async (source: DataSource, signal: AbortSignal): Promise<string[]> => {
    const { timeRange } = captureView();
    const user = viewer();
    if (!user) {
      return (await listLabels(grafana, source, { range: resolveTimeRange({}, timeRange) }, signal)).names;
    }
    // the texts and not the moments, because now-1h is another moment in each search
    const key = JSON.stringify([user.key, source.uid, timeRange.from, timeRange.to]);
    const known = kept.get(key);
    if (known && Date.now() < known.until) {
      return untilAborted(known.names, signal);
    }
    const range = resolveTimeRange({}, timeRange);
    // without the signal of the search, which ends with the next typed character
    const names = listLabels(grafana, source, { range }, AbortSignal.timeout(LABELS_LIMIT_MS)).then(
      (found) => found.names
    );
    const entry = { names, until: Date.now() + LABELS_TTL_MS };
    kept.delete(key);
    kept.set(key, entry);
    if (kept.size > MAX_KEPT_LABELS) {
      kept.delete([...kept.keys()][0]);
    }
    names.catch(() => {
      if (kept.get(key) === entry) {
        kept.delete(key);
      }
    });
    return untilAborted(names, signal);
  };
}

/** Names that start with the text come first. */
export function matching<T extends { label: string }>(mentions: T[], search: string): T[] {
  const place = ({ label }: T) => label.toLowerCase().indexOf(search.toLowerCase());
  return mentions.filter((mention) => place(mention) >= 0).sort((a, b) => Number(place(a) > 0) - Number(place(b) > 0));
}

/** Takes the first of each part, then the second of each, so that a part with many names leaves room for the others. */
export function share<T>(parts: T[][], limit = MAX_SUGGESTIONS): T[] {
  return parts
    .flatMap((mentions, part) => mentions.map((mention, rank) => ({ mention, part, rank })))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .sort((a, b) => a.part - b.part)
    .map(({ mention }) => mention);
}
