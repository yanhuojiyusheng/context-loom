import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer as createProductionServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

// These API fixtures verify entry-level legacy history. New sync defaults to canonical
// request storage, covered separately by pi-sync-requests.test.ts.
const createLoomServer = (options: Parameters<typeof createProductionServer>[0]) =>
  createProductionServer({ ...options, piStorageFormat: 'entries' });

import { countTokens } from '../src/tokens.ts';

// Every path, database, and listening socket belongs to this test. In particular,
// background sync must never discover the developer's real pi sessions.
async function fixture(
  run: (context: {
    base: string;
    storage: AsyncStorage;
    dir: string;
    server: ReturnType<typeof createLoomServer>;
  }) => Promise<void>,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-api-')));
  const agentDir = join(dir, 'agent');
  await mkdir(join(agentDir, 'sessions'), { recursive: true });
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  const oldRoots = process.env.LOOM_PI_SESSION_DIRS;
  const oldHome = process.env.HOME;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.LOOM_PI_SESSION_DIRS = join(agentDir, 'sessions');
  process.env.HOME = dir;
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    await run({ base: `http://127.0.0.1:${address.port}`, storage, dir, server });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    if (oldRoots === undefined) delete process.env.LOOM_PI_SESSION_DIRS;
    else process.env.LOOM_PI_SESSION_DIRS = oldRoots;
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await rm(dir, { recursive: true, force: true });
  }
}

test('overlapping cost requests share one calculation and failures can be retried', async () => {
  await fixture(async ({ base, storage }) => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const original = storage.listSessionCostTotals.bind(storage);
    let calls = 0;
    storage.listSessionCostTotals = async () => {
      calls++;
      if (calls === 1) {
        started();
        await gate;
        throw new Error('test cost failure');
      }
      return original();
    };
    const first = fetch(`${base}/api/cost-totals`);
    await entered;
    const second = fetch(`${base}/api/cost-totals`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const responses = await Promise.all([first, second]);
    assert.deepEqual(
      responses.map((response) => response.status),
      [500, 500],
    );
    assert.equal(calls, 1);
    assert.equal((await fetch(`${base}/api/cost-totals`)).status, 200);
    assert.equal(calls, 2);
  });
});

test('home pages return only requested sessions in most recent order', async () => {
  await fixture(async ({ base, storage, dir }) => {
    for (let i = 0; i < 3; i++) {
      await seed(storage, dir, `source-${i}`, `session-${i}`);
      await storage.create({
        id: `record-${i}`,
        sessionId: `session-${i}`,
        createdAt: `2026-01-0${i + 1}T00:00:00Z`,
        request: { model: 'test', messages: [] },
        summary: {},
      });
    }
    const first = await json(base, '/api/home/sessions?page=0&limit=2');
    assert.equal(first.status, 200);
    assert.equal(first.body.total, 3);
    assert.deepEqual(
      first.body.sources.map((source: { sessionId: string }) => source.sessionId),
      ['session-2', 'session-1'],
    );
    const second = await json(base, '/api/home/sessions?page=1&limit=2');
    assert.equal(second.body.total, 3);
    assert.deepEqual(
      second.body.sources.map((source: { sessionId: string }) => source.sessionId),
      ['session-0'],
    );
    assert.deepEqual(
      second.body.records.map((record: { sessionId: string }) => record.sessionId),
      ['session-0'],
    );
  });
});

test('home page loads every page source with one storage query', async () => {
  await fixture(async ({ base, storage, dir }) => {
    for (let i = 0; i < 20; i++) {
      await seed(storage, dir, `source-${i}`, `session-${i}`);
      await storage.create({
        id: `record-${i}`,
        sessionId: `session-${i}`,
        createdAt: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
        request: { model: 'test', messages: [] },
        summary: {},
      });
    }
    const original = storage.listPiSources.bind(storage);
    let calls = 0;
    storage.listPiSources = (...args: Parameters<typeof original>) => {
      calls++;
      return original(...args);
    };
    const page = await json(base, '/api/home/sessions?page=0&limit=20');
    assert.equal(page.status, 200);
    assert.equal(page.body.sources.length, 20);
    // 一页 20 行共享一次来源查询，不再每行一次（N+1）。
    assert.equal(calls, 1);
  });
});

test('home model sorting uses latest known response models, skips pending routes and tolerates absent Pi bodies', async () => {
  await fixture(async ({ base, storage }) => {
    for (const [session, model, route] of [
      ['a', 'zeta-backend', 'aaa-route'],
      ['b', 'alpha-backend', 'zzz-route'],
    ] as const) {
      const id = `reply-${session}`;
      await storage.create({
        id,
        sessionId: session,
        createdAt: '2026-01-01T00:00:00Z',
        request: { model: route, messages: [] },
        summary: { model: route },
      });
      await storage.complete(id, {
        status: 'complete',
        error: null,
        response: { model, messages: [], usage: null, complete: true },
        rawResponse: '',
        summary: { responseModel: model },
      });
      await storage.create({
        id: `pending-${session}`,
        sessionId: session,
        createdAt: '2026-01-02T00:00:00Z',
        request: { model: route, messages: [] },
        summary: { model: route },
      });
    }
    for (const [direction, expected] of [
      ['asc', ['b', 'a']],
      ['desc', ['a', 'b']],
    ] as const) {
      const result = await json(
        base,
        `/api/home/sessions?page=0&limit=10&sort=model&dir=${direction}`,
      );
      assert.equal(result.status, 200);
      assert.equal(result.body.sources.length, 0);
      assert.deepEqual(
        result.body.order.map((row: { sessionId: string }) => row.sessionId),
        expected,
      );
      assert.equal(
        result.body.records.find((row: { id: string }) => row.id === 'reply-a').responseModel,
        'zeta-backend',
      );
    }
  });
});

test('home pages sort every column in both directions', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const request = { model: 'test', messages: [] };
    await storage.create({
      id: 'a1',
      sessionId: 'session-a',
      createdAt: '2026-01-01T00:00:00Z',
      request,
      summary: {
        usage: { prompt_tokens: 10, completion_tokens: 0 },
        model: 'zeta',
        cost: { amount: 1, covered: 1, count: 1 },
      },
    });
    await storage.create({
      id: 'a2',
      sessionId: 'session-a',
      createdAt: '2026-01-02T00:00:00Z',
      request,
      summary: {
        usage: { prompt_tokens: 20, completion_tokens: 0 },
        model: 'zeta',
        cost: { amount: 1, covered: 1, count: 1 },
      },
    });
    await storage.create({
      id: 'b1',
      sessionId: 'session-b',
      createdAt: '2026-01-03T00:00:00Z',
      request,
      summary: {
        usage: { prompt_tokens: 100, completion_tokens: 0 },
        model: 'alpha',
        cost: { amount: 5, covered: 1, count: 1 },
      },
    });
    await seed(storage, dir, 'history', 'session-c');
    const orderFor = async (query: string) => {
      const result = await json(base, `/api/home/sessions?page=0&limit=10&${query}`);
      assert.equal(result.status, 200);
      return result.body.order.map((item: { sessionId: string }) => item.sessionId);
    };
    assert.deepEqual(await orderFor('sort=requests&dir=desc'), [
      'session-a',
      'session-b',
      'session-c',
    ]);
    assert.deepEqual(await orderFor('sort=requests&dir=asc'), [
      'session-c',
      'session-b',
      'session-a',
    ]);
    assert.deepEqual(await orderFor('sort=tokens&dir=desc'), [
      'session-b',
      'session-a',
      'session-c',
    ]);
    assert.deepEqual(await orderFor('sort=tokens&dir=asc'), [
      'session-a',
      'session-b',
      'session-c',
    ]);
    assert.deepEqual(await orderFor('sort=cost&dir=desc'), ['session-b', 'session-a', 'session-c']);
    assert.deepEqual(await orderFor('sort=cost&dir=asc'), ['session-a', 'session-b', 'session-c']);
    assert.deepEqual(await orderFor('sort=model&dir=asc'), ['session-b', 'session-a', 'session-c']);
    assert.deepEqual(await orderFor('sort=model&dir=desc'), [
      'session-a',
      'session-b',
      'session-c',
    ]);
    assert.deepEqual(await orderFor('sort=updated&dir=desc'), [
      'session-b',
      'session-a',
      'session-c',
    ]);
    assert.deepEqual(await orderFor('sort=updated&dir=asc'), [
      'session-a',
      'session-b',
      'session-c',
    ]);
    const invalid = await json(base, '/api/home/sessions?page=0&limit=10&sort=nope');
    assert.equal(invalid.status, 400);
  });
});

