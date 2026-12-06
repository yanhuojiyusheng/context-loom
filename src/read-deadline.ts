import { AsyncLocalStorage } from 'node:async_hooks';

export const defaultReadTimeoutMs = 10_000;
export const readScope = new AsyncLocalStorage<AbortSignal | undefined>();

/**
 * Background work owns its own stop controller; inheriting a caller's deadline would fail a
 * durable import after the page request that triggered it has already returned.
 */
export function withoutReadDeadline<T>(work: () => T): T {
  return readScope.run(undefined, work);
}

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
  expireRead(signal);
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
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
