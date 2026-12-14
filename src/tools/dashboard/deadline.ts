import { ToolFailure } from '../query';

const DEADLINE_MS = 60_000;

/**
 * Ends `run` when the caller aborts or after the deadline: the signal that `run` gets is aborted, and the promise
 * rejects at once with the reason of `signal` or with what `late` gives. A read can resolve in `late` with what it has.
 */
export async function withDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  late: () => T | ToolFailure,
  ms = DEADLINE_MS
): Promise<T> {
  if (signal.aborted) {
    throw signal.reason;
  }
  const controller = new AbortController();
  let stop = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<T>((resolve, reject) => {
    stop = () => {
      reject(signal.reason);
      controller.abort(signal.reason);
    };
    signal.addEventListener('abort', stop);
    timer = setTimeout(() => {
      const result = late();
      if (result instanceof ToolFailure) {
        reject(result);
      } else {
        resolve(result);
      }
      controller.abort(result);
    }, ms);
  });
  try {
    return await Promise.race([ended, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const DEADLINE_TEXT = `No answer within ${DEADLINE_MS / 1000} s.`;
