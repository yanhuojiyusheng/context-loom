import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import type { AgentArtifact, AgentHistoryAdapter } from './agent-history.ts';
import type { KnownAgentId } from './agent-registry.ts';
import type { AsyncStorage } from './async-storage.ts';
import type {
  AgentSourceRow,
  AgentSyncFailure,
  AgentSyncState,
  UpsertAgentSourceInput,
} from './storage-agents.ts';

const DEFAULT_AGENT_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const AGENT_IMPORT_BATCH_SIZE = 16;
const AGENT_EAGER_HOME_FLUSH_TURNS = AGENT_IMPORT_BATCH_SIZE * 4;

export interface AgentSyncScanOptions {
  agent?: KnownAgentId;
  sessionId?: string;
  force?: boolean;
}

export interface AgentSyncManagerOptions {
  adapters: readonly AgentHistoryAdapter[];
  intervalMs?: number;
  onWarning?: (message: string) => void;
  onSynced?: (agent: KnownAgentId) => void;
}

function emptySyncState(): AgentSyncState {
  return { phase: 'idle', completed: 0, failed: 0, error: null, failures: [] };
}

async function sourcePathAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    // Only a confirmed ENOENT allows treating a source as moved; any other error is ambiguous.
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function sameSessionSource(row: AgentSourceRow, artifact: AgentArtifact): boolean {
  return (
    Boolean(artifact.sessionId) &&
    row.agent === artifact.agent &&
    row.sessionId === artifact.sessionId &&
    row.backend === artifact.backend
  );
}

function rowLocationTarget(row: Pick<AgentSourceRow, 'artifactKind' | 'dir' | 'path'>): string {
  return row.artifactKind === 'dir' ? row.dir : row.path;
}

function artifactLocationTarget(
  artifact: Pick<AgentArtifact, 'artifactKind' | 'dir' | 'path'>,
): string {
  return artifact.artifactKind === 'dir' ? artifact.dir : artifact.path;
}

function sameArtifactLocation(row: AgentSourceRow, artifact: AgentArtifact): boolean {
  return (
    row.agent === artifact.agent &&
    row.backend === artifact.backend &&
    row.root === artifact.resolvedRoot &&
    rowLocationTarget(row) === artifactLocationTarget(artifact)
  );
}

function sameAntigravityTranscriptAlias(row: AgentSourceRow, artifact: AgentArtifact): boolean {
  if (
    row.agent !== 'antigravity' ||
    artifact.agent !== 'antigravity' ||
    row.backend !== 'jsonl' ||
    artifact.backend !== 'jsonl' ||
    row.artifactKind !== 'file' ||
    artifact.artifactKind !== 'file' ||
    row.root !== artifact.resolvedRoot ||
    row.dir !== artifact.dir
  ) {
    return false;
  }
  const names = new Set(['transcript_full.jsonl', 'transcript.jsonl']);
  const rowName = basename(row.path);
  const artifactName = basename(artifact.path);
  return (
    rowName !== artifactName &&
    names.has(rowName) &&
    names.has(artifactName) &&
    sameSessionSource(row, artifact)
  );
}

function sameSourceLocation(row: AgentSourceRow, artifact: AgentArtifact): boolean {
  return (
    sameSessionSource(row, artifact) &&
    (sameArtifactLocation(row, artifact) || sameAntigravityTranscriptAlias(row, artifact))
  );
}

function sourceInputFromExisting(row: AgentSourceRow, cwd: string | null): UpsertAgentSourceInput {
  const { status: _status, ...input } = row;
  void _status;
  return { ...input, cwd };
}

function relocatedSourceId(
  artifact: AgentArtifact,
  existingById: ReadonlyMap<string, AgentSourceRow>,
  allocatedIds: Set<string>,
): string {
  for (let attempt = 0; ; attempt++) {
    const digest = createHash('sha256')
      .update(
        `${artifact.agent}\0${artifact.resolvedRoot}\0${artifact.path}\0${artifact.sessionId ?? ''}\0${attempt}`,
      )
      .digest('hex')
      .slice(0, 12);
    const candidate = `${artifact.sourceId}_${digest}`;
    if (!existingById.has(candidate) && !allocatedIds.has(candidate)) return candidate;
  }
}

