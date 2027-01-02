import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { type DynamicPriceCatalog, setDynamicPriceCatalog } from './cost.ts';
import {
  ReadDeadlineError,
  ReadWorkerRetiredError,
  readScope,
  waitForRead,
} from './read-deadline.ts';
import { runtimeSiblingUrl } from './runtime-paths.ts';
import type {
  CheckpointState,
  Completion,
  CreateRecord,
  PiHistoryBackfill,
  PiReplayOutcome,
  QueuedRecordWrite,
  Storage,
  StorageMaintenance,
} from './storage.ts';
import {
  isDispatchedDeadlineError,
  SessionCostHistoryChangedError,
  StorageDeadlineError,
  type StorageErrorInfo,
  storageError,
} from './storage-errors.ts';

export type StoragePriority = 'live' | 'payload' | 'interactive' | 'background' | 'overview';
export interface SlowStorageJob {
  method: string;
  priority: StoragePriority;
  elapsedMs: number;
  outcome: 'complete' | 'failed' | 'timeout';
}
/** Default threshold (ms) above which a writer worker job is reported as slow. */
export const defaultSlowStorageJobMs = 5_000;
/** Extra time after a job's budget before a silent worker is terminated and restarted. */
const workerWatchdogGraceMs = 1000;
type Job = {
  id: number;
  method: string;
  priority: StoragePriority;
  args: unknown[];
  /** 入队时刻与预算：单个 worker 一次只跑一个任务，排队时间必须从预算里扣除。 */
  budget?: { ms: number; at: number };
};

export class AsyncStorage {
  private worker!: Worker;
  private readonly path: string;
  private readonly readOnly: boolean;
  private readonly maxReaders: number;
  private readonly readers: AsyncStorage[] = [];
  private readonly retiringReaders = new Set<Promise<number>>();
  /** @internal First active read-only worker slot (for diagnostics/tests). */
  get reader(): AsyncStorage | undefined {
    return this.readers[0];
  }
  /** Serialized background home-index rebuilds on their own connection. */
  private homePending: Promise<void> | undefined;
  private homeWorker: Worker | undefined;
  private readonly terminatingHomeWorkers = new Set<Promise<number>>();
  private readonly retiringWriters = new Set<Promise<number>>();
  private fail!: (error: Error, retired?: Promise<number>) => void;
  private workerGeneration = 0;
  private workerActive = false;
  private initializedOnce = false;
  private writerRestarts = 0;
  private pendingHomeTitles: Promise<void> | undefined;
  private lastMaintenance: StorageMaintenance | null = null;
  private lastMaintenanceError: string | null = null;
  private readonly maintenanceTimer: ReturnType<typeof setInterval> | undefined;
  private ready!: Promise<void>;
  private nextId = 0;
  private costBatchId = 0;
  private failure: Error | undefined;
  private inFlight: number | undefined;
  private inFlightJob:
    | { id: number; method: string; priority: StoragePriority; startedAt: number }
    | undefined;
  private inFlightWatchdog: ReturnType<typeof setTimeout> | undefined;
  private slowJobThresholdMs: number;
  private onSlowJob: ((job: SlowStorageJob) => void) | undefined;
  private closing = false;
  private closed: Promise<void> | undefined;
  private readonly live: Job[] = [];
  private readonly payload: Job[] = [];
  private recordTurns = 0;
  private readonly interactive: Job[] = [];
  private interactiveWaitTurns = 0;
  private readonly background: Job[] = [];
  private readonly overview: Job[] = [];
  private overviewWaitTurns = 0;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  constructor(
    path: string,
    readOnly = false,
    options?: {
      readWorkers?: number;
      slowJobThresholdMs?: number;
      onSlowJob?: (job: SlowStorageJob) => void;
    },
  ) {
    this.path = path;
    this.readOnly = readOnly;
    this.slowJobThresholdMs =
      options?.slowJobThresholdMs !== undefined &&
      Number.isFinite(options.slowJobThresholdMs) &&
      options.slowJobThresholdMs >= 0
        ? options.slowJobThresholdMs
        : defaultSlowStorageJobMs;
    this.onSlowJob = readOnly ? undefined : options?.onSlowJob;
    const requestedReaders = options?.readWorkers;
    const envReaders = Number(process.env.LOOM_READ_WORKERS);
    const defaultReaders =
      Number.isSafeInteger(envReaders) && envReaders >= 1
        ? envReaders
        : process.env.NODE_TEST_CONTEXT
          ? 1
          : Math.min(3, Math.max(2, Math.floor(availableParallelism() / 2)));
    this.maxReaders = readOnly
      ? 0
      : Math.max(
          1,
          requestedReaders && Number.isSafeInteger(requestedReaders) && requestedReaders >= 1
            ? requestedReaders
            : defaultReaders,
        );
    if (!readOnly) {
      this.maintenanceTimer = setInterval(() => {
        void this.maintainWhenIdle().catch(() => {});
      }, 30_000).unref();
    }
    this.spawnMainWorker();
  }

  setSlowJobObserver(
    observer: ((job: SlowStorageJob) => void) | undefined,
    thresholdMs?: number,
  ): void {
    if (this.readOnly) return;
    this.onSlowJob = observer;
    if (thresholdMs !== undefined && Number.isFinite(thresholdMs) && thresholdMs >= 0) {
      this.slowJobThresholdMs = thresholdMs;
    }
  }

  private reportSlowJob(
    job: { method: string; priority: StoragePriority; startedAt: number } | undefined,
    outcome: SlowStorageJob['outcome'],
  ): void {
    if (!job || this.readOnly || !this.onSlowJob) return;
    const elapsedMs = Math.round(performance.now() - job.startedAt);
    if (elapsedMs < this.slowJobThresholdMs) return;
    try {
      this.onSlowJob({
        method: job.method,
        priority: job.priority,
        elapsedMs,
        outcome,
      });
    } catch {
      // Diagnostic observation must never break storage job scheduling.
    }
  }

  private canRestartWriter(): boolean {
    return (
      !this.readOnly &&
      !this.closing &&
      this.initializedOnce &&
      this.path !== ':memory:' &&
      this.writerRestarts < 3
    );
  }

