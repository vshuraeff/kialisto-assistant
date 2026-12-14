import {
  CoreApp,
  LoadingState,
  rangeUtil,
  type DataQueryError,
  type DataQueryRequest,
  type DataSourceApi,
  type PanelData,
  type ScopedVars,
  type TimeRange,
} from '@grafana/data';
import { getDataSourceSrv, getRunRequest, isExpressionReference, toDataQueryError } from '@grafana/runtime';

import type { PanelQuery } from '../../contracts';
import { nonEmptyString, object, tolerant } from '../../contracts/parse';
import {
  queryRunsWithoutApproval,
  SourceNotMarked,
  SQL_SOURCE_TYPES,
  ToolFailure,
  type DataSource,
  type SqlMarkPolicy,
} from '../query';
import { defaultGrafanaClient } from '../query/grafana';
import { getJson, MAX_POINTS, pathSegment } from '../query/request';
import { describeSource, toolsOfType } from '../query/sources';
import { quoted } from '../query/text';
import { isExpression } from './document';
import { placeholdersIn } from './placeholders';
import { finishQuery } from './queries';

export interface QueryRuntime {
  /** Grafana's page settings, used for resolving dashboard defaults and variables. */
  findSource(source: { uid?: string; type?: string; name?: string }): DataSource | undefined;
  refreshSource(uid: string, signal: AbortSignal): Promise<DataSource | undefined>;
  open(uid: string): Promise<DataSourceApi>;
  run(datasource: DataSourceApi, request: DataQueryRequest): { subscribe(observer: PanelObserver): Subscription };
}

interface PanelObserver {
  next(data: PanelData): void;
  error(error: unknown): void;
  complete(): void;
}

interface Subscription {
  unsubscribe(): void;
}

const parseSource = tolerant(object<DataSource>({ uid: nonEmptyString, name: nonEmptyString, type: nonEmptyString }));

export const defaultQueryRuntime: QueryRuntime = {
  findSource: ({ uid, type, name }) => {
    const found = getDataSourceSrv().getInstanceSettings(uid || type ? { uid, type } : name);
    return found && { uid: found.uid, name: found.name, type: found.type };
  },
  refreshSource: async (uid, signal) =>
    parseSource(await getJson(defaultGrafanaClient, `/api/datasources/uid/${pathSegment(uid)}`, signal)),
  open: (uid) => getDataSourceSrv().get({ uid }),
  run: (datasource, request) => getRunRequest()(datasource, request),
};

export interface RunRequest {
  /** Complete: each with the data source that it is sent to. */
  queries: PanelQuery[];
  range: TimeRange;
  timeZone: string;
  /** Values that Grafana puts into what is left of the variables. */
  scopedVars: ScopedVars;
  maxDataPoints?: number;
  minInterval?: string;
  panelId?: number;
  dashboardUid?: string;
  /** When the queries have to end, in milliseconds since the epoch. What came until then is the answer. */
  endsAt?: number;
}

/** Why a query of a panel needs the approval of the user. */
export interface ApprovalNeed {
  source: DataSource;
  /** `unconfirmed`: Grafana did not confirm the user, the organization or the mark in time. */
  why: 'not marked' | 'unconfirmed' | 'other type';
}

/** No query was sent. `reason` stands alone where nobody can follow the advice to the model. */
export class NothingRan extends ToolFailure {
  constructor(
    readonly reason: string,
    advice = '',
    /** Set when only an approval would let the query run. */
    readonly approval?: ApprovalNeed
  ) {
    super(`Nothing ran: ${reason}.${advice && ` ${advice}`}`);
  }
}

/** Grafana looks for a name before it looks for a uid, so another source with that name would get the query. */
export async function openSource(runtime: QueryRuntime, source: DataSource): Promise<DataSourceApi> {
  const instance = await runtime.open(source.uid);
  requireInstance(source, instance);
  return instance;
}

function requireInstance(source: DataSource, instance: DataSourceApi) {
  if (instance.uid !== source.uid) {
    throw new NothingRan(
      `the uid of the ${describeSource(source)} is also the name of another data source, and Grafana would ask that one`,
      'Tell the user to rename it.'
    );
  }
  if (instance.type !== source.type) {
    throw new NothingRan(
      `Grafana opened the ${describeSource(source)} with a different type`,
      'Tell the user to check its configuration and reload Grafana.'
    );
  }
}

const DEFAULT_POINTS = 500;
let runs = 0;