test('首页费用排序只信输入未变的缓存总额', async () => {
  await fixture(async ({ base, storage }) => {
    const request = { model: 'test', messages: [] };
    const priced = (amount: number) => ({
      usage: { prompt_tokens: 10, completion_tokens: 0 },
      cost: { amount, covered: 1, count: 1 },
    });
    await storage.create({
      id: 'a1',
      sessionId: 'session-a',
      createdAt: '2026-01-01T00:00:00Z',
      request,
      summary: priced(100),
    });
    await storage.create({
      id: 'b1',
      sessionId: 'session-b',
      createdAt: '2026-01-02T00:00:00Z',
      request,
      summary: priced(5),
    });
    const order = async () => {
      const result = await json(base, '/api/home/sessions?page=0&limit=10&sort=cost&dir=desc');
      assert.equal(result.status, 200);
      return result.body.order.map((item: { sessionId: string }) => item.sessionId);
    };
    assert.equal((await json(base, '/api/cost-totals')).status, 200);
    assert.deepEqual(await order(), ['session-a', 'session-b']);
    // 新请求进来后缓存总额的输入变了（条数与最后时间）：旧金额不能再当真，排序回退按行重算。
    await storage.create({
      id: 'a2',
      sessionId: 'session-a',
      createdAt: '2026-01-03T00:00:00Z',
      request,
      summary: priced(100),
    });
    assert.deepEqual(await order(), ['session-a', 'session-b']);
    // 重算缓存后结果一致。
    assert.equal((await json(base, '/api/cost-totals')).status, 200);
    assert.deepEqual(await order(), ['session-a', 'session-b']);
  });
});

test('home session sorting falls back to history replies and usage', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'history', 'session-history');
    await storage.commitPiBatch({
      sourceId: 'history',
      generation: 0,
      expectedOffset: 30,
      offset: 50,
      entries: [
        {
          id: 'reply-1',
          parentId: 'right',
          type: 'message',
          offset: 30,
          timestamp: '2026-01-04T00:00:00Z',
          raw: {
            type: 'message',
            message: {
              role: 'assistant',
              model: 'history-model',
              usage: { totalTokens: 7 },
            },
          },
        },
        {
          id: 'reply-2',
          parentId: 'reply-1',
          type: 'message',
          offset: 40,
          timestamp: '2026-01-05T00:00:00Z',
          raw: {
            type: 'message',
            message: {
              role: 'assistant',
              model: 'history-model',
              usage: { totalTokens: 7 },
            },
          },
        },
      ],
    });
    await storage.create({
      id: 'captured',
      sessionId: 'session-captured',
      createdAt: '2026-01-01T00:00:00Z',
      request: { model: 'test', messages: [] },
      summary: { usage: { prompt_tokens: 3, completion_tokens: 0 }, model: 'alpha' },
    });
    const orderFor = async (query: string) => {
      const result = await json(base, `/api/home/sessions?page=0&limit=10&${query}`);
      assert.equal(result.status, 200);
      return result.body.order.map((item: { sessionId: string }) => item.sessionId);
    };
    assert.deepEqual(await orderFor('sort=requests&dir=desc'), [
      'session-history',
      'session-captured',
    ]);
    assert.deepEqual(await orderFor('sort=tokens&dir=desc'), [
      'session-history',
      'session-captured',
    ]);
    assert.deepEqual(await orderFor('sort=model&dir=asc'), ['session-captured', 'session-history']);
    assert.deepEqual(await orderFor('sort=updated&dir=desc'), [
      'session-history',
      'session-captured',
    ]);
  });
});

test('request list can be scoped to a single session', async () => {
  await fixture(async ({ base, storage }) => {
    const request = { model: 'test', messages: [] };
    await storage.create({ id: 'a', sessionId: 'a &?', createdAt: '2026-01-01', request });
    await storage.create({ id: 'b', sessionId: 'other', createdAt: '2026-01-02', request });
    const scoped = await json(base, '/api/requests?session=a%20%26%3F');
    assert.deepEqual(
      scoped.body.map((item: { id: string }) => item.id),
      ['a'],
    );
    const all = await json(base, '/api/requests');
    assert.deepEqual(
      all.body.map((item: { id: string }) => item.id),
      ['b', 'a'],
    );
  });
});

test('session update time uses replies but ignores later history metadata', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source', 'session');
    await storage.commitPiBatch({
      sourceId: 'source',
      generation: 0,
      expectedOffset: 30,
      offset: 50,
      entries: [
        {
          id: 'reply',
          parentId: 'right',
          type: 'message',
          offset: 30,
          timestamp: '2026-01-02T00:00:00Z',
          raw: { type: 'message', message: { role: 'assistant' } },
        },
        {
          id: 'name',
          parentId: 'reply',
          type: 'session_info',
          offset: 40,
          timestamp: '2026-02-01T00:00:00Z',
          raw: { type: 'session_info', name: 'new name' },
        },
      ],
    });
    const historyOnly = await json(base, '/api/home/sessions?page=0&limit=1');
    assert.equal(historyOnly.body.sources[0].updatedAt, '2026-01-02T00:00:00Z');
    await storage.create({
      id: 'old-request',
      sessionId: 'session',
      createdAt: '2026-01-01T00:00:00Z',
      request: { model: 'test', messages: [] },
      summary: {},
    });
    await seed(storage, dir, 'newer', 'newer-session');
    await storage.create({
      id: 'request',
      sessionId: 'newer-session',
      createdAt: '2026-01-03T00:00:00Z',
      request: { model: 'test', messages: [] },
      summary: {},
    });
    const result = await json(base, '/api/home/sessions?page=0&limit=1');
    assert.equal(result.body.sources[0].sessionId, 'newer-session');
    const older = await json(base, '/api/home/sessions?page=1&limit=1');
    assert.equal(older.body.sources[0].updatedAt, '2026-01-02T00:00:00Z');
  });
});

async function seed(
  storage: AsyncStorage,
  dir: string,
  id: string,
  sessionId: string,
  suffix = '',
  activeOffset = 30,
) {
  await storage.putPiSource({
    id,
    sessionId,
    path: join(dir, `${id}.jsonl`),
    root: dir,
    identity: `synthetic-${id}`,
    status: 'available',
  });
  const message = (entryId: string, parentId: string | null, content: string, offset: number) => ({
    id: entryId,
    parentId,
    type: 'message',
    timestamp: null,
    offset,
    raw: { type: 'message', id: entryId, parentId, message: { role: 'user', content } },
  });
  await storage.commitPiBatch({
    sourceId: id,
    generation: 0,
    expectedOffset: 0,
    offset: activeOffset,
    entries: [
      message('root', null, `root-${suffix}`, 0),
      message('left', 'root', `left-${suffix}`, 10),
      message('right', 'root', `right-${suffix}`, 20),
    ],
  });
}

async function json(base: string, path: string, init?: RequestInit) {
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : undefined };
}
test('compact history preserves the projected branch and avoids repeating message contents', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source', 'session');
    const full = (await json(base, '/api/pi/sessions/source?leaf=right')).body;
    const compact = (await json(base, '/api/pi/sessions/source?compact=1&leaf=right')).body;
    assert.equal(compact.compact, true);
    const path = compact.projection.path.map((entry: Record<string, unknown>) => ({
      ...entry,
      data: entry.data ?? entry.raw,
    }));
    const projected = compact.projection.projectedEntries.map(
      (item: { sourceIndex: number; messages: unknown[] }) => {
        const sourceEntry = path[item.sourceIndex];
        return {
          sourceEntry,
          messages: item.messages.map((message) =>
            message === null ? sourceEntry.data.message : message,
          ),
        };
      },
    );
    assert.deepEqual(path, full.projection.path);
    assert.deepEqual(projected, full.projection.projectedEntries);
    assert.deepEqual(
      projected.flatMap((item: { messages: unknown[] }) => item.messages),
      full.projection.messages,
    );
    assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length);
  });
});

test('history preview returns a small labelled slice without full projection', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'preview', 'session');
    const result = await json(base, '/api/pi/sessions/preview/preview');
    assert.equal(result.status, 200);
    assert.ok(result.body.entries.length > 0);
    assert.ok(result.body.entries.length <= 5);
    assert.equal(result.body.entries.at(-1).id, 'right');
    assert.equal('raw' in result.body.entries[0], false);
  });
});

test('large-source worker keeps branch responses and errors equivalent', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'large', 'session', '', 4 * 1024 * 1024 + 1);
    const full = await json(base, '/api/pi/sessions/large?leaf=right');
    const compact = await json(base, '/api/pi/sessions/large?compact=1&leaf=right');
    assert.equal(full.status, 200);
    assert.equal(compact.status, 200);
    assert.deepEqual(compact.body.leaves, full.body.leaves);
    assert.deepEqual(compact.body.tokens, full.body.tokens);
    assert.equal((await json(base, '/api/pi/sessions/large?leaf=missing')).status, 404);
    const concurrent = await Promise.all([
      json(base, '/api/pi/sessions/large?compact=1'),
      json(base, '/api/pi/sessions/large?compact=1'),
    ]);
    assert.deepEqual(
      concurrent.map((response) => response.status),
      [200, 200],
    );
  });
});

test('repeated large details share one projection instead of exhausting the worker', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'large', 'session', '', 4 * 1024 * 1024 + 1);
    // Eleven identical opens used to queue nine fresh workers and answer 503 to the last two.
    const responses = await Promise.all(
      Array.from({ length: 11 }, () => json(base, '/api/pi/sessions/large?compact=1&leaf=right')),
    );
    assert.deepEqual(
      responses.map((response) => response.status),
      Array.from({ length: 11 }, () => 200),
    );
    for (const response of responses) assert.deepEqual(response.body, responses[0]?.body);
    // A cached projection must be served again without recomputing (still one worker).
    const warm = await json(base, '/api/pi/sessions/large?compact=1&leaf=right');
    assert.equal(warm.status, 200);
    assert.deepEqual(warm.body, responses[0]?.body);
  });
});