class SingleAgentSyncRunner {
  readonly adapter: AgentHistoryAdapter;
  private readonly storage: AsyncStorage;
  private readonly intervalMs: number;
  private readonly onWarning: ((message: string) => void) | undefined;
  private readonly onSynced: ((agent: KnownAgentId) => void) | undefined;

  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<AgentSyncState> | undefined;
  private queued: Array<{
    options: Omit<AgentSyncScanOptions, 'agent'>;
    resolvers: Array<(s: AgentSyncState) => void>;
  }> = [];
  private paused = false;
  private stopped = false;
  private state: AgentSyncState = emptySyncState();

  constructor(
    storage: AsyncStorage,
    adapter: AgentHistoryAdapter,
    options: {
      intervalMs: number;
      onWarning?: (message: string) => void;
      onSynced?: (agent: KnownAgentId) => void;
    },
  ) {
    this.storage = storage;
    this.adapter = adapter;
    this.intervalMs = options.intervalMs;
    this.onWarning = options.onWarning;
    this.onSynced = options.onSynced;
  }

  status(): AgentSyncState {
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
    this.resolveQueued(this.status());
    if (this.running) {
      await this.running.catch(() => {});
    }
  }

  async pause(): Promise<void> {
    this.paused = true;
    // A finishing scan may drain a queued targeted scan while paused; wait for those too so
    // callers that treat pause() as a quiescence barrier never race an active targeted scan.
    while (this.running) {
      await this.running.catch(() => {});
    }
  }

  resume(): void {
    this.paused = false;
    if (this.stopped) return;
    this.drainQueue();
  }

  private resolveQueued(snapshot: AgentSyncState): void {
    const pending = this.queued;
    this.queued = [];
    for (const entry of pending) {
      for (const resolve of entry.resolvers) resolve(snapshot);
    }
  }

  private drainQueue(): void {
    if (this.stopped || this.running) return;
    while (this.queued.length > 0) {
      let index = 0;
      if (this.paused) {
        // While paused, targeted scans must not be blocked behind queued full scans:
        // recovery awaits a targeted scan before resuming.
        index = this.queued.findIndex((entry) => entry.options.sessionId);
        if (index < 0) return;
      }
      const [next] = this.queued.splice(index, 1);
      if (!next) return;
      void this.scan(next.options).then((result) => {
        for (const resolve of next.resolvers) resolve(result);
      });
      return;
    }
  }

  scan(options: Omit<AgentSyncScanOptions, 'agent'> = {}): Promise<AgentSyncState> {
    if (this.stopped) return Promise.resolve(this.status());
    if (this.running || (this.paused && !options.sessionId)) {
      return new Promise<AgentSyncState>((resolve) => {
        this.queued.push({ options: { ...options }, resolvers: [resolve] });
      });
    }
    const task = this.runScan(options);
    this.running = task;
    void task.finally(() => {
      if (this.running === task) this.running = undefined;
      if (this.stopped) {
        this.resolveQueued(this.status());
        return;
      }
      this.drainQueue();
    });
    return task;
  }

