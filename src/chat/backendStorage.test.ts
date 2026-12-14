import { beforeEach, expect, it, vi, mock } from 'bun:test';
import { mocked } from '../testMocks';
import { readFileSync } from 'fs';
import { join } from 'path';
import { config, getBackendSrv } from '@grafana/runtime';

import { PLUGIN_ID } from '../constants';
import { backendStorage } from './backendStorage';
import { toPanelRequest } from './panelRequest';
import { conversation, userEntry } from './scriptedSession';

const backend = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() };

mock.module('@grafana/runtime', () => ({
  getBackendSrv: vi.fn(),
}));

const PATH = `/api/plugins/${PLUGIN_ID}/resources/v1/conversations`;
// each request names the user of the page, so that the backend refuses it for another signed-in user
const quiet = expect.objectContaining({
  showErrorAlert: false,
  showSuccessAlert: false,
  validatePath: true,
  headers: { 'X-Assistant-Page-Org': '7', 'X-Assistant-Page-Login': 'o%C3%BC%2Bx' },
});

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(config.bootData.user, { isSignedIn: true, id: 3, orgId: 7, login: 'oü+x' });
  mocked(getBackendSrv as () => unknown).mockReturnValue(backend);
});

it('calls the route of each operation and returns the parsed answer', async () => {
  const record = conversation('a/b', 3, [userEntry('one')]);
  const { entries, title, mode, ...rest } = record;
  backend.get.mockResolvedValueOnce({ items: [{ ...record, entries: undefined, extra: 1 }] });
  await expect(backendStorage.list()).resolves.toEqual([{ title, mode, ...rest }]);
  expect(backend.get).toHaveBeenLastCalledWith(PATH, undefined, undefined, quiet);

  backend.get.mockResolvedValueOnce(record);
  await expect(backendStorage.load('a/b')).resolves.toEqual(record);
  expect(backend.get).toHaveBeenLastCalledWith(`${PATH}/a%2Fb`, undefined, undefined, quiet);

  backend.post.mockResolvedValueOnce(record);
  const created = { title, mode, entries, scope: 'user' as const };
  await expect(backendStorage.create(created)).resolves.toEqual(record);
  expect(backend.post).toHaveBeenLastCalledWith(PATH, created, quiet);

  backend.put.mockResolvedValueOnce(record);
  const updated = { title, mode, entries, version: 2 };
  await expect(backendStorage.update('a/b', updated)).resolves.toEqual(record);
  expect(backend.put).toHaveBeenLastCalledWith(`${PATH}/a%2Fb`, updated, quiet);

  // the answer is 204, without a body
  backend.delete.mockResolvedValueOnce('');
  await expect(backendStorage.remove('a/b', 3)).resolves.toBeUndefined();
  expect(backend.delete).toHaveBeenLastCalledWith(`${PATH}/a%2Fb?version=3`, undefined, quiet);

  await backendStorage.remove('shared', 4, 'permanent');
  expect(backend.delete).toHaveBeenLastCalledWith(`${PATH}/shared?version=4&permanent=true`, undefined, quiet);
});

it('understands the answers that the backend is tested with, and keeps the panels of a conversation', async () => {
  const path = join(__dirname, '../../testdata/contract/responses.json');
  const { conversations, conversation: stored, error } = JSON.parse(readFileSync(path, 'utf8'));
  backend.get.mockResolvedValueOnce(conversations);
  await expect(backendStorage.list()).resolves.toEqual(conversations.items);
  backend.get.mockResolvedValueOnce(stored);
  const { entries } = await backendStorage.load(stored.id);
  expect(entries).toEqual(stored.entries);
  expect(entries.map(({ display }) => display?.kind)).toContain('panel');
  expect(toPanelRequest(entries.find(({ display }) => display?.kind === 'panel')?.display).problem).toBeUndefined();
  backend.get.mockRejectedValueOnce({ status: 400, data: error, config: { url: '' } });
  await expect(backendStorage.list()).rejects.toEqual(error.error);
});

it.each([
  ['an answer without a list', { items: null }],
  ['an answer that is no JSON', '<html>'],
  ['a record without a version', { items: [{ ...conversation('a'), version: undefined }] }],
])('refuses %s', async (_, answer) => {
  backend.get.mockResolvedValueOnce(answer);
  await expect(backendStorage.list()).rejects.toMatchObject({ code: 'internal' });
});

it('refuses another record than the one it asked for, because later saves would go there', async () => {
  backend.get.mockResolvedValueOnce(conversation('b'));
  await expect(backendStorage.load('a')).rejects.toMatchObject({ code: 'internal' });
  backend.put.mockResolvedValueOnce(conversation('b'));
  const input = { title: '', mode: 'chat' as const, entries: [], version: 1 };
  await expect(backendStorage.update('a', input)).rejects.toMatchObject({ code: 'internal' });
});

it.each([
  [409, { error: { code: 'version_conflict', message: 'changed' } }, { code: 'version_conflict', message: 'changed' }],
  [403, { message: 'Permission denied' }, { code: 'forbidden', message: 'Permission denied' }],
  [502, '<html>', { code: 'internal', message: 'Request failed with status 502' }],
])('rejects a %d answer with an ErrorBody', async (status, data, problem) => {
  backend.delete.mockRejectedValueOnce({ status, data, config: { url: '' } });
  await expect(backendStorage.remove('a', 1)).rejects.toEqual(problem);
});

it('rejects with an ErrorBody when there is no answer', async () => {
  backend.get.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(backendStorage.list()).rejects.toEqual({ code: 'internal', message: 'Grafana could not be reached.' });
});
