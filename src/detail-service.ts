import { Worker } from 'node:worker_threads';
import type {
  DetailWorkerMessage,
  PiDetailJob,
  RecordDetailJob,
  RecordDetailResult,
} from './pi-detail-worker.ts';
import type { piHistoryThinking } from './pi-thinking.ts';
import type { decodeResponse } from './protocol.ts';
import { runRead } from './read-deadline.ts';
import { runtimeSiblingUrl } from './runtime-paths.ts';
import type { TokenEstimate } from './tokens.ts';

type CurrentTokenResult = { tokens: TokenEstimate; bytes: number };

export type PiDetailResult = { status: number; bytes: Uint8Array };
export type DecodedResponse = ReturnType<typeof decodeResponse>;

type TaskKind = 'pi' | 'record' | 'current' | 'thinking' | 'decode';

type Task = {
  id: number;
  kind: TaskKind;
  bytes: number;
  message: (id: number) => DetailWorkerMessage;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cancelled: boolean;
};

type Shared<T> = { promise: Promise<T>; cancel: () => void; waiters: number };

/** Distinct large projections waiting or running; further requests are told to retry. */
const maxPiJobs = 8;
const maxCurrentJobs = 8;
const maxThinkingJobs = 8;
const maxRecordJobs = 16;
const maxDecodeQueueBytes = 128 * 1024 * 1024;
const maxPiCacheEntries = 8;
const maxPiCacheBytes = 64 * 1024 * 1024;
const maxRecordCacheEntries = 64;
const busy = 'Historical details are busy; please retry';
const cancelled = 'Detail request cancelled';

export class DetailBusyError extends Error {
  constructor() {
    super(busy);
  }
}

export function isDetailBusyError(error: unknown): error is DetailBusyError {
  return error instanceof DetailBusyError || (error as Error | undefined)?.message === busy;
}

export function isDetailCancelled(error: unknown): boolean {
  return (error as Error | undefined)?.message === cancelled;
}

/**
 * One reusable worker computes history projections and request token estimates, so large JSON
 * does not run on the HTTP thread. Identical concurrent work is shared and finished results are
 * cached by content version under a memory bound; a queued job that all waiters cancelled is
 * skipped when its turn comes.
 */
export class DetailService {
  private worker: Worker | undefined;
  private retiring: Promise<unknown> | undefined;
  /** Dedicated worker for live proxy response decoding so UI work/cancellations never block it. */
  private decodeWorker: Worker | undefined;
  private decodeReady = false;
  private nextId = 0;
  private tasks: Task[] = [];
  private decodeTasks: Task[] = [];
  private decodeQueueBytes = 0;
  private piReservations = 0;
  private recordReservations = 0;
  private readonly active = new Map<number, Task>();
  private readonly decodeActive = new Map<number, Task>();
  private readonly piCache = new Map<string, PiDetailResult>();
  private piCacheBytes = 0;
  private readonly recordCache = new Map<string, RecordDetailResult>();
  private readonly piShared = new Map<string, Shared<PiDetailResult>>();
  private readonly recordShared = new Map<string, Shared<RecordDetailResult>>();
  private readonly thinkingShared = new Map<string, Shared<ReturnType<typeof piHistoryThinking>>>();
  // FIFO by session; estimates only, never a second copy of the current request body.
  private readonly currentCache = new Map<
    string,
    { key: string; tokens: TokenEstimate; bytes: number }
  >();
  private currentCacheBytes = 0;
  private readonly currentShared = new Map<string, Shared<TokenEstimate>>();
  private closed = false;

  constructor() {
    this.worker = this.spawn('ui');
  }

