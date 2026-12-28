import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createPiProxyExtension,
  type PiExtensionApi,
  type PiExtensionContext,
} from '../extensions/pi.ts';
import { setDynamicPriceCatalog } from '../src/cost.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

async function listen(server: ReturnType<typeof createLoomServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

test('POST /api/pi/model-prices dynamically prices new models, persists across restart, and Pi jsonl usage.cost falls back cleanly', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-prices-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  // 1) Pi .jsonl session with an unlisted model carrying Pi-recorded usage.cost
  await writeFile(
    join(repoDir, 'recorded-cost.jsonl'),
    `${[
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'pi-recorded-sess',
        timestamp: '2026-12-23T01:00:00.000Z',
        cwd: process.cwd(),
      }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-23T01:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Test pi recorded cost' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-12-23T01:00:02.000Z',
        message: {
          role: 'assistant',
          provider: 'unlisted-vendor',
          model: 'unlisted-model-alpha',
          timestamp: Date.parse('2026-12-23T01:00:02.000Z'),
          content: [{ type: 'text', text: 'ok' }],
          usage: {
            input: 1000,
            output: 500,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1500,
            cost: { input: 0.012, output: 0.03, cacheRead: 0, cacheWrite: 0, total: 0.042 },
          },
        },
      }),
    ].join('\n')}\n`,
  );

  // 2) Seed one Loom proxy capture using a future model not in built-in prices.json
  const seed = new Storage(join(dataDir, 'loom.sqlite'));
  seed.create({
    id: 'req-future-1',
    sessionId: 'proxy-future-sess',
    createdAt: '2026-12-23T02:00:00.000Z',
    request: {
      protocol: 'openai',
      endpoint: '/v1/chat/completions',
      method: 'POST',
      url: 'https://example.test/v1/chat/completions',
      headers: {},
      body: {
        model: 'custom-vendor/future-model-99',
        messages: [{ role: 'user', content: 'Price me after sync' }],
      },
    },
    summary: { model: 'custom-vendor/future-model-99', firstUser: 'Price me after sync' },
  });
  seed.complete('req-future-1', {
    status: 'complete',
    response: {
      model: 'custom-vendor/future-model-99',
      usage: {
        prompt_tokens: 1_000_000,
        completion_tokens: 1_000_000,
        prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      },
    },
    rawResponse: '',
  });
  seed.close();

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);

    // Sync Pi history -> unlisted-model-alpha should automatically get $0.042 from usage.cost
    await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    let homeRows: Array<{
      sessionId: string;
      tokens: number | null;
      cost: { amount: number; covered: number };
    }> = [];
    for (let i = 0; i < 300; i++) {
      const res = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
      const body = (await res.json()) as {
        total: number;
        stale?: boolean;
        rows: typeof homeRows;
      };
      const piCandidate = body.rows.find((r) => r.sessionId === 'pi-recorded-sess');
      if (body.total >= 2 && !body.stale && piCandidate && (piCandidate.tokens ?? 0) > 0) {
        homeRows = body.rows;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const piRow = homeRows.find((r) => r.sessionId === 'pi-recorded-sess');
    assert.ok(piRow);
    assert.equal(piRow.cost.covered, 1);
    assert.ok(Math.abs(piRow.cost.amount - 0.042) < 1e-9);

    // Before syncing Pi model prices, proxy-future-sess is unpriced in both rows and overview
    const futureBefore = homeRows.find((r) => r.sessionId === 'proxy-future-sess');
    assert.equal(futureBefore?.cost.covered, 0);

    // Warm /api/home/overview (populates in-memory overviewSnapshot + 30s throttle)
    let overviewBeforeTotal = 0;
    for (let i = 0; i < 300; i++) {
      const ovRes = await fetch(`${base}/api/home/overview`);
      const ovBody = (await ovRes.json()) as {
        stale: boolean;
        totals: Array<{ amount: number; covered: number }> | null;
      };
      if (Array.isArray(ovBody.totals) && !ovBody.stale) {
        overviewBeforeTotal = ovBody.totals.reduce((sum, item) => sum + item.amount, 0);
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(Math.abs(overviewBeforeTotal - 0.042) < 1e-9);

    // Sync Pi model prices via POST /api/pi/model-prices
    const syncPricesRes = await fetch(`${base}/api/pi/model-prices`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        models: [
          {
            provider: 'custom-vendor',
            id: 'future-model-99',
            cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 },
          },
        ],
      }),
    });
    assert.equal(syncPricesRes.status, 200);
    const syncPricesBody = (await syncPricesRes.json()) as {
      ok: boolean;
      changed: boolean;
      models: number;
    };
    assert.equal(syncPricesBody.ok, true);
    assert.equal(syncPricesBody.changed, true);
    assert.equal(syncPricesBody.models, 1);

    // Identical re-post is a no-op (changed: false)
    const repeatRes = await fetch(`${base}/api/pi/model-prices`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        models: [
          {
            provider: 'custom-vendor',
            id: 'future-model-99',
            cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 },
          },
        ],
      }),
    });
    const repeatBody = (await repeatRes.json()) as { changed: boolean };
    assert.equal(repeatBody.changed, false);

    // Home summary refreshes and now prices proxy-future-sess at $10 (2 + 8)
    let pricedAmount = 0;
    for (let i = 0; i < 300; i++) {
      const res = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
      const body = (await res.json()) as { rows: typeof homeRows };
      const row = body.rows.find((r) => r.sessionId === 'proxy-future-sess');
      if (row && row.cost.covered > 0) {
        pricedAmount = row.cost.amount;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(Math.abs(pricedAmount - 10) < 1e-9);

    // Top home overview ALSO updates immediately without waiting for the 30s throttle
    let overviewAfterTotal = 0;
    for (let i = 0; i < 300; i++) {
      const ovRes = await fetch(`${base}/api/home/overview`);
      const ovBody = (await ovRes.json()) as {
        stale: boolean;
        totals: Array<{ amount: number; covered: number }> | null;
      };
      if (Array.isArray(ovBody.totals) && !ovBody.stale) {
        const sum = ovBody.totals.reduce((acc, item) => acc + item.amount, 0);
        if (sum > 5) {
          overviewAfterTotal = sum;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(Math.abs(overviewAfterTotal - 10.042) < 1e-9);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
  }

  // 3) Reopen a fresh server on the same dataDir -> persisted Pi model prices survive restart
  setDynamicPriceCatalog(null);
  const restarted = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await restarted.ready();
    const base = await listen(restarted);
    const res = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
    const body = (await res.json()) as {
      rows: Array<{ sessionId: string; cost: { amount: number; covered: number } }>;
    };
    const row = body.rows.find((r) => r.sessionId === 'proxy-future-sess');
    assert.ok(row && row.cost.covered > 0);
    assert.ok(Math.abs(row.cost.amount - 10) < 1e-9);
  } finally {
    restarted.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      restarted.close((error) => (error ? reject(error) : resolve())),
    );
    await restarted.shutdown();
    setDynamicPriceCatalog(null);
    await rm(dir, { recursive: true, force: true });
  }
});

