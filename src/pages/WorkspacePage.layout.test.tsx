import { describe, expect, it, vi, mock } from 'bun:test';
import { installClock, clock, restoreClock } from '../testClock';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { config, locationService } from '@grafana/runtime';

import { DELETE_UNDO_MS, getChat, openConversation, undoDeletion } from '../chat/assistant';
import { conversation, memoryStorage, openScripted, settle } from '../chat/scriptedSession';
import { fakeLayout } from '../components/fakeLayout';
import { WORKSPACE_PATH } from '../components/workspace';
import { PLUGIN_ID, PLUGIN_NAME } from '../constants';
import { setPanelOpen } from '../shell/panelState';
import { Shell } from '../shell/Shell';
import WorkspacePage from './WorkspacePage';
import { field, renderPanel, show } from './workspaceFixtures';

const conversations = () => screen.queryByRole('region', { name: 'Conversations' });

describe('layout', () => {
  it('keeps the chat when the settings import fails and tries again on reopen', async () => {
    const { session } = await show(1400);
    fireEvent.change(field(), { target: { value: 'Keep this message' } });
    const management = await import('../management/Management');
    // bun evaluates the mock immediately if the module is already cached
    delete require.cache[require.resolve('../management/Management')];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mock.module('../management/Management', () => {
        throw new Error('Chunk unavailable');
      });
      await userEvent.click(screen.getByRole('button', { name: 'Manage assistant' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Assistant settings could not be loaded');
    } finally {
      errors.mockRestore();
      mock.module('../management/Management', () => management);
    }
    expect(screen.getByRole('button', { name: 'Back to workspace' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Back to workspace' }));
    const manage = screen.getByRole('button', { name: 'Manage assistant' });
    expect(manage).toHaveFocus();
    expect(field()).toBeVisible();
    expect(field()).toHaveValue('Keep this message');
    expect(getChat().session).toBe(session);
    await userEvent.click(manage);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Manage assistant' })).toHaveFocus());
  });

  it.each([390, 1400])('keeps the conversation and protects the management draft at %d pixels', async (width) => {
    const { session } = await show(width);
    fireEvent.change(field(), { target: { value: 'Keep this message' } });
    await userEvent.click(screen.getByRole('button', { name: 'Manage assistant' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Manage assistant' })).toHaveFocus());
    expect(field()).not.toBeVisible();
    const management = within(screen.getByRole('region', { name: 'Assistant management' }));
    expect(management.getByText(/without changing anything here/)).toBeVisible();
    expect(management.getByText(/Query metrics, logs, traces/)).toBeVisible();
    expect(management.getByText(/edit dashboards/)).toBeVisible();
    expect(management.getByText(/manage silences/)).toBeVisible();
    expect(management.getByText(/Investigate problems/)).toBeVisible();
    await screen.findByText('No personal preferences.');
    await userEvent.click(screen.getByRole('radio', { name: 'Commands' }));
    await screen.findByText('No personal commands.');
    expect(screen.getByText(/Type \/ in chat/)).toBeVisible();
    await userEvent.click(screen.getByRole('radio', { name: 'Starters' }));
    await screen.findByText('No personal starters.');
    expect(screen.getByText(/You decide when to send it/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'New personal starter' }));
    fireEvent.change(screen.getByLabelText('Title', { exact: false }), { target: { value: 'Draft starter' } });
    await userEvent.click(screen.getByRole('radio', { name: 'Extra services' }));
    const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Discard changes' }));
    await screen.findByText(/No personal services\./);
    await userEvent.click(screen.getByRole('button', { name: 'Back to workspace' }));
    expect(screen.getByRole('button', { name: 'Manage assistant' })).toHaveFocus();
    expect(field()).toBeVisible();
    expect(field()).toHaveValue('Keep this message');
    expect(getChat().session).toBe(session);
  });

  it('shows all areas side by side on a wide page, below the header of Grafana', async () => {
    const { container } = await show(1400);
    expect(conversations()).toBeVisible();
    expect(field()).toBeVisible();
    expect(screen.getByRole('region', { name: 'Panels' })).toBeVisible();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(container.querySelector('main > div')).toHaveStyle({ height: 'calc(100vh - 40px)' });
    expect(screen.getByRole('heading', { level: 1, name: PLUGIN_NAME })).toBeInTheDocument();
  });

  it.each([1400, 390])('lets no area widen the page at %d pixels', async (width) => {
    const { container } = await show(width);
    const areas = container.querySelectorAll('main > div > div:last-child > :is(div, aside:not([hidden]))');
    expect(areas).toHaveLength(width === 390 ? 2 : 3);
    // a panel or a table in an area keeps the width it had, so its content must not count for the page
    areas.forEach((area) => expect(area).toHaveStyle({ minWidth: '0', contain: 'inline-size' }));
    if (width === 1400) {
      expect(areas[0]).toHaveStyle({ flexShrink: '0', flexBasis: '260px' });
      expect(screen.getByRole('region', { name: 'Panels' })).toHaveStyle({ overflowWrap: 'anywhere' });
    }
  });

  it('overlays the conversation list on a narrow page, keeps the draft, and returns to Chat after opening a chat', async () => {
    const storage = memoryStorage(conversation('stored'));
    await show(390, { storage });
    expect(conversations()).not.toBeInTheDocument();
    fireEvent.change(field(), { target: { value: 'unfinished' } });

    await userEvent.click(screen.getByRole('button', { name: 'Show conversations' }));
    expect(conversations()).toBeVisible();
    expect(field()).toBeVisible();
    expect(field().closest('[inert]')).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Conversation history' })).toHaveFocus();
    expect(screen.queryByRole('separator', { name: 'Resize conversation list' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Panels' }));
    expect(conversations()).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Panels' })).toBeVisible();
    await userEvent.click(screen.getByRole('radio', { name: 'Chat' }));
    expect(field()).toBeVisible();
    expect(field()).toHaveValue('unfinished');

    await userEvent.click(screen.getByRole('button', { name: 'Show conversations' }));
    await userEvent.click(screen.getByRole('button', { name: /^Title stored/ }));
    await waitFor(() => expect(conversations()).not.toBeInTheDocument());
    expect(field().closest('[inert]')).toBeNull();
    expect(getChat().conversationId).toBe('stored');
  });

  it('closes the overlay with Escape and returns focus to the toolbar control', async () => {
    await show(899);
    await userEvent.click(screen.getByRole('button', { name: 'Show conversations' }));
    await userEvent.keyboard('{Escape}');
    expect(conversations()).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show conversations' })).toHaveFocus();
  });

  function startDrag(handle: HTMLElement, x: number) {
    const capture = vi.fn();
    Object.defineProperty(handle, 'setPointerCapture', { value: capture });
    const pointer = (type: string, clientX: number) =>
      fireEvent(
        handle,
        Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { pointerId: 1, isPrimary: true })
      );

    pointer('pointerdown', x);
    expect(capture).toHaveBeenCalledWith(1);
    return pointer;
  }

  it('resizes a docked conversation list with a pointer and resets it by double-clicking', async () => {
    await show(900);
    const handle = screen.getByRole('separator', { name: 'Resize conversation list' });
    const panel = screen.getByRole('complementary', { name: 'Conversation history' });
    const pointer = startDrag(handle, 260);
    pointer('pointermove', 330);
    expect(panel).toHaveStyle({ flexBasis: '330px' });
    pointer('pointermove', 30);
    expect(panel).toHaveStyle({ flexBasis: '220px' });
    pointer('pointermove', 800);
    expect(panel).toHaveStyle({ flexBasis: '450px' });
    pointer('pointerup', 800);
    fireEvent.doubleClick(handle);
    expect(panel).toHaveStyle({ flexBasis: '260px' });
  });

  it('grows the panels to the left and keeps their width separate from the conversation list', async () => {
    const original = config.bootData.user;
    const user = { ...original, isSignedIn: true, id: 213, orgId: 7 };
    const panels = () => screen.getByRole('separator', { name: 'Resize panels' });
    try {
      config.bootData.user = user;
      const first = await show(1400);
      const handle = panels();
      const canvas = screen.getByRole('region', { name: 'Panels' }).parentElement!;
      expect(handle).toHaveAttribute('aria-controls', canvas.id);
      expect(canvas).toHaveStyle({ flexBasis: '420px' });
      const pointer = startDrag(handle, 980);
      pointer('pointermove', 900);
      expect(canvas).toHaveStyle({ flexBasis: '500px' });
      pointer('pointerup', 900);
      handle.focus();
      await userEvent.keyboard('{ArrowRight}');
      expect(handle).toHaveAttribute('aria-valuenow', '480');
      await userEvent.keyboard('{ArrowLeft}');
      expect(handle).toHaveAttribute('aria-valuenow', '500');
      expect(screen.getByRole('separator', { name: 'Resize conversation list' })).toHaveAttribute(
        'aria-valuenow',
        '260'
      );
      await userEvent.click(screen.getByRole('button', { name: 'Hide panels' }));
      expect(screen.queryByRole('separator', { name: 'Resize panels' })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Show panels' }));
      expect(panels()).toHaveAttribute('aria-valuenow', '500');
      first.unmount();

      const smaller = await show(1000);
      expect(panels()).toHaveAttribute('aria-valuenow', '420');
      const list = screen.getByRole('separator', { name: 'Resize conversation list' });
      list.focus();
      await userEvent.keyboard('{End}');
      expect(list).toHaveAttribute('aria-valuenow', '400');
      expect(panels()).toHaveAttribute('aria-valuenow', '280');
      await userEvent.keyboard('{Enter}');
      await userEvent.click(screen.getByRole('button', { name: 'Hide conversations' }));
      expect(panels()).toHaveAttribute('aria-valuenow', '500');
      smaller.unmount();
      const reloaded = await show(1400);
      expect(panels()).toHaveAttribute('aria-valuenow', '500');
      fireEvent.doubleClick(panels());
      expect(panels()).toHaveAttribute('aria-valuenow', '420');
      reloaded.unmount();
      await show(999);
      await userEvent.click(screen.getByRole('radio', { name: 'Panels' }));
      expect(screen.queryByRole('separator', { name: 'Resize panels' })).toBeNull();
      expect(screen.getByRole('region', { name: 'Panels' }).parentElement!.style.flexBasis).toBe('');
    } finally {
      config.bootData.user = original;
      localStorage.removeItem(`${PLUGIN_ID}:panels-width:${user.id}`);
      localStorage.removeItem(`${PLUGIN_ID}:conversation-list-width:${user.id}`);
    }
  });

  it('ends a drag if the divider disappears before the pointer is released', async () => {
    await show(1400);
    const handle = () => screen.getByRole('separator', { name: 'Resize panels' });
    const pointer = startDrag(handle(), 980);
    pointer('pointermove', 920);
    await userEvent.click(screen.getByRole('button', { name: 'Hide panels' }));
    await userEvent.click(screen.getByRole('button', { name: 'Show panels' }));
    fireEvent(
      handle(),
      Object.assign(new MouseEvent('pointermove', { bubbles: true, clientX: 922 }), { pointerId: 1 })
    );
    expect(handle().getAttribute('aria-valuenow')).toBe('480');
  });

  it('persists keyboard resizing per user and clamps it to the available width', async () => {
    const original = config.bootData.user;
    const user = { ...original, isSignedIn: true, id: 211, orgId: 7 };
    const handle = () => screen.getByRole('separator', { name: 'Resize conversation list' });
    try {
      config.bootData.user = user;
      const first = await show(1400);
      handle().focus();
      await userEvent.keyboard('{ArrowRight}');
      expect(handle()).toHaveAttribute('aria-valuenow', '280');
      await userEvent.keyboard('{Home}');
      expect(handle()).toHaveAttribute('aria-valuenow', '220');
      await userEvent.keyboard('{End}');
      expect(handle()).toHaveAttribute('aria-valuenow', '700');
      await userEvent.click(screen.getByRole('button', { name: 'Hide conversations' }));
      expect(conversations()).not.toBeInTheDocument();
      expect(field()).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Show conversations' }));
      expect(handle()).toHaveAttribute('aria-valuenow', '700');
      first.unmount();

      const smaller = await show(920);
      expect(handle()).toHaveAttribute('aria-valuenow', '460');
      smaller.unmount();
      const reloaded = await show(1400);
      expect(handle()).toHaveAttribute('aria-valuenow', '700');
      reloaded.unmount();

      config.bootData.user = { ...user, id: 212 };
      await show(1400);
      expect(handle()).toHaveAttribute('aria-valuenow', '260');
    } finally {
      config.bootData.user = original;
      localStorage.removeItem(`${PLUGIN_ID}:conversation-list-width:${user.id}`);
    }
  });

  it('hides Archive chat when a shared conversation is open', async () => {
    const storage = memoryStorage({ ...conversation('shared'), scope: 'org' });
    await show(390, { storage });
    await act(async () => {
      await openConversation('shared');
    });
    expect(getChat().conversationId).toBe('shared');
    expect(screen.queryByRole('button', { name: 'Archive chat' })).not.toBeInTheDocument();
  });

  it('keeps Undo while opening and closing the conversation list on a narrow page', async () => {
    const storage = memoryStorage(conversation('stored', 4));
    await show(390, { storage });
    await act(async () => {
      await openConversation('stored');
    });
    installClock();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Archive chat' }));
      fireEvent.change(field(), { target: { value: 'Draft while archiving' } });
      fireEvent.keyDown(field(), { key: 'Enter' });
      expect(getChat().session?.send).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Show conversations' }));
      expect(conversations()).toBeVisible();
      expect(screen.getByRole('button', { name: 'Undo' })).toBeVisible();
      expect(storage.remove).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      await act(async () => clock.tickAsync(DELETE_UNDO_MS));
      expect(storage.remove).not.toHaveBeenCalled();
      expect(getChat().conversationId).toBe('stored');

      fireEvent.click(screen.getByRole('button', { name: 'Hide conversations' }));
      expect(field()).toHaveValue('Draft while archiving');
      fireEvent.click(screen.getByRole('button', { name: 'Archive chat' }));
      await act(async () => clock.tickAsync(DELETE_UNDO_MS));
      expect(storage.remove).toHaveBeenCalledWith('stored', 4);
      expect(getChat().conversationId).toBeUndefined();
    } finally {
      act(undoDeletion);
      restoreClock();
    }
  });
});

describe('docked panel', () => {
  const docked = () => screen.queryByRole('complementary', { name: PLUGIN_NAME });

  async function openBoth(open: boolean) {
    fakeLayout(1400);
    openScripted({}, { renderPanel });
    document.body.innerHTML =
      '<div class="main-view"><header><div><div></div><div><button>Profile</button></div></div></header></div>';
    render(<Shell buttonHost={document.createElement('div')} />);
    const button = await screen.findByRole('button', { name: PLUGIN_NAME });
    if (open) {
      await userEvent.click(button);
    }
    const page = render(<WorkspacePage />);
    await act(settle);
    return page;
  }

  it('goes away on the page and comes back afterwards, without taking the focus', async () => {
    const page = await openBoth(true);
    expect(docked()).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: PLUGIN_NAME })).not.toBeInTheDocument();
    expect(screen.getAllByRole('textbox', { name: 'Message' })).toHaveLength(1);
    // an extension link cannot open a second chat here
    act(() => setPanelOpen(false));

    page.unmount();
    expect(docked()).toBeInTheDocument();
    expect(await within(docked()!).findByRole('textbox', { name: 'Message' })).not.toHaveFocus();
    expect(docked()).not.toHaveFocus();
  });

  it('shares the draft of each conversation with the page', async () => {
    const page = await openBoth(true);
    page.unmount();
    const inPanel = async () => within(docked()!).findByRole('textbox', { name: 'Message' });
    act(() => void openScripted({}, { storage: memoryStorage(conversation('stored')) }));
    fireEvent.change(await inPanel(), { target: { value: 'in the panel' } });

    const second = render(<WorkspacePage />);
    expect(field()).toHaveValue('in the panel');
    await userEvent.click(await screen.findByRole('button', { name: /^Title stored/ }));
    await waitFor(() => expect(getChat().conversationId).toBe('stored'));
    expect(field()).toHaveValue('');
    fireEvent.change(field(), { target: { value: 'on the page' } });
    second.unmount();

    expect(await inPanel()).toHaveValue('on the page');
    await userEvent.click(within(docked()!).getByRole('button', { name: 'New conversation' }));
    expect(await inPanel()).toHaveValue('in the panel');
  });

  it('links to the current chat without changing the dashboard URL', async () => {
    const page = await openBoth(true);
    page.unmount();
    locationService.push('/d/shop?chat=dashboard');
    try {
      await act(async () => {
        openScripted({}, { storage: memoryStorage(conversation('stored')) });
        await openConversation('stored');
      });
      const link = within(docked()!).getByRole('link', { name: 'Open the workspace page' });
      expect(link).toHaveAttribute('href', WORKSPACE_PATH + '?chat=stored');
      locationService.push(WORKSPACE_PATH);
      const workspace = render(<WorkspacePage />);
      expect(locationService.getLocation().search).toBe('?chat=stored');
      workspace.unmount();
      act(() => locationService.getHistory().goBack());
      expect(locationService.getLocation().search).toBe('?chat=dashboard');
    } finally {
      locationService.replace('/');
    }
  });

  it('stays closed when it was closed', async () => {
    const page = await openBoth(false);
    act(() => setPanelOpen(true));
    page.unmount();
    expect(await screen.findByRole('button', { name: PLUGIN_NAME })).toBeInTheDocument();
    expect(docked()).not.toBeInTheDocument();
  });
});
