import { lazy } from 'react';
import { AppPlugin, PluginExtensionPoints } from '@grafana/data';
import { config } from '@grafana/runtime';

import { setPanelOpen } from './shell/panelState';
import { mountShell } from './shell/mountShell';
import { trackPreviousPage } from './shell/previousPage';

class AssistantPlugin extends AppPlugin {
  // runs when Grafana starts, because plugin.json sets preload
  init() {
    trackPreviousPage();
    mountShell();
  }
}

export const plugin = new AssistantPlugin()
  .setRootPage(lazy(() => import('./pages/RootPage')))
  .addConfigPage({
    id: 'model',
    title: 'Model',
    body: lazy(() => import('./config/ModelSettingsPage')),
  })
  .addConfigPage({
    id: 'queries',
    title: 'Queries',
    body: lazy(() => import('./tools/query/QuerySettings')),
  })
  .addConfigPage({
    id: 'storage',
    title: 'Storage',
    body: lazy(() => import('./config/StorageSettings')),
  });

// title and targets must match plugin.json
plugin.addLink({
  title: 'Open assistant',
  description: 'Open the assistant panel',
  icon: 'comment-alt',
  targets: [
    PluginExtensionPoints.CommandPalette,
    PluginExtensionPoints.DashboardPanelMenu,
    PluginExtensionPoints.DashboardSidebar,
    PluginExtensionPoints.ExploreToolbarAction,
  ],
  // without a signed-in user there is no panel to open, see mountShell
  configure: () => (config.bootData.user.isSignedIn ? {} : undefined),
  onClick: () => setPanelOpen(true),
});
