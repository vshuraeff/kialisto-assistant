import { ChatTurnAccumulator, type ChatRequest, type ChatTurn, type ErrorBody, type StreamEvent } from '../contracts';

/** Sends one request to the model. It reports a failure as an `error` event and ends early when aborted. */
export type ChatTransport = (
  request: ChatRequest,
  signal: AbortSignal,
  fixedPromptTokens?: number,
  usage?: { purpose: 'chat' | 'summary'; conversation: string }
) => AsyncIterable<StreamEvent>;

/** Ends a turn with an error that the user sees. */
export class RequestFailure extends Error {
  constructor(readonly body: ErrorBody) {
    super(body.message);
    this.name = 'RequestFailure';
  }
}

export interface ModelAnswer extends ChatTurn {
  /** A part of the stream was not readable, so text or a part of a call can be missing. */
  damaged: boolean;
}

/** Reads one answer to its end. `onProgress` gets the answer so far. */
export async function readAnswer(
  events: AsyncIterable<StreamEvent>,
  signal: AbortSignal,
  idPrefix: string,
  onProgress: (answer: ChatTurn) => void
): Promise<ModelAnswer> {
  const accumulator = new ChatTurnAccumulator(idPrefix);
  const iterator = events[Symbol.asyncIterator]();
  let damaged = false;
  let done = false;
  try {
    while (!done) {
      const next = await untilAborted(iterator.next(), signal);
      if (next.done) {
        break;
      }
      const event = next.value;
      switch (event.type) {
        case 'chunk':
          accumulator.add(event.chunk);
          onProgress(accumulator.snapshot());
          break;
        case 'malformed':
          damaged = true;
          break;
        case 'error':
          throw new RequestFailure(event.error);
        case 'done':
          done = true;
      }
    }
  } finally {
    // not awaited, because a source that ignores the signal would hold up the end of the turn
    iterator.return?.().catch(() => undefined);
  }
  const answer = accumulator.snapshot();
  if (!done && answer.finishReason === null) {
    throw new RequestFailure({ code: 'upstream_error', message: 'The answer of the model was cut off' });
  }
  return { ...answer, damaged };
}

/** Rejects as soon as the signal is aborted, also when `work` never ends. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      abort();
    }
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
