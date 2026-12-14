import { beforeEach, describe, expect, it, vi, mock } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';

import { startAssistant } from '../assistant/connect';
import { getChat } from '../chat/assistant';
import { openScripted } from '../chat/scriptedSession';
import { PLUGIN_NAME } from '../constants';
import { setPanelOpen } from './panelState';
import { Shell } from './Shell';

mock.module('@grafana/runtime', () => ({
  getAppEvents: () => ({ subscribe: () => ({ unsubscribe: () => {} }) }),
}));
mock.module('../assistant/connect', () => ({ startAssistant: vi.fn() }));

describe('Shell', () => {
  beforeEach(async () => {
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    act(() => setPanelOpen(false));

    const view = document.createElement('div');
    view.className = 'main-view';
    view.innerHTML = '<header><div><div></div><div><button>Profile</button></div></div></header>';
    document.body.replaceChildren(view);
    render(<Shell buttonHost={document.createElement('div')} />);
    await screen.findByRole('button', { name: PLUGIN_NAME });
  });

  const button = () => screen.getByRole('button', { name: PLUGIN_NAME });
  const panel = () => screen.queryByRole('complementary', { name: PLUGIN_NAME });

  // first in the file, because the panel loads the chat only once
  it('starts the assistant with the first chat on screen, and not before', async () => {
    expect(startAssistant).not.toHaveBeenCalled();
    await userEvent.click(button());
    await waitFor(() => expect(startAssistant).toHaveBeenCalledTimes(1));
  });

  it('opens and closes the panel from the top bar button', async () => {
    expect(document.querySelector('header')).toContainElement(button());
    expect(button()).toHaveAttribute('aria-expanded', 'false');
    expect(panel()).not.toBeInTheDocument();

    await userEvent.click(button());
    expect(button()).toHaveAttribute('aria-expanded', 'true');
    expect(panel()).toHaveFocus();

    await userEvent.click(button());
    expect(panel()).not.toBeInTheDocument();
  });

  it('closes on Escape and gives the focus back to the button', async () => {
    await userEvent.click(button());
    await userEvent.keyboard('{Escape}');
    expect(panel()).not.toBeInTheDocument();
    expect(button()).toHaveFocus();
  });

  it('opens when an extension link asks for it', () => {
    act(() => setPanelOpen(true));
    expect(panel()).toBeInTheDocument();
  });

  // last in the file, because the state of the chat lives as long as the page
  describe('with a chat', () => {
    const field = () => screen.findByRole('textbox', { name: 'Message' });

    beforeEach(async () => {
      openScripted();
      await userEvent.click(button());
    });

    it('puts the focus into the text field and keeps the text when the panel closes', async () => {
      const focusedField = async () => {
        const message = await field();
        await waitFor(() => expect(message).toHaveFocus());
        return message;
      };
      await focusedField();
      await userEvent.keyboard('unfinished{Escape}');
      expect(panel()).not.toBeInTheDocument();
      await userEvent.keyboard('{Enter}');
      expect(await focusedField()).toHaveValue('unfinished');
    });

    it('starts a new conversation from the header, and leads to the workspace page', async () => {
      await field();
      const { session } = getChat();
      await userEvent.click(screen.getByRole('button', { name: 'New conversation' }));
      expect(getChat().session).not.toBe(session);
      expect(screen.getByRole('link', { name: 'Open the workspace page' })).toHaveAttribute(
        'href',
        '/a/vshuraeff-kialisto-app'
      );
    });

    it('stays open when Escape closes a menu or ends a composition', async () => {
      await field();
      await userEvent.click(screen.getByRole('button', { name: 'Mode: Chat' }));
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      fireEvent.keyDown(await field(), { key: 'Escape', isComposing: true });
      expect(panel()).toBeInTheDocument();
    });
  });
});
