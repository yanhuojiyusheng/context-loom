import {
  isMainThread,
  type MessagePort,
  parentPort,
  Worker,
  workerData,
} from 'node:worker_threads';
import { readPiRecordedSource } from './pi-current-files.ts';
import type { PiHistoryEntry } from './pi-history.ts';
import type { IntegritySegment } from './pi-integrity.ts';
import { type PiRequestImport, reconstructPiRequests } from './pi-reconstructed.ts';
import type { PiSource } from './storage.ts';

export type ImportJob = {
  source: PiSource;
  offset: number;
  hash: string;
  segments?: IntegritySegment[];
  maxBytes: number;
  minOffset?: number;
  entries?: PiHistoryEntry[];
};

export function runPiRequestImport(port: MessagePort, job: ImportJob, batch: boolean): void {
  let portClosed = false;
  port.once('close', () => {
    portClosed = true;
  });
  void (async () => {
    if (portClosed) return;
    const parsed = job.entries
      ? { entries: job.entries, header: { id: job.source.sessionId } }
      : (
          await readPiRecordedSource(job.source, {
            maxBytes: job.maxBytes,
            limitBytes: job.offset,
            ...(job.hash.startsWith('segments:')
              ? { segments: job.segments ?? [] }
              : { expectedHash: job.hash }),
          })
        ).parsed;
    if (portClosed) return;
    if (parsed.header?.id !== job.source.sessionId)
      throw new Error('Pi import session identity changed');
    let count = 0;
    let requests: PiRequestImport[] = [];
    let transfers: PiRequestImport[] = [];
    let bytes = 0;
    const acknowledged = new Map<string, number>();
    const pendingSizes = new Map<string, number>();
    const kinds = ['messages', 'tools'] as const;
    const unitKey = (kind: string, hash: string) => `${kind}:${hash}`;
    const sizeOf = (key: string, value: unknown) => {
      const cached = pendingSizes.get(key) ?? acknowledged.get(key);
      if (cached !== undefined) return cached;
      const text = JSON.stringify(value);
      if (text === undefined) throw new Error('Pi import contains a non-JSON unit');
      const size = Buffer.byteLength(text);
      if (pendingSizes.size >= 65536) pendingSizes.clear();
      pendingSizes.set(key, size);
      return size;
    };
    const prepare = (input: PiRequestImport): PiRequestImport => {
      if (!batch) return input;
      let omitted = 0;
      const request = { ...input.request };
      for (const kind of kinds) {
        const values = input.request[kind];
        if (!Array.isArray(values)) continue;
        request[kind] = values.map((value: unknown, index) => {
          const hash = input.unitHashes[kind][index];
          if (!hash) throw new Error('Pi import unit hash is missing');
          const key = unitKey(kind, hash);
          const size = sizeOf(key, value);
          if (acknowledged.has(key)) {
            omitted += size - 4; // An omitted array value serializes as null in the byte budget.
            return undefined;
          }
          return value;
        });
      }
      return { ...input, request, serializedBytes: input.serializedBytes - omitted };
    };
    const send = (values: PiRequestImport[], full = false) =>
      new Promise<'continue' | { retryFull: true }>((resolve, reject) => {
        const disconnected = () => reject(new Error('Pi request import disconnected'));
        port.once('close', disconnected);
        port.once('message', (response: 'continue' | { retryFull: true }) => {
          port.off('close', disconnected);
          resolve(response);
        });
        port.postMessage(batch ? { requests: values, full } : { request: values[0] });
      });
    const flush = async () => {
      if (!requests.length) return;
      const response = await send(transfers);
      if (response !== 'continue') {
        acknowledged.clear();
        // Garbage collection may have removed an earlier acknowledged unit. Resend one full
        // call at a time, retaining the normal bounded-write and oversized-single-call rules.
        for (const request of requests) await send([request], true);
      }
      for (const request of requests)
        for (const kind of kinds) {
          const values = request.request[kind];
          if (!Array.isArray(values)) continue;
          for (const [index, hash] of request.unitHashes[kind].entries()) {
            const key = unitKey(kind, hash);
            const size = sizeOf(key, values[index]);
            if (acknowledged.size >= 65536) acknowledged.clear();
            acknowledged.set(key, size);
          }
        }
      count += requests.length;
      requests = [];
      transfers = [];
      bytes = 0;
      pendingSizes.clear();
    };
    for (const request of reconstructPiRequests(job.source, parsed.entries, job.minOffset ?? 0)) {
      if (portClosed) return;
      if (request.entryOffset < (job.minOffset ?? 0)) continue;
      if (requests.length >= 16) await flush();
      let transfer = prepare(request);
      if (requests.length && bytes + transfer.serializedBytes > 1024 * 1024) {
        await flush();
        transfer = prepare(request);
      }
      requests.push(request);
      transfers.push(transfer);
      bytes += transfer.serializedBytes;
      if (!batch) await flush();
    }
    await flush();
    if (!portClosed) port.postMessage({ done: count });
    port.close();
  })().catch((error) => {
    if (!portClosed) port.postMessage({ error: String(error) });
    port.close();
  });
}