  private async runScan(options: Omit<AgentSyncScanOptions, 'agent'>): Promise<AgentSyncState> {
    const agent = this.adapter.agent;
    const failures: AgentSyncFailure[] = [];
    let completed = 0;
    let failed = 0;
    let total = 0;
    this.state = {
      phase: 'scanning',
      completed: 0,
      total: 0,
      failed: 0,
      error: null,
      failures: [],
    };

    const flushHomeSession = async (sessionId: string): Promise<void> => {
      if (this.stopped || typeof this.storage.refreshHomeSessions !== 'function') return;
      await this.storage.refreshHomeSessions([sessionId], 'background').catch(() => {});
    };
    const updateScanningProgress = () => {
      this.state = {
        phase: 'scanning',
        completed,
        total,
        failed,
        error: failures[0]?.error ?? null,
        failures: [...failures],
      };
    };

    try {
      const {
        artifacts: discoveredArtifacts,
        missingRoots,
        partialRoots,
      } = await this.adapter.discover(
        options.sessionId ? { sessionId: options.sessionId } : undefined,
      );
      // Sync the most recently active sessions first so the Home table populates recent work
      // within seconds instead of waiting behind older historical archives.
      const artifacts = [...discoveredArtifacts].sort(
        (a, b) =>
          b.mtimeMs - a.mtimeMs ||
          a.path.localeCompare(b.path) ||
          a.sourceId.localeCompare(b.sourceId),
      );
      total = options.sessionId
        ? artifacts.filter((a) => !a.sessionId || a.sessionId === options.sessionId).length
        : artifacts.length;
      updateScanningProgress();
      const missingRootSet = new Set(missingRoots);
      const partialRootSet = new Set(partialRoots ?? []);
      if (partialRootSet.size > 0) {
        this.onWarning?.(
          `[${agent}-sync] Partial discovery in ${partialRootSet.size} root(s); skipping missing-source pruning for unreadable roots`,
        );
      }
      const scannedRoots = this.adapter.roots.filter(
        (r) => !missingRootSet.has(r) && !partialRootSet.has(r),
      );

      const existingSources = await this.storage.listAgentSources({
        agent,
        includeCleaned: true,
      });
      const existingById = new Map<string, AgentSourceRow>(
        existingSources.map((row) => [row.id, row]),
      );
      const sourcesBySessionBackend = new Map<string, AgentSourceRow[]>();
      const sourcesByExactLocation = new Map<string, AgentSourceRow>();
      const sourcesByLocation = new Map<string, AgentSourceRow>();
      for (const row of existingSources) {
        const sessionId = row.sessionId;
        const sessionKey = `${sessionId}\0${row.backend}`;
        const sessionBucket = sourcesBySessionBackend.get(sessionKey);
        if (sessionBucket) sessionBucket.push(row);
        else sourcesBySessionBackend.set(sessionKey, [row]);
        if (row.status === 'cleaned') continue;
        const target = rowLocationTarget(row);
        const exactLocationKey = `${row.agent}\0${sessionId}\0${row.backend}\0${row.root}\0${target}`;
        if (!sourcesByExactLocation.has(exactLocationKey)) {
          sourcesByExactLocation.set(exactLocationKey, row);
        }
        const locationKey = `${row.agent}\0${row.backend}\0${row.root}\0${target}`;
        if (!sourcesByLocation.has(locationKey)) sourcesByLocation.set(locationKey, row);
      }
      const locationRows = artifacts.map((artifact) => {
        const target = artifactLocationTarget(artifact);
        if (artifact.sessionId) {
          const exact = sourcesByExactLocation.get(
            `${artifact.agent}\0${artifact.sessionId}\0${artifact.backend}\0${artifact.resolvedRoot}\0${target}`,
          );
          if (exact) return exact;
          // Antigravity sessions can switch between transcript.jsonl and transcript_full.jsonl
          // inside the same brain directory even after a previous root move changed the source ID.
          if (artifact.agent === 'antigravity') {
            const alias = (
              sourcesBySessionBackend.get(`${artifact.sessionId}\0${artifact.backend}`) ?? []
            ).find(
              (row) => row.status !== 'cleaned' && sameAntigravityTranscriptAlias(row, artifact),
            );
            if (alias) return alias;
          }
          return undefined;
        }
        return sourcesByLocation.get(
          `${artifact.agent}\0${artifact.backend}\0${artifact.resolvedRoot}\0${target}`,
        );
      });
      const matchedExistingIds = new Set(
        locationRows.filter((row): row is AgentSourceRow => Boolean(row)).map((row) => row.id),
      );
      const newCandidateCounts = new Map<string, number>();
      artifacts.forEach((artifact, index) => {
        if (!artifact.sessionId || locationRows[index]) return;
        const group = `${artifact.sessionId}\0${artifact.backend}`;
        newCandidateCounts.set(group, (newCandidateCounts.get(group) ?? 0) + 1);
      });
      const allocatedIds = new Set<string>();
      const reusedOldIds = new Set<string>();
      const seenSourceIdSet = new Set<string>();
      const reuseOldSourceId = async (
        artifact: AgentArtifact,
        sessionId: string,
      ): Promise<string | undefined> => {
        const group = `${sessionId}\0${artifact.backend}`;
        const oldCandidates = (sourcesBySessionBackend.get(group) ?? []).filter(
          (row) => row.status !== 'cleaned',
        );
        if (oldCandidates.length !== 1) return undefined;
        const old = oldCandidates[0];
        if (
          !old ||
          reusedOldIds.has(old.id) ||
          matchedExistingIds.has(old.id) ||
          seenSourceIdSet.has(old.id)
        ) {
          return undefined;
        }
        if (!(await sourcePathAbsent(rowLocationTarget(old)))) return undefined;
        reusedOldIds.add(old.id);
        return old.id;
      };
      const resolveSourceId = async (artifact: AgentArtifact, index: number): Promise<string> => {
        const located = locationRows[index];
        if (located) return located.id;
        const direct = existingById.get(artifact.sourceId);
        // Without a pre-parse session ID a move cannot be proven until parse() reveals it.
        if (!artifact.sessionId) {
          if (direct && !sameArtifactLocation(direct, artifact)) {
            const id = relocatedSourceId(artifact, existingById, allocatedIds);
            allocatedIds.add(id);
            return id;
          }
          return artifact.sourceId;
        }

        if (direct) {
          if (sameSourceLocation(direct, artifact)) return direct.id;
          // When the row only moved before (for example A -> B -> A), its old path is gone and it
          // is the unique candidate for this session: reuse it so a complete rebuild can replace
          // its stale projections instead of allocating a new source beside the missing one.
          const reused = await reuseOldSourceId(artifact, artifact.sessionId);
          if (reused) return reused;
          // The deterministic ID is bound to another live location (for example, the old path
          // reappeared while the moved path still exists): keep both locations independent.
          const id = relocatedSourceId(artifact, existingById, allocatedIds);
          allocatedIds.add(id);
          return id;
        }

        const group = `${artifact.sessionId}\0${artifact.backend}`;
        if (newCandidateCounts.get(group) === 1) {
          const reused = await reuseOldSourceId(artifact, artifact.sessionId);
          if (reused) return reused;
        }
        return artifact.sourceId;
      };

      let changed = false;
      const seenSourceIds: string[] = [];
      const seenResolvedRoots = new Set<string>();
      const observedSessionGroups = new Set<string>();

      for (let artifactIndex = 0; artifactIndex < artifacts.length; artifactIndex++) {
        const artifact = artifacts[artifactIndex];
        if (!artifact || this.stopped) break;
        if (!partialRootSet.has(artifact.root) && !partialRootSet.has(artifact.resolvedRoot)) {
          seenResolvedRoots.add(artifact.resolvedRoot);
        }
        if (artifact.sessionId) {
          observedSessionGroups.add(`${artifact.sessionId}\0${artifact.backend}`);
        }
        let sourceId = await resolveSourceId(artifact, artifactIndex);
        seenSourceIds.push(sourceId);
        seenSourceIdSet.add(sourceId);
        const artifactSourceId = artifact.sourceId;
        const parsedArtifact = sourceId === artifactSourceId ? artifact : { ...artifact, sourceId };
        let existing = existingById.get(sourceId);
        if (existing) {
          observedSessionGroups.add(`${existing.sessionId}\0${existing.backend}`);
        }
        if (options.sessionId) {
          const knownSessionId = artifact.sessionId ?? existing?.sessionId;
          if (knownSessionId && knownSessionId !== options.sessionId) continue;
        }

        const needsHermesUpgrade =
          artifact.agent === 'hermes' &&
          (existing?.modelUsage === undefined || existing?.modelUsage === null);
        if (
          !options.force &&
          !needsHermesUpgrade &&
          existing &&
          existing.status === 'available' &&
          existing.path === artifact.path &&
          existing.root === artifact.resolvedRoot &&
          existing.identity === artifact.identity &&
          existing.size === artifact.size &&
          Math.abs(existing.mtimeMs - artifact.mtimeMs) < 1
        ) {
          const artifactCwd =
            typeof artifact.meta?.cwd === 'string' && artifact.meta.cwd.length > 0
              ? artifact.meta.cwd
              : null;
          if (
            artifact.agent === 'antigravity' &&
            artifactCwd !== null &&
            artifactCwd !== existing.cwd
          ) {
            try {
              await this.storage.upsertAgentSource(sourceInputFromExisting(existing, artifactCwd));
              changed = true;
              await flushHomeSession(existing.sessionId);
            } catch (error) {
              failed++;
              const message = error instanceof Error ? error.message : String(error);
              failures.push({ root: artifact.root, path: artifact.path, error: message });
              this.onWarning?.(`[${agent}-sync] Failed to update ${artifact.path}: ${message}`);
              updateScanningProgress();
              continue;
            }
          }
          completed++;
          if (completed % 16 === 0 || completed === total) updateScanningProgress();
          continue;
        }

        try {
          let session = await this.adapter.parse(parsedArtifact);
          if (!session) continue;
          if (options.sessionId && session.sessionId !== options.sessionId) continue;

          observedSessionGroups.add(`${session.sessionId}\0${session.backend}`);
          if (!artifact.sessionId && sourceId === artifactSourceId) {
            const reused = await reuseOldSourceId(artifact, session.sessionId);
            if (reused && reused !== sourceId) {
              seenSourceIdSet.delete(sourceId);
              sourceId = reused;
              seenSourceIds[seenSourceIds.length - 1] = sourceId;
              seenSourceIdSet.add(sourceId);
              existing = existingById.get(sourceId);
              session = {
                ...session,
                sourceId,
                turns: session.turns.map((turn) => {
                  const dshHistory = turn.summary.dshHistory;
                  if (!dshHistory || typeof dshHistory !== 'object' || Array.isArray(dshHistory)) {
                    return { ...turn, sourceId };
                  }
                  return {
                    ...turn,
                    sourceId,
                    summary: {
                      ...turn.summary,
                      dshHistory: {
                        ...(dshHistory as Record<string, unknown>),
                        sourceId,
                      },
                    },
                  };
                }),
              };
            }
          }

          const sourceInput: UpsertAgentSourceInput = {
            id: session.sourceId,
            agent,
            sessionId: session.sessionId,
            path: session.path,
            dir: session.dir,
            root: session.root,
            backend: session.backend,
            artifactKind: session.artifactKind,
            identity: session.identity,
            size: session.size,
            mtimeMs: session.mtimeMs,
            cwd: session.cwd,
            sessionName: session.sessionName,
            firstUser: session.firstUser,
            origin: session.origin,
            parentSession: session.parentSession,
            lastModel: session.lastModel,
            lastProvider: session.lastProvider,
            updatedAt: session.updatedAt,
            replies: session.replies,
            inputTokens: session.inputTokens,
            outputTokens: session.outputTokens,
            cacheReadTokens: session.cacheReadTokens,
            cacheWriteTokens: session.cacheWriteTokens,
            totalTokens: session.totalTokens,
            ...(session.modelUsage !== undefined ? { modelUsage: session.modelUsage } : {}),
            truncated: session.truncated,
            warnings: session.warnings,
          };
          const sourceStatus = await this.storage.upsertAgentSource(sourceInput);

          if (sourceStatus === 'skipped-cleaned') {
            completed++;
            if (completed % 16 === 0 || completed === total) updateScanningProgress();
            continue;
          }

          changed = true;
          if (session.turns.length > AGENT_EAGER_HOME_FLUSH_TURNS) {
            // Surface large sessions on the Home table immediately using agent_sources metadata
            // while their turns stream into SQLite in bounded batches.
            await flushHomeSession(session.sessionId);
          }
          let importComplete = false;
          try {
            for (let i = 0; i < session.turns.length; i += AGENT_IMPORT_BATCH_SIZE) {
              if (this.stopped) break;
              const batch = session.turns.slice(i, i + AGENT_IMPORT_BATCH_SIZE);
              await this.storage.importAgentRequests(batch);
              if (i + AGENT_IMPORT_BATCH_SIZE < session.turns.length) {
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            }
            importComplete = !this.stopped;
          } finally {
            if (!importComplete) {
              // Turns are not all imported (stopped or threw): roll identity/size/mtime back to the
              // previous available source when that still forces a retry; otherwise use a
              // non-matching sentinel so the next scan cannot skip the incomplete import.
              const restoreIdentity = existing?.identity ?? '';
              const restoreSize = existing?.size ?? 0;
              const restoreMtimeMs = existing?.mtimeMs ?? 0;
              const restoreMatchesArtifact =
                restoreIdentity === artifact.identity &&
                restoreSize === artifact.size &&
                Math.abs(restoreMtimeMs - artifact.mtimeMs) < 1;
              const canRestore = existing?.status === 'available' && !restoreMatchesArtifact;
              await this.storage.upsertAgentSource({
                ...sourceInput,
                identity: canRestore ? restoreIdentity : '',
                size: canRestore ? restoreSize : 0,
                mtimeMs: canRestore ? restoreMtimeMs : 0,
              });
            }
          }
          if (!importComplete) break;

          const projectionPrune =
            artifact.agent === 'antigravity'
              ? {
                  summarySource: 'antigravity-history',
                  sourceMarkerPath: '$.antigravitySourceId',
                }
              : artifact.agent === 'codex'
                ? {
                    summarySource: 'codex-history',
                    sourceMarkerPath: '$.codexHistory.sourceId',
                  }
                : artifact.agent === 'openclaw'
                  ? {
                      summarySource: 'openclaw-history',
                      sourceMarkerPath: '$.openclawHistory.sourceId',
                    }
                  : undefined;
          if (
            projectionPrune &&
            // A valid zero-reply transcript (for example only USER_INPUT) is indistinguishable
            // from a writer caught between truncating and flushing replies; require at least one
            // complete parsed turn before replacing earlier projections, and let the prune helper
            // keep its empty keep-set guard for the same half-written protection contract.
            session.turns.length > 0 &&
            !session.truncated &&
            session.warnings.length === 0 &&
            !partialRootSet.has(artifact.root) &&
            !partialRootSet.has(artifact.resolvedRoot)
          ) {
            const pruned = await this.storage.pruneStaleAntigravityProjection({
              ...projectionPrune,
              sourceId: session.sourceId,
              sessionId: session.sessionId,
              keepRecordIds: session.turns.map((turn) => turn.id),
            });
            if (pruned > 0) changed = true;
          }

          await flushHomeSession(session.sessionId);
          completed++;
          updateScanningProgress();
        } catch (error) {
          failed++;
          const message = error instanceof Error ? error.message : String(error);
          failures.push({
            root: artifact.resolvedRoot,
            path: artifact.path,
            error: message,
            status: 'failed',
            failedAt: new Date().toISOString(),
          });
          this.onWarning?.(`History sync (${agent}) failed for ${artifact.path}: ${message}`);
          updateScanningProgress();
        }
      }

      if (!options.sessionId && !this.stopped) {
        const resolvedScannedRoots = await Promise.all(
          scannedRoots.map(async (root) => {
            try {
              return await realpath(root);
            } catch {
              return root;
            }
          }),
        );
        const rootsToCheck = [
          ...new Set([...seenResolvedRoots, ...scannedRoots, ...resolvedScannedRoots]),
        ].filter((root) => !partialRootSet.has(root));
        if (!this.stopped && rootsToCheck.length > 0) {
          const marked = await this.storage.markAgentSourcesMissing(
            agent,
            seenSourceIds,
            rootsToCheck,
          );
          if (marked > 0) changed = true;
        }
        if (!this.stopped) {
          const seen = new Set(seenSourceIds);
          const checkedRoots = new Set(rootsToCheck);
          const staleIds = new Set<string>();
          const staleRoots = new Set<string>();
          for (const row of existingSources) {
            if (
              row.status !== 'available' ||
              seen.has(row.id) ||
              checkedRoots.has(row.root) ||
              partialRootSet.has(row.root) ||
              !observedSessionGroups.has(`${row.sessionId}\0${row.backend}`) ||
              !(await sourcePathAbsent(rowLocationTarget(row)))
            ) {
              continue;
            }
            staleIds.add(row.id);
            staleRoots.add(row.root);
          }
          if (staleIds.size > 0) {
            const keepSeen = new Set(seenSourceIds);
            for (const row of existingSources) {
              if (!staleIds.has(row.id)) keepSeen.add(row.id);
            }
            const marked = await this.storage.markAgentSourcesMissing(
              agent,
              [...keepSeen],
              [...staleRoots],
            );
            if (marked > 0) changed = true;
          }
        }
      }

      const finalState: AgentSyncState = {
        phase: failed > 0 ? 'error' : 'idle',
        completed,
        failed,
        error: failures[0]?.error ?? null,
        failures,
      };
      this.state = finalState;
      await this.storage.setAgentSyncState(agent, finalState).catch(() => {});
      if (changed) this.onSynced?.(agent);
      return this.status();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const finalState: AgentSyncState = {
        phase: 'error',
        completed,
        failed: failed + 1,
        error: message,
        failures: [
          ...failures,
          {
            root: this.adapter.roots[0] ?? '',
            error: message,
            status: 'failed',
            failedAt: new Date().toISOString(),
          },
        ],
      };
      this.state = finalState;
      await this.storage.setAgentSyncState(agent, finalState).catch(() => {});
      this.onWarning?.(`History sync (${agent}) scan failed: ${message}`);
      return this.status();
    }
  }
}

export class AgentSyncManager {
  private readonly runners = new Map<KnownAgentId, SingleAgentSyncRunner>();

