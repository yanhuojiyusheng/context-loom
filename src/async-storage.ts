import { Worker } from 'node:worker_threads';
import type {
  CheckpointState,
  Completion,
  CreateRecord,
  PiReplayOutcome,
  QueuedRecordWrite,
  Storage,
  StorageMaintenance,
} from './storage.ts';
import {
  SessionCostHistoryChangedError,
  StorageDeadlineError,
  type StorageErrorInfo,
  storageError,
} from './storage-errors.ts';

export type StoragePriority = 'live' | 'payload' | 'interactive' | 'background';
type Job = {
  id: number;
  method: string;
  priority: StoragePriority;
  args: unknown[];
  /** 入队时刻与预算：单个 worker 一次只跑一个任务，排队时间必须从预算里扣除。 */
  budget?: { ms: number; at: number };
};

export class AsyncStorage {
  private readonly worker: Worker;
  private readonly path: string;
  private readonly readOnly: boolean;
  private reader: AsyncStorage | undefined;
  private pendingHomeTitles: Promise<void> | undefined;
  private lastMaintenance: StorageMaintenance | null = null;
  private lastMaintenanceError: string | null = null;
  private readonly maintenanceTimer = setInterval(() => {
    void this.maintainWhenIdle().catch(() => {});
  }, 30_000).unref();
  private readonly ready: Promise<void>;
  private nextId = 0;
  private costBatchId = 0;
  private failure: Error | undefined;
  private inFlight: number | undefined;
  private closing = false;
  private closed: Promise<void> | undefined;
  private readonly live: Job[] = [];
  private readonly payload: Job[] = [];
  private recordTurns = 0;
  private readonly interactive: Job[] = [];
  private readonly background: Job[] = [];
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  constructor(path: string, readOnly = false) {
    this.path = path;
    this.readOnly = readOnly;
    this.worker = new Worker(new URL('./storage-worker.ts', import.meta.url), {
      workerData: readOnly ? { path, readOnly } : path,
    });
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    // Initialization may fail before the first operation observes it.
    void this.ready.catch(() => {});
    const fail = (error: Error) => {
      this.failure = error;
      readyReject(error);
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
      this.live.length = 0;
      this.payload.length = 0;
      this.interactive.length = 0;
      this.background.length = 0;
      this.inFlight = undefined;
    };
    this.worker.on(
      'message',
      (message: {
        ready?: boolean;
        id?: number;
        result?: unknown;
        error?: StorageErrorInfo | string;
        maintenance?: StorageMaintenance;
      }) => {
        if (message.ready !== undefined) {
          if (message.ready) {
            this.lastMaintenance = message.maintenance ?? null;
            readyResolve();
          } else fail(storageError(message.error ?? 'Storage worker failed'));
        } else if (message.id !== undefined) {
          const entry = this.pending.get(message.id);
          if (!entry) return;
          this.pending.delete(message.id);
          this.inFlight = undefined;
          if (message.error) entry.reject(storageError(message.error));
          else entry.resolve(message.result);
          // Let completion writes queued by the caller run before another history batch.
          setImmediate(() => this.pump());
        }
      },
    );
    this.worker.on('error', fail);
    this.worker.on('exit', (code) => {
      if (code !== 0 || this.pending.size) fail(new Error(`Storage worker exited (${code})`));
    });
  }
  async waitUntilReady(): Promise<void> {
    await this.ready;
    if (this.failure) throw this.failure;
  }
  private pump(): void {
    if (this.inFlight !== undefined || this.failure) return;
    // One proxy request can produce two record writes. Leave room for both while
    // giving Pi a turn before it would otherwise have to wait for the record queue to drain.
    const payloadTurn = this.recordTurns >= 2;
    const writes = payloadTurn ? this.payload : this.live;
    const otherWrites = payloadTurn ? this.live : this.payload;
    const job =
      writes.shift() ?? otherWrites.shift() ?? this.interactive.shift() ?? this.background.shift();
    if (!job) return;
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
      this.worker.postMessage({ id: job.id, method: job.method, args });
      if (job.priority === 'payload') this.recordTurns = 0;
      else if (job.priority === 'live') this.recordTurns = Math.min(this.recordTurns + 1, 2);
    } catch (error) {
      this.pending.get(job.id)?.reject(error as Error);
      this.pending.delete(job.id);
      this.inFlight = undefined;
      setImmediate(() => this.pump());
    }
  }
  private async call<T>(
    method: string,
    args: unknown[],
    priority: StoragePriority = 'background',
    budgetMs?: number,
  ): Promise<T> {
    if (this.closing && method !== 'close') throw new Error('Storage is closing');
    const enqueuedAt = performance.now();
    await this.ready;
    if (this.failure) throw this.failure;
    return new Promise<T>((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      const queue = this[priority];
      queue.push({
        id,
        method,
        priority,
        args,
        ...(budgetMs === undefined ? {} : { budget: { ms: budgetMs, at: enqueuedAt } }),
      });
      this.pump();
    });
  }
  private async read<T>(method: string, args: unknown[]): Promise<T> {
    await this.ready;
    if (this.closing) throw new Error('Storage is closing');
    if (this.readOnly || this.path === ':memory:') return this.call<T>(method, args, 'interactive');
    this.reader ??= new AsyncStorage(this.path, true);
    return this.reader.call<T>(method, args, 'interactive');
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
    return this.call('readPiPayload', [key], 'interactive');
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
  list(sessionIds?: string[]): Promise<ReturnType<Storage['list']>> {
    return this.read('list', [sessionIds]);
  }
  backfillAudit(): Promise<ReturnType<Storage['backfillAudit']>> {
    return this.call('backfillAudit', [], 'live');
  }
  auditBranchId(
    ...args: Parameters<Storage['auditBranchId']>
  ): Promise<ReturnType<Storage['auditBranchId']>> {
    return this.call('auditBranchId', args, 'live');
  }
  async homeSummaryPage(
    ...args: Parameters<Storage['homeSummaryPage']>
  ): Promise<ReturnType<Storage['homeSummaryPage']>> {
    const page = await this.read<ReturnType<Storage['homeSummaryPage']>>('homeSummaryPage', args);
    const sessions = page.rows
      .filter((row) => row.titleNeedsContext && !row.titleResolved)
      .map((row) => row.sessionId);
    if (sessions.length && !this.pendingHomeTitles) {
      this.pendingHomeTitles = this.call<void>('requestHomeTitles', [sessions])
        .catch(() => {})
        .finally(() => {
          this.pendingHomeTitles = undefined;
        });
    }
    return page;
  }
  refreshHomeCache(limit = 4): Promise<ReturnType<Storage['refreshHomeCache']>> {
    return this.call('refreshHomeCache', [limit]);
  }
  homeOverviewSnapshot(): Promise<ReturnType<Storage['homeOverviewSnapshot']>> {
    return this.call('homeOverviewSnapshot', [], 'interactive');
  }
  sessionRecordPage(
    ...args: Parameters<Storage['sessionRecordPage']>
  ): Promise<ReturnType<Storage['sessionRecordPage']>> {
    return this.read('sessionRecordPage', args);
  }
  homeSessionPage(
    ...args: Parameters<Storage['homeSessionPage']>
  ): Promise<ReturnType<Storage['homeSessionPage']>> {
    return this.call('homeSessionPage', args, 'interactive');
  }
  previousRecordId(id: string): Promise<string | undefined> {
    return this.read('previousRecordId', [id]);
  }
  compareRequests(
    ...args: Parameters<Storage['compareRequests']>
  ): Promise<ReturnType<Storage['compareRequests']>> {
    return this.call('compareRequests', args, 'interactive');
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
  bindPiRoot(...args: Parameters<Storage['bindPiRoot']>): Promise<boolean> {
    return this.call('bindPiRoot', args);
  }
  putPiSource(
    ...args: Parameters<Storage['putPiSource']>
  ): Promise<ReturnType<Storage['putPiSource']>> {
    return this.call('putPiSource', args);
  }
  listPiSourceRefs(): Promise<ReturnType<Storage['listPiSourceRefs']>> {
    return this.call('listPiSourceRefs', [], 'interactive');
  }
  piHistoryRevision(
    ...args: Parameters<Storage['piHistoryRevision']>
  ): Promise<ReturnType<Storage['piHistoryRevision']>> {
    return this.call('piHistoryRevision', args, 'interactive');
  }
  listPiSources(
    sourceIds?: Parameters<Storage['listPiSources']>[0],
  ): Promise<ReturnType<Storage['listPiSources']>> {
    // 一次 worker 往返：批量与全量都由 Storage 内部处理，不再逐来源循环。
    return this.call('listPiSources', [sourceIds], 'interactive');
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
    return this.call('getPiSourceRef', args, 'interactive');
  }
  getPiProgress(
    ...args: Parameters<Storage['getPiProgress']>
  ): Promise<ReturnType<Storage['getPiProgress']>> {
    return this.call('getPiProgress', args, 'interactive');
  }
  getPiCheckpoint(
    ...args: Parameters<Storage['getPiCheckpoint']>
  ): Promise<ReturnType<Storage['getPiCheckpoint']>> {
    return this.call('getPiCheckpoint', args, 'interactive');
  }
  savePiVerifiedFile(
    ...args: Parameters<Storage['savePiVerifiedFile']>
  ): Promise<ReturnType<Storage['savePiVerifiedFile']>> {
    return this.call('savePiVerifiedFile', args);
  }

  listPiGenerations(
    ...args: Parameters<Storage['listPiGenerations']>
  ): Promise<ReturnType<Storage['listPiGenerations']>> {
    return this.call('listPiGenerations', args, 'interactive');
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
    return this.call('lastSessionCostTotals', []);
  }
  async listSessionCostTotals(): Promise<ReturnType<Storage['listSessionCostTotals']>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const sources = await this.call<ReturnType<Storage['sessionCostPreparation']>>(
        'sessionCostPreparation',
        [],
      );
      for (const source of sources) {
        const token = String(++this.costBatchId);
        try {
          while (
            !(await this.call<boolean>('prepareSessionCostBatch', [
              token,
              source.id,
              source.identity,
            ]))
          ) {}
        } finally {
          await this.call('cancelCostBatch', [token]);
        }
      }
      const token = String(++this.costBatchId);
      try {
        for (;;) {
          const step = await this.call<ReturnType<Storage['nextTotalsBatch']>>('nextTotalsBatch', [
            token,
          ]);
          if (!step.done) continue;
          if (step.result != null) return step.result;
          break;
        }
      } finally {
        await this.call('cancelTotalsBatch', [token]);
      }
    }
    throw new SessionCostHistoryChangedError();
  }
  capturedPiSessions(): Promise<ReturnType<Storage['capturedPiSessions']>> {
    return this.call('capturedPiSessions', []);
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
    return this.call('listPiEntryPreview', args, 'interactive');
  }
  /**
   * One page of full history entries. The caller drives the cursor and passes `revision` back as
   * `expectedRevision`; nothing is retried implicitly, so a changed history is reported instead of
   * silently mixed with the pages already read.
   */
  listPiEntriesBatch(
    ...args: Parameters<Storage['listPiEntriesBatch']>
  ): Promise<ReturnType<Storage['listPiEntriesBatch']>> {
    return this.call('listPiEntriesBatch', args, 'interactive');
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
        const batch = await this.call<ReturnType<Storage['listPiEntries']>>(
          'listPiEntries',
          [sourceId, after, 32],
          'interactive',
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
  cleanupMissingPiSource(
    ...args: Parameters<Storage['cleanupMissingPiSource']>
  ): Promise<ReturnType<Storage['cleanupMissingPiSource']>> {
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
    return this.call('getPiSyncState', args);
  }
  close(): Promise<void> {
    clearInterval(this.maintenanceTimer);
    this.closing = true;
    this.closed ??= (async () => {
      try {
        await this.ready.catch(() => {});
        if (!this.failure) await this.call('close', []);
      } finally {
        await this.reader?.close();
        await this.worker.terminate();
      }
    })();
    return this.closed;
  }
}
