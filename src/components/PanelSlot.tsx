import React from 'react';
import { ErrorBoundaryAlert } from '@grafana/ui';

import type { AssistantConfig } from '../chat/assistant';
import type { PanelDisplay } from '../contracts';

interface Props {
  display: PanelDisplay;
  renderPanel: AssistantConfig['renderPanel'];
}

/** A panel of a tool result. A failure stays inside of it. */
export function PanelSlot({ display, renderPanel }: Props) {
  return renderPanel ? (
    <ErrorBoundaryAlert title="This panel cannot be shown">
      <InjectedPanel display={display} renderPanel={renderPanel} />
    </ErrorBoundaryAlert>
  ) : (
    <div>
      Panel: {display.title} ({display.visualization})
    </div>
  );
}

/** A component of its own, so the boundary also catches an error of the function itself. */
function InjectedPanel({ display, renderPanel }: Props & { renderPanel: NonNullable<Props['renderPanel']> }) {
  return renderPanel(display);
}
