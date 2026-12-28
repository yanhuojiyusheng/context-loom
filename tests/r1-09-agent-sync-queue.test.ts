import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  AgentArtifact,
  AgentHistoryAdapter,
  CanonicalSession,
  CanonicalTurn,
} from '../src/agent-history.ts';
import type { KnownAgentId } from '../src/agent-registry.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import type { AsyncStorage } from '../src/async-storage.ts';
import type {
  AgentImportOutcome,
  AgentSourceRow,
  AgentSyncState,
  UpsertAgentSourceInput,
} from '../src/storage-agents.ts';

function artifact(sessionId: string): AgentArtifact {
  return {
    agent: 'claude-code',
    sourceId: `source-${sessionId}`,
    backend: 'jsonl',
    artifactKind: 'file',
    root: '/tmp/root',
    resolvedRoot: '/tmp/root',
    path: `/tmp/root/${sessionId}.jsonl`,
    dir: '/tmp/root',
    sessionId,
    identity: `dev:${sessionId}`,
    size: 100,
    mtimeMs: 1000,
  };
}

function turn(sessionId: string): CanonicalTurn {
  return {
    id: `turn-${sessionId}`,
    agent: 'claude-code',
    sourceId: `source-${sessionId}`,
    sessionId,
    seq: 0,
    turn: 0,
    step: 1,
    createdAt: new Date(2026, 0, 1, 0, 0, 0).toISOString(),
    contentHash: `hash-${sessionId}`,
    unitHashes: { messages: [], tools: [] },
    request: { model: 'claude-sonnet-4-5', messages: [] },
    response: {
      messages: [],
      model: 'claude-sonnet-4-5',
      responseId: `resp-${sessionId}`,
      usage: null,
      complete: true,
      parseError: false,
      upstreamError: null,
    },
    status: 'complete',
    summary: {
      source: 'claude-code-history',
      client: 'claude-code',
      responseId: `resp-${sessionId}`,
      responseModel: 'claude-sonnet-4-5',
      usage: null,
    },
  };
}

function sessionFor(sessionId: string): CanonicalSession {
  const item = artifact(sessionId);
  return {
    agent: 'claude-code',
    sourceId: item.sourceId,
    sessionId,
    backend: 'jsonl',
    artifactKind: 'file',
    path: item.path,
    dir: item.dir,
    root: item.resolvedRoot,
    identity: item.identity,
    size: item.size,
    mtimeMs: item.mtimeMs,
    cwd: '/tmp',
    sessionName: sessionId,
    firstUser: 'hello',
    origin: null,
    parentSession: null,
    lastModel: 'claude-sonnet-4-5',
    lastProvider: 'anthropic',
    updatedAt: new Date(2026, 0, 1, 0, 1).toISOString(),
    replies: 1,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    totalTokens: null,
    truncated: false,
    warnings: [],
    turns: [turn(sessionId)],
  };
}

const ARTIFACTS = [artifact('session-a'), artifact('session-b'), artifact('session-c')];

class FakeStorage {
  readonly sources = new Map<string, AgentSourceRow>();
  readonly imported = new Map<string, CanonicalTurn>();
  onBlocked: (() => void) | undefined;
  onTargetedBlocked: ((sessionId: string) => void) | undefined;
  blockedSessions = new Set<string>(['session-c']);
  private readonly gates = new Map<string, { promise: Promise<void>; release: () => void }>();

