import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { AsyncStorage } from './async-storage.ts';
import { PiHistoryParser, type PiRecord } from './pi-history.ts';
import type { PiEntry, PiSyncState } from './storage.ts';

type Snapshot = {
  sessionId: string;
  header: PiRecord;
  /** Bytes submitted to the JSON parser, excluding the verified checkpoint prefix. */
  parsedBytes: number;
  legacy: boolean;
  identity: string;
  hash: string;
  /** Bytes through the last complete line; the tail is left for the next scan. */
  offset: number;
  size: number;
  prefixHash: string | undefined;
  fullHash: string | undefined;
};
type Job = {
  path: string;
  root: string;
  maxBytes: number;
  metadataOnly?: boolean;
  batchEntries?: number;
  resumeOffset?: number;
  /** Header from discovery; resumed candidates are activated only after their full hash matches. */
  header?: PiRecord;
  prefixLength?: number;
  /** Read the discovered snapshot; a later append belongs to the next scan. */
  limitBytes?: number;
};
type EntryBatch = { entries: PiEntry[]; offset: number };
const identity = (s: { dev: number; ino: number }) => `${s.dev}:${s.ino}`;
const digestOf = (hash: ReturnType<typeof createHash>) => hash.digest('hex');
const readChunk = 1024 * 1024;
// These two flags do not exist on every platform (Windows has neither), and a missing
// constant is `undefined`, which a bitwise OR silently turns into 0 — a plain open.
const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * True when `resolved` is strictly inside `root`. Both separators are rejected on every
 * platform: `path.win32.relative` returns `..\\name` and `isAbsolute` does not catch it.
 * The path API is injectable so the Windows rules can be unit-tested on any host.
 */
export function isInsideSyncRoot(
  root: string,
  resolved: string,
  api: { relative: typeof relative; isAbsolute: typeof isAbsolute } = { relative, isAbsolute },
): boolean {
  const rel = api.relative(root, resolved);
  if (rel === '' || rel === '..' || /^\.\.[\\/]/.test(rel)) return false;
  // A different volume yields an absolute "relative" path; so does a UNC share.
  return !api.isAbsolute(rel) && !/^[A-Za-z]:[\\/]/.test(rel) && !rel.startsWith('\\\\');
}

/**
 * Resolve the file actually held open. Linux can ask the descriptor itself, which is immune
 * to a parent directory being swapped mid-open; elsewhere we resolve the path and rely on the
 * dev:ino comparison against the pre-open lstat to prove it is the same file.
 */
async function openedPath(handle: { fd: number }, path: string): Promise<string> {
  if (process.platform === 'linux') {
    try {
      return await realpath(`/proc/self/fd/${handle.fd}`);
    } catch {
      // No procfs (unusual container): fall through to the path-based check.
    }
  }
  return await realpath(path);
}

// Reads are chunked so a large history never has to fit in one buffer.
async function digestRange(
  handle: Awaited<ReturnType<typeof open>>,
  length: number,
  inspect?: (chunk: Buffer) => void,
): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(readChunk, Math.max(1, length)));
  let position = 0;
  while (position < length) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, length - position),
      position,
    );
    if (!bytesRead) throw new Error('File truncated during hash');
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    inspect?.(chunk);
    position += bytesRead;
  }
  return digestOf(hash);
}

