import { useLayoutEffect, useState } from 'react';
import { locationService } from '@grafana/runtime';

import { getChat, historyStorage, openConversation, startConversation, subscribeChat } from '../chat/assistant';
import { useLeaveConversation } from '../components/useLeaveConversation';
import { CHAT_PARAM, chatSearch, WORKSPACE_PATH } from '../components/workspace';

export function useChatUrl(ready: boolean) {
  const [link, setLink] = useState<'opening' | 'unavailable'>();
  const { askAndLeave, dialog } = useLeaveConversation();

  useLayoutEffect(() => {
    if (!ready) {
      return;
    }
    let linked: string | null | undefined;
    let pending: AbortController | undefined;

    function cancelPending() {
      pending?.abort();
      pending = undefined;
    }

    function write(id?: string, push = false) {
      const { pathname, search, hash, state } = locationService.getLocation();
      if (pathname.replace(/\/$/, '') !== WORKSPACE_PATH || linked === (id ?? null)) {
        return;
      }
      // the location observable also delivers our own writes
      linked = id ?? null;
      const next = { pathname, search: chatSearch(id, search), hash, state };
      if (push) {
        locationService.push(next);
      } else {
        locationService.replace(next);
      }
    }

    const unsubscribe = subscribeChat((switched) => {
      // a save of the previous chat can finish while the next one loads
      if (pending && !switched) {
        return;
      }
      const id = getChat().conversationId;
      if (switched || (id ?? null) !== linked) {
        cancelPending();
        setLink(undefined);
        write(id, switched);
      }
    });

    const subscription = locationService.getLocationObservable().subscribe(({ pathname, search }) => {
      if (pathname.replace(/\/$/, '') !== WORKSPACE_PATH) {
        cancelPending();
        linked = undefined;
        return;
      }
      const id = new URLSearchParams(search).get(CHAT_PARAM);
      if (id === linked) {
        return;
      }
      const initial = linked === undefined;
      linked = id;
      cancelPending();
      setLink(undefined);
      const current = getChat().conversationId;
      if (initial && id === null) {
        // entering from the dock keeps its live session
        write(current);
        return;
      }
      if (id === (current ?? null)) {
        return;
      }
      setLink('opening');
      pending = new AbortController();
      const { signal } = pending;
      const stay = () => {
        if (!signal.aborted) {
          pending = undefined;
          setLink(undefined);
          write(getChat().conversationId);
        }
      };
      const unavailable = () => {
        if (!signal.aborted) {
          write();
          startConversation();
          setLink('unavailable');
        }
      };
      askAndLeave(() => {
        if (signal.aborted) {
          return;
        }
        if (id === null) {
          startConversation();
        } else if (!id || !historyStorage(getChat().config)) {
          unavailable();
        } else {
          openConversation(id, signal).then(stay, unavailable);
        }
      }, stay);
    });
    return () => {
      cancelPending();
      subscription.unsubscribe();
      unsubscribe();
    };
  }, [ready, askAndLeave]);

  return { link, dialog: link === 'opening' && dialog };
}
