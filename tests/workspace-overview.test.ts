import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { noWorkspaceFilter } from '../src/home-index.ts';
import { runRead } from '../src/read-deadline.ts';
import { createLoomServer } from '../src/server.ts';

test('scoped home overview reads clone costs from a read-only database connection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-home-clone-readonly-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  try {
    await store.waitUntilReady();
    const parentPath = join(dir, 'parent.jsonl');
    const childPath = join(dir, 'child.jsonl');
    const message = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    for (const [id, sourcePath, sessionId, parent] of [
      ['clone-parent', parentPath, 'clone-parent-session', undefined],
      ['clone-child', childPath, 'clone-child-session', parentPath],
    ] as const) {
      await store.putPiSource({
        id,
        sessionId,
        path: sourcePath,
        root: dir,
        identity: id,
        status: 'available',
      });
      await store.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        checkpoint: {
          hash: id,
          header: {
            type: 'session',
            id,
            version: 3,
            cwd: '/work/clone-fast',
            ...(parent ? { parentSession: parent } : {}),
          },
        },
        entries: [
          {
            id: 'shared',
            parentId: null,
            type: 'message',
            timestamp: '2026-11-01T00:00:00Z',
            offset: 0,
            raw: message,
          },
        ],
      });
    }

    const snapshot = await runRead(AbortSignal.timeout(5000), () =>
      store.homeOverviewSnapshot('/work/clone-fast'),
    );
    assert.equal(snapshot.stale, false);
    assert.ok(snapshot.totals);
    assert.equal(snapshot.totals.length, 2);
    assert.ok(snapshot.totals.every((total) => total.cwd === '/work/clone-fast'));
    assert.equal(
      snapshot.totals.reduce((sum, total) => sum + total.count, 0),
      1,
      'shared clone history must be counted once',
    );

    using check = new DatabaseSync(path, { readOnly: true });
    const cache = check
      .prepare("SELECT COUNT(*) AS count FROM session_cost_totals WHERE scope = 'clones:group'")
      .get() as { count: number };
    assert.equal(cache.count, 0, 'read-only overview must not persist the clone cache');

    await store.listSessionCostTotals();
    const afterSnapshot = await runRead(AbortSignal.timeout(5000), () =>
      store.homeOverviewSnapshot('/work/clone-fast'),
    );
    assert.equal(afterSnapshot.stale, false, 'clone workspace stays fresh after full snapshot');
    assert.ok(afterSnapshot.totals);
    assert.equal(afterSnapshot.totals.length, 2);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('scoped no-workspace overview keeps purged costs with a non-empty key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-home-no-workspace-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  try {
    await store.waitUntilReady();
    const writer = new DatabaseSync(path);
    writer
      .prepare(
        `INSERT INTO deleted_session_costs(key,session_id,source_id,summary,deleted_at,coverage)
         VALUES(?,?,?,?,?,?)`,
      )
      .run(
        'session:purged-with-key',
        'purged-session',
        null,
        JSON.stringify({
          amount: 12.5,
          covered: 1,
          count: 1,
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          cachedTokens: 0,
          pairedInputTokens: 0,
          inputCount: 1,
          outputCount: 1,
          totalCount: 1,
          cachedCount: 0,
          modelUsage: [],
        }),
        '2026-11-01T00:00:00Z',
        null,
      );
    writer.close();

    const snapshot = await runRead(AbortSignal.timeout(5000), () =>
      store.homeOverviewSnapshot(noWorkspaceFilter),
    );
    assert.equal(snapshot.stale, false);
    assert.ok(snapshot.totals);
    assert.equal(snapshot.totals.length, 1);
    assert.equal(snapshot.totals[0]?.amount, 12.5);
    assert.equal(snapshot.totals[0]?.count, 1);
    assert.equal(snapshot.totals[0]?.cwd ?? null, null);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('scoped workspace overview recomputes costs after same-session requests', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-home-stale-cache-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  try {
    await store.waitUntilReady();
    const cwd = '/work/stale-cache';
    const sessionId = 'stale-workspace-session';
    const addRequest = async (id: string, createdAt: string, totalTokens: number) => {
      await store.create({
        id,
        sessionId,
        createdAt,
        summary: { cwd },
        request: { model: 'gpt-4o', messages: [{ role: 'user', content: id }] },
      });
      const usage = {
        prompt_tokens: totalTokens,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      };
      await store.complete(id, {
        status: 'complete',
        response: { model: 'gpt-4o', usage },
        summary: { cwd, responseModel: 'gpt-4o', usage },
        rawResponse: '',
      });
    };
    await addRequest('stale-1', '2026-11-01T00:00:00Z', 100_000);
    await store.refreshHomeSessions([sessionId]);
    const initial = await store.listSessionCostTotals();
    assert.equal(
      initial.reduce((sum, total) => sum + total.totalTokens, 0),
      100_000,
      'real overview generation should include the first request',
    );
    {
      using check = new DatabaseSync(path, { readOnly: true });
      const cached = check
        .prepare('SELECT COUNT(*) AS count FROM session_cost_totals WHERE scope = ?')
        .get(`session:${sessionId}`) as { count: number };
      assert.equal(cached.count, 1, 'overview generation should cache the session total');
    }

    await addRequest('stale-2', '2026-11-01T00:01:00Z', 200_000);

    const snapshot = await runRead(AbortSignal.timeout(5000), () =>
      store.homeOverviewSnapshot(cwd),
    );
    assert.equal(snapshot.stale, false);
    assert.ok(snapshot.totals);
    assert.equal(snapshot.totals.length, 1);
    assert.equal(snapshot.totals[0]?.cwd, cwd);
    assert.equal(
      snapshot.totals[0]?.totalTokens,
      300_000,
      'workspace overview must recompute instead of serving stale cached totals',
    );

    // A malformed cached total row must not crash workspace overview lookup.
    await store.listSessionCostTotals();
    {
      using writer = new DatabaseSync(path);
      writer.exec('PRAGMA busy_timeout = 5000');
      writer
        .prepare('UPDATE session_cost_totals SET summary = ? WHERE scope = ?')
        .run('{corrupt-json', `session:${sessionId}`);
      writer.prepare("DELETE FROM session_cost_totals WHERE scope = 'overview:snapshot'").run();
    }
    const recovered = await runRead(AbortSignal.timeout(5000), () =>
      store.homeOverviewSnapshot(cwd),
    );
    assert.ok(recovered.totals);
    assert.equal(recovered.totals.length, 1);
    assert.equal(recovered.totals[0]?.totalTokens, 300_000);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('homeOverviewSnapshot and /api/home/overview filter totals by agent and combined cwd+agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-agent-overview-'));
  const store = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({
    storage: store,
    dataDir: dir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    codexRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
  });
  let baseUrl = '';
  try {
    await new Promise<void>((resolve) => {
      loom.listen(0, '127.0.0.1', () => {
        const address = loom.address();
        assert.ok(address && typeof address === 'object');
        baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });

    const addSessionRequest = async (
      id: string,
      sessionId: string,
      cwd: string | null,
      client: 'hermes' | 'codex' | undefined,
      tokens: number,
    ) => {
      const usage = {
        prompt_tokens: Math.round(tokens * 0.8),
        completion_tokens: Math.round(tokens * 0.2),
        total_tokens: tokens,
      };
      await store.create({
        id,
        sessionId,
        createdAt: '2026-12-29T10:00:00Z',
        summary: {
          ...(cwd ? { cwd } : {}),
          ...(client ? { client } : {}),
          model: 'gpt-4o',
        },
        request: { model: 'gpt-4o', messages: [{ role: 'user', content: id }] },
      });
      await store.complete(id, {
        status: 'complete',
        response: { model: 'gpt-4o', usage },
        summary: {
          ...(cwd ? { cwd } : {}),
          ...(client ? { client } : {}),
          responseModel: 'gpt-4o',
          usage,
        },
        rawResponse: '',
      });
    };

    await addSessionRequest('r-hermes-a', 'sess-hermes-a', '/work/alpha', 'hermes', 100_000);
    await addSessionRequest('r-hermes-b', 'sess-hermes-b', '/work/beta', 'hermes', 200_000);
    await addSessionRequest('r-codex-a', 'sess-codex-a', '/work/alpha', 'codex', 50_000);
    await addSessionRequest('r-proxy-a', 'sess-proxy-a', '/work/alpha', undefined, 25_000);
    await store.refreshHomeSessions([
      'sess-hermes-a',
      'sess-hermes-b',
      'sess-codex-a',
      'sess-proxy-a',
    ]);

    const sumTokens = (totals: Array<{ totalTokens?: number }> | null) =>
      (totals ?? []).reduce((sum, item) => sum + (item.totalTokens ?? 0), 0);

    // 1. Fast indexed path (before overview:snapshot exists)
    const indexedHermes = await store.homeOverviewSnapshot(undefined, 'hermes');
    assert.equal(sumTokens(indexedHermes.totals), 300_000);
    assert.equal(indexedHermes.totals?.length, 2);

    const indexedCodexAlpha = await store.homeOverviewSnapshot('/work/alpha', 'codex');
    assert.equal(sumTokens(indexedCodexAlpha.totals), 50_000);
    assert.equal(indexedCodexAlpha.totals?.length, 1);

    const indexedProxy = await store.homeOverviewSnapshot(undefined, 'proxy');
    assert.equal(sumTokens(indexedProxy.totals), 25_000);

    // 2. Cached overview:snapshot fast path (after listSessionCostTotals)
    const fullTotals = await store.listSessionCostTotals();
    assert.equal(sumTokens(fullTotals), 375_000);
    assert.equal(
      fullTotals.every((item) => typeof item.agent === 'string' && item.agent.length > 0),
      true,
    );

    const httpHermes = (await (
      await fetch(`${baseUrl}/api/home/overview?agent=hermes`)
    ).json()) as { totals: Array<{ totalTokens?: number; agent?: string }>; agent?: string };
    assert.equal(httpHermes.agent, 'hermes');
    assert.equal(sumTokens(httpHermes.totals), 300_000);

    const httpHermesAlpha = (await (
      await fetch(
        `${baseUrl}/api/home/overview?cwd=${encodeURIComponent('/work/alpha')}&agent=hermes`,
      )
    ).json()) as {
      totals: Array<{ totalTokens?: number; agent?: string; cwd?: string | null }>;
      cwd?: string;
      agent?: string;
    };
    assert.equal(httpHermesAlpha.cwd, '/work/alpha');
    assert.equal(httpHermesAlpha.agent, 'hermes');
    assert.equal(sumTokens(httpHermesAlpha.totals), 100_000);

    const invalidRes = await fetch(`${baseUrl}/api/home/overview?agent=not-an-agent`);
    assert.equal(invalidRes.status, 400);
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      loom.close((error) => (error ? reject(error) : resolve())),
    );
    await loom.shutdown();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
