import type { Completion, CreateRecord } from './storage.ts';
import { isTransientStorageError } from './storage-errors.ts';

export type WriteResult =
  | { ok: true }
  | { ok: false; reason: 'full' | 'closed' | 'failed' | 'dependency' | 'timeout'; error?: unknown };
export type WriteTicket = { accepted: boolean; done: Promise<WriteResult> };
export type RequestTicket = WriteTicket & { complete: (completion: Completion) => WriteTicket };
export type QueueStorage = {
  create: (input: CreateRecord, budgetMs?: number) => void | Promise<void>;
  complete: (id: string, completion: Completion, budgetMs?: number) => void | Promise<void>;
};
export type WriteQueueOptions = {
  maxBytes?: number;
  maxItems?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  /** Upper bound for one retry pause; a retry never sleeps past the job's own deadline. */
  maxRetryDelayMs?: number;
  /** Per accepted job, counted from enqueue: queueing, dependency wait and busy retries. */
  deadlineMs?: number;
};
/** Counters that describe what actually reached storage; nothing here is optimistic. */
export type WriteQueueStats = {
  pending: number;
  pendingBytes: number;
  accepted: number;
  succeeded: number;
  failed: number;
  timedOut: number;
  dependencyFailed: number;
  rejectedFull: number;
  retrying: number;
};
type Job = {
  bytes: number;
  run: () => Promise<WriteResult>;
  resolve: (result: WriteResult) => void;
  deadline: number;
};
const success: WriteResult = { ok: true };
export const defaultWriteQueueLimits = { maxBytes: 256 * 1024 * 1024, maxItems: 1024 } as const;

/** Bounded FIFO. Size is UTF-8 JSON bytes, including the active job. */
export class WriteQueue {
  private readonly maxBytes: number;
  private readonly maxItems: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly deadlineMs: number;
  private jobs: Job[] = [];
  private running = false;
  private closed = false;
  private timedOut = false;
  private idleWaiters: (() => void)[] = [];
  private count = 0;
  private bytes = 0;
  private readonly counters = {
    accepted: 0,
    succeeded: 0,
    failed: 0,
    timedOut: 0,
    dependencyFailed: 0,
    rejectedFull: 0,
    retrying: 0,
  };

  private readonly storage: QueueStorage;

  constructor(storage: QueueStorage, options: WriteQueueOptions = {}) {
    this.storage = storage;
    this.maxBytes = options.maxBytes ?? defaultWriteQueueLimits.maxBytes;
    this.maxItems = options.maxItems ?? defaultWriteQueueLimits.maxItems;
    // The deadline is the default retry bound; an explicit attempt cap remains available.
    this.maxAttempts = options.maxAttempts ?? Number.MAX_SAFE_INTEGER;
    this.retryDelayMs = options.retryDelayMs ?? 100;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 1000;
    this.deadlineMs = options.deadlineMs ?? 30_000;
    for (const [name, value, min] of [
      ['maxBytes', this.maxBytes, 0],
      ['maxItems', this.maxItems, 0],
      ['maxAttempts', this.maxAttempts, 1],
      ['retryDelayMs', this.retryDelayMs, 0],
      ['maxRetryDelayMs', this.maxRetryDelayMs, 0],
      ['deadlineMs', this.deadlineMs, 0],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`Invalid ${name}`);
    }
  }

  get pending() {
    return { items: this.count, bytes: this.bytes };
  }

  get stats(): WriteQueueStats {
    return {
      pending: this.count,
      pendingBytes: this.bytes,
      ...this.counters,
    };
  }

  private rejected(reason: 'full' | 'closed'): WriteTicket {
    if (reason === 'full') this.counters.rejectedFull++;
    return { accepted: false, done: Promise.resolve({ ok: false, reason }) };
  }

  private enqueue<T>(
    value: T,
    operation: (snapshot: T, budgetMs: number) => void | Promise<void>,
    dependency?: Promise<WriteResult>,
  ): WriteTicket {
    if (this.closed) return this.rejected('closed');
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError('Write payload must be JSON serializable');
    const bytes = Buffer.byteLength(json);
    if (this.count >= this.maxItems || bytes > this.maxBytes - this.bytes)
      return this.rejected('full');
    const snapshot = JSON.parse(json) as T;
    const deadline = performance.now() + this.deadlineMs;
    this.count++;
    this.bytes += bytes;
    this.counters.accepted++;
    let resolve!: (result: WriteResult) => void;
    const done = new Promise<WriteResult>((r) => {
      resolve = r;
    });
    this.jobs.push({
      bytes,
      resolve,
      deadline,
      run: () => this.execute(operation, snapshot, deadline, dependency),
    });
    // Defer actual I/O until the caller has returned to the event loop.
    queueMicrotask(() => {
      void this.pump();
    });
    return { accepted: true, done };
  }

  complete(id: string, completion: Completion): WriteTicket {
    return this.enqueue(completion, (snapshot, budgetMs) =>
      this.storage.complete(id, snapshot, budgetMs),
    );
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
    const ticket = this.enqueue(value, (snapshot, budgetMs) =>
      this.storage.create(snapshot, budgetMs),
    );
    return {
      ...ticket,
      complete: (completion) => {
        // A rejected request can never have a stored completion.
        if (!ticket.accepted) {
          this.counters.dependencyFailed++;
          return { accepted: false, done: Promise.resolve({ ok: false, reason: 'dependency' }) };
        }
        return this.enqueue(
          completion,
          (snapshot, budgetMs) => this.storage.complete(id, snapshot, budgetMs),
          ticket.done,
        );
      },
    };
  }

  /**
   * The budget starts when the job is accepted and covers queueing, dependency wait and retries.
   * The remaining budget bounds SQLite's own lock wait. A started operation is never abandoned:
   * its result decides, because a write that already committed must not be reported as lost.
   */
  private async execute<T>(
    operation: (snapshot: T, budgetMs: number) => void | Promise<void>,
    snapshot: T,
    deadline: number,
    dependency?: Promise<WriteResult>,
  ): Promise<WriteResult> {
    if (dependency && !(await dependency).ok) {
      this.counters.dependencyFailed++;
      return { ok: false, reason: 'dependency' };
    }
    for (let attempt = 1; ; attempt++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return this.timedOutResult();
      try {
        await operation(snapshot, remaining);
        this.counters.succeeded++;
        return success;
      } catch (error) {
        if ((error as Error)?.name === 'StorageDeadlineError') return this.timedOutResult();
        // Only a rolled-back BUSY/LOCKED transaction is worth repeating; anything else would
        // either fail the same way again or hide a real problem behind retry latency.
        if (!isTransientStorageError(error) || attempt >= this.maxAttempts) {
          this.counters.failed++;
          return { ok: false, reason: 'failed', error };
        }
        const left = deadline - performance.now();
        if (left <= 0) return this.timedOutResult();
        const pause = Math.min(this.retryDelayMs * 2 ** (attempt - 1), this.maxRetryDelayMs, left);
        this.counters.retrying++;
        try {
          if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
        } finally {
          this.counters.retrying--;
        }
      }
    }
  }

  private timedOutResult(): WriteResult {
    this.counters.timedOut++;
    return { ok: false, reason: 'timeout' };
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    while (this.jobs.length) {
      const job = this.jobs.shift();
      if (!job) break;
      let result: WriteResult;
      try {
        result = this.timedOut ? this.timedOutResult() : await job.run();
      } catch (error) {
        this.counters.failed++;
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
        this.counters.timedOut++;
        job.resolve({ ok: false, reason: 'timeout' });
      }
    }
    return result;
  }
}
