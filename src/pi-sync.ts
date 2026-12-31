import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isMainThread,
  MessageChannel,
  type MessagePort,
  parentPort,
  Worker,
  workerData,
} from 'node:worker_threads';
import type { AsyncStorage } from './async-storage.ts';
import { defaultPiMaxFileBytes, formatByteSize } from './pi-current-limits.ts';
import {
  hydratePiEntries,
  type PiHistoryEntry,
  PiHistoryParser,
  type PiRecord,
  type PiSkippedNullLines,
} from './pi-history.ts';
import {
  appendSegment,
  hashSegment,
  type IntegritySegment,
  type PiScanStamp,
  piScanStamp,
  segmentFingerprint,
  verifySegments,
} from './pi-integrity.ts';
import type { PiRequestImport } from './pi-reconstructed.ts';
import type { ImportJob } from './pi-request-import.ts';
import { withoutReadDeadline } from './read-deadline.ts';
import type {
  PiCleanupDiscovery,
  PiEntry,
  PiSource,
  PiSyncState,
  VerifiedPiRoot,
} from './storage.ts';
import { isTransientStorageError } from './storage-errors.ts';

type Snapshot = {
  sessionId: string;
  sessionName?: string;
  header: PiRecord;
  /** Bytes submitted to the JSON parser, excluding the verified checkpoint prefix. */
  parsedBytes: number;
  legacy: boolean;
  identity: string;
  hash: string;
  /** Bytes through the last complete line; the tail is left for the next scan. */
  offset: number;
  line: number;
  size: number;
  prefixHash: string | undefined;
  fullHash: string | undefined;
  segments?: IntegritySegment[];
  segmentsValid?: boolean;
  skippedNullLines?: PiSkippedNullLines;
};
type Job = {
  path: string;
  root: string;
  maxBytes: number;
  metadataOnly?: boolean;
  sessionName?: string;
  batchEntries?: number;
  resumeOffset?: number;
  /** Persisted line count at resumeOffset, used only with a verified checkpoint. */
  resumeLine?: number;
  /** Caller must have verified this checkpoint and file identity within its allowed window. */
  fastCheckpoint?: { segments: IntegritySegment[]; fingerprint: string };
  /** Segmented checkpoint to verify while hashing the resumed prefix. */
  resumeSegments?: IntegritySegment[];
  verifyCheckpoint?: { segments: IntegritySegment[]; offset: number };
  /** Header from discovery; resumed candidates are activated only after their full hash matches. */
  header?: PiRecord;
  prefixLength?: number;
  /** Read the discovered snapshot; a later append belongs to the next scan. */
  limitBytes?: number;
};
type EntryBatch = { entries: PiEntry[]; offset: number };
type CleanupVerification = {
  source: Pick<PiSource, 'root' | 'identity' | 'sessionId'>;
  discovery?: PiCleanupDiscovery;
};
type Discovery = { paths: string[]; limited: boolean; inspected: PiScanStamp[] };
const identity = (s: { dev: number | bigint; ino: number | bigint }) => `${s.dev}:${s.ino}`;
const digestOf = (hash: ReturnType<typeof createHash>) => hash.digest('hex');
const readChunk = 1024 * 1024;
const fullVerificationInterval = 24 * 60 * 60 * 1000;
const defaultSyncInterval = 6 * 60 * 60 * 1000;

export function canReuseVerifiedFile(
  saved: { identity: string; size: number; mtimeMs: number; ctimeMs: number; checkedAt: number },
  current: { identity: string; size: number; mtimeMs: number; ctimeMs: number },
  now: number,
): boolean {
  return (
    now >= saved.checkedAt &&
    now - saved.checkedAt < fullVerificationInterval &&
    saved.identity === current.identity &&
    saved.size === current.size &&
    saved.mtimeMs === current.mtimeMs &&
    saved.ctimeMs === current.ctimeMs
  );
}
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

// Hashes the resumed prefix while checking its recorded segments in the same pass.
async function digestSegmentedRange(
  handle: Awaited<ReturnType<typeof open>>,
  length: number,
  segments: readonly IntegritySegment[],
  inspect?: (chunk: Buffer) => void,
): Promise<{ hash: string; fingerprint?: string }> {
  let fingerprint: string;
  try {
    fingerprint = segmentFingerprint(segments, length);
  } catch {
    return { hash: await digestRange(handle, length, inspect) };
  }
  let index = 0;
  let within = 0;
  let valid = true;
  let current = createHash('sha256');
  const hash = await digestRange(handle, length, (chunk) => {
    inspect?.(chunk);
    let cursor = 0;
    while (cursor < chunk.length && index < segments.length) {
      const segment = segments[index];
      if (!segment) break;
      const take = Math.min(chunk.length - cursor, segment.length - within);
      current.update(chunk.subarray(cursor, cursor + take));
      within += take;
      cursor += take;
      if (within === segment.length) {
        if (digestOf(current) !== segment.hash) valid = false;
        index++;
        within = 0;
        current = createHash('sha256');
      }
    }
    if (cursor < chunk.length) valid = false;
  });
  return {
    hash,
    ...(valid && index === segments.length && within === 0 ? { fingerprint } : {}),
  };
}

// Reads are chunked so a large history never has to fit in one buffer.
async function snapshot(
  job: Job,
  onBatch?: (batch: EntryBatch) => Promise<void>,
  isCancelled?: () => boolean,
): Promise<Snapshot> {
  if (isCancelled?.()) throw new Error('Snapshot job disconnected');
  const before = await lstat(job.path, { bigint: true });
  const beforeSize = Number(before.size);
  if (!before.isFile()) throw new Error('File is not a regular file');
  if (beforeSize > job.maxBytes)
    throw new Error(
      `File exceeds limit (${formatByteSize(beforeSize)} > ${formatByteSize(job.maxBytes)})`,
    );
  const handle = await open(job.path, openFlags);
  let parser = new PiHistoryParser(undefined, { rawOnly: true });
  const buffer = Buffer.allocUnsafe(Math.min(readChunk, Math.max(1, beforeSize)));
  let position = 0;
  const readHash = createHash('sha256');
  const size = job.limitBytes ?? beforeSize;
  let parsedBytes = 0;
  let sessionName = job.resumeOffset ? job.sessionName : undefined;
  let batchOffset = job.resumeOffset ?? 0;
  try {
    // Check the opened file: a parent directory may have been replaced between lstat and open.
    // On Linux the descriptor itself is authoritative; elsewhere realpath plus the dev:ino
    // comparison below is the strongest check available. The root is resolved the same way:
    // on macOS /var is a symlink to /private/var and on Windows short names expand, so an
    // unresolved root would reject every file.
    const [resolved, root] = await Promise.all([openedPath(handle, job.path), realpath(job.root)]);
    if (!isInsideSyncRoot(root, resolved)) throw new Error('File outside sync root');
    const opened = await handle.stat({ bigint: true });
    if (identity(opened) !== identity(before) || !opened.isFile()) throw new Error('File replaced');
    if (!Number.isSafeInteger(size) || size < 0 || size > beforeSize)
      throw new Error('Invalid snapshot size');
    const resumeOffset = job.resumeOffset ?? 0;
    if (!Number.isSafeInteger(resumeOffset) || resumeOffset < 0 || resumeOffset > size)
      throw new Error('Invalid resume offset');
    if (
      job.fastCheckpoint &&
      (resumeOffset === 0 ||
        job.prefixLength !== undefined ||
        job.resumeLine === undefined ||
        (job.header?.version !== 2 && job.header?.version !== 3) ||
        segmentFingerprint(job.fastCheckpoint.segments, resumeOffset) !==
          job.fastCheckpoint.fingerprint)
    )
      throw new Error('Invalid fast checkpoint');
    let resumePrefixHash: string | undefined;
    if (resumeOffset > 0 && (job.header?.version === 2 || job.header?.version === 3)) {
      const savedLine = job.resumeLine;
      if (savedLine !== undefined && (!Number.isSafeInteger(savedLine) || savedLine < 1))
        throw new Error('Invalid resume line');
      let line = savedLine ?? 0;
      let lastByte: number | undefined;
      if (!job.fastCheckpoint) {
        // Old checkpoints lack a line count, so count while hashing their prefix.
        const inspectPrefix = (chunk: Buffer) => {
          readHash.update(chunk);
          if (savedLine === undefined) for (const byte of chunk) if (byte === 10) line++;
          lastByte = chunk.at(-1);
        };
        if (job.resumeSegments !== undefined) {
          const verified = await digestSegmentedRange(
            handle,
            resumeOffset,
            job.resumeSegments,
            inspectPrefix,
          );
          resumePrefixHash =
            verified.fingerprint === undefined ? verified.hash : `segments:${verified.fingerprint}`;
        } else {
          resumePrefixHash = await digestRange(handle, resumeOffset, inspectPrefix);
        }
        if (lastByte !== 10) throw new Error('Resume offset is not a complete-line boundary');
      }
      parser = new PiHistoryParser(
        { header: job.header, offset: resumeOffset, line },
        { rawOnly: true },
      );
      position = resumeOffset;
    }
    while (position < size) {
      if (isCancelled?.()) throw new Error('Snapshot job disconnected');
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
      for (const entry of parsed)
        if (entry.type === 'session_info' && typeof entry.raw.name === 'string')
          sessionName = entry.raw.name;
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
    const finished = parser.finish();
    const diagnostics = finished.diagnostics;
    if (diagnostics.length)
      throw new Error(
        `Invalid session: ${diagnostics
          .slice(0, 5)
          .map((item) => `${item.code}${item.line ? ` at line ${item.line}` : ''}: ${item.message}`)
          .join('; ')}`,
      );
    // One verification pass detects a same-size rewrite that stat cannot see. Everything
    // else reuses the digest of the bytes already read, so a scan is not a 4-pass read.
    const whole = digestOf(readHash);
    let segments: IntegritySegment[] | undefined;
    let hash: string;
    if (job.fastCheckpoint) {
      segments = await appendSegment(handle, job.fastCheckpoint.segments, parser.offset);
      if (
        size > resumeOffset &&
        (await hashSegment(handle, resumeOffset, size - resumeOffset)).hash !== whole
      )
        throw new Error('File changed during read');
      hash = `segments:${segmentFingerprint(segments, parser.offset)}`;
    } else {
      if ((await digestRange(handle, size)) !== whole) throw new Error('File changed during read');
      hash = parser.offset === size ? whole : await digestRange(handle, parser.offset);
    }
    if (job.prefixLength !== undefined && job.prefixLength > size)
      throw new Error('File truncated before watermark');
    const prefixHash =
      job.prefixLength === undefined
        ? undefined
        : job.prefixLength === resumeOffset && resumePrefixHash !== undefined
          ? resumePrefixHash
          : job.prefixLength === size
            ? whole
            : await digestRange(handle, job.prefixLength);
    const fullHash = job.prefixLength === undefined ? undefined : whole;
    const segmentsValid = job.verifyCheckpoint
      ? await verifySegments(handle, job.verifyCheckpoint.segments, job.verifyCheckpoint.offset)
      : undefined;
    const after = await handle.stat({ bigint: true });
    const sessionId = parser.sessionId;
    const header = finished.header;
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
      ...(sessionName !== undefined ? { sessionName } : {}),
      header,
      parsedBytes,
      legacy: header.version === undefined || header.version === 1,
      identity: identity(after),
      hash,
      offset: parser.offset,
      line: parser.lineNumber,
      size,
      prefixHash,
      fullHash,
      ...(segments ? { segments } : {}),
      ...(segmentsValid !== undefined ? { segmentsValid } : {}),
      ...(finished.skippedNullLines ? { skippedNullLines: finished.skippedNullLines } : {}),
    };
  } finally {
    await handle.close();
  }
}

