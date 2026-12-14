import { useEffect, useState } from 'react';

import { historyStorage, isChecking } from '../chat/assistant';
import { toProblem } from '../chat/recorder';
import type { ConversationSummary, ErrorBody } from '../contracts';
import { useChat } from './useChat';

interface Answer {
  /** Newest first. Absent until the first answer that worked. */
  conversations?: ConversationSummary[];
  /** Why the latest request failed. */
  problem?: ErrorBody;
}

/** The stored conversations. It loads them again after every save and deletion. */
export function useConversationList() {
  const { config, historyRevision } = useChat();
  const checking = isChecking(config);
  const storage = checking ? undefined : historyStorage(config);
  const [answer, setAnswer] = useState<Answer>({});
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!storage) {
      return;
    }
    let outdated = false;
    storage.list().then(
      (conversations) => {
        if (!outdated) {
          setAnswer({
            conversations: [...conversations].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
          });
        }
      },
      (error: unknown) => {
        if (!outdated) {
          setAnswer(({ conversations }) => ({ conversations, problem: toProblem(error) }));
        }
      }
    );
    return () => {
      outdated = true;
    };
  }, [storage, historyRevision, attempt]);

  return {
    ...answer,
    off: (!storage && !checking) || answer.problem?.code === 'identity_missing',
    retry: () => {
      setAnswer(({ conversations }) => ({ conversations }));
      setAttempt((count) => count + 1);
    },
  };
}
