import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type {
  AgentArtifact,
  AgentHistoryAdapter,
  CanonicalSession,
  CanonicalTurn,
} from '../src/agent-history.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import { Storage } from '../src/storage.ts';
import { jsonHash } from '../src/storage-codec.ts';

function makeTurn(
  sessionId: string,
  sourceId: string,
  index: number,
  createdAt: string,
): CanonicalTurn {
  const request = {
    model: 'gpt-5',
    messages: [{ role: 'user', content: `Prompt ${index}` }],
  };
  return {
    id: `hermes:${sourceId}:t${index}`,
    agent: 'hermes' as const,
    sourceId,
    sessionId,
    seq: index,
    turn: index,
    step: 0,
    createdAt,
    status: 'complete' as const,
    contentHash: `hash-${sessionId}-${index}`,
    unitHashes: {
      messages: request.messages.map((message) => jsonHash(JSON.stringify(message))),
      tools: [],
    },
    request,
    response: {
      model: 'gpt-5',
      responseId: `resp-${sessionId}-${index}`,
      usage: { input: 100, output: 20, total: 120 },
      messages: [{ role: 'assistant', content: `Reply ${index}` }],
      complete: true,
      parseError: false,
      upstreamError: null,
    },
    summary: {
      source: 'hermes-history',
      client: 'hermes',
      model: 'gpt-5',
      responseModel: 'gpt-5',
      provider: 'openai',
      messages: 1,
      tools: 0,
      usage: { input: 100, output: 20, total: 120 },
      responseId: `resp-${sessionId}-${index}`,
      agentHistory: {
        agent: 'hermes',
        sourceId,
        contentHash: `hash-${sessionId}-${index}`,
      },
    },
  };
}