  private spawnMainWorker(
    restarted = false,
    deferredReady?: {
      promise: Promise<void>;
      resolve: () => void;
      reject: (error: Error) => void;
    },
  ): void {
    const worker = new Worker(runtimeSiblingUrl('./storage-worker', import.meta.url), {
      workerData:
        this.readOnly || restarted
          ? { path: this.path, readOnly: this.readOnly, ...(restarted ? { restarted: true } : {}) }
          : this.path,
    });
    const generation = ++this.workerGeneration;
    this.worker = worker;
    this.workerActive = true;
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    if (deferredReady) {
      this.ready = deferredReady.promise;
      readyResolve = deferredReady.resolve;
      readyReject = deferredReady.reject;
    } else {
      this.ready = new Promise<void>((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
      });
      // Initialization may fail before the first operation observes it.
      void this.ready.catch(() => {});
    }
    const fail = (error: Error, retired?: Promise<number>) => {
      if (this.workerGeneration !== generation) return;
      this.clearInFlightWatchdog();
      // A watchdog timeout only dispatched the in-flight job; jobs still queued never
      // reached storage and must not be reported with an unknown outcome.
      const activeId = this.inFlight;
      const dispatchedDeadline = isDispatchedDeadlineError(error);
      for (const [id, entry] of this.pending) {
        entry.reject(dispatchedDeadline && id !== activeId ? new StorageDeadlineError() : error);
      }
      this.pending.clear();
      this.live.length = 0;
      this.payload.length = 0;
      this.interactive.length = 0;
      this.background.length = 0;
      this.overview.length = 0;
      const activeJob = this.inFlightJob;
      this.inFlight = undefined;
      this.inFlightJob = undefined;
      this.workerActive = false;
      this.reportSlowJob(activeJob, 'failed');
      if (this.canRestartWriter()) {
        this.writerRestarts++;
        this.failure = undefined;
        // Invalidate the retired worker before waiting for it to exit so its late events are ignored.
        this.workerGeneration++;
        readyReject(error);
        if (retired) {
          const nextReady = Promise.withResolvers<void>();
          void nextReady.promise.catch(() => {});
          this.ready = nextReady.promise;
          void retired.finally(() => {
            if (this.closing) {
              const closingError = new Error('Storage is closing');
              this.failure = closingError;
              nextReady.reject(closingError);
              return;
            }
            this.spawnMainWorker(true, nextReady);
          });
        } else {
          this.spawnMainWorker(true);
        }
        return;
      }
      this.failure = error;
      readyReject(error);
    };
    this.fail = fail;
    worker.on(
      'message',
      (message: {
        ready?: boolean;
        id?: number;
        result?: unknown;
        error?: StorageErrorInfo | string;
        maintenance?: StorageMaintenance;
        piModelPrices?: DynamicPriceCatalog | null;
      }) => {
        if (this.workerGeneration !== generation) return;
        if (message.ready !== undefined) {
          if (message.ready) {
            this.initializedOnce = true;
            this.failure = undefined;
            this.lastMaintenance = message.maintenance ?? null;
            if (!this.readOnly && 'piModelPrices' in message) {
              setDynamicPriceCatalog(message.piModelPrices ?? null);
            }
            readyResolve();
            setImmediate(() => this.pump());
          } else fail(storageError(message.error ?? 'Storage worker failed'));
        } else if (message.id !== undefined) {
          const entry = this.pending.get(message.id);
          if (!entry) return;
          const finishedJob = this.inFlightJob?.id === message.id ? this.inFlightJob : undefined;
          this.pending.delete(message.id);
          this.inFlight = undefined;
          this.inFlightJob = undefined;
          this.clearInFlightWatchdog();
          this.reportSlowJob(finishedJob, message.error ? 'failed' : 'complete');
          if (message.error) entry.reject(storageError(message.error));
          else {
            this.writerRestarts = 0;
            entry.resolve(message.result);
          }
          // Let completion writes queued by the caller run before another history batch.
          setImmediate(() => this.pump());
        }
      },
    );
    worker.on('error', (error) => fail(error));
    worker.on('exit', (code) => {
      if (this.workerGeneration !== generation) return;
      if (!this.closing || this.pending.size) fail(new Error(`Storage worker exited (${code})`));
    });
  }
  async waitUntilReady(): Promise<void> {
    await this.ready;
    if (this.failure) throw this.failure;
  }
  private clearInFlightWatchdog(): void {
    if (this.inFlightWatchdog === undefined) return;
    clearTimeout(this.inFlightWatchdog);
    this.inFlightWatchdog = undefined;
  }
  private pump(): void {
    if (this.inFlight !== undefined || this.failure || !this.workerActive) return;
    // One proxy request can produce two record writes. Leave room for both while
    // giving Pi a turn before it would otherwise have to wait for the record queue to drain.
    const payloadTurn = this.recordTurns >= 2;
    const writes = payloadTurn ? this.payload : this.live;
    const otherWrites = payloadTurn ? this.live : this.payload;
    // Allow one overview slice after eight other jobs and one interactive op after four writes
    // even when live/payload writes never drain.
    const job =
      (this.overviewWaitTurns >= 8 ? this.overview.shift() : undefined) ??
      (this.interactiveWaitTurns >= 4 ? this.interactive.shift() : undefined) ??
      writes.shift() ??
      otherWrites.shift() ??
      this.interactive.shift() ??
      (this.background[0]?.method === 'close' ? this.overview.shift() : undefined) ??
      this.background.shift() ??
      this.overview.shift();
    if (!job) return;
    this.overviewWaitTurns = this.overview.length ? this.overviewWaitTurns + 1 : 0;
    if (job.priority === 'overview') this.overviewWaitTurns = 0;
    this.interactiveWaitTurns = this.interactive.length ? this.interactiveWaitTurns + 1 : 0;
    if (job.priority === 'interactive') this.interactiveWaitTurns = 0;
    this.inFlight = job.id;
    try {
      // 预算按派发时的剩余量追加为最后一个参数：排队越久，SQLite 锁等待越短，不会把
      // 已过截止时刻的任务再拖一个完整 busy_timeout。
      const remaining = job.budget
        ? job.budget.ms - (performance.now() - job.budget.at)
        : undefined;
      if (
        remaining !== undefined &&
        remaining <= 0 &&
        (job.method === 'create' ||
          job.method === 'complete' ||
          job.method === 'writeRecordBatch' ||
          job.method === 'putPiPayload')
      )
        throw new StorageDeadlineError();
      const args = remaining === undefined ? job.args : [...job.args, Math.max(0, remaining)];
      const dispatchedWorker = this.worker;
      this.worker.postMessage({ id: job.id, method: job.method, args });
      this.inFlightJob = {
        id: job.id,
        method: job.method,
        priority: job.priority,
        startedAt: performance.now(),
      };
      if (job.budget) {
        const delay = Math.min(0x7fffffff, Math.max(0, remaining ?? 0) + workerWatchdogGraceMs);
        this.inFlightWatchdog = setTimeout(() => {
          this.inFlightWatchdog = undefined;
          if (this.worker !== dispatchedWorker || this.inFlight !== job.id) return;
          const timedOutJob = this.inFlightJob?.id === job.id ? this.inFlightJob : undefined;
          this.inFlightJob = undefined;
          this.reportSlowJob(timedOutJob, 'timeout');
          // During shutdown the writer cannot restart, but a stuck worker must still be
          // terminated and pending callers rejected so close() cannot hang behind it.
          const error = new StorageDeadlineError(true);
          error.message = this.canRestartWriter()
            ? 'Storage write deadline expired while running; worker restarted'
            : 'Storage write deadline expired while running';
          const terminating = dispatchedWorker
            .terminate()
            .catch(() => 0)
            .finally(() => {
              this.retiringWriters.delete(terminating);
            });
          this.retiringWriters.add(terminating);
          this.fail(error, terminating);
        }, delay).unref();
      }
      if (job.priority === 'payload') this.recordTurns = 0;
      else if (job.priority === 'live') this.recordTurns = Math.min(this.recordTurns + 1, 2);
    } catch (error) {
      this.pending.get(job.id)?.reject(error as Error);
      this.pending.delete(job.id);
      this.inFlight = undefined;
      this.inFlightJob = undefined;
      setImmediate(() => this.pump());
    }
  }
  private async call<T>(
    method: string,
    args: unknown[],
    priority: StoragePriority = 'background',
    budgetMs?: number,
    signal?: AbortSignal,
    cancelActive?: () => void,
  ): Promise<T> {
    if (this.closing && method !== 'close') throw new Error('Storage is closing');
    const enqueuedAt = performance.now();
    if (signal) await waitForRead(this.ready, signal);
    else await this.ready;
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    return new Promise<T>((resolve, reject) => {
      const id = ++this.nextId;
      const queue = this[priority];
      const job: Job = {
        id,
        method,
        priority,
        args,
        ...(budgetMs === undefined ? {} : { budget: { ms: budgetMs, at: enqueuedAt } }),
      };
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const abort = () => {
        const index = queue.indexOf(job);
        if (index >= 0) {
          queue.splice(index, 1);
          this.pending.delete(id);
        }
        // Resolve this caller's failure before retirement rejects the other queued reads.
        reject(signal?.reason);
        if (this.inFlight === id) cancelActive?.();
      };
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value as T);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      signal?.addEventListener('abort', abort, { once: true });
      queue.push(job);
      this.pump();
    });
  }
  private scopedRead<T>(
    method: string,
    args: unknown[],
    priority: StoragePriority = 'interactive',
  ): Promise<T> {
    return readScope.getStore() ? this.read(method, args) : this.call(method, args, priority);
  }
  private retireReader(reader: AsyncStorage): void {
    const index = this.readers.indexOf(reader);
    if (index < 0) return;
    this.readers.splice(index, 1);
    clearInterval(reader.maintenanceTimer);
    reader.fail(new ReadWorkerRetiredError());
    reader.worker.unref();
    const retiring = reader.worker.terminate().finally(() => {
      this.retiringReaders.delete(retiring);
    });
    this.retiringReaders.add(retiring);
    void retiring.catch(() => {});
  }
  private async read<T>(method: string, args: unknown[]): Promise<T> {
    const signal = readScope.getStore();
    if (this.readOnly || this.path === ':memory:')
      return this.call<T>(method, args, 'interactive', undefined, signal);
    if (signal) await waitForRead(this.ready, signal);
    else await this.ready;
    if (this.failure) throw this.failure;
    signal?.throwIfAborted();
    if (this.closing) throw new Error('Storage is closing');
    for (const candidate of [...this.readers]) {
      if (candidate.failure) this.retireReader(candidate);
    }
    if (this.readers.length === 0 && this.retiringReaders.size >= this.maxReaders) {
      const waitOne = Promise.race([...this.retiringReaders]).then(() => undefined);
      if (signal) await waitForRead(waitOne, signal);
      else await waitOne;
      signal?.throwIfAborted();
      if (this.closing) throw new Error('Storage is closing');
    }
    let reader = this.readers.find(
      (candidate) => !candidate.failure && candidate.pending.size === 0,
    );
    if (
      !reader &&
      this.readers.length < this.maxReaders &&
      this.retiringReaders.size < this.maxReaders
    ) {
      reader = new AsyncStorage(this.path, true);
      this.readers.push(reader);
    }
    if (!reader) {
      if (this.readers.length === 0) {
        reader = new AsyncStorage(this.path, true);
        this.readers.push(reader);
      } else {
        reader = this.readers.reduce((best, candidate) =>
          candidate.pending.size < best.pending.size ? candidate : best,
        );
      }
    }
    const chosen = reader;
    const retire = () => this.retireReader(chosen);
    try {
      return await chosen.call<T>(method, args, 'interactive', undefined, signal, retire);
    } catch (error) {
      if (chosen.failure) retire();
      throw error;
    }
  }
  create(input: CreateRecord, budgetMs?: number): Promise<void> {
    return this.call('create', [input], 'live', budgetMs);
  }
  complete(id: string, completion: Completion, budgetMs?: number): Promise<void> {
    return this.call('complete', [id, completion], 'live', budgetMs);
  }
  writeRecordBatch(writes: readonly QueuedRecordWrite[], budgetMs: number): Promise<void> {
    return this.call('writeRecordBatch', [writes], 'live', budgetMs);
  }
  replayPiRequest(...args: Parameters<Storage['replayPiRequest']>): Promise<boolean> {
    // Identity-only ACKs inspect committed metadata and must not wait behind request writes.
    if (args[0].request === undefined) return this.read('replayPiRequest', args);
    return this.call('replayPiRequest', args, 'background');
  }
  replayPiRequestOutcome(
    ...args: Parameters<Storage['replayPiRequestOutcome']>
  ): Promise<PiReplayOutcome> {
    // Same priority split: a metadata probe is cheap, a full archive replay is background work.
    if (args[0].request === undefined) return this.read('replayPiRequestOutcome', args);
    return this.call('replayPiRequestOutcome', args, 'background');
  }
  putPiPayload(key: string, body: string, at: number): Promise<void> {
    return this.call('putPiPayload', [key, body, at], 'payload', 30_000);
  }
  readPiPayload(key: string): Promise<string | undefined> {
    return this.scopedRead('readPiPayload', [key]);
  }
  listPiPayloads(): Promise<ReturnType<Storage['listPiPayloads']>> {
    return this.call('listPiPayloads', []);
  }
  deletePiPayloads(...args: Parameters<Storage['deletePiPayloads']>): Promise<void> {
    return this.call('deletePiPayloads', args);
  }
  get maintenanceState(): StorageMaintenance | null {
    return this.lastMaintenance;
  }
  get maintenanceError(): string | null {
    return this.lastMaintenanceError;
  }
  /** No queued maintenance can accumulate or jump ahead of accepted live work. */
  async maintainWhenIdle(): Promise<boolean> {
    if (
      this.readOnly ||
      this.closing ||
      this.failure ||
      this.inFlight !== undefined ||
      this.pending.size
    )
      return false;
    try {
      this.lastMaintenance = await this.call<StorageMaintenance>('idleMaintenance', []);
      this.lastMaintenanceError = null;
      return true;
    } catch (error) {
      this.lastMaintenanceError = (error as Error).message;
      throw error;
    }
  }
  /** 状态读取和 checkpoint 让位给请求写入，但优先于批量历史扫描。 */
  maintenance(): Promise<StorageMaintenance> {
    return this.call('maintenance', [], 'interactive');
  }
  /** 后台低优先级无损压缩分片：绝不抢占实时代理写入与前台交互。 */
  compactStep(
    ...args: Parameters<Storage['compactStep']>
  ): Promise<ReturnType<Storage['compactStep']>> {
    return this.call('compactStep', args, 'background');
  }
  checkpoint(
    mode: 'passive' | 'truncate' = 'passive',
    budgetMs?: number,
  ): Promise<CheckpointState> {
    return this.call('checkpoint', [mode], 'interactive', budgetMs);
  }
  saveRequestCost(
    ...args: Parameters<Storage['saveRequestCost']>
  ): Promise<ReturnType<Storage['saveRequestCost']>> {
    return this.call('saveRequestCost', args);
  }
  savePiCost(
    ...args: Parameters<Storage['savePiCost']>
  ): Promise<ReturnType<Storage['savePiCost']>> {
    return this.call('savePiCost', args);
  }
  list(...args: Parameters<Storage['list']>): Promise<ReturnType<Storage['list']>> {
    return this.read('list', args);
  }
  backfillAudit(): Promise<ReturnType<Storage['backfillAudit']>> {
    return this.call('backfillAudit', [], 'background');
  }
  auditBranchId(
    ...args: Parameters<Storage['auditBranchId']>
  ): Promise<ReturnType<Storage['auditBranchId']>> {
    return this.call('auditBranchId', args, 'live');
  }
  async homeSummaryPage(
    ...args: Parameters<Storage['homeSummaryPage']>
  ): Promise<Omit<ReturnType<Storage['homeSummaryPage']>, 'unresolvedTitleSessions'>> {
    const page = await this.read<ReturnType<Storage['homeSummaryPage']>>('homeSummaryPage', args);
    const sessions = [
      ...page.rows
        .filter((row) => row.titleNeedsContext && !row.titleResolved)
        .map((row) => row.sessionId),
      ...('unresolvedTitleSessions' in page && Array.isArray(page.unresolvedTitleSessions)
        ? page.unresolvedTitleSessions
        : []),
    ];
    if (sessions.length && !this.pendingHomeTitles) {
      this.pendingHomeTitles = this.call<void>('requestHomeTitles', [sessions])
        .catch(() => {})
        .finally(() => {
          this.pendingHomeTitles = undefined;
        });
    }
    if ('unresolvedTitleSessions' in page) {
      const { unresolvedTitleSessions: _ignored, ...publicPage } = page;
      return publicPage;
    }
    return page;
  }
  refreshHomeCache(limit = 4): Promise<ReturnType<Storage['refreshHomeCache']>> {
    const signal = readScope.getStore();
    // 首页索引只重建可重算的派生表；它跑在独立连接上，超时能直接终止连接，
    // 不会把主队列（真实写入）堵在一条不可中断的同步 SQL 后面。
    if (this.readOnly || this.path === ':memory:')
      return this.call('refreshHomeCache', [limit], 'background', undefined, signal);
    return this.homeRefresh(limit, signal);
  }
  private async homeRefresh(
    limit: number,
    signal?: AbortSignal,
  ): Promise<ReturnType<Storage['refreshHomeCache']>> {
    const initialized = this.waitUntilReady();
    await (signal ? waitForRead(initialized, signal) : initialized);
    while (this.homePending) {
      await (signal ? waitForRead(this.homePending, signal) : this.homePending);
    }
    if (this.terminatingHomeWorkers.size > 0) {
      const wait = Promise.allSettled([...this.terminatingHomeWorkers]).then(() => undefined);
      await (signal ? waitForRead(wait, signal) : wait);
    }
    signal?.throwIfAborted();
    if (this.closing) throw new Error('Storage is closing');
    this.homeWorker ??= this.spawnHome();
    const worker = this.homeWorker;
    const done = new Promise<ReturnType<Storage['refreshHomeCache']>>((resolve, reject) => {
      const cleanup = () => {
        worker.off('message', message);
        worker.off('error', failed);
        worker.off('exit', exited);
        signal?.removeEventListener('abort', abort);
      };
      const stop = () => {
        if (this.homeWorker === worker) this.homeWorker = undefined;
        const retiring = worker.terminate().finally(() => {
          this.terminatingHomeWorkers.delete(retiring);
        });
        this.terminatingHomeWorkers.add(retiring);
        void retiring.catch(() => {});
      };
      const message = (value: {
        ready?: boolean;
        refreshed?: unknown;
        error?: StorageErrorInfo;
      }) => {
        if (value.ready === false || value.error) {
          cleanup();
          if (value.ready === false) stop();
          reject(storageError(value.error ?? 'Home worker failed'));
        } else if (value.refreshed !== undefined) {
          cleanup();
          resolve(value.refreshed as ReturnType<Storage['refreshHomeCache']>);
        }
      };
      const failed = (error: Error) => {
        cleanup();
        stop();
        reject(error);
      };
      const exited = (code: number) => {
        cleanup();
        stop();
        reject(new Error(`Home worker exited (${code})`));
      };
      const abort = () => {
        cleanup();
        stop();
        reject(signal?.reason ?? new ReadDeadlineError());
      };
      worker.on('message', message);
      worker.on('error', failed);
      worker.on('exit', exited);
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      worker.postMessage({ limit });
    });
    const release = () => {
      this.homePending = undefined;
    };
    this.homePending = done.then(release, release);
    return done;
  }
  private spawnHome(): Worker {
    const worker = new Worker(runtimeSiblingUrl('./storage-worker', import.meta.url), {
      workerData: { path: this.path, readOnly: false, home: true },
    });
    const forget = () => {
      if (this.homeWorker === worker) this.homeWorker = undefined;
    };
    worker.on('error', forget);
    worker.once('exit', forget);
    // 后台索引连接不能自己吊住进程。
    worker.unref();
    return worker;
  }
  homeOverviewSnapshot(
    cwd?: string,
    agent?: string,
  ): Promise<ReturnType<Storage['homeOverviewSnapshot']>> {
    return this.scopedRead('homeOverviewSnapshot', agent ? [cwd, agent] : cwd ? [cwd] : []);
  }
  sessionRecordPage(
    ...args: Parameters<Storage['sessionRecordPage']>
  ): Promise<ReturnType<Storage['sessionRecordPage']>> {
    return this.read('sessionRecordPage', args);
  }
  homeSessionPage(
    ...args: Parameters<Storage['homeSessionPage']>
  ): Promise<ReturnType<Storage['homeSessionPage']>> {
    return this.scopedRead('homeSessionPage', args);
  }
  previousRecordId(id: string): Promise<string | undefined> {
    return this.read('previousRecordId', [id]);
  }
  comparePreviousRequest(id: string): Promise<ReturnType<Storage['comparePreviousRequest']>> {
    return this.scopedRead('comparePreviousRequest', [id]);
  }
  compareRequests(
    ...args: Parameters<Storage['compareRequests']>
  ): Promise<ReturnType<Storage['compareRequests']>> {
    return this.scopedRead('compareRequests', args);
  }
  get(id: string): Promise<ReturnType<Storage['get']>> {
    return this.read('get', [id]);
  }
  getDetail(id: string): Promise<ReturnType<Storage['getDetail']>> {
    return this.read('getDetail', [id]);
  }
  recordStatus(id: string): Promise<ReturnType<Storage['recordStatus']>> {
    return this.read('recordStatus', [id]);
  }
  delete(id: string): Promise<boolean> {
    return this.call('delete', [id], 'interactive');
  }
  resolveHomeDeletePiSources(
    ...args: Parameters<Storage['resolveHomeDeletePiSources']>
  ): Promise<ReturnType<Storage['resolveHomeDeletePiSources']>> {
    return this.read('resolveHomeDeletePiSources', args);
  }
  resolveHomeDeleteAgentSources(
    ...args: Parameters<Storage['resolveHomeDeleteAgentSources']>
  ): Promise<ReturnType<Storage['resolveHomeDeleteAgentSources']>> {
    return this.read('resolveHomeDeleteAgentSources', args);
  }
  resolveHomeDeleteDshSources(
    ...args: Parameters<Storage['resolveHomeDeleteDshSources']>
  ): Promise<ReturnType<Storage['resolveHomeDeleteDshSources']>> {
    return this.read('resolveHomeDeleteDshSources', args);
  }
  deleteHomeSessions(
    ...args: Parameters<Storage['deleteHomeSessions']>
  ): Promise<ReturnType<Storage['deleteHomeSessions']>> {
    return this.call('deleteHomeSessions', args, 'interactive');
  }
  getTrashedSession(
    ...args: Parameters<Storage['getTrashedSession']>
  ): Promise<ReturnType<Storage['getTrashedSession']>> {
    return this.read('getTrashedSession', args);
  }
  listTrashedSessions(
    ...args: Parameters<Storage['listTrashedSessions']>
  ): Promise<ReturnType<Storage['listTrashedSessions']>> {
    return this.read('listTrashedSessions', args);
  }
  listExpiredTrashedSessions(
    ...args: Parameters<Storage['listExpiredTrashedSessions']>
  ): Promise<ReturnType<Storage['listExpiredTrashedSessions']>> {
    return this.read('listExpiredTrashedSessions', args);
  }
  getDeferredPurgeGuard(
    ...args: Parameters<Storage['getDeferredPurgeGuard']>
  ): Promise<ReturnType<Storage['getDeferredPurgeGuard']>> {
    return this.read('getDeferredPurgeGuard', args);
  }
  restoreTrashedSession(
    ...args: Parameters<Storage['restoreTrashedSession']>
  ): Promise<ReturnType<Storage['restoreTrashedSession']>> {
    return this.call('restoreTrashedSession', args, 'interactive');
  }
  purgeTrashedSessions(
    ...args: Parameters<Storage['purgeTrashedSessions']>
  ): Promise<ReturnType<Storage['purgeTrashedSessions']>> {
    return this.call('purgeTrashedSessions', args, 'interactive');
  }
  purgeExpiredTrash(
    ...args: Parameters<Storage['purgeExpiredTrash']>
  ): Promise<ReturnType<Storage['purgeExpiredTrash']>> {
    return this.call('purgeExpiredTrash', args, 'background');
  }
  refreshHomeSessions(
    sessions: string[],
    priority: StoragePriority = 'interactive',
  ): Promise<void> {
    return this.call('refreshHomeSessions', [sessions], priority);
  }
  bindPiRoot(
    ...args: Parameters<Storage['bindPiRoot']>
  ): Promise<ReturnType<Storage['bindPiRoot']>> {
    return this.call('bindPiRoot', args);
  }
  putPiSource(
    ...args: Parameters<Storage['putPiSource']>
  ): Promise<ReturnType<Storage['putPiSource']>> {
    return this.call('putPiSource', args);
  }
  listPiSourceRefs(): Promise<ReturnType<Storage['listPiSourceRefs']>> {
    return this.scopedRead('listPiSourceRefs', []);
  }
  piSourcePage(
    ...args: Parameters<Storage['piSourcePage']>
  ): Promise<ReturnType<Storage['piSourcePage']>> {
    return this.scopedRead('piSourcePage', args);
  }
  piHistoryRevision(
    ...args: Parameters<Storage['piHistoryRevision']>
  ): Promise<ReturnType<Storage['piHistoryRevision']>> {
    return this.scopedRead('piHistoryRevision', args);
  }
  private async historyRead<T>(method: string, args: unknown[]): Promise<T> {
    const signal = readScope.getStore();
    if ((!signal && !this.readOnly) || this.path === ':memory:')
      return this.call<T>(method, args, 'interactive', undefined, signal);
    const { result, backfill } = await this.read<{ result: T; backfill: PiHistoryBackfill }>(
      method,
      args,
    );
    signal?.throwIfAborted();
    // Once dispatched, a transaction keeps its normal commit behavior. Expired work still queued
    // for the writer is removed by call(), so a cancelled read cannot start a new write.
    if (
      !this.readOnly &&
      (backfill.costs.length || backfill.views.length || backfill.totals.length)
    )
      await this.call('commitPiHistoryBackfill', [backfill], 'interactive', undefined, signal);
    signal?.throwIfAborted();
    return result;
  }
  listPiSources(
    sourceIds?: Parameters<Storage['listPiSources']>[0],
  ): Promise<ReturnType<Storage['listPiSources']>> {
    return this.historyRead('listPiSources', [sourceIds]);
  }
  beginPiGeneration(
    ...args: Parameters<Storage['beginPiGeneration']>
  ): Promise<ReturnType<Storage['beginPiGeneration']>> {
    return this.call('beginPiGeneration', args);
  }
  stagePiAppend(
    ...args: Parameters<Storage['stagePiAppend']>
  ): Promise<ReturnType<Storage['stagePiAppend']>> {
    return this.call('stagePiAppend', args);
  }
  mergePiGeneration(
    ...args: Parameters<Storage['mergePiGeneration']>
  ): Promise<ReturnType<Storage['mergePiGeneration']>> {
    return this.call('mergePiGeneration', args);
  }
  getPiSourceRef(
    ...args: Parameters<Storage['getPiSourceRef']>
  ): Promise<ReturnType<Storage['getPiSourceRef']>> {
    return this.scopedRead('getPiSourceRef', args);
  }
  getPiProgress(
    ...args: Parameters<Storage['getPiProgress']>
  ): Promise<ReturnType<Storage['getPiProgress']>> {
    return this.scopedRead('getPiProgress', args);
  }
  getPiCheckpoint(
    ...args: Parameters<Storage['getPiCheckpoint']>
  ): Promise<ReturnType<Storage['getPiCheckpoint']>> {
    return this.scopedRead('getPiCheckpoint', args);
  }
  savePiVerifiedFile(
    ...args: Parameters<Storage['savePiVerifiedFile']>
  ): Promise<ReturnType<Storage['savePiVerifiedFile']>> {
    return this.call('savePiVerifiedFile', args);
  }

  listPiGenerations(
    ...args: Parameters<Storage['listPiGenerations']>
  ): Promise<ReturnType<Storage['listPiGenerations']>> {
    return this.scopedRead('listPiGenerations', args);
  }
  commitPiBatch(
    ...args: Parameters<Storage['commitPiBatch']>
  ): Promise<ReturnType<Storage['commitPiBatch']>> {
    return this.call('commitPiBatch', args);
  }
  copyPiGenerationBatch(
    ...args: Parameters<Storage['copyPiGenerationBatch']>
  ): Promise<ReturnType<Storage['copyPiGenerationBatch']>> {
    return this.call('copyPiGenerationBatch', args);
  }
  activatePiGeneration(
    ...args: Parameters<Storage['activatePiGeneration']>
  ): Promise<ReturnType<Storage['activatePiGeneration']>> {
    return this.call('activatePiGeneration', args);
  }
  prunePiGenerations(
    ...args: Parameters<Storage['prunePiGenerations']>
  ): Promise<ReturnType<Storage['prunePiGenerations']>> {
    return this.call('prunePiGenerations', args);
  }
  discardPiGeneration(
    ...args: Parameters<Storage['discardPiGeneration']>
  ): Promise<ReturnType<Storage['discardPiGeneration']>> {
    return this.call('discardPiGeneration', args);
  }
  lastSessionCostTotals(): Promise<ReturnType<Storage['lastSessionCostTotals']>> {
    return this.scopedRead('lastSessionCostTotals', [], 'background');
  }
  async listSessionCostTotals(): Promise<ReturnType<Storage['listSessionCostTotals']>> {
    const overviewSliceMs = 20;
    for (let attempt = 0; attempt < 3; attempt++) {
      const signal = readScope.getStore();
      const sources = await this.call<ReturnType<Storage['sessionCostPreparation']>>(
        'sessionCostPreparation',
        [],
        'overview',
        undefined,
        signal,
      );
      for (const source of sources) {
        const token = String(++this.costBatchId);
        try {
          while (
            !(await this.call<boolean>(
              'prepareSessionCostBatch',
              [token, source.id, source.identity, overviewSliceMs],
              'overview',
              undefined,
              signal,
            ))
          ) {}
        } catch (error) {
          await this.call('cancelCostBatch', [token], 'overview').catch(() => {});
          throw error;
        }
      }
      const token = String(++this.costBatchId);
      try {
        for (;;) {
          const step = await this.call<ReturnType<Storage['nextTotalsBatch']>>(
            'nextTotalsBatch',
            [token, overviewSliceMs],
            'overview',
            undefined,
            signal,
          );
          if (!step.done) continue;
          if (step.result != null) return step.result;
          break;
        }
      } catch (error) {
        await this.call('cancelTotalsBatch', [token], 'overview').catch(() => {});
        throw error;
      }
    }
    throw new SessionCostHistoryChangedError();
  }
  capturedPiSessions(): Promise<ReturnType<Storage['capturedPiSessions']>> {
    return this.read('capturedPiSessions', []);
  }
  importPiRequest(
    ...args: Parameters<Storage['importPiRequest']>
  ): Promise<ReturnType<Storage['importPiRequest']>> {
    return this.call('importPiRequest', args, 'background');
  }
  importPiRequests(
    ...args: Parameters<Storage['importPiRequests']>
  ): Promise<ReturnType<Storage['importPiRequests']>> {
    return this.call('importPiRequests', args, 'background');
  }
  purgeCapturedPiHistory(limit = 256, sourceId?: string): Promise<number> {
    return this.call('purgeCapturedPiHistory', [limit, sourceId]);
  }
  listPiEntryPreview(
    ...args: Parameters<Storage['listPiEntryPreview']>
  ): Promise<ReturnType<Storage['listPiEntryPreview']>> {
    return this.scopedRead('listPiEntryPreview', args);
  }
  /**
   * One page of full history entries. The caller drives the cursor and passes `revision` back as
   * `expectedRevision`; nothing is retried implicitly, so a changed history is reported instead of
   * silently mixed with the pages already read.
   */
  listPiEntriesBatch(
    ...args: Parameters<Storage['listPiEntriesBatch']>
  ): Promise<ReturnType<Storage['listPiEntriesBatch']>> {
    return this.historyRead('listPiEntriesBatch', args);
  }
  async listPiEntries(sourceId: string): Promise<ReturnType<Storage['listPiEntries']>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.getPiSourceRef(sourceId);
      const beforeOffset =
        typeof before?.activeGeneration === 'number'
          ? await this.getPiProgress(sourceId, before.activeGeneration)
          : undefined;
      const entries: ReturnType<Storage['listPiEntries']> = [];
      let after = -1;
      for (;;) {
        const batch = await this.historyRead<ReturnType<Storage['listPiEntries']>>(
          'listPiEntries',
          [sourceId, after, 32],
        );
        entries.push(...batch);
        const last = batch.at(-1);
        if (batch.length < 32 || !last) break;
        after = last.offset;
      }
      const current = await this.getPiSourceRef(sourceId);
      const currentOffset =
        typeof current?.activeGeneration === 'number'
          ? await this.getPiProgress(sourceId, current.activeGeneration)
          : undefined;
      if (before?.activeGeneration === current?.activeGeneration && beforeOffset === currentOffset)
        return entries;
    }
    throw new Error('Pi source changed while reading history');
  }
  hidePiSession(
    ...args: Parameters<Storage['hidePiSession']>
  ): Promise<ReturnType<Storage['hidePiSession']>> {
    return this.call('hidePiSession', args);
  }
  listHiddenPiSessions(
    ...args: Parameters<Storage['listHiddenPiSessions']>
  ): Promise<ReturnType<Storage['listHiddenPiSessions']>> {
    return this.read('listHiddenPiSessions', args);
  }
  restorePiSession(
    ...args: Parameters<Storage['restorePiSession']>
  ): Promise<ReturnType<Storage['restorePiSession']>> {
    return this.call('restorePiSession', args);
  }
  restorePiSessionForActivity(
    ...args: Parameters<Storage['restorePiSessionForActivity']>
  ): Promise<ReturnType<Storage['restorePiSessionForActivity']>> {
    return this.call('restorePiSessionForActivity', args);
  }
  piCleanupRevision(sessionId: string): Promise<string> {
    return this.call('piCleanupRevision', [sessionId], 'interactive');
  }
  cleanupMissingPiSource(...args: Parameters<Storage['cleanupMissingPiSource']>): Promise<boolean> {
    return this.call('cleanupMissingPiSource', args);
  }
  rebindCleanedPiSource(
    ...args: Parameters<Storage['rebindCleanedPiSource']>
  ): Promise<ReturnType<Storage['rebindCleanedPiSource']>> {
    return this.call('rebindCleanedPiSource', args);
  }
  setPiSyncState(
    ...args: Parameters<Storage['setPiSyncState']>
  ): Promise<ReturnType<Storage['setPiSyncState']>> {
    return this.call('setPiSyncState', args);
  }
  getPiSyncState(
    ...args: Parameters<Storage['getPiSyncState']>
  ): Promise<ReturnType<Storage['getPiSyncState']>> {
    return this.scopedRead('getPiSyncState', args, 'background');
  }
  listDshSources(
    ...args: Parameters<Storage['listDshSources']>
  ): Promise<ReturnType<Storage['listDshSources']>> {
    return this.scopedRead('listDshSources', args, 'background');
  }
  upsertDshSource(
    ...args: Parameters<Storage['upsertDshSource']>
  ): Promise<ReturnType<Storage['upsertDshSource']>> {
    return this.call('upsertDshSource', args, 'background');
  }
  importDshRequests(
    ...args: Parameters<Storage['importDshRequests']>
  ): Promise<ReturnType<Storage['importDshRequests']>> {
    return this.call('importDshRequests', args, 'background');
  }
  markDshSourcesMissing(
    ...args: Parameters<Storage['markDshSourcesMissing']>
  ): Promise<ReturnType<Storage['markDshSourcesMissing']>> {
    return this.call('markDshSourcesMissing', args, 'background');
  }
  allowCleanedDshSession(
    ...args: Parameters<Storage['allowCleanedDshSession']>
  ): Promise<ReturnType<Storage['allowCleanedDshSession']>> {
    return this.call('allowCleanedDshSession', args, 'interactive');
  }
  getDshSyncState(): Promise<ReturnType<Storage['getDshSyncState']>> {
    return this.scopedRead('getDshSyncState', [], 'background');
  }
  setDshSyncState(
    ...args: Parameters<Storage['setDshSyncState']>
  ): Promise<ReturnType<Storage['setDshSyncState']>> {
    return this.call('setDshSyncState', args, 'background');
  }
  listAgentSources(
    ...args: Parameters<Storage['listAgentSources']>
  ): Promise<ReturnType<Storage['listAgentSources']>> {
    return this.scopedRead('listAgentSources', args, 'background');
  }
  upsertAgentSource(
    ...args: Parameters<Storage['upsertAgentSource']>
  ): Promise<ReturnType<Storage['upsertAgentSource']>> {
    return this.call('upsertAgentSource', args, 'background');
  }
  importAgentRequests(
    ...args: Parameters<Storage['importAgentRequests']>
  ): Promise<ReturnType<Storage['importAgentRequests']>> {
    return this.call('importAgentRequests', args, 'background');
  }
  pruneStaleAntigravityProjection(
    ...args: Parameters<Storage['pruneStaleAntigravityProjection']>
  ): Promise<ReturnType<Storage['pruneStaleAntigravityProjection']>> {
    return this.call('pruneStaleAntigravityProjection', args, 'background');
  }
  markAgentSourcesMissing(
    ...args: Parameters<Storage['markAgentSourcesMissing']>
  ): Promise<ReturnType<Storage['markAgentSourcesMissing']>> {
    return this.call('markAgentSourcesMissing', args, 'background');
  }
  allowCleanedAgentSession(
    ...args: Parameters<Storage['allowCleanedAgentSession']>
  ): Promise<ReturnType<Storage['allowCleanedAgentSession']>> {
    return this.call('allowCleanedAgentSession', args, 'interactive');
  }
  getAgentSyncState(
    ...args: Parameters<Storage['getAgentSyncState']>
  ): Promise<ReturnType<Storage['getAgentSyncState']>> {
    return this.scopedRead('getAgentSyncState', args, 'background');
  }
  setAgentSyncState(
    ...args: Parameters<Storage['setAgentSyncState']>
  ): Promise<ReturnType<Storage['setAgentSyncState']>> {
    return this.call('setAgentSyncState', args, 'background');
  }
  getPiModelPrices(): Promise<ReturnType<Storage['getPiModelPrices']>> {
    return this.scopedRead('getPiModelPrices', [], 'interactive');
  }
  async setPiModelPrices(
    catalog: DynamicPriceCatalog | null,
  ): Promise<ReturnType<Storage['setPiModelPrices']>> {
    const result = await this.call<ReturnType<Storage['setPiModelPrices']>>(
      'setPiModelPrices',
      [catalog],
      'interactive',
    );
    setDynamicPriceCatalog(catalog);
    if (result.changed) {
      await Promise.allSettled(
        [...this.readers]
          .filter((reader) => !reader.failure)
          .map((reader) => reader.call('applyPiModelPrices', [catalog], 'interactive')),
      );
      if (this.homeWorker) {
        try {
          this.homeWorker.postMessage({ applyPiModelPrices: catalog });
        } catch {
          // Home worker may be terminating; newly spawned worker reads persisted catalog from SQLite.
        }
      }
    }
    return result;
  }
  getLoomSettings(): Promise<ReturnType<Storage['getLoomSettings']>> {
    return this.scopedRead('getLoomSettings', [], 'interactive');
  }
  updateLoomSettings(
    ...args: Parameters<Storage['updateLoomSettings']>
  ): Promise<ReturnType<Storage['updateLoomSettings']>> {
    return this.call('updateLoomSettings', args, 'interactive');
  }
  getSessionContextEdit(sessionId: string): Promise<ReturnType<Storage['getSessionContextEdit']>> {
    return this.scopedRead('getSessionContextEdit', [sessionId], 'interactive');
  }
  saveSessionContextEditDraft(
    ...args: Parameters<Storage['saveSessionContextEditDraft']>
  ): Promise<ReturnType<Storage['saveSessionContextEditDraft']>> {
    return this.call('saveSessionContextEditDraft', args, 'interactive');
  }
  applySessionContextEdit(
    sessionId: string,
    options?: Parameters<Storage['applySessionContextEdit']>[1],
  ): Promise<ReturnType<Storage['applySessionContextEdit']>> {
    return this.call(
      'applySessionContextEdit',
      options === undefined ? [sessionId] : [sessionId, options],
      'interactive',
    );
  }
  setSessionContextEditEnabled(
    sessionId: string,
    enabled: boolean,
  ): Promise<ReturnType<Storage['setSessionContextEditEnabled']>> {
    return this.call('setSessionContextEditEnabled', [sessionId, enabled], 'interactive');
  }
  resetSessionContextEditDraft(
    sessionId: string,
    target: 'active' | 'empty',
  ): Promise<ReturnType<Storage['resetSessionContextEditDraft']>> {
    return this.call('resetSessionContextEditDraft', [sessionId, target], 'interactive');
  }
  listContextPresets(): Promise<ReturnType<Storage['listContextPresets']>> {
    return this.scopedRead('listContextPresets', [], 'interactive');
  }
  getActiveContextEditForProxy(
    sessionId: string,
  ): Promise<ReturnType<Storage['getActiveContextEditForProxy']>> {
    return this.scopedRead('getActiveContextEditForProxy', [sessionId], 'interactive');
  }
  close(): Promise<void> {
    clearInterval(this.maintenanceTimer);
    this.closing = true;
    this.closed ??= (async () => {
      const closeAux = () =>
        Promise.all([
          ...this.readers.splice(0).map((reader) => reader.close()),
          ...[...this.retiringReaders].map((p) => p.catch(() => {})),
          ...[...this.retiringWriters].map((p) => p.catch(() => {})),
          this.homeWorker?.terminate(),
          ...this.terminatingHomeWorkers,
        ]);
      try {
        await this.ready.catch(() => {});
        // Close read-only pool and home auxiliary workers before the writer's final WAL TRUNCATE
        // checkpoint so our own child connections never block the shutdown checkpoint.
        await closeAux();
        if (!this.failure && this.workerActive) await this.call('close', []);
      } finally {
        this.clearInFlightWatchdog();
        await Promise.all([closeAux(), this.worker.terminate()]);
      }
    })();
    return this.closed;
  }
}
