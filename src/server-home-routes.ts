import { realpath, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentArtifact } from './agent-history.ts';
import type { KnownAgentId } from './agent-registry.ts';
import type { AgentSyncManager } from './agent-sync.ts';
import { type ArchivedLocalMeta, removeArchivedAgentLocal } from './agent-trash.ts';
import type { AsyncStorage } from './async-storage.ts';
import { type ArchivedDshDirMeta, removeArchivedDshSessionDir } from './dsh-trash.ts';
import {
  type HomeSessionAgentFilter,
  type HomeSessionDeleteFilter,
  type HomeSessionEnvFilter,
  type HomeSessionQuickFilter,
  type HomeSessionView,
  isHomeSessionAgentFilter,
  isHomeSessionDeleteFilter,
  isHomeSessionEnvFilter,
  isHomeSessionQuickFilter,
} from './home-index.ts';
import type { PiSync } from './pi-sync.ts';
import {
  type ArchivedPiFileMeta,
  archiveAndRemovePiFile,
  PreservedPiArchiveError,
  removeArchivedPiFile,
  restoreArchivedPiFile,
} from './pi-trash.ts';
import { object } from './protocol.ts';
import { ReadDeadlineError, readScope, runRead, waitForRead } from './read-deadline.ts';
import { errorReason, json, type RequestBodyReader } from './server-http.ts';
import type { HomeSessionSort, HomeSortDirection } from './storage.ts';
import { isSessionCostHistoryChanged, isTransientStorageError } from './storage-errors.ts';
import type { PreservedPiArchive, TrashedSessionRecord } from './storage-home.ts';

export type HomeRoutesDeps = {
  storage: AsyncStorage;
  sync: PiSync;
  agentSync: AgentSyncManager;
  dataDir: string;
  roots: readonly string[];
  dshRoots: readonly string[];
  readTimeoutMs: number;
  overviewTimeoutMs: number;
  readRequestBody: RequestBodyReader;
  sendJson: (res: ServerResponse, status: number, value: unknown) => Promise<void>;
  warnError: (message: string, error: unknown) => void;
  displayState: (
    id: string,
    state: string,
    error: string | null,
  ) => { state: string; error: string | null };
  isPiSessionActive: (sessionId: string) => boolean;
  isDshSessionActive: (sessionId: string) => boolean;
  isAgentSessionActive?: (sessionId: string) => boolean;
  isShuttingDown: () => boolean;
  isPiMutation: () => boolean;
  setPiMutation: (active: boolean) => void;
  isSyncStarted: () => boolean;
};

