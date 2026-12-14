import React, { useCallback, useState } from 'react';
import { ConfirmModal } from '@grafana/ui';

import { isBusy } from '../chat/assistant';

/** Asks before another conversation takes the place of the open one, when that stops a turn. */
export function useLeaveConversation() {
  const [question, setQuestion] = useState<{ leave: () => void; stay?: () => void }>();

  const askAndLeave = useCallback((leave: () => void, stay?: () => void) => {
    if (isBusy()) {
      setQuestion({ leave, stay });
    } else {
      leave();
    }
  }, []);

  const dialog = question && (
    <ConfirmModal
      isOpen
      title="Leave this conversation?"
      body="The assistant is still working, and leaving stops it."
      confirmText="Leave"
      dismissText="Stay"
      onConfirm={() => {
        setQuestion(undefined);
        question.leave();
      }}
      onDismiss={() => {
        setQuestion(undefined);
        question.stay?.();
      }}
    />
  );
  return { askAndLeave, dialog };
}