// Reads are chunked so a large history never has to fit in one buffer.
async function snapshot(
  job: Job,
  onBatch?: (batch: EntryBatch) => Promise<void>,
): Promise<Snapshot> {
  const before = await lstat(job.path);
  if (!before.isFile() || before.size > job.maxBytes)
    throw new Error('File exceeds limit or is not regular');
  const handle = await open(job.path, openFlags);
  let parser = new PiHistoryParser(undefined, { rawOnly: true });
  const buffer = Buffer.allocUnsafe(Math.min(readChunk, Math.max(1, before.size)));
  let position = 0;
  const readHash = createHash('sha256');
  const size = job.limitBytes ?? before.size;
  let parsedBytes = 0;
  let batchOffset = job.resumeOffset ?? 0;
  try {
    // Check the opened file: a parent directory may have been replaced between lstat and open.
    // On Linux the descriptor itself is authoritative; elsewhere realpath plus the dev:ino
    // comparison below is the strongest check available. The root is resolved the same way:
    // on macOS /var is a symlink to /private/var and on Windows short names expand, so an
    // unresolved root would reject every file.
    const [resolved, root] = await Promise.all([openedPath(handle, job.path), realpath(job.root)]);
    if (!isInsideSyncRoot(root, resolved)) throw new Error('File outside sync root');
    const opened = await handle.stat();
    if (identity(opened) !== identity(before) || !opened.isFile()) throw new Error('File replaced');
    if (!Number.isSafeInteger(size) || size < 0 || size > before.size)
      throw new Error('Invalid snapshot size');
    const resumeOffset = job.resumeOffset ?? 0;
    if (!Number.isSafeInteger(resumeOffset) || resumeOffset < 0 || resumeOffset > size)
      throw new Error('Invalid resume offset');
    if (resumeOffset > 0 && (job.header?.version === 2 || job.header?.version === 3)) {
      let line = 0;
      let lastByte: number | undefined;
      // Count line numbers with bounded memory. Prefix JSON and its IDs stay in storage;
      // the complete-file hash below still validates the resumed candidate before activation.
      await digestRange(handle, resumeOffset, (chunk) => {
        readHash.update(chunk);
        for (const byte of chunk) if (byte === 10) line++;
        lastByte = chunk.at(-1);
      });
      if (lastByte !== 10) throw new Error('Resume offset is not a complete-line boundary');
      parser = new PiHistoryParser(
        { header: job.header, offset: resumeOffset, line },
        { rawOnly: true },
      );
      position = resumeOffset;
    }
    while (position < size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - position),
        position,
      );
      if (!bytesRead) throw new Error('File truncated during read');
      position += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      readHash.update(chunk);
      parsedBytes += bytesRead;
      const parsed = parser.push(chunk);
      if (!job.metadataOnly && onBatch) {
        const pending = parsed.filter((entry) => entry.offset >= (job.resumeOffset ?? 0));
        for (let index = 0; index < pending.length; ) {
          let end = index + 1;
          // A single entry may exceed this target; it must be committed intact.
          while (end < pending.length && end - index < (job.batchEntries ?? 64)) {
            const nextOffset = pending[end + 1]?.offset ?? parser.offset;
            if (nextOffset - batchOffset > readChunk) break;
            end++;
          }
          const group = pending.slice(index, end);
          const next = pending[end]?.offset ?? parser.offset;
          await onBatch({
            entries: group.map((entry) => ({
              id: entry.id,
              parentId: entry.parentId,
              type: entry.type,
              timestamp: typeof entry.raw.timestamp === 'string' ? entry.raw.timestamp : null,
              offset: entry.offset,
              raw: entry.raw,
            })),
            offset: next,
          });
          batchOffset = next;
          index = end;
        }
      }
      parser.drain();
    }
    if (parser.finish().diagnostics.length) throw new Error('Invalid session');
    // One verification pass detects a same-size rewrite that stat cannot see. Everything
    // else reuses the digest of the bytes already read, so a scan is not a 4-pass read.
    const whole = digestOf(readHash);
    if ((await digestRange(handle, size)) !== whole) throw new Error('File changed during read');
    const hash = parser.offset === size ? whole : await digestRange(handle, parser.offset);
    if (job.prefixLength !== undefined && job.prefixLength > size)
      throw new Error('File truncated before watermark');
    const prefixHash =
      job.prefixLength === undefined
        ? undefined
        : job.prefixLength === size
          ? whole
          : await digestRange(handle, job.prefixLength);
    const fullHash = job.prefixLength === undefined ? undefined : whole;
    const after = await handle.stat();
    const sessionId = parser.sessionId;
    const header = parser.finish().header;
    if (
      !sessionId ||
      !header ||
      identity(before) !== identity(after) ||
      after.size < before.size ||
      (after.size === before.size &&
        (before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs))
    )
      throw new Error('File changed during read');
    return {
      sessionId,
      header,
      parsedBytes,
      legacy: header.version === undefined || header.version === 1,
      identity: identity(after),
      hash,
      offset: parser.offset,
      size,
      prefixHash,
      fullHash,
    };
  } finally {
    await handle.close();
  }
}