test('a cached detail is not reused after the source advances', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source', 'session');
    const first = await json(base, '/api/pi/sessions/source?leaf=right');
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.leaves, ['left', 'right']);
    await storage.commitPiBatch({
      sourceId: 'source',
      generation: 0,
      expectedOffset: 30,
      offset: 40,
      entries: [
        {
          id: 'tail',
          parentId: 'right',
          type: 'message',
          timestamp: null,
          offset: 30,
          raw: {
            type: 'message',
            id: 'tail',
            parentId: 'right',
            message: { role: 'user', content: 'tail' },
          },
        },
      ],
    });
    const second = await json(base, '/api/pi/sessions/source?leaf=tail');
    assert.equal(second.status, 200);
    assert.deepEqual(second.body.leaves, ['left', 'tail']);
    assert.equal(second.body.projection.path.at(-1).id, 'tail');
  });
});

test('a warm detail answers from metadata without listing sources or reading bodies', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source', 'session');
    const first = await json(base, '/api/pi/sessions/source?compact=1&leaf=right');
    assert.equal(first.status, 200);
    const calls: string[] = [];
    const watched = [
      'listPiSources',
      'listPiEntries',
      'listPiEntriesBatch',
      'listPiGenerations',
    ] as const;
    for (const name of watched) {
      const original = storage[name].bind(storage) as (...args: unknown[]) => unknown;
      (storage as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        calls.push(name);
        return original(...args);
      };
    }
    const warm = await json(base, '/api/pi/sessions/source?compact=1&leaf=right');
    assert.equal(warm.status, 200);
    assert.deepEqual(warm.body, first.body);
    // 命中缓存只查元信息：不列来源、不读任何正文，也不重新读代信息。
    assert.deepEqual(calls, []);
  });
});

test('paged reads keep the whole history in one untruncated response', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await storage.putPiSource({
      id: 'long',
      sessionId: 'long-session',
      path: join(dir, 'long.jsonl'),
      root: dir,
      identity: 'synthetic-long',
      status: 'available',
    });
    const entries = Array.from({ length: 70 }, (_, index) => ({
      id: `e${index}`,
      parentId: index === 0 ? null : `e${index - 1}`,
      type: 'message',
      timestamp: null,
      offset: index * 10,
      raw: {
        type: 'message',
        id: `e${index}`,
        parentId: index === 0 ? null : `e${index - 1}`,
        message: { role: index % 2 ? 'assistant' : 'user', content: `entry-${index}` },
      },
    }));
    await storage.commitPiBatch({
      sourceId: 'long',
      generation: 0,
      expectedOffset: 0,
      offset: 700,
      entries,
    });
    const result = await json(base, '/api/pi/sessions/long?compact=1');
    assert.equal(result.status, 200);
    // 多批读取最终仍然拼回完整历史（70 条 > 每批 32 条），API 内容没有被截断。
    assert.equal(result.body.projection.path.length, 70);
    assert.equal(result.body.projection.path.at(-1).id, 'e69');
    assert.deepEqual(result.body.tokens, (await json(base, '/api/pi/sessions/long')).body.tokens);
  });
});

test('an append during a paged detail read answers 409 instead of mixing versions', async () => {
  await fixture(async ({ base, storage, dir }) => {
    // 70 条历史需要三批才读完，追加发生在第一批之后，即分页循环中途。
    await storage.putPiSource({
      id: 'source',
      sessionId: 'session',
      path: join(dir, 'source.jsonl'),
      root: dir,
      identity: 'synthetic-source',
      status: 'available',
    });
    await storage.commitPiBatch({
      sourceId: 'source',
      generation: 0,
      expectedOffset: 0,
      offset: 700,
      entries: Array.from({ length: 70 }, (_, index) => ({
        id: `e${index}`,
        parentId: index === 0 ? null : `e${index - 1}`,
        type: 'message',
        timestamp: null,
        offset: index * 10,
        raw: {
          type: 'message',
          id: `e${index}`,
          parentId: index === 0 ? null : `e${index - 1}`,
          message: { role: index % 2 ? 'assistant' : 'user', content: `entry-${index}` },
        },
      })),
    });
    const original = storage.listPiEntriesBatch.bind(storage);
    let attempts = 0;
    storage.listPiEntriesBatch = async (...args) => {
      attempts++;
      const batch = await original(...args);
      if (attempts === 1) {
        await storage.commitPiBatch({
          sourceId: 'source',
          generation: 0,
          expectedOffset: 700,
          offset: 710,
          entries: [
            {
              id: 'tail',
              parentId: 'e69',
              type: 'message',
              timestamp: null,
              offset: 700,
              raw: {
                type: 'message',
                id: 'tail',
                parentId: 'e69',
                message: { role: 'user', content: 'tail' },
              },
            },
          ],
        });
      }
      return batch;
    };
    const conflicted = await json(base, '/api/pi/sessions/source');
    // 第二批读取带着旧 revision 进来，在读到任何新数据之前就被拒绝。
    assert.equal(attempts, 2);
    assert.equal(conflicted.status, 409);
    assert.equal(conflicted.body.retry, true);
    assert.match(conflicted.body.error, /Pi history changed/);
    // 不缓存冲突结果，也不无限重试：下一次请求按新版本正常返回。
    const fresh = await json(base, '/api/pi/sessions/source');
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.projection.path.length, 71);
    assert.equal(fresh.body.projection.path.at(-1).id, 'tail');
  });
});

test('a change after the last page is caught before the projection is cached', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source', 'session');
    const original = storage.piHistoryRevision.bind(storage);
    let reads = 0;
    // 第一次是缓存键，最后一次是读完所有批次后的复核：把复核结果改成另一个版本，模拟在
    // 最后一批之后、复核之前发生的追加。
    storage.piHistoryRevision = async (sourceId: string) => {
      const revision = await original(sourceId);
      reads++;
      return reads === 2 ? `${revision}:moved` : revision;
    };
    const conflicted = await json(base, '/api/pi/sessions/source');
    assert.equal(reads, 2);
    assert.equal(conflicted.status, 409);
    assert.equal(conflicted.body.retry, true);
    assert.match(conflicted.body.error, /Pi history changed/);
    storage.piHistoryRevision = original;
    const fresh = await json(base, '/api/pi/sessions/source');
    assert.equal(fresh.status, 200);
    assert.deepEqual(fresh.body.leaves, ['left', 'right']);
  });
});

test('a missing entry body is reported instead of answering a shorter history', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source', 'session');
    await storage.commitPiBatch({
      sourceId: 'source',
      generation: 0,
      expectedOffset: 30,
      offset: 40,
      entries: [
        {
          id: 'dropped',
          parentId: 'right',
          type: 'message',
          timestamp: null,
          offset: 30,
          raw: { type: 'message', id: 'dropped', message: { role: 'user', content: 'x' } },
        },
      ],
    });
    const db = new DatabaseSync(join(dir, 'loom.sqlite'));
    try {
      db.prepare('DELETE FROM pi_entry_bodies WHERE source_id = ? AND id = ?').run(
        'source',
        'dropped',
      );
    } finally {
      db.close();
    }
    const result = await json(base, '/api/pi/sessions/source');
    assert.equal(result.status, 500);
    assert.match(result.body.error, /has no stored body/);
  });
});

test('paged session lists report conflicts across pages and retain every source', async () => {
  await fixture(async ({ base, storage, dir }) => {
    for (let i = 0; i < 21; i++) {
      const id = `s${String(i).padStart(2, '0')}`;
      await seed(storage, dir, id, i === 0 || i === 20 ? 'duplicate' : id);
    }
    const first = await json(base, '/api/pi/sessions?after=');
    assert.equal(first.status, 200);
    assert.equal(first.body.sources.length, 20);
    assert.equal(first.body.sources[0].conflict, true);
    const second = await json(base, `/api/pi/sessions?after=${first.body.next}`);
    assert.equal(second.body.sources.length, 1);
    assert.equal(second.body.sources[0].conflict, true);
    assert.equal(second.body.next, null);
    const selected = await json(base, '/api/pi/sessions?session=duplicate');
    assert.equal(selected.body.sources.length, 2);
    assert.ok(selected.body.sources.every((source: { conflict: boolean }) => source.conflict));
  });
});