type Marks = Pick<SqlMarkPolicy, 'confirmUnseen'> & Partial<Pick<SqlMarkPolicy, 'readOnlySqlSources'>>;

/** Confirms every final target before the first request. Replay supplies only a fresh mark check. */
export async function dispatchPanelQueries(
  runtime: QueryRuntime,
  marks: Marks,
  request: RunRequest,
  signal: AbortSignal,
  observer: PanelObserver
): Promise<void> {
  signal.throwIfAborted();
  const byUid = new Map<string, PanelQuery[]>();
  for (const query of request.queries) {
    const { uid, type } = query.datasource;
    if (isExpression(query.datasource) || isExpressionReference(query.datasource)) {
      throw new NothingRan(`query ${quoted(query.refId, 60)} uses a Grafana expression that needs approval there`);
    }
    if (!uid || uid === 'default' || placeholdersIn(uid).length > 0 || !type) {
      throw new NothingRan(`the data source of query ${quoted(query.refId, 60)} is not known`);
    }
    const targets = byUid.get(uid) ?? [];
    if (targets.length > 0 && targets[0].datasource.type !== type) {
      throw new NothingRan(`the data source of query ${quoted(query.refId, 60)} is not known`);
    }
    targets.push({ ...finishQuery(query, query.refId, { uid, type }), ...(query.hide === true && { hide: true }) });
    byUid.set(uid, targets);
  }
  if (byUid.size === 0) {
    throw new NothingRan('the panel has no queries');
  }

  const batches = await Promise.all(
    [...byUid].map(async ([uid, targets]) => {
      const { refId, datasource: expected } = targets[0];
      const unknownSource = () => new NothingRan(`the data source of query ${quoted(refId, 60)} is not known`);
      const instance = await runtime.open(uid).catch(() => {
        signal.throwIfAborted();
        throw new ToolFailure('Nothing ran: the data source cannot be loaded.');
      });
      const source = { uid, type: expected.type, name: instance.name || uid };
      const interval = byUid.size === 1 ? instance.interval : undefined;
      return { source, instance, unknownSource, request: panelRequest(request, targets, interval) };
    })
  );
  signal.throwIfAborted();
  const marked = marks.readOnlySqlSources?.();
  for (const { source } of batches) {
    if (!queryRunsWithoutApproval({ origin: 'model', datasource: source }, marked ?? [source.uid])) {
      throw approvalNeeded(source, `the panel reads from the ${describeSource(source)}`, unmarkedOrOther(source));
    }
  }
  // Resolve every destination after plugin loading, including slow library or SQL sources.
  const current = await Promise.all(
    batches.map(({ source, unknownSource }) =>
      runtime.refreshSource(source.uid, signal).catch(() => {
        signal.throwIfAborted();
        throw unknownSource();
      })
    )
  );
  signal.throwIfAborted();
  const currentMarks = marks.readOnlySqlSources?.();
  batches.forEach(({ source, instance, unknownSource }, index) => {
    const destination = current[index];
    if (!destination || destination.uid !== source.uid || destination.type !== source.type) {
      throw unknownSource();
    }
    requireInstance(destination, instance);
    if (currentMarks && !queryRunsWithoutApproval({ origin: 'model', datasource: destination }, currentMarks)) {
      throw approvalNeeded(
        destination,
        `the panel reads from the ${describeSource(destination)}`,
        unmarkedOrOther(destination)
      );
    }
  });
  // the fresh proof of a read-only mark is the last await, so nothing can withdraw it unseen before the send
  await Promise.all(
    batches.map(async ({ source }) => {
      if (queryRunsWithoutApproval({ origin: 'model', datasource: source }, [])) {
        return;
      }
      try {
        await marks.confirmUnseen(source, signal);
      } catch (error) {
        signal.throwIfAborted();
        throw error instanceof SourceNotMarked
          ? approvalNeeded(source, `the ${describeSource(source)} is not marked as read-only`, 'not marked')
          : approvalNeeded(
              source,
              `the read-only mark of the ${describeSource(source)} could not be confirmed`,
              'unconfirmed'
            );
      }
    })
  );
  signal.throwIfAborted();
  if (request.endsAt !== undefined && Date.now() >= request.endsAt) {
    throw new NothingRan('the time for checking the panel ended');
  }
  subscribe(runtime, batches, signal, observer);
}