if (!isMainThread && workerData?.piRequestImport && parentPort)
  runPiRequestImport(parentPort, workerData.job as ImportJob, workerData.batch === true);

/** One accepted storage operation at a time; each job keeps its own acknowledgement state. */
export function importPiFileRequests(
  job: ImportJob,
  save: (input: PiRequestImport) => Promise<unknown>,
  signal: AbortSignal,
  saveBatch?: (inputs: readonly PiRequestImport[]) => Promise<unknown>,
  openPort?: (job: ImportJob, batch: boolean) => MessagePort,
  onDisconnect?: () => Promise<Error | undefined> | Error | undefined,
): Promise<number> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Sync stopped'));
      return;
    }
    const batch = saveBatch !== undefined;
    const port = openPort?.(job, batch);
    const worker =
      port ??
      new Worker(new URL(import.meta.url), {
        workerData: { piRequestImport: true, job, batch },
      });
    let settled = false;
    let pending = Promise.resolve<unknown>(undefined);
    const finish = (error?: Error, count?: number) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      if (worker instanceof Worker) void worker.terminate().catch(() => {});
      else worker.close();
      void pending.then(() => (error ? reject(error) : resolve(count ?? 0)), reject);
    };
    const abort = () => finish(new Error('Sync stopped'));
    signal.addEventListener('abort', abort, { once: true });
    worker.on(
      'message',
      (message: {
        request?: PiRequestImport;
        requests?: PiRequestImport[];
        full?: boolean;
        done?: number;
        error?: string;
      }) => {
        if (settled) return;
        if (message.request || message.requests) {
          const request = message.request;
          const requests = message.requests;
          pending = Promise.resolve().then(() => {
            if (signal.aborted) return undefined;
            if (requests && saveBatch) return saveBatch(requests);
            if (request) return save(request);
            throw new Error('Pi request import batch has no storage callback');
          });
          void pending.then(
            () => {
              if (!settled) worker.postMessage('continue');
            },
            (error: unknown) => {
              if (
                !settled &&
                !message.full &&
                error instanceof Error &&
                error.name === 'PiImportUnitMissingError'
              ) {
                pending = Promise.resolve();
                worker.postMessage({ retryFull: true });
              } else finish(error instanceof Error ? error : new Error(String(error)));
            },
          );
        } else if (message.error) finish(new Error(message.error));
        else if (typeof message.done === 'number') finish(undefined, message.done);
      },
    );
    worker.once('error', (error) => finish(error));
    if (worker instanceof Worker) {
      worker.once('exit', (code) => finish(new Error(`Pi request import worker exited (${code})`)));
    } else {
      worker.once('close', () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abort);
        void Promise.resolve(onDisconnect?.())
          .catch(() => undefined)
          .then((reason) => {
            const error = signal.aborted
              ? new Error('Sync stopped')
              : (reason ?? new Error('Pi request import worker disconnected'));
            return pending.then(() => reject(error), reject);
          });
      });
    }
  });
}
