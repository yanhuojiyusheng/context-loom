import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { PiCurrentView, PiNativeContext } from './pi-current.ts';
import { defaultPiMaxFileBytes, formatByteSize, piCurrentMaxBytes } from './pi-current-limits.ts';
import {
  PiHistoryParser,
  type PiRecord,
  piHistorySystemPrompt,
  piHistoryTools,
  projectPiBranch,
} from './pi-history.ts';
import { type IntegritySegment, verifySegments } from './pi-integrity.ts';
import { isInsideSyncRoot } from './pi-sync.ts';
import { waitForRead } from './read-deadline.ts';

type Source = { path: string; root: string };
const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
/** Records opened per directory-scan batch; kept modest so scans do not starve dns.lookup. */
const scanBatch = 16;
const maxConcurrentViews = 4;
const record = (value: unknown): PiRecord | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as PiRecord) : undefined;

async function openVerifiedPiFile(source: Source, rootAlreadyCanonical = false) {
  const root = rootAlreadyCanonical ? source.root : await realpath(source.root);
  const beforePath = await lstat(source.path);
  if (!beforePath.isFile() || beforePath.isSymbolicLink())
    throw new Error('Pi record is not a regular file');
  const handle = await open(source.path, flags);
  try {
    const before = await handle.stat();
    let resolved: string;
    if (process.platform === 'linux') {
      try {
        resolved = await realpath(`/proc/self/fd/${handle.fd}`);
      } catch {
        resolved = await realpath(source.path);
      }
    } else {
      resolved = await realpath(source.path);
    }
    if (
      !before.isFile() ||
      before.dev !== beforePath.dev ||
      before.ino !== beforePath.ino ||
      !isInsideSyncRoot(root, resolved)
    )
      throw new Error('Pi record is outside the configured session directory');
    return { handle, stat: before };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** An immutable, validated input prefix for canonical imports. Nothing is written to disk. */
export async function readPiRecordedSource(
  source: Source,
  options: {
    maxBytes?: number;
    limitBytes?: number;
    expectedHash?: string;
    segments?: IntegritySegment[];
  } = {},
) {
  const { handle, stat: before } = await openVerifiedPiFile(source);
  try {
    const size = options.limitBytes ?? before.size;
    const maxBytes = options.maxBytes ?? defaultPiMaxFileBytes;
    if (size < 0 || size > before.size) throw new Error('Pi record was truncated before reading');
    if (size > maxBytes)
      throw new Error(
        `Pi record exceeds byte limit (${formatByteSize(size)} > ${formatByteSize(maxBytes)})`,
      );
    const parser = new PiHistoryParser();
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, size)));
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - offset),
        offset,
      );
      if (!bytesRead) throw new Error('Pi record was truncated during reading');
      const chunk = buffer.subarray(0, bytesRead);
      parser.push(chunk);
      digest.update(chunk);
      offset += bytesRead;
    }
    const hash = digest.digest('hex');
    if (options.segments && !(await verifySegments(handle, options.segments, size)))
      throw new Error('Pi record no longer matches its verified segments');
    const after = await handle.stat();
    if (
      options.expectedHash
        ? hash !== options.expectedHash || after.size < size
        : after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs ||
          after.ctimeMs !== before.ctimeMs
    )
      throw new Error('Pi record changed during reading');
    const parsed = parser.finish();
    if (parsed.diagnostics.length)
      throw new Error(
        `Invalid Pi records: ${parsed.diagnostics.map((item) => item.code).join(', ')}`,
      );
    return { parsed, hash };
  } finally {
    await handle.close();
  }
}

