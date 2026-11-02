import { Worker } from 'node:worker_threads';
import type { Completion, CreateRecord, Storage } from './storage.ts';

export class AsyncStorage {
  private readonly worker: Worker;
  private readonly ready: Promise<void>;
  private nextId = 0;
  private failure: Error | undefined;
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
          if (message.error) entry.reject(new Error(message.error));
          else entry.resolve(message.result);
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
  private async call<T>(method: string, ...args: unknown[]): Promise<T> {
    await this.ready;
    if (this.failure) throw this.failure;
    return new Promise<T>((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.worker.postMessage({ id, method, args });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  create(input: CreateRecord): Promise<void> {
    return this.call('create', input);
  }
  complete(id: string, completion: Completion): Promise<void> {
    return this.call('complete', id, completion);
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
  async close(): Promise<void> {
    try {
      await this.ready.catch(() => {});
      if (!this.failure) await this.call('close');
    } finally {
      await this.worker.terminate();
    }
  }
}
