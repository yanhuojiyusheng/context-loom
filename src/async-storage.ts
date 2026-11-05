import { Worker } from 'node:worker_threads';
import type { Completion, CreateRecord, Storage } from './storage.ts';

export class AsyncStorage {
  private readonly worker: Worker;
  private readonly ready: Promise<void>;
  private nextId = 0;
  private failure: Error | undefined;
  private inFlight: number | undefined;
  private closing = false;
  private closed: Promise<void> | undefined;
  private readonly live: { id: number; method: string; args: unknown[] }[] = [];
  private readonly background: { id: number; method: string; args: unknown[] }[] = [];
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  constructor(path: string) {
    this.worker = new Worker(new URL('./storage-worker.ts', import.meta.url), { workerData: path });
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
      this.background.length = 0;
      this.inFlight = undefined;
    };
    this.worker.on(
      'message',
      (message: { ready?: boolean; id?: number; result?: unknown; error?: string }) => {
        if (message.ready !== undefined) {
          if (message.ready) readyResolve();
          else fail(new Error(message.error));
        } else if (message.id !== undefined) {
          const entry = this.pending.get(message.id);
          if (!entry) return;
          this.pending.delete(message.id);
          this.inFlight = undefined;
          if (message.error) entry.reject(new Error(message.error));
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
    const job = this.live.shift() ?? this.background.shift();
    if (!job) return;
    this.inFlight = job.id;
    try {
      this.worker.postMessage(job);
    } catch (error) {
      this.pending.get(job.id)?.reject(error as Error);
      this.pending.delete(job.id);
      this.inFlight = undefined;
      setImmediate(() => this.pump());
    }
  }
  private async call<T>(method: string, ...args: unknown[]): Promise<T> {
    await this.ready;
    if (this.failure) throw this.failure;
    if (this.closing) throw new Error('Storage is closing');
    if (method === 'close') this.closing = true;
    return new Promise<T>((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      const queue = method === 'create' || method === 'complete' ? this.live : this.background;
      queue.push({ id, method, args });
      this.pump();
    });
  }
  create(input: CreateRecord): Promise<void> {
    return this.call('create', input);
  }
  complete(id: string, completion: Completion): Promise<void> {
    return this.call('complete', id, completion);
  }
  saveRequestCost(
    ...args: Parameters<Storage['saveRequestCost']>
  ): Promise<ReturnType<Storage['saveRequestCost']>> {
    return this.call('saveRequestCost', ...args);
  }
  savePiCost(
    ...args: Parameters<Storage['savePiCost']>
  ): Promise<ReturnType<Storage['savePiCost']>> {
    return this.call('savePiCost', ...args);
  }
  list(): Promise<ReturnType<Storage['list']>> {
    return this.call('list');
  }
  get(id: string): Promise<ReturnType<Storage['get']>> {
    return this.call('get', id);
  }
  delete(id: string): Promise<boolean> {
    return this.call('delete', id);
  }
  bindPiRoot(...args: Parameters<Storage['bindPiRoot']>): Promise<boolean> {
    return this.call('bindPiRoot', ...args);
  }
  putPiSource(
    ...args: Parameters<Storage['putPiSource']>
  ): Promise<ReturnType<Storage['putPiSource']>> {
    return this.call('putPiSource', ...args);
  }
  listPiSourceRefs(): Promise<ReturnType<Storage['listPiSourceRefs']>> {
    return this.call('listPiSourceRefs');
  }
  listPiSources(
    ...args: Parameters<Storage['listPiSources']>
  ): Promise<ReturnType<Storage['listPiSources']>> {
    return this.call('listPiSources', ...args);
  }
  beginPiGeneration(
    ...args: Parameters<Storage['beginPiGeneration']>
  ): Promise<ReturnType<Storage['beginPiGeneration']>> {
    return this.call('beginPiGeneration', ...args);
  }
  getPiProgress(
    ...args: Parameters<Storage['getPiProgress']>
  ): Promise<ReturnType<Storage['getPiProgress']>> {
    return this.call('getPiProgress', ...args);
  }
  getPiCheckpoint(
    ...args: Parameters<Storage['getPiCheckpoint']>
  ): Promise<ReturnType<Storage['getPiCheckpoint']>> {
    return this.call('getPiCheckpoint', ...args);
  }
  listPiGenerations(
    ...args: Parameters<Storage['listPiGenerations']>
  ): Promise<ReturnType<Storage['listPiGenerations']>> {
    return this.call('listPiGenerations', ...args);
  }
  commitPiBatch(
    ...args: Parameters<Storage['commitPiBatch']>
  ): Promise<ReturnType<Storage['commitPiBatch']>> {
    return this.call('commitPiBatch', ...args);
  }
  copyPiGenerationBatch(
    ...args: Parameters<Storage['copyPiGenerationBatch']>
  ): Promise<ReturnType<Storage['copyPiGenerationBatch']>> {
    return this.call('copyPiGenerationBatch', ...args);
  }
  activatePiGeneration(
    ...args: Parameters<Storage['activatePiGeneration']>
  ): Promise<ReturnType<Storage['activatePiGeneration']>> {
    return this.call('activatePiGeneration', ...args);
  }
  prunePiGenerations(
    ...args: Parameters<Storage['prunePiGenerations']>
  ): Promise<ReturnType<Storage['prunePiGenerations']>> {
    return this.call('prunePiGenerations', ...args);
  }
  discardPiGeneration(
    ...args: Parameters<Storage['discardPiGeneration']>
  ): Promise<ReturnType<Storage['discardPiGeneration']>> {
    return this.call('discardPiGeneration', ...args);
  }
  listSessionCostTotals(): Promise<ReturnType<Storage['listSessionCostTotals']>> {
    return this.call('listSessionCostTotals');
  }
  listPiEntries(
    ...args: Parameters<Storage['listPiEntries']>
  ): Promise<ReturnType<Storage['listPiEntries']>> {
    return this.call('listPiEntries', ...args);
  }
  hidePiSession(
    ...args: Parameters<Storage['hidePiSession']>
  ): Promise<ReturnType<Storage['hidePiSession']>> {
    return this.call('hidePiSession', ...args);
  }
  listHiddenPiSessions(
    ...args: Parameters<Storage['listHiddenPiSessions']>
  ): Promise<ReturnType<Storage['listHiddenPiSessions']>> {
    return this.call('listHiddenPiSessions', ...args);
  }
  restorePiSession(
    ...args: Parameters<Storage['restorePiSession']>
  ): Promise<ReturnType<Storage['restorePiSession']>> {
    return this.call('restorePiSession', ...args);
  }
  restorePiSessionForActivity(
    ...args: Parameters<Storage['restorePiSessionForActivity']>
  ): Promise<ReturnType<Storage['restorePiSessionForActivity']>> {
    return this.call('restorePiSessionForActivity', ...args);
  }
  cleanupMissingPiSource(
    ...args: Parameters<Storage['cleanupMissingPiSource']>
  ): Promise<ReturnType<Storage['cleanupMissingPiSource']>> {
    return this.call('cleanupMissingPiSource', ...args);
  }
  rebindCleanedPiSource(
    ...args: Parameters<Storage['rebindCleanedPiSource']>
  ): Promise<ReturnType<Storage['rebindCleanedPiSource']>> {
    return this.call('rebindCleanedPiSource', ...args);
  }
  setPiSyncState(
    ...args: Parameters<Storage['setPiSyncState']>
  ): Promise<ReturnType<Storage['setPiSyncState']>> {
    return this.call('setPiSyncState', ...args);
  }
  getPiSyncState(
    ...args: Parameters<Storage['getPiSyncState']>
  ): Promise<ReturnType<Storage['getPiSyncState']>> {
    return this.call('getPiSyncState', ...args);
  }
  close(): Promise<void> {
    this.closed ??= (async () => {
      try {
        await this.ready.catch(() => {});
        if (!this.failure) await this.call('close');
      } finally {
        await this.worker.terminate();
      }
    })();
    return this.closed;
  }
}
