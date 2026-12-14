import { beforeEach, expect, test, vi, mock } from 'bun:test';
import { mocked } from '../testMocks';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { FieldType, LoadingState, toDataFrame } from '@grafana/data';
import { isPanelPluginInstalled, PanelRenderer } from '@grafana/runtime';

import { calls, input, openTestSession, says, until } from '../agent/testSession';
import { createDashboardTools } from '../tools/dashboard/dashboardTools';
import type { DashboardDocument } from '../tools/dashboard/document';
import { getIn } from '../tools/dashboard/json';
import { dashboardPreview } from '../tools/dashboard/previewPanels';
import { classicWith } from '../tools/dashboard/testDashboards';
import {
  dashboardScene,
  fakePage,
  fakeRuntime,
  PAGE_RANGE,
  scenePanel,
  sceneVariable,
  sceneVariables,
} from '../tools/dashboard/testPage';
import { fakeServer } from '../tools/dashboard/testServer';
import { ApprovalCard } from './ApprovalCard';
import { fakeLayout } from './fakeLayout';

mock.module('@grafana/runtime', () => ({
  isPanelPluginInstalled: vi.fn(),
  PanelRenderer: vi.fn(),
}));

const source = { uid: 'lab-prometheus', type: 'prometheus' };
function panel(id: number, title: string, expr = 'up') {
  return {
    id,
    title,
    type: 'stat',
    gridPos: { x: 0, y: id * 5, w: 6, h: 5 },
    datasource: source,
    targets: [{ refId: 'A', expr }],
  };
}

function setup() {
  return {
    server: fakeServer(),
    runtime: fakeRuntime(),
    page: fakePage(),
    readOnlySqlSources: () => [] as string[],
    confirmUnseen: vi.fn(),
  };
}

let layout: ReturnType<typeof fakeLayout>;

beforeEach(() => {
  layout = fakeLayout(480);
  mocked(isPanelPluginInstalled).mockReset().mockResolvedValue(true);
  mocked(PanelRenderer as () => React.ReactNode)
    .mockReset()
    .mockReturnValue(<div>Chart</div>);
});

function show(before: DashboardDocument | null, after: DashboardDocument, reader = setup()) {
  const dashboard = dashboardPreview(reader, before, after, 'dash');
  const preview = { title: 'Save changes', target: 'Dashboard', dashboard, changes: [], rawDiff: '-old\n+new' };
  return { ...reader, ...render(<ApprovalCard preview={preview} onDecide={vi.fn()} />) };
}

