import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

async function fixture(run: (storage: AsyncStorage, base: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-home-perf-api-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await run(storage, `http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}
async function add(storage: AsyncStorage, session: string, n: number) {
  const id = randomUUID();
  await storage.create({
    id,
    sessionId: session,
    createdAt: `2026-11-14T00:00:${String(n).padStart(2, '0')}Z`,
    request: { messages: [{ role: 'user', content: `question ${n}` }] },
    summary: { firstUser: 'Title' },
  });
  await storage.complete(id, {
    status: 'complete',
    rawResponse: 'raw',
    response: { model: 'test', messages: [{ role: 'assistant', content: 'reply' }], usage: null },
    summary: { responseModel: 'test', complete: true },
  });
  return id;
}

test('compact home pages return ranked session rows without fetching every request', async () => {
  await fixture(async (storage, base) => {
    await add(storage, 'a', 1);
    await add(storage, 'a', 2);
    await add(storage, 'b', 3);
    await storage.homeSummaryPage(0, 20);
    while ((await storage.refreshHomeCache(10)).pending) {}
    storage.list = async () => {
      throw new Error('compact route loaded whole request lists');
    };
    const response = await fetch(`${base}/api/home/sessions?format=summary&sort=requests&dir=desc`);
    assert.equal(response.status, 200);
    const page = await response.json();
    assert.equal(page.total, 2);
    assert.equal(page.rows[0].sessionId, 'a');
    assert.equal(page.rows[0].requests, 2);
    assert.equal(page.records, undefined);
    assert.ok(page.generatedAt);
    assert.ok(JSON.stringify(page).length < 10000);
  });
});

test('home overview returns the persisted snapshot while a refresh is blocked', async () => {
  await fixture(async (storage, base) => {
    await add(storage, 'a', 1);
    const old = await storage.listSessionCostTotals();
    await add(storage, 'a', 2);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = storage.listSessionCostTotals.bind(storage);
    let calls = 0;
    storage.listSessionCostTotals = async () => {
      calls++;
      await gate;
      return original();
    };
    try {
      const response = await fetch(`${base}/api/home/overview`, {
        signal: AbortSignal.timeout(1000),
      });
      assert.equal(response.status, 200);
      const snapshot = await response.json();
      assert.deepEqual(snapshot.totals, old);
      assert.equal(snapshot.stale, true);
      assert.ok(snapshot.generatedAt);
      assert.equal(snapshot.refreshing, true);
      const again = await (await fetch(`${base}/api/home/overview`)).json();
      assert.deepEqual(again.totals, old);
      assert.equal(calls, 1);
    } finally {
      release();
    }
  });
});

test('home overview serves its saved mirror without queueing behind a busy refresh', async () => {
  await fixture(async (storage, base) => {
    await add(storage, 'a', 1);
    const old = await storage.listSessionCostTotals();
    await add(storage, 'a', 2);
    const readGate = Promise.withResolvers<void>();
    const refreshGate = Promise.withResolvers<void>();
    const published = Promise.withResolvers<void>();
    const originalRead = storage.homeOverviewSnapshot.bind(storage);
    const originalRefresh = storage.listSessionCostTotals.bind(storage);
    let reads = 0;
    storage.homeOverviewSnapshot = async () => {
      if (++reads > 1) await readGate.promise;
      const snapshot = await originalRead();
      if (reads > 1) published.resolve();
      return snapshot;
    };
    storage.listSessionCostTotals = async () => {
      await refreshGate.promise;
      return originalRefresh();
    };
    try {
      const first = await (await fetch(`${base}/api/home/overview`)).json();
      assert.deepEqual(first.totals, old);
      const response = await fetch(`${base}/api/home/overview`, {
        signal: AbortSignal.timeout(500),
      });
      const next = await response.json();
      assert.deepEqual(next.totals, old);
      assert.equal(next.generatedAt, first.generatedAt);
      assert.equal(next.refreshing, true);
      assert.equal(reads, 1, 'a busy worker must not be needed to show the saved snapshot');
      readGate.resolve();
      refreshGate.resolve();
      await Promise.race([
        published.promise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('new snapshot was not published')), 2000);
          timer.unref();
        }),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const fresh = await (await fetch(`${base}/api/home/overview`)).json();
      assert.equal(fresh.totals[0].count, 2);
      assert.equal(reads, 2, 'one successful refresh replaces the mirror');
    } finally {
      readGate.resolve();
      refreshGate.resolve();
    }
  });
});
