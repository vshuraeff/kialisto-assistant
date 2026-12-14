import { type RefObject, useEffect, useState } from 'react';
import { getTimeZone, LoadingState, type PanelData } from '@grafana/data';

import { confirmPanelSql } from '../assistant/sqlMark';
import { type PanelRequest, toTimeRange } from '../chat/panelRequest';
import { safeFrame } from '../chat/safeSettings';
import { ToolFailure } from '../tools/query';
import { quotedName } from '../tools/query/text';
import { defaultQueryRuntime, dispatchPanelQueries, NothingRan } from '../tools/dashboard/panelDispatch';

const MIN_DATA_POINTS = 100;

interface Result {
  /** Of which run this is. Data of the run before stays on screen until the next one has some. */
  run: number;
  data?: PanelData;
  /** Why there is no data at all. */
  problem?: string;
  blocked?: true;
}

/**
 * Runs the queries of a panel as the signed-in user, once for each `run`. A query starts only while `active` is true. It
 * is cancelled when that ends or when the component goes away, and an unfinished one starts again later.
 */
export function usePanelData(
  request: PanelRequest,
  { active, run, elementRef }: { active: boolean; run: number; elementRef: RefObject<HTMLElement | null> }
): Omit<Result, 'run'> & { loading: boolean; checked: boolean } {
  const [result, setResult] = useState<Result>({ run: -1 });
  const [checkedRun, setCheckedRun] = useState(-1);
  const state = result.data?.state;
  const finished = result.run === run && (result.problem !== undefined || isFinal(state));
  const shouldRun = active && !finished && request.problem === undefined;

  useEffect(() => {
    if (!shouldRun) {
      return;
    }
    const range = toTimeRange(request.rawRange);
    if (!range) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const failed = (error: unknown) => {
      if (!signal.aborted) {
        setResult({
          run,
          problem: describeFailure(error),
          ...(error instanceof ToolFailure && { blocked: true }),
        });
      }
    };
    const panel = { queries: request.queries, range: { fromMs: range.from.valueOf(), toMs: range.to.valueOf() } };
    dispatchPanelQueries(
      defaultQueryRuntime,
      { confirmUnseen: (source, check) => confirmPanelSql(panel, source, check) },
      {
        queries: request.queries,
        dashboardUid: request.dashboardUid,
        range,
        timeZone: getTimeZone(),
        scopedVars: {},
        maxDataPoints: Math.max(elementRef.current?.clientWidth ?? 0, MIN_DATA_POINTS),
      },
      signal,
      {
        next: (data) => {
          // a run starts with an empty state, and the data of the run before is still worth showing
          if (!signal.aborted && (data.state !== LoadingState.Loading || data.series.length > 0)) {
            setResult({ run, data: toSafeData(data) });
          }
        },
        error: failed,
        complete: () => {},
      }
    )
      .then(() => {
        if (!signal.aborted) {
          setCheckedRun(run);
        }
      })
      .catch(failed);
    return () => controller.abort();
  }, [request, run, shouldRun, elementRef]);

  return {
    data: result.data,
    problem: result.problem,
    blocked: result.blocked,
    loading: !finished,
    checked: checkedRun === run || (result.run === run && result.data !== undefined),
  };
}

const ASK = 'Ask the assistant to run this query: it asks for your approval when the query needs it.';

/** For the user, who reads it in the panel: the advice in a refusal is written for the model. */
function describeFailure(error: unknown): string {
  if (!(error instanceof NothingRan)) {
    return error instanceof Error ? error.message : 'The data source cannot be used.';
  }
  if (!error.approval) {
    return `Nothing ran: ${error.reason}.`;
  }
  const name = quotedName(error.approval.source.name);
  switch (error.approval.why) {
    case 'not marked':
      return `Nothing ran: the data source ${name} is not marked as read-only, so its queries run here only after your approval. ${ASK}`;
    case 'unconfirmed':
      return `Nothing ran: it could not be checked whether the data source ${name} is marked as read-only, because Grafana did not confirm your user, your organization or the mark in time. Until then its queries run here only after your approval. ${ASK}`;
    case 'other type':
      return `Nothing ran: queries of the data source ${name} run here only after your approval. ${ASK}`;
  }
}

function isFinal(state: LoadingState | undefined) {
  return state === LoadingState.Done || state === LoadingState.Error;
}

function toSafeData(data: PanelData): PanelData {
  return { ...data, series: data.series.map(safeFrame), annotations: data.annotations?.map(safeFrame) };
}
