import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { DetailService } from '../src/detail-service.ts';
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

test('session pages return a cheap unchanged response and a bounded first page', async () => {
  await fixture(async (storage, base) => {
    await add(storage, 'a', 1);
    const newest = await add(storage, 'a', 2);
    const page = await (await fetch(`${base}/api/requests?session=a&view=page&limit=1`)).json();
    assert.equal(page.records.length, 1);
    assert.equal(page.records[0].id, newest);
    assert.equal(page.limited, true);
    assert.equal(page.total, 2);
    const unchanged = await (
      await fetch(`${base}/api/requests?session=a&view=page&limit=0&since=${page.revision}`)
    ).json();
    assert.equal(unchanged.unchanged, true);
    assert.deepEqual(unchanged.records, []);
    await storage.delete(newest);
    const changed = await (
      await fetch(`${base}/api/requests?session=a&view=page&limit=0&since=${page.revision}`)
    ).json();
    assert.notEqual(changed.revision, page.revision);
    assert.equal(changed.records.length, 1);
  });
});

test('leaving a streamed detail cancels its pending token calculation', async () => {
  await fixture(async (storage, base) => {
    const id = await add(storage, 'a', 1);
    const original = DetailService.prototype.recordDetail;
    const cancelled = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<never>();
    void gate.promise.catch(() => {}); // Cleanup is also safe if the HTTP request fails before the job starts.
    DetailService.prototype.recordDetail = () => {
      started.resolve();
      return {
        promise: gate.promise,
        cancel() {
          cancelled.resolve();
          gate.reject(new Error('cancelled by page'));
        },
      };
    };
    try {
      const response = await fetch(`${base}/api/requests/${id}?stream=1`);
      assert.ok(response.body);
      const reader = response.body.getReader();
      await reader.read();
      await started.promise;
      await reader.cancel();
      await Promise.race([
        cancelled.promise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('token job not cancelled')), 1000);
          timer.unref();
        }),
      ]);
    } finally {
      gate.reject(new Error('fixture closed'));
      DetailService.prototype.recordDetail = original;
    }
  });
});

test('streamed detail sends original context before waiting for token estimates', async () => {
  await fixture(async (storage, base) => {
    const id = await add(storage, 'a', 1);
    const original = DetailService.prototype.recordDetail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    DetailService.prototype.recordDetail = () => ({
      promise: gate.then(() => ({
        inferredUserTokens: undefined,
        tokens: {
          backend: null,
          scale: { hidden: null, messages: 1, tools: 1 },
          units: {},
          imageUnits: {},
          unknownImages: [],
          estimated: 0,
        },
      })),
      cancel() {},
    });
    try {
      const response = await fetch(`${base}/api/requests/${id}?stream=1`, {
        signal: AbortSignal.timeout(2000),
      });
      assert.match(response.headers.get('content-type') ?? '', /application\/x-ndjson/);
      assert.ok(response.body);
      const reader = response.body.getReader();
      const first = await reader.read();
      const line = new TextDecoder().decode(first.value).trim().split('\n')[0];
      const event = JSON.parse(line ?? '');
      assert.equal(event.type, 'record');
      assert.equal(event.record.id, id);
      assert.equal(event.record.request.messages[0].content, 'question 1');
      assert.equal(event.record.tokens, undefined);
      release();
      let rest = '';
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        rest += new TextDecoder().decode(part.value);
      }
      assert.equal(JSON.parse(rest.trim()).type, 'metrics');
      assert.equal(JSON.parse(rest.trim()).tokens.estimated, 0);
    } finally {
      release();
      DetailService.prototype.recordDetail = original;
    }
  });
});

test('history churn keeps the previous overview usable and retries with bounded backoff', async () => {
  await fixture(async (storage, base) => {
    await add(storage, 'a', 1);
    const old = await storage.listSessionCostTotals();
    await add(storage, 'a', 2);
    const original = storage.listSessionCostTotals.bind(storage);
    let calls = 0;
    storage.listSessionCostTotals = async () => {
      calls++;
      if (calls <= 2)
        throw Object.assign(new Error('history changed during this calculation'), {
          name: 'SessionCostHistoryChangedError',
        });
      return original();
    };
    await fetch(`${base}/api/home/overview`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (let n = 0; n < 10; n++) {
      const response = await fetch(`${base}/api/home/overview`);
      assert.equal(response.status, 200);
      const snapshot = await response.json();
      assert.deepEqual(snapshot.totals, old);
      assert.equal(snapshot.stale, true);
      assert.equal(snapshot.error, null, 'history changes are pending work, not user errors');
    }
    assert.equal(calls, 1, 'page polling must not bypass the retry cooldown');
    const direct = await fetch(`${base}/api/cost-totals`);
    assert.equal(direct.status, 200);
    assert.deepEqual(await direct.json(), old);
    assert.equal(calls, 1, 'explicit reads also respect history-change backoff');
    let snapshot: { totals?: { count: number }[]; stale: boolean; error: string | null };
    const until = Date.now() + 6500;
    do {
      await new Promise((resolve) => setTimeout(resolve, 50));
      snapshot = await fetch(`${base}/api/home/overview`).then((res) => res.json());
    } while ((snapshot.totals?.[0]?.count !== 2 || snapshot.stale) && Date.now() < until);
    assert.equal(snapshot.totals?.[0]?.count, 2);
    assert.equal(snapshot.error, null);
    assert.equal(snapshot.stale, false);
    assert.equal(calls, 3);
    const status = await fetch(`${base}/api/status`).then((res) => res.json());
    assert(!status.warnings.some((warning: string) => warning.includes('history changed')));
  });
});

test('a real overview calculation failure preserves the snapshot and its error', async () => {
  await fixture(async (storage, base) => {
    await add(storage, 'a', 1);
    const old = await storage.listSessionCostTotals();
    storage.listSessionCostTotals = async () => {
      throw new Error('synthetic unreadable cost data');
    };
    await fetch(`${base}/api/home/overview`);
    const response = await fetch(`${base}/api/home/overview`);
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    assert.deepEqual(snapshot.totals, old);
    assert.equal(snapshot.stale, true);
    assert.match(snapshot.error, /synthetic unreadable cost data/);
  });
});
