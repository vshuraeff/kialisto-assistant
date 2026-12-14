import {
  refId,
  VISIBLE_SEARCH_RESULTS,
  type DataQuestionKind,
  type DataQuestionOption,
  type QuestionRef,
} from '../agent/askUser';
import type { TimeRange } from '../contracts';
import { isObject } from '../contracts/parse';
import {
  findMetricNames,
  getJson,
  GrafanaError,
  resolveTimeRange,
  ToolFailure,
  type DataSource,
  type GrafanaClient,
} from '../tools/query';
import { metricDetails } from '../tools/query/discovery';
import { pathSegment } from '../tools/query/request';
import { findDashboards, matching, MAX_METRIC_SOURCES, share } from './mentions';

const SEARCH_LIMIT = 20;
const METADATA_LIMIT_MS = 400;

/** All names and references are read through the signed-in user's Grafana client. */
export function createGroundedQuestions(grafana: GrafanaClient) {
  async function sources(signal: AbortSignal) {
    const found = await getJson(grafana, '/api/datasources', signal);
    if (!Array.isArray(found)) {
      throw new Error('Grafana did not return a list of data sources.');
    }
    return found.flatMap((value: unknown) => {
      const source = readSource(value);
      return source ? [source] : [];
    });
  }

  async function source(uid: string, signal: AbortSignal) {
    try {
      const found = readSource(await grafana.get(`/api/datasources/uid/${pathSegment(uid)}`, signal));
      return found?.uid === uid ? found : undefined;
    } catch (error) {
      if (error instanceof ToolFailure || (error instanceof GrafanaError && [401, 403, 404].includes(error.status))) {
        return undefined;
      }
      throw error;
    }
  }

  async function decorateMetric({ name, source }: { name: string; source: DataSource }, signal: AbortSignal) {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(METADATA_LIMIT_MS)]);
    // metadata is optional and the name was verified separately
    const { unit, help } = await metricDetails(grafana, source, name, limited).catch(() => ({
      unit: undefined,
      help: undefined,
    }));
    return metricOption(name, source, unit, help);
  }

  return {
    async canSearch(kind: DataQuestionKind, signal: AbortSignal) {
      return kind !== 'metric' || (await sources(signal)).some(({ type }) => type === 'prometheus');
    },

    async resolve(
      kind: DataQuestionKind,
      ref: QuestionRef,
      timeRange: TimeRange,
      signal: AbortSignal,
      details: boolean
    ) {
      if (kind === 'dashboard' && 'uid' in ref) {
        const found = await findDashboards(grafana, { dashboardUIDs: ref.uid }, 1, signal);
        const exact = found.find(({ uid }) => uid === ref.uid);
        return exact && dashboardOption(exact);
      }
      if (kind === 'datasource' && 'uid' in ref) {
        const exact = await source(ref.uid, signal);
        return exact && sourceOption(exact);
      }
      if (kind === 'metric' && 'datasourceUid' in ref) {
        const exact = await source(ref.datasourceUid, signal);
        if (exact?.type !== 'prometheus') {
          return undefined;
        }
        const range = resolveTimeRange({}, timeRange);
        try {
          const { names } = await findMetricNames(
            grafana,
            exact,
            { search: ref.name, range, exact: true, limit: 1 },
            signal
          );
          if (names.includes(ref.name)) {
            return details ? decorateMetric({ source: exact, name: ref.name }, signal) : metricOption(ref.name, exact);
          }
        } catch (error) {
          if (!(error instanceof ToolFailure) || error.outcomeUnknown) {
            throw error;
          }
        }
      }
      return undefined;
    },

    async search(kind: DataQuestionKind, query: string, timeRange: TimeRange, signal: AbortSignal) {
      switch (kind) {
        case 'dashboard':
          return (await findDashboards(grafana, { query }, SEARCH_LIMIT, signal))
            .slice(0, SEARCH_LIMIT)
            .map(dashboardOption);
        case 'datasource':
          return matching((await sources(signal)).map(sourceOption), query).slice(0, SEARCH_LIMIT);
        case 'metric': {
          const range = resolveTimeRange({}, timeRange);
          const prometheus = (await sources(signal))
            .filter(({ type }) => type === 'prometheus')
            .slice(0, MAX_METRIC_SOURCES);
          const parts = await Promise.allSettled(
            prometheus.map(async (source) => {
              const { names } = await findMetricNames(
                grafana,
                source,
                { search: query, range, limit: SEARCH_LIMIT },
                signal
              );
              return names.map((name) => ({ name, source }));
            })
          );
          const found = share(
            parts.map((part) => (part.status === 'fulfilled' ? part.value : [])),
            SEARCH_LIMIT
          );
          if (found.length === 0 && parts.some(({ status }) => status === 'rejected')) {
            throw new Error('The metric search failed.');
          }
          return Promise.all(
            found.map(({ name, source }, index) =>
              index < VISIBLE_SEARCH_RESULTS ? decorateMetric({ name, source }, signal) : metricOption(name, source)
            )
          );
        }
      }
    },
  };
}

function readSource(value: unknown): DataSource | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { uid, name, type } = value;
  if (typeof uid === 'string' && uid && typeof name === 'string' && name && typeof type === 'string' && type) {
    return { uid, name, type };
  }
  return undefined;
}

export function dashboardOption({
  uid,
  title,
  folder,
}: {
  uid: string;
  title: string;
  folder: string;
}): DataQuestionOption {
  const ref = { uid };
  return { id: refId(ref), ref, label: title, hint: folder };
}

export function sourceOption({ uid, name, type }: DataSource): DataQuestionOption {
  const ref = { uid };
  return { id: refId(ref), ref, label: name, hint: type };
}

export function metricOption(
  name: string,
  { uid, name: sourceName }: DataSource,
  unit?: string,
  help?: string
): DataQuestionOption {
  const ref = { datasourceUid: uid, name };
  return { id: refId(ref), ref, label: name, sourceName, hint: [sourceName, unit, help].filter(Boolean).join(' · ') };
}
