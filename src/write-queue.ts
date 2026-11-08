import type { Completion, CreateRecord } from './storage.ts';

export type WriteResult =
  | { ok: true }
  | { ok: false; reason: 'full' | 'closed' | 'failed' | 'dependency' | 'timeout'; error?: unknown };
export type WriteTicket = { accepted: boolean; done: Promise<WriteResult> };
export type RequestTicket = WriteTicket & { complete: (completion: Completion) => WriteTicket };
export type QueueStorage = {
  create: (input: CreateRecord) => void | Promise<void>;
  complete: (id: string, completion: Completion) => void | Promise<void>;
};
export type WriteQueueOptions = {
  maxBytes?: number;
  maxItems?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
};
type Job = {
  bytes: number;
  run: () => Promise<WriteResult>;
  resolve: (result: WriteResult) => void;
};
const success: WriteResult = { ok: true };

/** Bounded FIFO. Size is UTF-8 JSON bytes, including the active job. */
export class WriteQueue {
  private readonly maxBytes: number;
  private readonly maxItems: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private jobs: Job[] = [];
  private running = false;
  private closed = false;
  private timedOut = false;
  private idleWaiters: (() => void)[] = [];
  private count = 0;
  private bytes = 0;

  private readonly storage: QueueStorage;

  constructor(storage: QueueStorage, options: WriteQueueOptions = {}) {
    this.storage = storage;
    this.maxBytes = options.maxBytes ?? 128 * 1024 * 1024;
    this.maxItems = options.maxItems ?? 100;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 100;
    for (const [name, value, min] of [
      ['maxBytes', this.maxBytes, 0],
      ['maxItems', this.maxItems, 0],
      ['maxAttempts', this.maxAttempts, 1],
      ['retryDelayMs', this.retryDelayMs, 0],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`Invalid ${name}`);
    }
  }

  get pending() {
    return { items: this.count, bytes: this.bytes };
  }

  private rejected(reason: 'full' | 'closed' | 'dependency'): WriteTicket {
    return { accepted: false, done: Promise.resolve({ ok: false, reason }) };
  }

  private enqueue<T>(
    value: T,
    operation: (snapshot: T) => void | Promise<void>,
    dependency?: Promise<WriteResult>,
  ): WriteTicket {
    if (this.closed) return this.rejected('closed');
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError('Write payload must be JSON serializable');
    const bytes = Buffer.byteLength(json);
    if (this.count >= this.maxItems || bytes > this.maxBytes - this.bytes)
      return this.rejected('full');
    const snapshot = JSON.parse(json) as T;
    this.count++;
    this.bytes += bytes;
    let resolve!: (result: WriteResult) => void;
    const done = new Promise<WriteResult>((r) => {
      resolve = r;
    });
    this.jobs.push({
      bytes,
      resolve,
      run: async () => {
        if (dependency && !(await dependency).ok) return { ok: false, reason: 'dependency' };
        for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
          if (this.timedOut) return { ok: false, reason: 'timeout' };
          try {
            await operation(snapshot);
            return success;
          } catch (error) {
            if (attempt === this.maxAttempts) return { ok: false, reason: 'failed', error };
            if (this.retryDelayMs) await new Promise((r) => setTimeout(r, this.retryDelayMs));
          }
        }
        return { ok: false, reason: 'failed' };
      },
    });
    // Defer actual I/O until the caller has returned to the event loop.
    queueMicrotask(() => {
      void this.pump();
    });
    return { accepted: true, done };
  }

  complete(id: string, completion: Completion): WriteTicket {
    return this.enqueue(completion, (snapshot) => this.storage.complete(id, snapshot));
  }

  create(input: CreateRecord): RequestTicket {
    const id = input.id;
    // Storage falls back to `request` when `forwardedRequest` is absent, so an unchanged
    // request does not need to be serialized twice in the queued snapshot.
    let value = input;
    if (input.forwardedRequest === input.request) {
      const { forwardedRequest: _same, ...rest } = input;
      value = rest;
    }
    const ticket = this.enqueue(value, (snapshot) => this.storage.create(snapshot));
    return {
      ...ticket,
      complete: (completion) => {
        if (!ticket.accepted) return this.rejected('dependency');
        return this.enqueue(
          completion,
          (snapshot) => this.storage.complete(id, snapshot),
          ticket.done,
        );
      },
    };
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    while (this.jobs.length) {
      const job = this.jobs.shift();
      if (!job) break;
      let result: WriteResult;
      try {
        result = this.timedOut ? { ok: false, reason: 'timeout' } : await job.run();
      } catch (error) {
        result = { ok: false, reason: 'failed', error };
      }
      this.count--;
      this.bytes -= job.bytes;
      job.resolve(result);
    }
    this.running = false;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  /** Reject new jobs and drain. Returns false at the deadline; in-flight I/O cannot be cancelled. */
  async close(timeoutMs = 60_000): Promise<boolean> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)
      throw new RangeError('Invalid timeoutMs');
    this.closed = true;
    if (this.timedOut) return false;
    if (!this.count) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drained = new Promise<boolean>((resolve) => {
      this.idleWaiters.push(() => resolve(true));
    });
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const result = await Promise.race([drained, timeout]);
    if (timer) clearTimeout(timer);
    if (!result) {
      this.timedOut = true;
      for (const job of this.jobs.splice(0)) {
        this.count--;
        this.bytes -= job.bytes;
        job.resolve({ ok: false, reason: 'timeout' });
      }
    }
    return result;
  }
}
