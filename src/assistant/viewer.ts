import { config } from '@grafana/runtime';

import { toErrorBody } from '../contracts/errors';
import { isObject } from '../contracts/parse';

export interface Viewer {
  userId: number;
  orgId: number;
  /** The plugin backend compares it with the user who is signed in when a request comes. */
  login: string;
  /** Another one after a change of the user, the organization or the role. */
  key: string;
}

/** The signed-in user of this page in the current organization. */
export function viewer(): Viewer | undefined {
  const user = config.bootData?.user;
  if (
    user?.isSignedIn &&
    Number.isSafeInteger(user.id) &&
    user.id > 0 &&
    Number.isSafeInteger(user.orgId) &&
    user.orgId > 0
  ) {
    return {
      userId: user.id,
      orgId: user.orgId,
      login: typeof user.login === 'string' ? user.login : '',
      key: JSON.stringify([user.id, user.orgId, user.orgRole]),
    };
  }
  return undefined;
}

/** Shown when the plugin backend refuses a request because Grafana is signed in as another user than this page. */
export const OTHER_USER =
  'Grafana is now signed in as another user, or in another organization, than this page. Sign in again as the user of this page, or load the page again.';

/**
 * Names the user and the organization of this page in a request of records, MCP tools or the state of the plugin. After
 * a sign-in as another user in another tab, the cookie belongs to that user, and the backend refuses the request, so
 * that nothing is read or written for them from this page.
 */
export function pageIdentityHeaders(
  page: Pick<Viewer, 'orgId' | 'login'> | undefined = viewer()
): Record<string, string> {
  return page
    ? { 'X-Assistant-Page-Org': String(page.orgId), 'X-Assistant-Page-Login': encodeURIComponent(page.login) }
    : {};
}

/** A failed request of `getBackendSrv` that the backend refused because another user is signed in. */
export function isOtherUser(error: unknown): boolean {
  return (
    isObject(error) &&
    typeof error.status === 'number' &&
    toErrorBody(error.status, error.data).code === 'identity_changed'
  );
}