  private gateFor(sessionId: string): Promise<void> {
    let gate = this.gates.get(sessionId);
    if (!gate) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      gate = { promise, release };
      this.gates.set(sessionId, gate);
    }
    return gate.promise;
  }

  release(sessionId = 'session-c'): void {
    this.gates.get(sessionId)?.release();
  }

  async listAgentSources() {
    return [...this.sources.values()];
  }

  async upsertAgentSource(input: UpsertAgentSourceInput): Promise<'ready' | 'skipped-cleaned'> {
    this.sources.set(input.id, {
      id: input.id,
      agent: input.agent,
      sessionId: input.sessionId,
      path: input.path,
      dir: input.dir,
      root: input.root,
      backend: input.backend,
      artifactKind: input.artifactKind,
      identity: input.identity,
      size: input.size,
      mtimeMs: input.mtimeMs,
      status: 'available',
      cwd: input.cwd,
      sessionName: input.sessionName,
      firstUser: input.firstUser,
      origin: input.origin,
      parentSession: input.parentSession,
      lastModel: input.lastModel,
      lastProvider: input.lastProvider,
      updatedAt: input.updatedAt,
      replies: input.replies,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cacheReadTokens: input.cacheReadTokens,
      cacheWriteTokens: input.cacheWriteTokens,
      totalTokens: input.totalTokens,
      truncated: input.truncated,
      warnings: input.warnings,
    });
    return 'ready';
  }

  async importAgentRequests(batch: readonly CanonicalTurn[]): Promise<AgentImportOutcome[]> {
    for (const item of batch) {
      const sessionId = item.sessionId;
      if (!this.blockedSessions.has(sessionId)) continue;
      const gate = this.gateFor(sessionId);
      if (sessionId === 'session-c') {
        this.onBlocked?.();
      } else {
        this.onTargetedBlocked?.(sessionId);
      }
      await gate;
    }
    for (const item of batch) this.imported.set(item.id, item);
    return batch.map(() => 'imported');
  }

  async markAgentSourcesMissing(): Promise<number> {
    return 0;
  }

  async setAgentSyncState(_agent: KnownAgentId, _state: AgentSyncState): Promise<void> {}
}

test('R1-09: concurrent targeted scans with different sessionIds are all scanned', async () => {
  const storage = new FakeStorage();
  const parses: string[] = [];
  const adapters: AgentHistoryAdapter[] = [
    {
      agent: 'claude-code',
      sourceTag: 'claude-code-history',
      roots: ['/tmp/root'],
      async discover() {
        return { artifacts: ARTIFACTS, missingRoots: [] };
      },
      async parse(item) {
        parses.push(item.sessionId ?? '');
        return sessionFor(item.sessionId ?? '');
      },
    },
  ];
  const manager = new AgentSyncManager(storage as unknown as AsyncStorage, {
    adapters,
    intervalMs: 0,
  });
  let queuedA: Promise<AgentSyncState> | undefined;
  let queuedB: Promise<AgentSyncState> | undefined;
  storage.onBlocked = () => {
    if (queuedA) return;
    // Queue both targeted scans while the first scan is still in flight.
    queuedA = manager.scanAgent('claude-code', { sessionId: 'session-a' });
    queuedB = manager.scanAgent('claude-code', { sessionId: 'session-b' });
    storage.release();
  };

  await manager.scanAgent('claude-code', { sessionId: 'session-c' });
  const [resultA, resultB] = await Promise.all([queuedA, queuedB]);

  assert.equal(resultA?.failed, 0);
  assert.equal(resultB?.failed, 0);
  assert.ok(parses.includes('session-a'), `session-a not scanned: ${parses.join(',')}`);
  assert.ok(parses.includes('session-b'), `session-b not scanned: ${parses.join(',')}`);
  assert.ok(storage.imported.has('turn-session-a'));
  assert.ok(storage.imported.has('turn-session-b'));
});

