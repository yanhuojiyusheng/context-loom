import { AsyncLocalStorage } from 'node:async_hooks';

export const defaultReadTimeoutMs = 10_000;
export const readScope = new AsyncLocalStorage<AbortSignal>();
const deadlines = new WeakMap<AbortSignal, { time: number; abort: () => void }>();

export class ReadDeadlineError extends Error {
  constructor() {
    super('Read deadline expired. Please retry.');
    this.name = 'ReadDeadlineError';
  }
}

/** An unrelated read was interrupted when another caller's cancellation retired the worker. */
export class ReadWorkerRetiredError extends Error {
  constructor() {
    super('Shared read worker was retired. Please retry.');
    this.name = 'ReadWorkerRetiredError';
  }
}

function expireRead(signal: AbortSignal) {
  const deadline = deadlines.get(signal);
  if (!signal.aborted && deadline && performance.now() >= deadline.time) deadline.abort();
}

export function checkReadDeadline(): void {
  const signal = readScope.getStore();
  if (!signal) return;
  expireRead(signal);
  signal.throwIfAborted();
}

export function waitForRead<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    expireRead(signal);
    if (signal.aborted) abort();
    void promise.then(
      (value) => {
        cleanup();
        expireRead(signal);
        if (signal.aborted) abort();
        else resolve(value);
      },
      (error) => {
        cleanup();
        expireRead(signal);
        reject(signal.aborted ? signal.reason : error);
      },
    );
  });
}

export async function runRead<T>(
  cancellation: AbortSignal,
  work: () => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  cancellation.throwIfAborted();
  if (timeoutMs === undefined) return waitForRead(readScope.run(cancellation, work), cancellation);

  const controller = new AbortController();
  const signal = AbortSignal.any([cancellation, controller.signal]);
  const abort = () => controller.abort(new ReadDeadlineError());
  // An elapsed-time check also catches synchronous work that delays Node's timer callback.
  deadlines.set(signal, { time: performance.now() + timeoutMs, abort });
  const timer = setTimeout(abort, timeoutMs).unref();
  try {
    return await waitForRead(readScope.run(signal, work), signal);
  } catch (error) {
    expireRead(signal);
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(timer);
  }
}