if (!isMainThread && workerData?.piSyncDiscovery && parentPort) {
  const port = parentPort;
  const { root, maxFiles } = workerData.piSyncDiscovery as { root: string; maxFiles: number };
  void (async () => {
    const dirs = [root];
    const paths: string[] = [];
    for (let index = 0; index < dirs.length; index++) {
      for await (const entry of await opendir(dirs[index]!)) {
        const path = join(dirs[index]!, entry.name);
        if (entry.isDirectory()) {
          if (dirs.length >= maxFiles) throw new Error('Directory limit');
          dirs.push(path);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          if (paths.length >= maxFiles) throw new Error('File limit');
          paths.push(path);
        }
      }
    }
    return paths;
  })().then(
    (paths) => {
      port.postMessage({ paths });
      port.close();
    },
    () => {
      port.postMessage({ error: 'Unable to scan sync root' });
      port.close();
    },
  );
}

function discoverFiles(root: string, maxFiles: number, signal: AbortSignal): Promise<string[]> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Sync stopped'));
      return;
    }
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { piSyncDiscovery: { root, maxFiles } },
    });
    let settled = false;
    const finish = (error?: Error, paths?: string[]) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      void worker.terminate();
      if (error) reject(error);
      else resolve(paths!);
    };
    const abort = () => finish(new Error('Sync stopped'));
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', (message: { paths?: string[]; error?: string }) => {
      if (message.paths) finish(undefined, message.paths);
      else finish(new Error(message.error ?? 'Directory discovery failed'));
    });
    worker.once('error', (error) => finish(error));
    worker.once('exit', (code) => {
      if (!settled) finish(new Error(`Discovery worker exited (${code})`));
    });
  });
}

if (!isMainThread && workerData?.piSyncSnapshot && parentPort) {
  const port = parentPort;
  const sendBatch = (batch: EntryBatch) =>
    new Promise<void>((resolve) => {
      port.once('message', resolve);
      port.postMessage({ batch });
    });
  snapshot(workerData.job as Job, sendBatch).then(
    (value) => {
      port.postMessage({ value });
      port.close();
    },
    (error) => {
      port.postMessage({ error: 'Unable to read or parse session', detail: String(error) });
      port.close();
    },
  );
}

function readSnapshot(
  job: Job,
  onBatch?: (batch: EntryBatch) => Promise<void>,
  signal?: AbortSignal,
): Promise<Snapshot> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Sync stopped'));
      return;
    }
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { piSyncSnapshot: true, job },
    });
    let settled = false;
    let batchPending = Promise.resolve();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      // Finish the one batch already accepted by storage before reporting stopped.
      void batchPending.then(() => reject(new Error('Sync stopped')), reject);
    };
    signal?.addEventListener('abort', abort, { once: true });
    worker.on(
      'message',
      (message: { value?: Snapshot; batch?: EntryBatch; error?: string; detail?: string }) => {
        if (settled) return;
        if (message.batch) {
          batchPending = Promise.resolve().then(() => {
            if (!signal?.aborted) return onBatch?.(message.batch!);
          });
          void batchPending.then(
            () => {
              if (!settled) worker.postMessage('continue');
            },
            (error) => {
              settled = true;
              cleanup();
              void worker.terminate();
              reject(error);
            },
          );
          return;
        }
        settled = true;
        cleanup();
        if (message.value) resolve(message.value);
        else reject(new Error(message.detail ?? message.error ?? 'Snapshot failed'));
      },
    );
    worker.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    worker.once('exit', (code) => {
      cleanup();
      if (!settled) reject(new Error(`Snapshot worker exited (${code})`));
    });
  });
}

