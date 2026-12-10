import { randomUUID } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { RequestBody } from './storage.ts';

export const piRequestJournalMaxBytes = 512 * 1024 * 1024;
/** Per pass: at most 16 files touched, and at most 8 of them cleanup retries. */
const passLimit = 16;
const cleanupRetryLimit = 8;
const cleanupLimit = 16;

export type PiCapture = 'memory' | 'standalone';

export function isPiCapture(value: unknown): value is PiCapture {
  return value === 'memory' || value === 'standalone';
}

export type PiReplayRecord = {
  id: string;
  sessionId: string;
  responseId?: string;
  branchId?: string | null;
  sessionName?: string | null;
  cwd?: string | null;
  provider?: string | null;
  piCapture?: PiCapture;
  createdAt?: string;
  request?: RequestBody;
  assistant?: Record<string, unknown>;
  /** Why an ended call has no reply, carried from the archive's terminal marker. */
  failure?: string;
};
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validPiRequestId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}
function processStart(pid: number): string | undefined {
  try {
    const value = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return value
      .slice(value.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/)[19];
  } catch {
    return undefined;
  }
}
function ownerAlive(owner: { pid?: number; start?: string }): boolean {
  if (!Number.isSafeInteger(owner.pid) || !owner.pid || owner.pid < 1) return false;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
    return false;
  }
  const now = processStart(owner.pid);
  return !now || !owner.start || now === owner.start;
}

/** Which step of a replay pass failed, so the caller can log the real operation. */
export type PiJournalStage = 'directory' | 'read' | 'send' | 'cleanup';

/** One failure inside a replay pass; `piRequestId` is only set when it was verified. */
export type PiJournalFailure = { stage: PiJournalStage; piRequestId?: string; cause: unknown };

/**
 * A failed replay pass. It keeps the original error (Pi still shows that message) and records the
 * first failure of every stage, so one unreadable archive cannot hide a storage or cleanup error.
 */
export class PiJournalReplayError extends Error {
  readonly stage: PiJournalStage;
  readonly failures: readonly PiJournalFailure[];
  constructor(failures: readonly PiJournalFailure[]) {
    const cause = failures[0]?.cause;
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'PiJournalReplayError';
    this.stage = failures[0]?.stage ?? 'read';
    this.failures = failures;
  }
}

