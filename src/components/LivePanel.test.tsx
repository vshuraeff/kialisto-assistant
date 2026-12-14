import { beforeEach, describe, expect, it, vi, mock } from 'bun:test';
import { mocked, type AnyMock } from '../testMocks';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import {
  FieldType,
  getDefaultTimeRange,
  LoadingState,
  type DataQueryRequest,
  type PanelData,
  toDataFrame,
} from '@grafana/data';
import { config, getBackendSrv, getDataSourceSrv, getRunRequest, hasPermission, PanelRenderer } from '@grafana/runtime';

import { confirmPanelSql } from '../assistant/sqlMark';
import { PLUGIN_ID } from '../constants';
import type { PanelDisplay, PanelQuery } from '../contracts';
import { rememberCompiledRead } from '../tools/query/compiledReads';
import { fakeLayout } from './fakeLayout';
import { LivePanel } from './LivePanel';
import { PanelSlot } from './PanelSlot';
import { InGrafanaTree } from './workspace';

mock.module('@grafana/runtime', () => ({
  PanelRenderer: vi.fn(),
  getBackendSrv: vi.fn(),
  getDataSourceSrv: vi.fn(),
  getRunRequest: vi.fn(),
  hasPermission: vi.fn(),
}));

const checkPage = confirmPanelSql;
mock.module('../assistant/sqlMark', () => ({ confirmPanelSql: vi.fn() }));

interface FakeRequest {
  request: DataQueryRequest;
  unsubscribe: AnyMock;
  emit(data: Partial<PanelData>): void;
}

const prometheus = { uid: 'prom', type: 'prometheus', name: 'Prometheus' };
const postgres = { uid: 'postgres', type: 'grafana-postgresql-datasource', name: 'Postgres' };

const display: PanelDisplay = {
  kind: 'panel',
  title: 'CPU',
  visualization: 'timeseries',
  queries: [{ refId: 'A', datasource: { uid: 'prom', type: 'prometheus' }, expr: 'up' }],
  timeRange: { from: 'now-3h', to: 'now' },
  options: { legend: { showLegend: false } },
};
const series = [
  toDataFrame({
    fields: [
      { name: 'time', type: FieldType.time, values: [1] },
      { name: 'value', type: FieldType.number, values: [2], config: { links: [{ title: 'x', url: 'x' }] } },
    ],
  }),
];

let requests: FakeRequest[];
const getSource = vi.fn();
const openSource = vi.fn();
let layout: ReturnType<typeof fakeLayout>;

beforeEach(() => {
  requests = [];
  layout = fakeLayout(600);
  config.exploreEnabled = true;
  mocked(hasPermission).mockReturnValue(true);
  getSource.mockReset().mockResolvedValue(prometheus);
  openSource.mockReset().mockResolvedValue(prometheus);
  mocked(getBackendSrv).mockReturnValue({ get: getSource } as never);
  mocked(getDataSourceSrv).mockReturnValue({ get: openSource } as never);
  mocked(confirmPanelSql).mockReset().mockRejectedValue(new Error('Mark not available'));
  mocked(PanelRenderer as () => React.ReactNode)
    .mockReset()
    .mockReturnValue(<div>drawn</div>);
  mocked(getRunRequest).mockReturnValue(((_datasource: unknown, request: DataQueryRequest) => ({
    subscribe(observer: { next(data: PanelData): void }) {
      const unsubscribe = vi.fn();
      requests.push({
        request,
        unsubscribe,
        emit: (data) =>
          act(() => observer.next({ state: LoadingState.Done, series: [], timeRange: getDefaultTimeRange(), ...data })),
      });
      return { unsubscribe };
    },
  })) as never);
});

/** Puts the panel on the page and into view, and waits until its query runs. */
async function showPanel(change: Partial<PanelDisplay> = {}) {
  const view = render(<LivePanel display={{ ...display, ...change }} />);
  await layout.setInView(true);
  await waitFor(() => expect(requests).toHaveLength(1));
  return view;
}

it('queries the source with the range of the display and draws the answer without links', async () => {
  await showPanel();
  expect(screen.getByText('Loading')).toBeVisible();
  expect(screen.getByText('Last 3 hours')).toBeVisible();
  const request = requests[0].request;
  expect(request).toMatchObject({ targets: display.queries, maxDataPoints: 600 });
  expect(request.range.raw).toEqual({ from: 'now-3h', to: 'now' });

  requests[0].emit({ series, annotations: series });
  expect(screen.getByText('drawn')).toBeVisible();
  const props = (PanelRenderer as AnyMock).mock.lastCall![0];
  expect(props).toMatchObject({ pluginId: 'timeseries', options: display.options });
  expect(props.data.series[0].fields[1]).toMatchObject({ values: [2], config: {} });
  expect(props.data.series[0].fields[1].config.links).toBeUndefined();
  expect(props.data.annotations[0].fields[1].config.links).toBeUndefined();
});

