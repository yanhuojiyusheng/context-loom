import type { Completion, CreateRecord, QueuedRecordWrite } from './storage.ts';
import { isDispatchedDeadlineError, isTransientStorageError } from './storage-errors.ts';

/** A rejected payload carries the limit that actually stopped it and the state at that moment. */
export type QueueFull = {
  ok: false;
  reason: 'full';
  limit: 'items' | 'bytes';
  pendingItems: number;
  pendingBytes: number;
  limitItems: number;
  limitBytes: number;
  /** UTF-8 bytes of the rejected payload; unrelated to the HTTP request size. */
  writeBytes: number;
};
export type WriteResult =
  | { ok: true }
  | QueueFull
  | { ok: false; reason: 'closed' | 'failed' | 'dependency' | 'timeout'; error?: unknown };
export type WriteTicket = { accepted: boolean; done: Promise<WriteResult> };
export type RequestTicket = WriteTicket & { complete: (completion: Completion) => WriteTicket };
export type QueueStorage = {
  create: (input: CreateRecord, budgetMs?: number) => void | Promise<void>;
  complete: (id: string, completion: Completion, budgetMs?: number) => void | Promise<void>;
  writeRecordBatch?: (writes: readonly QueuedRecordWrite[], budgetMs: number) => Promise<void>;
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
  method: QueuedRecordWrite['method'];
  bytes: number;
  resolve: (result: WriteResult) => void;
  deadline: number;
  attempts: number;
  materialize: () => QueuedRecordWrite;
  dependency: Promise<WriteResult> | undefined;
};
const maxBatchItems = 32;
const maxBatchBytes = 8 * 1024 * 1024;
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
  private retryWake: (() => void) | undefined;
  private idleWaiters: ((drained: boolean) => void)[] = [];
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
  /** Create results dispatched with unknown outcome; only these may run a guarded completion. */
  private readonly unknownCreateResults = new WeakSet<WriteResult>();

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

  private rejected(result: WriteResult & { ok: false }): WriteTicket {
    if (result.reason === 'full') this.counters.rejectedFull++;
    return { accepted: false, done: Promise.resolve(result) };
  }

  private full(limit: 'items' | 'bytes', writeBytes: number): QueueFull {
    return {
      ok: false,
      reason: 'full',
      limit,
      pendingItems: this.count,
      pendingBytes: this.bytes,
      limitItems: this.maxItems,
      limitBytes: this.maxBytes,
      writeBytes,
    };
  }

  private enqueue<T>(
    method: QueuedRecordWrite['method'],
    value: T,
    prepare: (snapshot: T) => QueuedRecordWrite,
    dependency?: Promise<WriteResult>,
  ): WriteTicket {
    if (this.closed) return this.rejected({ ok: false, reason: 'closed' });
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError('Write payload must be JSON serializable');
    const bytes = Buffer.byteLength(json);
    // Items are checked first: when both limits are hit, the count is the reported cause.
    if (this.count >= this.maxItems) return this.rejected(this.full('items', bytes));
    if (bytes > this.maxBytes - this.bytes) return this.rejected(this.full('bytes', bytes));
    // Keep only the compact JSON string while queued; parse lazily on dispatch so V8 heap
    // stays proportional to `bytes` and the proxy path skips synchronous JSON.parse().
    const materialize = () => prepare(JSON.parse(json) as T);
    const deadline = performance.now() + this.deadlineMs;
    this.count++;
    this.bytes += bytes;
    this.counters.accepted++;
    let resolve!: (result: WriteResult) => void;
    const done = new Promise<WriteResult>((r) => {
      resolve = r;
    });
    this.jobs.push({
      method,
      bytes,
      resolve,
      deadline,
      attempts: 0,
      materialize,
      dependency,
    });
    // Defer actual I/O until the caller has returned to the event loop.
    queueMicrotask(() => {
      void this.pump();
    });
    return { accepted: true, done };
  }

  private compactCompletion(completion: Completion): Completion {
    // Storage falls back to `response.raw` when `rawResponse` is omitted, so an identical
    // raw stream copy does not need to be serialized twice in the queued snapshot.
    if (
      completion.response !== null &&
      typeof completion.response === 'object' &&
      !Array.isArray(completion.response) &&
      typeof completion.rawResponse === 'string' &&
      (completion.response as Record<string, unknown>).raw === completion.rawResponse
    ) {
      const { rawResponse: _same, ...rest } = completion;
      return rest;
    }
    return completion;
  }

  complete(id: string, completion: Completion): WriteTicket {
    return this.enqueue('complete', this.compactCompletion(completion), (input) => ({
      method: 'complete',
      id,
      input,
    }));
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
    const ticket = this.enqueue('create', value, (input) => ({ method: 'create', input }));
    return {
      ...ticket,
      complete: (completion) => {
        // A rejected request can never have a stored completion.
        if (!ticket.accepted) {
          this.counters.dependencyFailed++;
          return { accepted: false, done: Promise.resolve({ ok: false, reason: 'dependency' }) };
        }
        return this.enqueue(
          'complete',
          this.compactCompletion(completion),
          (input) => ({ method: 'complete', id, input }),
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
  private async execute(job: Job): Promise<WriteResult> {
    if (!(await this.dependencyAllowsWrite(job))) {
      this.counters.dependencyFailed++;
      return { ok: false, reason: 'dependency' };
    }
    const write = job.materialize();
    for (;;) {
      if (this.timedOut) return this.timedOutResult();
      const remaining = job.deadline - performance.now();
      if (remaining <= 0) return this.timedOutResult();
      job.attempts++;
      try {
        if (write.method === 'create') await this.storage.create(write.input, remaining);
        else await this.storage.complete(write.id, write.input, remaining);
        this.counters.succeeded++;
        return success;
      } catch (error) {
        if (this.timedOut || (error as Error)?.name === 'StorageDeadlineError') {
          const result = this.timedOutResult();
          if (write.method === 'create' && isDispatchedDeadlineError(error))
            this.unknownCreateResults.add(result);
          return result;
        }
        // Only a rolled-back BUSY/LOCKED transaction is worth repeating; anything else would
        // either fail the same way again or hide a real problem behind retry latency.
        if (!isTransientStorageError(error) || job.attempts >= this.maxAttempts) {
          this.counters.failed++;
          return { ok: false, reason: 'failed', error };
        }
        const left = job.deadline - performance.now();
        if (left <= 0 || this.timedOut) return this.timedOutResult();
        const pause = Math.min(
          this.retryDelayMs * 2 ** (job.attempts - 1),
          this.maxRetryDelayMs,
          left,
        );
        this.counters.retrying++;
        try {
          if (pause > 0) await this.sleepRetry(pause);
        } finally {
          this.counters.retrying--;
        }
      }
    }
  }

  private sleepRetry(ms: number): Promise<void> {
    if (this.timedOut) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.retryWake === finish) this.retryWake = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.retryWake = finish;
    });
  }

  private timedOutResult(): WriteResult {
    this.counters.timedOut++;
    return { ok: false, reason: 'timeout' };
  }

  /** Only a create explicitly dispatched with an unknown result may still run its completion. */
  private async dependencyAllowsWrite(job: Job): Promise<boolean> {
    if (!job.dependency) return true;
    const result = await job.dependency;
    return result.ok || this.unknownCreateResults.has(result);
  }

  private finish(job: Job, result: WriteResult): void {
    this.count--;
    this.bytes -= job.bytes;
    job.resolve(result);
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    while (this.jobs.length) {
      const first = this.jobs.shift();
      if (!first) break;
      const batch = [first];
      let bytes = first.bytes;
      if (this.storage.writeRecordBatch) {
        const now = performance.now();
        // A near-expired head would give the batch a tiny shared budget and risk dropping
        // every job in it after dispatch; run it alone instead.
        if (first.deadline - now >= 250) {
          // Completion dependencies belong to earlier create batches.
          for (const job of this.jobs) {
            if (
              batch.length >= maxBatchItems ||
              bytes + job.bytes > maxBatchBytes ||
              job.method !== first.method ||
              job.deadline - now < 250
            )
              break;
            batch.push(job);
            bytes += job.bytes;
          }
        }
      }
      const remaining = batch.length > 1 ? await this.runBatch(batch) : batch;
      for (const job of remaining) {
        let result: WriteResult;
        try {
          result = this.timedOut ? this.timedOutResult() : await this.execute(job);
        } catch (error) {
          this.counters.failed++;
          result = { ok: false, reason: 'failed', error };
        }
        this.finish(job, result);
      }
    }
    this.running = false;
    for (const resolve of this.idleWaiters.splice(0)) resolve(!this.timedOut);
  }

  private async runBatch(batch: Job[]): Promise<Job[]> {
    this.jobs.splice(0, batch.length - 1);
    const writes: Job[] = [];
    for (const job of batch) {
      if (!(await this.dependencyAllowsWrite(job))) {
        this.counters.dependencyFailed++;
        this.finish(job, { ok: false, reason: 'dependency' });
      } else if (job.deadline <= performance.now() || this.timedOut) {
        this.finish(job, this.timedOutResult());
      } else {
        writes.push(job);
      }
    }
    if (writes.length < 2) return writes;
    const materialized = writes.map((job) => job.materialize());
    for (;;) {
      if (this.timedOut) break;
      const budget = Math.min(...writes.map((job) => job.deadline)) - performance.now();
      if (budget <= 0 || !this.storage.writeRecordBatch) break;
      for (const job of writes) job.attempts++;
      try {
        await this.storage.writeRecordBatch(materialized, budget);
        this.counters.succeeded += writes.length;
        for (const job of writes) this.finish(job, success);
        return [];
      } catch (error) {
        if ((error as Error)?.name === 'StorageDeadlineError') {
          if (isDispatchedDeadlineError(error)) {
            // The batch may have timed out after dispatch; do not replay it individually and
            // risk duplicate inserts or partial dependency failures. Each create keeps its ID
            // eligible for a guarded completion that only succeeds if its row actually committed.
            for (const job of writes) {
              const result = this.timedOutResult();
              if (job.method === 'create') this.unknownCreateResults.add(result);
              this.finish(job, result);
            }
            return [];
          }
          // Expired before dispatch: nothing reached storage, so each job keeps its own budget.
          break;
        }
        // A rolled-back batch may still fail on just one row; retry individually so the others
        // commit, while a shared BUSY/LOCKED retry keeps the job's own attempt budget.
        if (!isTransientStorageError(error)) break;
        const exhausted = writes.filter((job) => job.attempts >= this.maxAttempts);
        if (exhausted.length) {
          for (const job of exhausted) {
            this.counters.failed++;
            this.finish(job, { ok: false, reason: 'failed', error });
          }
          const remaining = writes.filter((job) => job.attempts < this.maxAttempts);
          writes.length = 0;
          writes.push(...remaining);
          break;
        }
        const left = Math.min(...writes.map((job) => job.deadline)) - performance.now();
        if (left <= 0 || this.timedOut) break;
        const attempts = Math.max(...writes.map((job) => job.attempts));
        const pause = Math.min(this.retryDelayMs * 2 ** (attempts - 1), this.maxRetryDelayMs, left);
        this.counters.retrying++;
        try {
          if (pause > 0) await this.sleepRetry(pause);
        } finally {
          this.counters.retrying--;
        }
      }
    }
    return writes;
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
      this.idleWaiters.push(resolve);
    });
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const result = await Promise.race([drained, timeout]);
    if (timer) clearTimeout(timer);
    if (!result) {
      this.timedOut = true;
      this.retryWake?.();
      for (const job of this.jobs.splice(0)) {
        this.finish(job, this.timedOutResult());
      }
    }
    return result;
  }
}
