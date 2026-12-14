import { getBackendSrv, getDataSourceSrv, isFetchError } from '@grafana/runtime';

export interface DataSource {
  uid: string;
  name: string;
  type: string;
}

/** What the query tools need from Grafana. Every request runs in the session of the user. */
export interface GrafanaClient {
  /**
   * The sources this user can query, without the built-in ones. Grafana sends this list when the page loads, so what
   * somebody else changes later shows only after a reload of the page.
   */
  listDataSources(): DataSource[];
  /** `path` starts with /api. Both reject with a GrafanaError when an error status came back. */
  get(path: string, signal: AbortSignal): Promise<unknown>;
  post(path: string, body: unknown, signal: AbortSignal): Promise<unknown>;
}

/** An answer with an error status. Any other rejection of a client means that no answer came back. */
export class GrafanaError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown
  ) {
    super(`Grafana answered with status ${status}`);
  }
}

export function toGrafanaError(error: unknown): never {
  // a cancelled request and a lost connection have the same shape, without an http status
  throw isFetchError(error) && !error.cancelled && error.status >= 400
    ? new GrafanaError(error.status, error.data)
    : error;
}

export const defaultGrafanaClient: GrafanaClient = {
  listDataSources: () =>
    getDataSourceSrv()
      .getList()
      .filter(({ meta }) => !meta.builtIn)
      .map(({ uid, name, type }) => ({ uid, name, type })),
  // without a request id, because a second request with the same id cancels the first
  get: (path, signal) =>
    getBackendSrv()
      .get<unknown>(path, undefined, undefined, { abortSignal: signal, showErrorAlert: false })
      .catch(toGrafanaError),
  post: (path, body, signal) =>
    getBackendSrv()
      .post<unknown>(path, body, { abortSignal: signal, showErrorAlert: false, showSuccessAlert: false })
      .catch(toGrafanaError),
};