test('records_live_session partial index eliminates full-session scans for live capture checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-live-idx-'));
  try {
    const dbPath = join(dir, 'loom.sqlite');
    const storage = new Storage(dbPath);
    storage.close();

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const planSession = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT 1 FROM records
            WHERE session_id = ?
              AND COALESCE(json_extract(summary, '$.source'), '') NOT LIKE '%-history'
            LIMIT 1`,
        )
        .all('s1') as Array<{ detail?: string }>;
      assert.ok(
        planSession.some((row) => String(row.detail ?? '').includes('records_live_session')),
        `expected records_live_session index in plan: ${JSON.stringify(planSession)}`,
      );

      const planUnassigned = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT 1 FROM records
            WHERE session_id GLOB 'unassigned-*'
              AND COALESCE(json_extract(summary, '$.source'), '') NOT LIKE '%-history'
            LIMIT 1`,
        )
        .all() as Array<{ detail?: string }>;
      assert.ok(
        planUnassigned.some((row) => String(row.detail ?? '').includes('records_live_session')),
        `expected records_live_session index for unassigned lookup: ${JSON.stringify(planUnassigned)}`,
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importAgentRequests batch cache preserves live capture dedup and unassigned reconciliation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-agent-batch-'));
  try {
    const storage = new Storage(join(dir, 'loom.sqlite'));
    try {
      storage.upsertAgentSource({
        id: 'hermes_s1',
        agent: 'hermes',
        sessionId: 'sess-1',
        path: '/tmp/state.db',
        dir: '/tmp',
        root: '/tmp',
        backend: 'sqlite',
        artifactKind: 'file',
        identity: 'id-1',
        size: 100,
        mtimeMs: 1000,
        cwd: '/tmp/work',
        sessionName: 'Test Session',
        firstUser: 'Hello',
        origin: null,
        parentSession: null,
        lastModel: 'gpt-5',
        lastProvider: 'openai',
        updatedAt: '2026-12-29T08:00:00.000Z',
        replies: 3,
        inputTokens: 300,
        outputTokens: 60,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 360,
        truncated: false,
        warnings: [],
      });

      // Turn 1: live capture already in sess-1
      storage.create({
        id: 'live-1',
        sessionId: 'sess-1',
        branchId: null,
        createdAt: '2026-12-29T08:00:00.000Z',
        summary: {
          client: 'hermes',
          model: 'gpt-5',
          responseModel: 'gpt-5',
          responseId: 'resp-sess-1-1',
          usage: { input: 100, output: 20, total: 120 },
        },
        request: { model: 'gpt-5', messages: [{ role: 'user', content: 'Prompt 1' }] },
      });
      storage.complete('live-1', {
        status: 'complete',
        error: null,
        summary: {
          client: 'hermes',
          model: 'gpt-5',
          responseModel: 'gpt-5',
          responseId: 'resp-sess-1-1',
          usage: { input: 100, output: 20, total: 120 },
        },
        response: {
          provider: 'openai',
          protocol: 'chat',
          model: 'gpt-5',
          responseId: 'resp-sess-1-1',
          usage: { input: 100, output: 20, total: 120 },
          messages: [{ role: 'assistant', content: 'Reply 1' }],
          finishReason: 'stop',
          upstreamError: null,
        },
      });

      // Turn 2: unassigned live proxy capture that should reconcile into sess-1
      storage.create({
        id: 'live-unassigned-2',
        sessionId: 'unassigned-abc',
        branchId: null,
        createdAt: '2026-12-29T08:01:00.000Z',
        summary: {
          client: 'hermes',
          model: 'gpt-5',
          responseModel: 'gpt-5',
          responseId: 'resp-sess-1-2',
          usage: { input: 100, output: 20, total: 120 },
        },
        request: { model: 'gpt-5', messages: [{ role: 'user', content: 'Prompt 2' }] },
      });
      storage.complete('live-unassigned-2', {
        status: 'complete',
        error: null,
        summary: {
          client: 'hermes',
          model: 'gpt-5',
          responseModel: 'gpt-5',
          responseId: 'resp-sess-1-2',
          usage: { input: 100, output: 20, total: 120 },
        },
        response: {
          provider: 'openai',
          protocol: 'chat',
          model: 'gpt-5',
          responseId: 'resp-sess-1-2',
          usage: { input: 100, output: 20, total: 120 },
          messages: [{ role: 'assistant', content: 'Reply 2' }],
          finishReason: 'stop',
          upstreamError: null,
        },
      });

      const outcomes = storage.importAgentRequests([
        makeTurn('sess-1', 'hermes_s1', 1, '2026-12-29T08:00:05.000Z'),
        makeTurn('sess-1', 'hermes_s1', 2, '2026-12-29T08:01:05.000Z'),
        makeTurn('sess-1', 'hermes_s1', 3, '2026-12-29T08:02:05.000Z'),
      ]);
      assert.deepEqual(outcomes, ['captured', 'reconciled', 'imported']);
    } finally {
      storage.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentSyncManager syncs newest sessions first, reports total progress, and flushes Home index incrementally', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-fast-sync-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  try {
    const parseOrder: string[] = [];
    let releaseOlderParse!: () => void;
    const olderParseEntered = new Promise<void>((resolve) => {
      // resolved when second (older) artifact starts parsing
      releaseOlderParse = resolve;
    });
    let unblockOlderParse!: () => void;
    const olderParseGate = new Promise<void>((resolve) => {
      unblockOlderParse = resolve;
    });

    const olderArtifact: AgentArtifact = {
      agent: 'hermes',
      sourceId: 'hermes_old',
      backend: 'sqlite',
      artifactKind: 'file',
      root: dir,
      resolvedRoot: dir,
      path: join(dir, 'old.db'),
      dir,
      sessionId: 'sess-old',
      identity: 'old-id',
      size: 100,
      mtimeMs: 1_700_000_000_000,
    };
    const newerArtifact: AgentArtifact = {
      agent: 'hermes',
      sourceId: 'hermes_new',
      backend: 'sqlite',
      artifactKind: 'file',
      root: dir,
      resolvedRoot: dir,
      path: join(dir, 'new.db'),
      dir,
      sessionId: 'sess-new',
      identity: 'new-id',
      size: 100,
      mtimeMs: 1_750_000_000_000,
    };

    const adapter: AgentHistoryAdapter = {
      agent: 'hermes',
      sourceTag: 'hermes-history',
      roots: [dir],
      async discover() {
        // Deliberately return older artifact first to verify newest-first sorting.
        return { artifacts: [olderArtifact, newerArtifact], missingRoots: [] };
      },
      async parse(artifact): Promise<CanonicalSession> {
        parseOrder.push(artifact.sessionId ?? '');
        if (artifact.sessionId === 'sess-old') {
          releaseOlderParse();
          await olderParseGate;
        }
        const updatedAt =
          artifact.sessionId === 'sess-new'
            ? '2026-12-29T09:00:00.000Z'
            : '2026-12-20T09:00:00.000Z';
        return {
          agent: 'hermes',
          sourceId: artifact.sourceId,
          sessionId: artifact.sessionId ?? '',
          path: artifact.path,
          dir: artifact.dir,
          root: artifact.resolvedRoot,
          backend: artifact.backend,
          artifactKind: artifact.artifactKind,
          identity: artifact.identity,
          size: artifact.size,
          mtimeMs: artifact.mtimeMs,
          cwd: '/tmp/workspace',
          sessionName: artifact.sessionId === 'sess-new' ? 'Newest Chat' : 'Older Chat',
          firstUser: artifact.sessionId === 'sess-new' ? 'Newest prompt' : 'Older prompt',
          origin: null,
          parentSession: null,
          lastModel: 'gpt-5',
          lastProvider: 'openai',
          updatedAt,
          replies: 1,
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 120,
          truncated: false,
          warnings: [],
          turns: [makeTurn(artifact.sessionId ?? '', artifact.sourceId, 1, updatedAt)],
        };
      },
    };

    const manager = new AgentSyncManager(storage, { adapters: [adapter], intervalMs: 0 });
    const scanPromise = manager.scanAgent('hermes');

    // Wait until the newest session finished and the older session has started parsing.
    await olderParseEntered;

    assert.deepEqual(parseOrder, ['sess-new', 'sess-old']);
    const liveStatus = manager.statusFor('hermes');
    assert.equal(liveStatus.phase, 'scanning');
    assert.equal(liveStatus.completed, 1);
    assert.equal(liveStatus.total, 2);

    // Without running background warmHomeCache(), the newest session is ALREADY in home_session_rows!
    const midPage = await storage.homeSummaryPage(0, 20);
    assert.equal(midPage.rows.length, 1);
    assert.equal(midPage.rows[0]?.sessionId, 'sess-new');
    assert.equal(midPage.rows[0]?.sessionName, 'Newest Chat');

    unblockOlderParse();
    const finalStatus = await scanPromise;
    assert.equal(finalStatus.phase, 'idle');
    assert.equal(finalStatus.completed, 2);

    const finalPage = await storage.homeSummaryPage(0, 20);
    assert.equal(finalPage.rows.length, 2);
    assert.deepEqual(
      finalPage.rows.map((row) => row.sessionId),
      ['sess-new', 'sess-old'],
    );
    const detailPage = await storage.sessionRecordPage('sess-new');
    assert.equal(detailPage.cwd, '/tmp/workspace');
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
