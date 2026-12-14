import { beforeEach, expect } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { askUserTool } from '../agent/askUser';
import { openTestSession, question } from '../agent/testSession';
import {
  type AssistantConfig,
  configureAssistant,
  getChat,
  openConversation,
  startConversation,
} from '../chat/assistant';
import { memoryStorage, resetChat } from '../chat/scriptedSession';
import ChatView from './ChatView';

export const resizeObservers = new Set<ResizeObserverCallback>();
beforeEach(() => {
  resizeObservers.clear();
  global.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe() {
      resizeObservers.add(this.callback);
    }
    unobserve() {}
    disconnect() {
      resizeObservers.delete(this.callback);
    }
  };
});

export const field = () => screen.getByRole('textbox', { name: 'Message' });
export const log = () => within(screen.getByRole('log'));

export function openQuestions(
  script: Parameters<typeof openTestSession>[0]['script'],
  storage?: AssistantConfig['storage'],
  offered: Parameters<typeof openTestSession>[0]['offered'] = [askUserTool],
  groundedQuestions?: Parameters<typeof openTestSession>[0]['groundedQuestions']
) {
  resetChat();
  const opened: Array<ReturnType<typeof openTestSession>> = [];
  configureAssistant({
    storage,
    openSession(initial) {
      const session = openTestSession({ ...initial, script, offered, groundedQuestions });
      opened.push(session);
      return session.session;
    },
  });
  startConversation();
  render(<ChatView />);
  return opened;
}

export async function send(user: ReturnType<typeof userEvent.setup>, text = 'Make a chart') {
  fireEvent.change(field(), { target: { value: text } });
  await user.click(screen.getByRole('button', { name: 'Send' }));
}

export const card = () => screen.findByRole('group', { name: question.question });
export const armed = (group: ReturnType<typeof within>) =>
  waitFor(() => expect(group.getByRole('button', { name: 'Other…' })).toBeEnabled());

export async function reopenAfter(storage: ReturnType<typeof memoryStorage>, text: string) {
  await waitFor(async () => {
    const id = getChat().conversationId;
    expect(id).toBeTruthy();
    expect((await storage.load(id ?? '')).entries.at(-1)?.message.content).toBe(text);
  });
  const id = getChat().conversationId ?? '';
  await act(async () => {
    startConversation();
    await openConversation(id);
  });
}