if (!isMainThread && workerData?.piSyncDiscovery && parentPort) {
  const port = parentPort;
  const { root, maxFiles, witness } = workerData.piSyncDiscovery as {
    root: string;
    maxFiles: number;
    witness: boolean;
  };
  void (async () => {
    const dirs = [root];
    const paths: string[] = [];
    const inspected: PiScanStamp[] = [];
    const inspect = async (path: string, directory: boolean) => {
      const info = await lstat(path, { bigint: true });
      if (!(directory ? info.isDirectory() : info.isFile()))
        throw new Error('Source tree changed during discovery');
      inspected.push({ path, stamp: piScanStamp(info) });
    };
    let limited = false;
    scan: for (let index = 0; index < dirs.length; index++) {
      const dir = dirs[index];
      if (!dir) break;
      if (witness) await inspect(dir, true);
      for await (const entry of await opendir(dir)) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'subagent-artifacts') continue;
          if (dirs.length >= maxFiles) {
            limited = true;
            break scan;
          }
          dirs.push(path);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          if (paths.length >= maxFiles) {
            limited = true;
            break scan;
          }
          if (witness) await inspect(path, false);
          paths.push(path);
        }
      }
    }
    return { paths, limited, inspected };
  })().then(
    (result) => {
      port.postMessage(result);
      port.close();
    },
    (error) => {
      port.postMessage({ error: error instanceof Error ? error.message : String(error) });
      port.close();
    },
  );
}

function retireWorker(
  worker: Worker,
  options: {
    force?: boolean;
    exited?: boolean;
    track?: ((done: Promise<void>) => void) | undefined;
  } = {},
): Promise<void> {
  if (options.exited) return Promise.resolve();
  let done: Promise<void>;
  if (options.force) {
    done = worker
      .terminate()
      .then(() => undefined)
      .catch(() => undefined);
  } else {
    done = new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(fallback);
        resolve();
      };
      worker.once('exit', finish);
      const fallback = setTimeout(() => {
        if (finished) return;
        void worker
          .terminate()
          .catch(() => 0)
          .finally(finish);
      }, 500);
      fallback.unref();
    });
  }
  options.track?.(done);
  return done;
}

function discoverFiles(
  root: string,
  maxFiles: number,
  signal: AbortSignal,
  witness = false,
  trackWorker?: (done: Promise<void>) => void,
): Promise<Discovery> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Sync stopped'));
      return;
    }
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { piSyncDiscovery: { root, maxFiles, witness } },
    });
    let exited = false;
    worker.once('exit', () => {
      exited = true;
    });
    let settled = false;
    const finish = (error?: Error, result?: Discovery, forceTerminate = false) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      void retireWorker(worker, { force: forceTerminate, exited, track: trackWorker });
      if (error) reject(error);
      else if (result) resolve(result);
      else reject(new Error('Directory discovery returned no paths'));
    };
    const abort = () => finish(new Error('Sync stopped'), undefined, true);
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', (message: Discovery | { error: string }) => {
      if ('paths' in message) finish(undefined, message, false);
      else finish(new Error(message.error ?? 'Directory discovery failed'), undefined, false);
    });
    worker.once('error', (error) => finish(error, undefined, true));
    worker.once('exit', (code) => {
      if (!settled) finish(new Error(`Discovery worker exited (${code})`), undefined, false);
    });
  });
}

type FileJob = { snapshot: Job } | { import: ImportJob; batch: boolean };

function runSnapshot(port: MessagePort, job: Job): void {
  let portClosed = false;
  port.once('close', () => {
    portClosed = true;
  });
  const sendBatch = (batch: EntryBatch) =>
    new Promise<void>((resolve, reject) => {
      if (portClosed) {
        reject(new Error('Snapshot job disconnected'));
        return;
      }
      const disconnected = () => reject(new Error('Snapshot job disconnected'));
      port.once('close', disconnected);
      port.once('message', () => {
        port.off('close', disconnected);
        resolve();
      });
      port.postMessage({ batch });
    });
  snapshot(job, sendBatch, () => portClosed).then(
    (value) => {
      if (!portClosed) port.postMessage({ value });
      port.close();
    },
    (error) => {
      if (!portClosed)
        port.postMessage({ error: 'Unable to read or parse session', detail: String(error) });
      port.close();
    },
  );
}

if (!isMainThread && parentPort) {
  if (workerData?.piSyncSnapshot) runSnapshot(parentPort, workerData.job as Job);
  if (workerData?.piSyncFileJobs) {
    parentPort.on('message', (message: { shutdown?: true; job?: FileJob; port?: MessagePort }) => {
      if (message.shutdown) {
        parentPort?.close();
        return;
      }
      const { job, port } = message;
      if (!job || !port) return;
      if ('snapshot' in job) runSnapshot(port, job.snapshot);
      else
        void import('./pi-request-import.ts').then(
          ({ runPiRequestImport }) => runPiRequestImport(port, job.import, job.batch),
          (error: unknown) => {
            port.postMessage({ error: String(error) });
            port.close();
          },
        );
    });
  }
}

function readSnapshot(
  job: Job,
  onBatch?: (batch: EntryBatch) => Promise<void>,
  signal?: AbortSignal,
  openPort?: () => MessagePort,
  onDisconnect?: () => Promise<Error | undefined> | Error | undefined,
  trackWorker?: (done: Promise<void>) => void,
): Promise<Snapshot> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Sync stopped'));
      return;
    }
    const worker =
      openPort?.() ??
      new Worker(new URL(import.meta.url), {
        workerData: { piSyncSnapshot: true, job },
      });
    let exited = false;
    if (worker instanceof Worker) {
      worker.once('exit', () => {
        exited = true;
      });
    }
    const dispose = (forceTerminate: boolean) => {
      if (worker instanceof Worker) {
        void retireWorker(worker, { force: forceTerminate, exited, track: trackWorker });
      } else {
        worker.close();
      }
    };
    let settled = false;
    let batchPending = Promise.resolve();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      dispose(true);
      // Finish the one batch already accepted by storage before reporting stopped.
      void batchPending.then(() => reject(new Error('Sync stopped')), reject);
    };
    signal?.addEventListener('abort', abort, { once: true });
    worker.on(
      'message',
      (message: { value?: Snapshot; batch?: EntryBatch; error?: string; detail?: string }) => {
        if (settled) return;
        if (message.batch) {
          const batch = message.batch;
          batchPending = Promise.resolve().then(() => {
            if (!signal?.aborted) return onBatch?.(batch);
          });
          void batchPending.then(
            () => {
              if (!settled) worker.postMessage('continue');
            },
            (error) => {
              settled = true;
              cleanup();
              dispose(true);
              reject(error);
            },
          );
          return;
        }
        settled = true;
        cleanup();
        dispose(false);
        if (message.value) resolve(message.value);
        else reject(new Error(message.detail ?? message.error ?? 'Snapshot failed'));
      },
    );
    const disconnected = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      void batchPending.then(() => reject(error), reject);
    };
    worker.once('error', disconnected);
    if (worker instanceof Worker) {
      worker.once('exit', (code) => disconnected(new Error(`Snapshot worker exited (${code})`)));
    } else {
      worker.once('close', () => {
        if (settled) return;
        settled = true;
        cleanup();
        void Promise.resolve(onDisconnect?.())
          .catch(() => undefined)
          .then((reason) => {
            const error = signal?.aborted
              ? new Error('Sync stopped')
              : (reason ?? new Error('Snapshot worker disconnected'));
            return batchPending.then(() => reject(error), reject);
          });
      });
    }
  });
}

