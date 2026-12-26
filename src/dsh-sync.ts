import { createHash } from 'node:crypto';
import type { AsyncStorage } from './async-storage.ts';
import {
  DEFAULT_DSH_MAX_FILE_BYTES,
  type DshParsedSession,
  type DshSessionArtifact,
  discoverDshSessionArtifacts,
  readDshJsonlFile,
  readDshSqliteSession,
  reconstructDshSession,
} from './dsh-history.ts';
import type { DshSourceRow, DshSyncFailure, DshSyncState } from './storage-dsh.ts';

const DEFAULT_DSH_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const DSH_IMPORT_BATCH_SIZE = 16;

export interface DshSyncOptions {
  roots: readonly string[];
  maxFileBytes?: number;
  intervalMs?: number;
  onWarning?: (message: string) => void;
  onSynced?: () => void;
}

export interface DshSyncScanOptions {
  sessionId?: string;
  force?: boolean;
}

function dshSourceIdForArtifact(artifact: DshSessionArtifact): string {
  const key =
    artifact.backend === 'sqlite'
      ? `sqlite\0${artifact.resolvedRoot}\0${artifact.sessionId ?? ''}`
      : `jsonl\0${artifact.resolvedRoot}\0${artifact.dir}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `dsh_${digest}`;
}

export class DshSync {
  private readonly storage: AsyncStorage;
  private readonly roots: readonly string[];
  private readonly maxFileBytes: number;
  private readonly intervalMs: number;
  private readonly onWarning: ((message: string) => void) | undefined;
  private readonly onSynced: (() => void) | undefined;

  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<DshSyncState> | undefined;
  private queued:
    | { options: DshSyncScanOptions; resolvers: Array<(s: DshSyncState) => void> }
    | undefined;
  private paused = false;
  private stopped = false;
  private state: DshSyncState = {
    phase: 'idle',
    completed: 0,
    failed: 0,
    error: null,
    failures: [],
  };

  constructor(storage: AsyncStorage, options: DshSyncOptions) {
    this.storage = storage;
    this.roots = [...options.roots];
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_DSH_MAX_FILE_BYTES;
    this.intervalMs = options.intervalMs ?? DEFAULT_DSH_SYNC_INTERVAL_MS;
    this.onWarning = options.onWarning;
    this.onSynced = options.onSynced;
  }

  status(): DshSyncState {
    return {
      ...this.state,
      ...(this.state.failures ? { failures: [...this.state.failures] } : {}),
    };
  }

  start(): void {
    if (this.timer || this.stopped) return;
    void this.scan().catch(() => {});
    if (this.intervalMs > 0) {
      this.timer = setInterval(() => {
        if (this.stopped) return;
        void this.scan().catch(() => {});
      }, this.intervalMs).unref();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.queued = undefined;
    if (this.running) {
      await this.running.catch(() => {});
    }
  }

  /** Wait for any active scan to settle and hold new background scans until `resume()`. */
  async pause(): Promise<void> {
    this.paused = true;
    if (this.running) {
      await this.running.catch(() => {});
    }
  }

  resume(): void {
    this.paused = false;
    if (this.stopped) return;
    const next = this.queued;
    this.queued = undefined;
    if (next) {
      void this.scan(next.options).then((result) => {
        for (const resolve of next.resolvers) resolve(result);
      });
    }
  }

  scan(options: DshSyncScanOptions = {}): Promise<DshSyncState> {
    if (this.stopped) return Promise.resolve(this.status());
    if (this.running || (this.paused && !options.sessionId)) {
      return new Promise<DshSyncState>((resolve) => {
        if (!this.queued) {
          this.queued = { options: { ...options }, resolvers: [resolve] };
        } else {
          // A full scan supersedes a targeted scan; force sticks if either requested it.
          if (!options.sessionId) delete this.queued.options.sessionId;
          if (options.force) this.queued.options.force = true;
          this.queued.resolvers.push(resolve);
        }
      });
    }
    const task = this.runScan(options);
    this.running = task;
    void task.finally(() => {
      if (this.running === task) this.running = undefined;
      if (this.stopped) {
        const pending = this.queued;
        this.queued = undefined;
        if (pending) {
          const snapshot = this.status();
          for (const resolve of pending.resolvers) resolve(snapshot);
        }
        return;
      }
      const next = this.queued;
      this.queued = undefined;
      if (next) {
        void this.scan(next.options).then((result) => {
          for (const resolve of next.resolvers) resolve(result);
        });
      }
    });
    return task;
  }

  private async runScan(options: DshSyncScanOptions): Promise<DshSyncState> {
    const failures: DshSyncFailure[] = [];
    let completed = 0;
    let failed = 0;
    this.state = { phase: 'scanning', completed: 0, failed: 0, error: null, failures: [] };

    try {
      const { artifacts, missingRoots } = await discoverDshSessionArtifacts(this.roots);
      const missingRootSet = new Set(missingRoots);
      const scannedRoots = this.roots.filter((r) => !missingRootSet.has(r));

      const existingSources = await this.storage.listDshSources({ includeCleaned: true });
      const existingById = new Map<string, DshSourceRow>(
        existingSources.map((row) => [row.id, row]),
      );

      let changed = false;
      const seenSourceIds: string[] = [];
      const seenResolvedRoots = new Set<string>();

      for (const artifact of artifacts) {
        if (this.stopped) break;
        seenResolvedRoots.add(artifact.resolvedRoot);
        const sourceId = dshSourceIdForArtifact(artifact);
        seenSourceIds.push(sourceId);

        const existing = existingById.get(sourceId);
        // If this is a targeted scan by sessionId, skip artifacts known to belong to another session.
        if (options.sessionId) {
          const knownSessionId = artifact.sessionId ?? existing?.sessionId;
          if (knownSessionId && knownSessionId !== options.sessionId) continue;
        }

        // Fast-path: skip re-parsing unchanged files unless forced.
        if (
          !options.force &&
          existing &&
          existing.status === 'available' &&
          existing.identity === artifact.identity &&
          existing.size === artifact.size &&
          Math.abs(existing.mtimeMs - artifact.mtimeMs) < 1
        ) {
          completed++;
          continue;
        }

        try {
          let parsed: DshParsedSession;
          let identity = artifact.identity;
          let size = artifact.size;
          let mtimeMs = artifact.mtimeMs;

          if (artifact.backend === 'sqlite') {
            if (!artifact.sessionId) continue;
            parsed = readDshSqliteSession(artifact.path, artifact.sessionId);
          } else {
            const loaded = await readDshJsonlFile(
              artifact.path,
              artifact.compression ?? 'zstd',
              this.maxFileBytes,
            );
            parsed = loaded.parsed;
            identity = loaded.identity;
            size = loaded.size;
            mtimeMs = loaded.mtimeMs;
          }

          if (options.sessionId && parsed.header.id !== options.sessionId) {
            continue;
          }

          const reconstructed = reconstructDshSession(parsed, sourceId);
          const sourceStatus = await this.storage.upsertDshSource({
            id: sourceId,
            sessionId: reconstructed.sessionId,
            path: artifact.path,
            dir: artifact.dir,
            root: artifact.resolvedRoot,
            backend: artifact.backend,
            identity,
            size,
            mtimeMs,
            cwd: reconstructed.cwd,
            sessionName: reconstructed.sessionName,
            firstUser: reconstructed.firstUser,
            origin: reconstructed.origin,
            parentSession: reconstructed.parentSession,
            lastModel: reconstructed.lastModel,
            lastProvider: reconstructed.lastProvider,
            updatedAt: reconstructed.updatedAt,
            replies: reconstructed.replies,
            inputTokens: reconstructed.inputTokens,
            outputTokens: reconstructed.outputTokens,
            cacheReadTokens: reconstructed.cacheReadTokens,
            cacheWriteTokens: reconstructed.cacheWriteTokens,
            totalTokens: reconstructed.totalTokens,
            truncated: reconstructed.truncated,
            warnings: reconstructed.warnings,
          });

          if (sourceStatus === 'skipped-cleaned') {
            completed++;
            continue;
          }
          changed = true;

          for (let i = 0; i < reconstructed.turns.length; i += DSH_IMPORT_BATCH_SIZE) {
            if (this.stopped) break;
            const batch = reconstructed.turns.slice(i, i + DSH_IMPORT_BATCH_SIZE);
            await this.storage.importDshRequests(batch);
          }

          if (reconstructed.truncated && reconstructed.warnings.length > 0) {
            this.onWarning?.(
              `DSH session ${reconstructed.sessionId} synced with partial history: ${reconstructed.warnings.join('; ')}`,
            );
          }
          completed++;
        } catch (error) {
          failed++;
          const message = error instanceof Error ? error.message : String(error);
          failures.push({
            root: artifact.root,
            path: artifact.path,
            error: message,
            status: 'failed',
            failedAt: new Date().toISOString(),
          });
          this.onWarning?.(`DSH history sync failed for ${artifact.path}: ${message}`);
        }
      }

      if (!options.sessionId && !this.stopped) {
        const rootsToCheck = [...new Set([...scannedRoots, ...seenResolvedRoots])];
        if (rootsToCheck.length > 0) {
          const marked = await this.storage.markDshSourcesMissing(seenSourceIds, rootsToCheck);
          if (marked > 0) changed = true;
        }
      }

      if (changed && !this.stopped) {
        this.onSynced?.();
      }

      this.state = {
        phase: 'idle',
        completed,
        failed,
        error:
          failures.length > 0 ? (failures[0]?.error ?? 'DSH sync completed with errors') : null,
        failures,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.state = {
        phase: 'error',
        completed,
        failed: failed + 1,
        error: message,
        failures: [
          ...failures,
          {
            root: this.roots[0] ?? '',
            error: message,
            status: 'failed',
            failedAt: new Date().toISOString(),
          },
        ],
      };
      this.onWarning?.(`DSH history sync failed: ${message}`);
    }

    if (!this.stopped) {
      await this.storage.setDshSyncState(this.state).catch(() => {});
    }
    return this.status();
  }
}