export function createHomeRoutes(deps: HomeRoutesDeps) {
  const {
    storage,
    sync,
    agentSync,
    dataDir,
    roots,
    readTimeoutMs,
    overviewTimeoutMs,
    readRequestBody,
    sendJson,
    warnError,
    displayState,
    isPiSessionActive,
    isDshSessionActive,
    isAgentSessionActive = isDshSessionActive,
    isShuttingDown,
    isPiMutation,
    setPiMutation,
    isSyncStarted,
  } = deps;

  let costTotalsPending: ReturnType<AsyncStorage['listSessionCostTotals']> | undefined;
  let homeCacheTimer: ReturnType<typeof setTimeout> | undefined;
  let homeCachePending: Promise<void> | undefined;
  let homeCacheRetryMs = 0;
  let homeCacheTimeoutStreak = 0;
  let overviewTimer: ReturnType<typeof setTimeout> | undefined;
  let overviewNextAt = 0;
  let overviewRetryMs = 1000;
  let overviewErrorRetryMs = 30_000;
  let overviewTimeoutStreak = 0;
  let overviewHistoryChanged = false;
  let overviewError: string | null = null;
  let overviewSnapshot: Awaited<ReturnType<AsyncStorage['homeOverviewSnapshot']>> | undefined;
  let overviewDirtyWhileRunning = false;
  const homeController = new AbortController();

  const backgroundRead = <T>(work: () => Promise<T>) =>
    runRead(homeController.signal, work, readTimeoutMs);
  // 首页全量汇总跨越全库会话，不应被单次前台读的 10 秒预算掐断重来。
  const overviewRead = <T>(work: () => Promise<T>) =>
    runRead(homeController.signal, work, overviewTimeoutMs);

  type DeferredDiscovery =
    | { ok: true; artifacts: AgentArtifact[]; scannedRoots: Set<string> }
    | { ok: false; error: string };

  type DeferredPurgeRouteGuard =
    | { status: 'proceed' }
    | { status: 'revived' }
    | { status: 'fence-mismatch' }
    | { status: 'failed'; error: string };

  const discoverDeferred = async (
    adapter: NonNullable<ReturnType<AgentSyncManager['adapter']>>,
    cache: Map<KnownAgentId, Promise<DeferredDiscovery>>,
  ): Promise<DeferredDiscovery> => {
    let pending = cache.get(adapter.agent);
    if (!pending) {
      pending = (async () => {
        try {
          const result = await adapter.discover({ strict: true });
          const unverifiedRoots = new Set([...result.missingRoots, ...(result.partialRoots ?? [])]);
          const scannedRoots = new Set<string>();
          for (const root of adapter.roots) {
            if (unverifiedRoots.has(root)) continue;
            try {
              const resolved = await realpath(root);
              if (!unverifiedRoots.has(resolved)) scannedRoots.add(resolved);
            } catch {
              // A configured root that cannot be resolved was not verified as scanned.
            }
          }
          return { ok: true as const, artifacts: result.artifacts, scannedRoots };
        } catch (error) {
          return { ok: false as const, error: errorReason(error) };
        }
      })();
      cache.set(adapter.agent, pending);
    }
    return pending;
  };

  const findDeferredArtifact = (
    item: TrashedSessionRecord,
    artifacts: readonly AgentArtifact[],
  ): AgentArtifact | undefined =>
    artifacts.find(
      (artifact) =>
        artifact.sessionId === item.sessionId &&
        artifact.resolvedRoot === item.root &&
        (artifact.path === item.path || artifact.dir === item.path),
    ) ??
    artifacts.find(
      (artifact) => artifact.sessionId === item.sessionId && artifact.resolvedRoot === item.root,
    );

  const deferredPurgeGuard = async (
    item: TrashedSessionRecord,
    itemAgent: KnownAgentId,
    adapter: NonNullable<ReturnType<AgentSyncManager['adapter']>>,
    cache: Map<KnownAgentId, Promise<DeferredDiscovery>>,
  ): Promise<DeferredPurgeRouteGuard> => {
    const storageGuard = (artifact: { identity: string; size: number; mtimeMs: number } | null) =>
      storage.getDeferredPurgeGuard({
        agent: itemAgent,
        sessionId: item.sessionId,
        sourceId: item.sourceId,
        artifact,
      });
    const discovery = await discoverDeferred(adapter, cache);
    const rootVerified =
      discovery.ok && Boolean(item.root) && discovery.scannedRoots.has(item.root ?? '');
    if (!discovery.ok || !rootVerified) {
      if ((await storageGuard(null)) === 'revived') return { status: 'revived' };
      return {
        status: 'failed',
        error: discovery.ok
          ? `Unable to verify ${itemAgent} history root for session '${item.sessionId}'; kept in trash for retry.`
          : `Failed to discover ${itemAgent} history for session '${item.sessionId}': ${discovery.error}`,
      };
    }
    const artifact = findDeferredArtifact(item, discovery.artifacts);
    const guard = await storageGuard(
      artifact
        ? { identity: artifact.identity, size: artifact.size, mtimeMs: artifact.mtimeMs }
        : null,
    );
    if (guard === 'revived') return { status: 'revived' };
    if (guard === 'fence-mismatch') return { status: 'fence-mismatch' };
    if (guard === 'missing-fence') {
      return {
        status: 'failed',
        error: `Original ${itemAgent} history identity for session '${item.sessionId}' is unavailable; kept in trash for retry.`,
      };
    }
    if (guard === 'missing-artifact') {
      return {
        status: 'failed',
        error: `Local ${itemAgent} history for session '${item.sessionId}' is missing or could not be verified; kept in trash for retry.`,
      };
    }
    return { status: 'proceed' };
  };

  let overviewSnapshotPending:
    | {
        promise: Promise<Awaited<ReturnType<AsyncStorage['homeOverviewSnapshot']>>>;
        waiters: number;
      }
    | undefined;

  const readHomeOverview = async () => {
    if (overviewSnapshot) return overviewSnapshot;
    const signal = readScope.getStore();
    let entry = overviewSnapshotPending;
    if (!entry) {
      const created = {
        waiters: 0,
        promise: Promise.resolve(
          undefined as unknown as Awaited<ReturnType<AsyncStorage['homeOverviewSnapshot']>>,
        ),
      };
      created.promise = storage
        .homeOverviewSnapshot()
        .then((snapshot) => {
          if (created.waiters > 0) overviewSnapshot ??= snapshot;
          return overviewSnapshot ?? snapshot;
        })
        .finally(() => {
          if (overviewSnapshotPending === created) overviewSnapshotPending = undefined;
        });
      overviewSnapshotPending = created;
      entry = created;
    }
    entry.waiters++;
    try {
      const snapshot = await (signal ? waitForRead(entry.promise, signal) : entry.promise);
      signal?.throwIfAborted();
      return snapshot;
    } finally {
      entry.waiters--;
      if (entry.waiters <= 0 && overviewSnapshotPending === entry) {
        overviewSnapshotPending = undefined;
      }
    }
  };

  const warmHomeCache = () => {
    if (isShuttingDown() || homeCachePending || homeCacheTimer) return;
    let hasMore = false;
    homeCachePending = backgroundRead(async () => {
      const signal = readScope.getStore();
      const batchStartedAt = performance.now();
      // Yield early before approaching the hard read deadline so large sessions do not force
      // an abort + worker termination mid-batch.
      const softBudgetMs = Math.max(250, Math.floor(readTimeoutMs * 0.4));
      let anyUpdated = false;
      // Each session is a separate low-priority worker job: writes and clicks can run between them.
      for (let i = 0; i < 8 && !isShuttingDown(); i++) {
        const refreshed = await storage.refreshHomeCache(1);
        signal?.throwIfAborted();
        if (refreshed.updated) {
          anyUpdated = true;
          homeCacheTimeoutStreak = 0;
        }
        hasMore = refreshed.pending > 0;
        if (!hasMore) break;
        if (performance.now() - batchStartedAt >= softBudgetMs) break;
      }
      if (anyUpdated && overviewSnapshot && !overviewSnapshot.stale && !costTotalsPending) {
        const current = await storage.homeOverviewSnapshot();
        signal?.throwIfAborted();
        if (current.stale && overviewSnapshot)
          overviewSnapshot = { ...overviewSnapshot, stale: true };
      }
      homeCacheRetryMs = 0;
      homeCacheTimeoutStreak = 0;
    })
      .catch((error) => {
        if (isShuttingDown()) return;
        hasMore = true;
        if (isTransientStorageError(error)) {
          homeCacheRetryMs = Math.min(4000, Math.max(250, homeCacheRetryMs * 2));
        } else if (error instanceof ReadDeadlineError) {
          homeCacheTimeoutStreak++;
          homeCacheRetryMs = Math.min(10_000, Math.max(500, homeCacheRetryMs * 2));
          if (homeCacheTimeoutStreak >= 3) {
            warnError('Home index update failed', error);
          }
        } else {
          homeCacheRetryMs = Math.min(30_000, Math.max(250, homeCacheRetryMs * 2));
          warnError('Home index update failed', error);
        }
      })
      .finally(() => {
        homeCachePending = undefined;
        if (!isShuttingDown() && hasMore) {
          homeCacheTimer = setTimeout(() => {
            homeCacheTimer = undefined;
            warmHomeCache();
          }, homeCacheRetryMs || 250).unref();
        }
      });
  };

  const scheduleHomeOverview = (delay: number) => {
    if (isShuttingDown()) return;
    if (overviewTimer) clearTimeout(overviewTimer);
    overviewTimer = setTimeout(() => {
      overviewTimer = undefined;
      refreshHomeOverview();
    }, delay).unref();
  };

  const refreshHomeOverview = () => {
    if (isShuttingDown()) return false;
    if (costTotalsPending) return true;
    const wait = overviewNextAt - Date.now();
    if (wait > 0) {
      if (!overviewTimer) scheduleHomeOverview(wait);
      return false;
    }
    overviewDirtyWhileRunning = false;
    costTotalsPending = overviewRead(async () => {
      const signal = readScope.getStore();
      const totals = await storage.listSessionCostTotals();
      signal?.throwIfAborted();
      const snapshot = await storage.homeOverviewSnapshot();
      signal?.throwIfAborted();
      const rerun = overviewDirtyWhileRunning;
      overviewDirtyWhileRunning = false;
      overviewSnapshot = rerun ? { ...snapshot, stale: true } : snapshot;
      overviewError = null;
      overviewRetryMs = 1000;
      overviewErrorRetryMs = 30_000;
      overviewTimeoutStreak = 0;
      overviewHistoryChanged = false;
      overviewNextAt = rerun ? 0 : Date.now() + 30_000;
      return totals;
    })
      .catch((error) => {
        if (isShuttingDown()) throw error;
        if (overviewSnapshot) overviewSnapshot = { ...overviewSnapshot, stale: true };
        overviewHistoryChanged = isSessionCostHistoryChanged(error);
        if (overviewHistoryChanged) {
          overviewTimeoutStreak = 0;
          overviewNextAt = Date.now() + overviewRetryMs;
          overviewRetryMs = Math.min(30_000, overviewRetryMs * 2);
        } else if (error instanceof ReadDeadlineError) {
          // Each pass caches completed session totals; retry quietly before surfacing a warning.
          overviewTimeoutStreak++;
          overviewNextAt = Date.now() + overviewRetryMs;
          overviewRetryMs = Math.min(30_000, overviewRetryMs * 2);
          if (overviewTimeoutStreak >= 3) {
            overviewError = errorReason(error);
            warnError('Home summary update failed', error);
          }
        } else {
          overviewTimeoutStreak = 0;
          overviewError = errorReason(error);
          overviewNextAt = Date.now() + overviewErrorRetryMs;
          overviewErrorRetryMs = Math.min(300_000, overviewErrorRetryMs * 2);
          warnError('Home summary update failed', error);
        }
        throw error;
      })
      .finally(() => {
        costTotalsPending = undefined;
        if (
          overviewHistoryChanged ||
          overviewTimeoutStreak > 0 ||
          overviewError !== null ||
          overviewSnapshot?.stale
        ) {
          scheduleHomeOverview(Math.max(0, overviewNextAt - Date.now()));
        }
      });
    void costTotalsPending.catch(() => {});
    return true;
  };

  const invalidateHomeCosts = () => {
    if (isShuttingDown()) return;
    if (overviewSnapshot) overviewSnapshot = { ...overviewSnapshot, stale: true };
    if (!overviewHistoryChanged) overviewNextAt = 0;
    if (costTotalsPending) overviewDirtyWhileRunning = true;
    warmHomeCache();
    refreshHomeOverview();
  };

  const readCostTotals = async (force = false) => {
    // Explicit legacy reads can retry a real error or refresh changed inputs, but
    // must not let polling bypass the backoff for concurrent history changes.
    if (force && !costTotalsPending && !overviewHistoryChanged) overviewNextAt = 0;
    refreshHomeOverview();
    try {
      const signal = readScope.getStore();
      if (costTotalsPending)
        return await (signal ? waitForRead(costTotalsPending, signal) : costTotalsPending);
    } catch (error) {
      if (!isSessionCostHistoryChanged(error)) throw error;
    }
    return storage.lastSessionCostTotals();
  };

  let trashCleanupPending: Promise<void> | undefined;
  const runTrashCleanup = () => {
    if (isShuttingDown() || trashCleanupPending) return;
    trashCleanupPending = (async () => {
      try {
        let cursor: { expiresAt: string; key: string } | null = null;
        while (!isShuttingDown()) {
          const nowIso = new Date().toISOString();
          const expiredItems = await storage.listExpiredTrashedSessions(nowIso, 50, cursor);
          const lastItem = expiredItems.at(-1);
          if (!lastItem) break;
          cursor = { expiresAt: lastItem.expiresAt, key: lastItem.key };
          const skipKeys: string[] = [];
          const allowedKeys = new Set<string>();
          for (const item of expiredItems) {
            if (item.summary.localFileArchived?.kind !== 'deferred') {
              allowedKeys.add(item.key);
            }
          }
          const deferredItems = expiredItems.filter(
            (item) => item.summary.localFileArchived?.kind === 'deferred',
          );
          if (deferredItems.length > 0) {
            const deferredAgents = [
              ...new Set(
                deferredItems.map(
                  (item): KnownAgentId =>
                    item.summary.agentSource?.agent ?? item.summary.client ?? 'hermes',
                ),
              ),
            ];
            const pausedAgents: KnownAgentId[] = [];
            const deferredDiscovery = new Map<KnownAgentId, Promise<DeferredDiscovery>>();
            try {
              for (const agent of deferredAgents) {
                await agentSync.pause(agent);
                pausedAgents.push(agent);
              }
              for (const item of deferredItems) {
                if (isShuttingDown()) break;
                const itemAgent: KnownAgentId =
                  item.summary.agentSource?.agent ?? item.summary.client ?? 'hermes';
                const adapter = agentSync.adapter(itemAgent);
                const archive = item.summary.localFileArchived;
                if (archive?.kind !== 'deferred') continue;
                if (!adapter?.purgeLocal) {
                  skipKeys.push(item.key);
                  warnError(
                    `Deferred ${itemAgent} session purge skipped during trash expiry (${item.sessionId})`,
                    new Error(`No ${itemAgent} local purge handler is available`),
                  );
                  continue;
                }
                if (isAgentSessionActive(item.sessionId)) {
                  skipKeys.push(item.key);
                  continue;
                }
                if (!item.root || !item.path) {
                  skipKeys.push(item.key);
                  continue;
                }
                const guard = await deferredPurgeGuard(item, itemAgent, adapter, deferredDiscovery);
                if (guard.status === 'revived') {
                  allowedKeys.add(item.key);
                  continue;
                }
                if (guard.status === 'fence-mismatch') {
                  skipKeys.push(item.key);
                  continue;
                }
                if (guard.status === 'failed') {
                  skipKeys.push(item.key);
                  warnError(
                    `Deferred ${itemAgent} session purge skipped during trash expiry (${item.sessionId})`,
                    new Error(guard.error),
                  );
                  continue;
                }
                try {
                  await adapter.purgeLocal({
                    sessionId: item.sessionId,
                    resolvedRoot: item.root,
                    targetPath: item.path,
                    archive,
                  });
                  allowedKeys.add(item.key);
                } catch (error) {
                  skipKeys.push(item.key);
                  warnError(
                    `Deferred ${itemAgent} session purge failed during trash expiry (${item.sessionId})`,
                    error,
                  );
                }
              }
            } finally {
              for (const agent of pausedAgents) agentSync.resume(agent);
            }
          }
          const result = await storage.purgeExpiredTrash(nowIso, 50, skipKeys, [...allowedKeys]);
          for (const archiveName of result.archivedFiles) {
            await removeArchivedPiFile(dataDir, archiveName);
          }
          for (const entry of result.agentArchivedFiles) {
            const adapter = agentSync.adapter(entry.agent);
            if (adapter?.removeArchive) {
              await adapter.removeArchive(dataDir, entry.archiveName);
            } else {
              await removeArchivedAgentLocal(dataDir, entry.agent, entry.archiveName);
            }
          }
        }
      } catch {
        // Ignore transient cleanup failures; the next hourly sweep will retry.
      }
    })().finally(() => {
      trashCleanupPending = undefined;
    });
  };
  const trashCleanupTimer = setInterval(runTrashCleanup, 60 * 60 * 1000);
  trashCleanupTimer.unref();

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<boolean> => {
    if (path === '/api/home/sessions/delete' && req.method === 'POST') {
      const rawBody = await readRequestBody(req, res, 64 * 1024, 'Request too large');
      if (!rawBody) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const body = object(parsed);
      const allMatching = body.allMatching === true;
      const archiveLocalFiles = body.archiveLocalFiles === true;
      const archivePiFiles = body.archivePiFiles === true || archiveLocalFiles;
      const archiveAgentFiles = body.archiveDshFiles === true || archiveLocalFiles;
      let deleteInput:
        | Array<{ sessionId: string; sourceId?: string | null; key?: string }>
        | {
            allMatching: true;
            query?: string;
            cwd?: string;
            kind?: 'all' | 'loom' | 'pi';
            model?: string;
            provider?: string;
            filter?: HomeSessionDeleteFilter;
            agent?: HomeSessionAgentFilter;
          };
      let touchesPi = false;
      if (allMatching) {
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        if (query.length > 200) {
          json(res, 400, { error: 'Invalid query' });
          return true;
        }
        const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
        if (cwd.length > 1000) {
          json(res, 400, { error: 'Invalid cwd' });
          return true;
        }
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        if (model.length > 200) {
          json(res, 400, { error: 'Invalid model' });
          return true;
        }
        const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
        if (provider.length > 200) {
          json(res, 400, { error: 'Invalid provider' });
          return true;
        }
        const rawKind = body.kind;
        if (rawKind !== undefined && rawKind !== 'all' && rawKind !== 'loom' && rawKind !== 'pi') {
          json(res, 400, { error: 'Invalid kind' });
          return true;
        }
        const kind = rawKind ?? 'all';
        const rawFilter = body.filter === undefined ? '' : body.filter;
        if (!isHomeSessionDeleteFilter(rawFilter)) {
          json(res, 400, { error: 'Invalid filter' });
          return true;
        }
        const deleteFilter: HomeSessionDeleteFilter = rawFilter;
        const rawAgent = body.agent === undefined ? '' : body.agent;
        if (!isHomeSessionAgentFilter(rawAgent)) {
          json(res, 400, { error: 'Invalid agent' });
          return true;
        }
        const agentFilter: HomeSessionAgentFilter = rawAgent;
        const rawEnv = body.env === undefined ? '' : body.env;
        if (!isHomeSessionEnvFilter(rawEnv)) {
          json(res, 400, { error: 'Invalid env' });
          return true;
        }
        const envFilter: HomeSessionEnvFilter = rawEnv;
        deleteInput = {
          allMatching: true,
          query,
          ...(cwd ? { cwd } : {}),
          ...(kind !== 'all' ? { kind } : {}),
          ...(model ? { model } : {}),
          ...(provider ? { provider } : {}),
          ...(deleteFilter ? { filter: deleteFilter } : {}),
          ...(agentFilter ? { agent: agentFilter } : {}),
          ...(envFilter ? { env: envFilter } : {}),
        };
        touchesPi = kind !== 'loom';
      } else {
        const rawList = body.sessions;
        if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > 100) {
          json(res, 400, { error: 'Invalid sessions list' });
          return true;
        }
        const targets: Array<{ sessionId: string; sourceId?: string | null; key?: string }> = [];
        for (const item of rawList) {
          const entry = object(item);
          if (typeof entry.sessionId !== 'string' || !entry.sessionId.trim()) {
            json(res, 400, { error: 'Invalid session entry' });
            return true;
          }
          targets.push({
            sessionId: entry.sessionId,
            ...(typeof entry.sourceId === 'string'
              ? { sourceId: entry.sourceId }
              : entry.sourceId === null
                ? { sourceId: null }
                : {}),
            ...(typeof entry.key === 'string' ? { key: entry.key } : {}),
          });
        }
        deleteInput = targets;
        touchesPi = targets.some(
          (item) => typeof item.sourceId === 'string' && item.sourceId.length > 0,
        );
        const resolvedCandidates = await storage.resolveHomeDeletePiSources(deleteInput);
        if (resolvedCandidates.length > 0) touchesPi = true;
      }
      const agentCandidates = await storage.resolveHomeDeleteAgentSources(deleteInput);
      const pausedAgents = [
        ...new Set(archiveAgentFiles ? agentCandidates.map((candidate) => candidate.agent) : []),
      ];
      const requiresPiLock = touchesPi || archivePiFiles;
      if (requiresPiLock && isPiMutation()) {
        json(res, 409, { error: 'Session operation in progress' });
        return true;
      }
      if (isShuttingDown()) {
        json(res, 503, { error: 'Context Loom is stopping', retry: true });
        return true;
      }
      if (requiresPiLock) setPiMutation(true);
      try {
        if (requiresPiLock) {
          await sync.stop();
          if (isShuttingDown()) {
            json(res, 503, { error: 'Context Loom is stopping', retry: true });
            return true;
          }
        }
        for (const agent of pausedAgents) {
          await agentSync.pause(agent);
          if (isShuttingDown()) {
            json(res, 503, { error: 'Context Loom is stopping', retry: true });
            return true;
          }
        }
        const activeBlocked: string[] = [];
        const inProgressBlocked: string[] = [];
        const piFileErrors: Array<{
          sessionId: string;
          sourceId: string;
          path: string;
          error: string;
        }> = [];
        const dshFileErrors: Array<{
          sessionId: string;
          sourceId: string;
          path: string;
          error: string;
        }> = [];
        const agentFileErrors: Array<{
          agent: KnownAgentId;
          sessionId: string;
          sourceId: string;
          path: string;
          error: string;
        }> = [];
        const archivedPiFiles: Record<string, ArchivedPiFileMeta> = {};
        const archivedDshFiles: Record<string, ArchivedDshDirMeta> = {};
        const archivedAgentFiles: Record<string, ArchivedLocalMeta> = {};
        const archivedRollback: Array<{
          sessionId: string;
          sourceId: string;
          root: string;
          path: string;
          identity: string | null;
          meta: ArchivedPiFileMeta;
        }> = [];
        const archivedAgentRollback: Array<{
          agent: KnownAgentId;
          sessionId: string;
          sourceId: string;
          root: string;
          targetPath: string;
          meta: ArchivedLocalMeta;
        }> = [];
        const preservedPiArchives: PreservedPiArchive[] = [];
        const skipKeys: string[] = [];
        const candidates =
          touchesPi || archivePiFiles ? await storage.resolveHomeDeletePiSources(deleteInput) : [];
        const rollbackArchivedAgent = async (sourceIds?: Set<string>) => {
          for (let index = archivedAgentRollback.length - 1; index >= 0; index -= 1) {
            const entry = archivedAgentRollback[index];
            if (!entry) continue;
            if (sourceIds && !sourceIds.has(entry.sourceId)) continue;
            archivedAgentRollback.splice(index, 1);
            delete archivedAgentFiles[entry.sourceId];
            if (entry.agent === 'dsh') delete archivedDshFiles[entry.sourceId];
            if (entry.meta.kind === 'deferred') continue;
            try {
              const adapter = agentSync.adapter(entry.agent);
              if (adapter?.restoreLocal) {
                await adapter.restoreLocal({
                  dataDir,
                  resolvedRoot: entry.root,
                  targetPath: entry.targetPath,
                  archive: entry.meta,
                });
              }
              if (adapter?.removeArchive) {
                await adapter.removeArchive(dataDir, entry.meta.archiveName);
              } else {
                await removeArchivedAgentLocal(dataDir, entry.agent, entry.meta.archiveName);
              }
            } catch (rollbackError) {
              warnError(`Failed to roll back archived ${entry.agent} session files`, rollbackError);
              const errEntry = {
                sessionId: entry.sessionId,
                sourceId: entry.sourceId,
                path: entry.targetPath,
                error: errorReason(rollbackError),
              };
              agentFileErrors.push({ agent: entry.agent, ...errEntry });
              if (entry.agent === 'dsh') dshFileErrors.push(errEntry);
            }
          }
        };
        const rollbackArchived = async (sourceIds?: Set<string>) => {
          for (let index = archivedRollback.length - 1; index >= 0; index -= 1) {
            const entry = archivedRollback[index];
            if (!entry) continue;
            if (sourceIds && !sourceIds.has(entry.sourceId)) continue;
            archivedRollback.splice(index, 1);
            delete archivedPiFiles[entry.sourceId];
            try {
              await restoreArchivedPiFile({
                dataDir,
                roots,
                resolvedRoot: entry.root,
                filePath: entry.path,
                archive: entry.meta,
              });
              await removeArchivedPiFile(dataDir, entry.meta.archiveName);
            } catch (rollbackError) {
              warnError('Failed to roll back archived Pi session file', rollbackError);
              piFileErrors.push({
                sessionId: entry.sessionId,
                sourceId: entry.sourceId,
                path: entry.path,
                error: errorReason(rollbackError),
              });
              preservedPiArchives.push({
                sessionId: entry.sessionId,
                sourceId: entry.sourceId,
                path: entry.path,
                root: entry.root,
                identity: entry.identity,
                archive: entry.meta,
              });
            }
          }
        };
        const persistPreservedArchives = async (entries: PreservedPiArchive[]) => {
          if (!entries.length) return;
          try {
            await storage.deleteHomeSessions([], { preservedPiArchives: entries });
          } catch (preserveError) {
            warnError('Failed to persist preserved Pi session archive', preserveError);
          }
        };

        if (candidates.length > 0) {
          for (const candidate of candidates) {
            if (isPiSessionActive(candidate.sessionId)) {
              if (!activeBlocked.includes(candidate.sessionId)) {
                activeBlocked.push(candidate.sessionId);
              }
              skipKeys.push(candidate.key);
              continue;
            }
            if (candidate.inProgress) {
              if (!inProgressBlocked.includes(candidate.sessionId)) {
                inProgressBlocked.push(candidate.sessionId);
              }
              skipKeys.push(candidate.key);
              continue;
            }
            if (!archivePiFiles) continue;
            try {
              const meta = await archiveAndRemovePiFile({
                dataDir,
                roots,
                resolvedRoot: candidate.root,
                filePath: candidate.path,
                expectedIdentity: candidate.identity,
              });
              archivedPiFiles[candidate.sourceId] = meta;
              archivedRollback.push({
                sessionId: candidate.sessionId,
                sourceId: candidate.sourceId,
                root: candidate.root,
                path: candidate.path,
                identity: candidate.identity,
                meta,
              });
            } catch (error) {
              if (error instanceof PreservedPiArchiveError) {
                preservedPiArchives.push({
                  sessionId: candidate.sessionId,
                  sourceId: candidate.sourceId,
                  path: candidate.path,
                  root: candidate.root,
                  identity: candidate.identity,
                  archive: error.archive,
                });
              }
              piFileErrors.push({
                sessionId: candidate.sessionId,
                sourceId: candidate.sourceId,
                path: candidate.path,
                error: errorReason(error),
              });
              skipKeys.push(candidate.key);
            }
          }
          if (archivePiFiles) {
            for (const candidate of candidates) {
              if (archivedPiFiles[candidate.sourceId] === undefined) continue;
              if (!isPiSessionActive(candidate.sessionId)) continue;
              await rollbackArchived(new Set([candidate.sourceId]));
              if (!activeBlocked.includes(candidate.sessionId)) {
                activeBlocked.push(candidate.sessionId);
              }
              skipKeys.push(candidate.key);
            }
          }
        }

        if (agentCandidates.length > 0) {
          for (const candidate of agentCandidates) {
            const adapter = agentSync.adapter(candidate.agent);
            const targetPath = candidate.artifactKind === 'dir' ? candidate.dir : candidate.path;
            const locked = adapter?.isSessionLocked
              ? await adapter.isSessionLocked(targetPath, candidate.artifactKind)
              : false;
            if (isAgentSessionActive(candidate.sessionId) || locked) {
              if (!activeBlocked.includes(candidate.sessionId)) {
                activeBlocked.push(candidate.sessionId);
              }
              skipKeys.push(candidate.key);
              continue;
            }
            if (candidate.inProgress) {
              if (!inProgressBlocked.includes(candidate.sessionId)) {
                inProgressBlocked.push(candidate.sessionId);
              }
              skipKeys.push(candidate.key);
              continue;
            }
            if (!archiveAgentFiles || !adapter?.archiveLocal) continue;
            if (candidate.agent === 'dsh' && candidate.backend !== 'jsonl') continue;
            try {
              const meta = await adapter.archiveLocal({
                dataDir,
                resolvedRoot: candidate.root,
                targetPath,
                artifactKind: candidate.artifactKind,
                sessionId: candidate.sessionId,
                expectedFilePath: candidate.path,
                expectedIdentity: candidate.identity,
              });
              archivedAgentFiles[candidate.sourceId] = meta;
              if (candidate.agent === 'dsh') {
                archivedDshFiles[candidate.sourceId] = {
                  archiveName: meta.archiveName,
                  sha256: meta.sha256,
                  fileCount: meta.fileCount,
                  originalBytes: meta.originalBytes,
                  compressedBytes: meta.compressedBytes,
                };
              }
              archivedAgentRollback.push({
                agent: candidate.agent,
                sessionId: candidate.sessionId,
                sourceId: candidate.sourceId,
                root: candidate.root,
                targetPath,
                meta,
              });
            } catch (error) {
              const errEntry = {
                sessionId: candidate.sessionId,
                sourceId: candidate.sourceId,
                path: targetPath,
                error: errorReason(error),
              };
              agentFileErrors.push({ agent: candidate.agent, ...errEntry });
              if (candidate.agent === 'dsh') dshFileErrors.push(errEntry);
              skipKeys.push(candidate.key);
            }
          }
        }

        let result: Awaited<ReturnType<AsyncStorage['deleteHomeSessions']>>;
        const skipSessions = [...new Set([...activeBlocked, ...inProgressBlocked])];
        try {
          result = await storage.deleteHomeSessions(
            deleteInput,
            archivePiFiles ||
              archiveAgentFiles ||
              skipKeys.length > 0 ||
              skipSessions.length > 0 ||
              preservedPiArchives.length > 0
              ? {
                  archivedPiFiles,
                  archivedDshFiles,
                  archivedAgentFiles,
                  preservedPiArchives,
                  skipKeys,
                  skipSessions,
                }
              : undefined,
          );
        } catch (error) {
          if (archivedRollback.length) await rollbackArchived();
          if (archivedAgentRollback.length) await rollbackArchivedAgent();
          if (preservedPiArchives.length > 0) {
            await persistPreservedArchives([...preservedPiArchives]);
          }
          throw error;
        }
        preservedPiArchives.length = 0;

        if (archivedRollback.length) {
          const purgedIds = new Set(result.purged.map((item) => item.sourceId));
          const unpurgedIds = new Set(
            archivedRollback.filter((item) => !purgedIds.has(item.sourceId)).map((i) => i.sourceId),
          );
          if (unpurgedIds.size > 0) await rollbackArchived(unpurgedIds);
          if (preservedPiArchives.length > 0) {
            await persistPreservedArchives([...preservedPiArchives]);
            preservedPiArchives.length = 0;
          }
        }
        if (archivedAgentRollback.length) {
          const deletedSessionSet = new Set(result.deleted);
          const unpurgedAgentIds = new Set(
            archivedAgentRollback
              .filter((item) => !deletedSessionSet.has(item.sessionId))
              .map((i) => i.sourceId),
          );
          if (unpurgedAgentIds.size > 0) await rollbackArchivedAgent(unpurgedAgentIds);
        }

        for (const item of result.purged) sync.forgetSource(item.sourceId, item.path);
        const mergedBlocked = [
          ...new Set([...result.blocked, ...inProgressBlocked, ...activeBlocked]),
        ];
        const archivedPiCount = result.purged.filter(
          (item) => archivedPiFiles[item.sourceId] !== undefined,
        ).length;
        const deletedSessionSet = new Set(result.deleted);
        const archivedAgentCount = archivedAgentRollback.filter((entry) =>
          deletedSessionSet.has(entry.sessionId),
        ).length;
        const archivedDshCount = archivedAgentRollback.filter(
          (entry) => entry.agent === 'dsh' && deletedSessionSet.has(entry.sessionId),
        ).length;

        if (!result.deleted.length && !result.purged.length) {
          if (piFileErrors.length > 0 || agentFileErrors.length > 0) {
            json(res, 409, {
              error:
                piFileErrors[0]?.error ??
                agentFileErrors[0]?.error ??
                'Failed to archive and remove the local session file.',
              ...result,
              blocked: mergedBlocked,
              activeBlocked,
              archivedPiCount: 0,
              archivedDshCount: 0,
              archivedAgentCount: 0,
              piFileErrors,
              dshFileErrors,
              agentFileErrors,
            });
            return true;
          }
          if (activeBlocked.length > 0) {
            json(res, 409, {
              error:
                'The selected session is currently active in a running agent process and cannot be deleted. Close or switch that session and try again.',
              ...result,
              blocked: mergedBlocked,
              activeBlocked,
              archivedPiCount: 0,
              archivedDshCount: 0,
              archivedAgentCount: 0,
              piFileErrors,
              dshFileErrors,
              agentFileErrors,
            });
            return true;
          }
          if (result.blocked.length > 0 || inProgressBlocked.length > 0) {
            json(res, 409, {
              error: 'The selected session has an in-progress request and was not deleted.',
              ...result,
              blocked: mergedBlocked,
              activeBlocked,
              archivedPiCount: 0,
              archivedDshCount: 0,
              archivedAgentCount: 0,
              piFileErrors,
              dshFileErrors,
              agentFileErrors,
            });
            return true;
          }
        }
        if (result.deleted.length > 0 || result.purged.length > 0) invalidateHomeCosts();
        json(res, 200, {
          ok: true,
          ...result,
          blocked: mergedBlocked,
          activeBlocked,
          archivedPiCount,
          archivedDshCount,
          archivedAgentCount,
          piFileErrors,
          dshFileErrors,
          agentFileErrors,
        });
      } finally {
        for (const agent of pausedAgents) agentSync.resume(agent);
        if (requiresPiLock) {
          setPiMutation(false);
          if (isSyncStarted()) sync.start(false);
        }
      }
      return true;
    }
    if (path === '/api/home/sessions/purge' && req.method === 'POST') {
      const rawBody = await readRequestBody(req, res, 64 * 1024, 'Request too large');
      if (!rawBody) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const body = object(parsed);
      const allMatching = body.allMatching === true;
      let purgeInput:
        | Array<{ sessionId: string; sourceId?: string | null; key?: string }>
        | {
            allMatching: true;
            query?: string;
            cwd?: string;
            kind?: 'all' | 'loom' | 'pi';
            model?: string;
            provider?: string;
            agent?: HomeSessionAgentFilter;
          };
      if (allMatching) {
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        if (query.length > 200) {
          json(res, 400, { error: 'Invalid query' });
          return true;
        }
        const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
        if (cwd.length > 1000) {
          json(res, 400, { error: 'Invalid cwd' });
          return true;
        }
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        if (model.length > 200) {
          json(res, 400, { error: 'Invalid model' });
          return true;
        }
        const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
        if (provider.length > 200) {
          json(res, 400, { error: 'Invalid provider' });
          return true;
        }
        const rawKind = body.kind;
        if (rawKind !== undefined && rawKind !== 'all' && rawKind !== 'loom' && rawKind !== 'pi') {
          json(res, 400, { error: 'Invalid kind' });
          return true;
        }
        const kind = rawKind ?? 'all';
        const rawAgent = body.agent === undefined ? '' : body.agent;
        if (!isHomeSessionAgentFilter(rawAgent)) {
          json(res, 400, { error: 'Invalid agent' });
          return true;
        }
        const agentFilter: HomeSessionAgentFilter = rawAgent;
        const rawEnv = body.env === undefined ? '' : body.env;
        if (!isHomeSessionEnvFilter(rawEnv)) {
          json(res, 400, { error: 'Invalid env' });
          return true;
        }
        const envFilter: HomeSessionEnvFilter = rawEnv;
        purgeInput = {
          allMatching: true,
          query,
          ...(cwd ? { cwd } : {}),
          ...(kind !== 'all' ? { kind } : {}),
          ...(model ? { model } : {}),
          ...(provider ? { provider } : {}),
          ...(agentFilter ? { agent: agentFilter } : {}),
          ...(envFilter ? { env: envFilter } : {}),
        };
      } else {
        const list = Array.isArray(body.sessions) ? body.sessions : null;
        if (!list || list.length === 0 || list.length > 200) {
          json(res, 400, { error: 'Expected 1 to 200 sessions to purge' });
          return true;
        }
        const targets: Array<{ sessionId: string; sourceId?: string | null; key?: string }> = [];
        for (const item of list) {
          const entry = object(item);
          if (typeof entry.sessionId !== 'string' || !entry.sessionId.trim()) {
            json(res, 400, { error: 'Each session entry requires a sessionId' });
            return true;
          }
          const sourceId =
            typeof entry.sourceId === 'string' && entry.sourceId.trim()
              ? entry.sourceId.trim()
              : null;
          const key =
            typeof entry.key === 'string' && entry.key.trim() ? entry.key.trim() : undefined;
          targets.push({ sessionId: entry.sessionId.trim(), sourceId, ...(key ? { key } : {}) });
        }
        purgeInput = targets;
      }
      if (isShuttingDown()) {
        json(res, 503, { error: 'Context Loom is stopping', retry: true });
        return true;
      }
      const matchedTrash = await storage.listTrashedSessions(purgeInput);
      const deferredItems = matchedTrash.filter(
        (item) => item.summary.localFileArchived?.kind === 'deferred',
      );
      const deferredFailedKeys = new Set<string>();
      const deferredBlockedSessions: string[] = [];
      const agentPurgeErrors: Array<{
        agent: KnownAgentId;
        sessionId: string;
        sourceId: string | null;
        error: string;
      }> = [];
      if (deferredItems.length > 0) {
        const deferredAgents = [
          ...new Set(
            deferredItems.map(
              (item): KnownAgentId =>
                item.summary.agentSource?.agent ?? item.summary.client ?? 'hermes',
            ),
          ),
        ];
        for (const agent of deferredAgents) {
          await agentSync.pause(agent);
          if (isShuttingDown()) {
            for (const resumed of deferredAgents) agentSync.resume(resumed);
            json(res, 503, { error: 'Context Loom is stopping', retry: true });
            return true;
          }
        }
        const deferredDiscovery = new Map<KnownAgentId, Promise<DeferredDiscovery>>();
        try {
          for (const item of deferredItems) {
            const itemAgent: KnownAgentId =
              item.summary.agentSource?.agent ?? item.summary.client ?? 'hermes';
            const adapter = agentSync.adapter(itemAgent);
            const archive = item.summary.localFileArchived;
            if (archive?.kind !== 'deferred') continue;
            if (!adapter?.purgeLocal) {
              deferredFailedKeys.add(item.key);
              if (!deferredBlockedSessions.includes(item.sessionId)) {
                deferredBlockedSessions.push(item.sessionId);
              }
              agentPurgeErrors.push({
                agent: itemAgent,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                error: `No ${itemAgent} local purge handler is available; kept in trash for retry.`,
              });
              continue;
            }
            if (isAgentSessionActive(item.sessionId)) {
              deferredFailedKeys.add(item.key);
              if (!deferredBlockedSessions.includes(item.sessionId)) {
                deferredBlockedSessions.push(item.sessionId);
              }
              agentPurgeErrors.push({
                agent: itemAgent,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                error: `Session '${item.sessionId}' is currently active in ${itemAgent} and cannot be deleted yet.`,
              });
              continue;
            }
            if (!item.root || !item.path) {
              deferredFailedKeys.add(item.key);
              if (!deferredBlockedSessions.includes(item.sessionId)) {
                deferredBlockedSessions.push(item.sessionId);
              }
              agentPurgeErrors.push({
                agent: itemAgent,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                error: `${itemAgent} history source metadata is incomplete; cannot delete local session.`,
              });
              continue;
            }
            const guard = await deferredPurgeGuard(item, itemAgent, adapter, deferredDiscovery);
            if (guard.status === 'revived') continue;
            if (guard.status === 'fence-mismatch') {
              deferredFailedKeys.add(item.key);
              if (!deferredBlockedSessions.includes(item.sessionId)) {
                deferredBlockedSessions.push(item.sessionId);
              }
              agentPurgeErrors.push({
                agent: itemAgent,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                error: `Session '${item.sessionId}' local ${itemAgent} history changed without syncing; kept in trash for retry.`,
              });
              continue;
            }
            if (guard.status === 'failed') {
              deferredFailedKeys.add(item.key);
              if (!deferredBlockedSessions.includes(item.sessionId)) {
                deferredBlockedSessions.push(item.sessionId);
              }
              agentPurgeErrors.push({
                agent: itemAgent,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                error: guard.error,
              });
              continue;
            }
            try {
              await adapter.purgeLocal({
                sessionId: item.sessionId,
                resolvedRoot: item.root,
                targetPath: item.path,
                archive,
              });
            } catch (error) {
              deferredFailedKeys.add(item.key);
              if (!deferredBlockedSessions.includes(item.sessionId)) {
                deferredBlockedSessions.push(item.sessionId);
              }
              agentPurgeErrors.push({
                agent: itemAgent,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                error: errorReason(error),
              });
            }
          }
        } finally {
          for (const agent of deferredAgents) agentSync.resume(agent);
        }
      }
      const effectivePurgeTargets =
        deferredItems.length > 0
          ? matchedTrash
              .filter((item) => !deferredFailedKeys.has(item.key))
              .map((item) => ({
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                key: item.key,
              }))
          : null;
      const purgeOutcome =
        effectivePurgeTargets !== null
          ? effectivePurgeTargets.length > 0
            ? await storage.purgeTrashedSessions(effectivePurgeTargets)
            : {
                purged: [] as string[],
                blocked: [] as string[],
                activeBlocked: [] as string[],
                archivedFiles: [] as string[],
                dshArchivedFiles: [] as string[],
                agentArchivedFiles: [] as Array<{ agent: KnownAgentId; archiveName: string }>,
              }
          : await storage.purgeTrashedSessions(purgeInput);
      const {
        archivedFiles,
        dshArchivedFiles,
        agentArchivedFiles,
        activeBlocked,
        ...rawPublicResult
      } = purgeOutcome;
      const publicResult = {
        ...rawPublicResult,
        blocked: [...new Set([...rawPublicResult.blocked, ...deferredBlockedSessions])],
      };
      for (const archiveName of archivedFiles) {
        await removeArchivedPiFile(dataDir, archiveName);
      }
      const removedAgentArchives = new Set<string>();
      for (const entry of agentArchivedFiles) {
        removedAgentArchives.add(`${entry.agent}:${entry.archiveName}`);
        const adapter = agentSync.adapter(entry.agent);
        if (adapter?.removeArchive) {
          await adapter.removeArchive(dataDir, entry.archiveName);
        } else {
          await removeArchivedAgentLocal(dataDir, entry.agent, entry.archiveName);
        }
      }
      for (const archiveName of dshArchivedFiles) {
        if (!removedAgentArchives.has(`dsh:${archiveName}`)) {
          await removeArchivedDshSessionDir(dataDir, archiveName);
        }
      }
      const publicBody = {
        ...publicResult,
        ...(activeBlocked.length > 0 ? { activeBlocked } : {}),
        ...(agentPurgeErrors.length > 0 ? { agentPurgeErrors } : {}),
      };
      if (publicResult.purged.length === 0 && agentPurgeErrors.length > 0) {
        json(res, 409, {
          error:
            agentPurgeErrors[0]?.error ??
            'Failed to delete the local agent session; kept in trash.',
          ...publicBody,
        });
        return true;
      }
      if (publicResult.blocked.length > 0 && publicResult.purged.length === 0) {
        json(res, 409, {
          error:
            activeBlocked.length > 0
              ? 'The selected session still has active Pi history sources and was not cleared. Remove or clean its active Pi sources first.'
              : 'The selected session has an in-progress request and was not cleared.',
          ...publicBody,
        });
        return true;
      }
      if (publicResult.purged.length > 0) invalidateHomeCosts();
      json(res, 200, { ok: true, ...publicBody });
      return true;
    }
    if (path === '/api/home/sessions/restore' && req.method === 'POST') {
      const rawBody = await readRequestBody(req, res, 64 * 1024, 'Request too large');
      if (!rawBody) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const body = object(parsed);
      const isBatchRestore = body.allMatching === true || Array.isArray(body.sessions);
      if (isBatchRestore) {
        let restoreInput:
          | Array<{ sessionId: string; sourceId?: string | null; key?: string }>
          | {
              allMatching: true;
              query?: string;
              cwd?: string;
              kind?: 'all' | 'loom' | 'pi';
              model?: string;
              provider?: string;
              agent?: HomeSessionAgentFilter;
            };
        if (body.allMatching === true) {
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          if (query.length > 200) {
            json(res, 400, { error: 'Invalid query' });
            return true;
          }
          const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
          if (cwd.length > 1000) {
            json(res, 400, { error: 'Invalid cwd' });
            return true;
          }
          const model = typeof body.model === 'string' ? body.model.trim() : '';
          if (model.length > 200) {
            json(res, 400, { error: 'Invalid model' });
            return true;
          }
          const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
          if (provider.length > 200) {
            json(res, 400, { error: 'Invalid provider' });
            return true;
          }
          const rawKind = body.kind;
          if (
            rawKind !== undefined &&
            rawKind !== 'all' &&
            rawKind !== 'loom' &&
            rawKind !== 'pi'
          ) {
            json(res, 400, { error: 'Invalid kind' });
            return true;
          }
          const kind = rawKind ?? 'all';
          const rawAgent = body.agent === undefined ? '' : body.agent;
          if (!isHomeSessionAgentFilter(rawAgent)) {
            json(res, 400, { error: 'Invalid agent' });
            return true;
          }
          const agentFilter: HomeSessionAgentFilter = rawAgent;
          const rawEnv = body.env === undefined ? '' : body.env;
          if (!isHomeSessionEnvFilter(rawEnv)) {
            json(res, 400, { error: 'Invalid env' });
            return true;
          }
          const envFilter: HomeSessionEnvFilter = rawEnv;
          restoreInput = {
            allMatching: true,
            query,
            ...(cwd ? { cwd } : {}),
            ...(kind !== 'all' ? { kind } : {}),
            ...(model ? { model } : {}),
            ...(provider ? { provider } : {}),
            ...(agentFilter ? { agent: agentFilter } : {}),
            ...(envFilter ? { env: envFilter } : {}),
          };
        } else {
          const list = Array.isArray(body.sessions) ? body.sessions : null;
          if (!list || list.length === 0 || list.length > 200) {
            json(res, 400, { error: 'Expected 1 to 200 sessions to restore' });
            return true;
          }
          const targets: Array<{ sessionId: string; sourceId?: string | null; key?: string }> = [];
          for (const item of list) {
            const entry = object(item);
            if (typeof entry.sessionId !== 'string' || !entry.sessionId.trim()) {
              json(res, 400, { error: 'Each session entry requires a sessionId' });
              return true;
            }
            const sourceId =
              typeof entry.sourceId === 'string' && entry.sourceId.trim()
                ? entry.sourceId.trim()
                : null;
            const key =
              typeof entry.key === 'string' && entry.key.trim() ? entry.key.trim() : undefined;
            targets.push({
              sessionId: entry.sessionId.trim(),
              sourceId,
              ...(key ? { key } : {}),
            });
          }
          restoreInput = targets;
        }
        if (isShuttingDown()) {
          json(res, 503, { error: 'Context Loom is stopping', retry: true });
          return true;
        }
        const items = await storage.listTrashedSessions(restoreInput);
        if (!items.length) {
          json(res, 404, { error: 'Session record not found in trash.' });
          return true;
        }
        const loomItems = items.filter((item) => item.kind === 'loom');
        const piItems = items.filter((item) => item.kind === 'pi');
        const agentItems = items.filter((item) => item.kind === 'dsh' || item.kind === 'agent');
        const restoreAgents = [
          ...new Set(
            agentItems.map(
              (item): KnownAgentId =>
                item.summary.agentSource?.agent ?? item.summary.client ?? 'dsh',
            ),
          ),
        ];
        const needsPiLock = piItems.length > 0;
        if (needsPiLock && isPiMutation()) {
          json(res, 409, { error: 'Session operation in progress' });
          return true;
        }
        if (needsPiLock) setPiMutation(true);
        let piLockHeld = needsPiLock;
        const releasePiLock = () => {
          if (!piLockHeld) return;
          piLockHeld = false;
          setPiMutation(false);
          if (isSyncStarted()) sync.start(false);
        };
        const restored: Array<{
          key: string;
          sessionId: string;
          sourceId: string | null;
          kind: 'loom' | 'pi' | 'dsh' | 'agent';
          agent?: KnownAgentId;
          piFileRestored?: boolean;
          dshFileRestored?: boolean;
          localFileRestored?: boolean;
        }> = [];
        const failed: Array<{
          key: string;
          sessionId: string;
          sourceId: string | null;
          error: string;
        }> = [];
        let restoredFromArchiveCount = 0;

        try {
          for (const agent of restoreAgents) await agentSync.pause(agent);
          if (piItems.length > 0) {
            await sync.stop();
            if (isShuttingDown()) {
              json(res, 503, { error: 'Context Loom is stopping', retry: true });
              return true;
            }
            const restoredPiSessionIds: string[] = [];
            for (const item of piItems) {
              if (!item.root || !item.path || !item.sourceId) {
                failed.push({
                  key: item.key,
                  sessionId: item.sessionId,
                  sourceId: item.sourceId,
                  error: 'Pi history source information is incomplete; cannot restore.',
                });
                continue;
              }
              const archivedPi = item.summary.piFileArchived;
              let verified: { configuredRoot: string; identity: string } | undefined;
              let restoredFromArchive = false;
              if (archivedPi) {
                try {
                  verified = await restoreArchivedPiFile({
                    dataDir,
                    roots,
                    resolvedRoot: item.root,
                    filePath: item.path,
                    archive: archivedPi,
                  });
                  restoredFromArchive = true;
                } catch (error) {
                  failed.push({
                    key: item.key,
                    sessionId: item.sessionId,
                    sourceId: item.sourceId,
                    error: errorReason(error),
                  });
                  continue;
                }
              } else {
                verified = await sync.verifyRestorableSource(item.root, item.path);
                if (!verified) {
                  failed.push({
                    key: item.key,
                    sessionId: item.sessionId,
                    sourceId: item.sourceId,
                    error:
                      'The Pi history file no longer exists or is not in a configured Pi session directory; cannot restore from Pi history.',
                  });
                  continue;
                }
              }
              let ok = false;
              try {
                ok = await storage.restoreTrashedSession(item.key, verified.identity);
              } catch (error) {
                if (restoredFromArchive) {
                  await rm(item.path, { force: true }).catch(() => {});
                }
                failed.push({
                  key: item.key,
                  sessionId: item.sessionId,
                  sourceId: item.sourceId,
                  error: errorReason(error),
                });
                continue;
              }
              if (!ok) {
                if (restoredFromArchive) {
                  await rm(item.path, { force: true }).catch(() => {});
                }
                failed.push({
                  key: item.key,
                  sessionId: item.sessionId,
                  sourceId: item.sourceId,
                  error: 'Session record not found in trash.',
                });
                continue;
              }
              if (archivedPi) {
                await removeArchivedPiFile(dataDir, archivedPi.archiveName);
                restoredFromArchiveCount++;
              }
              sync.forgetSource(item.sourceId, item.path);
              await sync.scan('all', {
                root: verified.configuredRoot,
                path: item.path,
                allowCleanedSession: true,
              });
              restoredPiSessionIds.push(item.sessionId);
              restored.push({
                key: item.key,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                kind: 'pi',
                ...(restoredFromArchive ? { piFileRestored: true } : {}),
              });
            }
            if (restoredPiSessionIds.length > 0) {
              await storage.refreshHomeSessions(restoredPiSessionIds);
            }
          }
          if (agentItems.length > 0) {
            const restoredAgentSessionIds: string[] = [];
            for (const item of agentItems) {
              const itemAgent: KnownAgentId =
                item.summary.agentSource?.agent ?? item.summary.client ?? 'dsh';
              const adapter = agentSync.adapter(itemAgent);
              const archivedLocal: ArchivedLocalMeta | undefined =
                item.summary.localFileArchived ??
                (item.summary.dshFileArchived
                  ? { kind: 'dir', ...item.summary.dshFileArchived }
                  : undefined);
              const hasPhysicalArchive = Boolean(
                archivedLocal && archivedLocal.kind !== 'deferred',
              );
              let restoredFromArchive = false;
              if (hasPhysicalArchive && archivedLocal) {
                if (!item.root || !item.path || !adapter?.restoreLocal) {
                  failed.push({
                    key: item.key,
                    sessionId: item.sessionId,
                    sourceId: item.sourceId,
                    error: `${itemAgent} history source information is incomplete; cannot restore.`,
                  });
                  continue;
                }
                try {
                  await adapter.restoreLocal({
                    dataDir,
                    resolvedRoot: item.root,
                    targetPath: item.path,
                    archive: archivedLocal,
                  });
                  restoredFromArchive = true;
                } catch (error) {
                  failed.push({
                    key: item.key,
                    sessionId: item.sessionId,
                    sourceId: item.sourceId,
                    error: errorReason(error),
                  });
                  continue;
                }
              }
              let ok = false;
              try {
                ok = await storage.restoreTrashedSession(item.key);
              } catch (error) {
                if (restoredFromArchive && item.path) {
                  await rm(item.path, {
                    recursive: archivedLocal?.kind === 'dir',
                    force: true,
                  }).catch(() => {});
                }
                failed.push({
                  key: item.key,
                  sessionId: item.sessionId,
                  sourceId: item.sourceId,
                  error: errorReason(error),
                });
                continue;
              }
              if (!ok) {
                if (restoredFromArchive && item.path) {
                  await rm(item.path, {
                    recursive: archivedLocal?.kind === 'dir',
                    force: true,
                  }).catch(() => {});
                }
                failed.push({
                  key: item.key,
                  sessionId: item.sessionId,
                  sourceId: item.sourceId,
                  error: 'Session record not found in trash.',
                });
                continue;
              }
              if (hasPhysicalArchive && archivedLocal) {
                if (adapter?.removeArchive) {
                  await adapter.removeArchive(dataDir, archivedLocal.archiveName);
                } else {
                  await removeArchivedAgentLocal(dataDir, itemAgent, archivedLocal.archiveName);
                }
                restoredFromArchiveCount++;
              }
              await storage.allowCleanedAgentSession(itemAgent, item.sessionId);
              await agentSync.scanAgent(itemAgent, { sessionId: item.sessionId, force: true });
              restoredAgentSessionIds.push(item.sessionId);
              restored.push({
                key: item.key,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                kind: item.kind === 'dsh' ? 'dsh' : 'agent',
                agent: itemAgent,
                ...(restoredFromArchive
                  ? {
                      localFileRestored: true,
                      ...(itemAgent === 'dsh' ? { dshFileRestored: true } : {}),
                    }
                  : {}),
              });
            }
            if (restoredAgentSessionIds.length > 0) {
              await storage.refreshHomeSessions(restoredAgentSessionIds);
            }
          }
          for (const item of loomItems) {
            const ok = await storage.restoreTrashedSession(item.key);
            if (ok) {
              restored.push({
                key: item.key,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                kind: 'loom',
              });
            } else {
              failed.push({
                key: item.key,
                sessionId: item.sessionId,
                sourceId: item.sourceId,
                error: 'Session record not found in trash.',
              });
            }
          }
        } finally {
          for (const agent of restoreAgents) agentSync.resume(agent);
          releasePiLock();
        }

        if (restored.length === 0 && failed.length > 0) {
          json(res, 409, {
            error: failed[0]?.error ?? 'The selected session could not be restored.',
            restored,
            failed,
            restoredFromArchiveCount,
          });
          return true;
        }
        if (restored.length > 0) invalidateHomeCosts();
        json(res, 200, {
          ok: true,
          restored,
          failed,
          restoredFromArchiveCount,
        });
        return true;
      }

      const key = typeof body.key === 'string' && body.key.trim() ? body.key.trim() : undefined;
      const sessionId =
        typeof body.sessionId === 'string' && body.sessionId.trim()
          ? body.sessionId.trim()
          : undefined;
      const sourceId =
        typeof body.sourceId === 'string' && body.sourceId.trim()
          ? body.sourceId.trim()
          : undefined;
      if (!key && !sourceId && !sessionId) {
        json(res, 400, { error: 'Invalid restore target' });
        return true;
      }
      if (isShuttingDown()) {
        json(res, 503, { error: 'Context Loom is stopping', retry: true });
        return true;
      }
      const trashed = await storage.getTrashedSession({
        ...(key ? { key } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sourceId ? { sourceId } : {}),
      });
      if (!trashed) {
        json(res, 404, { error: 'Session record not found in trash.' });
        return true;
      }
      if (trashed.kind === 'loom') {
        const restored = await storage.restoreTrashedSession(trashed.key);
        if (!restored) {
          json(res, 404, { error: 'Session record not found in trash.' });
          return true;
        }
        invalidateHomeCosts();
        json(res, 200, { ok: true, kind: 'loom', sessionId: trashed.sessionId });
        return true;
      }
      if (trashed.kind === 'dsh' || trashed.kind === 'agent') {
        const trashedAgent: KnownAgentId =
          trashed.summary.agentSource?.agent ?? trashed.summary.client ?? 'dsh';
        const adapter = agentSync.adapter(trashedAgent);
        const archivedLocal: ArchivedLocalMeta | undefined =
          trashed.summary.localFileArchived ??
          (trashed.summary.dshFileArchived
            ? { kind: 'dir', ...trashed.summary.dshFileArchived }
            : undefined);
        const hasPhysicalArchive = Boolean(archivedLocal && archivedLocal.kind !== 'deferred');
        await agentSync.pause(trashedAgent);
        try {
          if (isShuttingDown()) {
            json(res, 503, { error: 'Context Loom is stopping', retry: true });
            return true;
          }
          let restoredFromArchive = false;
          if (hasPhysicalArchive && archivedLocal) {
            if (!trashed.root || !trashed.path || !adapter?.restoreLocal) {
              json(res, 409, {
                error: `${trashedAgent} history source information is incomplete; cannot restore.`,
              });
              return true;
            }
            try {
              await adapter.restoreLocal({
                dataDir,
                resolvedRoot: trashed.root,
                targetPath: trashed.path,
                archive: archivedLocal,
              });
              restoredFromArchive = true;
            } catch (error) {
              json(res, 409, { error: errorReason(error) });
              return true;
            }
          }
          let restored = false;
          try {
            restored = await storage.restoreTrashedSession(trashed.key);
          } catch (error) {
            if (restoredFromArchive && trashed.path) {
              await rm(trashed.path, {
                recursive: archivedLocal?.kind === 'dir',
                force: true,
              }).catch(() => {});
            }
            throw error;
          }
          if (!restored) {
            if (restoredFromArchive && trashed.path) {
              await rm(trashed.path, {
                recursive: archivedLocal?.kind === 'dir',
                force: true,
              }).catch(() => {});
            }
            json(res, 404, { error: 'Session record not found in trash.' });
            return true;
          }
          if (hasPhysicalArchive && archivedLocal) {
            if (adapter?.removeArchive) {
              await adapter.removeArchive(dataDir, archivedLocal.archiveName);
            } else {
              await removeArchivedAgentLocal(dataDir, trashedAgent, archivedLocal.archiveName);
            }
          }
          await storage.allowCleanedAgentSession(trashedAgent, trashed.sessionId);
          await agentSync.scanAgent(trashedAgent, { sessionId: trashed.sessionId, force: true });
          await storage.refreshHomeSessions([trashed.sessionId]);
          invalidateHomeCosts();
          json(res, 200, {
            ok: true,
            kind: trashed.kind,
            agent: trashedAgent,
            sessionId: trashed.sessionId,
            sourceId: trashed.sourceId,
            ...(restoredFromArchive
              ? {
                  localFileRestored: true,
                  ...(trashedAgent === 'dsh' ? { dshFileRestored: true } : {}),
                }
              : {}),
          });
        } finally {
          agentSync.resume(trashedAgent);
        }
        return true;
      }
      if (isPiMutation()) {
        json(res, 409, { error: 'Session operation in progress' });
        return true;
      }
      setPiMutation(true);
      try {
        if (!trashed.root || !trashed.path || !trashed.sourceId) {
          json(res, 409, { error: 'Pi history source information is incomplete; cannot restore.' });
          return true;
        }
        const archivedPi = trashed.summary.piFileArchived;
        await sync.stop();
        if (isShuttingDown()) {
          json(res, 503, { error: 'Context Loom is stopping', retry: true });
          return true;
        }
        let verified: { configuredRoot: string; identity: string } | undefined;
        let restoredFromArchive = false;
        if (archivedPi) {
          try {
            verified = await restoreArchivedPiFile({
              dataDir,
              roots,
              resolvedRoot: trashed.root,
              filePath: trashed.path,
              archive: archivedPi,
            });
            restoredFromArchive = true;
          } catch (error) {
            json(res, 409, { error: errorReason(error) });
            return true;
          }
        } else {
          verified = await sync.verifyRestorableSource(trashed.root, trashed.path);
          if (!verified) {
            json(res, 409, {
              error:
                'The Pi history file no longer exists or is not in a configured Pi session directory; cannot restore from Pi history.',
            });
            return true;
          }
        }
        let restored = false;
        try {
          restored = await storage.restoreTrashedSession(trashed.key, verified.identity);
        } catch (error) {
          if (restoredFromArchive) {
            await rm(trashed.path, { force: true }).catch(() => {});
          }
          throw error;
        }
        if (!restored) {
          if (restoredFromArchive) {
            await rm(trashed.path, { force: true }).catch(() => {});
          }
          json(res, 404, { error: 'Session record not found in trash.' });
          return true;
        }
        if (archivedPi) {
          await removeArchivedPiFile(dataDir, archivedPi.archiveName);
        }
        sync.forgetSource(trashed.sourceId, trashed.path);
        await sync.scan('all', {
          root: verified.configuredRoot,
          path: trashed.path,
          allowCleanedSession: true,
        });
        await storage.refreshHomeSessions([trashed.sessionId]);
        invalidateHomeCosts();
        json(res, 200, {
          ok: true,
          kind: 'pi',
          sessionId: trashed.sessionId,
          sourceId: trashed.sourceId,
          ...(restoredFromArchive ? { piFileRestored: true } : {}),
        });
      } finally {
        setPiMutation(false);
        if (isSyncStarted()) sync.start(false);
      }
      return true;
    }
    if (path === '/api/home/sessions' && req.method === 'GET') {
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const page = Number(params.get('page') ?? '0');
      const limit = Number(params.get('limit') ?? '20');
      if (
        !Number.isSafeInteger(page) ||
        page < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100
      ) {
        json(res, 400, { error: 'Invalid page' });
        return true;
      }
      const sort = (params.get('sort') ?? 'updated') as HomeSessionSort;
      const direction = (params.get('dir') ?? 'desc') as HomeSortDirection;
      if (
        !['requests', 'tokens', 'cost', 'model', 'updated'].includes(sort) ||
        (direction !== 'asc' && direction !== 'desc')
      ) {
        json(res, 400, { error: 'Invalid sort' });
        return true;
      }
      const query = (params.get('q') ?? '').trim();
      if (query.length > 200) {
        json(res, 400, { error: 'Invalid query' });
        return true;
      }
      const view = (params.get('view') ?? 'active') as HomeSessionView;
      if (view !== 'active' && view !== 'trash') {
        json(res, 400, { error: 'Invalid view' });
        return true;
      }
      const cwd = (params.get('cwd') ?? '').trim();
      if (cwd.length > 1000) {
        json(res, 400, { error: 'Invalid cwd' });
        return true;
      }
      const model = (params.get('model') ?? '').trim();
      if (model.length > 200) {
        json(res, 400, { error: 'Invalid model' });
        return true;
      }
      const provider = (params.get('provider') ?? '').trim();
      if (provider.length > 200) {
        json(res, 400, { error: 'Invalid provider' });
        return true;
      }
      const rawFilter = (params.get('filter') ?? '').trim();
      if (!isHomeSessionQuickFilter(rawFilter)) {
        json(res, 400, { error: 'Invalid filter' });
        return true;
      }
      const filter: HomeSessionQuickFilter = rawFilter;
      const rawAgent = (params.get('agent') ?? '').trim();
      if (!isHomeSessionAgentFilter(rawAgent)) {
        json(res, 400, { error: 'Invalid agent' });
        return true;
      }
      const agent: HomeSessionAgentFilter = rawAgent;
      const rawEnv = (params.get('env') ?? '').trim();
      if (!isHomeSessionEnvFilter(rawEnv)) {
        json(res, 400, { error: 'Invalid env' });
        return true;
      }
      const env: HomeSessionEnvFilter = rawEnv;
      if (params.get('format') === 'summary') {
        const result = await storage.homeSummaryPage(
          page,
          limit,
          sort,
          direction,
          query,
          view,
          cwd,
          model,
          provider,
          filter,
          agent,
          env,
        );
        warmHomeCache();
        const hiddenRows = await storage.listHiddenPiSessions();
        const hiddenSourceIds = hiddenRows.flatMap((row) =>
          row.sourceId == null ? [] : [String(row.sourceId)],
        );
        const hiddenSources = new Map(
          (hiddenSourceIds.length ? await storage.listPiSources(hiddenSourceIds) : []).map(
            (source) => [String(source.id), source],
          ),
        );
        const unresolvedSessions = new Set(
          hiddenRows.filter((row) => row.sourceId == null).map((row) => String(row.sessionId)),
        );
        const unresolvedSources = new Map(
          (unresolvedSessions.size ? await storage.listPiSources() : [])
            .filter(
              (source) =>
                unresolvedSessions.has(String(source.sessionId)) && source.status !== 'cleaned',
            )
            .map((source) => [String(source.sessionId), source]),
        );
        const hidden = hiddenRows.flatMap((row) => {
          const source =
            row.sourceId == null
              ? unresolvedSources.get(String(row.sessionId))
              : hiddenSources.get(String(row.sourceId));
          if (!source || source.status === 'cleaned') return [];
          return [
            {
              ...source,
              sessionId: String(row.sessionId),
              hidden: true,
              hiddenBaselineEstablished: row.baselineHash != null,
            },
          ];
        });
        await sendJson(res, 200, {
          ...result,
          format: 'summary',
          hidden,
        });
        return true;
      }
      // 费用排序需要全库汇总；已有首页总览时直接复用，避免每个分页都等待。
      if (sort === 'cost' && !(await storage.lastSessionCostTotals())) {
        await readCostTotals();
      }
      const result = await storage.homeSessionPage(page, limit, sort, direction);
      // 一页里的来源一次查完，逐行查询会让 20 行的页面等 20 次数据库往返。
      const pageSourceIds = result.rows
        .map((row) => row.sourceId)
        .filter((id): id is string => typeof id === 'string');
      const sourceById = new Map(
        (pageSourceIds.length ? await storage.listPiSources(pageSourceIds) : []).map((source) => [
          String(source.id),
          source,
        ]),
      );
      const sources = [];
      for (const row of result.rows) {
        if (typeof row.sourceId !== 'string') continue;
        const source = sourceById.get(row.sourceId);
        if (source)
          sources.push({
            ...source,
            updatedAt: row.updated || source.updatedAt || null,
            conflict: Boolean(row.conflict),
            hidden: false,
          });
      }
      const ids = result.rows.filter((row) => !row.conflict).map((row) => String(row.sessionId));
      const records = (await storage.list(ids, false, undefined, true)).map((row) => ({
        id: row.id,
        sessionId: row.sessionId,
        branchId: row.branchId,
        createdAt: row.createdAt,
        question: row.question ?? null,
        ...row.summary,
        ...displayState(row.id, row.status, row.error),
      }));
      await sendJson(res, 200, {
        total: result.total,
        order: result.rows.map((row) => ({
          sessionId: String(row.sessionId),
          sourceId: typeof row.sourceId === 'string' ? row.sourceId : null,
        })),
        sources,
        records,
        hidden: result.hidden.map((row) => ({
          ...row,
          hidden: true,
          hiddenBaselineEstablished: Boolean(row.hiddenBaselineEstablished),
        })),
      });
      return true;
    }
    if (req.method === 'GET' && path === '/api/home/overview') {
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const cwd = (params.get('cwd') ?? '').trim();
      if (cwd.length > 1000) {
        json(res, 400, { error: 'Invalid cwd' });
        return true;
      }
      const rawAgent = (params.get('agent') ?? '').trim();
      if (!isHomeSessionAgentFilter(rawAgent)) {
        json(res, 400, { error: 'Invalid agent' });
        return true;
      }
      const agent: HomeSessionAgentFilter = rawAgent;
      if (cwd || agent) {
        // Query only sessions matching the selected workspace and/or agent via storage's pending-aware overview path.
        const scoped = await storage.homeOverviewSnapshot(cwd || undefined, agent || undefined);
        await sendJson(res, 200, {
          ...scoped,
          ...(cwd ? { cwd } : {}),
          ...(agent ? { agent } : {}),
          stale: scoped.stale,
          refreshing: false,
          error: null,
        });
        return true;
      }
      const snapshot = await readHomeOverview();
      const refreshing = refreshHomeOverview();
      await sendJson(res, 200, {
        ...snapshot,
        stale: snapshot.stale || refreshing,
        refreshing,
        error: overviewError,
      });
      return true;
    }
    if (req.method === 'GET' && path === '/api/cost-totals/snapshot') {
      await sendJson(res, 200, await storage.lastSessionCostTotals());
      return true;
    }
    if (req.method === 'GET' && path === '/api/cost-totals') {
      const totals = await readCostTotals(true);
      await sendJson(res, totals === null ? 202 : 200, totals);
      return true;
    }
    return false;
  };

  return {
    handle,
    invalidateHomeCosts,
    startTrashCleanup: runTrashCleanup,
    stop: () => {
      clearInterval(trashCleanupTimer);
      homeController.abort();
      if (homeCacheTimer) clearTimeout(homeCacheTimer);
      if (overviewTimer) clearTimeout(overviewTimer);
      return [trashCleanupPending, homeCachePending, costTotalsPending?.catch(() => {})];
    },
  };
}
