import React, { lazy, Suspense, useSyncExternalStore } from 'react';
import { locationService } from '@grafana/runtime';
import { Spinner } from '@grafana/ui';
import { withAssistant } from '../assistant/withAssistant';
import { USAGE_PATH } from '../components/workspace';

const Workspace = lazy(() => withAssistant(() => import('./WorkspacePage')));
const Usage = lazy(() => import('./UsagePage'));

function subscribe(change: () => void) {
  const subscription = locationService.getLocationObservable().subscribe(change);
  return () => subscription.unsubscribe();
}

export default function RootPage() {
  const path = useSyncExternalStore(subscribe, () => locationService.getLocation().pathname);
  return (
    <Suspense fallback={<Spinner />}>{path.replace(/\/$/, '') === USAGE_PATH ? <Usage /> : <Workspace />}</Suspense>
  );
}
