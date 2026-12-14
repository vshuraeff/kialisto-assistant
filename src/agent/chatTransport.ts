import { config, getBackendSrv } from '@grafana/runtime';
import { pageIdentityHeaders } from '../assistant/viewer';
import { PLUGIN_ID } from '../constants';
import { ChatStreamDecoder, toErrorBody } from '../contracts';
import { untilAborted, type ChatTransport } from './modelRequest';

export const GRAFANA_SESSION_ENDED = 'Your Grafana session has ended. Sign in again, then retry.';

/** Sends the request to the backend of this plugin, as the signed-in user and in the current org. */
export const postChat: ChatTransport = async function* (request, signal, fixedPromptTokens, usage) {
  const send = () =>
    fetch(`${config.appSubUrl}/api/plugins/${PLUGIN_ID}/resources/v1/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...pageIdentityHeaders(),
        ...(usage && { 'X-Assistant-Purpose': usage.purpose, 'X-Assistant-Conversation': usage.conversation }),
        // another tab can have switched the org of the session since this page was loaded
        'X-Grafana-Org-Id': String(config.bootData.user.orgId),
      },
      body: JSON.stringify({ ...request, fixedPromptTokens }),
      signal,
    });
  try {
    let response = await send();
    // our backend never answers 401, so Grafana refused the request before the plugin saw it
    if (response.status === 401 && (await renewSession(signal))) {
      response = await send();
    }
    if (response.status === 401) {
      yield { type: 'error', error: { code: 'identity_missing', message: GRAFANA_SESSION_ENDED } };
      return;
    }
    if (!response.ok || !response.body) {
      const body: unknown = await response.json().catch(() => undefined);
      yield { type: 'error', error: toErrorBody(response.status, body) };
      return;
    }
    const decoder = new ChatStreamDecoder();
    const reader = response.body.getReader();
    try {
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        yield* decoder.push(part.value);
      }
      yield* decoder.finish();
    } finally {
      // the reader of the events can stop before the body ends
      reader.cancel().catch(() => undefined);
    }
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    yield { type: 'error', error: { code: 'internal', message: 'The connection to Grafana failed' } };
  }
};

/**
 * Lets the client of Grafana renew the login, which it does when one of its own requests gets a 401. `/api/login/ping`
 * does not work for this: its 401 does not say that the session only needs a new token, and the client can then log
 * the user out.
 */
export async function renewSession(signal: AbortSignal): Promise<{ user: unknown } | undefined> {
  try {
    const user = await untilAborted(
      getBackendSrv().get<unknown>('/api/user', undefined, undefined, { showErrorAlert: false }),
      signal
    );
    return { user };
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    return undefined;
  }
}