it('offers Explore only to those who can use it', async () => {
  const explore = () => screen.queryByRole('link', { name: 'Open in Explore' });
  const { unmount } = await showPanel();
  expect(explore()).toBeInTheDocument();
  unmount();

  requests = [];
  mocked(hasPermission).mockReturnValue(false);
  const second = await showPanel();
  expect(explore()).not.toBeInTheDocument();
  expect(hasPermission).toHaveBeenLastCalledWith('datasources:explore');
  second.unmount();

  requests = [];
  mocked(hasPermission).mockReturnValue(true);
  config.exploreEnabled = false;
  await showPanel();
  expect(explore()).not.toBeInTheDocument();
});

it('does not query before it is in view, and cancels when it leaves before the answer', async () => {
  render(<LivePanel display={display} />);
  await layout.setInView(false);
  expect(requests).toHaveLength(0);

  await layout.setInView(true);
  await waitFor(() => expect(requests).toHaveLength(1));
  await layout.setInView(false);
  expect(requests[0].unsubscribe).toHaveBeenCalledTimes(1);

  await layout.setInView(true);
  await waitFor(() => expect(requests).toHaveLength(2));
  requests[1].emit({ series });
  await layout.setInView(false);
  await layout.setInView(true);
  // the answer is there, so it does not ask again
  expect(requests).toHaveLength(2);
});

it('cancels the query when it goes away, also while the source is looked up', async () => {
  const { unmount } = await showPanel();
  unmount();
  expect(requests[0].unsubscribe).toHaveBeenCalledTimes(1);

  let found = (_: typeof prometheus) => {};
  openSource.mockReturnValue(new Promise((resolve) => (found = resolve)));
  const second = render(<LivePanel display={display} />);
  await layout.setInView(true);
  second.unmount();
  await act(async () => found(prometheus));
  expect(requests).toHaveLength(1);
});

it('does not query again for a copy of the same display', async () => {
  const { rerender } = await showPanel();
  rerender(<LivePanel display={{ ...display }} />);
  expect(requests).toHaveLength(1);
  expect(requests[0].unsubscribe).not.toHaveBeenCalled();
});

it('drops the data of the display before it', async () => {
  const { rerender } = await showPanel();
  requests[0].emit({ series });
  rerender(<LivePanel display={{ ...display, title: 'Memory' }} />);
  expect(screen.queryByText('drawn')).not.toBeInTheDocument();
  await layout.setInView(true);
  await waitFor(() => expect(requests).toHaveLength(2));
});

it('queries again on Refresh and shows the old data until the new one is there', async () => {
  await showPanel();
  requests[0].emit({ series });
  await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(requests).toHaveLength(2));
  requests[1].emit({ state: LoadingState.Loading });
  expect(screen.getByText('drawn')).toBeVisible();
});

it('says that there is no data, why a query failed, and that a source does not exist', async () => {
  const first = await showPanel();
  requests[0].emit({});
  expect(screen.getByText('No data in this time range.')).toBeVisible();
  first.unmount();

  requests = [];
  const second = await showPanel();
  // the field that grafana fills when a query throws
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  requests[0].emit({ state: LoadingState.Error, error: { message: 'bad_data: parse error' } });
  expect(screen.getByText('The query failed: bad_data: parse error')).toBeVisible();
  second.unmount();

  getSource.mockRejectedValue(new Error('Datasource prom was not found'));
  render(<LivePanel display={display} />);
  await layout.setInView(true);
  expect(await screen.findByText(/the data source of query .* is not known/)).toBeVisible();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  expect(PanelRenderer).not.toHaveBeenCalled();
});

it('keeps the room of the title in a narrow card, and gives it the whole title as its tooltip', async () => {
  const title = 'Revenue and orders by region in the last day';
  const header = () => screen.getByRole('heading', { name: title });
  const { unmount } = await showPanel({ title });
  expect(header()).toHaveAttribute('title', title);
  expect(screen.getByText('Last 3 hours').closest('[data-testid="title-items-container"]')).toBeInTheDocument();
  unmount();

  layout = fakeLayout(599);
  requests = [];
  await showPanel({ title });
  expect(header()).toHaveAttribute('title', title);
  expect(screen.getByText('Last 3 hours')).toBeVisible();
  expect(screen.getByText('Last 3 hours').closest('[data-testid="title-items-container"]')).toBeNull();
});

it('fits a panel without data to its message, and gives a panel with data a fixed height', async () => {
  const { container, unmount } = render(<LivePanel display={{ ...display, visualization: 'text' }} />);
  await layout.setInView(true);
  expect(screen.getByText(/not shown here/)).toBeVisible();
  const heights = [...container.querySelectorAll<HTMLElement>('*')].map((element) => element.style.height);
  expect(heights.filter(Boolean)).toEqual([]);
  unmount();

  const drawn = render(<LivePanel display={display} />);
  await layout.setInView(true);
  expect(drawn.container.firstElementChild).toHaveStyle({ height: '280px' });
});