/** Read-only Pi records. No Loom storage connection, provider call or history import. */
export class PiCurrentFiles {
  private readonly roots: readonly string[];
  private readonly maxBytes: number;
  private readonly maxFileBytes: number;
  private readonly now: () => number;
  private indexedAt = -Infinity;
  private indexing: Promise<void> | undefined;
  private indexingForced = false;
  private readonly index = new Map<string, Source[]>();
  private readonly cached = new Map<string, { key: string; bytes: number; view: PiCurrentView }>();
  private cachedBytes = 0;
  private readonly cacheMaxBytes: number;
  private readonly inFlightViews = new Map<string, Promise<PiCurrentView | undefined>>();
  private activeViews = 0;
  private readonly viewWaiters: Array<() => void> = [];
  constructor(
    roots: readonly string[],
    options: {
      maxBytes?: number;
      maxFileBytes?: number;
      cacheMaxBytes?: number;
      now?: () => number;
    } = {},
  ) {
    this.roots = roots;
    this.maxBytes = options.maxBytes ?? piCurrentMaxBytes;
    this.maxFileBytes = options.maxFileBytes ?? options.maxBytes ?? defaultPiMaxFileBytes;
    this.cacheMaxBytes = options.cacheMaxBytes ?? piCurrentMaxBytes;
    this.now = options.now ?? (() => performance.now());
  }
  private remember(sessionId: string, key: string, bytes: number, view: PiCurrentView): void {
    const previous = this.cached.get(sessionId);
    this.cachedBytes -= previous?.bytes ?? 0;
    if (bytes > this.cacheMaxBytes) this.cached.delete(sessionId);
    else {
      // Updating an existing session preserves its original FIFO position.
      this.cached.set(sessionId, { key, bytes, view });
      this.cachedBytes += bytes;
    }
    while (this.cached.size > 3 || this.cachedBytes > this.cacheMaxBytes) {
      const oldest = this.cached.entries().next().value;
      if (!oldest) break;
      this.cached.delete(oldest[0]);
      this.cachedBytes -= oldest[1].bytes;
    }
  }
  private async opened(source: Source, rootAlreadyCanonical = false) {
    return (await openVerifiedPiFile(source, rootAlreadyCanonical)).handle;
  }
  private async header(source: Source): Promise<string | undefined> {
    const handle = await this.opened(source, true);
    try {
      const chunks: Buffer[] = [];
      let offset = 0;
      while (offset < 1024 * 1024) {
        const buffer = Buffer.allocUnsafe(4096);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        if (!bytesRead) return undefined;
        const newline = buffer.subarray(0, bytesRead).indexOf(10);
        chunks.push(buffer.subarray(0, newline < 0 ? bytesRead : newline));
        if (newline >= 0) {
          const value = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          return value?.type === 'session' && typeof value.id === 'string' ? value.id : undefined;
        }
        offset += bytesRead;
      }
      return undefined;
    } finally {
      await handle.close();
    }
  }
  private async discover(force: boolean): Promise<void> {
    if (this.indexing) {
      if (!force || this.indexingForced) return this.indexing;
      await this.indexing.catch(() => {});
      if (this.indexing) return this.indexing;
    }
    if (!force && this.now() - this.indexedAt < 5000) return;
    this.indexingForced = force;
    this.indexing = (async () => {
      const next = new Map<string, Source[]>();
      let files = 0;
      let directories = 0;
      for (const configured of this.roots) {
        let root: string;
        try {
          root = await realpath(configured);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        const pending = [{ path: root, depth: 0 }];
        const sources: Source[] = [];
        while (pending.length) {
          const current = pending.pop();
          if (!current) break;
          if (++directories > 10000 || current.depth > 64)
            throw new Error('Pi session directory scan exceeds its limit');
          // `readdir` collects one directory in a single call; the `opendir` async iterator cost
          // roughly four times as much across 1723 records.
          const entries = await readdir(current.path, { withFileTypes: true });
          for (const item of entries) {
            const path = join(current.path, item.name);
            if (item.isDirectory()) {
              if (item.name !== 'subagent-artifacts')
                pending.push({ path, depth: current.depth + 1 });
            } else if (item.isFile() && item.name.endsWith('.jsonl')) {
              if (++files > 10000) throw new Error('Pi record scan exceeds its file limit');
              sources.push({ path, root });
            }
          }
        }
        // 1723 records cost one round trip each when opened in sequence, so read the identifying
        // first line in bounded parallel batches instead.
        for (let at = 0; at < sources.length; at += scanBatch) {
          const batch = sources.slice(at, at + scanBatch);
          const headers = await Promise.all(
            batch.map(
              (source) => this.header(source).catch(() => undefined), // New files are retried next scan.
            ),
          );
          headers.forEach((id, index) => {
            const source = batch[index];
            if (id && source) next.set(id, [...(next.get(id) ?? []), source]);
          });
        }
      }
      this.index.clear();
      for (const [id, sources] of next) this.index.set(id, sources);
      this.indexedAt = this.now();
    })().finally(() => {
      this.indexing = undefined;
      this.indexingForced = false;
    });
    return this.indexing;
  }
  private async acquireViewSlot(): Promise<() => void> {
    if (this.activeViews >= maxConcurrentViews) {
      await new Promise<void>((resolve) => {
        this.viewWaiters.push(resolve);
      });
    }
    this.activeViews++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeViews--;
      this.viewWaiters.shift()?.();
    };
  }
  async view(
    sessionId: string,
    since?: string,
    refresh = false,
    signal?: AbortSignal,
  ): Promise<PiCurrentView | undefined> {
    signal?.throwIfAborted();
    if (!sessionId || sessionId.length > 512) throw new Error('Invalid Pi current identifier');
    const inflightKey = `${sessionId}|${refresh ? '1' : '0'}`;
    let shared = this.inFlightViews.get(inflightKey);
    if (!shared) {
      const created = this.loadView(sessionId, refresh).finally(() => {
        if (this.inFlightViews.get(inflightKey) === created) this.inFlightViews.delete(inflightKey);
      });
      this.inFlightViews.set(inflightKey, created);
      shared = created;
    }
    const result = await (signal ? waitForRead(shared, signal) : shared);
    signal?.throwIfAborted();
    if (!result) return undefined;
    if (!refresh && since !== undefined && since === result.snapshotId) {
      const { snapshot: _snapshot, ...unchanged } = result;
      return { ...unchanged, unchanged: true };
    }
    return result;
  }
  private async loadView(sessionId: string, refresh: boolean): Promise<PiCurrentView | undefined> {
    await this.discover(refresh);
    const candidates = await Promise.all(
      (this.index.get(sessionId) ?? []).map(async (source) => {
        try {
          return { source, stat: await lstat(source.path) };
        } catch {
          return undefined;
        }
      }),
    );
    const chosen = candidates
      .filter(
        (value): value is NonNullable<typeof value> =>
          value?.stat.isFile() === true && !value.stat.isSymbolicLink(),
      )
      .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)[0];
    if (!chosen) return undefined;
    const { source } = chosen;
    const releaseSlot = await this.acquireViewSlot();
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await this.opened(source);
      const before = await handle.stat();
      if (before.size > this.maxFileBytes)
        throw new Error(
          `Pi session record exceeds the ${formatByteSize(this.maxFileBytes)} limit (current ${formatByteSize(before.size)})`,
        );
      const key = `${source.path}:${before.dev}:${before.ino}:${before.size}:${before.mtimeMs}:${before.ctimeMs}`;
      const cache = this.cached.get(sessionId);
      if (!refresh && cache?.key === key) {
        return cache.view;
      }
      const parser = new PiHistoryParser();
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, before.size)));
      let offset = 0;
      while (offset < before.size) {
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(buffer.length, before.size - offset),
          offset,
        );
        if (!bytesRead)
          throw new Error('Pi session record was truncated during read; please refresh');
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        parser.push(chunk);
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs
      )
        throw new Error('Pi session record is being updated; please refresh and retry');
      const parsed = parser.finish();
      if (parsed.diagnostics.length)
        throw new Error(
          `Pi session record is corrupted: ${parsed.diagnostics.map((item) => item.code).join(', ')}`,
        );
      if (parsed.header?.id !== sessionId)
        throw new Error('Pi session record identity changed; please refresh');
      const projection = projectPiBranch(parsed.entries);
      if (projection.diagnostics.length)
        throw new Error(
          `Pi context could not be fully parsed: ${projection.diagnostics.map((item) => item.code).join(', ')}`,
        );
      let model: PiNativeContext['model'] = null;
      let thinkingLevel: string | null = null;
      let sessionName: string | undefined;
      for (const entry of projection.path) {
        if (entry.type === 'model_change')
          model = {
            provider: typeof entry.data.provider === 'string' ? entry.data.provider : null,
            id: typeof entry.data.modelId === 'string' ? entry.data.modelId : null,
            api: null,
          };
        const message = record(entry.data.message);
        if (message?.role === 'assistant' && typeof message.model === 'string')
          model = {
            provider:
              typeof message.provider === 'string' ? message.provider : (model?.provider ?? null),
            id: message.model,
            api: typeof message.api === 'string' ? message.api : null,
          };
        if (entry.type === 'thinking_level_change' && typeof entry.data.thinkingLevel === 'string')
          thinkingLevel = entry.data.thinkingLevel;
        if (entry.type === 'session_info' && typeof entry.data.name === 'string')
          sessionName = entry.data.name;
      }
      const snapshot: PiNativeContext = {
        capturedAt: new Date().toISOString(),
        source: 'session-file',
        sourcePath: source.path,
        recordedAt: before.mtime.toISOString(),
        partial: parsed.committedBytes < before.size,
        branchId: projection.path.at(-1)?.id ?? null,
        systemPrompt: piHistorySystemPrompt(projection.messages),
        messages: projection.messages,
        tools: piHistoryTools(projection.messages),
        model,
        thinkingLevel,
        ...(sessionName ? { sessionName } : {}),
      };
      const bytes = Buffer.byteLength(JSON.stringify(snapshot));
      if (bytes > this.maxBytes)
        throw new Error(`Pi current context exceeds the ${formatByteSize(this.maxBytes)} limit`);
      const view: PiCurrentView = {
        state: 'ready',
        sessionId,
        instances: [],
        snapshotId: hash.digest('hex'),
        snapshot,
      };
      this.remember(sessionId, key, bytes, view);
      return view;
    } finally {
      await handle?.close();
      releaseSlot();
    }
  }
}
