import { afterEach, describe, expect, it, vi } from 'bun:test';
import { installClock, clock, restoreClock } from '../testClock';
import { mocked, type AnyMock } from '../testMocks';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { of } from 'rxjs';
import { FieldType, getDefaultTimeRange, LoadingState, OrgRole, type PanelData, toDataFrame } from '@grafana/data';
import { config, getRunRequest, locationService } from '@grafana/runtime';

import pluginJson from '../plugin.json';
import { createOpenSession } from '../agent';
import { answers, writeUserMessage } from '../agent/messages';
import { calls, findTool, input, ok, says, testPanel } from '../agent/testSession';
import type { TimelineItem, UserInput } from '../agent/session';
import {
  configureAssistant,
  DELETE_UNDO_MS,
  getChat,
  openConversation,
  setDraft,
  startConversation,
  undoDeletion,
} from '../chat/assistant';
import { conversation, deferred, memoryStorage, resetChat, settle, userEntry } from '../chat/scriptedSession';
import { fakeLayout } from '../components/fakeLayout';
import { LivePanel } from '../components/LivePanel';
import { WORKSPACE_PATH } from '../components/workspace';
import type { PanelDisplay } from '../contracts';
import { trackPreviousPage } from '../shell/previousPage';
import { parseEdit } from '../tools/dashboard/description';
import WorkspacePage from './WorkspacePage';
import { field, renderPanel, show } from './workspaceFixtures';

const panelItem = (id: string, title: string, visualization = 'timeseries'): TimelineItem => {
  const display: PanelDisplay = { ...testPanel(title), visualization };
  return {
    type: 'tool',
    id,
    name: 'query',
    args: {},
    state: 'done',
    result: { text: 'done', truncated: false, isError: false, display },
  };
};

const linkItem = (id: string, name: string, title: string, path: string): TimelineItem => ({
  type: 'tool',
  id,
  name,
  args: {},
  state: 'done',
  result: { text: 'done', truncated: false, isError: false, display: { kind: 'link', title, path } },
});

const canvas = () => within(screen.getByRole('region', { name: 'Panels' }));

