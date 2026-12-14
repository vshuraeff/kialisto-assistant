import { config, getBackendSrv } from '@grafana/runtime';

import { defaultGrafanaClient, GrafanaError, toGrafanaError, type GrafanaClient } from '../query/grafana';

/** What the alerting tools need from Grafana beyond the query tools. Every request runs in the session of the user. */
export interface AlertingClient extends GrafanaClient {
  /** It decides the organization of the routes below /apis. */
  namespace(): string;
  /** Stands in a silence as its author. */
  userName(): string;
  /** Sends a JSON merge patch: objects are merged by key, and null removes a key. */
  patch(path: string, body: unknown, signal: AbortSignal): Promise<unknown>;
  delete(path: string, signal: AbortSignal): Promise<unknown>;
}

const QUIET = { showErrorAlert: false, showSuccessAlert: false };

export const defaultAlertingClient: AlertingClient = {
  ...defaultGrafanaClient,
  namespace: () => config.namespace,
  userName: () => config.bootData.user.name || config.bootData.user.login,
  patch: (path, body, signal) =>
    getBackendSrv()
      .patch<unknown>(path, body, {
        ...QUIET,
        abortSignal: signal,
        headers: { 'Content-Type': 'application/merge-patch+json' },
      })
      .catch(toGrafanaError),
  delete: (path, signal) =>
    getBackendSrv()
      .delete<unknown>(path, undefined, { ...QUIET, abortSignal: signal })
      .catch(toGrafanaError),
};

/** In the place of an answer. It is not undefined, because an answer without a body is that. */
export const REFUSED = Symbol('refused');

/** For `catch`: an answer with this status is an expected one and gives REFUSED. */
export function refusedOn(status: number): (error: unknown) => typeof REFUSED {
  return (error) => {
    if (error instanceof GrafanaError && error.status === status) {
      return REFUSED;
    }
    throw error;
  };
}
