import { beforeEach, mock, vi } from 'bun:test';
import { act, render, screen } from '@testing-library/react';
import React from 'react';

import type { AssistantConfig } from '../chat/assistant';
import { openScripted, settle } from '../chat/scriptedSession';
import { fakeLayout } from '../components/fakeLayout';
import type { PanelDisplay } from '../contracts';
import { setPanelOpen } from '../shell/panelState';
import WorkspacePage from './WorkspacePage';

mock.module('@grafana/runtime', () => ({
  getAppEvents: () => ({ subscribe: () => ({ unsubscribe: () => {} }) }),
  getRunRequest: vi.fn(),
  getBackendSrv: () => ({
    get: async (path: string) =>
      path === '/api/datasources/uid/prom' ? { uid: 'prom', type: 'prometheus', name: 'Prometheus' } : { items: [] },
  }),
  getDataSourceSrv: () => ({ get: async () => ({ uid: 'prom', type: 'prometheus' }) }),
  PanelRenderer: () => 'drawn',
  PluginPage: ({ children }: React.PropsWithChildren) => <main>{children}</main>,
  useChromeHeaderHeight: () => 40,
}));

export const renderPanel = vi.fn((display: PanelDisplay): React.ReactNode => <div>Live: {display.title}</div>);

beforeEach(() => {
  renderPanel.mockClear();
  act(() => setPanelOpen(false));
  document.body.replaceChildren();
});

export async function show(width: number, config: Partial<AssistantConfig> = {}) {
  const layout = fakeLayout(width);
  const scripted = openScripted({}, { renderPanel, ...config });
  const view = render(<WorkspacePage />);
  await act(settle);
  return { ...view, ...scripted, ...layout };
}

export const field = () => screen.getByRole('textbox', { name: 'Message', hidden: true });