describe('canvas', () => {
  it('groups all eight calls across reasoning and keeps both panel shortcuts in the chat', async () => {
    const { show: update } = await show(1400);
    const calls: TimelineItem[] = Array.from({ length: 6 }, (_, i) => ({
      type: 'tool',
      id: String(i),
      name: 'lookup',
      state: i === 5 ? 'failed' : 'done',
    }));
    const recent = panelItem('recent', 'Recent logs', 'logs');
    const errors = panelItem('errors', 'Error logs', 'logs');
    const log = within(screen.getByRole('log'));
    act(() => update({ items: [...calls, recent] }));
    const toggle = log.getByRole('button', { name: '7 tool calls' });
    act(() =>
      update({
        items: [
          ...calls,
          recent,
          { type: 'assistant', id: 'reason', text: '', reasoning: 'Checking', streaming: false },
          errors,
        ],
      })
    );
    expect(toggle).toHaveAccessibleName('8 tool calls');
    expect(log.getByRole('button', { name: '1 failed' })).toBeVisible();
    expect(log.queryByRole('group', { name: /^Tool / })).toBeNull();
    expect(log.queryByText('Reasoning')).toBeNull();
    expect(log.getByRole('button', { name: 'Panel: Recent logs' })).toBeVisible();
    Element.prototype.scrollIntoView = vi.fn();
    await userEvent.click(log.getByRole('button', { name: 'Panel: Error logs' }));
    expect(document.activeElement).toContainElement(canvas().getByText('Live: Error logs'));
    await userEvent.click(toggle);
    expect(log.getAllByRole('group', { name: /^Tool / })).toHaveLength(8);
    expect(log.getByText('Reasoning')).toBeVisible();
    expect(log.getAllByRole('button', { name: /^Panel: / })).toHaveLength(2);
    await userEvent.click(toggle);
    expect(log.getAllByRole('button', { name: /^Panel: / })).toHaveLength(2);
    expect(renderPanel).toHaveBeenCalledTimes(2);
  });

  it('removes one live panel and its draft attachment, persists the result and clears the rest after reopening', async () => {
    fakeLayout(1400);
    resetChat();
    const storage = memoryStorage({ ...conversation('shared'), scope: 'org' });
    const script = [
      calls(['find', { text: 'CPU' }], ['find', { text: 'Memory' }], ['find', { text: 'Disk' }]),
      says('Done'),
    ];
    const tool = findTool(async ({ text }) => ({ ...ok(`data for ${text}`), display: testPanel(text) }));
    configureAssistant({
      storage,
      renderPanel,
      openSession: createOpenSession({
        chat: async function* () {
          yield* script.shift()!;
        },
        tools: () => [tool],
        instructions: () => '',
        limits: () => ({ contextTokens: 10_000 }),
      }),
    });
    startConversation();
    const session = getChat().session!;
    await session.send(input('show all'));
    await waitFor(() => expect(getChat().conversationId).toBeTruthy());
    const id = getChat().conversationId!;
    render(<WorkspacePage />);
    fireEvent.change(field(), { target: { value: 'keep this' } });
    const panels = screen.getByRole('region', { name: 'Panels' });
    fireEvent.click(within(panels).getByRole('button', { name: 'Add to dashboard: CPU' }));
    expect(getChat().draft.mentions).toHaveLength(1);
    await userEvent.click(within(panels).getByRole('button', { name: 'Remove panel: CPU' }));
    expect(panels).toHaveFocus();
    expect(getChat().draft).toEqual({ text: 'keep this', mentions: [] });
    expect(within(screen.getByRole('log')).queryByRole('button', { name: 'Panel: CPU' })).not.toBeInTheDocument();
    expect(screen.queryByText('Live: CPU')).not.toBeInTheDocument();
    expect(within(panels).getByText('Live: Memory')).toBeVisible();
    const removed = expect.objectContaining({
      message: expect.objectContaining({ role: 'tool', content: answers.removedPanel }),
    });
    await waitFor(async () => {
      const { entries } = await storage.load(id);
      expect(entries).toContainEqual(removed);
      expect(JSON.stringify(entries)).not.toContain('data for CPU');
    });
    await act(async () => {
      startConversation();
      await openConversation(id);
    });
    expect(screen.queryByText('Live: CPU')).not.toBeInTheDocument();
    expect(canvas().getByText('Live: Memory')).toBeVisible();
    expect(getChat().session?.getSnapshot().entries).toContainEqual(removed);
    fireEvent.click(canvas().getByRole('button', { name: 'Remove all panels' }));
    expect(canvas().queryByText(/^Live:/)).not.toBeInTheDocument();
    expect(within(screen.getByRole('log')).queryByRole('button', { name: /^Panel: / })).not.toBeInTheDocument();
    await act(async () => {
      await openConversation('shared');
    });
    expect(getChat().session?.removePanels).toBeUndefined();
  });

  it('explains itself, and then shows every panel in order while the turn still runs', async () => {
    const { show: update } = await show(1400);
    expect(
      canvas().getByText(
        'Query results of this conversation appear here as live panels, and links to the dashboards and panels the assistant changed or read.'
      )
    ).toBeVisible();
    act(() => update({ phase: 'running-tools', items: [panelItem('1', 'CPU')] }));
    expect(canvas().queryByText(/Query results of this conversation appear here/)).not.toBeInTheDocument();
    act(() => update({ phase: 'running-tools', items: [panelItem('1', 'CPU'), panelItem('2', 'Memory')] }));
    expect(
      canvas()
        .getAllByText(/^Live:/)
        .map((panel) => panel.textContent)
    ).toEqual(['Live: CPU', 'Live: Memory']);
  });

  it('lists each dashboard and panel that the tools touched once, in the order of the first mention, below the live panels', async () => {
    const { show: update } = await show(1400);
    act(() =>
      update({
        items: [
          linkItem('1', 'edit_dashboard', 'Panel 1', '/d/shop?viewPanel=panel-1'),
          panelItem('2', 'CPU'),
          linkItem('3', 'read_dashboard', 'Shop', '/d/shop'),
          linkItem('4', 'read_panel_data', 'Panel 1 again', '/d/shop?viewPanel=panel-1'),
        ],
      })
    );
    expect(canvas().queryByText(/Query results of this conversation appear here/)).not.toBeInTheDocument();
    expect(canvas().getByText('Live: CPU')).toBeVisible();
    const links = canvas().getAllByRole('link');
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Panel 1', '/d/shop?viewPanel=panel-1'],
      ['Shop', '/d/shop'],
    ]);
    expect(
      canvas().getByText('Live: CPU').compareDocumentPosition(links[0]) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    // a dashboard panel does not run its queries here
    expect(renderPanel).toHaveBeenCalledTimes(1);

    locationService.push('/');
    await userEvent.click(links[1]);
    expect(locationService.getLocation().pathname).toBe('/d/shop');
  });

  it('shows links alone, without the explanation', async () => {
    const { show: update } = await show(1400);
    act(() => update({ items: [linkItem('1', 'edit_dashboard', 'Panel 1', '/d/shop?viewPanel=panel-1')] }));
    expect(canvas().queryByText(/Query results of this conversation appear here/)).not.toBeInTheDocument();
    expect(canvas().getByRole('link', { name: 'Panel 1' })).toBeVisible();
  });

  it('shows the panels of a stored conversation and runs nothing', async () => {
    const storage = memoryStorage(conversation('stored'));
    const { opened } = await show(1400, { storage });
    await userEvent.click(screen.getByRole('button', { name: /^Title stored/ }));
    await waitFor(() => expect(getChat().conversationId).toBe('stored'));
    const { session, show: update } = opened.at(-1)!;
    act(() => update({ items: [panelItem('1', 'CPU')] }));
    expect(canvas().getByText('Live: CPU')).toBeVisible();
    expect(session.send).not.toHaveBeenCalled();
    expect(session.decide).not.toHaveBeenCalled();
  });

  it('draws a panel once, and the chat leads to it', async () => {
    const { show: update } = await show(1400);
    act(() => update({ items: [panelItem('1', 'CPU')] }));
    expect(screen.getAllByText('Live: CPU')).toHaveLength(1);
    Element.prototype.scrollIntoView = vi.fn();
    await userEvent.click(screen.getByRole('button', { name: 'Panel: CPU' }));
    expect(document.activeElement).toContainElement(canvas().getByText('Live: CPU'));

    await userEvent.click(screen.getByRole('button', { name: 'Hide panels' }));
    expect(screen.queryByRole('region', { name: 'Panels' })).not.toBeInTheDocument();
    expect(screen.getAllByText('Live: CPU')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Panel: CPU' }));
    expect(canvas().getByText('Live: CPU')).toBeVisible();
    expect(document.activeElement).toContainElement(canvas().getByText('Live: CPU'));
  });

  it.each([
    ['the canvas of a wide page', 1400, () => screen.getByRole('button', { name: 'Hide panels' }), 'Show panels'],
    ['the tab of a narrow page', 390, () => screen.getByRole('radio', { name: 'Chat' }), 'Panels'],
  ])('keeps the data of a panel when the user hides %s', async (_, width, hide, show_) => {
    const fields = [
      { name: 'time', type: FieldType.time, values: [1] },
      { name: 'value', type: FieldType.number, values: [2] },
    ];
    const run = vi.fn(() =>
      of<PanelData>({ state: LoadingState.Done, series: [toDataFrame({ fields })], timeRange: getDefaultTimeRange() })
    );
    mocked(getRunRequest).mockReturnValue(run);
    const showAgain = () => screen.getByRole(width === 390 ? 'radio' : 'button', { name: show_ });
    const { show: update, setInView } = await show(width, {
      renderPanel: (display) => <LivePanel display={display} />,
    });
    act(() => update({ items: [panelItem('1', 'CPU')] }));
    // a hidden panel is not in view
    await setInView(false);
    expect(run).not.toHaveBeenCalled();
    if (width === 390) {
      await userEvent.click(showAgain());
    }
    await setInView(true);
    expect(await canvas().findByText('drawn')).toBeVisible();

    await userEvent.click(hide());
    await setInView(false);
    // whatever the chat shows in the meantime comes into view
    await setInView(true);
    await setInView(false);
    await userEvent.click(showAgain());
    await setInView(true);
    expect(canvas().getByText('drawn')).toBeVisible();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('keeps the other panels when one breaks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderPanel.mockImplementation(({ title }) => {
      if (title === 'Broken') {
        throw new Error('no');
      }
      return <div>Live: {title}</div>;
    });
    const { show: update } = await show(1400);
    act(() => update({ items: [panelItem('1', 'Broken'), panelItem('2', 'CPU')] }));
    expect(canvas().getByText('This panel cannot be shown')).toBeVisible();
    expect(canvas().getByText('Live: CPU')).toBeVisible();
    expect(field()).toBeEnabled();
  });
});

