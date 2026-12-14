import { locationService } from '@grafana/runtime';

import { isWorkspacePath } from '../components/workspace';

let lastOutside: string | undefined;

/**
 * Remembers the last page inside Grafana that is not the workspace, because the history of the browser holds no
 * addresses and also counts pages of other sites. Starts from the plugin at page load, so a workspace page that is
 * opened directly has nothing to go back to.
 */
export function trackPreviousPage() {
  const subscription = locationService.getLocationObservable().subscribe(({ pathname, search, hash }) => {
    if (!isWorkspacePath(pathname)) {
      // the history decodes the path, and it decodes the address of a push again
      lastOutside = encodeURI(pathname) + search + hash;
    }
  });
  return () => {
    subscription.unsubscribe();
    lastOutside = undefined;
  };
}

/** Goes to the page from which the user came to the workspace, or to the home page of Grafana. */
export function leaveWorkspace() {
  locationService.push(lastOutside ?? '/');
}