test('R1-09: paused queue drains targeted scan ahead of blocked full scan', async () => {
  const storage = new FakeStorage();
  const parses: string[] = [];
  const adapters: AgentHistoryAdapter[] = [
    {
      agent: 'claude-code',
      sourceTag: 'claude-code-history',
      roots: ['/tmp/root'],
      async discover() {
        return { artifacts: ARTIFACTS, missingRoots: [] };
      },
      async parse(item) {
        parses.push(item.sessionId ?? '');
        return sessionFor(item.sessionId ?? '');
      },
    },
  ];
  const manager = new AgentSyncManager(storage as unknown as AsyncStorage, {
    adapters,
    intervalMs: 0,
  });
  await manager.pause('claude-code');

  let queuedFull: Promise<AgentSyncState> | undefined;
  let queuedTargeted: Promise<AgentSyncState> | undefined;
  let blockedOnce = false;
  let parsesAtResume: string[] = [];
  const resumeGate = new Promise<void>((resolve) => {
    setImmediate(() => {
      parsesAtResume = [...parses];
      manager.resume('claude-code');
      resolve();
    });
  });
  storage.onBlocked = () => {
    if (blockedOnce) return;
    blockedOnce = true;
    // Full scan is queued first, then the targeted scan recovery awaits lands behind it.
    queuedFull = manager.scanAgent('claude-code');
    queuedTargeted = manager.scanAgent('claude-code', { sessionId: 'session-a' });
    storage.release();
  };

  await manager.scanAgent('claude-code', { sessionId: 'session-c' });
  await resumeGate;
  const [targeted, full] = await Promise.all([queuedTargeted, queuedFull]);
  assert.equal(targeted?.failed, 0);
  assert.equal(full?.failed, 0);
  // The targeted scan ran while still paused, ahead of the blocked full scan.
  assert.ok(
    parsesAtResume.includes('session-a'),
    `targeted scan did not run before resume: ${parsesAtResume.join(',')}`,
  );
  assert.ok(
    !parsesAtResume.includes('session-b'),
    `full scan ran before resume: ${parsesAtResume.join(',')}`,
  );
  assert.ok(storage.imported.has('turn-session-a'));
  assert.ok(storage.imported.has('turn-session-b'));
});

test('R1-09: pause waits for a targeted scan that starts while pausing', async () => {
  const storage = new FakeStorage();
  storage.blockedSessions.add('session-a');
  const parses: string[] = [];
  const adapters: AgentHistoryAdapter[] = [
    {
      agent: 'claude-code',
      sourceTag: 'claude-code-history',
      roots: ['/tmp/root'],
      async discover() {
        return { artifacts: ARTIFACTS, missingRoots: [] };
      },
      async parse(item) {
        parses.push(item.sessionId ?? '');
        return sessionFor(item.sessionId ?? '');
      },
    },
  ];
  const manager = new AgentSyncManager(storage as unknown as AsyncStorage, {
    adapters,
    intervalMs: 0,
  });

  let queuedFull: Promise<AgentSyncState> | undefined;
  let queuedTargeted: Promise<AgentSyncState> | undefined;
  let pauseSettled = false;
  let pausePromise: Promise<void> | undefined;
  let targetedStartedResolve!: () => void;
  const targetedStarted = new Promise<void>((resolve) => {
    targetedStartedResolve = resolve;
  });
  let targetedGated = false;

  storage.onBlocked = () => {
    // Queue a full scan first, then the targeted scan that will start while paused.
    queuedFull = manager.scanAgent('claude-code');
    queuedTargeted = manager.scanAgent('claude-code', { sessionId: 'session-a' });
    pausePromise = manager.pause('claude-code').then(() => {
      pauseSettled = true;
    });
    storage.release();
  };
  storage.onTargetedBlocked = (sessionId) => {
    if (sessionId === 'session-a' && !targetedGated) {
      targetedGated = true;
      targetedStartedResolve();
    }
  };

  await manager.scanAgent('claude-code', { sessionId: 'session-c' });
  await targetedStarted;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(pauseSettled, false, 'pause() resolved while the targeted scan was still running');

  storage.release('session-a');
  await pausePromise;
  assert.equal(pauseSettled, true);
  assert.ok(!parses.includes('session-b'), `full scan ran while paused: ${parses.join(',')}`);
  assert.ok(!storage.imported.has('turn-session-b'));

  manager.resume('claude-code');
  const [targeted, full] = await Promise.all([queuedTargeted, queuedFull]);
  assert.equal(targeted?.failed, 0);
  assert.equal(full?.failed, 0);
  assert.ok(storage.imported.has('turn-session-a'));
  assert.ok(storage.imported.has('turn-session-b'));
});
