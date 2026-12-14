import { afterEach } from 'bun:test';
const restore = new Set<() => void>();
afterEach(() => {
  for (const undo of [...restore].reverse()) {
    undo();
  }
});
export function mockSize(
  key: 'clientWidth' | 'scrollHeight' | 'clientHeight' | 'offsetHeight' | 'offsetWidth',
  get: () => number
) {
  const target = HTMLElement.prototype;
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, get });
  function mockRestore() {
    if (previous) {
      Object.defineProperty(target, key, previous);
    } else {
      Reflect.deleteProperty(target, key);
    }
    restore.delete(mockRestore);
  }
  restore.add(mockRestore);
  return {
    mockRestore,
    mockReturnValue(value: number) {
      Object.defineProperty(target, key, { configurable: true, value });
    },
  };
}
