import { type Mock, vi } from 'bun:test';
export type AnyMock = ReturnType<typeof vi.fn>;
export function mocked<T extends (...args: never[]) => unknown>(fn: T) {
  return fn as T & Mock<T>;
}
