import { realpath } from 'node:fs/promises';
import type { AgentHistoryAdapter } from './agent-history.ts';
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
    this.state = { phase: 'scanning', completed: 0, failed: 0, error: null, failures: [] };

    try {
      const { artifacts, missingRoots } = await this.adapter.discover();
      const missingRootSet = new Set(missingRoots);
      const scannedRoots = this.adapter.roots.filter((r) => !missingRootSet.has(r));

      const existingSources = await this.storage.listAgentSources({
        agent,
        includeCleaned: true,
      });
      const existingById = new Map<string, AgentSourceRow>(
        existingSources.map((row) => [row.id, row]),
      );

      let changed = false;
      const seenSourceIds: string[] = [];
      const seenResolvedRoots = new Set<string>();

      for (const artifact of artifacts) {
        if (this.stopped) break;
        seenResolvedRoots.add(artifact.resolvedRoot);
        const sourceId = artifact.sourceId;
        seenSourceIds.push(sourceId);

        const existing = existingById.get(sourceId);
        if (options.sessionId) {
          const knownSessionId = artifact.sessionId ?? existing?.sessionId;
          if (knownSessionId && knownSessionId !== options.sessionId) continue;
        }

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
          const session = await this.adapter.parse(artifact);
          if (!session) continue;
          if (options.sessionId && session.sessionId !== options.sessionId) continue;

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
            truncated: session.truncated,
            warnings: session.warnings,
          };
          const sourceStatus = await this.storage.upsertAgentSource(sourceInput);

          if (sourceStatus === 'skipped-cleaned') {
            completed++;
            continue;
          }

          changed = true;
          let importComplete = false;
          try {
            for (let i = 0; i < session.turns.length; i += AGENT_IMPORT_BATCH_SIZE) {
              if (this.stopped) break;
              const batch = session.turns.slice(i, i + AGENT_IMPORT_BATCH_SIZE);
              await this.storage.importAgentRequests(batch);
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

          completed++;
          this.state = {
            phase: 'scanning',
            completed,
            failed,
            error: failures[0]?.error ?? null,
            failures: [...failures],
          };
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
        ];
        if (!this.stopped && rootsToCheck.length > 0) {
          const marked = await this.storage.markAgentSourcesMissing(
            agent,
            seenSourceIds,
            rootsToCheck,
          );
          if (marked > 0) changed = true;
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