/** Short-lived disk journal: request bytes once, a separate small terminal reply, delete on ACK. */
export class PiRequestJournal {
  private readonly directory: string;
  private readonly send: (record: PiReplayRecord) => Promise<boolean>;
  private readonly metadata = new Map<
    string,
    Pick<PiReplayRecord, 'id' | 'sessionId' | 'responseId'>
  >();
  private running: Promise<void> | undefined;
  private replayAgain = false;
  private stopped = false;
  // Last archive this journal offered, so a stable directory order cannot permanently hide the rest.
  private cursor: string | undefined;
  // Calls this process knows have ended, so a failed marker write cannot make one look running.
  private readonly ended = new Set<string>();
  // IDs whose files are already acknowledged but not yet gone; retried before any new send.
  private readonly cleanup = new Set<string>();
  constructor(directory: string, send: (record: PiReplayRecord) => Promise<boolean>) {
    this.directory = directory;
    this.send = send;
  }
  private async write(name: string, value: unknown): Promise<void> {
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) > piRequestJournalMaxBytes)
      throw new Error('Pi journal file exceeds 512 MiB');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory())
      throw new Error('Pi journal directory is not regular');
    const temporary = join(this.directory, `.${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, join(this.directory, name));
      try {
        const dir = await open(this.directory, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EISDIR' && code !== 'EINVAL' && code !== 'EPERM' && code !== 'EBADF')
          throw error;
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }
  private async read(name: string, metadataOnly = false): Promise<Record<string, unknown>> {
    const filePath = join(this.directory, name);
    const linkInfo = await lstat(filePath);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile())
      throw new Error('Invalid Pi journal file: expected a regular file');
    const file = await open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error('Invalid Pi journal file: expected a regular file');
      if (info.size > piRequestJournalMaxBytes) throw new Error('Pi journal file exceeds 512 MiB');
      if (metadataOnly) {
        const slice = async (position: number, bytes: number) => {
          const buffer = Buffer.alloc(bytes);
          let used = 0;
          while (used < bytes) {
            const { bytesRead } = await file.read(buffer, used, bytes - used, position + used);
            if (!bytesRead) break;
            used += bytesRead;
          }
          return buffer.subarray(0, used).toString('utf8');
        };
        const head = await slice(0, Math.min(info.size, 64 * 1024));
        // Our JSON envelope places metadata before request. Inspect ownership and ACK without
        // parsing a large payload; older envelopes put owner after request, so also read its tail.
        const boundary = head.indexOf(',"request":');
        if (boundary > 0) {
          try {
            const metadata = JSON.parse(`${head.slice(0, boundary)}}`) as Record<string, unknown>;
            if (metadata.id && metadata.sessionId) {
              if (metadata.owner === undefined) {
                const tailSize = Math.min(info.size, 4096);
                const tail = await slice(info.size - tailSize, tailSize);
                const marker = ',"owner":';
                const owner = tail.lastIndexOf(marker);
                if (owner >= 0) {
                  try {
                    metadata.owner = JSON.parse(
                      tail.slice(owner + marker.length, tail.lastIndexOf('}')),
                    );
                  } catch {
                    // Fall through to full JSON parse when the tail substring is inside payload data.
                    return JSON.parse(await file.readFile('utf8')) as Record<string, unknown>;
                  }
                }
              }
              return metadata;
            }
          } catch {
            // Fall through to full JSON parse if the prefix envelope is not standard.
          }
        }
      }
      return JSON.parse(await file.readFile('utf8')) as Record<string, unknown>;
    } finally {
      await file.close();
    }
  }
  private async readOptional(name: string): Promise<Record<string, unknown> | undefined> {
    try {
      return await this.read(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
      throw error;
    }
  }
  private async exists(name: string): Promise<boolean> {
    try {
      await lstat(join(this.directory, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
      throw error;
    }
  }
  async begin(record: PiReplayRecord): Promise<void> {
    if (!validPiRequestId(record.id) || !record.sessionId || !record.request || !record.createdAt)
      throw new Error('Invalid Pi journal request');
    const { request, ...metadata } = record;
    await this.write(`${record.id}.request.json`, {
      ...metadata,
      owner: { pid: process.pid, start: processStart(process.pid) },
      request,
    });
    this.metadata.set(record.id, { id: record.id, sessionId: record.sessionId });
    this.ended.delete(record.id);
  }
  async finish(
    id: string,
    assistant: Record<string, unknown>,
    options: { replay?: boolean } = {},
  ): Promise<void> {
    if (!validPiRequestId(id)) throw new Error('Invalid Pi journal request ID');
    await this.write(`${id}.response.json`, assistant);
    const metadata = this.metadata.get(id);
    if (metadata && typeof assistant.responseId === 'string')
      metadata.responseId = assistant.responseId;
    if (options.replay !== false) await this.replay();
  }
  /**
   * Record that the call ended without an assistant reply (rejected, aborted, or no message).
   * The request body stays on disk until persistence is confirmed, and the marker is what lets a
   * later pass treat the archive as finished instead of a call still running in its owner.
   */
  async abandon(
    id: string,
    reason: string,
    options: { assistant?: Record<string, unknown>; replay?: boolean } = {},
  ): Promise<void> {
    if (!validPiRequestId(id)) throw new Error('Invalid Pi journal request ID');
    // Write the terminal marker before exposing `ended` to concurrent drain passes so replay
    // never uploads the request without its terminal reason/assistant.
    try {
      await this.write(`${id}.terminal.json`, {
        reason,
        at: new Date().toISOString(),
        ...(options.assistant ? { assistant: options.assistant } : {}),
      });
    } finally {
      this.ended.add(id);
    }
    if (options.replay !== false) await this.replay();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }
  replay(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.replayAgain = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.replayAgain = false;
        await this.drain();
      } while (this.replayAgain && !this.stopped);
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
  private async drain(): Promise<void> {
    const trackedMetadata = [...this.metadata.keys()];
    const trackedEnded = [...this.ended];
    let files: string[];
    try {
      files = await readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        for (const id of trackedMetadata) if (!this.cleanup.has(id)) this.metadata.delete(id);
        for (const id of trackedEnded) if (!this.cleanup.has(id)) this.ended.delete(id);
        return;
      }
      throw new PiJournalReplayError([{ stage: 'directory', cause: error }]);
    }
    const failures = new Map<PiJournalStage, PiJournalFailure>();
    const fail = (stage: PiJournalStage, error: unknown, piRequestId: string) => {
      if (stage !== 'send' && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      if (!failures.has(stage)) failures.set(stage, { stage, piRequestId, cause: error });
    };
    // Remove files for IDs that already persisted. No request read and no second upload.
    let processed = 0;
    let retried = 0;
    for (const id of [...this.cleanup]) {
      if (this.stopped || processed >= passLimit || retried >= cleanupRetryLimit) break;
      processed++;
      retried++;
      try {
        await this.removeFiles(id);
        this.cleanup.delete(id);
        this.metadata.delete(id);
      } catch (error) {
        // Keep the ACK: move the ID to the tail so other entries still get a turn.
        this.cleanup.delete(id);
        this.cleanup.add(id);
        fail('cleanup', error, id);
      }
    }
    const names = new Set(files);
    for (const id of trackedMetadata) {
      if (!names.has(`${id}.request.json`) && !this.cleanup.has(id)) this.metadata.delete(id);
    }
    for (const id of trackedEnded) {
      if (!names.has(`${id}.request.json`) && !this.cleanup.has(id)) this.ended.delete(id);
    }
    // The cursor and the scan must use the same order, independent of readdir's ordering.
    const requests = files.filter((name) => name.endsWith('.request.json')).sort();
    const cursor = this.cursor;
    const next = cursor === undefined ? 0 : requests.findIndex((name) => name > cursor);
    const ordered = next > 0 ? [...requests.slice(next), ...requests.slice(0, next)] : requests;
    for (const name of ordered) {
      if (this.stopped || processed >= passLimit) break;
      const id = name.slice(0, -'.request.json'.length);
      if (!validPiRequestId(id)) continue;
      if (this.cleanup.has(id)) continue;
      // A full cleanup set means every confirmation slot is taken; keep files for the next round.
      if (this.cleanup.size >= cleanupLimit) break;
      let stage: PiJournalStage = 'read';
      try {
        const hasResponse = names.has(`${id}.response.json`);
        const hasTerminal = !hasResponse && names.has(`${id}.terminal.json`);
        let record: Record<string, unknown> | undefined;
        let metadata = this.metadata.get(id);
        if (!metadata || !hasResponse) {
          const header = await this.read(name, true);
          if (header.id !== id || typeof header.sessionId !== 'string')
            throw new Error('Invalid Pi journal identity');
          metadata = { id, sessionId: header.sessionId };
          // A missing reply file alone only means "still running" for a live owner; an ended call
          // without a reply must not wait for that process to exit.
          if (
            !hasResponse &&
            !hasTerminal &&
            !this.ended.has(id) &&
            ownerAlive((header.owner ?? {}) as { pid?: number; start?: string })
          )
            continue;
        }
        processed++;
        this.cursor = name;
        stage = 'send';
        // Normal successful captures need just a tiny ACK probe, not another context transfer.
        let persisted = await this.send(metadata);
        if (!persisted) {
          stage = 'read';
          record ??= await this.read(name);
          const { owner: _owner, ...request } = record;
          // Re-check disk directly instead of trusting the readdir snapshot from the start of
          // drain(), so a response/terminal file written concurrently (or just before a short-
          // lived owner exited) is never dropped and deleted as an empty interrupted capture.
          const responseFile = await this.readOptional(`${id}.response.json`);
          const terminal = responseFile
            ? undefined
            : await this.readOptional(`${id}.terminal.json`);
          // If a reply or terminal marker was present at readdir(), or if the request envelope
          // itself has already vanished, another scanner concurrently confirmed and cleaned up
          // this archive. Skip it instead of replaying an empty interrupted record.
          if (
            !responseFile &&
            !terminal &&
            (hasResponse || hasTerminal || !(await this.exists(name)))
          )
            continue;
          const assistant =
            responseFile ??
            (terminal?.assistant && typeof terminal.assistant === 'object'
              ? (terminal.assistant as Record<string, unknown>)
              : undefined);
          stage = 'send';
          persisted = await this.send({
            ...request,
            ...(assistant ? { assistant } : {}),
            ...(typeof terminal?.reason === 'string' ? { failure: terminal.reason } : {}),
          } as PiReplayRecord);
        }
        if (persisted) {
          this.cleanup.add(id);
          stage = 'cleanup';
          await this.removeFiles(id);
          this.cleanup.delete(id);
          this.metadata.delete(id);
        }
      } catch (error) {
        // A stored ACK stays authoritative even when only the request file resisted deletion.
        fail(stage, error, id);
      }
    }
    if (failures.size) throw new PiJournalReplayError([...failures.values()]);
  }
  private async removeFiles(id: string): Promise<void> {
    this.ended.delete(id);
    // Remove the request envelope first so no concurrent scanner can discover a half-deleted
    // archive (missing its response/terminal file) and replay it as an empty interrupted call.
    await rm(join(this.directory, `${id}.request.json`), { force: true });
    await rm(join(this.directory, `${id}.response.json`), { force: true });
    await rm(join(this.directory, `${id}.terminal.json`), { force: true });
  }
}