type Store = Pick<
  AsyncStorage,
  | 'bindPiRoot'
  | 'listPiSourceRefs'
  | 'capturedPiSessions'
  | 'purgeCapturedPiHistory'
  | 'listPiGenerations'
  | 'savePiVerifiedFile'
  | 'putPiSource'
  | 'beginPiGeneration'
  | 'stagePiAppend'
  | 'mergePiGeneration'
  | 'commitPiBatch'
  | 'copyPiGenerationBatch'
  | 'activatePiGeneration'
  | 'listHiddenPiSessions'
  | 'prunePiGenerations'
  | 'discardPiGeneration'
  | 'hidePiSession'
  | 'getPiSyncState'
  | 'setPiSyncState'
> &
  Partial<
    Pick<
      AsyncStorage,
      'importPiRequest' | 'importPiRequests' | 'listPiEntriesBatch' | 'refreshHomeSessions'
    >
  >;
export type PiSyncOptions = {
  roots: string[];
  /** Entry mode is retained for reading/testing legacy imports; production uses requests. */
  storageFormat?: 'requests' | 'entries';
  intervalMs?: number;
  maxFileBytes?: number;
  batchEntries?: number;
  maxFiles?: number;
  onWarning?: (message: string) => void;
};

async function canonicalTargetPath(
  targetPath: string,
  configuredRoot?: string,
  resolvedRoot?: string,
): Promise<string> {
  const resolved = await realpath(targetPath).catch(() => undefined);
  if (resolved) return resolved;
  if (configuredRoot && resolvedRoot) {
    const rel = relative(resolve(configuredRoot), resolve(targetPath));
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return join(resolvedRoot, rel);
  }
  return resolve(targetPath);
}

/** Explicit roots only. Does not start until start() or scan() is called. */
export class PiSync {
  private running: Promise<void> | undefined;
  private activeOnly = false;
  private runningFullScan = false;
  private queuedScans = 0;
  private pendingFailedScan: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private prioritySession: string | undefined;
  private readonly pendingPrioritySessions = new Set<string>();
  private controller = new AbortController();
  private fileWorker:
    | {
        worker: Worker;
        error?: Error;
        failed: Promise<Error>;
        exited: boolean;
        retired?: Promise<void>;
      }
    | undefined;
  private readonly fileJobs = new Set<MessagePort>();
  private readonly retiringWorkers = new Set<Promise<void>>();

  private readonly trackRetiringWorker = (done: Promise<void>): void => {
    this.retiringWorkers.add(done);
    void done.finally(() => {
      this.retiringWorkers.delete(done);
    });
  };

  private retireFileWorker(
    state: NonNullable<PiSync['fileWorker']>,
    forceTerminate: boolean,
  ): Promise<void> {
    if (state.retired) return state.retired;
    let force = forceTerminate;
    if (!force && !state.exited) {
      try {
        state.worker.postMessage({ shutdown: true });
      } catch {
        force = true;
      }
    }
    state.retired = retireWorker(state.worker, {
      force,
      exited: state.exited,
      track: this.trackRetiringWorker,
    });
    return state.retired;
  }