test('paged session lists report hidden and conflict state per session', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source-hid', 'session-hid');
    await seed(storage, dir, 'source-open', 'session-open');
    await seed(storage, dir, 'dup-a', 'session-dup');
    await seed(storage, dir, 'dup-b', 'session-dup');
    await storage.hidePiSession('session-hid');
    await storage.hidePiSession('session-dup');
    // 已清理来源既不出现在结果里，也不能把同一会话的隐藏来源算成冲突。
    await seed(storage, dir, 'cleaned-sibling', 'session-hid');
    await storage.commitPiBatch({
      sourceId: 'cleaned-sibling',
      generation: 0,
      expectedOffset: 30,
      offset: 30,
      entries: [],
    });
    await storage.putPiSource({
      id: 'cleaned-sibling',
      sessionId: 'session-hid',
      path: join(dir, 'cleaned-sibling.jsonl'),
      root: dir,
      identity: 'synthetic-cleaned-sibling',
      status: 'cleaned',
    });
    const paged = await json(base, '/api/pi/sessions?after=');
    assert.equal(paged.status, 200);
    const byId = new Map(
      paged.body.sources.map((source: { id: string }) => [source.id, source] as const),
    );
    const hidden = byId.get('source-hid') as
      | { hidden: boolean; conflict: boolean; hiddenBaselineEstablished: boolean }
      | undefined;
    assert.ok(hidden);
    assert.equal(hidden.hidden, true);
    assert.equal(hidden.conflict, false);
    assert.equal(hidden.hiddenBaselineEstablished, false);
    const open = byId.get('source-open') as { hidden: boolean } | undefined;
    assert.ok(open);
    assert.equal(open.hidden, false);
    // 同一会话有多个来源时不推测归属，保持可见并标记冲突。
    const dup = await json(base, '/api/pi/sessions?session=session-dup');
    assert.equal(dup.body.sources.length, 2);
    assert.ok(
      dup.body.sources.every(
        (source: { hidden: boolean; conflict: boolean }) =>
          Boolean(source.conflict) && !source.hidden,
      ),
    );
  });
});

test('home summary hidden rows keep source shape and restore by source id', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source-hid', 'session-hid');
    await storage.hidePiSession('session-hid', {
      sourceId: 'source-hid',
      generation: 0,
      offset: 30,
      identity: 'synthetic-source-hid',
    });
    const summary = await json(base, '/api/home/sessions?format=summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.body.hidden.length, 1);
    const hidden = summary.body.hidden[0];
    assert.equal(hidden.id, 'source-hid');
    assert.equal(hidden.path, join(dir, 'source-hid.jsonl'));
    assert.equal(hidden.hidden, true);
    assert.equal(hidden.hiddenBaselineEstablished, false);
    const restored = await json(base, `/api/pi/sessions/${hidden.id}/restore`, post());
    assert.equal(restored.status, 200);
  });
});

test('home summary keeps hidden sessions without a verified baseline and restores them', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source-null', 'session-null', 'null');
    const hide = await json(base, '/api/pi/sessions/source-null/hide', post());
    assert.equal(hide.status, 200);
    assert.equal(hide.body.baselineEstablished, false);
    assert.equal((await storage.listHiddenPiSessions())[0]?.sourceId, null);
    const summary = await json(base, '/api/home/sessions?format=summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.body.hidden.length, 1);
    const hidden = summary.body.hidden[0];
    assert.equal(hidden.id, 'source-null');
    assert.equal(hidden.sessionId, 'session-null');
    assert.equal(hidden.path, join(dir, 'source-null.jsonl'));
    assert.equal(hidden.hidden, true);
    assert.equal(hidden.hiddenBaselineEstablished, false);
    const restored = await json(base, `/api/pi/sessions/${hidden.id}/restore`, post());
    assert.equal(restored.status, 200);
    assert.deepEqual(await storage.listHiddenPiSessions(), []);
  });
});

test('detail estimates reuse the cache instead of reloading the previous record', async () => {
  await fixture(async ({ base, storage }) => {
    const request = { model: 'test', messages: [{ role: 'user', content: 'hello' }] };
    const response = {
      complete: true,
      messages: [],
      usage: { prompt_tokens: 10, completion_tokens: 1 },
    };
    const summary = { complete: true, usage: { prompt_tokens: 10, completion_tokens: 1 } };
    await storage.create({
      id: '11111111-1111-1111-1111-111111111111',
      sessionId: 'session',
      createdAt: '2026-01-01T00:00:00Z',
      request,
      summary: {},
    });
    await storage.complete('11111111-1111-1111-1111-111111111111', {
      status: 'complete',
      response,
      rawResponse: '',
      summary,
    });
    await storage.create({
      id: '22222222-2222-2222-2222-222222222222',
      sessionId: 'session',
      createdAt: '2026-01-01T00:00:01Z',
      request,
      summary: {},
    });
    await storage.complete('22222222-2222-2222-2222-222222222222', {
      status: 'complete',
      response,
      rawResponse: '',
      summary,
    });
    const loaded: string[] = [];
    const original = storage.getDetail.bind(storage);
    storage.getDetail = (id: string) => {
      loaded.push(id);
      return original(id);
    };
    assert.equal(
      (await json(base, '/api/requests/22222222-2222-2222-2222-222222222222')).status,
      200,
    );
    assert.deepEqual(loaded, [
      '22222222-2222-2222-2222-222222222222',
      '11111111-1111-1111-1111-111111111111',
    ]);
    // 估算命中缓存后只为当前记录读一次，不再重读前序记录。
    assert.equal(
      (await json(base, '/api/requests/22222222-2222-2222-2222-222222222222')).status,
      200,
    );
    assert.deepEqual(loaded, [
      '22222222-2222-2222-2222-222222222222',
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222',
    ]);
  });
});

test('cost totals API reads persistent per-session totals', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await storage.putPiSource({
      id: 'cost',
      sessionId: 's',
      path: join(dir, 'cost.jsonl'),
      root: dir,
      identity: 'synthetic-cost',
      status: 'available',
    });
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        responseId: 'response',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    };
    await storage.commitPiBatch({
      sourceId: 'cost',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [
        {
          id: 'a',
          parentId: null,
          type: 'message',
          timestamp: '2026-11-01T00:00:00Z',
          offset: 0,
          raw,
        },
      ],
    });
    await storage.create({
      id: 'capture',
      sessionId: 's',
      createdAt: '2026-11-01T00:00:00Z',
      request: {},
    });
    await storage.complete('capture', {
      status: 'complete',
      response: {},
      rawResponse: '',
      summary: { responseId: 'response', complete: true },
    });
    const expected = [
      {
        agent: 'pi',
        amount: 2,
        covered: 1,
        count: 1,
        inputTokens: 1_000_000,
        outputTokens: 0,
        totalTokens: 1_000_000,
        cachedTokens: 0,
        pairedInputTokens: 1_000_000,
        inputCount: 1,
        outputCount: 1,
        totalCount: 1,
        cachedCount: 1,
        modelUsage: [
          {
            day: '2026-11-01',
            provider: 'codex',
            model: 'gpt-6.1-terra',
            tokens: 1000000,
            tokenCount: 1,
            amount: 2,
            costCount: 1,
            count: 1,
          },
        ],
      },
    ];
    assert.deepEqual((await json(base, '/api/cost-totals')).body, expected);
    assert.deepEqual((await json(base, '/api/cost-totals')).body, expected);
  });
});

const post = (body?: unknown): RequestInit => ({
  method: 'POST',
  ...(body === undefined
    ? {}
    : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
});

test('history API exposes persisted costs on the projected reply', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await storage.putPiSource({
      id: 'cost-source',
      sessionId: 'cost-session',
      path: join(dir, 'cost.jsonl'),
      root: dir,
      identity: 'synthetic',
      status: 'available',
    });
    const timestamp = '2026-11-01T01:00:00Z';
    const raw = {
      type: 'message',
      id: 'reply',
      parentId: null,
      timestamp,
      message: {
        role: 'assistant',
        model: 'gateway',
        responseModel: 'deepseek-flash',
        content: [],
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    };
    await storage.commitPiBatch({
      sourceId: 'cost-source',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [{ id: 'reply', parentId: null, type: 'message', timestamp, offset: 0, raw }],
    });
    const result = await json(base, '/api/pi/sessions/cost-source');
    assert.equal(result.status, 200);
    assert.equal(result.body.projection.path[0].cost.amount, 0.15);
    assert.equal(result.body.projection.path[0].cost.model, 'deepseek-flash');
  });
});

test('captured request token estimates and body size use the saved forwarded version', async () => {
  await fixture(async ({ base, storage }) => {
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const received = { messages: [{ role: 'user', content: 'short' }] };
    const forwarded = {
      messages: [{ role: 'user', content: 'a completely different longer sentence 中文🙂' }],
    };
    await storage.create({
      id,
      sessionId: 'session',
      createdAt: '2026-01-01',
      request: received,
      forwardedRequest: forwarded,
    });
    const response = await json(base, `/api/requests/${id}`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.request, received);
    assert.deepEqual(response.body.forwardedRequest, forwarded);
    const bytes = Buffer.byteLength(JSON.stringify(forwarded), 'utf8');
    assert.equal(response.body.requestBodyBytes, bytes);
    assert.ok(bytes > JSON.stringify(forwarded).length, 'Unicode is counted as UTF-8 bytes');
    const streamed = await (await fetch(`${base}/api/requests/${id}?stream=1`)).text();
    const firstFrame = JSON.parse(streamed.split('\n')[0]!);
    assert.equal(firstFrame.type, 'record');
    assert.equal(firstFrame.record.requestBodyBytes, bytes);
    assert.equal(
      response.body.tokens.units['messages[0].content'],
      countTokens(forwarded.messages[0]?.content ?? ''),
    );
  });
});

