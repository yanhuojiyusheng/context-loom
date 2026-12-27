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

const ARTIFACT: AgentArtifact = {
  agent: 'claude-code',
  sourceId: 'source-r2-08',
  backend: 'jsonl',
  artifactKind: 'file',
  root: '/tmp/root',
  resolvedRoot: '/tmp/root',
  path: '/tmp/root/session.jsonl',
  dir: '/tmp/root',
  sessionId: 'claude-r2-08-session',
  identity: 'dev:1',
  size: 100,
  mtimeMs: 1000,
};

function turn(index: number): CanonicalTurn {
  return {
    id: `turn-r2-08-${index}`,
    agent: 'claude-code',
    sourceId: ARTIFACT.sourceId,
    sessionId: ARTIFACT.sessionId ?? '',
    seq: index,
    turn: index,
    step: 1,
    createdAt: new Date(2026, 0, 1, 0, 0, index).toISOString(),
    contentHash: `hash-${index}`,
    unitHashes: { messages: [], tools: [] },
    request: { model: 'claude-sonnet-4-5', messages: [] },
    response: {
      messages: [],
      model: 'claude-sonnet-4-5',
      responseId: `resp-${index}`,
      usage: null,
      complete: true,
      parseError: false,
      upstreamError: null,
    },
    status: 'complete',
    summary: {
      source: 'claude-code-history',
      client: 'claude-code',
      responseId: `resp-${index}`,
      responseModel: 'claude-sonnet-4-5',
      usage: null,
    },
  };
}

function session(): CanonicalSession {
  return {
    agent: 'claude-code',
    sourceId: ARTIFACT.sourceId,
    sessionId: ARTIFACT.sessionId ?? '',
    backend: 'jsonl',
    artifactKind: 'file',
    path: ARTIFACT.path,
    dir: ARTIFACT.dir,
    root: ARTIFACT.resolvedRoot,
    identity: ARTIFACT.identity,
    size: ARTIFACT.size,
    mtimeMs: ARTIFACT.mtimeMs,
    cwd: '/tmp',
    sessionName: 'R2-08',
    firstUser: 'hello',
    origin: null,
    parentSession: null,
    lastModel: 'claude-sonnet-4-5',
    lastProvider: 'anthropic',
    updatedAt: new Date(2026, 0, 1, 0, 1).toISOString(),
    replies: 40,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    totalTokens: null,
    truncated: false,
    warnings: [],
    turns: Array.from({ length: 40 }, (_, index) => turn(index)),
  };
}

function sourceRow(
  input: UpsertAgentSourceInput,
  status: AgentSourceRow['status'],
): AgentSourceRow {
  return {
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
    status,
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
  };
}

class FakeStorage {
  readonly sources = new Map<string, AgentSourceRow>();
  readonly imported = new Map<string, CanonicalTurn>();
  private readonly onImport: ((batch: readonly CanonicalTurn[], call: number) => void) | undefined;
  private imports = 0;

  constructor(
    seed: UpsertAgentSourceInput | undefined,
    onImport?: (batch: readonly CanonicalTurn[], call: number) => void,
  ) {
    this.onImport = onImport;
    if (seed) this.sources.set(seed.id, sourceRow(seed, 'missing'));
  }

  async listAgentSources(options?: { agent?: KnownAgentId; includeCleaned?: boolean }) {
    return [...this.sources.values()].filter(
      (row) => !options?.agent || row.agent === options.agent,
    );
  }

  async upsertAgentSource(input: UpsertAgentSourceInput): Promise<'ready' | 'skipped-cleaned'> {
    this.sources.set(input.id, sourceRow(input, 'available'));
    return 'ready';
  }

  async importAgentRequests(batch: readonly CanonicalTurn[]): Promise<AgentImportOutcome[]> {
    this.imports++;
    this.onImport?.(batch, this.imports);
    for (const item of batch) this.imported.set(item.id, item);
    return batch.map(() => 'imported');
  }

  async markAgentSourcesMissing(): Promise<number> {
    return 0;
  }

  async setAgentSyncState(_agent: KnownAgentId, _state: AgentSyncState): Promise<void> {}
}

function adapter(onParse?: () => void): AgentHistoryAdapter {
  return {
    agent: 'claude-code',
    sourceTag: 'claude-code-history',
    roots: ['/tmp/root'],
    async discover() {
      return { artifacts: [ARTIFACT], missingRoots: [] };
    },
    async parse() {
      onParse?.();
      return session();
    },
  };
}

test('R2-08: an interrupted import retries a source that was previously marked missing with the same identity', async () => {
  const seed: UpsertAgentSourceInput = {
    id: ARTIFACT.sourceId,
    agent: 'claude-code',
    sessionId: ARTIFACT.sessionId ?? '',
    path: ARTIFACT.path,
    dir: ARTIFACT.dir,
    root: ARTIFACT.resolvedRoot,
    backend: ARTIFACT.backend,
    artifactKind: ARTIFACT.artifactKind,
    identity: ARTIFACT.identity,
    size: ARTIFACT.size,
    mtimeMs: ARTIFACT.mtimeMs,
    cwd: '/tmp',
    sessionName: 'R2-08',
    firstUser: 'hello',
    origin: null,
    parentSession: null,
    lastModel: 'claude-sonnet-4-5',
    lastProvider: 'anthropic',
    updatedAt: new Date(2026, 0, 1, 0, 1).toISOString(),
    replies: 40,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    totalTokens: null,
    truncated: false,
    warnings: [],
  };
  let stop: Promise<void> | undefined;
  const first = new FakeStorage(seed, (_batch, call) => {
    if (call === 1) stop = manager?.stop();
  });
  let manager: AgentSyncManager | undefined = new AgentSyncManager(
    first as unknown as AsyncStorage,
    { adapters: [adapter()], intervalMs: 0 },
  );

  await manager.scan();
  await stop;
  manager = undefined;
  assert.ok(first.imported.size < 40, `expected partial import, got ${first.imported.size}`);

  let parses = 0;
  const second = new AgentSyncManager(first as unknown as AsyncStorage, {
    adapters: [
      adapter(() => {
        parses++;
      }),
    ],
    intervalMs: 0,
  });
  await second.scan();
  assert.equal(parses, 1);
  assert.equal(first.imported.size, 40);
});
