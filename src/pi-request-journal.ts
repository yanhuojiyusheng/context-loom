import { randomUUID } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { RequestBody } from './storage.ts';

export const piRequestJournalMaxBytes = 512 * 1024 * 1024;

export type PiReplayRecord = {
  id: string;
  sessionId: string;
  responseId?: string;
  branchId?: string | null;
  sessionName?: string | null;
  createdAt?: string;
  request?: RequestBody;
  assistant?: Record<string, unknown>;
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
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return true;
  }
  const now = processStart(owner.pid);
  return !now || !owner.start || now === owner.start;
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
  private stopped = false;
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
      const dir = await open(this.directory, 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }
  private async read(name: string, metadataOnly = false): Promise<Record<string, unknown>> {
    const file = await open(
      join(this.directory, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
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
          const metadata = JSON.parse(`${head.slice(0, boundary)}}`) as Record<string, unknown>;
          if (metadata.id && metadata.sessionId) {
            if (metadata.owner === undefined) {
              const tailSize = Math.min(info.size, 4096);
              const tail = await slice(info.size - tailSize, tailSize);
              const marker = ',"owner":';
              const owner = tail.lastIndexOf(marker);
              if (owner >= 0)
                metadata.owner = JSON.parse(
                  tail.slice(owner + marker.length, tail.lastIndexOf('}')),
                );
            }
            return metadata;
          }
        }
      }
      return JSON.parse(await file.readFile('utf8')) as Record<string, unknown>;
    } finally {
      await file.close();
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
  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }
  replay(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
  private async drain(): Promise<void> {
    let files: string[];
    try {
      files = await readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let failure: unknown;
    let processed = 0;
    const names = new Set(files);
    for (const name of files) {
      if (this.stopped || processed >= 16) break;
      if (!name.endsWith('.request.json')) continue;
      const id = name.slice(0, -'.request.json'.length);
      if (!validPiRequestId(id)) continue;
      try {
        const hasResponse = names.has(`${id}.response.json`);
        let record: Record<string, unknown> | undefined;
        let metadata = this.metadata.get(id);
        if (!metadata || !hasResponse) {
          const header = await this.read(name, true);
          if (header.id !== id || typeof header.sessionId !== 'string')
            throw new Error('Invalid Pi journal identity');
          metadata = { id, sessionId: header.sessionId };
          if (!hasResponse && ownerAlive((header.owner ?? {}) as { pid?: number; start?: string }))
            continue;
        }
        processed++;
        // Normal successful captures need just a tiny ACK probe, not another context transfer.
        let persisted = await this.send(metadata);
        if (!persisted) {
          record ??= await this.read(name);
          const { owner: _owner, ...request } = record;
          const assistant = hasResponse ? await this.read(`${id}.response.json`) : undefined;
          persisted = await this.send({
            ...request,
            ...(assistant ? { assistant } : {}),
          } as PiReplayRecord);
        }
        if (persisted) {
          await rm(join(this.directory, `${id}.response.json`), { force: true });
          await rm(join(this.directory, name), { force: true });
          this.metadata.delete(id);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure ??= error;
      }
    }
    if (failure) throw failure;
  }
}