test('streaming detail omits a forwarded body identical to the received one', async () => {
  await fixture(async ({ base, storage }) => {
    const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const request = {
      model: 'model',
      messages: [{ role: 'user', content: '同一份正文 中文🙂' }],
      tools: [],
    };
    await storage.create({ id, sessionId: 'session', createdAt: '2026-01-02', request });
    const plain = await json(base, `/api/requests/${id}`);
    assert.equal(plain.status, 200);
    assert.deepEqual(plain.body.request, request);
    assert.deepEqual(plain.body.forwardedRequest, request);
    assert.equal(plain.body.forwardedSame, true);
    const streamed = await (await fetch(`${base}/api/requests/${id}?stream=1`)).text();
    const frame = JSON.parse(streamed.split('\n')[0]!) as {
      type: string;
      record: Record<string, unknown>;
    };
    assert.equal(frame.type, 'record');
    assert.equal(frame.record.forwardedSame, true);
    assert.equal(Object.hasOwn(frame.record, 'forwardedRequest'), false);
    assert.deepEqual(frame.record.request, request);
    assert.equal(frame.record.requestBodyBytes, Buffer.byteLength(JSON.stringify(request), 'utf8'));
  });
});

test('history-only sessions and selected branches remain distinct from captured requests', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source-one', 'session-one', 'one');
    const list = await json(base, '/api/pi/sessions');
    assert.equal(list.status, 200);
    assert.match(list.text, /source-one/);
    assert.match(list.text, /session-one/);
    assert.deepEqual((await json(base, '/api/requests')).body, []);

    const selected = await json(base, '/api/pi/sessions/source-one?leaf=left');
    assert.equal(selected.status, 200);
    assert.match(selected.text, /root-one/);
    assert.match(selected.text, /left-one/);
    // 历史也要能像请求一样给每个块标 token：服务端按投影消息算 units。
    assert.equal(typeof selected.body.tokens.estimated, 'number');
    assert.ok(selected.body.tokens.estimated > 0);
    assert.ok(selected.body.tokens.units['messages[0].content'] > 0);
    assert.ok(selected.body.tokens.units['messages[1].content'] > 0);
    // The unselected branch may be present in metadata; only the projection must exclude it.
    const projection = selected.body.projection ?? selected.body;
    assert.doesNotMatch(JSON.stringify(projection.messages), /right-one/);
    assert.match(JSON.stringify(projection.messages), /left-one/);
    const fallback = await json(base, '/api/pi/sessions/source-one');
    assert.equal(fallback.status, 200);
    assert.match(JSON.stringify((fallback.body.projection ?? fallback.body).messages), /right-one/);
  });
});

test('history API exposes saved tool definitions and token estimates', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await storage.putPiSource({
      id: 'tools-source',
      sessionId: 'tools-session',
      path: join(dir, 'tools'),
      root: dir,
      identity: 'tools',
      status: 'available',
    });
    const raw = {
      type: 'message',
      id: 'system',
      parentId: null,
      message: {
        role: 'system',
        content: '',
        toolsAdded: [{ name: 'read', description: '读取文件', parameters: { type: 'object' } }],
      },
    };
    await storage.commitPiBatch({
      sourceId: 'tools-source',
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [{ id: 'system', parentId: null, type: 'message', timestamp: null, offset: 0, raw }],
    });
    const response = await json(base, '/api/pi/sessions/tools-source');
    assert.equal(response.status, 200);
    assert.equal(response.body.tools[0].name, 'read');
    assert.ok(response.body.tokens.units.tools > 0);
    assert.ok(response.body.tokens.units['tools[0]'] > 0);
  });
});

test('history token estimates exclude failed and aborted replies without shifting message paths', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await storage.putPiSource({
      id: 'failed-source',
      sessionId: 'failed-session',
      path: join(dir, 'failed'),
      root: dir,
      identity: 'failed',
      status: 'available',
    });
    const messages = [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        stopReason: 'error',
        content: [{ type: 'text', text: 'partial error' }],
      },
      {
        role: 'assistant',
        stopReason: 'aborted',
        content: [{ type: 'text', text: 'partial aborted' }],
      },
      {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'complete answer' }],
      },
    ];
    await storage.commitPiBatch({
      sourceId: 'failed-source',
      generation: 0,
      expectedOffset: 0,
      offset: 50,
      entries: messages.map((message, index) => ({
        id: `m${index}`,
        parentId: index ? `m${index - 1}` : null,
        type: 'message',
        timestamp: null,
        offset: index * 10,
        raw: {
          type: 'message',
          id: `m${index}`,
          parentId: index ? `m${index - 1}` : null,
          message,
        },
      })),
    });
    const response = await json(base, '/api/pi/sessions/failed-source');
    assert.equal(response.body.projection.messages.length, 4);
    const units = response.body.tokens.units;
    assert.equal(units['messages[1].content[0]'], undefined);
    assert.equal(units['messages[2].content[0]'], undefined);
    assert.ok(units['messages[3].content[0]'] > 0);
  });
});

test('pi source summaries expose the pi session name, model and reported usage', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const id = 'summary-source';
    await storage.putPiSource({
      id,
      sessionId: 'summary-session',
      path: join(dir, `${id}.jsonl`),
      root: dir,
      identity: `synthetic-${id}`,
      status: 'available',
    });
    const entry = (entryId: string, parentId: string | null, offset: number, raw: object) => ({
      id: entryId,
      parentId,
      type: (raw as { type: string }).type,
      timestamp: (raw as { timestamp?: string }).timestamp ?? null,
      offset,
      raw,
    });
    await storage.commitPiBatch({
      sourceId: id,
      generation: 0,
      expectedOffset: 0,
      offset: 60,
      entries: [
        entry('info', null, 0, {
          type: 'session_info',
          id: 'info',
          parentId: null,
          name: '重命名会话',
          timestamp: '2026-01-01T00:00:00.000Z',
        }),
        entry('u1', 'info', 10, {
          type: 'message',
          id: 'u1',
          parentId: 'info',
          timestamp: '2026-01-01T00:00:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: '第一条用户消息' }] },
        }),
        entry('a1', 'u1', 20, {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-01-01T00:00:02.000Z',
          message: {
            role: 'assistant',
            model: 'group/sol',
            responseModel: 'deepseek/v4',
            content: [{ type: 'text', text: '回答' }],
            usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 125 },
          },
        }),
        entry('a2', 'a1', 30, {
          type: 'message',
          id: 'a2',
          parentId: 'a1',
          message: {
            role: 'assistant',
            responseModel: 'deepseek/v4',
            usage: { input: 300, output: 10, totalTokens: 310 },
          },
        }),
        entry('a3', 'a2', 40, {
          type: 'message',
          id: 'a3',
          parentId: 'a2',
          message: { role: 'assistant', model: '' },
        }),
      ],
    });
    const list = await json(base, '/api/pi/sessions');
    const source = list.body.find((item: { id: string }) => item.id === id);
    assert.equal(source.sessionName, '重命名会话');
    assert.equal(source.firstUser, '第一条用户消息');
    assert.equal(source.lastModel, 'deepseek/v4');
    assert.equal(source.inputTokens, 400);
    assert.equal(source.totalTokens, 435);
    assert.equal(source.cachePairedInputTokens, 105);
    assert.equal(source.cachePairedReadTokens, 5);
    assert.equal(source.replies, 3);
    assert.equal(source.updatedAt, '2026-01-01T00:00:02.000Z');
  });
});

test('persisted legacy compaction and hook messages retain pi projection semantics', async () => {
  await fixture(async ({ base, storage, dir }) => {
    for (const version of [1, 2]) {
      const id = `legacy-${version}`;
      await storage.putPiSource({
        id,
        sessionId: id,
        root: dir,
        path: join(dir, id),
        identity: id,
        status: 'available',
      });
      const legacy = version === 1;
      const ids = legacy ? ['v1:2', 'v1:3', 'v1:4'] : ['a', 'b', 'c'];
      const raw = [
        { type: 'message', message: { role: 'user', content: 'kept' } },
        { type: 'message', message: { role: 'hookMessage', content: 'custom-content' } },
        {
          type: 'compaction',
          summary: 'summary',
          ...(legacy ? { firstKeptEntryIndex: 1 } : { firstKeptEntryId: 'a' }),
        },
      ];
      await storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 300,
        checkpoint: { hash: 'fixture', header: { type: 'session', id, version } },
        entries: raw.map((item, index) => ({
          id: ids[index]!,
          parentId: ids[index - 1] ?? null,
          type: item.type,
          timestamp: null,
          offset: index * 100,
          raw: item,
        })),
      });
      const result = await json(base, `/api/pi/sessions/${id}`);
      assert.equal(result.status, 200);
      assert.deepEqual(
        result.body.projection.messages.map((message: { role: string }) => message.role),
        ['compactionSummary', 'user', 'custom'],
      );
      assert.deepEqual(result.body.projection.diagnostics, []);
      assert.equal(result.body.projection.path[1].raw.message.role, 'hookMessage');
      assert.deepEqual(
        (await storage.listPiEntries(id)).map((entry) => entry.raw),
        raw,
      );
    }
  });
});

