import { expect, it, vi, mock } from 'bun:test';
import { plugin } from './module';

const mockRequest = vi.fn();
mock.module('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: mockRequest, post: mockRequest, fetch: mockRequest }),
}));

it('registers the settings pages and requests nothing', () => {
  expect(plugin.configPages?.map(({ id, title }) => [id, title])).toEqual([
    ['model', 'Model'],
    ['queries', 'Queries'],
    ['storage', 'Storage'],
  ]);
  expect(mockRequest).not.toHaveBeenCalled();
});