it.each([
  ['a text panel', { ...display, visualization: 'text', options: { content: '<img src="https://evil.example">' } }],
  ['no panel at all', { kind: 'panel' }],
])('shows a message for %s and queries nothing', async (_, value) => {
  render(<LivePanel display={value as PanelDisplay} />);
  await layout.setInView(true);
  expect(screen.getByText(/not shown here|not valid/)).toBeVisible();
  expect(document.querySelector('img')).toBeNull();
  expect(requests).toHaveLength(0);
  expect(PanelRenderer).not.toHaveBeenCalled();
});

it('leads to the workspace page when a visualization needs Grafana context', async () => {
  const table = { ...display, visualization: 'table' };
  const { unmount } = render(<LivePanel display={table} />);
  await layout.setInView(true);
  expect(screen.getByRole('link', { name: 'Open the workspace page' })).toHaveAttribute(
    'href',
    '/a/vshuraeff-kialisto-app'
  );
  expect(screen.queryByRole('link', { name: 'Open in Explore' })).not.toBeInTheDocument();
  expect(requests).toHaveLength(0);
  unmount();

  render(
    <InGrafanaTree.Provider value={true}>
      <LivePanel display={table} />
    </InGrafanaTree.Provider>
  );
  await layout.setInView(true);
  await waitFor(() => expect(requests).toHaveLength(1));
});

it('refuses a changed destination on refresh, removes old frames, and opens its dashboard', async () => {
  await showPanel({ dashboardUid: 'infra' });
  requests[0].emit({ series });
  expect(screen.getByText('drawn')).toBeVisible();

  getSource.mockResolvedValue({ ...postgres, uid: 'prom' });
  await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByRole('link', { name: 'Open the dashboard' })).toHaveAttribute('href', '/d/infra');
  expect(screen.queryByText('drawn')).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Open in Explore' })).not.toBeInTheDocument();
  expect(requests).toHaveLength(1);
});

it('requires a fresh mark for SQL even in an old display and checks again on refresh', async () => {
  const sqlDisplay = {
    ...display,
    queries: [{ refId: 'A', datasource: postgres, rawSql: 'SELECT 1' }],
  };
  openSource.mockResolvedValue(postgres);
  getSource.mockResolvedValue(postgres);
  mocked(confirmPanelSql).mockResolvedValueOnce(undefined);

  await showPanel(sqlDisplay);
  expect(confirmPanelSql).toHaveBeenCalledWith(
    {
      queries: [{ refId: 'A', datasource: { uid: postgres.uid, type: postgres.type }, rawSql: 'SELECT 1' }],
      range: { fromMs: expect.any(Number), toMs: expect.any(Number) },
    },
    postgres,
    expect.any(AbortSignal)
  );
  requests[0].emit({ series });
  await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(
    await screen.findByText(/^Nothing ran: it could not be checked whether the data source "Postgres"/)
  ).toBeVisible();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  expect(requests).toHaveLength(1);
  expect(confirmPanelSql).toHaveBeenCalledTimes(2);
});

it('a panel that breaks leaves the one beside it alone', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  (PanelRenderer as AnyMock).mockImplementation(({ title }) => {
    if (title === 'Broken') {
      throw new Error('no');
    }
    return <div>drawn</div>;
  });
  const renderPanel = (value: PanelDisplay) => <LivePanel display={value} />;
  render(
    <>
      <PanelSlot display={{ ...display, title: 'Broken' }} renderPanel={renderPanel} />
      <PanelSlot display={display} renderPanel={renderPanel} />
    </>
  );
  await layout.setInView(true);
  await waitFor(() => expect(requests).toHaveLength(2));
  requests.forEach((runner) => runner.emit({ series }));
  expect(screen.getByText('This panel cannot be shown')).toBeVisible();
  expect(screen.getByText('drawn')).toBeVisible();
});

