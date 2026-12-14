import React from 'react';
import { LinkButton } from '@grafana/ui';
import { chatHref } from '../components/workspace';

export function OpenAssistant() {
  return (
    <div>
      <LinkButton variant="secondary" size="sm" icon="arrow-left" href={chatHref()}>
        Open assistant
      </LinkButton>
    </div>
  );
}