type Store = Pick<
  AsyncStorage,
  | 'bindPiRoot'
  | 'listPiSources'
  | 'listPiGenerations'
  | 'putPiSource'
  | 'beginPiGeneration'
  | 'commitPiBatch'
  | 'copyPiGenerationBatch'
  | 'activatePiGeneration'
  | 'listHiddenPiSessions'
  | 'prunePiGenerations'
  | 'discardPiGeneration'
  | 'hidePiSession'
  | 'getPiSyncState'
  | 'setPiSyncState'
>;
export type PiSyncOptions = {
  roots: string[];
  intervalMs?: number;
  maxFileBytes?: number;
  batchEntries?: number;
  maxFiles?: number;
};

/** Explicit roots only. Does not start until start() or scan() is called. */
export class PiSync {
  private running: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private controller = new AbortController();
  private readonly storage: Store;
  private readonly options: PiSyncOptions;
  private readonly maxFileBytes: number;
  private readonly batchEntries: number;
  private readonly maxFiles: number;
  private readonly committed = new Map<string, { hash: string; path: string; root: string }>();
  constructor(storage: Store, options: PiSyncOptions) {
    this.storage = storage;
    this.options = options;
    this.maxFileBytes = options.maxFileBytes ?? 256 * 1024 * 1024;
    this.batchEntries = options.batchEntries ?? 64;
    this.maxFiles = options.maxFiles ?? 10000;
    if (
      ![this.maxFileBytes, this.batchEntries, this.maxFiles, options.intervalMs ?? 30000].every(
        (n) => Number.isSafeInteger(n) && n > 0,
      )
    )
      throw new Error('Invalid sync limits');
  }
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.scan().catch(() => {});
    this.timer = setInterval(() => {
      void this.scan().catch(() => {});
    }, this.options.intervalMs ?? 30000);
    this.timer.unref();
  }
  scan(mode: 'all' | 'failed' = 'all'): Promise<void> {
    if (this.running) return this.running;
    this.stopped = false;
    this.controller = new AbortController();
    this.running = this.run(mode).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
  async stop(timeoutMs = 5000): Promise<void> {
    this.stopped = true;
    this.controller.abort();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.running,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Pi sync stop timed out; pending storage batch retained')),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  /** Call only while scans are stopped and the session is already hidden. */
  async establishHideBaseline(sourceId: string): Promise<boolean> {
    try {
      const sources = await this.storage.listPiSources();
      const source = sources.find((item) => item.id === sourceId);
      if (
        !source ||
        source.status !== 'available' ||
        sources.filter((item) => item.sessionId === source.sessionId).length !== 1
      )
        return false;
      const active = (await this.storage.listPiGenerations(sourceId)).find((item) => item.active);
      if (!active?.checkpoint?.hash) return false;
      const snapshot = await readSnapshot({
        path: String(source.path),
        root: String(source.root),
        maxBytes: this.maxFileBytes,
        metadataOnly: true,
        prefixLength: active.offset,
      });
      if (
        snapshot.sessionId !== source.sessionId ||
        snapshot.identity !== source.identity ||
        snapshot.prefixHash !== active.checkpoint.hash ||
        !snapshot.fullHash
      )
        return false;
      await this.storage.hidePiSession(String(source.sessionId), {
        sourceId,
        generation: active.generation,
        offset: snapshot.size,
        identity: String(source.identity),
        hash: snapshot.fullHash,
      });
      return true;
    } catch {
      return false;
    }
  }
  private async run(mode: 'all' | 'failed'): Promise<void> {
    const previousState = await this.storage.getPiSyncState();
    const retry = mode === 'failed' ? (previousState?.failures ?? []) : undefined;
    const state: PiSyncState = {
      phase: 'scanning',
      completed: 0,
      failed: 0,
      error: null,
      failures: [],
    };
    const read = (job: Job, onBatch?: (batch: EntryBatch) => Promise<void>) =>
      readSnapshot(job, onBatch, this.controller.signal);
    const update = () => this.storage.setPiSyncState({ ...state });
    const fail = (root: string, path?: string) => {
      if (state.failures!.some((item) => item.root === root && item.path === path)) return;
      state.failures!.push({ root, ...(path ? { path } : {}) });
      state.failed = state.failures!.length;
      state.error = 'One or more sources could not be synced';
    };
    await update();
    const candidates: {
      path: string;
      root: string;
      configured: string;
      snapshot: Snapshot;
    }[] = [];
    const seen = new Set<string>();
    const completeRoots = new Set<string>();
    let discovered = 0;
    try {
      const previousSources = await this.storage.listPiSources();
      for (const configured of this.options.roots) {
        if (this.stopped) break;
        if (retry && !retry.some((item) => item.root === configured)) continue;
        try {
          const root = await realpath(configured);
          const partial =
            retry !== undefined && !retry.some((item) => item.root === configured && !item.path);
          const rootIdentity = identity(await stat(root));
          if (!(await this.storage.bindPiRoot(root, rootIdentity)))
            throw new Error('Sync root identity changed');
          let rootComplete = true;
          const paths = await discoverFiles(root, this.maxFiles, this.controller.signal);
          for (const path of paths) {
            if (this.stopped) break;
            if (partial && !retry?.some((item) => item.root === configured && item.path === path))
              continue;
            if (++discovered > this.maxFiles) throw new Error('File limit');
            try {
              const previous = previousSources.find(
                (item) => item.path === path && item.root === root && item.status !== 'cleaned',
              );
              const active = previous
                ? (await this.storage.listPiGenerations(String(previous.id))).find(
                    (item) => item.active,
                  )
                : undefined;
              const modern =
                active?.checkpoint?.header?.version === 2 ||
                active?.checkpoint?.header?.version === 3;
              const job = { path, root, maxBytes: this.maxFileBytes, metadataOnly: true };
              let value: Snapshot | undefined;
              if (modern && active) {
                try {
                  const resumed = await read({
                    ...job,
                    header: active.checkpoint!.header!,
                    resumeOffset: active.offset,
                    prefixLength: active.offset,
                  });
                  if (
                    resumed.identity === previous?.identity &&
                    resumed.prefixHash === active.checkpoint?.hash
                  )
                    value = resumed;
                } catch {
                  // A rewrite or truncation needs a fresh candidate, never a reused prefix.
                }
              }
              value ??= await read(job);
              if (!seen.has(value.identity)) {
                seen.add(value.identity);
                candidates.push({
                  path,
                  root,
                  configured,
                  snapshot: {
                    sessionId: value.sessionId,
                    header: value.header,
                    parsedBytes: value.parsedBytes,
                    legacy: value.legacy,
                    identity: value.identity,
                    hash: value.hash,
                    offset: value.offset,
                    size: value.size,
                    prefixHash: value.prefixHash,
                    fullHash: value.fullHash,
                  },
                });
              }
            } catch {
              rootComplete = false;
              fail(configured, path);
            }
          }
          // A partial retry cannot certify disappearance or establish a hidden-activity proof.
          if (partial) {
            for (const target of retry ?? []) {
              if (target.root === configured && target.path && !paths.includes(target.path))
                fail(configured, target.path);
            }
          }
          if (identity(await stat(root)) !== rootIdentity || (await realpath(configured)) !== root)
            throw new Error('Sync root changed during scan');
          if (rootComplete && !partial && !this.stopped) completeRoots.add(root);
        } catch {
          fail(configured);
        }
      }
      const sources = await this.storage.listPiSources();
      if (!this.stopped) {
        for (const source of sources) {
          if (
            source.status === 'available' &&
            completeRoots.has(String(source.root)) &&
            !seen.has(String(source.identity))
          ) {
            await this.storage.putPiSource({
              id: String(source.id),
              sessionId: String(source.sessionId),
              path: String(source.path),
              root: String(source.root),
              identity: String(source.identity),
              status: 'missing',
            });
            this.committed.delete(String(source.id));
          }
        }
      }
      const counts = new Map<string, Set<string>>();
      for (const source of sources) {
        const session = String(source.sessionId),
          id = String(source.identity);
        if (!counts.has(session)) counts.set(session, new Set());
        counts.get(session)!.add(id);
      }
      for (const candidate of candidates) {
        const { sessionId, identity: id } = candidate.snapshot;
        if (!counts.has(sessionId)) counts.set(sessionId, new Set());
        counts.get(sessionId)!.add(id);
      }
      state.phase = 'importing';
      await update();
      for (const candidate of candidates) {
        if (this.stopped) break;
        const metadata = candidate.snapshot;
        const id = createHash('sha256').update(metadata.identity).digest('hex');
        // Cleanup tombstones also reject late writes. Rediscovery cannot lift that fence.
        if (
          sources.some(
            (source) => source.status === 'cleaned' && source.sessionId === metadata.sessionId,
          )
        ) {
          this.committed.delete(id);
          continue;
        }
        if ((counts.get(metadata.sessionId)?.size ?? 0) > 1)
          fail(candidate.configured, candidate.path);
        const cached = this.committed.get(id);
        if (
          cached?.hash === metadata.hash &&
          cached.path === candidate.path &&
          cached.root === candidate.root
        ) {
          while (!this.stopped && (await this.storage.prunePiGenerations(id, this.batchEntries)))
            await new Promise<void>((resolve) => setImmediate(resolve));
          state.completed++;
          continue;
        }
        let generation: number | undefined;
        try {
          await this.storage.putPiSource({
            id,
            sessionId: metadata.sessionId,
            path: candidate.path,
            root: candidate.root,
            identity: metadata.identity,
            status: 'available',
          });
          const generations = await this.storage.listPiGenerations(id);
          // After a restart the in-memory cache above is empty, but an identical hash means the
          // active generation already holds every entry of this file. Re-importing would churn
          // the whole history for nothing. A hidden session with an unverified baseline still
          // needs the full path, because that is where its proof is established.
          const current = generations.find((item) => item.active);
          const pendingHidden = (await this.storage.listHiddenPiSessions()).some(
            (item) =>
              item.sessionId === metadata.sessionId && typeof item.baselineHash === 'string',
          );
          if (
            !pendingHidden &&
            current?.offset === metadata.offset &&
            current.checkpoint?.hash === metadata.hash
          ) {
            while (!this.stopped && (await this.storage.prunePiGenerations(id, this.batchEntries)))
              await new Promise<void>((resolve) => setImmediate(resolve));
            this.committed.set(id, {
              hash: metadata.hash,
              path: candidate.path,
              root: candidate.root,
            });
            state.completed++;
            continue;
          }
          const resumed = generations.findLast(
            (item) =>
              !item.active &&
              item.checkpoint?.hash === metadata.hash &&
              item.offset <= metadata.offset,
          );
          const active = generations.find((item) => item.active);
          const reusePrefix = !metadata.legacy && active?.checkpoint?.hash === metadata.prefixHash;
          generation = resumed?.generation ?? (await this.storage.beginPiGeneration(id));
          const currentGeneration = generation;
          let offset = resumed?.offset ?? 0;
          const checkpoint = { hash: metadata.hash, header: metadata.header };
          while (reusePrefix && active && offset < active.offset) {
            if (this.stopped) throw new Error('Sync stopped');
            offset = await this.storage.copyPiGenerationBatch(
              id,
              active.generation,
              generation,
              offset,
              this.batchEntries,
              checkpoint,
            );
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          const value = await read(
            {
              path: candidate.path,
              root: candidate.root,
              maxBytes: this.maxFileBytes,
              batchEntries: this.batchEntries,
              resumeOffset: offset,
              header: metadata.header,
              limitBytes: metadata.size,
            },
            async (batch) => {
              if (this.stopped) throw new Error('Sync stopped');
              await this.storage.commitPiBatch({
                sourceId: id,
                generation: currentGeneration,
                expectedOffset: offset,
                offset: batch.offset,
                entries: batch.entries,
                checkpoint,
              });
              offset = batch.offset;
              await new Promise<void>((resolve) => setImmediate(resolve));
            },
          );
          if (this.stopped) break;
          if (
            value.identity !== metadata.identity ||
            value.hash !== metadata.hash ||
            value.sessionId !== metadata.sessionId
          )
            throw new Error('File changed during scan');
          if (offset < value.offset)
            await this.storage.commitPiBatch({
              sourceId: id,
              generation,
              expectedOffset: offset,
              offset: value.offset,
              entries: [],
              checkpoint: { hash: value.hash, header: metadata.header },
            });
          const hidden = (await this.storage.listHiddenPiSessions()).find(
            (item) => item.sourceId === id && item.sessionId === metadata.sessionId,
          );
          const baselineOffset = Number(hidden?.baselineOffset);
          const canVerifyBaseline =
            !metadata.legacy &&
            state.failed === 0 &&
            completeRoots.has(candidate.root) &&
            hidden?.baselineIdentity === metadata.identity &&
            typeof hidden.baselineHash === 'string' &&
            Number.isSafeInteger(baselineOffset) &&
            baselineOffset >= 0 &&
            baselineOffset <= value.size;
          const check = await read({
            path: candidate.path,
            root: candidate.root,
            maxBytes: this.maxFileBytes,
            metadataOnly: true,
            limitBytes: value.size,
            ...(!metadata.legacy ? { header: metadata.header, resumeOffset: value.offset } : {}),
            ...(canVerifyBaseline ? { prefixLength: baselineOffset } : {}),
          });
          if (check.identity !== value.identity || check.hash !== value.hash)
            throw new Error('File changed during import');
          const proof =
            canVerifyBaseline && check.prefixHash === hidden.baselineHash
              ? {
                  sessionId: metadata.sessionId,
                  baselineGeneration: Number(hidden.generation),
                  identity: metadata.identity,
                  offset: baselineOffset,
                  hash: hidden.baselineHash as string,
                }
              : undefined;
          if (this.stopped) break;
          await this.storage.activatePiGeneration(id, generation, proof);
          generation = undefined;
          while (!this.stopped && (await this.storage.prunePiGenerations(id, this.batchEntries)))
            await new Promise<void>((resolve) => setImmediate(resolve));
          // Retry a hidden session when a failed scan prevented proving its baseline.
          if (!(hidden?.baselineHash && !metadata.legacy && state.failed > 0))
            this.committed.set(id, {
              hash: value.hash,
              path: candidate.path,
              root: candidate.root,
            });
          state.completed++;
        } catch {
          if (this.stopped) break;
          fail(candidate.configured, candidate.path);
          if (generation !== undefined)
            await this.storage.discardPiGeneration(id, generation).catch(() => {});
        }
        await update();
      }
    } catch {
      for (const root of this.options.roots) fail(root);
    }
    if (this.stopped) {
      for (const target of previousState?.failures ?? []) fail(target.root, target.path);
    }
    state.phase = this.stopped ? 'stopped' : state.failed ? 'failed' : 'idle';
    await update();
  }
}