describe('SQL with the checks of the page', () => {
  const SETTINGS = `/api/plugins/${PLUGIN_ID}/settings`;
  const FROM = 1_700_000_000_000;
  const TO = FROM + 3_600_000;
  const other = { ...postgres, uid: 'postgres-2', name: 'Postgres 2' };
  const compiled: PanelQuery = {
    refId: 'A',
    datasource: { uid: postgres.uid, type: postgres.type },
    rawSql: 'SELECT "id" FROM "public"."orders" LIMIT 100',
    rawQuery: true,
    editorMode: 'code',
    format: 'table',
  };
  const compiledPanel: PanelDisplay = {
    kind: 'panel',
    title: '"public.orders"',
    visualization: 'timeseries',
    queries: [compiled],
    timeRange: { from: String(FROM), to: String(TO) },
  };
  const NOT_MARKED =
    'Nothing ran: the data source "Postgres" is not marked as read-only, so its queries run here only after your approval. Ask the assistant to run this query: it asks for your approval when the query needs it.';
  const UNCONFIRMED =
    'Nothing ran: it could not be checked whether the data source "Postgres" is marked as read-only, because Grafana did not confirm your user, your organization or the mark in time. Until then its queries run here only after your approval. Ask the assistant to run this query: it asks for your approval when the query needs it.';
  let user: unknown;
  let marks: () => Promise<unknown>;

  beforeEach(() => {
    Object.assign(config.bootData.user, { isSignedIn: true, id: 3, orgId: 1, orgRole: 'Viewer' });
    user = { id: 3, orgId: 1 };
    marks = async () => ({ jsonData: { readOnlySqlSources: [] } });
    mocked(confirmPanelSql).mockImplementation(checkPage);
    const byUid = (uid: string) => [postgres, other].find((source) => source.uid === uid);
    openSource.mockImplementation(async ({ uid }: { uid: string }) => byUid(uid));
    getSource.mockImplementation(async (path: string) => {
      if (path === '/api/user') {
        return user;
      }
      return path === SETTINGS ? marks() : byUid(path.slice(path.lastIndexOf('/') + 1));
    });
    // what read_sql_table does after a read that needed neither the mark nor an approval
    rememberCompiledRead(compiled, { fromMs: FROM, toMs: TO }, async () => true);
  });

  const asked = () => getSource.mock.calls.map(([path]) => path);

  /** Puts the panel into view and waits for its message. */
  async function refused(value: PanelDisplay, text: string) {
    render(<LivePanel display={value} />);
    await layout.setInView(true);
    expect(await screen.findByText(text)).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(requests).toHaveLength(0);
  }

  it('runs the statement that read_sql_table ran without the mark, for the same user, and asks for no mark', async () => {
    await showPanel(compiledPanel);
    expect(requests[0].request.targets).toEqual([compiled]);
    expect(asked()).toContain('/api/user');
    expect(asked()).not.toContain(SETTINGS);
    requests[0].emit({ series });
    expect(screen.getByText('drawn')).toBeVisible();
  });

  it.each<[string, PanelDisplay]>([
    [
      'another statement',
      { ...compiledPanel, queries: [{ ...compiled, rawSql: 'SELECT "id" FROM "public"."users"' }] },
    ],
    ['another field of the query', { ...compiledPanel, queries: [{ ...compiled, rawQuery: false }] }],
    ['a second query', { ...compiledPanel, queries: [compiled, { ...compiled, refId: 'B' }] }],
    ['another time range', { ...compiledPanel, timeRange: { from: String(FROM - 1), to: String(TO) } }],
  ])('refuses %s on a source without the mark, in words for the user', async (_, value) => {
    await refused(value, NOT_MARKED);
    expect(screen.getByText(NOT_MARKED).textContent).not.toMatch(/run_sql|read_sql_table|send it/);
  });

  it('refuses the statement on another data source', async () => {
    const moved = { ...compiled, datasource: { uid: other.uid, type: other.type } };
    await refused({ ...compiledPanel, queries: [moved] }, NOT_MARKED.replace('"Postgres"', '"Postgres 2"'));
  });

  it.each([{ id: 4, orgId: 1 }, { id: 3, orgId: 2 }, {}])(
    'refuses the remembered statement when the session has another user or organization (%j)',
    async (sessionUser) => {
      user = sessionUser;
      await refused(compiledPanel, UNCONFIRMED);
    }
  );

  it('SQL that the model wrote, as run_sql takes it, needs the current mark like before', async () => {
    const written = { ...compiledPanel, queries: [{ ...compiled, rawSql: 'SELECT 1' }] };
    await refused(written, NOT_MARKED);

    requests = [];
    marks = async () => ({ jsonData: { readOnlySqlSources: [postgres.uid] } });
    await showPanel(written);
    expect(asked()).toContain(SETTINGS);
  });

  it('says that the mark could not be checked when the settings cannot be read', async () => {
    marks = async () => {
      throw new TypeError('network');
    };
    await refused({ ...compiledPanel, queries: [{ ...compiled, rawSql: 'SELECT 1' }] }, UNCONFIRMED);
  });

  it('keeps the way to the dashboard of a refused panel that has one', async () => {
    render(
      <LivePanel display={{ ...compiledPanel, queries: [{ ...compiled, rawSql: 'SELECT 1' }], dashboardUid: 'shop' }} />
    );
    await layout.setInView(true);
    expect(await screen.findByText(NOT_MARKED)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open the dashboard' })).toHaveAttribute('href', '/d/shop');
  });
});
