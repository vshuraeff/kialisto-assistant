import { describe, expect, test, vi, mock } from 'bun:test';
import { defaultGrafanaClient, GrafanaError } from './grafana';

const mockGet = vi.fn();
const mockPost = vi.fn();
const mockList = vi.fn();

mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockGet, post: mockPost }),
  getDataSourceSrv: () => ({ getList: mockList }),
}));

const { signal } = new AbortController();

test('lists the sources without the built-in ones, and nothing but their three fields', () => {
  const source = (uid: string, builtIn?: boolean) => ({ uid, name: uid, type: 'loki', id: 1, meta: { builtIn } });
  mockList.mockReturnValue([source('-- Grafana --', true), source('logs'), source('more', false)]);
  expect(defaultGrafanaClient.listDataSources()).toEqual([
    { uid: 'logs', name: 'logs', type: 'loki' },
    { uid: 'more', name: 'more', type: 'loki' },
  ]);
});

test('passes the signal on and shows no message of Grafana', async () => {
  mockGet.mockResolvedValue('got');
  mockPost.mockResolvedValue('posted');
  expect(await defaultGrafanaClient.get('/api/a', signal)).toBe('got');
  expect(await defaultGrafanaClient.post('/api/b', { c: 1 }, signal)).toBe('posted');
  // the third argument is a request id, which would cancel an earlier request
  expect(mockGet).toHaveBeenCalledWith('/api/a', undefined, undefined, { abortSignal: signal, showErrorAlert: false });
  expect(mockPost).toHaveBeenCalledWith(
    '/api/b',
    { c: 1 },
    { abortSignal: signal, showErrorAlert: false, showSuccessAlert: false }
  );
  expect(mockGet.mock.calls[0][3].abortSignal).toBe(signal);
  expect(mockPost.mock.calls[0][2].abortSignal).toBe(signal);
});

describe.each([
  ['get', mockGet, () => defaultGrafanaClient.get('/api/a', signal)],
  ['post', mockPost, () => defaultGrafanaClient.post('/api/a', {}, signal)],
])('a failed %s', (_, request, send) => {
  test('with an error status keeps the status and the body', async () => {
    request.mockRejectedValue({ status: 403, data: { message: 'Access denied' }, config: {} });
    const response = send();
    await expect(response).rejects.toBeInstanceOf(GrafanaError);
    await expect(response).rejects.toMatchObject({ status: 403, body: { message: 'Access denied' } });
  });

  test.each([
    { status: 0, data: {}, config: {} },
    { status: 499, data: {}, config: {}, cancelled: true },
    new TypeError('Failed to fetch'),
  ])('without an answer stays as it is: %j', async (reason) => {
    request.mockRejectedValue(reason);
    await expect(send()).rejects.toBe(reason);
  });
});