  constructor(storage: AsyncStorage, options: AgentSyncManagerOptions) {
    const intervalMs = options.intervalMs ?? DEFAULT_AGENT_SYNC_INTERVAL_MS;
    for (const adapter of options.adapters) {
      this.runners.set(
        adapter.agent,
        new SingleAgentSyncRunner(storage, adapter, {
          intervalMs,
          ...(options.onWarning ? { onWarning: options.onWarning } : {}),
          ...(options.onSynced ? { onSynced: options.onSynced } : {}),
        }),
      );
    }
  }

  adapter(agent: KnownAgentId): AgentHistoryAdapter | undefined {
    return this.runners.get(agent)?.adapter;
  }

  adapters(): readonly AgentHistoryAdapter[] {
    return [...this.runners.values()].map((runner) => runner.adapter);
  }

  rootsByAgent(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [agent, runner] of this.runners) {
      out[agent] = [...runner.adapter.roots];
    }
    return out;
  }

  setAgentRoots(agent: KnownAgentId, roots: readonly string[]): boolean {
    const runner = this.runners.get(agent);
    if (!runner?.adapter.setRoots) return false;
    runner.adapter.setRoots(roots);
    return true;
  }

  statusFor(agent: KnownAgentId): AgentSyncState {
    return this.runners.get(agent)?.status() ?? emptySyncState();
  }