test('orders the blocks, compares the two queries with current selections and skips a move', async () => {
  const reader = setup();
  reader.page.scene = dashboardScene([scenePanel({ key: 'panel-1' })], {
    $variables: sceneVariables(sceneVariable('job', 'live')),
  });
  const settings = {
    templating: { list: [{ name: 'job', type: 'custom', query: 'saved,live', current: { value: 'saved' } }] },
  };
  const moved = panel(2, 'Moved');
  const { runtime } = show(
    classicWith([panel(1, 'Old', 'up{job="$job"}'), moved, panel(3, 'Deleted')], settings),
    classicWith(
      [
        panel(1, 'New', 'sum(up{job="$job"})'),
        { ...moved, gridPos: { ...moved.gridPos, w: 9 } },
        panel(4, 'Added stat', 'count(up{job="$job"})'),
      ],
      { ...settings, title: 'New title' }
    ),
    reader
  );
  expect(screen.getAllByRole('region').map((block) => block.getAttribute('aria-label'))).toEqual([
    'Added',
    'Removed',
    'Changed',
  ]);
  expect(screen.getByText('Dashboard title “Test” → “New title”')).toBeVisible();
  expect(within(screen.getByRole('region', { name: 'Added' })).getByText('Added stat')).toBeVisible();
  expect(within(screen.getByRole('region', { name: 'Removed' })).getByText('Deleted')).toBeVisible();
  const changed = within(screen.getByRole('region', { name: 'Changed' }));
  expect(changed.getByText('Before')).toBeVisible();
  expect(changed.getByText('After')).toBeVisible();
  expect(changed.getByText('Title · Query')).toBeVisible();
  expect(changed.getByText(/Moved or resized/)).toHaveTextContent('Moved');
  expect(runtime.sent).toHaveLength(0);
  await layout.setInView(true);
  expect(await screen.findAllByText('Chart')).toHaveLength(4);
  expect(runtime.sent.map(({ targets }) => getIn(targets[0], ['expr'])).sort()).toEqual([
    'count(up{job="live"})',
    'sum(up{job="live"})',
    'up',
    'up{job="live"}',
  ]);
  for (const request of runtime.sent) {
    expect(request.range).toEqual(PAGE_RANGE);
    expect(request.dashboardUID).toBe('dash');
  }
  expect(PanelRenderer).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'New', pluginId: 'stat', width: 480, height: 178 }),
    undefined
  );
  expect(screen.queryByRole('group', { name: 'Full difference' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Technical details' }));
  expect(screen.getByRole('group', { name: 'Full difference' }).textContent).toBe('-old\n+new');
});

test.each([true, false])(
  'uses the larger scaled height on both sides when the taller panel is first: %s',
  async (first) => {
    const stat = panel(1, 'All targets');
    const chart = { ...panel(1, 'Targets by job'), type: 'timeseries', gridPos: { x: 0, y: 0, w: 12, h: 8 } };
    const { runtime } = show(classicWith([first ? chart : stat]), classicWith([first ? stat : chart]));
    const series = toDataFrame({
      refId: 'A',
      fields: [
        { name: 'Time', type: FieldType.time, values: [PAGE_RANGE.from.valueOf()] },
        { name: 'Targets', type: FieldType.number, values: [4] },
      ],
    });
    runtime.packets = [{ state: LoadingState.Done, series: [series] }];
    await layout.setInView(true);
    expect(await screen.findAllByText('Chart')).toHaveLength(2);
    // at 480px the chart scales to 247px and the stat to 182px. each frame has a 2px border.
    for (const title of [stat.title, chart.title]) {
      expect(PanelRenderer).toHaveBeenCalledWith(
        expect.objectContaining({ title, width: 480, height: 243 }),
        undefined
      );
    }
  }
);

test('an edit keeps the dashboard UID in the disclosure and shows a quiet update note', async () => {
  const reader = setup();
  reader.server.put('dwhnwv', classicWith([panel(1, 'All targets')]).spec);
  const { tools } = createDashboardTools(reader);
  const args = { dashboard: 'dwhnwv', edits: [{ action: 'set_dashboard', title: 'Revised' }] };
  const agent = openTestSession({ offered: tools, script: [calls(['edit_dashboard', args]), says('Stopped.')] });
  const turn = agent.session.send(input('Rename the dashboard'));
  const item = await until(() => agent.tools().find(({ state }) => state === 'awaiting-approval'));
  const { container } = render(<ApprovalCard preview={item.preview!} onDecide={vi.fn()} />);
  expect(container).toHaveTextContent('Target: Dashboard "Test"');
  expect(container).not.toHaveTextContent(/dwhnwv|Grafana Live/);
  expect(screen.getByText('People who have this dashboard open will see the change right away.')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Technical details' }));
  expect(screen.getByText('Dashboard UID: dwhnwv')).toBeVisible();
  expect(container).toHaveTextContent('With Grafana Live on');
  await agent.decide('reject');
  await turn;
  agent.session.dispose();
});

test('a new dashboard shows twelve at first, opens the rest, and cancels visible and queued work', async () => {
  const { runtime, unmount } = show(
    null,
    classicWith(Array.from({ length: 14 }, (_, i) => panel(i + 1, `Chart ${i + 1}`)))
  );
  runtime.packets = [];
  expect(screen.getAllByRole('region')).toHaveLength(1);
  expect(screen.getByText('Chart 12')).toBeVisible();
  expect(screen.queryByText('Chart 13')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: '+2 more' }));
  expect(screen.getByText('Chart 14')).toBeVisible();
  expect(isPanelPluginInstalled).not.toHaveBeenCalled();
  await layout.setInView(true);
  await waitFor(() => expect(runtime.sent).toHaveLength(4));
  unmount();
  await waitFor(() => expect(runtime.unsubscribe).toHaveBeenCalledTimes(4));
  expect(runtime.sent).toHaveLength(4);
});