  private spawn(lane: 'ui' | 'decode'): Worker {
    const worker = new Worker(runtimeSiblingUrl('./pi-detail-worker', import.meta.url));
    // A background helper must never keep the process alive on its own.
    worker.unref();
    const activeMap = lane === 'decode' ? this.decodeActive : this.active;
    const pumpLane = () => (lane === 'decode' ? this.pumpDecode() : this.pump());
    worker.on(
      'message',
      (message: {
        ready?: boolean;
        id?: number;
        status?: number;
        bytes?: Uint8Array;
        record?: RecordDetailResult;
        current?: CurrentTokenResult;
        response?: DecodedResponse;
        thinking?: ReturnType<typeof piHistoryThinking>;
        error?: string;
      }) => {
        if (message.ready) {
          if (lane === 'decode' && this.decodeWorker === worker) this.decodeReady = true;
          return;
        }
        if (message.id === undefined) return;
        const task = activeMap.get(message.id);
        if (!task) return;
        activeMap.delete(message.id);
        if (lane === 'decode')
          this.decodeQueueBytes = Math.max(0, this.decodeQueueBytes - task.bytes);
        if (message.error !== undefined) task.reject(new Error(message.error));
        else
          task.resolve(
            message.current ?? message.record ?? message.response ?? message.thinking ?? message,
          );
        pumpLane();
      },
    );
    const fail = (error: Error) => {
      // Both error and exit can fire for one worker; a late exit must not reject its successor.
      if (lane === 'decode') {
        if (this.decodeWorker !== worker) return;
        this.decodeWorker = undefined;
        this.decodeReady = false;
      } else {
        if (this.worker !== worker) return;
        this.worker = undefined;
      }
      // Reject only the task(s) actively running when the worker crashed; queued jobs recover on
      // a fresh successor worker instead of cascading failures to unrelated requests.
      const crashed = [...activeMap.values()];
      activeMap.clear();
      for (const task of crashed) {
        if (lane === 'decode')
          this.decodeQueueBytes = Math.max(0, this.decodeQueueBytes - task.bytes);
        task.reject(error);
      }
      void worker.terminate();
      if (!this.closed) pumpLane();
    };
    worker.on('error', fail);
    worker.on('exit', (code) => {
      fail(new Error(`Detail worker exited without a result (code ${code})`));
    });
    return worker;
  }