test('Pi extension syncs priced modelRegistry entries to /api/pi/model-prices and deduplicates', async () => {
  const posted: Array<{ url: string; body: string }> = [];
  const mockServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'context-loom' }));
      return;
    }
    if (req.url === '/api/pi/model-prices') {
      posted.push({ url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, changed: true, models: 1 }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address() as AddressInfo;
  const prevPort = process.env.LOOM_PORT;
  process.env.LOOM_PORT = String(addr.port);

  const listeners = new Map<string, Array<(event: unknown, ctx: PiExtensionContext) => unknown>>();
  const pi: PiExtensionApi = {
    on(event, handler) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
    registerProvider() {},
  };
  try {
    createPiProxyExtension(pi, async () => {}, { journal: false, check: async () => true });
    const ctx: PiExtensionContext = {
      sessionManager: {
        getSessionId: () => 'ext-price-sync-test',
        getLeafId: () => null,
      },
      modelRegistry: {
        getAll: () => [
          {
            id: 'synced-model-1',
            provider: 'synced-provider',
            api: 'openai-responses',
            baseUrl: 'https://example.test/v1',
            cost: { input: 3, output: 12, cacheRead: 0.3, cacheWrite: 3.75 },
          },
          {
            id: 'free-model',
            provider: 'synced-provider',
            api: 'openai-responses',
            baseUrl: 'https://example.test/v1',
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    };

    for (const fn of listeners.get('session_start') ?? []) await fn({}, ctx);
    for (let i = 0; i < 40 && posted.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // Trigger model_select with identical catalog -> should be deduplicated
    for (const fn of listeners.get('model_select') ?? []) await fn({}, ctx);
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(posted.length, 1);
    const parsed = JSON.parse(posted[0]?.body ?? '{}') as {
      models: Array<{ provider: string; id: string }>;
    };
    assert.deepEqual(
      parsed.models.map((m) => `${m.provider}/${m.id}`),
      ['synced-provider/synced-model-1'],
    );

    for (const fn of listeners.get('session_shutdown') ?? []) await fn({}, ctx);
  } finally {
    if (prevPort === undefined) delete process.env.LOOM_PORT;
    else process.env.LOOM_PORT = prevPort;
    mockServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      mockServer.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
