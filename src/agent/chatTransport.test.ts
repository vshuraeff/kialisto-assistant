import { afterEach, describe, expect, test, vi } from 'bun:test';
import { config, setBackendSrv, type BackendSrv } from '@grafana/runtime';
import { postChat } from './index';

const renew = vi.fn();
setBackendSrv({ get: renew } as Partial<BackendSrv> as BackendSrv);

const request = { messages: [{ role: 'user' as const, content: 'hi' }] };
const originalFetch = global.fetch;
const originalSubUrl = config.appSubUrl;

afterEach(() => {
  renew.mockReset();
  global.fetch = originalFetch;
  config.appSubUrl = originalSubUrl;
});

/** jsdom has no Response and no streams, so this is the part of them that the transport uses. */
function answerWith({ status = 200, parts = [] as string[], json = undefined as unknown, failAfter = false }) {
  const cancel = vi.fn(async () => undefined);
  const left = parts.map((part) => new TextEncoder().encode(part));
  const read = async () => {
    const value = left.shift();
    if (!value && failAfter) {
      throw new TypeError('network error');
    }
    return { done: !value, value };
  };
  global.fetch = Object.assign(vi.fn(), { preconnect: originalFetch.preconnect }).mockResolvedValue({
    ok: status < 300,
    status,
    body: { getReader: () => ({ read, cancel }) },
    json: async () => (json === undefined ? Promise.reject(new SyntaxError('no JSON')) : json),
  });
  return { cancel };
}

async function collect(signal = new AbortController().signal, fixedPromptTokens?: number) {
  const events = [];
  for await (const event of postChat(request, signal, fixedPromptTokens)) {
    events.push(event);
  }
  return events;
}

test('posts below the sub-path for the current org and decodes the stream', async () => {
  config.appSubUrl = '/grafana';
  config.bootData = { user: { orgId: 7 } } as typeof config.bootData;
  const { cancel } = answerWith({ parts: ['data: {"choi', 'ces":[]}\n\ndata: [DONE]\n\n'] });
  const { signal } = new AbortController();
  expect(await collect(signal, 8193)).toEqual([{ type: 'chunk', chunk: { choices: [] } }, { type: 'done' }]);
  expect(global.fetch).toHaveBeenCalledWith('/grafana/api/plugins/vshuraeff-kialisto-app/resources/v1/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Grafana-Org-Id': '7' },
    body: JSON.stringify({ ...request, fixedPromptTokens: 8193 }),
    signal,
  });
  expect(cancel).toHaveBeenCalled();
});

test.each([
  ['our error', 503, { error: { code: 'not_configured', message: 'No model' } }, 'not_configured', 'No model'],
  ['an error of Grafana', 403, { message: 'Forbidden' }, 'forbidden', 'Forbidden'],
  ['an answer without JSON', 502, undefined, 'internal', 'Request failed with status 502'],
])('%s is an error event', async (_, status, json, code, message) => {
  answerWith({ status, json });
  expect(await collect()).toEqual<unknown>([{ type: 'error', error: { code, message } }]);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(renew).not.toHaveBeenCalled();
});

test('a lost connection is an error event', async () => {
  answerWith({ parts: ['data: {"choices":[]}\n\n'], failAfter: true });
  expect((await collect()).at(-1)).toEqual({
    type: 'error',
    error: { code: 'internal', message: 'The connection to Grafana failed' },
  });
});

test('an aborted request is not reported as a failure of the server', async () => {
  const controller = new AbortController();
  global.fetch = Object.assign(
    vi.fn(async () => {
      controller.abort();
      throw controller.signal.reason;
    }),
    { preconnect: originalFetch.preconnect }
  );
  await expect(collect(controller.signal)).rejects.toBe(controller.signal.reason);
});

describe('an expired login', () => {
  const ended = {
    type: 'error',
    error: { code: 'identity_missing', message: 'Your Grafana session has ended. Sign in again, then retry.' },
  };

  /** Answers 401 as often as asked, and then with a complete stream. */
  function refuse(times: number) {
    answerWith({ parts: ['data: [DONE]\n\n'] });
    const { fetch } = global;
    const refusing = vi.fn(fetch);
    for (let i = 0; i < times; i++) {
      refusing.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ message: 'Unauthorized' }),
      } as Response);
    }
    global.fetch = Object.assign(refusing, { preconnect: originalFetch.preconnect });
    return refusing;
  }

  test('is renewed once by the client of Grafana, and the same request is sent again', async () => {
    const sent = refuse(1);
    renew.mockImplementation(async () => {
      expect(sent).toHaveBeenCalledTimes(1);
    });
    expect(await collect()).toEqual([{ type: 'done' }]);
    expect(renew.mock.calls).toEqual([['/api/user', undefined, undefined, { showErrorAlert: false }]]);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent.mock.calls[1]).toEqual(sent.mock.calls[0]);
  });

  test('that is still refused after the renewal asks the user to sign in', async () => {
    const sent = refuse(2);
    renew.mockResolvedValue({});
    expect(await collect()).toEqual<unknown>([ended]);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  test('that cannot be renewed asks the user to sign in and sends nothing again', async () => {
    const sent = refuse(1);
    renew.mockRejectedValue({ status: 401 });
    expect(await collect()).toEqual<unknown>([ended]);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  test('sends nothing again when the turn is stopped during the renewal, also when that ends later', async () => {
    const sent = refuse(1);
    const controller = new AbortController();
    let finish = () => {};
    renew.mockImplementation(() => {
      setTimeout(() => controller.abort('stopped'));
      return new Promise<void>((resolve) => (finish = resolve));
    });
    await expect(collect(controller.signal)).rejects.toBe('stopped');
    finish();
    await new Promise((resolve) => setTimeout(resolve));
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

test('sends accounting and page labels outside the model request', async () => {
  config.bootData = { user: { orgId: 7, id: 3, login: 'test user', isSignedIn: true } } as typeof config.bootData;
  answerWith({ parts: ['data: [DONE]\n\n'] });
  const signal = new AbortController().signal;
  const events = [];
  for await (const event of postChat(request, signal, undefined, { purpose: 'summary', conversation: 'one' })) {
    events.push(event);
  }
  expect(global.fetch).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      headers: expect.objectContaining({
        'X-Assistant-Conversation': 'one',
        'X-Assistant-Purpose': 'summary',
        'X-Assistant-Page-Org': '7',
        'X-Assistant-Page-Login': 'test%20user',
      }),
      body: JSON.stringify(request),
    })
  );
});
