import { useSyncExternalStore } from 'react';

import { getChat, subscribeChat } from '../chat/assistant';

export function useChat() {
  return useSyncExternalStore(subscribeChat, getChat);
}