  private openFileJob(job: FileJob): {
    port: MessagePort;
    onDisconnect: () => Promise<Error | undefined>;
  } {
    if (!this.fileWorker) {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { piSyncFileJobs: true },
      });
      const failed = Promise.withResolvers<Error>();
      const state: NonNullable<PiSync['fileWorker']> = {
        worker,
        failed: failed.promise,
        exited: false,
      };
      this.fileWorker = state;
      const forget = (reason: Error) => {
        if (!state.error) {
          state.error = reason;
          failed.resolve(reason);
        }
        if (this.fileWorker === state) this.closeFileWorker(true);
      };
      worker.once('error', (error) => forget(error));
      worker.once('exit', (code) => {
        state.exited = true;
        forget(new Error(`Pi sync file worker exited (${code})`));
      });
    }
    const state = this.fileWorker;
    const { port1, port2 } = new MessageChannel();
    try {
      state.worker.postMessage({ job, port: port2 }, [port2]);
    } catch (error) {
      port1.close();
      port2.close();
      if (this.fileWorker === state) this.closeFileWorker(true);
      throw error;
    }
    this.fileJobs.add(port1);
    port1.once('close', () => this.fileJobs.delete(port1));
    return {
      port: port1,
      onDisconnect: () => this.recoverFileWorker(state),
    };
  }

  private async recoverFileWorker(
    state: NonNullable<PiSync['fileWorker']>,
  ): Promise<Error | undefined> {
    if (this.stopped) return new Error('Sync stopped');
    // Detach this worker immediately so the next candidate spawns a fresh worker instead of
    // posting onto a worker whose port has already collapsed.
    if (this.fileWorker === state) {
      this.fileWorker = undefined;
      for (const port of this.fileJobs) port.close();
      this.fileJobs.clear();
    }
    if (state.error) return state.error;
    // On OOM or abrupt exit, MessagePort 'close' often arrives just before Worker 'error'/'exit'.
    // Wait briefly for the real crash reason before forcing termination.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reason = await Promise.race([
        state.failed,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 250).unref();
        }),
      ]);
      return reason ?? state.error;
    } finally {
      clearTimeout(timer);
      void this.retireFileWorker(state, true);
    }
  }

  private closeFileWorker(forceTerminate = false): void {
    const state = this.fileWorker;
    this.fileWorker = undefined;
    for (const port of this.fileJobs) port.close();
    this.fileJobs.clear();
    if (state) void this.retireFileWorker(state, forceTerminate);
  }
  private readonly storage: Store;
  private readonly options: PiSyncOptions;
  private readonly maxFileBytes: number;
  private readonly batchEntries: number;
  private readonly maxFiles: number;
  private liveTotal: number | undefined;
  private readonly committed = new Map<string, { hash: string; path: string; root: string }>();
  private readonly verifiedFiles = new Map<
    string,
    {
      root: string;
      snapshot: Snapshot;
      identity: string;
      size: number;
      mtimeMs: number;
      ctimeMs: number;
      checkedAt: number;
    }
  >();
  constructor(storage: Store, options: PiSyncOptions) {
    this.storage = storage;
    this.options = options;
    this.maxFileBytes = options.maxFileBytes ?? defaultPiMaxFileBytes;
    this.batchEntries = options.batchEntries ?? 256;
    this.maxFiles = options.maxFiles ?? 10000;
    if (
      ![
        this.maxFileBytes,
        this.batchEntries,
        this.maxFiles,
        options.intervalMs ?? defaultSyncInterval,
      ].every((n) => Number.isSafeInteger(n) && n > 0)
    )
      throw new Error('Invalid sync limits');
  }
  prioritizeSession(sessionId: string): void {
    if (!this.pendingPrioritySessions.has(sessionId) && this.pendingPrioritySessions.size >= 64) {
      const oldest = this.pendingPrioritySessions.values().next().value;
      if (oldest !== undefined) this.pendingPrioritySessions.delete(oldest);
    }
    this.pendingPrioritySessions.add(sessionId);
    if (!this.activeOnly) this.prioritySession = sessionId;
    if (this.timer && !this.running && !this.stopped && this.queuedScans === 0)
      this.startPriorityScan();
  }
  private startPriorityScan(): void {
    if (this.running || this.stopped || !this.timer || this.queuedScans > 0) return;
    const session = this.pendingPrioritySessions.values().next().value;
    if (!session) return;
    this.pendingPrioritySessions.delete(session);
    this.prioritySession = session;
    this.controller = new AbortController();
    this.activeOnly = this.options.roots.length === 1;
    this.running = this.run(this.activeOnly ? 'active' : 'all').finally(() => {
      this.closeFileWorker();
      this.running = undefined;
      this.activeOnly = false;
      this.startPriorityScan();
    });
    void this.running.catch(() => {});
  }
  start(scanImmediately = true): void {
    if (this.timer) return;
    this.stopped = false;
    if (scanImmediately) void this.scan().catch(() => {});
    this.timer = setInterval(() => {
      void this.scan().catch(() => {});
    }, this.options.intervalMs ?? defaultSyncInterval);
    this.timer.unref();
  }
  getRoots(): string[] {
    return [...this.options.roots];
  }
  setRoots(nextRoots: readonly string[]): void {
    const deduped = [...new Set(nextRoots)];
    this.options.roots.splice(0, this.options.roots.length, ...deduped);
  }
  async status(): Promise<PiSyncState | undefined> {
    const withLiveTotal = (status: PiSyncState): PiSyncState =>
      this.liveTotal !== undefined ? { ...status, total: this.liveTotal } : status;
    const wasRunning = Boolean(this.running);
    let saved = await this.storage.getPiSyncState();
    if (this.running) {
      if (saved && (saved.phase === 'scanning' || saved.phase === 'importing'))
        return withLiveTotal(saved);
      return withLiveTotal({
        phase: 'scanning',
        completed: saved?.completed ?? 0,
        failed: saved?.failed ?? 0,
        error: saved?.error ?? null,
        ...(saved?.failures ? { failures: saved.failures } : {}),
      });
    }
    if (wasRunning && saved && (saved.phase === 'scanning' || saved.phase === 'importing')) {
      // The scan finished while we were awaiting the first snapshot; re-read its final state.
      saved = await this.storage.getPiSyncState();
      if (this.running) {
        if (saved && (saved.phase === 'scanning' || saved.phase === 'importing'))
          return withLiveTotal(saved);
        return withLiveTotal({
          phase: 'scanning',
          completed: saved?.completed ?? 0,
          failed: saved?.failed ?? 0,
          error: saved?.error ?? null,
          ...(saved?.failures ? { failures: saved.failures } : {}),
        });
      }
    }
    if (!saved || (saved.phase !== 'scanning' && saved.phase !== 'importing')) return saved;
    return {
      ...saved,
      phase: 'failed',
      error: saved.error ?? 'Previous history sync was interrupted; please retry',
      failures: (saved.failures ?? []).map((failure) =>
        failure.status === 'retrying' ? { ...failure, status: 'pending' } : failure,
      ),
    };
  }

  scan(
    mode: 'all' | 'failed' = 'all',
    target?: { root: string; path?: string; allowCleanedSession?: boolean },
    verification?: CleanupVerification,
  ): Promise<void> {
    if (this.running) {
      if (this.runningFullScan && mode === 'all' && !target && !verification) return this.running;
      if (mode === 'failed' && !target && !verification) {
        if (!this.pendingFailedScan) {
          this.queuedScans++;
          const queued = this.running
            .then(() => (this.stopped ? undefined : this.scan(mode)))
            .finally(() => {
              this.queuedScans = Math.max(0, this.queuedScans - 1);
              if (this.pendingFailedScan === queued) this.pendingFailedScan = undefined;
            });
          this.pendingFailedScan = queued;
        }
        return this.pendingFailedScan;
      }
      this.queuedScans++;
      return this.running
        .finally(() => {
          this.queuedScans = Math.max(0, this.queuedScans - 1);
        })
        .then(() => (this.stopped ? undefined : this.scan(mode, target, verification)));
    }
    this.stopped = false;
    this.controller = new AbortController();
    this.runningFullScan = mode === 'all' && !target && !verification;
    this.running = this.run(
      mode,
      undefined,
      undefined,
      target ? [target] : undefined,
      verification,
    ).finally(() => {
      this.closeFileWorker();
      this.running = undefined;
      this.runningFullScan = false;
      this.liveTotal = undefined;
      this.startPriorityScan();
    });
    return this.running;
  }
  forgetSource(sourceId: string, path: string): void {
    this.committed.delete(sourceId);
    this.verifiedFiles.delete(path);
  }

  async verifyRestorableSource(
    resolvedRoot: string,
    filePath: string,
  ): Promise<{ configuredRoot: string; identity: string } | undefined> {
    let configuredRoot: string | undefined;
    for (const candidate of this.options.roots) {
      const actual = await realpath(candidate).catch(() => undefined);
      if (actual === resolvedRoot) {
        configuredRoot = candidate;
        break;
      }
    }
    if (!configuredRoot) return undefined;
    try {
      const info = await lstat(filePath, { bigint: true });
      if (!info.isFile()) return undefined;
      const actualPath = await realpath(filePath);
      const inside = relative(resolvedRoot, actualPath);
      if (
        !inside ||
        isAbsolute(inside) ||
        inside === '..' ||
        inside.startsWith(`..${sep}`) ||
        inside.startsWith('../')
      )
        return undefined;
      return { configuredRoot, identity: identity(info) };
    } catch {
      return undefined;
    }
  }

  async verifyMissingSource(
    source: CleanupVerification['source'],
  ): Promise<PiCleanupDiscovery | undefined> {
    const verification: CleanupVerification = { source };
    await this.scan('all', undefined, verification);
    return verification.discovery;
  }
  async stop(timeoutMs = 5000): Promise<void> {
    this.stopped = true;
    this.controller.abort();
    this.closeFileWorker(true);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          await this.running;
          // Drain all retiring discovery/file workers before returning so teardown never overlaps
          // with subsequent storage closes or process exit.
          while (this.retiringWorkers.size > 0) {
            await Promise.allSettled([...this.retiringWorkers]);
          }
        })(),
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
      const sources = await this.storage.listPiSourceRefs();
      const source = sources.find((item) => item.id === sourceId);
      if (
        source?.status !== 'available' ||
        sources.filter((item) => item.sessionId === source.sessionId && item.status !== 'cleaned')
          .length !== 1
      )
        return false;
      const active = (await this.storage.listPiGenerations(sourceId)).find((item) => item.active);
      if (!active?.checkpoint?.hash) return false;
      const snapshot = await readSnapshot(
        {
          path: String(source.path),
          root: String(source.root),
          maxBytes: this.maxFileBytes,
          metadataOnly: true,
          prefixLength: active.offset,
          ...(active.checkpoint.hash.startsWith('segments:') && active.checkpoint.segments
            ? { verifyCheckpoint: { segments: active.checkpoint.segments, offset: active.offset } }
            : {}),
        },
        undefined,
        undefined,
        undefined,
        undefined,
        this.trackRetiringWorker,
      );
      if (
        snapshot.sessionId !== source.sessionId ||
        snapshot.identity !== source.identity ||
        (active.checkpoint.hash.startsWith('segments:')
          ? snapshot.segmentsValid !== true ||
            `segments:${segmentFingerprint(active.checkpoint.segments ?? [], active.offset)}` !==
              active.checkpoint.hash
          : snapshot.prefixHash !== active.checkpoint.hash) ||
        !snapshot.fullHash
      )
        return false;
      const requests = active.checkpoint.requestFormat === 'requests';
      const baselineOffset = requests ? active.offset : snapshot.size;
      const baselineHash = requests ? snapshot.prefixHash : snapshot.fullHash;
      if (!baselineHash) return false;
      await this.storage.hidePiSession(String(source.sessionId), {
        sourceId,
        generation: active.generation,
        offset: baselineOffset,
        identity: String(source.identity),
        hash: baselineHash,
      });
      return true;
    } catch {
      return false;
    }
  }
  private async retryStorageWrite<T>(write: () => Promise<T>): Promise<T> {
    const pauses = [100, 250, 500];
    for (let attempt = 0; ; attempt++) {
      try {
        return await write();
      } catch (error) {
        const pause = pauses[attempt];
        if (this.stopped || pause === undefined || !isTransientStorageError(error)) throw error;
        await delay(pause, undefined, { signal: this.controller.signal });
      }
    }
  }

  private async savePiRequests(inputs: readonly PiRequestImport[]): Promise<unknown> {
    const saveBatch = this.storage.importPiRequests?.bind(this.storage);
    if (saveBatch) return this.retryStorageWrite(() => saveBatch(inputs));
    const save = this.storage.importPiRequest?.bind(this.storage);
    if (!save) throw new Error('Storage does not support Pi request imports');
    const results = [];
    for (const input of inputs) results.push(await this.retryStorageWrite(() => save(input)));
    return results;
  }

  private async promoteStoredHistory(
    fail: (root: string, path: string | undefined, error: unknown) => void,
    targets?: { root: string; path?: string }[],
  ): Promise<void> {
    const save = this.storage.importPiRequest?.bind(this.storage);
    const batch = this.storage.listPiEntriesBatch?.bind(this.storage);
    if (!save || !batch) throw new Error('Storage does not support canonical Pi request imports');
    const hidden = new Set(
      (await this.storage.listHiddenPiSessions()).map((value) => value.sessionId),
    );
    const { importPiFileRequests } = await import('./pi-request-import.ts');
    const resolvedTargets = targets
      ? await Promise.all(
          targets.map(async (target) => {
            const root = await realpath(target.root).catch(() => target.root);
            return {
              root,
              configuredRoot: target.root,
              rawPath: target.path,
              path: target.path
                ? await canonicalTargetPath(target.path, target.root, root)
                : undefined,
            };
          }),
        )
      : undefined;
    for (const source of await this.storage.listPiSourceRefs()) {
      if (this.stopped) return;
      if (
        resolvedTargets &&
        !resolvedTargets.some(
          (target) =>
            (target.root === source.root || target.configuredRoot === source.root) &&
            (!target.path || target.path === source.path || target.rawPath === source.path),
        )
      )
        continue;
      if (source.status === 'cleaned' || hidden.has(String(source.sessionId))) continue;
      const id = String(source.id);
      const active = (await this.storage.listPiGenerations(id)).find((value) => value.active);
      if (!active || active.checkpoint?.requestFormat === 'requests') continue;
      try {
        const storedRows: Array<{
          id: string;
          parentId: string | null;
          type: string;
          offset: number;
          raw: unknown;
        }> = [];
        let offset = -1;
        let revision: string | undefined;
        while (!this.stopped) {
          const result = await batch(id, offset, 32, 1024 * 1024, revision);
          revision = result.revision;
          for (const row of result.rows) storedRows.push(row);
          if (result.done) break;
          if (result.nextAfter <= offset) throw new Error('Pi import batch made no progress');
          offset = result.nextAfter;
        }
        const entries: PiHistoryEntry[] = hydratePiEntries(
          storedRows,
          active.checkpoint?.header as Record<string, unknown> | undefined,
        );
        if (!entries.length || this.stopped) continue;
        let disconnect: (() => Promise<Error | undefined>) | undefined;
        await importPiFileRequests(
          {
            source: {
              id,
              sessionId: String(source.sessionId),
              path: String(source.path),
              root: String(source.root),
              identity: String(source.identity),
              status: String(source.status),
            },
            entries,
            offset: active.offset,
            hash: active.checkpoint?.hash ?? '',
            maxBytes: this.maxFileBytes,
          },
          save,
          this.controller.signal,
          (inputs) => this.savePiRequests(inputs),
          (job, batch) => {
            const opened = this.openFileJob({ import: job, batch });
            disconnect = opened.onDisconnect;
            return opened.port;
          },
          () => disconnect?.(),
        );
        while (
          !this.stopped &&
          (await this.storage.purgeCapturedPiHistory(Math.min(this.batchEntries, 4096), id))
        )
          await new Promise<void>((resolve) => setImmediate(resolve));
        if (active.checkpoint && !this.stopped)
          await this.storage.commitPiBatch({
            sourceId: id,
            generation: active.generation,
            expectedOffset: active.offset,
            offset: active.offset,
            entries: [],
            preferRequests: true,
            checkpoint: {
              ...((await this.storage.listPiGenerations(id)).find(
                (value) => value.generation === active.generation,
              )?.checkpoint ?? active.checkpoint),
              requestOnly: true,
              requestFormat: 'requests',
            },
          });
      } catch (error) {
        if (!this.stopped) fail(String(source.root), String(source.path), error);
      }
    }
  }

  private run(
    mode: 'all' | 'failed' | 'active',
    priorityTargets?: { root: string; path: string }[],
    priorityResult?: PiSyncState[],
    requestedTargets?: { root: string; path?: string; allowCleanedSession?: boolean }[],
    verification?: CleanupVerification,
    preDiscovered?: { root: string; paths: string[] },
  ): Promise<void> {
    // A page request can start this scan (prioritizeSession/scan) inside its read scope. The
    // scan outlives that request and is cancelled by this.controller in stop(), never by the
    // request's deadline; otherwise one expiring page read persists a root sync failure.
    return withoutReadDeadline(() =>
      this.runScan(
        mode,
        priorityTargets,
        priorityResult,
        requestedTargets,
        verification,
        preDiscovered,
      ),
    );
  }
  private async runScan(
    mode: 'all' | 'failed' | 'active',
    priorityTargets?: { root: string; path: string }[],
    priorityResult?: PiSyncState[],
    requestedTargets?: { root: string; path?: string; allowCleanedSession?: boolean }[],
    verification?: CleanupVerification,
    preDiscovered?: { root: string; paths: string[] },
  ): Promise<void> {
    const previousState = await this.storage.getPiSyncState();
    const configuredRoots = new Set(this.options.roots);
    const previousFailures = (previousState?.failures ?? []).filter(
      (item) =>
        configuredRoots.has(item.root) &&
        (!item.path ||
          !relative(item.root, item.path).split(/[\\/]/).includes('subagent-artifacts')),
    );
    const retry =
      priorityTargets ?? requestedTargets ?? (mode === 'failed' ? previousFailures : undefined);
    const retryAllFailed = mode === 'failed' && !priorityTargets && !requestedTargets;
    const failures: NonNullable<PiSyncState['failures']> = previousFailures.map((item) => ({
      ...item,
      status: 'pending',
    }));
    if (!previousState?.failures?.length && previousState?.failed && previousState.error)
      failures.push(
        ...this.options.roots.map((root) => ({
          root,
          error: String(previousState.error),
          status: 'pending' as const,
        })),
      );
    // Retained diagnostics do not invalidate a new, complete discovery proof.
    const failedThisScan = new Set<string>();
    const retainedAbsent = new Set<string>();
    const failureKey = (root: string, path?: string) => JSON.stringify([root, path]);
    for (const item of failures) {
      if (item.absent === true) retainedAbsent.add(failureKey(item.root, item.path));
    }
    const initialActiveFailures = failures.filter(
      (item) => !retainedAbsent.has(failureKey(item.root, item.path)),
    ).length;
    const state: PiSyncState = {
      phase: 'scanning',
      completed: 0,
      failed: initialActiveFailures,
      error: initialActiveFailures ? 'One or more sources could not be synced' : null,
      failures,
    };
    const canonical = this.options.storageFormat !== 'entries';
    const read = (job: Job, onBatch?: (batch: EntryBatch) => Promise<void>) => {
      let disconnect: (() => Promise<Error | undefined>) | undefined;
      return readSnapshot(
        job,
        onBatch,
        this.controller.signal,
        () => {
          const opened = this.openFileJob({ snapshot: job });
          disconnect = opened.onDisconnect;
          return opened.port;
        },
        () => disconnect?.(),
      );
    };
    let lastPhase: PiSyncState['phase'] | undefined;
    let nextProgressAt = 0;
    const update = async (force = false) => {
      if (priorityTargets || verification) return;
      const now = performance.now();
      if (!force && lastPhase === state.phase && now < nextProgressAt) return;
      await this.retryStorageWrite(() => this.storage.setPiSyncState({ ...state }));
      lastPhase = state.phase;
      nextProgressAt = now + 1000;
    };
    const refreshFailures = () => {
      const active = failures.filter(
        (item) => !retainedAbsent.has(failureKey(item.root, item.path)),
      ).length;
      state.failed = active;
      state.error = active ? 'One or more sources could not be synced' : null;
    };
    const attempt = (root: string, path?: string) => {
      const failure = failures.find((item) => item.root === root && item.path === path);
      if (!failure) return false;
      failure.status = 'retrying';
      failure.lastAttemptAt = new Date().toISOString();
      return true;
    };
    const succeed = (root: string, path?: string) => {
      failedThisScan.delete(failureKey(root, path));
      retainedAbsent.delete(failureKey(root, path));
      const index = failures.findIndex((item) => item.root === root && item.path === path);
      if (index >= 0) failures.splice(index, 1);
      refreshFailures();
    };
    const fail = (root: string, path: string | undefined, error: unknown) => {
      failedThisScan.add(failureKey(root, path));
      retainedAbsent.delete(failureKey(root, path));
      let failure = failures.find((item) => item.root === root && item.path === path);
      if (!failure) {
        failure = { root, ...(path ? { path } : {}) };
        failures.push(failure);
      }
      const now = new Date().toISOString();
      delete failure.absent;
      failure.error = error instanceof Error ? error.message : String(error);
      failure.status = 'failed';
      failure.failedAt = now;
      failure.lastAttemptAt = now;
      refreshFailures();
    };
    await update();
    const candidates: {
      path: string;
      root: string;
      configured: string;
      snapshot: Snapshot;
      mtimeMs: number;
      fast?: {
        segments: IntegritySegment[];
        fingerprint: string;
        offset: number;
        line: number;
        hash: string;
      };
    }[] = [];
    const seen = new Set<string>();
    const completeRoots = new Map<string, VerifiedPiRoot>();
    const inspected: PiScanStamp[] = [];
    const verifiedRoots: VerifiedPiRoot[] = [];
    try {
      if (canonical && !verification && mode !== 'active')
        await this.promoteStoredHistory(fail, retry);
      while (
        !canonical &&
        !verification &&
        !this.stopped &&
        (await this.storage.purgeCapturedPiHistory(Math.min(this.batchEntries, 4096)))
      )
        await new Promise<void>((resolve) => setImmediate(resolve));
      const requestSessions = new Set(await this.storage.capturedPiSessions());
      const previousSources = await this.storage.listPiSourceRefs();
      const hiddenSessions = new Set(
        (await this.storage.listHiddenPiSessions()).map((item) => item.sessionId),
      );
      const handledPriorities = new Set<string>();
      let latestPriorityResult: PiSyncState | undefined;
      const runPriority = async (paths: string[]) => {
        const session = this.prioritySession;
        if (
          verification ||
          priorityTargets ||
          mode === 'failed' ||
          !session ||
          handledPriorities.has(session)
        )
          return;
        handledPriorities.add(session);
        this.pendingPrioritySessions.delete(session);
        const matches = previousSources.filter(
          (source) => source.sessionId === session && source.status !== 'cleaned',
        );
        if (matches.length > 1 || hiddenSessions.has(session)) return;
        const source = matches[0];
        // An undiscovered file can carry the same session ID. Inspect every first line
        // before using a partial scan; otherwise a conflict could briefly look unique.
        // With several roots the normal complete scan retains the safety proof.
        if (this.options.roots.length !== 1) return;
        const [root] = this.options.roots;
        if (!root) return;
        const resolvedRoot = await realpath(root);
        const matchingFiles = new Map<string, string>();
        for (const path of paths) {
          if (this.stopped) return;
          let handle: Awaited<ReturnType<typeof open>> | undefined;
          try {
            const before = await lstat(path, { bigint: true });
            if (!before.isFile()) return;
            handle = await open(
              path,
              constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
            );
            const file = await handle.stat({ bigint: true });
            const fileSize = Number(file.size);
            if (!file.isFile() || identity(before) !== identity(file)) return;
            if (!isInsideSyncRoot(resolvedRoot, await openedPath(handle, path))) return;
            const bytes = Buffer.allocUnsafe(Math.min(fileSize, 64 * 1024));
            const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
            const newline = bytes.indexOf(10, 0);
            if (newline < 0 || newline >= bytesRead) {
              if (fileSize > bytesRead) return;
              continue; // An incomplete first line cannot yet identify a session.
            }
            try {
              const header = JSON.parse(bytes.subarray(0, newline).toString('utf8')) as unknown;
              if (header && typeof header === 'object' && !Array.isArray(header)) {
                const record = header as Record<string, unknown>;
                if (record.type === 'session' && record.id === session) {
                  const fileIdentity = identity(file);
                  if (source && fileIdentity !== source.identity) return;
                  if (!matchingFiles.has(fileIdentity) || path === source?.path)
                    matchingFiles.set(fileIdentity, path);
                }
              }
            } catch {
              // The regular scan reports malformed headers.
            }
          } catch {
            return;
          } finally {
            await handle?.close();
          }
        }
        if (matchingFiles.size !== 1) return;
        if ((await realpath(root)) !== resolvedRoot || (source && resolvedRoot !== source.root))
          return;
        const path = matchingFiles.values().next().value;
        if (!path) return;
        const result: PiSyncState[] = [];
        await this.run('all', [{ root, path }], result, undefined, undefined, {
          root: resolvedRoot,
          paths,
        });
        latestPriorityResult = result[0];
        if (latestPriorityResult) {
          succeed(root, path);
          const failure = latestPriorityResult.failures?.find(
            (item) => item.root === root && item.path === path,
          );
          if (failure) failures.push({ ...failure });
          const key = failureKey(root, path);
          failedThisScan.delete(key);
          if (failure?.status === 'failed') failedThisScan.add(key);
          refreshFailures();
          if (mode !== 'active') state.completed += latestPriorityResult.completed;
          await update();
        }
      };
      const previousByPath = new Map<string, (typeof previousSources)[number]>();
      for (const source of previousSources) {
        const key = JSON.stringify([source.root, source.path]);
        if (source.status !== 'cleaned' && !previousByPath.has(key))
          previousByPath.set(key, source);
      }
      let discoveredTotal = 0;
      for (const configured of this.options.roots) {
        if (this.stopped) break;
        if (retry && !retry.some((item) => item.root === configured)) continue;
        if (attempt(configured)) await update(true);
        try {
          const root = await realpath(configured);
          const partial =
            retry !== undefined && !retry.some((item) => item.root === configured && !item.path);
          const retryPathsForRoot = new Set<string>();
          if (retry) {
            for (const item of retry) {
              if (item.root !== configured || !item.path) continue;
              retryPathsForRoot.add(item.path);
              retryPathsForRoot.add(await canonicalTargetPath(item.path, configured, root));
            }
          }
          const rootIdentity = identity(await stat(root, { bigint: true }));
          const rootBinding = await this.storage.bindPiRoot(root, rootIdentity, false);
          if (!rootBinding || (verification && rootBinding !== true))
            throw new Error('Sync root identity changed');
          let rootComplete = true;
          const discovery =
            !verification && preDiscovered?.root === root
              ? { paths: preDiscovered.paths, limited: false, inspected: [] as PiScanStamp[] }
              : await discoverFiles(
                  root,
                  this.maxFiles,
                  this.controller.signal,
                  verification !== undefined,
                  this.trackRetiringWorker,
                );
          const { paths, limited } = discovery;
          if (!verification && mode !== 'active') {
            discoveredTotal += paths.length;
            this.liveTotal = discoveredTotal;
          }
          inspected.push(...discovery.inspected);
          if (limited) {
            rootComplete = false;
            fail(
              configured,
              undefined,
              new Error(`Sync discovery exceeded the configured limit (${this.maxFiles})`),
            );
          } else {
            succeed(configured);
            // A complete discovery proves which failed paths disappeared. Full scans retain
            // them as non-blocking diagnostics; an explicit failed retry clears them.
            const retryWholeRoot =
              retryAllFailed ||
              (mode === 'failed' && retry?.some((item) => item.root === configured && !item.path));
            for (const failure of [...failures]) {
              if (failure.root !== configured || !failure.path) continue;
              if (paths.includes(failure.path)) {
                retainedAbsent.delete(failureKey(failure.root, failure.path));
                delete failure.absent;
                continue;
              }
              if (retryWholeRoot) {
                succeed(configured, failure.path);
                continue;
              }
              retainedAbsent.add(failureKey(failure.root, failure.path));
              failure.absent = true;
            }
            if (mode === 'failed' && partial) {
              for (const target of retry ?? []) {
                if (
                  target.root === configured &&
                  target.path &&
                  !relative(configured, target.path)
                    .split(/[\\/]/)
                    .includes('subagent-artifacts') &&
                  !paths.includes(target.path) &&
                  !paths.includes(await canonicalTargetPath(target.path, configured, root))
                )
                  succeed(configured, target.path);
              }
            }
            refreshFailures();
          }
          if (mode === 'active') {
            await runPriority(paths);
            const result = latestPriorityResult;
            state.completed = previousState?.completed ?? result?.completed ?? 0;
            state.phase = this.stopped ? 'stopped' : state.failed ? 'failed' : 'idle';
            await update();
            return;
          }
          paths.sort(
            (a, b) =>
              Number(
                previousByPath.get(JSON.stringify([root, b]))?.sessionId === this.prioritySession,
              ) -
              Number(
                previousByPath.get(JSON.stringify([root, a]))?.sessionId === this.prioritySession,
              ),
          );
          for (const path of paths) {
            if (this.stopped) break;
            await runPriority(paths);
            if (this.stopped) break;
            if (partial && !retryPathsForRoot.has(path)) continue;
            if (attempt(configured, path)) await update(true);
            try {
              const previous = previousByPath.get(JSON.stringify([root, path]));
              const active = previous
                ? (await this.storage.listPiGenerations(String(previous.id))).find(
                    (item) => item.active,
                  )
                : undefined;
              const modern =
                active?.checkpoint?.header?.version === 2 ||
                active?.checkpoint?.header?.version === 3;
              const job = { path, root, maxBytes: this.maxFileBytes, metadataOnly: true };
              const before = await lstat(path, { bigint: true });
              const beforeSize = Number(before.size);
              if (!before.isFile()) throw new Error('File is not a regular file');
              if (beforeSize > this.maxFileBytes)
                throw new Error(
                  `File exceeds limit (${formatByteSize(beforeSize)} > ${formatByteSize(this.maxFileBytes)})`,
                );
              if (!isInsideSyncRoot(root, await realpath(path)))
                throw new Error('File is outside sync root');
              const signature = {
                identity: identity(before),
                size: beforeSize,
                mtimeMs: Number(before.mtimeMs),
                ctimeMs: Number(before.ctimeMs),
              };
              let verified = this.verifiedFiles.get(path);
              const persisted = active?.checkpoint?.verifiedFile as typeof verified;
              if (
                !verified &&
                previous?.status === 'available' &&
                !hiddenSessions.has(previous.sessionId) &&
                persisted &&
                persisted.root === root &&
                persisted.snapshot?.hash === active?.checkpoint?.hash &&
                persisted.snapshot?.offset === active.offset &&
                persisted.snapshot?.sessionId === previous.sessionId &&
                canReuseVerifiedFile(persisted, signature, Date.now())
              ) {
                verified = persisted;
                this.verifiedFiles.set(path, persisted);
                this.committed.set(String(previous.id), {
                  hash: persisted.snapshot.hash,
                  path,
                  root,
                });
              }
              const committed = previous && this.committed.get(String(previous.id));
              let value: Snapshot | undefined =
                verified &&
                verified.root === root &&
                committed?.hash === verified.snapshot.hash &&
                canReuseVerifiedFile(verified, signature, Date.now())
                  ? verified.snapshot
                  : undefined;
              let fast: (typeof candidates)[number]['fast'];
              if (
                !value &&
                // Request-only imports restart the metadata read at zero; their verifier uses
                // a full SHA-256, while this legacy append path produces a segment fingerprint.
                !canonical &&
                previous &&
                !requestSessions.has(String(previous.sessionId)) &&
                modern &&
                active?.checkpoint &&
                previous &&
                verified &&
                !hiddenSessions.has(previous.sessionId) &&
                verified.root === root &&
                verified.identity === signature.identity &&
                signature.size > verified.size &&
                Date.now() >= verified.checkedAt &&
                Date.now() - verified.checkedAt < fullVerificationInterval &&
                committed?.hash === verified.snapshot.hash &&
                active.checkpoint.hash === committed.hash &&
                active.offset === verified.snapshot.offset &&
                active.checkpoint.line !== undefined &&
                active.checkpoint.segments &&
                active.checkpoint.segments.length < 512 &&
                active.checkpoint.segmentFingerprint &&
                active.checkpoint.header
              ) {
                fast = {
                  segments: active.checkpoint.segments,
                  fingerprint: active.checkpoint.segmentFingerprint,
                  offset: active.offset,
                  line: active.checkpoint.line,
                  hash: active.checkpoint.hash,
                };
                try {
                  value = await read({
                    ...job,
                    header: active.checkpoint.header,
                    resumeOffset: fast.offset,
                    resumeLine: fast.line,
                    ...(typeof active.checkpoint.sessionName === 'string'
                      ? { sessionName: active.checkpoint.sessionName }
                      : {}),
                    fastCheckpoint: { segments: fast.segments, fingerprint: fast.fingerprint },
                    verifyCheckpoint: { segments: fast.segments, offset: fast.offset },
                  });
                  if (!value.segmentsValid) {
                    value = undefined;
                    fast = undefined;
                  } else {
                    value.prefixHash = fast.hash;
                  }
                } catch {
                  fast = undefined;
                }
              }
              const checkpoint = active?.checkpoint;
              if (!value && modern && active && checkpoint?.header) {
                try {
                  const resumed = await read({
                    ...job,
                    header: checkpoint.header,
                    resumeOffset: active.offset,
                    ...(checkpoint.segments && checkpoint.hash.startsWith('segments:')
                      ? { resumeSegments: checkpoint.segments }
                      : {}),
                    ...(checkpoint.line !== undefined ? { resumeLine: checkpoint.line } : {}),
                    ...(typeof checkpoint.sessionName === 'string'
                      ? { sessionName: checkpoint.sessionName }
                      : {}),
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
              if (!value) {
                value = await read(job);
              }
              if (value !== verified?.snapshot) {
                const after = await lstat(path, { bigint: true });
                const end = {
                  identity: identity(after),
                  size: Number(after.size),
                  mtimeMs: Number(after.mtimeMs),
                  ctimeMs: Number(after.ctimeMs),
                };
                if (
                  !after.isFile() ||
                  !canReuseVerifiedFile({ ...signature, checkedAt: Date.now() }, end, Date.now()) ||
                  value.identity !== end.identity
                )
                  throw new Error('File changed during scan');
                this.verifiedFiles.set(path, {
                  ...signature,
                  root,
                  snapshot: value,
                  checkedAt: fast && verified ? verified.checkedAt : Date.now(),
                });
                const alreadySyncedUnchanged =
                  active !== undefined &&
                  active.offset === value.offset &&
                  (active.checkpoint?.hash === value.hash ||
                    active.checkpoint?.hash === value.prefixHash);
                if (value.skippedNullLines && !alreadySyncedUnchanged) {
                  const sample = value.skippedNullLines.lines.join(', ');
                  const suffix =
                    value.skippedNullLines.count > value.skippedNullLines.lines.length
                      ? ', ...'
                      : '';
                  this.options.onWarning?.(
                    `Pi history file contains ${value.skippedNullLines.count} all-NUL crash-hole line(s) (line ${sample}${suffix}); skipped and synced remaining entries: ${basename(path)}`,
                  );
                }
              }
              if (!seen.has(value.identity)) {
                seen.add(value.identity);
                candidates.push({
                  path,
                  root,
                  configured,
                  mtimeMs: Number(before.mtimeMs),
                  ...(fast ? { fast } : {}),
                  snapshot: {
                    sessionId: value.sessionId,
                    ...(value.sessionName !== undefined ? { sessionName: value.sessionName } : {}),
                    header: value.header,
                    parsedBytes: value.parsedBytes,
                    legacy: value.legacy,
                    identity: value.identity,
                    hash: value.hash,
                    offset: value.offset,
                    line: value.line,
                    size: value.size,
                    prefixHash: value.prefixHash,
                    fullHash: value.fullHash,
                    ...(value.segments !== undefined ? { segments: value.segments } : {}),
                  },
                });
              }
            } catch (error) {
              if (this.stopped) break;
              rootComplete = false;
              fail(configured, path, error);
            }
          }
          if (
            identity(await stat(root, { bigint: true })) !== rootIdentity ||
            (await realpath(configured)) !== root
          )
            throw new Error('Sync root changed during scan');
          // A scan used to authorize cleanup must never accept a replacement binding.
          if (
            !verification &&
            !this.stopped &&
            (rootBinding === true || (rootComplete && !partial))
          )
            await this.storage.bindPiRoot(root, rootIdentity);
          if (rootComplete && !partial && !this.stopped && rootBinding === true) {
            const binding = { path: root, identity: rootIdentity, configured };
            completeRoots.set(root, binding);
            if (verification) verifiedRoots.push(binding);
          }
        } catch (error) {
          if (!this.stopped) fail(configured, undefined, error);
        }
      }
      if (verification) {
        const { source } = verification;
        const root = completeRoots.get(source.root);
        if (
          root &&
          !this.stopped &&
          failedThisScan.size === 0 &&
          !seen.has(source.identity) &&
          !candidates.some(({ snapshot }) => snapshot.sessionId === source.sessionId)
        )
          verification.discovery = { roots: verifiedRoots, inspected };
        return;
      }
      const sources = await this.storage.listPiSourceRefs();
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
            this.verifiedFiles.delete(String(source.path));
          }
        }
      }
      const cleanedSources = sources.filter((source) => source.status === 'cleaned');
      const cleanedIdentityForSession = (sessionId: string, identity: string) =>
        cleanedSources.some(
          (source) =>
            String(source.sessionId) === sessionId && String(source.identity) === identity,
        ) &&
        !sources.some(
          (source) =>
            source.status !== 'cleaned' &&
            String(source.sessionId) === sessionId &&
            String(source.identity) === identity,
        );
      const counts = new Map<string, Set<string>>();
      for (const source of sources) {
        if (source.status === 'cleaned') continue;
        const session = String(source.sessionId),
          id = String(source.identity);
        const set = counts.get(session) ?? new Set<string>();
        set.add(id);
        counts.set(session, set);
      }
      const allowCleanedPaths = new Set<string>();
      for (const target of requestedTargets ?? []) {
        if (!target.allowCleanedSession || !target.path) continue;
        const targetPath = String(target.path);
        allowCleanedPaths.add(resolve(targetPath));
        const resolvedRoot = await realpath(target.root).catch(() => undefined);
        allowCleanedPaths.add(
          resolve(await canonicalTargetPath(targetPath, target.root, resolvedRoot)),
        );
      }
      for (const candidate of candidates) {
        const { sessionId, identity: id } = candidate.snapshot;
        if (
          cleanedIdentityForSession(sessionId, String(id)) &&
          !allowCleanedPaths.has(resolve(candidate.path))
        )
          continue;
        const set = counts.get(sessionId) ?? new Set<string>();
        set.add(id);
        counts.set(sessionId, set);
      }
      state.phase = 'importing';
      this.liveTotal = candidates.length;
      await update();
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
      while (candidates.length) {
        if (this.stopped) break;
        const priorityIndex = candidates.findIndex(
          (candidate) => candidate.snapshot.sessionId === this.prioritySession,
        );
        const candidate = candidates.splice(Math.max(0, priorityIndex), 1)[0];
        if (!candidate) break;
        const metadata = candidate.snapshot;
        const oldId = createHash('sha256').update(metadata.identity).digest('hex');
        const oldSource = sources.find((source) => source.id === oldId);
        // A deleted file's inode can be reused for a different session. Keep existing IDs for
        // known sources, but give the new session its own stable identity in that case.
        const id =
          oldSource &&
          (oldSource.sessionId !== metadata.sessionId || oldSource.status === 'cleaned')
            ? createHash('sha256')
                .update(metadata.identity)
                .update('\0')
                .update(metadata.sessionId)
                .digest('hex')
            : oldId;
        // Cleanup tombstones also reject late writes. Rediscovery cannot lift that fence.
        const cleanedForSession = sources.some(
          (source) => source.status === 'cleaned' && source.sessionId === metadata.sessionId,
        );
        const activeForSession = sources.some(
          (source) => source.status !== 'cleaned' && source.sessionId === metadata.sessionId,
        );
        const allowCleaned = allowCleanedPaths.has(resolve(candidate.path));
        const cleanedIdentityMatchesSession = cleanedIdentityForSession(
          metadata.sessionId,
          String(metadata.identity),
        );
        if (
          (cleanedIdentityMatchesSession && !allowCleaned) ||
          (cleanedForSession && !activeForSession && !allowCleaned)
        ) {
          this.committed.delete(id);
          this.verifiedFiles.delete(candidate.path);
          succeed(candidate.configured, candidate.path);
          continue;
        }
        const conflicting = (counts.get(metadata.sessionId)?.size ?? 0) > 1;
        if (conflicting)
          fail(
            candidate.configured,
            candidate.path,
            new Error(`Session ID belongs to multiple source files: ${metadata.sessionId}`),
          );
        const completeSource = () => {
          if (!conflicting) succeed(candidate.configured, candidate.path);
        };
        const preferRequests =
          canonical ||
          (requestSessions.has(metadata.sessionId) && !hiddenSessions.has(metadata.sessionId));
        const existingActive = (await this.storage.listPiGenerations(id)).find(
          (item) => item.active,
        );
        const restoreHistory = canonical
          ? existingActive?.checkpoint?.requestFormat !== 'requests'
          : !preferRequests && existingActive?.checkpoint?.requestOnly === true;
        const cached = this.committed.get(id);
        if (
          !restoreHistory &&
          cached?.hash === metadata.hash &&
          cached.path === candidate.path &&
          cached.root === candidate.root
        ) {
          const verified = this.verifiedFiles.get(candidate.path);
          const active = (await this.storage.listPiGenerations(id)).find((item) => item.active);
          const saved = active?.checkpoint?.verifiedFile as { checkedAt?: number } | undefined;
          if (
            verified &&
            active &&
            verified.snapshot.hash === metadata.hash &&
            (saved?.checkedAt ?? 0) < verified.checkedAt
          )
            await this.storage
              .savePiVerifiedFile(id, active.generation, metadata.hash, verified)
              .catch(() => {});
          while (!this.stopped && (await this.storage.prunePiGenerations(id, this.batchEntries)))
            await new Promise<void>((resolve) => setImmediate(resolve));
          state.completed++;
          completeSource();
          await update();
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
            !restoreHistory &&
            current?.offset === metadata.offset &&
            (current.checkpoint?.hash === metadata.hash ||
              current.checkpoint?.hash === metadata.prefixHash)
          ) {
            while (!this.stopped && (await this.storage.prunePiGenerations(id, this.batchEntries)))
              await new Promise<void>((resolve) => setImmediate(resolve));
            const activeHash = current.checkpoint?.hash ?? metadata.hash;
            this.committed.set(id, {
              hash: activeHash,
              path: candidate.path,
              root: candidate.root,
            });
            const verified = this.verifiedFiles.get(candidate.path);
            if (verified && verified.snapshot.hash === metadata.hash) {
              const verifiedForActive =
                activeHash === metadata.hash
                  ? verified
                  : { ...verified, snapshot: { ...verified.snapshot, hash: activeHash } };
              await this.storage
                .savePiVerifiedFile(id, current.generation, activeHash, verifiedForActive)
                .catch(() => {});
            }
            state.completed++;
            completeSource();
            await update();
            continue;
          }
          const resumed = candidate.fast
            ? undefined
            : generations.findLast(
                (item) =>
                  !item.active &&
                  !item.checkpoint?.staged &&
                  !item.checkpoint?.requestOnly &&
                  item.checkpoint?.hash === metadata.hash &&
                  item.offset <= metadata.offset,
              );
          const active = generations.find((item) => item.active);
          const reusePrefix =
            !preferRequests &&
            !restoreHistory &&
            !metadata.legacy &&
            active?.checkpoint?.hash === metadata.prefixHash;
          // A verified prefix of a plain session is never re-copied: the new tail lands in a
          // staging generation and is merged into the untouched active one after verification.
          const appendBase =
            !resumed &&
            reusePrefix &&
            active &&
            active.offset > 0 &&
            active.checkpoint?.hash &&
            !hiddenSessions.has(metadata.sessionId)
              ? active
              : undefined;
          const chosenGeneration =
            resumed?.generation ??
            (appendBase
              ? await this.storage.stagePiAppend(
                  id,
                  appendBase.generation,
                  appendBase.offset,
                  String(appendBase.checkpoint?.hash),
                )
              : await this.storage.beginPiGeneration(id));
          generation = chosenGeneration;
          const currentGeneration = chosenGeneration;
          let offset = resumed?.offset ?? appendBase?.offset ?? 0;
          const checkpoint = {
            hash: metadata.hash,
            header: metadata.header,
            ...(preferRequests ? { requestOnly: true } : {}),
          };
          // A staged append already sits on the verified prefix, so there is nothing to copy.
          while (!appendBase && reusePrefix && active && offset < active.offset) {
            if (this.stopped) throw new Error('Sync stopped');
            offset = await this.storage.copyPiGenerationBatch(
              id,
              active.generation,
              currentGeneration,
              offset,
              this.batchEntries,
              checkpoint,
            );
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          const value = preferRequests
            ? metadata
            : await read(
                {
                  path: candidate.path,
                  root: candidate.root,
                  maxBytes: this.maxFileBytes,
                  batchEntries: this.batchEntries,
                  resumeOffset: offset,
                  ...(typeof active?.checkpoint?.sessionName === 'string'
                    ? { sessionName: active.checkpoint.sessionName }
                    : {}),
                  metadataOnly: false,
                  ...(candidate.fast && offset === candidate.fast.offset
                    ? {
                        fastCheckpoint: {
                          segments: candidate.fast.segments,
                          fingerprint: candidate.fast.fingerprint,
                        },
                      }
                    : {}),
                  ...(reusePrefix &&
                  active?.offset === offset &&
                  active.checkpoint?.line !== undefined
                    ? { resumeLine: active.checkpoint.line }
                    : {}),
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
                    preferRequests: !hiddenSessions.has(metadata.sessionId),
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
              generation: currentGeneration,
              expectedOffset: offset,
              offset: value.offset,
              entries: [],
              preferRequests: !hiddenSessions.has(metadata.sessionId),
              checkpoint: { ...checkpoint, hash: value.hash },
            });
          const hidden = (await this.storage.listHiddenPiSessions()).find(
            (item) => item.sourceId === id && item.sessionId === metadata.sessionId,
          );
          if (candidate.fast && hidden)
            throw new Error('Hidden session requires full verification');
          const baselineOffset = Number(hidden?.baselineOffset);
          const canVerifyBaseline =
            !metadata.legacy &&
            failedThisScan.size === 0 &&
            completeRoots.has(candidate.root) &&
            hidden?.baselineIdentity === metadata.identity &&
            typeof hidden.baselineHash === 'string' &&
            Number.isSafeInteger(baselineOffset) &&
            baselineOffset >= 0 &&
            baselineOffset <= value.size;
          const needsCheck =
            !preferRequests || !canonical || Boolean(hidden) || Boolean(candidate.fast);
          const check = needsCheck
            ? await read({
                path: candidate.path,
                root: candidate.root,
                maxBytes: this.maxFileBytes,
                metadataOnly: true,
                limitBytes: value.size,
                ...(candidate.fast
                  ? {
                      header: metadata.header,
                      resumeOffset: candidate.fast.offset,
                      resumeLine: candidate.fast.line,
                      fastCheckpoint: {
                        segments: candidate.fast.segments,
                        fingerprint: candidate.fast.fingerprint,
                      },
                      verifyCheckpoint: {
                        segments: candidate.fast.segments,
                        offset: candidate.fast.offset,
                      },
                    }
                  : !metadata.legacy
                    ? {
                        header: metadata.header,
                        resumeOffset: value.offset,
                        resumeLine: value.line,
                      }
                    : {}),
                ...(canVerifyBaseline ? { prefixLength: baselineOffset } : {}),
              })
            : undefined;
          if (
            check &&
            (check.identity !== value.identity ||
              check.hash !== value.hash ||
              (candidate.fast && !check.segmentsValid))
          )
            throw new Error('File changed during import');
          const proof =
            canVerifyBaseline && check?.prefixHash === hidden.baselineHash
              ? {
                  sessionId: metadata.sessionId,
                  baselineGeneration: Number(hidden.generation),
                  identity: metadata.identity,
                  offset: baselineOffset,
                  hash: hidden.baselineHash as string,
                }
              : undefined;
          if (this.stopped) break;
          const requestIds: string[] = [];
          let capturedActivity = false;
          const recordRequestId = (input: PiRequestImport, result?: unknown) => {
            // Ambiguous calls below minOffset are re-emitted to refresh captureFallback; they
            // predate the hidden baseline and are not evidence of new activity.
            if (proof === undefined || input.entryOffset < proof.offset) return;
            if (result === 'captured') capturedActivity = true;
            else requestIds.push(input.id);
          };
          if (canonical && (!hidden || proof)) {
            const save = this.storage.importPiRequest?.bind(this.storage);
            if (!save) throw new Error('Storage does not support canonical Pi request imports');
            const { importPiFileRequests } = await import('./pi-request-import.ts');
            const verifiedAppendOffset =
              !hidden &&
              !metadata.legacy &&
              active?.checkpoint?.requestFormat === 'requests' &&
              active.offset > 0 &&
              active.offset <= value.offset &&
              ((candidate.fast && candidate.fast.offset === active.offset) ||
                active.checkpoint.hash === metadata.prefixHash)
                ? active.offset
                : undefined;
            const importMinOffset = hidden ? baselineOffset : verifiedAppendOffset;
            let disconnect: (() => Promise<Error | undefined>) | undefined;
            await importPiFileRequests(
              {
                source: {
                  id,
                  sessionId: metadata.sessionId,
                  path: candidate.path,
                  root: candidate.root,
                  identity: metadata.identity,
                  status: 'available',
                },
                offset: value.offset,
                hash: value.hash,
                maxBytes: this.maxFileBytes,
                ...(importMinOffset !== undefined ? { minOffset: importMinOffset } : {}),
                ...(value.segments ? { segments: value.segments } : {}),
              },
              async (input) => {
                const result = await save(input);
                recordRequestId(input, result);
                return result;
              },
              this.controller.signal,
              async (inputs) => {
                const result = await this.savePiRequests(inputs);
                const results = Array.isArray(result) ? result : [];
                for (const [index, input] of inputs.entries())
                  recordRequestId(input, results[index]);
                return result;
              },
              (job, batch) => {
                const opened = this.openFileJob({ import: job, batch });
                disconnect = opened.onDisconnect;
                return opened.port;
              },
              () => disconnect?.(),
            );
            while (
              !this.stopped &&
              (await this.storage.purgeCapturedPiHistory(Math.min(this.batchEntries, 4096), id))
            )
              await new Promise<void>((resolve) => setImmediate(resolve));
          }
          if (value.offset > 0) {
            const segments = value.segments ?? [
              { offset: 0, length: value.offset, hash: value.hash },
            ];
            await this.storage.commitPiBatch({
              sourceId: id,
              generation: currentGeneration,
              expectedOffset: value.offset,
              offset: value.offset,
              entries: [],
              preferRequests: canonical || !hiddenSessions.has(metadata.sessionId),
              checkpoint: {
                ...checkpoint,
                ...(canonical && (!hidden || proof)
                  ? { requestFormat: 'requests' as const, requestOnly: true }
                  : {}),
                hash: value.hash,
                header: metadata.header,
                sessionName: value.sessionName ?? null,
                line: value.line,
                segments,
                segmentFingerprint: segmentFingerprint(segments, value.offset),
              },
            });
          }
          if (this.stopped) break;
          if (appendBase && value.offset > appendBase.offset) {
            const base = appendBase;
            await this.storage.mergePiGeneration({
              sourceId: id,
              generation: currentGeneration,
              baseGeneration: base.generation,
              baseOffset: base.offset,
              baseHash: String(base.checkpoint?.hash),
            });
            const mergedGeneration = base.generation;
            generation = undefined;
            const verified = this.verifiedFiles.get(candidate.path);
            if (verified && verified.snapshot.hash === value.hash)
              await this.storage
                .savePiVerifiedFile(id, mergedGeneration, value.hash, verified)
                .catch(() => {});
            while (!this.stopped && (await this.storage.prunePiGenerations(id, this.batchEntries)))
              await new Promise<void>((resolve) => setImmediate(resolve));
            this.committed.set(id, {
              hash: value.hash,
              path: candidate.path,
              root: candidate.root,
            });
            if (!this.stopped && typeof this.storage.refreshHomeSessions === 'function') {
              await this.storage
                .refreshHomeSessions([metadata.sessionId], 'background')
                .catch(() => {});
            }
            state.completed++;
            completeSource();
            await update();
            continue;
          }
          const activationProof = proof ? { ...proof, requestIds, capturedActivity } : undefined;
          await this.storage.activatePiGeneration(id, currentGeneration, activationProof);
          const activatedGeneration = currentGeneration;
          generation = undefined;
          const verified = this.verifiedFiles.get(candidate.path);
          if (verified && verified.snapshot.hash === value.hash)
            await this.storage
              .savePiVerifiedFile(id, activatedGeneration, value.hash, verified)
              .catch(() => {});
          while (!this.stopped && (await this.storage.prunePiGenerations(id, this.batchEntries)))
            await new Promise<void>((resolve) => setImmediate(resolve));
          // Retry a hidden session when a failed scan prevented proving its baseline.
          if (!(hidden?.baselineHash && !metadata.legacy && failedThisScan.size > 0))
            this.committed.set(id, {
              hash: value.hash,
              path: candidate.path,
              root: candidate.root,
            });
          if (!this.stopped && typeof this.storage.refreshHomeSessions === 'function') {
            await this.storage
              .refreshHomeSessions([metadata.sessionId], 'background')
              .catch(() => {});
          }
          state.completed++;
          completeSource();
        } catch (error) {
          if (this.stopped) break;
          fail(candidate.configured, candidate.path, error);
          if (generation !== undefined)
            await this.storage.discardPiGeneration(id, generation).catch(() => {});
        }
        await update();
      }
    } catch (error) {
      if (!this.stopped) for (const root of this.options.roots) fail(root, undefined, error);
    }
    for (const failure of failures) if (failure.status === 'retrying') failure.status = 'pending';
    state.phase = this.stopped ? 'stopped' : state.failed ? 'failed' : 'idle';
    if (priorityResult) priorityResult.push({ ...state });
    await update();
  }
}
