/** How long a turn waits for the sources and the status before it goes on with what is there. */
export const TURN_WAIT_MS = 3000;

/** For a read of the backend that asks the model servers: longer than the backend waits for them. */
export const BACKEND_LIMIT_MS = 20_000;

/** Rejects when `work` takes longer. The work itself goes on. */
export function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('there was no answer in time')), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
