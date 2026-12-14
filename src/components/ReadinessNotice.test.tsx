import { beforeEach, expect, it, vi } from 'bun:test';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { OrgRole } from '@grafana/data';
import { config as grafana } from '@grafana/runtime';

import { type AssistantConfig, configureAssistant, getChat, type Readiness } from '../chat/assistant';
import { openScripted } from '../chat/scriptedSession';
import type { ErrorCode } from '../contracts';
import ChatView from './ChatView';

beforeEach(() => {
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  grafana.bootData.user.orgRole = OrgRole.Viewer;
});

const modelProblem = (code: ErrorCode, message = 'Reason of the backend.'): Readiness => ({
  canSend: false,
  problem: { of: 'model', error: { code, message } },
});
const change = (config: Partial<AssistantConfig>) => act(() => configureAssistant({ ...getChat().config, ...config }));
const field = () => screen.getByRole('textbox', { name: 'Message' });
const settingsLink = () => screen.queryByRole('link', { name: 'Open the model settings' });

// first in the file, because the state of the chat lives as long as the page
it('claims nothing while the first check runs', () => {
  configureAssistant({ readiness: { canSend: false } });
  render(<ChatView />);
  expect(screen.getByText('Checking the model')).toBeVisible();
  expect(screen.queryByText(/No model|not available|No messages/)).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('neither checks nor warns while the model waits for a pick of the user', () => {
  openScripted({}, { readiness: { canSend: false, waitsForPick: true } });
  render(<ChatView />);
  expect(screen.queryByText('Checking the model')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it.each([true, false])('explains model incompatibility when alternatives are available: %s', (hasChoices) => {
  const message = hasChoices
    ? "This model can't work with the assistant. Choose another model."
    : 'This provider has no models that can work with the assistant.';
  openScripted(
    {},
    {
      readiness: { ...modelProblem('model_incompatible', message), ...(hasChoices && { waitsForPick: true as const }) },
    }
  );
  render(<ChatView />);
  const alert = screen.getByRole('alert');
  expect(alert).toHaveTextContent(hasChoices ? 'Choose a model for the assistant' : 'No compatible models');
  expect(alert).toHaveTextContent(message);
  expect(alert).not.toHaveTextContent('Ask an administrator');
});

it('does not say that a model is missing when the state could not be read', async () => {
  const checkAgain = vi.fn(async () => {});
  const error = { code: 'internal' as const, message: 'Grafana could not be reached.' };
  configureAssistant({ readiness: { canSend: false, problem: { of: 'status', error } }, checkAgain });
  grafana.bootData.user.orgRole = OrgRole.Admin;
  render(<ChatView />);
  expect(screen.getByRole('alert')).toHaveTextContent('It could not be read: Grafana could not be reached.');
  expect(screen.queryByText(/not set up|No model/)).not.toBeInTheDocument();
  expect(settingsLink()).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
  expect(checkAgain).toHaveBeenCalledTimes(1);
});

it.each<[ErrorCode, RegExp]>([
  ['identity_missing', /Sign in again/],
  ['forbidden', /no access.*Ask an administrator/],
])('says what to do when the state is refused with %s', (code, text) => {
  openScripted({}, { readiness: { canSend: false, problem: { of: 'status', error: { code, message: 'Denied' } } } });
  render(<ChatView />);
  expect(screen.getByRole('alert')).toHaveTextContent(text);
});

it.each<[ErrorCode, RegExp]>([
  ['not_configured', /not set up/],
  ['model_not_allowed', /does not offer the chosen model/],
  ['destination_denied', /not allowed to contact/],
  ['upstream_unreachable', /cannot be reached/],
  ['upstream_timeout', /does not answer in time/],
  ['upstream_auth_failed', /does not accept the API key/],
  ['upstream_error', /does not work correctly/],
])('explains %s, with a link for an administrator and advice for everybody else', (code, text) => {
  openScripted({}, { readiness: modelProblem(code) });
  const { unmount } = render(<ChatView />);
  expect(screen.getByRole('alert')).toHaveTextContent(text);
  expect(screen.getByRole('alert')).toHaveTextContent(
    code === 'not_configured'
      ? 'Ask your Grafana admin to connect a model'
      : 'Ask an administrator of your organization'
  );
  expect(settingsLink()).not.toBeInTheDocument();
  unmount();

  grafana.bootData.user.orgRole = OrgRole.Admin;
  render(<ChatView />);
  expect(screen.getByRole('alert')).toHaveTextContent('Reason of the backend.');
  expect(settingsLink()).toHaveAttribute('href', '/plugins/vshuraeff-kialisto-app?page=model');
});

it('keeps the typed text and sends nothing until a check finds the model', async () => {
  const { session } = openScripted(
    { canRetry: true },
    {
      readiness: modelProblem('upstream_unreachable'),
      checkAgain: async () => change({ readiness: { canSend: true } }),
    }
  );
  render(<ChatView />);
  await userEvent.type(field(), 'Why is it slow?{Enter}');
  expect(session.send).not.toHaveBeenCalled();
  expect(field()).toHaveValue('Why is it slow?');
  expect(screen.getByRole('button', { name: 'Send' })).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();

  await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
  await waitFor(() => {
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
  });
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(session.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'Why is it slow?' }));
});

it('shows the problems of sources quietly, until they are solved', () => {
  openScripted({}, { problems: ['The rules could not be loaded.'] });
  render(<ChatView />);
  const line = screen.getByRole('status', { name: 'Limits of the assistant' });
  expect(line).toHaveTextContent('The rules could not be loaded.');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  change({ problems: [] });
  expect(line).toBeEmptyDOMElement();
});

it('does not take the focus from the page when the chat comes after the panel', () => {
  openScripted({});
  const { session, config } = getChat();
  const view = (shown: boolean) => (
    <>
      <input aria-label="Elsewhere" />
      <aside tabIndex={-1}>{shown && <ChatView autoFocus />}</aside>
    </>
  );
  const { rerender } = render(view(false));
  screen.getByRole('textbox', { name: 'Elsewhere' }).focus();
  rerender(view(true));
  expect(getChat()).toMatchObject({ session, config });
  expect(screen.getByRole('textbox', { name: 'Elsewhere' })).toHaveFocus();
  rerender(view(false));
  screen.getByRole('complementary').focus();
  rerender(view(true));
  expect(field()).toHaveFocus();
});

it('says plainly that the model list could not be loaded while a picked model waits for it', async () => {
  const checkAgain = vi.fn(async () => {});
  const error = { code: 'upstream_error' as const, message: 'Bad gateway' };
  openScripted({}, { readiness: { canSend: false, problem: { of: 'choice', error } }, checkAgain });
  grafana.bootData.user.orgRole = OrgRole.Admin;
  render(<ChatView />);
  expect(screen.getByRole('alert')).toHaveTextContent('The model list could not be loaded');
  expect(screen.getByRole('alert')).toHaveTextContent('Reload the models or try again later.');
  expect(screen.getByRole('alert')).not.toHaveTextContent('Bad gateway');
  expect(settingsLink()).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
  expect(checkAgain).toHaveBeenCalledTimes(1);
});