  status(): { agents: Record<string, AgentSyncState> } {
    const agents: Record<string, AgentSyncState> = {};
    for (const [agent, runner] of this.runners) {
      agents[agent] = runner.status();
    }
    return { agents };
  }

  start(): void {
    for (const runner of this.runners.values()) runner.start();
  }

  async stop(): Promise<void> {
    await Promise.all([...this.runners.values()].map((runner) => runner.stop()));
  }

  async pause(agent?: KnownAgentId): Promise<void> {
    if (agent) {
      await this.runners.get(agent)?.pause();
      return;
    }
    await Promise.all([...this.runners.values()].map((runner) => runner.pause()));
  }

  resume(agent?: KnownAgentId): void {
    if (agent) {
      this.runners.get(agent)?.resume();
      return;
    }
    for (const runner of this.runners.values()) runner.resume();
  }

  async scanAgent(
    agent: KnownAgentId,
    options: Omit<AgentSyncScanOptions, 'agent'> = {},
  ): Promise<AgentSyncState> {
    const runner = this.runners.get(agent);
    if (!runner) return emptySyncState();
    return runner.scan(options);
  }

  async scan(options: AgentSyncScanOptions = {}): Promise<Record<string, AgentSyncState>> {
    if (options.agent) {
      const { agent, ...rest } = options;
      return { [agent]: await this.scanAgent(agent, rest) };
    }
    const entries = await Promise.all(
      [...this.runners.entries()].map(async ([agent, runner]) => {
        const state = await runner.scan({
          ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
          ...(options.force !== undefined ? { force: options.force } : {}),
        });
        return [agent, state] as const;
      }),
    );
    return Object.fromEntries(entries);
  }
}
