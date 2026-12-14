import React, { useState } from 'react';
import { Button, ConfirmModal, Stack, Text } from '@grafana/ui';

import { applyQuickstart } from '../chat/assistant';
import type { Quickstart } from '../contracts';
import { useChat } from './useChat';

export function EmptyConversation({ available }: { available: boolean }) {
  const { config, draft, conversationKey } = useChat();
  const [pending, setPending] = useState<Quickstart>();
  const quickstarts = available ? config.quickstarts : undefined;

  function choose(quickstart: Quickstart) {
    if (draft.text.trim() && draft.text !== quickstart.prompt) {
      setPending(quickstart);
    } else {
      applyQuickstart(conversationKey, quickstart);
    }
  }

  return (
    <Stack direction="column" alignItems="center" justifyContent="center" gap={1} flex={1}>
      <Text element="p" variant="h5" textAlignment="center">
        {available ? 'No messages yet' : 'The assistant is not available yet'}
      </Text>
      <Text element="p" color="secondary" textAlignment="center">
        {available
          ? 'Ask about your metrics, logs, dashboards or alerts. The assistant asks you before it changes something, runs SQL that it wrote or uses a tool of another server. Administrators and managers of a server can allow exceptions.'
          : 'No model is connected to the chat.'}
      </Text>
      {!!quickstarts?.length && (
        <Stack direction="column" alignItems="center" gap={1}>
          <Text element="h3" variant="h6">
            Quickstarts
          </Text>
          <Stack role="list" direction="column" gap={1}>
            {quickstarts.map((quickstart) => (
              <Stack
                key={`${quickstart.scope}:${quickstart.id}`}
                role="listitem"
                direction="column"
                alignItems="flex-start"
                gap={0.5}
              >
                <Button variant="secondary" size="sm" onClick={() => choose(quickstart)}>
                  {quickstart.title}
                </Button>
                {quickstart.description && (
                  <Text color="secondary" variant="bodySmall">
                    {quickstart.description}
                  </Text>
                )}
              </Stack>
            ))}
          </Stack>
        </Stack>
      )}
      {pending && (
        <ConfirmModal
          isOpen
          title="Replace your draft?"
          body="The quickstart will replace the message you typed."
          confirmText="Use quickstart"
          onConfirm={() => {
            applyQuickstart(conversationKey, pending);
            setPending(undefined);
          }}
          onDismiss={() => setPending(undefined)}
        />
      )}
    </Stack>
  );
}
