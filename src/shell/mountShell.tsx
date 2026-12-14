import React from 'react';
import { createRoot } from 'react-dom/client';
import { config } from '@grafana/runtime';
import { ErrorBoundary } from '@grafana/ui';

import { PLUGIN_ID } from '../constants';
import { Shell } from './Shell';

let mounted = false;

/**
 * Adds the button and the panel to the page, once per page load. A failure here must not reach Grafana: the plugin
 * then has no button, and everything else keeps working.
 */
export function mountShell() {
  if (mounted || !config.bootData.user.isSignedIn) {
    return;
  }
  mounted = true;

  try {
    const root = document.createElement('div');
    root.id = `${PLUGIN_ID}-root`;
    document.body.appendChild(root);
    const buttonHost = document.createElement('div');
    createRoot(root).render(
      <ErrorBoundary>{({ error }) => (error ? null : <Shell buttonHost={buttonHost} />)}</ErrorBoundary>
    );
  } catch (error) {
    // an error thrown from here would reach core's plugin loader
    console.error(`[${PLUGIN_ID}] cannot add the assistant button`, error);
  }
}
