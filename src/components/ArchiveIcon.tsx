import React from 'react';
import { Icon } from '@grafana/ui';

export function ArchiveIcon({ className }: { className?: string }) {
  return <Icon name="archive-alt" size="md" aria-hidden="true" className={className} />;
}
