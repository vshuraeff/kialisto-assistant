import { useCallback, useSyncExternalStore } from 'react';

import type { AgentSession } from '../agent/session';

export function useSnapshot(session: AgentSession) {
  const subscribe = useCallback((listener: () => void) => session.subscribe(listener), [session]);
  return useSyncExternalStore(subscribe, () => session.getSnapshot());
}