test('duplicate pi session IDs keep their sources and branch projections separate', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source-a', 'same-session', 'alpha');
    await seed(storage, dir, 'source-b', 'same-session', 'beta');
    const list = await json(base, '/api/pi/sessions');
    assert.equal(list.status, 200);
    assert.match(list.text, /source-a/);
    assert.match(list.text, /source-b/);
    const a = await json(base, '/api/pi/sessions/source-a?leaf=left');
    const b = await json(base, '/api/pi/sessions/source-b?leaf=left');
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.match(a.text, /left-alpha/);
    assert.doesNotMatch(a.text, /left-beta/);
    assert.match(b.text, /left-beta/);
    assert.doesNotMatch(b.text, /left-alpha/);
    for (const action of ['hide', 'restore', 'delete-missing']) {
      assert.equal((await json(base, `/api/pi/sessions/source-a/${action}`, post())).status, 409);
    }
    assert.deepEqual(await storage.listHiddenPiSessions(), []);
  });
});

test('unknown and malformed sources and branches return safe errors', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source-one', 'session-one', 'private-message');
    assert.equal((await json(base, '/api/pi/sessions/unknown')).status, 404);
    assert.equal((await json(base, '/api/pi/sessions/source-one?leaf=missing')).status, 404);
    for (const path of ['/api/pi/sessions/%ZZ', '/api/pi/sessions/%2F']) {
      const result = await json(base, path);
      assert.equal(result.status, 400);
      assert.doesNotMatch(result.text, /private-message/);
    }
  });
});

test('sync status, manual sync and failed retry reject invalid modes', async () => {
  await fixture(async ({ base }) => {
    const status = await json(base, '/api/pi/sync');
    assert.equal(status.status, 200);
    for (const mode of ['all', 'failed']) {
      const result = await json(base, '/api/pi/sync', post({ mode }));
      assert.ok(result.status === 200 || result.status === 202 || result.status === 204);
    }
    assert.equal((await json(base, '/api/pi/sync', post({ mode: 'invalid' }))).status, 400);
    assert.equal((await json(base, '/api/pi/sync', post({}))).status, 400);
  });
});

test('an interrupted import leaves its source available for retry after service startup', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const root = join(dir, 'agent', 'sessions');
    const path = join(root, 'interrupted.jsonl');
    await writeFile(
      path,
      `${JSON.stringify({ type: 'session', id: 'interrupted', version: 3 })}\n`,
    );
    await storage.setPiSyncState({
      phase: 'importing',
      completed: 1,
      failed: 1,
      error: 'One or more sources could not be synced',
      failures: [{ root, path, status: 'retrying', error: 'database is locked' }],
    });
    const stopped = await json(base, '/api/pi/sync');
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.phase, 'failed');
    assert.equal(stopped.body.failures[0].status, 'pending');
    assert.equal(stopped.body.failures[0].error, 'database is locked');
    assert.equal(
      (await json(base, '/api/pi/sync', post({ mode: 'failed', root, path }))).status,
      202,
    );
    for (let i = 0; i < 500; i++) {
      if ((await storage.getPiSyncState())?.phase === 'idle') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await storage.getPiSyncState())?.phase, 'idle');
    assert.equal((await json(base, '/api/pi/sync')).body.failed, 0);
  });
});

test('sync retry accepts only a recorded source and leaves unrelated failures pending', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const root = join(dir, 'agent', 'sessions');
    const first = join(root, 'first.jsonl');
    const second = join(root, 'second.jsonl');
    await writeFile(first, '{bad json}\n');
    await writeFile(second, '{bad json}\n');
    await json(base, '/api/pi/sync', post({ mode: 'all' }));
    const waitFor = async (
      predicate: (value: Awaited<ReturnType<typeof storage.getPiSyncState>>) => boolean,
    ) => {
      for (let n = 0; n < 500; n++) {
        const state = await storage.getPiSyncState();
        if (predicate(state)) return state;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail('sync did not reach the expected state');
    };
    await waitFor((state) => state?.phase === 'failed' && state.failed === 2);
    for (const body of [
      { mode: 'failed', root, path: join(dir, 'outside.jsonl') },
      { mode: 'failed', root: 42, path: first },
      { mode: 'all', root, path: first },
    ])
      assert.equal((await json(base, '/api/pi/sync', post(body))).status, 400);
    await writeFile(first, `${JSON.stringify({ type: 'session', id: 'first', version: 3 })}\n`);
    assert.equal(
      (await json(base, '/api/pi/sync', post({ mode: 'failed', root, path: first }))).status,
      202,
    );
    const state = await waitFor(
      (value) =>
        value?.phase === 'failed' && value.failed === 1 && value.failures?.[0]?.path === second,
    );
    assert.equal(state?.failures?.[0]?.status, 'pending');
    assert.match(state?.failures?.[0]?.error ?? '', /invalid-json/);
    assert((await storage.listPiSourceRefs()).some((source) => source.sessionId === 'first'));
  });
});

test('a retry target split inside a multi-byte character still matches its recorded source', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const root = join(dir, 'agent', 'sessions');
    const path = join(root, '中文文件夹', '失败来源.jsonl');
    await mkdir(join(root, '中文文件夹'), { recursive: true });
    await writeFile(path, '{bad json}\n');
    await json(base, '/api/pi/sync', post({ mode: 'all' }));
    const waitFor = async (
      predicate: (value: Awaited<ReturnType<typeof storage.getPiSyncState>>) => boolean,
    ) => {
      for (let n = 0; n < 500; n++) {
        const state = await storage.getPiSyncState();
        if (predicate(state)) return state;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail('sync did not reach the expected state');
    };
    await waitFor((state) => state?.phase === 'failed' && state.failed === 1);

    const body = Buffer.from(JSON.stringify({ mode: 'failed', root, path }), 'utf8');
    // Split immediately after the first byte of a multi-byte character, the way a chopped TCP
    // frame arrives: decoding each chunk on its own would replace those bytes and lose the match.
    const cut = body.indexOf(Buffer.from('中', 'utf8')) + 1;
    const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(
        `${base}/api/pi/sync`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': body.length },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on('error', reject);
      req.write(body.subarray(0, cut));
      setTimeout(() => req.end(body.subarray(cut)), 20);
    });
    assert.equal(response.status, 202, response.text);
    await writeFile(path, `${JSON.stringify({ type: 'session', id: 'recovered', version: 3 })}\n`);
    assert.equal(
      (await json(base, '/api/pi/sync', post({ mode: 'failed', root, path }))).status,
      202,
    );
    const state = await waitFor((value) => value?.phase === 'idle');
    assert.equal(state?.failed, 0);
    assert((await storage.listPiSourceRefs()).some((source) => source.sessionId === 'recovered'));
  });
});

test('sync retry rejects a malformed body and an oversized one', async () => {
  await fixture(async ({ base }) => {
    const malformed = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"mode":',
    });
    assert.equal(malformed.status, 400);
    const oversized = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'failed', root: '/tmp', path: 'x'.repeat(5000) }),
    });
    assert.equal(oversized.status, 413);
  });
});

async function importSource(base: string, storage: AsyncStorage, dir: string) {
  const file = join(dir, 'agent', 'sessions', 'cleanup.jsonl');
  await writeFile(
    file,
    `${JSON.stringify({ type: 'session', id: 'cleanup-session', version: 3 })}\n${JSON.stringify({ type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'keep-until-confirmed' } })}\n`,
  );
  assert.equal((await json(base, '/api/pi/sync', post({ mode: 'all' }))).status, 202);
  for (let i = 0; i < 300; i++) {
    const state = await storage.getPiSyncState();
    if (state?.phase === 'idle') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await storage.getPiSyncState())?.phase, 'idle');
  const source = (await storage.listPiSources())[0];
  assert.ok(source);
  return { file, source, path: `/api/pi/sessions/${source.id}/delete-missing` };
}

test('confirmed cleanup removes only the missing session and leaves a durable tombstone', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const { file, source, path } = await importSource(base, storage, dir);
    for (const sessionId of ['cleanup-session', 'unrelated']) {
      await storage.create({
        id: sessionId,
        sessionId,
        createdAt: '2026-01-01',
        request: { messages: [] },
      });
      await storage.complete(sessionId, { status: 'complete', response: {}, rawResponse: '' });
    }
    await rm(file);
    assert.equal((await json(base, path, post())).status, 409);
    assert.equal((await storage.listPiEntries(String(source.id))).length, 1);
    const result = await json(base, path, post({ confirm: true }));
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(await storage.listPiEntries(String(source.id)), []);
    assert.equal(await storage.get('cleanup-session'), undefined);
    assert.ok(await storage.get('unrelated'));
    assert.equal((await storage.listPiSources())[0]?.status, 'cleaned');
    assert.deepEqual((await json(base, '/api/pi/sessions')).body, []);
    await assert.rejects(
      storage.create({
        id: 'late',
        sessionId: 'cleanup-session',
        createdAt: '2026-01-01',
        request: {},
      }),
      /cleaned/,
    );
  });
});

