import React from 'react';
import { Button } from '@grafana/ui';

import { startConversation } from '../chat/assistant';
import { useChat } from './useChat';
import { useLeaveConversation } from './useLeaveConversation';

interface Props {
  /** Shows the icon alone. */
  compact?: boolean;
  onStart?: () => void;
}

export function NewConversationButton({ compact = false, onStart }: Props) {
  const { session } = useChat();
  const { askAndLeave, dialog } = useLeaveConversation();
  if (!session) {
    return null;
  }
  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        fill={compact ? 'text' : 'outline'}
        icon="plus"
        tooltip={compact ? 'New conversation' : undefined}
        aria-label="New conversation"
        onClick={() =>
          askAndLeave(() => {
            startConversation();
            onStart?.();
          })
        }
      >
        {!compact && 'New conversation'}
      </Button>
      {dialog}
    </>
  );
}