test('shows library, missing plugin, and query failures by panel and still renders the next panel', async () => {
  mocked(isPanelPluginInstalled).mockImplementation(async (id) => id !== 'missing');
  const { runtime } = show(
    null,
    classicWith([
      { ...panel(1, 'Unavailable'), type: 'missing' },
      { id: 2, title: 'Shared', libraryPanel: { uid: 'ref', name: 'Shared' } },
      panel(3, 'Errors'),
      { id: 4, type: 'text', title: 'Notes', options: { content: '<img src="bad">' } },
      { ...panel(5, 'External content'), type: 'geomap' },
    ])
  );
  runtime.packets = [{ state: LoadingState.Error, errors: [{ message: 'Query timed out' }] }];
  await layout.setInView(true);
  expect(await screen.findByText(/missing.*not installed/)).toBeVisible();
  expect(screen.getByText('Shared')).toBeVisible();
  expect(screen.getByText(/Library panel.*Open the dashboard/)).toBeVisible();
  expect(screen.getByText(/stat.*Query timed out/)).toBeVisible();
  expect(screen.getByText(/geomap.*cannot be previewed/)).toBeVisible();
  expect(screen.getByText('<img src="bad">')).toBeVisible();
  expect(screen.queryByRole('img')).toBeNull();
  expect(runtime.sent).toHaveLength(1);
});

test('a clean proposal shows one line and keeps all query details in one disclosure', async () => {
  const reader = setup();
  const { tools } = createDashboardTools(reader);
  const panels = ['Up', 'Total'].map((title) => ({
    title,
    visualization: 'stat',
    datasource: source.uid,
    queries: [{ query: 'sum(up)' }],
  }));
  const args = { dashboard: { title: 'Targets', time_from: 'now-1h', time_to: 'now', panels } };
  const agent = openTestSession({ offered: tools, script: [calls(['create_dashboard', args]), says('Stopped.')] });
  const turn = agent.session.send(input('Make a dashboard'));
  const item = await until(() => agent.tools().find(({ state }) => state === 'awaiting-approval'));
  const { container } = render(<ApprovalCard preview={item.preview!} onDecide={vi.fn()} />);
  expect(screen.getByText('Outside any folder · Default permissions · 2 queries returned data')).toBeVisible();
  expect(container).not.toHaveTextContent(/Dashboard time settings changed|sum\(up\)|lab-prometheus|Query checks/);
  const details = screen.getByRole('button', { name: 'Technical details' });
  expect(details).toHaveAttribute('aria-expanded', 'false');
  await userEvent.click(details);
  expect(container).toHaveTextContent('sum(up)');
  expect(container).toHaveTextContent('lab-prometheus');
  expect(screen.getByText('JSON diff')).toBeVisible();
  expect(screen.getByText('Query checks')).toBeVisible();
  expect(screen.getByText('Folder')).toBeVisible();
  await agent.decide('reject');
  await turn;
  agent.session.dispose();
});

test('a real proposal warns before revealing SQL and makes no unapproved request', async () => {
  const reader = setup();
  const { tools } = createDashboardTools(reader);
  const args = {
    dashboard: {
      title: 'New dashboard',
      panels: [
        {
          title: 'Orders',
          visualization: 'stat',
          datasource: 'lab-postgres-writer',
          queries: [{ query: 'SELECT 12345' }],
        },
      ],
    },
  };
  const agent = openTestSession({ offered: tools, script: [calls(['create_dashboard', args]), says('Stopped.')] });
  const turn = agent.session.send(input('Make a dashboard'));
  const item = await until(() => agent.tools().find(({ state }) => state === 'awaiting-approval'));
  const card = render(<ApprovalCard preview={item.preview!} onDecide={vi.fn()} />);
  expect(screen.getByText('Orders')).toBeVisible();
  expect(card.container.textContent).not.toContain('SELECT 12345');
  expect(card.container.textContent).toContain('Panel "Orders" · Query "A" was not checked');
  expect(card.container.textContent).toContain('Grafana runs this query');
  expect(screen.queryByText('Dashboard time settings changed')).toBeNull();
  expect(screen.queryByText('Permissions')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Technical details' }));
  expect(card.container.textContent).toContain('SELECT 12345');
  expect(card.container.textContent).toContain('lab-postgres-writer');
  expect(screen.getByRole('group', { name: 'Full difference' })).toBeVisible();
  await layout.setInView(true);
  expect(await screen.findByText(/requires approval/)).toBeVisible();
  expect(reader.runtime.sent).toEqual([]);
  await agent.decide('reject');
  await turn;
  expect(agent.tools()[0].preview?.dashboard).toBeUndefined();
  expect(reader.server.writes()).toEqual([]);
  expect(agent.problems).toEqual([]);
  agent.session.dispose();
});