for (const timing of ['before scan', 'before deletion']) {
  test(`cleanup retains the original root binding when the directory changes ${timing}`, async () => {
    await fixture(async ({ base, storage, dir }) => {
      const { file, source, path } = await importSource(base, storage, dir);
      const sourceId = String(source.id);
      const root = String(source.root);
      await rm(file);
      const missing = {
        id: sourceId,
        sessionId: String(source.sessionId),
        path: file,
        root,
        identity: String(source.identity),
        status: 'missing' as const,
      };
      await storage.putPiSource(missing);
      await storage.create({
        id: 'retained-capture',
        sessionId: missing.sessionId,
        createdAt: '2026-01-01',
        request: {},
      });
      await storage.complete('retained-capture', {
        status: 'complete',
        response: {},
        rawResponse: '',
      });
      const snapshot = () => {
        const db = new DatabaseSync(join(dir, 'loom.sqlite'), { readOnly: true });
        try {
          return {
            binding: db.prepare('SELECT identity FROM pi_roots WHERE path = ?').get(root),
            markers: db.prepare('SELECT id FROM deleted_requests ORDER BY id').all(),
          };
        } finally {
          db.close();
        }
      };
      const before = snapshot();
      assert.ok(before.binding);
      const sources = await storage.listPiSources();
      const entries = await storage.listPiEntries(sourceId);
      assert.equal(entries.length, 1);
      await writeFile(
        join(root, 'unrelated.jsonl'),
        `${JSON.stringify({ type: 'session', id: 'unrelated', version: 3 })}\n`,
      );
      const replaceRoot = async () => {
        await rename(root, join(dir, 'original-sessions'));
        await mkdir(root);
      };
      const cleanup = storage.cleanupMissingPiSource.bind(storage);
      if (timing === 'before scan') await replaceRoot();
      else {
        storage.cleanupMissingPiSource = async (...args) => {
          await replaceRoot();
          return cleanup(...args);
        };
      }
      const result = await json(base, path, post({ confirm: true }));
      assert.equal(result.status, 409, result.text);
      assert.equal(result.body.retry, true);
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(await storage.listPiSources(), sources);
      assert.deepEqual(await storage.listPiEntries(sourceId), entries);
      assert.ok(await storage.get('retained-capture'));
    });
  });
}

for (const change of ['move into a subdirectory', 'rewrite an existing JSONL']) {
  test(`cleanup refuses when a missing session returns after discovery: ${change}`, async () => {
    await fixture(async ({ base, storage, dir }) => {
      const { file, source, path } = await importSource(base, storage, dir);
      const parked = join(dir, 'parked.jsonl');
      const nested = join(String(source.root), 'nested');
      await mkdir(nested);
      const restored = join(nested, 'different.jsonl');
      await writeFile(restored, '{"type":"session","version":3,"id":"other-session"}\n');
      await rename(file, parked);
      const before = await cleanupFixtureSnapshot(storage, dir, source);
      const cleanup = storage.cleanupMissingPiSource.bind(storage);
      storage.cleanupMissingPiSource = async (...args) => {
        if (change === 'move into a subdirectory') await rename(parked, restored);
        else await writeFile(restored, '{"type":"session","version":3,"id":"cleanup-session"}\n');
        return cleanup(...args);
      };
      const refused = await json(base, path, post({ confirm: true }));
      assert.equal(refused.status, 409, refused.text);
      assert.equal(refused.body.retry, true);
      assert.deepEqual(await readCleanupSnapshot(storage, dir, source), before);
    });
  });
}

test('cleanup rolls back when a source returns to a subdirectory already checked in the transaction', async (t) => {
  await fixture(async ({ base, storage, dir }) => {
    const { file, source, path } = await importSource(base, storage, dir);
    const parked = join(dir, 'parked.jsonl');
    const nested = join(String(source.root), 'nested');
    const restored = join(nested, 'restored.jsonl');
    await mkdir(nested);
    await rename(file, parked);
    const before = await cleanupFixtureSnapshot(storage, dir, source);
    const writer = new Storage(join(dir, 'loom.sqlite'));
    // Use the real storage transaction on this thread so the filesystem mutation can be
    // injected exactly after the original stat of the nested directory.
    let checksLeft = 0;
    storage.cleanupMissingPiSource = async (...args) => {
      checksLeft = args[3]?.inspected.filter((item) => item.path === nested).length ?? 0;
      assert.ok(checksLeft);
      return writer.cleanupMissingPiSource(...args);
    };
    const lstat = fs.lstatSync;
    let moved = false;
    const hook = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof lstat>) => {
      const result = lstat(...args);
      if (args[0] === nested && --checksLeft === 0) {
        fs.renameSync(parked, restored);
        moved = true;
      }
      return result;
    });
    syncBuiltinESMExports();
    try {
      const refused = await json(base, path, post({ confirm: true }));
      assert.equal(moved, true);
      assert.equal(refused.status, 409, refused.text);
      assert.equal(refused.body.retry, true);
      assert.deepEqual(await readCleanupSnapshot(storage, dir, source), before);
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
      writer.close();
    }
  });
});

async function readCleanupSnapshot(
  storage: AsyncStorage,
  dir: string,
  source: Awaited<ReturnType<typeof importSource>>['source'],
) {
  const db = new DatabaseSync(join(dir, 'loom.sqlite'), { readOnly: true });
  try {
    return {
      roots: db.prepare('SELECT * FROM pi_roots ORDER BY path').all(),
      markers: db.prepare('SELECT id FROM deleted_requests ORDER BY id').all(),
      refs: await storage.listPiSourceRefs(),
      entries: await storage.listPiEntries(String(source.id)),
      record: await storage.get('retained-capture'),
    };
  } finally {
    db.close();
  }
}

async function cleanupFixtureSnapshot(
  storage: AsyncStorage,
  dir: string,
  source: Awaited<ReturnType<typeof importSource>>['source'],
) {
  await storage.create({
    id: 'retained-capture',
    sessionId: String(source.sessionId),
    createdAt: '2026-01-01',
    request: { messages: [] },
  });
  await storage.complete('retained-capture', { status: 'complete', response: {}, rawResponse: '' });
  return readCleanupSnapshot(storage, dir, source);
}

test('cleanup retains history when a request starts uploading after worker dispatch', async () => {
  await fixture(async ({ base, storage, dir, server }) => {
    const { file, source, path } = await importSource(base, storage, dir);
    await rm(file);
    const before = await cleanupFixtureSnapshot(storage, dir, source);
    const db = new DatabaseSync(join(dir, 'loom.sqlite'));
    const dispatched = Promise.withResolvers<void>();
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (value, transfer) {
      if (value.method === 'cleanupMissingPiSource') {
        db.exec('BEGIN IMMEDIATE');
        dispatched.resolve();
      }
      return send.call(this, value, transfer);
    };
    const deleting = json(base, path, post({ confirm: true }));
    try {
      await Promise.race([
        dispatched.promise,
        deleting.then(() => assert.fail('Cleanup did not reach the worker')),
      ]);
      const arrived = new Promise<void>((resolve) => server.once('request', () => resolve()));
      const proxy = request(
        `${base}/proxy/${encodeURIComponent('http://127.0.0.1:1')}/chat/completions`,
        { method: 'POST', headers: { 'x-loom-session': 'cleanup-session' } },
      );
      proxy.on('error', () => {});
      proxy.write('{');
      try {
        await arrived;
        assert.deepEqual(
          db
            .prepare('SELECT id FROM records ORDER BY id')
            .all()
            .map((row) => row.id),
          ['retained-capture'],
        );
        db.exec('COMMIT');
        const refused = await deleting;
        assert.equal(refused.status, 409, refused.text);
        assert.equal(refused.body.retry, true);
        assert.deepEqual(await readCleanupSnapshot(storage, dir, source), before);
      } finally {
        proxy.destroy();
      }
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      Worker.prototype.postMessage = send;
      db.close();
      await deleting.catch(() => {});
    }
  });
});

test('cleanup retains data while a proxy request body is still arriving', async () => {
  await fixture(async ({ base, storage, dir, server }) => {
    const { file, source, path } = await importSource(base, storage, dir);
    await rm(file);
    const arrived = new Promise<void>((resolve) => {
      server.once('request', () => resolve());
    });
    const proxy = request(
      `${base}/proxy/${encodeURIComponent('http://127.0.0.1:1')}/chat/completions`,
      {
        method: 'POST',
        headers: { 'x-loom-session': 'cleanup-session' },
      },
    );
    proxy.on('error', () => {});
    proxy.write('{');
    await arrived;
    try {
      assert.equal((await json(base, path, post({ confirm: true }))).status, 409);
      assert.equal((await storage.listPiEntries(String(source.id))).length, 1);
    } finally {
      proxy.destroy();
    }
  });
});