  private pump(): void {
    if (this.closed || this.retiring) return;
    if (!this.tasks.length) return;
    if (!this.worker) this.worker = this.spawn('ui');
    const worker = this.worker;
    while (this.active.size === 0) {
      const task = this.tasks.shift();
      if (!task) return;
      if (task.cancelled) {
        task.reject(new Error(cancelled));
        continue;
      }
      this.active.set(task.id, task);
      try {
        worker.postMessage(task.message(task.id));
      } catch (error) {
        this.active.delete(task.id);
        task.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private pumpDecode(): void {
    if (this.closed || !this.decodeTasks.length) return;
    if (!this.decodeWorker) this.decodeWorker = this.spawn('decode');
    const worker = this.decodeWorker;
    while (this.decodeActive.size === 0) {
      const task = this.decodeTasks.shift();
      if (!task) return;
      this.decodeActive.set(task.id, task);
      try {
        worker.postMessage(task.message(task.id));
      } catch (error) {
        this.decodeActive.delete(task.id);
        this.decodeQueueBytes = Math.max(0, this.decodeQueueBytes - task.bytes);
        task.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private pendingJobs(kind: TaskKind): number {
    let count =
      (kind === 'pi' ? this.piReservations : kind === 'record' ? this.recordReservations : 0) +
      this.tasks.filter((task) => task.kind === kind && !task.cancelled).length;
    for (const task of this.active.values()) if (task.kind === kind) count++;
    return count;
  }

  /** Reserve projection capacity before reading storage, so a 503 costs nothing. */
  private reservePi(): (() => void) | undefined {
    if (this.pendingJobs('pi') >= maxPiJobs) return undefined;
    this.piReservations++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.piReservations--;
    };
  }

  private reserveRecord(): (() => void) | undefined {
    if (this.pendingJobs('record') >= maxRecordJobs) return undefined;
    this.recordReservations++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.recordReservations--;
    };
  }

  private submit<T>(
    message: (id: number) => DetailWorkerMessage,
    kind: TaskKind,
    reserved = false,
    bytes = 0,
  ): { promise: Promise<T>; cancel: () => void } {
    if (this.closed)
      return { promise: Promise.reject(new Error('Detail worker is closed')), cancel() {} };
    if (kind === 'decode') {
      if (this.decodeQueueBytes + bytes > maxDecodeQueueBytes && this.decodeTasks.length > 0) {
        return { promise: Promise.reject(new DetailBusyError()), cancel() {} };
      }
      let task!: Task;
      const promise = new Promise<T>((resolve, reject) => {
        task = {
          id: ++this.nextId,
          kind,
          bytes,
          message,
          resolve: (value) => resolve(value as T),
          reject,
          cancelled: false,
        };
      });
      this.decodeQueueBytes += bytes;
      this.decodeTasks.push(task);
      this.pumpDecode();
      return { promise, cancel() {} };
    }
    const limit =
      kind === 'pi'
        ? maxPiJobs
        : kind === 'record'
          ? maxRecordJobs
          : kind === 'current'
            ? maxCurrentJobs
            : maxThinkingJobs;
    if (!reserved && this.pendingJobs(kind) >= limit)
      return { promise: Promise.reject(new DetailBusyError()), cancel() {} };
    let task!: Task;
    const promise = new Promise<T>((resolve, reject) => {
      task = {
        id: ++this.nextId,
        kind,
        bytes,
        message,
        resolve: (value) => resolve(value as T),
        reject,
        cancelled: false,
      };
    });
    this.tasks.push(task);
    this.pump();
    return {
      promise,
      cancel: () => {
        task.cancelled = true;
        const index = this.tasks.indexOf(task);
        if (index >= 0) {
          this.tasks.splice(index, 1);
          task.reject(new Error(cancelled));
        } else if (this.active.delete(task.id)) {
          task.reject(new Error(cancelled));
          const worker = this.worker;
          this.worker = undefined;
          if (worker) {
            const previous = this.retiring;
            const done = Promise.allSettled([previous, worker.terminate()]);
            this.retiring = done;
            void done.finally(() => {
              if (this.retiring === done) this.retiring = undefined;
              this.pump();
            });
          } else {
            this.pump();
          }
        }
      },
    };
  }

  private share<T>(
    key: string,
    map: Map<string, Shared<T>>,
    start: () => { promise: Promise<T>; cancel: () => void },
  ): { promise: Promise<T>; cancel: () => void } {
    let entry = map.get(key);
    if (!entry) {
      const started = start();
      entry = { ...started, waiters: 0 };
      const created = entry;
      map.set(key, created);
      void created.promise
        .catch(() => {})
        .finally(() => {
          if (map.get(key) === created) map.delete(key);
        });
    }
    const shared = entry;
    shared.waiters++;
    let waiting = true;
    return {
      promise: shared.promise,
      cancel: () => {
        if (!waiting) return;
        waiting = false;
        shared.waiters--;
        if (shared.waiters <= 0) {
          if (map.get(key) === shared) map.delete(key);
          shared.cancel();
        }
      },
    };
  }

  /** Project a pi branch; `load` reads storage and runs only on a cache miss. */
  piDetail(key: string, load: (signal: AbortSignal) => Promise<PiDetailJob | null>) {
    const cached = this.piCache.get(key);
    if (cached) {
      // Keep a repeatedly opened history at the young end of the cache.
      this.piCache.delete(key);
      this.piCache.set(key, cached);
      return { promise: Promise.resolve(cached), cancel() {} };
    }
    return this.share(key, this.piShared, () => {
      const release = this.reservePi();
      if (!release) return { promise: Promise.reject(new DetailBusyError()), cancel() {} };
      let cancelJob = () => {};
      const controller = new AbortController();
      const promise = (async () => {
        try {
          const job = await runRead(controller.signal, () => load(controller.signal));
          controller.signal.throwIfAborted();
          if (!job)
            return {
              status: 404,
              bytes: new TextEncoder().encode('{"error":"Branch not found"}'),
            };
          // Transfer this reservation to the submitted task without counting it twice.
          release();
          const submitted = this.submit<PiDetailResult>(
            (id) => ({ id, kind: 'pi', job }),
            'pi',
            true,
          );
          cancelJob = submitted.cancel;
          const result = await submitted.promise;
          controller.signal.throwIfAborted();
          this.cachePiDetail(key, result);
          return result;
        } finally {
          release();
        }
      })();
      return {
        promise,
        cancel: () => {
          controller.abort(new Error(cancelled));
          release();
          cancelJob();
        },
      };
    });
  }

  private cachePiDetail(key: string, result: PiDetailResult): void {
    if (result.status !== 200) return;
    this.piCacheBytes -= this.piCache.get(key)?.bytes.byteLength ?? 0;
    this.piCache.delete(key);
    this.piCache.set(key, result);
    this.piCacheBytes += result.bytes.byteLength;
    while (this.piCache.size > maxPiCacheEntries || this.piCacheBytes > maxPiCacheBytes) {
      const oldest = this.piCache.keys().next();
      if (oldest.done) break;
      this.piCacheBytes -= this.piCache.get(oldest.value)?.bytes.byteLength ?? 0;
      this.piCache.delete(oldest.value);
    }
  }

  /** Token estimates for one captured request and its predecessor, keyed by content version.
   * `load` runs only on a cache miss, so a warm entry never re-reads the previous record. */
  recordDetail(key: string, load: (signal: AbortSignal) => Promise<RecordDetailJob>) {
    const cached = this.recordCache.get(key);
    if (cached) {
      this.recordCache.delete(key);
      this.recordCache.set(key, cached);
      return { promise: Promise.resolve(cached), cancel() {} };
    }
    return this.share(key, this.recordShared, () => {
      const release = this.reserveRecord();
      if (!release) return { promise: Promise.reject(new DetailBusyError()), cancel() {} };
      let cancelJob = () => {};
      const controller = new AbortController();
      const promise = (async () => {
        try {
          const job = await runRead(controller.signal, () => load(controller.signal));
          controller.signal.throwIfAborted();
          release();
          const submitted = this.submit<RecordDetailResult>(
            (id) => ({ id, kind: 'record', ...job }),
            'record',
            true,
          );
          cancelJob = submitted.cancel;
          const result = await submitted.promise;
          controller.signal.throwIfAborted();
          if (this.recordCache.size >= maxRecordCacheEntries) {
            const oldest = this.recordCache.keys().next();
            if (!oldest.done) this.recordCache.delete(oldest.value);
          }
          this.recordCache.set(key, result);
          return result;
        } finally {
          release();
        }
      })();
      return {
        promise,
        cancel: () => {
          controller.abort(new Error(cancelled));
          release();
          cancelJob();
        },
      };
    });
  }

  /** Shared/cancellable estimates, keeping at most three sessions under the existing byte bound. */
  currentTokens(key: string, request: unknown, backend: string | null, session = key) {
    const cached = this.currentCache.get(session);
    if (cached?.key === key) return { promise: Promise.resolve(cached.tokens), cancel() {} };
    return this.share(key, this.currentShared, () => {
      const task = this.submit<CurrentTokenResult>(
        (id) => ({ id, kind: 'current', request, backend }),
        'current',
      );
      let abandoned = false;
      return {
        cancel: () => {
          abandoned = true;
          task.cancel();
        },
        promise: task.promise.then((result) => {
          if (abandoned) return result.tokens;
          const previous = this.currentCache.get(session);
          this.currentCacheBytes -= previous?.bytes ?? 0;
          if (result.bytes > maxPiCacheBytes) this.currentCache.delete(session);
          else {
            this.currentCache.set(session, { key, tokens: result.tokens, bytes: result.bytes });
            this.currentCacheBytes += result.bytes;
          }
          while (this.currentCache.size > 3 || this.currentCacheBytes > maxPiCacheBytes) {
            const oldest = this.currentCache.entries().next().value;
            if (!oldest) break;
            this.currentCache.delete(oldest[0]);
            this.currentCacheBytes -= oldest[1].bytes;
          }
          return result.tokens;
        }),
      };
    });
  }

  /** Recover readable thinking from stored history under its own capacity limit. */
  historyThinking(rows: PiDetailJob['rows'], branchId: string | null, key?: string) {
    const start = () =>
      this.submit<ReturnType<typeof piHistoryThinking>>(
        (id) => ({ id, kind: 'thinking', rows, branchId }),
        'thinking',
      );
    return key ? this.share(key, this.thinkingShared, start) : start();
  }

  /** Start the dedicated decode worker ahead of the first proxy response. */
  warmDecode(): void {
    if (this.closed || this.decodeWorker) return;
    this.decodeWorker = this.spawn('decode');
  }

  /** Whether the dedicated decode worker has finished booting and is ready for messages. */
  isDecodeReady(): boolean {
    return !this.closed && this.decodeWorker !== undefined && this.decodeReady;
  }

  /** Reconstruct a response off the HTTP thread on a dedicated decode worker. */
  decode(raw: string, streaming: boolean): Promise<DecodedResponse> {
    return this.submit<DecodedResponse>(
      (id) => ({ id, kind: 'decode', raw, streaming }),
      'decode',
      false,
      Buffer.byteLength(raw, 'utf8'),
    ).promise;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.piShared.values()) entry.cancel();
    for (const entry of this.recordShared.values()) entry.cancel();
    for (const entry of this.currentShared.values()) entry.cancel();
    for (const entry of this.thinkingShared.values()) entry.cancel();
    const worker = this.worker;
    const decodeWorker = this.decodeWorker;
    this.worker = undefined;
    this.decodeWorker = undefined;
    this.decodeReady = false;
    this.decodeQueueBytes = 0;
    const tasks = [
      ...this.decodeTasks.splice(0),
      ...this.decodeActive.values(),
      ...this.tasks.splice(0),
      ...this.active.values(),
    ];
    this.active.clear();
    this.decodeActive.clear();
    for (const task of tasks) task.reject(new Error('Detail worker is closed'));
    await Promise.allSettled([this.retiring, worker?.terminate(), decodeWorker?.terminate()]);
  }
}
