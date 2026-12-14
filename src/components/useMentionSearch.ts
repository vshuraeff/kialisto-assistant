import { useEffect, useState } from 'react';

import type { Mention } from '../agent/session';
import type { AssistantConfig } from '../chat/assistant';

const TYPING_PAUSE_MS = 150;

interface Result {
  query: string;
  /** Absent when the search failed. */
  mentions?: Mention[];
}

/** The result for exactly this query, or undefined while the search runs or when there is nothing to search. */
export function useMentionSearch(search: AssistantConfig['searchMentions'], query: string | undefined) {
  const [result, setResult] = useState<Result>();

  useEffect(() => {
    if (!search || query === undefined) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const mentions = await search(query, controller.signal).catch(() => undefined);
      if (!controller.signal.aborted) {
        setResult({ query, mentions });
      }
    }, TYPING_PAUSE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search, query]);

  return result?.query === query ? result : undefined;
}