test('cleanup waits for upstream completion and pending response persistence', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const { file, source, path } = await importSource(base, storage, dir);
    await rm(file);
    let endResponse!: () => void;
    let arrived!: () => void;
    const upstreamArrived = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const upstream = createServer((_req, res) => {
      endResponse = () =>
        res.end(
          JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
        );
      arrived();
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    assert.ok(address && typeof address !== 'string');
    let release!: () => void;
    let completing!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const completionStarted = new Promise<void>((resolve) => {
      completing = resolve;
    });
    const complete = storage.complete.bind(storage);
    storage.complete = async (...args) => {
      completing();
      await gate;
      return complete(...args);
    };
    const response = fetch(
      `${base}/proxy/${encodeURIComponent(`http://127.0.0.1:${address.port}`)}/chat/completions`,
      {
        ...post({ messages: [] }),
        headers: { 'content-type': 'application/json', 'x-loom-session': 'cleanup-session' },
      },
    );
    try {
      await upstreamArrived;
      assert.equal((await json(base, path, post({ confirm: true }))).status, 409);
      endResponse();
      await (await response).text();
      await completionStarted;
      assert.equal((await json(base, path, post({ confirm: true }))).status, 409);
      assert.equal((await storage.listPiEntries(String(source.id))).length, 1);
      release();
      for (let i = 0; i < 100; i++) {
        const rows = await storage.list();
        if (rows[0]?.status === 'complete') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal((await json(base, path, post({ confirm: true }))).status, 200);
      assert.deepEqual(await storage.list(), []);
    } finally {
      release();
      endResponse?.();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await response.catch(() => {});
    }
  });
});

test('cleanup refuses a new request that reached terminal storage after the scan', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const { file, source, path } = await importSource(base, storage, dir);
    await rm(file);
    const entries = await storage.listPiEntries(String(source.id));
    const markers = () => {
      const db = new DatabaseSync(join(dir, 'loom.sqlite'), { readOnly: true });
      try {
        return db.prepare('SELECT id FROM deleted_requests ORDER BY id').all();
      } finally {
        db.close();
      }
    };
    const before = markers();
    let newId: string | undefined;
    const completion = Promise.withResolvers<void>();
    const complete = storage.complete.bind(storage);
    storage.complete = (...args) => {
      const saved = complete(...args);
      completion.resolve(saved);
      return saved;
    };
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const cleanup = storage.cleanupMissingPiSource.bind(storage);
    storage.cleanupMissingPiSource = async (...args) => {
      entered();
      await gate;
      return cleanup(...args);
    };
    const upstream = createServer((_req, res) => {
      res.destroy();
    });
    upstream.on('connection', (socket) => socket.destroy());
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    assert.ok(address && typeof address !== 'string');
    const deleting = json(base, path, post({ confirm: true }));
    try {
      await started;
      // The proxy never refuses a model request because history cleanup is running; only the
      // unreachable upstream fails here. A local server that resets immediately avoids waiting
      // for the OS connect timeout on a closed loopback port.
      const forwarded = await json(
        base,
        `/proxy/${encodeURIComponent(`http://127.0.0.1:${address.port}`)}/chat/completions`,
        {
          ...post({ messages: [] }),
          headers: { 'content-type': 'application/json', 'x-loom-session': 'cleanup-session' },
          signal: AbortSignal.timeout(5000),
        },
      );
      assert.equal(forwarded.status, 502);
      // The upstream failure reaches the client before the terminal write necessarily commits.
      // Finish the capture before letting cleanup check for in-progress records.
      const deadline = AbortSignal.timeout(5000);
      const persisted = new Promise<void>((_, reject) => {
        deadline.addEventListener('abort', () => reject(deadline.reason), { once: true });
      });
      await Promise.race([completion.promise, persisted]);
      const rows = await storage.list();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.status, 'error');
      newId = rows[0]?.id;
    } finally {
      release();
      await deleting.catch(() => {});
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
    const refused = await deleting;
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.body.retry, true);
    assert.ok(newId);
    assert.equal((await storage.get(newId))?.status, 'error');
    assert.deepEqual(await storage.listPiEntries(String(source.id)), entries);
    assert.deepEqual(await storage.listPiSourceRefs(), [
      {
        id: source.id,
        sessionId: source.sessionId,
        path: source.path,
        root: source.root,
        identity: source.identity,
        status: source.status,
        activeGeneration: source.activeGeneration,
      },
    ]);
    assert.deepEqual(markers(), before);

    storage.cleanupMissingPiSource = cleanup;
    assert.equal((await json(base, path, post({ confirm: true }))).status, 200);
    assert.equal(await storage.get(newId), undefined);
    assert.deepEqual(
      markers().map((marker) => marker.id),
      [newId],
    );
  });
});

test('cleanup preserves history when a source returns or its root becomes inaccessible', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const { file, source, path } = await importSource(base, storage, dir);
    assert.equal((await json(base, path, post({ confirm: true }))).status, 409);
    await rm(file);
    await rm(join(dir, 'agent', 'sessions'), { recursive: true });
    assert.equal((await json(base, path, post({ confirm: true }))).status, 409);
    assert.equal((await storage.listPiEntries(String(source.id))).length, 1);
    assert.notEqual((await storage.listPiSources())[0]?.status, 'cleaned');
  });
});

test('hide rejects a source whose identity changes during its scan', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source-one', 'session-one');
    const list = storage.listPiSources.bind(storage);
    let calls = 0;
    storage.listPiSources = async () => {
      const sources = await list();
      calls++;
      return calls >= 2
        ? sources.map((source) => ({ ...source, identity: 'replacement' }))
        : sources;
    };
    const result = await json(base, '/api/pi/sessions/source-one/hide', post());
    assert.equal(result.status, 409);
    assert.deepEqual(await storage.listHiddenPiSessions(), []);
  });
});

test('hide records a verified file watermark including an incomplete tail', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const file = join(dir, 'agent', 'sessions', 'session.jsonl');
    const body =
      `${JSON.stringify({ type: 'session', id: 'watermark', version: 3 })}\n` +
      `${JSON.stringify({ type: 'message', id: 'a', parentId: null })}\n` +
      '{"type":';
    await writeFile(file, body);
    assert.equal((await json(base, '/api/pi/sync', post({ mode: 'all' }))).status, 202);
    for (let i = 0; i < 200 && (await storage.listPiSources()).length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const source = (await storage.listPiSources())[0];
    assert.ok(source);
    const result = await json(base, `/api/pi/sessions/${source.id}/hide`, post());
    assert.equal(result.status, 200);
    assert.equal(result.body.baselineEstablished, true);
    const listed = (await json(base, '/api/pi/sessions')).body;
    assert.equal(listed[0].hiddenBaselineEstablished, true);
    const hidden = (await storage.listHiddenPiSessions())[0];
    assert.equal(hidden?.sourceId, source.id);
    assert.equal(hidden?.baselineIdentity, source.identity);
    assert.equal(hidden?.baselineOffset, Buffer.byteLength(body));
    assert.equal(hidden?.baselineHash, createHash('sha256').update(body).digest('hex'));
    assert.equal(typeof hidden?.generation, 'number');
  });
});

test('hide and restore preserve history and reject deletion of available sources', async () => {
  await fixture(async ({ base, storage, dir }) => {
    await seed(storage, dir, 'source-one', 'session-one', 'one');
    const path = '/api/pi/sessions/source-one';
    const hide = await json(base, `${path}/hide`, post());
    assert.equal(hide.status, 200);
    assert.equal(hide.body.baselineEstablished, false);
    const hidden = await json(base, '/api/pi/sessions');
    assert.equal(hidden.body[0].hiddenBaselineEstablished, false);
    assert.equal(hidden.status, 200);
    assert.match(hidden.text, /source-one/);
    assert.match(hidden.text, /"hidden"\s*:\s*true/);
    const refused = await json(base, `${path}/delete-missing`, post());
    assert.ok(refused.status >= 400 && refused.status < 500);
    assert.ok((await json(base, `${path}/restore`, post())).status < 300);
    const restored = await json(base, path);
    assert.equal(restored.status, 200);
    assert.match(restored.text, /right-one/);
    assert.equal((await storage.listPiEntries('source-one')).length, 3);
  });
});

test('hide and restore proceed after a deleted corrupt session failure clears', async () => {
  await fixture(async ({ base, storage, dir }) => {
    const root = join(dir, 'agent', 'sessions');
    const keep = join(root, 'keep.jsonl');
    const bad = join(root, 'bad.jsonl');
    await writeFile(
      keep,
      `${JSON.stringify({ type: 'session', id: 'keep-session', version: 3 })}\n${JSON.stringify({
        type: 'message',
        id: 'u',
        parentId: null,
        message: { role: 'user', content: 'keep-me' },
      })}\n`,
    );
    await writeFile(bad, '{bad json}\n');
    assert.equal((await json(base, '/api/pi/sync', post({ mode: 'all' }))).status, 202);
    const waitFor = async (
      predicate: (value: Awaited<ReturnType<typeof storage.getPiSyncState>>) => boolean,
    ) => {
      for (let n = 0; n < 500; n++) {
        const state = await storage.getPiSyncState();
        if (predicate(state)) return state;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail('sync did not reach the expected state');
    };
    await waitFor((state) => state?.phase === 'failed' && state.failed === 1);
    const source = (await storage.listPiSources()).find(
      (item) => item.sessionId === 'keep-session',
    );
    assert.ok(source);

    await rm(bad);
    const hide = await json(base, `/api/pi/sessions/${source.id}/hide`, post());
    assert.equal(hide.status, 200, hide.text);
    const restored = await json(base, `/api/pi/sessions/${source.id}/restore`, post());
    assert.equal(restored.status, 200, restored.text);
    const state = await storage.getPiSyncState();
    assert.equal(state?.phase, 'idle');
    assert.equal(state?.failed, 0);
    assert.equal(state?.error, null);
  });
});