function approvalNeeded(source: DataSource, reason: string, why: ApprovalNeed['why']) {
  const tool = toolsOfType(source.type).at(-1);
  return new NothingRan(
    `${reason}, and its query needs the approval of the user`,
    `Write the complete query and send it with ${tool}.`,
    { source, why }
  );
}

function unmarkedOrOther(source: DataSource): ApprovalNeed['why'] {
  return SQL_SOURCE_TYPES.includes(source.type) ? 'not marked' : 'other type';
}

function panelRequest(
  request: RunRequest,
  targets: PanelQuery[],
  datasourceInterval: string | undefined
): DataQueryRequest {
  const { range, timeZone, panelId, dashboardUid } = request;
  const maxDataPoints = Math.min(request.maxDataPoints ?? DEFAULT_POINTS, MAX_POINTS);
  const { interval, intervalMs } = rangeUtil.calculateInterval(
    range,
    maxDataPoints,
    request.minInterval ?? datasourceInterval
  );
  return {
    // a second request with the same id would cancel the first
    requestId: `kialisto-${++runs}`,
    app: CoreApp.Dashboard,
    targets,
    range,
    rangeRaw: range.raw,
    timezone: timeZone,
    interval,
    intervalMs,
    maxDataPoints,
    scopedVars: {
      ...request.scopedVars,
      __interval: { text: interval, value: interval },
      __interval_ms: { text: String(intervalMs), value: intervalMs },
      __from: { text: range.from.toISOString(), value: String(range.from.valueOf()) },
      __to: { text: range.to.toISOString(), value: String(range.to.valueOf()) },
    },
    // without a list some sources take the filters of the dashboard that is open
    filters: [],
    startTime: Date.now(),
    ...(panelId !== undefined && { panelId }),
    ...(dashboardUid !== undefined && { dashboardUID: dashboardUid }),
  };
}

function subscribe(
  runtime: QueryRuntime,
  batches: Array<{ instance: DataSourceApi; request: DataQueryRequest }>,
  signal: AbortSignal,
  observer: PanelObserver
) {
  const subscriptions: Subscription[] = [];
  const mixed = batches.length > 1;
  const packets = new Map<number, PanelData>();
  const errors = new Map<string, DataQueryError>();
  let remaining = batches.length;
  signal.addEventListener('abort', () => subscriptions.forEach((subscription) => subscription.unsubscribe()), {
    once: true,
  });
  // the mixed plugin would resolve the sources again; use the instances checked above
  batches.forEach(({ instance, request }, index) => {
    if (signal.aborted) {
      return;
    }
    const next = (packet: PanelData) => {
      if (!mixed) {
        observer.next(packet);
        return;
      }
      packets.set(index, packet);
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- thrown queries can still report the old field
      const { errors: failures = [], error: legacy } = packet;
      const reported = [...failures];
      if (legacy && !reported.some(({ message }) => message === legacy.message)) {
        reported.push(legacy);
      }
      if (packet.state === LoadingState.Error && reported.length === 0) {
        reported.push({ message: 'no reason given' });
      }
      for (const failure of reported) {
        const refId = failure.refId ?? (request.targets.length === 1 ? request.targets[0].refId : undefined);
        errors.set(JSON.stringify([index, refId, failure.message]), { ...failure, refId });
      }
      observer.next(combine(packet, packet.state === LoadingState.Streaming ? packet.state : LoadingState.Loading));
    };
    const complete = () => {
      if (--remaining === 0) {
        if (mixed && packets.size > 0) {
          const state = errors.size > 0 ? LoadingState.Error : LoadingState.Done;
          observer.next(combine({ state, timeRange: request.range, series: [] }, state));
        }
        observer.complete();
      }
    };
    const error = (cause: unknown) => {
      if (mixed) {
        const failure = cause instanceof Error ? { message: cause.message } : toDataQueryError(cause);
        next({ state: LoadingState.Error, timeRange: request.range, series: [], errors: [failure] });
        complete();
      } else {
        observer.error(cause);
      }
    };
    try {
      const subscription = runtime.run(instance, request).subscribe({ next, error, complete });
      if (signal.aborted) {
        subscription.unsubscribe();
      } else {
        subscriptions.push(subscription);
      }
    } catch (cause) {
      error(cause);
    }
  });

  function combine(packet: PanelData, state: LoadingState): PanelData {
    const all = [...packets.values()];
    return {
      ...packet,
      state,
      errors: [...errors.values()],
      series: all.flatMap(({ series }) => series),
      annotations: all.flatMap(({ annotations }) => annotations ?? []),
    };
  }
}
