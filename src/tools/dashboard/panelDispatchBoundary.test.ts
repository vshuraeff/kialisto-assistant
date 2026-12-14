import { beforeEach, expect, it, vi, mock } from 'bun:test';
import { mocked } from '../../testMocks';
import { renderHook, waitFor } from '@testing-library/react';

import { toPanelRequest } from '../../chat/panelRequest';
import { usePanelData } from '../../components/usePanelData';
import type { WriteTool } from '../../contracts';
import { testContext } from '../query/testGrafana';
import { createDashboardTools } from './dashboardTools';
import { dispatchPanelQueries, NothingRan } from './panelDispatch';
import { dashboardScene, fakePage, fakeRuntime, scenePanel } from './testPage';
import { fakeServer } from './testServer';

mock.module('./panelDispatch', () => ({ dispatchPanelQueries: vi.fn() }));

const source = { uid: 'lab-prometheus', type: 'prometheus' };
const query = { refId: 'A', expr: 'up', datasource: source };
const panel = { id: 1, title: 'Targets', type: 'timeseries', datasource: source, targets: [query] };
const gate = mocked(dispatchPanelQueries);

beforeEach(() => {
  gate.mockReset().mockRejectedValue(new NothingRan('Dispatch refused by test'));
});

function setup(open = false) {
  const server = fakeServer();
  server.put('dash', { title: 'Targets', schemaVersion: 42, panels: [panel] });
  const runtime = fakeRuntime();
  const { tools } = createDashboardTools({
    page: fakePage(open ? dashboardScene([scenePanel({ isStale: true })]) : undefined),
    runtime,
    server,
    readOnlySqlSources: () => [],
    confirmUnseen: async () => {},
  });
  return { tools, runtime };
}

it.each([true, false])('a fresh panel read goes through dispatch (dashboard open: %p)', async (open) => {
  const { tools, runtime } = setup(open);
  const read = tools.find(({ name }) => name === 'read_panel_data')!;
  const result = await read.execute({ dashboard: 'dash', panel: 1 }, testContext());
  expect(gate).toHaveBeenCalledTimes(1);
  expect(runtime.sent).toHaveLength(0);
  expect(result.text).toContain('Dispatch refused by test');
});

it.each([
  [
    'create_dashboard',
    {
      folder: 'open-folder',
      dashboard: {
        title: 'New',
        panels: [{ title: 'Targets', visualization: 'timeseries', datasource: source.uid, queries: [{ query: 'up' }] }],
      },
    },
  ],
  [
    'edit_dashboard',
    {
      dashboard: 'dash',
      edits: [{ action: 'update_panel', panel_id: 1, panel: { queries: [{ ref_id: 'A', query: 'sum(up)' }] } }],
    },
  ],
] as const)('the %s preview also honors a dispatch refusal', async (name, args) => {
  const { tools, runtime } = setup();
  const tool = tools.find((entry) => entry.name === name) as WriteTool;
  const preview = await tool.preview(args, testContext());
  expect(JSON.stringify(preview)).toContain('Dispatch refused by test');
  expect(gate).toHaveBeenCalledTimes(1);
  expect(runtime.sent).toHaveLength(0);
});

it('opening a stored display and refreshing it both go through dispatch', async () => {
  const request = toPanelRequest({
    kind: 'panel',
    title: 'Targets',
    visualization: 'timeseries',
    queries: [query],
    timeRange: { from: 'now-1h', to: 'now' },
  });
  const elementRef = { current: null };
  const view = renderHook(({ run }) => usePanelData(request, { run, active: true, elementRef }), {
    initialProps: { run: 0 },
  });
  await waitFor(() => expect(gate).toHaveBeenCalledTimes(1));
  view.rerender({ run: 1 });
  await waitFor(() => expect(gate).toHaveBeenCalledTimes(2));
});