describe('add to dashboard', () => {
  const add = () => canvas().getByRole('button', { name: 'Add to dashboard: CPU' });

  const sent = (session: { send: AnyMock }) => session.send.mock.lastCall?.[0] as UserInput;

  it.each([1400, 390])(
    'puts a short request into the text field at %d pixels, after what the user wrote, and attaches the panel to it',
    async (width) => {
      const { session, show: update } = await show(width);
      await userEvent.type(field(), 'first this');
      act(() => update({ items: [panelItem('1', 'CPU')] }));
      if (width === 390) {
        await userEvent.click(screen.getByRole('radio', { name: 'Panels' }));
      }
      await userEvent.click(add());
      expect(field()).toBeVisible();
      expect(field()).toHaveFocus();
      const text = 'first this\n\nAdd the panel @CPU to a dashboard. Ask me which one.';
      expect(field()).toHaveValue(text);
      expect(session.send).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole('button', { name: 'Send' }));
      const panel = { title: 'CPU', visualization: 'timeseries', datasource: 'prom', queries: [{ ref_id: 'A' }] };
      expect(structuredClone(sent(session))).toMatchObject({
        text,
        mentions: [{ kind: 'live panel', id: '1', label: 'CPU', panel, note: expect.any(String) }],
      });
      expect(sent(session).mentions[0].note).toContain('Its time range follows the time range of the dashboard.');
      const attached = sent(session).mentions[0].panel;
      expect(parseEdit({ action: 'add_panel', panel: attached })).toEqual<unknown>({ action: 'add_panel', panel });
      // the model reads the panel in the context of the message
      expect(writeUserMessage(sent(session))).toContain(`"panel":${JSON.stringify(panel)}`);
    }
  );

  it('attaches the statement of a read in the form whose time follows the dashboard', async () => {
    const postgres = { uid: 'pg', type: 'grafana-postgresql-datasource' };
    const live = { refId: 'A', datasource: postgres, rawSql: "SELECT 1 WHERE t >= E'2026-12-11T01:45:55.881Z'" };
    const dashboard = { ...live, rawSql: 'SELECT 1 WHERE t >= $__timeFrom()' };
    const read = (id: string, display: Partial<PanelDisplay>): TimelineItem => {
      const item = panelItem(id, 'Orders', 'table');
      return item.type === 'tool' && item.result?.display?.kind === 'panel'
        ? { ...item, result: { ...item.result, display: { ...item.result.display, queries: [live], ...display } } }
        : item;
    };
    const { session, show: update } = await show(1400);
    act(() => update({ items: [read('1', { dashboardQueries: [dashboard] })] }));
    await userEvent.click(canvas().getByRole('button', { name: 'Add to dashboard: Orders' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(sent(session).mentions[0]).toMatchObject({
      panel: { datasource: 'pg', queries: [{ ref_id: 'A', query: dashboard.rawSql }] },
      note: expect.stringContaining('Its time range follows the time range of the dashboard.'),
    });
    const attached = sent(session).mentions[0].panel;
    expect(parseEdit({ action: 'add_panel', panel: attached })).toEqual({ action: 'add_panel', panel: attached });

    // an older display has no such form: the model learns that its moments stay fixed
    act(() => update({ items: [read('2', {})] }));
    await userEvent.click(canvas().getByRole('button', { name: 'Add to dashboard: Orders' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(sent(session).mentions[0]).toMatchObject({
      panel: { queries: [{ query: live.rawSql }] },
      note: expect.stringContaining('If its SQL compares the time with fixed moments'),
    });
  });

  it('gives each of two panels with one title its own mention, so that deleting one request removes its panel', async () => {
    const { session, show: update } = await show(1400);
    act(() => update({ items: [panelItem('1', 'CPU'), panelItem('2', 'CPU')] }));
    for (const button of canvas().getAllByRole('button', { name: 'Add to dashboard: CPU' })) {
      await userEvent.click(button);
    }
    const first = 'Add the panel @CPU to a dashboard. Ask me which one.';
    const second = 'Add the panel @CPU (2) to a dashboard. Ask me which one.';
    expect(field()).toHaveValue(`${first}\n\n${second}`);
    act(() => setDraft({ ...getChat().draft, text: second }));
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(sent(session).mentions).toEqual([expect.objectContaining({ id: '2', label: 'CPU (2)' })]);
  });

  it('tells the model which settings of the live queries a dashboard panel goes without', async () => {
    const loki = { refId: 'A', datasource: { uid: 'loki', type: 'loki' }, expr: '{env="lab"}', maxLines: 40 };
    const item = panelItem('1', 'Logs', 'logs');
    const { session, show: update } = await show(1400);
    act(() =>
      update({
        items: [
          item.type === 'tool' && item.result?.display?.kind === 'panel'
            ? { ...item, result: { ...item.result, display: { ...item.result.display, queries: [loki] } } }
            : item,
        ],
      })
    );
    await userEvent.click(canvas().getByRole('button', { name: 'Add to dashboard: Logs' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(sent(session).mentions[0].note).toContain('query A reads at most 40 log lines');
    expect(parseEdit({ action: 'add_panel', panel: sent(session).mentions[0].panel })).toMatchObject({
      panel: { queries: [{ ref_id: 'A', query: '{env="lab"}' }] },
    });
  });

  it('offers traces but skips a visualization that a dashboard edit cannot make', async () => {
    const { show: update } = await show(1400);
    act(() => update({ items: [panelItem('1', 'CPU', 'traces')] }));
    expect(canvas().getByRole('button', { name: 'Add to dashboard: CPU' })).toBeVisible();
    act(() => update({ items: [panelItem('2', 'CPU', 'external-panel')] }));
    expect(canvas().getByText('Live: CPU')).toBeVisible();
    expect(canvas().queryByRole('button', { name: /^Add to dashboard/ })).not.toBeInTheDocument();
  });
});

describe('Usage entry', () => {
  const original = config.bootData.user;
  afterEach(() => {
    config.bootData.user = original;
    locationService.replace('/');
  });

  it.each([
    [OrgRole.Viewer, 390],
    [OrgRole.Editor, 920],
    [OrgRole.Admin, 1400],
  ] as const)('opens personal usage for a signed-in %s', async (orgRole, width) => {
    config.bootData.user = { ...original, isSignedIn: true, id: 3, orgId: 8, orgRole };
    locationService.replace(WORKSPACE_PATH);
    await show(width);
    const usage = screen.getByRole('button', { name: 'Usage' });
    expect(usage).toBeVisible();
    const settings = screen.queryByRole('button', { name: 'Settings' });
    const entry = pluginJson.includes.find((item) => item.name === 'Settings');
    expect(entry).toMatchObject({ type: 'page', addToNav: true, role: 'Admin' });
    expect(entry?.role === orgRole).toBe(orgRole === OrgRole.Admin);
    if (orgRole === OrgRole.Admin) {
      expect(settings).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Settings' }));
      const { pathname, search } = locationService.getLocation();
      expect(pathname + search).toBe('/plugins/vshuraeff-kialisto-app?page=model');
      expect(entry?.path.replace('%PLUGIN_ID%', pluginJson.id)).toBe(pathname + search);
    } else {
      expect(settings).not.toBeInTheDocument();
    }
    await userEvent.click(usage);
    expect(locationService.getLocation().pathname).toBe(WORKSPACE_PATH + '/usage');
  });

  it('hides the entry when signed out', async () => {
    config.bootData.user = { ...original, isSignedIn: false };
    await show(1400);
    expect(screen.queryByRole('button', { name: 'Usage' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument();
  });
});

describe('chat URL', () => {
  const first = WORKSPACE_PATH + '?orgId=2&chat=first#here';
  const storage = () => memoryStorage(conversation('first'), conversation('second'));
  const expectChat = (id?: string) => {
    expect(getChat().conversationId).toBe(id);
    expect(locationService.getLocation().search).toBe('?orgId=2' + (id ? '&chat=' + id : ''));
    expect(locationService.getLocation().hash).toBe('#here');
  };

  afterEach(() => locationService.replace('/'));

  it('pushes New and History switches, replaces on first save and follows back, forward and reload', async () => {
    locationService.push(first);
    const records = storage();
    const { opened, unmount } = await show(1400, { storage: records });
    expectChat('first');
    await userEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    expectChat();
    await act(async () => {
      opened.at(-1)!.show({ entries: [userEntry('hello')] });
      await settle();
    });
    expectChat('created-2');
    await userEvent.click(screen.getByTitle('Title second'));
    expectChat('second');
    const history = locationService.getHistory();
    await act(async () => {
      history.goBack();
      await settle();
    });
    expectChat('created-2');
    await act(async () => {
      history.goBack();
      await settle();
    });
    expectChat('first');
    await act(async () => {
      history.goForward();
      await settle();
    });
    expectChat('created-2');
    unmount();
    await show(1400, { storage: records });
    expectChat('created-2');
  });

  it('clears an unavailable link and leaves a fresh conversation instead of the previous chat', async () => {
    locationService.push(first);
    await show(1400, { storage: storage() });
    expectChat('first');
    await act(async () => {
      locationService.push(first.replace('first', 'missing'));
      await settle();
    });
    expectChat();
    expect(screen.getByText('This chat is not available')).toBeVisible();
    await userEvent.click(screen.getByTitle('Title second'));
    expectChat('second');
    expect(screen.queryByText('This chat is not available')).toBeNull();
  });

  it('replaces the archived chat instead of leaving it in browser history', async () => {
    locationService.push(first);
    const records = storage();
    await show(1400, { storage: records });
    await userEvent.click(screen.getByTitle('Title second'));
    installClock();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Archive "Title second"' }));
      expectChat('second');
      await act(async () => clock.tickAsync(DELETE_UNDO_MS));
    } finally {
      act(undoDeletion);
      restoreClock();
    }
    expectChat();
    await act(async () => {
      locationService.getHistory().goBack();
      await settle();
    });
    expectChat('first');
  });

  it('keeps a running turn and restores its URL when the user chooses Stay', async () => {
    locationService.push(first);
    const { opened } = await show(1400, { storage: storage() });
    const active = opened.at(-1)!;
    act(() => active.show({ phase: 'running-tools' }));
    act(() => locationService.push(first.replace('first', 'second')));
    await userEvent.click(screen.getByRole('button', { name: 'Stay' }));
    expectChat('first');
    expect(active.session.stop).not.toHaveBeenCalled();
  });

  it('ignores a slow load after returning to the current chat', async () => {
    locationService.push(first);
    const records = storage();
    await show(1400, { storage: records });
    const pending = deferred<ReturnType<typeof conversation>>();
    records.load.mockReturnValueOnce(pending.promise);
    act(() => locationService.push(first.replace('first', 'second')));
    expect(records.load).toHaveBeenCalledWith('second');
    expect(screen.getByText('Opening chat…')).toBeVisible();
    expect(field()).not.toBeVisible();
    await act(async () => {
      locationService.getHistory().goBack();
      pending.resolve(conversation('second'));
      await settle();
    });
    expectChat('first');
  });
});

describe('back', () => {
  let stop: () => void;
  const back = () => screen.getByRole('button', { name: 'Back' });
  const start = (...visited: string[]) => {
    locationService.replace('/');
    stop = trackPreviousPage();
    visited.forEach((page) => locationService.push(page));
  };
  afterEach(() => {
    stop();
    locationService.replace('/');
  });

  it('returns to the page of Grafana from which the user came, whatever the user did in the workspace', async () => {
    start('/d/shop?from=now-1h&viewPanel=panel-1', WORKSPACE_PATH, `${WORKSPACE_PATH}/c/1`);
    await show(1400);
    await userEvent.click(back());
    expect(locationService.getLocation().pathname).toBe('/d/shop');
    expect(locationService.getLocation().search).toBe('?from=now-1h&viewPanel=panel-1');
  });

  it('returns to the latest page when the user visited several', async () => {
    start('/d/shop', '/explore', WORKSPACE_PATH);
    await show(390);
    await userEvent.click(back());
    expect(locationService.getLocation().pathname).toBe('/explore');
  });

  it('goes to the home page when the workspace was opened directly', async () => {
    locationService.replace(WORKSPACE_PATH);
    stop = trackPreviousPage();
    await show(1400);
    await userEvent.click(back());
    expect(locationService.getLocation().pathname).toBe('/');
  });

  it('returns to an address with an encoded percent sign', async () => {
    start('/a/other-app/usage%25', WORKSPACE_PATH);
    await show(1400);
    await userEvent.click(back());
    expect(locationService.getLocation().pathname).toBe('/a/other-app/usage%');
  });

  it('is not there while the user manages the assistant, which has its own way back', async () => {
    start('/d/shop', WORKSPACE_PATH);
    await show(1400);
    await userEvent.click(screen.getByRole('button', { name: 'Manage assistant' }));
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Back to workspace' })).toBeVisible();
  });
});

describe('model setup in Manage assistant', () => {
  const originalUser = { ...config.bootData.user };
  afterEach(() => {
    Object.assign(config.bootData.user, originalUser);
  });

  it.each([OrgRole.Admin, OrgRole.Editor, OrgRole.Viewer])(
    'gives a %s one way to get a model connected',
    async (orgRole) => {
      Object.assign(config.bootData.user, { isSignedIn: true, orgRole });
      await show(1400, {
        readiness: {
          canSend: false,
          problem: { of: 'model', error: { code: 'not_configured', message: 'No provider.' } },
        },
      });
      await userEvent.click(screen.getByRole('button', { name: 'Manage assistant' }));
      const page = within(await screen.findByRole('region', { name: 'Assistant management' }));
      await page.findByText('No personal preferences.');
      expect(page.queryByText(/without changing anything here/)).toBeNull();
      if (orgRole === OrgRole.Admin) {
        expect(page.getByRole('link', { name: 'Connect a model' })).toHaveAttribute(
          'href',
          '/plugins/vshuraeff-kialisto-app?page=model'
        );
        expect(page.getByRole('button', { name: 'New shared preference' })).toBeEnabled();
      } else {
        expect(page.queryByRole('link')).toBeNull();
        expect(page.getByText('Ask your Grafana admin to connect a model.')).toBeVisible();
        expect(page.queryByRole('button', { name: 'New shared preference' })).toBeNull();
      }
    }
  );

  it('distinguishes a pending check, a model choice and a failed check from missing setup', async () => {
    Object.assign(config.bootData.user, { isSignedIn: true, orgRole: OrgRole.Admin });
    await show(390, { readiness: { canSend: false } });
    await userEvent.click(screen.getByRole('button', { name: 'Manage assistant' }));
    const page = within(await screen.findByRole('region', { name: 'Assistant management' }));
    expect(page.getByText('Checking the model…')).toBeVisible();
    act(() => configureAssistant({ ...getChat().config, readiness: { canSend: false, waitsForPick: true } }));
    expect(page.getByText(/choose a model to start chatting/)).toBeVisible();
    act(() =>
      configureAssistant({
        ...getChat().config,
        readiness: { canSend: false, problem: { of: 'status', error: { code: 'internal', message: 'Offline' } } },
      })
    );
    expect(page.getByText(/retry the model check/)).toBeVisible();
    expect(page.queryByRole('link')).toBeNull();
  });
});
