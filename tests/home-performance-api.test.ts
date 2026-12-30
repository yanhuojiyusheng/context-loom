import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay, setImmediate as nextTurn } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { AsyncStorage } from '../src/async-storage.ts';
import { DetailService } from '../src/detail-service.ts';
import { HomeIndex, type HomeSessionRow } from '../src/home-index.ts';
import type { EncodeOptions } from '../src/json-encode.ts';
import { PiPayloadStore } from '../src/pi-payload.ts';
import { ReadDeadlineError, readScope, runRead } from '../src/read-deadline.ts';
import { createLoomServer } from '../src/server.ts';
import { isTransientStorageError } from '../src/storage-errors.ts';
import { createStorageSchema } from '../src/storage-schema.ts';

async function fixture(
  run: (storage: AsyncStorage, base: string, shutdown: () => Promise<void>) => Promise<void>,
  options: {
    readTimeoutMs?: number;
    overviewTimeoutMs?: number;
    encode?: EncodeOptions;
    readWorkers?: number;
    piRoots?: string[];
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-home-perf-api-'));
  const storage = new AsyncStorage(
    join(dir, 'loom.sqlite'),
    false,
    options.readWorkers ? { readWorkers: options.readWorkers } : undefined,
  );
  const server = createLoomServer({
    dataDir: dir,
    storage,
    piRoots: options.piRoots ?? [],
    ...options,
  });
  let stopped: Promise<void> | undefined;
  const shutdown = () => {
    server.closeAllConnections();
    stopped ??= new Promise<void>((resolve) => server.close(() => resolve())).then(() =>
      server.shutdown(),
    );
    return stopped;
  };
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await run(storage, `http://127.0.0.1:${address.port}`, shutdown);
  } finally {
    await shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}
async function waitForPiSync(storage: AsyncStorage, base: string, expectedSources: number) {
  const syncRes = await fetch(`${base}/api/pi/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'all' }),
  });
  assert.equal(syncRes.status, 202);
  const deadline = Date.now() + 30_000;
  let piSources = await storage.listPiSources();
  let state = await storage.getPiSyncState();
  while (
    (piSources.length < expectedSources ||
      !state ||
      state.phase !== 'idle' ||
      state.completed < expectedSources) &&
    Date.now() < deadline
  ) {
    await delay(30);
    piSources = await storage.listPiSources();
    state = await storage.getPiSyncState();
  }
  assert.equal(piSources.length, expectedSources, JSON.stringify(state));
  assert.equal(state?.phase, 'idle', JSON.stringify(state));
  assert.ok((state?.completed ?? 0) >= expectedSources, JSON.stringify(state));
  return piSources;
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

for (const rollback of ['ABORT', 'ROLLBACK'] as const) {
  test(`a failing home session reports its SQLite ${rollback} error and lets later sessions refresh`, async () => {
    await fixture(async (storage, base, shutdown) => {
      await add(storage, 'poisoned', 0);
      await add(storage, 'healthy', 1);
      const status = async () =>
        (await (await fetch(`${base}/api/status`)).json()) as {
          dataDir: string;
          warnings: string[];
        };
      const db = new DatabaseSync(join((await status()).dataDir, 'loom.sqlite'));
      const homeWorker = () => (storage as unknown as { homeWorker?: Worker }).homeWorker;
      const refresh = () =>
        runRead(new AbortController().signal, () => storage.refreshHomeCache(1), 2000);
      try {
        db.exec(`CREATE TRIGGER fail_poisoned_home BEFORE INSERT ON home_session_rows
          WHEN NEW.session_id = 'poisoned' BEGIN SELECT RAISE(${rollback}, 'poisoned home row'); END;`);
        const failure = assert.rejects(refresh(), {
          message: 'poisoned home row',
          code: 'ERR_SQLITE_ERROR',
        });
        const queuedRefresh = refresh();
        await nextTurn();
        const worker = homeWorker();
        const [, queued] = await Promise.all([failure, queuedRefresh]);
        assert.ok(worker);
        assert.deepEqual(queued, { updated: 1, pending: 1 });
        assert.equal(homeWorker(), worker);
        await add(storage, 'later', 2);
        const page = async () => {
          const response = await fetch(`${base}/api/home/sessions?format=summary`);
          assert.equal(response.status, 200);
          return (await response.json()) as { rows: { sessionId: string }[]; pending: number };
        };
        const readUntil = async (check: () => Promise<boolean>) => {
          const deadline = performance.now() + 5000;
          while (!(await check())) {
            assert.ok(performance.now() < deadline, 'home refresh did not finish');
            await delay(20);
          }
        };
        await page();
        await readUntil(async () =>
          (await status()).warnings.some((warning) =>
            warning.includes('Home index update failed: poisoned home row'),
          ),
        );
        await readUntil(async () => (await page()).rows.some((row) => row.sessionId === 'later'));
        assert.equal(homeWorker(), worker);
        db.exec('DROP TRIGGER fail_poisoned_home');
        await readUntil(async () => (await page()).pending === 0);
        assert.deepEqual((await page()).rows.map((row) => row.sessionId).sort(), [
          'healthy',
          'later',
          'poisoned',
        ]);
        await shutdown();
      } finally {
        db.close();
      }
    });
  });
}

test('a session that changes during indexing lets the next dirty session refresh', async () => {
  await fixture(async (storage, base) => {
    await add(storage, 'hot', 0);
    await add(storage, 'quiet', 1);
    const { dataDir } = (await (await fetch(`${base}/api/status`)).json()) as { dataDir: string };
    using db = new DatabaseSync(join(dataDir, 'loom.sqlite'));
    // Force every indexed copy of the busy session to leave another revision pending.
    db.exec(`CREATE TRIGGER change_hot_home AFTER INSERT ON home_session_rows
      WHEN NEW.session_id = 'hot' BEGIN
        UPDATE home_cache_dirty SET revision=revision+1 WHERE session_id='hot';
      END;`);
    assert.deepEqual(await storage.refreshHomeCache(1), { updated: 1, pending: 2 });
    assert.deepEqual(await storage.refreshHomeCache(1), { updated: 1, pending: 1 });
    assert.deepEqual(
      db
        .prepare('SELECT session_id FROM home_cache_dirty')
        .all()
        .map((row) => row.session_id),
      ['hot'],
    );
    db.exec('DROP TRIGGER change_hot_home');
    assert.deepEqual(await storage.refreshHomeCache(1), { updated: 1, pending: 0 });
  });
});

test('a busy home index retries after the write lock clears without reporting a failure', async () => {
  await fixture(async (storage, base) => {
    await storage.refreshHomeCache(1);
    await add(storage, 'busy-home', 1);
    const status = () => fetch(`${base}/api/status`).then((response) => response.json());
    const writer = new DatabaseSync(join((await status()).dataDir, 'loom.sqlite'));
    const contended = Promise.withResolvers<void>();
    const refresh = storage.refreshHomeCache.bind(storage);
    storage.refreshHomeCache = async (limit) => {
      try {
        return await refresh(limit);
      } catch (error) {
        if (isTransientStorageError(error)) contended.resolve();
        throw error;
      }
    };
    const page = async () => {
      const response = await fetch(`${base}/api/home/sessions?format=summary`);
      assert.equal(response.status, 200);
      return (await response.json()) as { pending: number; rows: { sessionId: string }[] };
    };
    try {
      writer.exec('BEGIN IMMEDIATE');
      assert.equal((await page()).pending, 1);
      await Promise.race([
        contended.promise,
        delay(5000, undefined, { ref: false }).then(() =>
          assert.fail('write lock was not observed'),
        ),
      ]);
      assert.equal((await page()).pending, 1);
      writer.exec('ROLLBACK');
      const deadline = performance.now() + 5000;
      for (;;) {
        const current = await page();
        if (current.pending === 0) {
          assert.deepEqual(
            current.rows.map((row) => row.sessionId),
            ['busy-home'],
          );
          break;
        }
        assert.ok(performance.now() < deadline, 'home index did not catch up');
        await delay(20);
      }
      assert(
        !(await status()).warnings.some((warning: string) =>
          warning.includes('Home index update failed'),
        ),
      );
    } finally {
      writer.close();
    }
  });
});

test('a synchronous read cannot return success after its deadline', async () => {
  const lock = new Int32Array(new SharedArrayBuffer(4));
  let signal: AbortSignal | undefined;
  await assert.rejects(
    runRead(
      new AbortController().signal,
      async () => {
        signal = readScope.getStore();
        Atomics.wait(lock, 0, 0, 40);
        return 'late';
      },
      5,
    ),
    ReadDeadlineError,
  );
  assert.ok(signal?.aborted);
});

test('a read answers 503 before finishing the response body it serializes', async () => {
  let handedOver = 0;
  let finished = false;
  let stall = true;
  const records = Array.from({ length: 60_000 }, (_, index) => ({
    id: `record-${index}`,
    sessionId: 'deadline',
    branchId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    question: { goalId: 'goal', objective: 'q'.repeat(80) },
    error: null,
    status: 'complete',
    summary: { blob: 'x'.repeat(200) },
  }));
  await fixture(
    async (storage, base) => {
      const list = storage.list.bind(storage);
      const small = records.slice(0, 1);
      let big = true;
      storage.list = async () => (big ? records : small);
      try {
        const path = `${base}/api/requests?session=deadline`;
        const expired = await fetch(path, { signal: AbortSignal.timeout(15_000) });
        assert.equal(expired.status, 503);
        assert.equal((await expired.json()).retry, true);
        // 确定性证据：第二次交出控制权时故意睡过读取期限，所以 503 只能在序列化中途产生；
        // 整页有 6 万个元素，若先序列化完再报错，这里的计数会远超 2。
        assert.equal(handedOver, 2, 'the read waited for the whole body to be serialized');
        assert.equal(finished, false, 'the 503 arrived only after the whole body was serialized');
        stall = false;
        big = false;
        const retry = await fetch(path);
        assert.equal(retry.status, 200);
        const body = (await retry.json()) as Record<string, unknown>[];
        assert.equal(body.length, 1);
        assert.equal(body[0]?.id, 'record-0');
      } finally {
        storage.list = list;
      }
    },
    {
      readTimeoutMs: 3000,
      encode: {
        chunkBytes: 128,
        yield: async () => {
          handedOver++;
          // 期限 3000ms；第二次交接处睡 3300ms，到期必然发生在编码途中：这不依赖机器快慢，
          // 只要求编码开始前的那 3 秒对于一次本地请求足够宽裕。
          if (stall && handedOver === 2) {
            await new Promise((resolve) => setTimeout(resolve, 3300));
            finished = true;
          } else await new Promise((resolve) => setImmediate(resolve));
        },
      },
    },
  );
});

test('blocked list and streamed detail reads reach a retryable deadline', async () => {
  await fixture(
    async (storage, base) => {
      const id = await add(storage, 'deadline', 1);
      await storage.get(id);
      const gate = Promise.withResolvers<void>();
      const list = storage.list.bind(storage);
      const previous = storage.previousRecordId.bind(storage);
      storage.list = async (...args) => {
        await gate.promise;
        return list(...args);
      };
      storage.previousRecordId = async (...args) => {
        await gate.promise;
        return previous(...args);
      };
      try {
        const settings = { signal: AbortSignal.timeout(5000) };
        const result = await fetch(`${base}/api/requests?session=deadline`, settings);
        assert.equal(result.status, 503);
        assert.equal((await result.json()).retry, true);
        const detail = await fetch(`${base}/api/requests/${id}?stream=1`, {
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(detail.status, 200);
        const frames = (await detail.text())
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        assert.equal(frames[0].type, 'record');
        assert.equal(frames[1].type, 'metrics-error');
        assert.equal(frames[1].retry, true);
        storage.list = list;
        storage.previousRecordId = previous;
        assert.equal((await fetch(`${base}/api/requests?session=deadline`)).status, 200);
      } finally {
        gate.resolve();
      }
    },
    { readTimeoutMs: 1000 },
  );
});

test('disconnects and repeated deadlines retire active readers and allow a fresh read', async (t) => {
  await fixture(
    async (storage, base) => {
      await add(storage, 'reader', 1);
      assert.equal((await fetch(`${base}/api/requests?session=reader`)).status, 200);
      const original = Worker.prototype.postMessage;
      let dispatched = Promise.withResolvers<Worker>();
      let blocked = true;
      const post = t.mock.method(
        Worker.prototype,
        'postMessage',
        function (this: Worker, ...args: Parameters<Worker['postMessage']>) {
          if (blocked && args[0]?.method === 'list') dispatched.resolve(this);
          else original.apply(this, args);
        },
      );
      const url = `${base}/api/requests?session=reader`;
      const deadline = () => AbortSignal.timeout(4000);
      const retired = new Set<Worker>();
      try {
        for (const disconnect of [true, false, false, false]) {
          dispatched = Promise.withResolvers<Worker>();
          const controller = new AbortController();
          const response = fetch(url, { signal: AbortSignal.any([controller.signal, deadline()]) });
          void response.catch(() => {});
          const worker = await Promise.race([
            dispatched.promise,
            delay(4000, undefined, { ref: false }).then(() => assert.fail('read never dispatched')),
          ]);
          assert(!retired.has(worker), 'cancelled readers must not receive another read');
          const exit = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
          if (disconnect) {
            controller.abort();
            await assert.rejects(response, { name: 'AbortError' });
          } else {
            const retry = await response;
            assert.equal(retry.status, 503);
            assert.equal((await retry.json()).retry, true);
          }
          await Promise.race([
            exit,
            delay(4000, undefined, { ref: false }).then(() => assert.fail('reader did not exit')),
          ]);
          retired.add(worker);
        }
        blocked = false;
        const fresh = await fetch(url, { signal: deadline() });
        assert.equal(fresh.status, 200);
        assert.equal((await fresh.json()).length, 1);
      } finally {
        post.mock.restore();
      }
    },
    // Allow a replacement worker to start under full-suite concurrency before testing its deadline.
    { readTimeoutMs: 2000 },
  );
});

test('a shared reader retirement gives the queued HTTP read a distinct retryable result', async (t) => {
  await fixture(
    async (storage, base) => {
      await add(storage, 'shared-reader', 1);
      await storage.list();
      const reader = (storage as unknown as { reader: { worker: Worker; interactive: object[] } })
        .reader;
      const dispatched = Promise.withResolvers<void>();
      const exited = new Promise<void>((resolve) => reader.worker.once('exit', () => resolve()));
      const post = t.mock.method(reader.worker, 'postMessage', () => dispatched.resolve());
      const controller = new AbortController();
      const client = new AbortController();
      const url = `${base}/api/requests?session=shared-reader`;
      const settings = () => ({
        signal: AbortSignal.any([client.signal, AbortSignal.timeout(8000)]),
      });
      try {
        const expired = runRead(controller.signal, () => storage.list(['shared-reader']), 2000);
        const deadline = assert.rejects(expired, ReadDeadlineError);
        void deadline.catch(() => {});
        await Promise.race([
          dispatched.promise,
          deadline.then(() => assert.fail('no active read')),
        ]);
        const bystander = fetch(url, settings());
        void bystander.catch(() => {});
        while (!reader.interactive.length) {
          await Promise.race([
            nextTurn(),
            deadline.then(() => assert.fail('the bystander never queued on the same reader')),
          ]);
        }
        await add(storage, 'shared-reader', 2);
        assert.equal(
          reader.interactive.length,
          1,
          'write must finish while the shared reader is busy',
        );
        const response = await bystander;
        await deadline;
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), {
          error: 'Shared read worker was retired. Please retry.',
          retry: true,
        });
        const fresh = await fetch(url, settings());
        assert.equal(fresh.status, 200);
        assert.equal((await fresh.json()).length, 2);
        await Promise.race([
          exited,
          delay(1000, undefined, { ref: false }).then(() =>
            assert.fail('retired reader did not exit'),
          ),
        ]);
        assert.notEqual((storage as unknown as { reader: unknown }).reader, reader);
      } finally {
        controller.abort();
        client.abort();
        post.mock.restore();
      }
    },
    { readTimeoutMs: 6000, readWorkers: 1 },
  );
});

for (const target of ['listPiSources', 'listPiEntriesBatch']) {
  test(`blocked Pi detail ${target} retires readers without holding up writes`, async (t) => {
    await fixture(
      async (storage, base) => {
        await storage.putPiSource({
          id: 'history',
          sessionId: 'history-session',
          path: '/fixture/history.jsonl',
          root: '/fixture',
          identity: 'history-fixture',
          status: 'available',
        });
        await storage.commitPiBatch({
          sourceId: 'history',
          generation: 0,
          expectedOffset: 0,
          offset: 1,
          entries: [
            {
              id: 'u',
              parentId: null,
              type: 'message',
              timestamp: null,
              offset: 0,
              raw: { type: 'message', id: 'u', message: { role: 'user', content: 'old request' } },
            },
          ],
        });
        await storage.getPiSourceRef('history');
        let withheld: { worker: Worker; args: Parameters<Worker['postMessage']> } | undefined;
        let dispatched = Promise.withResolvers<Worker>();
        const original = Worker.prototype.postMessage;
        const post = t.mock.method(
          Worker.prototype,
          'postMessage',
          function (this: Worker, ...args: Parameters<Worker['postMessage']>) {
            if (args[0]?.method === target) {
              withheld = { worker: this, args };
              dispatched.resolve(this);
            } else original.apply(this, args);
          },
        );
        const settings = () => ({ signal: AbortSignal.timeout(5000) });
        const url = `${base}/api/pi/sessions/history`;
        const retired = new Set<Worker>();
        try {
          for (let index = 0; index < 4; index++) {
            dispatched = Promise.withResolvers<Worker>();
            const response = fetch(url, settings());
            void response.catch(() => {});
            const worker = await Promise.race([
              dispatched.promise,
              response.then(() => assert.fail(`${target} was never dispatched`)),
            ]);
            assert(!retired.has(worker));
            const exit = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
            const retry = await response;
            assert.equal(retry.status, 503);
            assert.equal((await retry.json()).retry, true);
            await Promise.race([
              add(storage, 'after-deadline', index),
              delay(5000, undefined, { ref: false }).then(() =>
                assert.fail('history held up a write'),
              ),
            ]);
            await Promise.race([
              exit,
              delay(5000, undefined, { ref: false }).then(() => assert.fail('reader did not exit')),
            ]);
            retired.add(worker);
            withheld = undefined;
          }
        } finally {
          post.mock.restore();
          // The old implementation leaves a withheld writer job; release it to close the fixture.
          if (withheld) original.apply(withheld.worker, withheld.args);
        }
        const fresh = await fetch(url, settings());
        assert.equal(fresh.status, 200);
        assert.equal((await fresh.json()).projection.path.at(-1).id, 'u');
      },
      { readTimeoutMs: 2000 },
    );
  });
}

test('a late Pi payload cannot evict a fresh payload used for thinking details', async (t) => {
  await fixture(
    async (storage, base) => {
      const gate = Promise.withResolvers<void>();
      const resumed = Promise.withResolvers<void>();
      const keys = Array.from({ length: 5 }, (_, index) => String(index).padStart(16, '0'));
      const reads: string[] = [];
      const read = t.mock.method(PiPayloadStore.prototype, 'read', async (key: string) => {
        reads.push(key);
        if (key === keys[0]) {
          await gate.promise;
          resumed.resolve();
        }
        return JSON.stringify({ payload: { messages: [assistant('fixture thinking')] } });
      });
      function assistant(reasoning?: string) {
        return {
          role: 'assistant',
          content: '',
          ...(reasoning ? { reasoning } : {}),
          tool_calls: [
            { id: 'call', type: 'function', function: { name: 'read', arguments: '{}' } },
          ],
        };
      }
      try {
        const urls = [];
        for (const key of keys) {
          const id = randomUUID();
          await storage.create({
            id,
            sessionId: 'payload-deadline',
            createdAt: new Date().toISOString(),
            request: { messages: [assistant()] },
            summary: { piRequest: key },
          });
          urls.push(`${base}/api/requests/${id}`);
        }
        await storage.get(urls[0]?.split('/').at(-1) ?? '');
        const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(5000) });
        const retry = await get(urls[0] as string);
        assert.equal(retry.status, 503);
        for (const url of urls.slice(1)) {
          const result = await get(url);
          assert.equal(result.status, 200);
          assert.equal((await result.json()).piThinkingSource, 'pi-request');
        }
        gate.resolve();
        await resumed.promise;
        await nextTurn();
        const cached = await get(urls[1] as string);
        assert.equal(cached.status, 200);
        assert.deepEqual(reads, keys);
      } finally {
        gate.resolve();
        read.mock.restore();
      }
    },
    { readTimeoutMs: 800 },
  );
});

test('a read deadline leaves a long proxy stream and its committed record intact', async () => {
  const finalChunk =
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const gate = Promise.withResolvers<void>();
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"index":0,"delta":{"content":"long reply"}}]}\n\n');
    void gate.promise.then(() => res.end(finalChunk));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  try {
    await fixture(
      async (storage, base) => {
        const list = storage.list.bind(storage);
        const settings = { signal: AbortSignal.timeout(4000) };
        const url = `${base}/proxy/${encodeURIComponent(`http://127.0.0.1:${address.port}/v1`)}/chat/completions`;
        const forwarded = await fetch(url, {
          ...settings,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'fixture' }] }),
        });
        assert.equal(forwarded.status, 200);
        const id = forwarded.headers.get('x-loom-record-id');
        assert(id);
        const blocked = Promise.withResolvers<Awaited<ReturnType<AsyncStorage['list']>>>();
        try {
          storage.list = () => blocked.promise;
          const result = await fetch(`${base}/api/requests`, settings);
          assert.equal(result.status, 503);
          assert.equal((await result.json()).retry, true);
          gate.resolve();
          assert.match(await forwarded.text(), /long reply[\s\S]*\[DONE\]/);
          const deadline = Date.now() + 4000;
          for (;;) {
            const saved = await storage.get(id);
            if (saved?.status === 'complete') {
              assert.match(saved.rawResponse ?? '', /long reply/);
              break;
            }
            assert(Date.now() < deadline, 'the proxy response did not commit');
            await delay(20);
          }
        } finally {
          storage.list = list;
          blocked.resolve([]);
        }
      },
      { readTimeoutMs: 200 },
    );
  } finally {
    gate.resolve();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('a blocked background snapshot cannot overwrite a newer one or delay shutdown', async () => {
  await fixture(
    async (storage, base, shutdown) => {
      await storage.list();
      const started = Promise.withResolvers<void>();
      const late =
        Promise.withResolvers<Awaited<ReturnType<AsyncStorage['homeOverviewSnapshot']>>>();
      const warming =
        Promise.withResolvers<Awaited<ReturnType<AsyncStorage['refreshHomeCache']>>>();
      let reads = 0;
      storage.homeOverviewSnapshot = () => {
        if (++reads === 1) return late.promise;
        return Promise.resolve({ totals: null, generatedAt: 'new', stale: false });
      };
      storage.refreshHomeCache = () => {
        started.resolve();
        return warming.promise;
      };
      try {
        const old = await fetch(`${base}/api/home/overview`, { signal: AbortSignal.timeout(5000) });
        assert.equal(old.status, 503);
        const fresh = await (await fetch(`${base}/api/home/overview`)).json();
        assert.equal(fresh.generatedAt, 'new');
        const summary = await fetch(`${base}/api/home/sessions?format=summary`, {
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(summary.status, 200);
        await Promise.race([
          started.promise,
          delay(2000, undefined, { ref: false }).then(() => assert.fail('warming did not start')),
        ]);
        late.resolve({ totals: null, generatedAt: 'late', stale: false });
        const kept = await (await fetch(`${base}/api/home/overview`)).json();
        assert.equal(kept.generatedAt, 'new');
        await Promise.race([
          shutdown(),
          delay(2000, undefined, { ref: false }).then(() => assert.fail('shutdown timed out')),
        ]);
      } finally {
        late.resolve({ totals: null, generatedAt: 'late', stale: false });
        warming.resolve({ updated: 0, pending: 0 });
      }
    },
    { readTimeoutMs: 1000 },
  );
});

test('legacy cost totals return a retryable deadline when the shared overview expires first', async () => {
  await fixture(
    async (storage, base) => {
      await add(storage, 'a', 1);
      const listTotals = storage.listSessionCostTotals.bind(storage);
      const expected = await listTotals();
      const started = Promise.withResolvers<AbortSignal>();
      const gate = Promise.withResolvers<typeof expected>();
      let calls = 0;
      storage.listSessionCostTotals = () => {
        if (++calls !== 1) return listTotals();
        const signal = readScope.getStore();
        assert.ok(signal);
        started.resolve(signal);
        return gate.promise;
      };
      const get = (path: string) => fetch(`${base}${path}`, { signal: AbortSignal.timeout(5000) });
      try {
        const overview = await get('/api/home/overview');
        assert.equal(overview.status, 200);
        assert.equal((await overview.json()).refreshing, true);
        const signal = await started.promise;
        assert.equal(signal.aborted, false);
        const joined = await get('/api/cost-totals');
        assert.equal(joined.status, 503);
        assert.deepEqual(await joined.json(), {
          error: 'Read deadline expired. Please retry.',
          retry: true,
        });
        assert.equal(signal.aborted, true);
        assert.equal(calls, 1);
        const retry = await get('/api/cost-totals');
        assert.equal(retry.status, 200);
        assert.deepEqual(await retry.json(), expected);
        assert.equal(calls, 2);
      } finally {
        gate.resolve(expected);
      }
    },
    { readTimeoutMs: 1000, overviewTimeoutMs: 1000 },
  );
});

test('background overview finishes past the HTTP read deadline while legacy reads stay bounded', async () => {
  await fixture(
    async (storage, base) => {
      await add(storage, 'a', 1);
      const old = await storage.listSessionCostTotals();
      await add(storage, 'a', 2);
      const original = storage.listSessionCostTotals.bind(storage);
      const started = Promise.withResolvers<AbortSignal>();
      const gate = Promise.withResolvers<void>();
      let calls = 0;
      storage.listSessionCostTotals = async () => {
        calls++;
        const signal = readScope.getStore();
        assert.ok(signal);
        started.resolve(signal);
        await gate.promise;
        return original();
      };
      try {
        // 并发重压下首次读取可能冷启动读 worker 而超出读 deadline，重试可重试的 503。
        const initialDeadline = Date.now() + 20_000;
        let initialRes = await fetch(`${base}/api/home/overview`);
        while (initialRes.status === 503 && Date.now() < initialDeadline) {
          const body = (await initialRes.json().catch(() => ({}))) as { retry?: boolean };
          if (body.retry !== true) break;
          await delay(50);
          initialRes = await fetch(`${base}/api/home/overview`);
        }
        assert.equal(initialRes.status, 200);
        const initial = await initialRes.json();
        assert.deepEqual(initial.totals, old);
        assert.equal(initial.refreshing, true);
        const signal = await started.promise;
        const legacy = await fetch(`${base}/api/cost-totals`, {
          signal: AbortSignal.timeout(30_000),
        });
        assert.equal(legacy.status, 503);
        assert.deepEqual(await legacy.json(), {
          error: 'Read deadline expired. Please retry.',
          retry: true,
        });
        // 前台旧接口超时退回后，后台汇总仍应继续运行，不被 10 秒读超时掐断。
        assert.equal(signal.aborted, false);
        gate.resolve();
        const deadline = Date.now() + 20_000;
        let snapshot = await (await fetch(`${base}/api/home/overview`)).json();
        while ((snapshot.totals?.[0]?.count !== 2 || snapshot.stale) && Date.now() < deadline) {
          await delay(20);
          snapshot = await (await fetch(`${base}/api/home/overview`)).json();
        }
        assert.equal(snapshot.totals?.[0]?.count, 2);
        assert.equal(snapshot.error, null);
        assert.equal(snapshot.stale, false);
        assert.equal(calls, 1);
      } finally {
        gate.resolve();
      }
    },
    { readTimeoutMs: 3000, overviewTimeoutMs: 10_000 },
  );
});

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

test('home overview publishes a snapshot while live request writes keep the queue full', async () => {
  await fixture(
    async (storage, base) => {
      for (let n = 0; n < 12; n++) await add(storage, `overview-${n}`, n);
      const old = await storage.listSessionCostTotals();
      assert.equal(old.length, 12);
      await add(storage, 'overview-new', 12);
      let writing = true;
      let written = 0;
      const stopWrites = AbortSignal.timeout(4000);
      // Keep several real create/complete operations queued at all times until the snapshot arrives.
      const writes = Promise.all(
        Array.from({ length: 12 }, async () => {
          while (writing && !stopWrites.aborted) {
            await add(storage, 'concurrent', 13);
            written++;
          }
        }),
      );
      const overview = () => fetch(`${base}/api/home/overview`).then((response) => response.json());
      try {
        let snapshot = await overview();
        while (
          snapshot.generatedAt &&
          snapshot.totals.length < 14 &&
          !snapshot.error &&
          !stopWrites.aborted
        ) {
          await delay(20);
          snapshot = await overview();
        }
        assert.equal(snapshot.error, null);
        assert.equal(
          snapshot.totals.length,
          14,
          'the latest snapshot must include both new sessions',
        );
        assert.ok(written > 0, 'live writes must continue during the calculation');
        assert.equal(stopWrites.aborted, false, 'the refresh waited for the writer to stop');
      } finally {
        writing = false;
        await writes;
      }
    },
    { readTimeoutMs: 2000 },
  );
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

test('record details remain retryable when all Pi thinking slots are occupied', async (t) => {
  await fixture(async (storage, base) => {
    await storage.putPiSource({
      id: 'thinking-source',
      sessionId: 'thinking',
      path: '/fixture/thinking.jsonl',
      root: '/fixture',
      identity: 'thinking-fixture',
      status: 'available',
    });
    await storage.commitPiBatch({
      sourceId: 'thinking-source',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [
        {
          id: 'a',
          parentId: null,
          type: 'message',
          timestamp: null,
          offset: 0,
          raw: {
            type: 'message',
            id: 'a',
            message: {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'stored thinking' },
                { type: 'toolCall', id: 'call-1', name: 'read', arguments: {} },
              ],
            },
          },
        },
      ],
    });
    const ids = Array.from({ length: 8 }, () => randomUUID());
    const retryId = randomUUID();
    for (const [index, id] of [...ids, retryId].entries()) {
      await storage.create({
        id,
        sessionId: 'thinking',
        // Distinct branches occupy all 8 projection slots while identical branches share one job.
        branchId: id === retryId ? 'a' : `branch-${index}`,
        createdAt: '2026-11-25T00:00:00Z',
        request: {
          messages: [
            { role: 'user', content: 'request body' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call-1', type: 'function', function: { name: 'read', arguments: '{}' } },
              ],
            },
          ],
        },
      });
    }
    const admitted = Promise.withResolvers<void>();
    const historyThinking = DetailService.prototype.historyThinking;
    let submissions = 0;
    const observe = t.mock.method(
      DetailService.prototype,
      'historyThinking',
      function (this: DetailService, ...args: Parameters<typeof historyThinking>) {
        const job = historyThinking.apply(this, args);
        if (++submissions === 8) admitted.resolve();
        return job;
      },
    );
    const send = Worker.prototype.postMessage;
    let held: { worker: Worker; args: Parameters<Worker['postMessage']> } | undefined;
    const post = t.mock.method(
      Worker.prototype,
      'postMessage',
      function (this: Worker, ...args: Parameters<Worker['postMessage']>) {
        if (args[0]?.kind === 'thinking') held = { worker: this, args };
        else send.apply(this, args);
      },
    );
    const read = (id: string, stream = '') =>
      fetch(`${base}/api/requests/${id}${stream}`, { signal: AbortSignal.timeout(15_000) });
    const waiting = Promise.all(ids.map((id) => read(id).then((response) => response.text())));
    void waiting.catch(() => {});
    try {
      await Promise.race([
        admitted.promise,
        waiting.then(() => assert.fail('thinking slots did not fill')),
      ]);
      assert.ok(held);
      const json = await read(retryId);
      assert.equal(json.status, 503);
      assert.equal((await json.json()).retry, true);
      const stream = await read(retryId, '?stream=1');
      assert.equal(stream.status, 200);
      const frames = (await stream.text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        frames.map((frame) => frame.type),
        ['record', 'metrics-error'],
      );
      assert.equal(frames[0].record.request.messages[0].content, 'request body');
      assert.equal(frames[1].retry, true);
      assert.match(frames[1].error, /busy/);
    } finally {
      observe.mock.restore();
      post.mock.restore();
      if (held) send.apply(held.worker, held.args);
      await waiting;
    }
    const recovered = await read(retryId);
    assert.equal(recovered.status, 200);
    const detail = await recovered.json();
    assert.equal(detail.piThinking[1], 'stored thinking');
    assert.ok(detail.tokens);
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

test('compact home summary filters sessions by title with sorting and pagination', async () => {
  await fixture(async (storage, base) => {
    const put = async (
      session: string,
      n: number,
      summary: Record<string, unknown>,
      question?: { goalId: string; objective: string | null },
    ) => {
      const id = randomUUID();
      await storage.create({
        id,
        sessionId: session,
        createdAt: `2026-11-14T00:00:${String(n).padStart(2, '0')}Z`,
        request: { messages: [{ role: 'user', content: `question ${n}` }] },
        summary,
        ...(question ? { question } : {}),
      });
      await storage.complete(id, {
        status: 'complete',
        rawResponse: 'raw',
        response: {
          model: 'test',
          messages: [{ role: 'assistant', content: 'reply' }],
          usage: null,
        },
        summary: { responseModel: 'test', complete: true },
      });
    };
    await put('s-named', 1, { sessionName: '阿宁#1', firstUser: '隐藏的旧问题' });
    await put('s-named', 2, { sessionName: '阿宁#1', firstUser: '隐藏的旧问题' });
    await put('s-user', 3, { firstUser: '排查 Context Loom 缓存命中率问题' });
    await put(
      's-audit',
      4,
      { firstUser: 'audit prompt' },
      { goalId: 'g-1', objective: '修复缓存统计' },
    );
    await put('s-subagent', 5, {
      sessionName: 'subagent-researcher-12345678-1234-1234-1234-1234567890ab',
      firstUser: 'Task: 分析缓存折线图',
    });
    await put('fallback-alpha-id', 6, {});
    await storage.homeSummaryPage(0, 20);
    while ((await storage.refreshHomeCache(10)).pending) {}

    // Case-insensitive + multi-term search across firstUser, audit, and subagent titles.
    const cacheSearch = await (
      await fetch(
        `${base}/api/home/sessions?format=summary&sort=updated&dir=desc&q=${encodeURIComponent('缓存')}`,
      )
    ).json();
    assert.equal(cacheSearch.total, 3);
    assert.deepEqual(
      cacheSearch.rows.map((row: { sessionId: string }) => row.sessionId),
      ['s-subagent', 's-audit', 's-user'],
    );

    // Pagination works on filtered results.
    const page1 = await (
      await fetch(
        `${base}/api/home/sessions?format=summary&sort=updated&dir=desc&page=1&limit=2&q=${encodeURIComponent('缓存')}`,
      )
    ).json();
    assert.equal(page1.total, 3);
    assert.deepEqual(
      page1.rows.map((row: { sessionId: string }) => row.sessionId),
      ['s-user'],
    );

    // Renamed sessions match their displayed sessionName and do not leak replaced firstUser.
    const renamed = await (
      await fetch(`${base}/api/home/sessions?format=summary&q=${encodeURIComponent('阿宁 #1')}`)
    ).json();
    assert.equal(renamed.total, 1);
    assert.equal(renamed.rows[0].sessionId, 's-named');
    const replaced = await (
      await fetch(
        `${base}/api/home/sessions?format=summary&q=${encodeURIComponent('隐藏的旧问题')}`,
      )
    ).json();
    assert.equal(replaced.total, 0);

    // Case-insensitive English + Chinese/canonical subagent prefix + fallback sessionId.
    const english = await (
      await fetch(
        `${base}/api/home/sessions?format=summary&q=${encodeURIComponent('context loom')}`,
      )
    ).json();
    assert.equal(english.total, 1);
    assert.equal(english.rows[0].sessionId, 's-user');

    const agent = await (
      await fetch(
        `${base}/api/home/sessions?format=summary&q=${encodeURIComponent('子 agent researcher')}`,
      )
    ).json();
    assert.equal(agent.total, 1);
    assert.equal(agent.rows[0].sessionId, 's-subagent');
    const englishAgent = await (
      await fetch(
        `${base}/api/home/sessions?format=summary&q=${encodeURIComponent('Subagent researcher')}`,
      )
    ).json();
    assert.equal(englishAgent.total, 1);
    assert.equal(englishAgent.rows[0].sessionId, 's-subagent');

    const fallback = await (
      await fetch(`${base}/api/home/sessions?format=summary&q=${encodeURIComponent('ALPHA')}`)
    ).json();
    assert.equal(fallback.total, 1);
    assert.equal(fallback.rows[0].sessionId, 'fallback-alpha-id');

    // Overly long queries are rejected.
    const tooLong = await fetch(
      `${base}/api/home/sessions?format=summary&q=${encodeURIComponent('a'.repeat(201))}`,
    );
    assert.equal(tooLong.status, 400);
  });
});

test('home session delete removes loom-only sessions, purges pi-history DB data without touching disk, and restores from pi history', async () => {
  const piRoot = await mkdtemp(join(tmpdir(), 'loom-home-delete-pi-'));
  const projDir = join(piRoot, 'proj');
  await mkdir(projDir, { recursive: true });
  const piSessionId = 'pi-deletable-session';
  const piFile = join(projDir, `${piSessionId}.jsonl`);
  const piContent = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: piSessionId,
      timestamp: '2026-11-14T00:00:00.000Z',
      cwd: projDir,
    }),
    JSON.stringify({
      type: 'session_info',
      id: 'info-1',
      parentId: null,
      timestamp: '2026-11-14T00:00:01.000Z',
      name: '带Pi历史会话',
    }),
    JSON.stringify({
      type: 'message',
      id: 'u-1',
      parentId: 'info-1',
      timestamp: '2026-11-14T00:00:02.000Z',
      message: { role: 'user', content: '测试提问' },
    }),
    JSON.stringify({
      type: 'message',
      id: 'a-1',
      parentId: 'u-1',
      timestamp: '2026-11-14T00:00:03.000Z',
      message: {
        role: 'assistant',
        model: 'gpt-5',
        content: [{ type: 'text', text: '测试回答' }],
        usage: { input: 1000, output: 200, cacheRead: 100, cacheWrite: 0, totalTokens: 1300 },
      },
    }),
  ].join('\n');
  await writeFile(piFile, `${piContent}\n`, 'utf8');
  try {
    await fixture(
      async (storage, base) => {
        // Trigger Pi sync and wait until the Pi source and its entries are fully committed.
        const piSources = await waitForPiSync(storage, base, 1);
        const sourceId = String(piSources[0]!.id);

        // Add one captured record to the Pi session, one priced Loom-only session, and one in-progress session.
        await add(storage, piSessionId, 10);
        const loomOnlyId = randomUUID();
        await storage.create({
          id: loomOnlyId,
          sessionId: 'loom-only-session',
          createdAt: '2026-11-14T00:00:11Z',
          request: { model: 'gpt-5', messages: [{ role: 'user', content: 'loom only question' }] },
          summary: { firstUser: 'Loom 独占会话' },
        });
        await storage.complete(loomOnlyId, {
          status: 'complete',
          rawResponse: 'raw',
          response: {
            model: 'gpt-5',
            messages: [{ role: 'assistant', content: 'reply' }],
            usage: {
              prompt_tokens: 2000,
              completion_tokens: 400,
              total_tokens: 2400,
              prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 0 },
            },
          },
          summary: {
            responseModel: 'gpt-5',
            complete: true,
            usage: {
              prompt_tokens: 2000,
              completion_tokens: 400,
              total_tokens: 2400,
              prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 0 },
            },
          },
        });
        await storage.create({
          id: randomUUID(),
          sessionId: 'active-session',
          createdAt: '2026-11-14T00:00:12Z',
          request: { messages: [{ role: 'user', content: 'running' }] },
          summary: { firstUser: '运行中会话' },
        });
        await storage.homeSummaryPage(0, 20);
        while ((await storage.refreshHomeCache(10)).pending) {}
        const sumOverview = async () => {
          const totals = await storage.listSessionCostTotals();
          return {
            amount: Number(totals.reduce((acc, item) => acc + item.amount, 0).toFixed(8)),
            covered: totals.reduce((acc, item) => acc + item.covered, 0),
            count: totals.reduce((acc, item) => acc + item.count, 0),
            totalTokens: totals.reduce((acc, item) => acc + (item.totalTokens ?? 0), 0),
          };
        };
        const baselineOverview = await sumOverview();
        assert.ok(baselineOverview.amount > 0, 'baseline test records must carry non-zero cost');
        assert.ok(baselineOverview.totalTokens > 0);

        // Batch delete all three.
        const delRes = await fetch(`${base}/api/home/sessions/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessions: [
              { key: `session:${piSessionId}`, sessionId: piSessionId, sourceId },
              { key: 'session:loom-only-session', sessionId: 'loom-only-session', sourceId: null },
              { key: 'session:active-session', sessionId: 'active-session', sourceId: null },
            ],
          }),
        });
        assert.equal(delRes.status, 200);
        const delJson = (await delRes.json()) as {
          deleted: string[];
          purged: Array<{ sessionId: string; sourceId: string }>;
          blocked: string[];
        };
        assert.deepEqual(delJson.deleted, ['loom-only-session']);
        assert.equal(delJson.purged.length, 1);
        assert.equal(delJson.purged[0]?.sessionId, piSessionId);
        assert.deepEqual(delJson.blocked, ['active-session']);

        // Disk Pi history file must remain completely untouched.
        assert.equal(await readFile(piFile, 'utf8'), `${piContent}\n`);

        // Loom DB immediately purges records & Pi entries for the Pi session, while loom-only stays
        // in the 7-day recycle bin so it can still be restored before expiry.
        assert.equal((await storage.list([piSessionId])).length, 0);
        assert.equal((await storage.list(['loom-only-session'])).length, 1);
        assert.equal(
          (await storage.listPiSources()).filter((s) => s.status !== 'cleaned').length,
          0,
        );
        assert.equal((await storage.listPiGenerations(sourceId)).length, 0);

        // Even after another Pi sync, the deleted Pi session must NOT be re-imported into Loom DB.
        const resync = await fetch(`${base}/api/pi/sync`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'all' }),
        });
        assert.equal(resync.status, 202);
        await delay(150);
        assert.equal(
          (await storage.listPiSources()).filter((s) => s.status !== 'cleaned').length,
          0,
        );
        assert.equal((await storage.listPiGenerations(sourceId)).length, 0);

        // Active home summary hides trashed sessions (total=1, trashTotal=2), while view=trash lists both trashed sessions.
        const afterDelActive = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc`)
        ).json()) as {
          total: number;
          activeTotal: number;
          trashTotal: number;
          selectableTotal: number;
          selectablePiTotal: number;
          selectableLoomTotal: number;
          rows: Array<{ sessionId: string; loomDeleted?: boolean }>;
        };
        assert.equal(afterDelActive.total, 1);
        assert.equal(afterDelActive.activeTotal, 1);
        assert.equal(afterDelActive.trashTotal, 2);
        assert.equal(afterDelActive.selectableTotal, 1);
        assert.equal(afterDelActive.selectablePiTotal, 0);
        assert.equal(afterDelActive.selectableLoomTotal, 1);
        assert.deepEqual(
          afterDelActive.rows.map((row) => row.sessionId),
          ['active-session'],
        );
        // Deleted sessions' costs & usage remain preserved in the home overview without double counting.
        assert.deepEqual(await sumOverview(), baselineOverview);

        const afterDelTrash = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc&view=trash`)
        ).json()) as {
          total: number;
          activeTotal: number;
          trashTotal: number;
          selectableTotal: number;
          selectablePiTotal: number;
          selectableLoomTotal: number;
          rows: Array<{
            key: string;
            sessionId: string;
            sourceId: string | null;
            loomDeleted?: boolean;
            trashKind?: 'loom' | 'pi';
            expiresAt?: string;
            sessionName: string | null;
            requests: number;
          }>;
        };
        assert.equal(afterDelTrash.total, 2);
        assert.equal(afterDelTrash.activeTotal, 1);
        assert.equal(afterDelTrash.trashTotal, 2);
        assert.equal(afterDelTrash.selectableTotal, 2);
        assert.equal(afterDelTrash.selectablePiTotal, 1);
        assert.equal(afterDelTrash.selectableLoomTotal, 1);
        const loomTrash = afterDelTrash.rows.find((row) => row.sessionId === 'loom-only-session');
        assert(loomTrash);
        assert.equal(loomTrash.loomDeleted, true);
        assert.equal(loomTrash.trashKind, 'loom');
        assert(loomTrash.expiresAt);
        const tombstone = afterDelTrash.rows.find((row) => row.sessionId === piSessionId);
        assert(tombstone);
        assert.equal(tombstone.loomDeleted, true);
        assert.equal(tombstone.trashKind, 'pi');
        assert.equal(tombstone.sessionName, '带Pi历史会话');
        assert.equal(tombstone.sourceId, sourceId);

        // Restore loom-only session from recycle bin -> instant lossless restore.
        const restoreLoom = await fetch(`${base}/api/home/sessions/restore`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            key: loomTrash.key,
            sessionId: 'loom-only-session',
            sourceId: null,
          }),
        });
        assert.equal(restoreLoom.status, 200);
        const afterLoomRestore = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc`)
        ).json()) as {
          total: number;
          trashTotal: number;
          selectableTotal: number;
          selectablePiTotal: number;
          selectableLoomTotal: number;
          rows: Array<{ sessionId: string; loomDeleted?: boolean }>;
        };
        assert.equal(afterLoomRestore.total, 2);
        assert.equal(afterLoomRestore.trashTotal, 1);
        assert.equal(afterLoomRestore.selectableTotal, 2);
        assert.equal(afterLoomRestore.selectablePiTotal, 0);
        assert.equal(afterLoomRestore.selectableLoomTotal, 2);
        // Restoring loom-only session removes its archived cost snapshot so it is not double-counted.
        assert.deepEqual(await sumOverview(), baselineOverview);
        assert.equal(
          afterLoomRestore.rows.find((row) => row.sessionId === 'loom-only-session')?.loomDeleted,
          undefined,
        );

        // Restore Pi session from Pi history -> re-imports from disk and turns off loomDeleted.
        const restoreRes = await fetch(`${base}/api/home/sessions/restore`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: tombstone.key, sessionId: piSessionId, sourceId }),
        });
        assert.equal(restoreRes.status, 200);
        const filteredPiSummary = (await (
          await fetch(
            `${base}/api/home/sessions?format=summary&sort=updated&dir=desc&q=${encodeURIComponent('带Pi历史')}`,
          )
        ).json()) as {
          selectableTotal: number;
          selectablePiTotal: number;
          selectableLoomTotal: number;
        };
        assert.equal(filteredPiSummary.selectableTotal, 1);
        assert.equal(filteredPiSummary.selectablePiTotal, 1);
        assert.equal(filteredPiSummary.selectableLoomTotal, 0);
        const restoredSources = (await storage.listPiSources()).filter(
          (s) => s.status !== 'cleaned',
        );
        assert.equal(restoredSources.length, 1);
        assert.equal(restoredSources[0]?.sessionId, piSessionId);
        const afterRestore = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc`)
        ).json()) as {
          rows: Array<{ sessionId: string; loomDeleted?: boolean; sessionName: string | null }>;
        };
        const liveRow = afterRestore.rows.find((row) => row.sessionId === piSessionId);
        assert(liveRow);
        assert.equal(liveRow.loomDeleted, undefined);
        assert.equal(liveRow.sessionName, '带Pi历史会话');

        // Delete all matching sessions via allMatching: true (active-session stays blocked).
        const beforeSecondDeleteOverview = await sumOverview();
        const delAll = await fetch(`${base}/api/home/sessions/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '' }),
        });
        assert.equal(delAll.status, 200);
        const delAllJson = (await delAll.json()) as {
          deleted: string[];
          purged: Array<{ sessionId: string }>;
          blocked: string[];
        };
        assert.deepEqual(delAllJson.deleted, ['loom-only-session']);
        assert.equal(delAllJson.purged.length, 1);
        assert.deepEqual(delAllJson.blocked, ['active-session']);

        // Remove disk Pi file and verify restore fails cleanly with 409.
        await rm(piFile, { force: true });
        const missingRestore = await fetch(`${base}/api/home/sessions/restore`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: `session:${piSessionId}`, sessionId: piSessionId, sourceId }),
        });
        assert.equal(missingRestore.status, 409);

        // After 7 days, purgeExpiredTrash permanently deletes loom-only records and clears expired trash rows.
        const beforeExpiry = await storage.purgeExpiredTrash(
          new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString(),
        );
        assert.equal(beforeExpiry.purged, 0);
        const afterExpiry = await storage.purgeExpiredTrash(
          new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString(),
        );
        assert.equal(afterExpiry.purged, 2);
        assert.equal((await storage.list(['loom-only-session'])).length, 0);
        const finalSummary = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc`)
        ).json()) as {
          total: number;
          rows: Array<{ sessionId: string }>;
        };
        assert.equal(finalSummary.total, 1);
        assert.deepEqual(
          finalSummary.rows.map((row) => row.sessionId),
          ['active-session'],
        );
        // Even after 7-day permanent recycle-bin purge, deleted sessions' costs remain permanently in overview.
        assert.deepEqual(await sumOverview(), beforeSecondDeleteOverview);
      },
      { piRoots: [piRoot] },
    );
  } finally {
    await rm(piRoot, { recursive: true, force: true });
  }
});

test('POST /api/home/sessions/purge permanently clears selected and all-matching recycle bin sessions while preserving disk Pi files and overview costs', async () => {
  const piRoot = await mkdtemp(join(tmpdir(), 'loom-trash-purge-pi-'));
  const projDir = join(piRoot, 'proj');
  await mkdir(projDir, { recursive: true });
  const piSessionId = 'pi-purge-session';
  const piFile = join(projDir, `${piSessionId}.jsonl`);
  const piContent = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: piSessionId,
      timestamp: '2026-11-14T00:00:00.000Z',
      cwd: projDir,
    }),
    JSON.stringify({
      type: 'session_info',
      id: 'info-1',
      parentId: null,
      timestamp: '2026-11-14T00:00:01.000Z',
      name: '待清空Pi会话',
    }),
    JSON.stringify({
      type: 'message',
      id: 'u-1',
      parentId: 'info-1',
      timestamp: '2026-11-14T00:00:02.000Z',
      message: { role: 'user', content: 'hi' },
    }),
    JSON.stringify({
      type: 'message',
      id: 'a-1',
      parentId: 'u-1',
      timestamp: '2026-11-14T00:00:03.000Z',
      message: {
        role: 'assistant',
        model: 'gpt-5',
        content: [{ type: 'text', text: 'hello' }],
        usage: { input: 1000, output: 200, cacheRead: 100, cacheWrite: 0, totalTokens: 1300 },
      },
    }),
  ].join('\n');
  await writeFile(piFile, `${piContent}\n`, 'utf8');
  try {
    await fixture(
      async (storage, base) => {
        await waitForPiSync(storage, base, 1);

        const loomId = randomUUID();
        await storage.create({
          id: loomId,
          sessionId: 'loom-purge-session',
          createdAt: '2026-11-14T00:00:11Z',
          request: { model: 'gpt-5', messages: [{ role: 'user', content: 'loom purge' }] },
          summary: { firstUser: '待清空Loom会话' },
        });
        await storage.complete(loomId, {
          status: 'complete',
          rawResponse: 'raw',
          response: {
            model: 'gpt-5',
            messages: [{ role: 'assistant', content: 'ok' }],
            usage: {
              prompt_tokens: 1500,
              completion_tokens: 300,
              total_tokens: 1800,
              prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
            },
          },
          summary: {
            responseModel: 'gpt-5',
            complete: true,
            usage: {
              prompt_tokens: 1500,
              completion_tokens: 300,
              total_tokens: 1800,
              prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
            },
          },
        });
        await storage.homeSummaryPage(0, 20);
        while ((await storage.refreshHomeCache(10)).pending) {}
        const sumOverview = async () => {
          const totals = await storage.listSessionCostTotals();
          return {
            amount: Number(totals.reduce((acc, item) => acc + item.amount, 0).toFixed(8)),
            covered: totals.reduce((acc, item) => acc + item.covered, 0),
            count: totals.reduce((acc, item) => acc + item.count, 0),
            totalTokens: totals.reduce((acc, item) => acc + (item.totalTokens ?? 0), 0),
          };
        };
        const baseline = await sumOverview();
        assert.ok(baseline.amount > 0);

        // Move both sessions to the recycle bin first.
        const toTrash = await fetch(`${base}/api/home/sessions/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '' }),
        });
        assert.equal(toTrash.status, 200);
        assert.equal((await storage.list(['loom-purge-session'])).length, 1);

        // Permanently purge the single Loom-only session from the recycle bin.
        const purgeOne = await fetch(`${base}/api/home/sessions/purge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessions: [
              {
                key: 'session:loom-purge-session',
                sessionId: 'loom-purge-session',
                sourceId: null,
              },
            ],
          }),
        });
        assert.equal(purgeOne.status, 200);
        assert.deepEqual(await purgeOne.json(), {
          ok: true,
          purged: ['session:loom-purge-session'],
          blocked: [],
        });
        assert.equal((await storage.list(['loom-purge-session'])).length, 0);
        const trashAfterOne = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc&view=trash`)
        ).json()) as {
          total: number;
          selectableTotal: number;
          selectablePiTotal: number;
          selectableLoomTotal: number;
          rows: Array<{ sessionId: string }>;
        };
        assert.equal(trashAfterOne.total, 1);
        assert.equal(trashAfterOne.selectableTotal, 1);
        assert.equal(trashAfterOne.selectablePiTotal, 1);
        assert.equal(trashAfterOne.selectableLoomTotal, 0);
        assert.deepEqual(
          trashAfterOne.rows.map((row) => row.sessionId),
          [piSessionId],
        );
        assert.deepEqual(await sumOverview(), baseline);

        // Permanently purge all remaining sessions in the recycle bin.
        const purgeAll = await fetch(`${base}/api/home/sessions/purge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '' }),
        });
        assert.equal(purgeAll.status, 200);
        assert.deepEqual(await purgeAll.json(), {
          ok: true,
          purged: [`session:${piSessionId}`],
          blocked: [],
        });
        // Disk Pi file remains untouched, recycle bin is empty, and overview costs are preserved forever.
        assert.equal(await readFile(piFile, 'utf8'), `${piContent}\n`);
        const trashAfterAll = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc&view=trash`)
        ).json()) as { total: number; rows: unknown[] };
        assert.equal(trashAfterAll.total, 0);
        assert.equal(trashAfterAll.rows.length, 0);
        assert.deepEqual(await sumOverview(), baseline);
      },
      { piRoots: [piRoot] },
    );
  } finally {
    await rm(piRoot, { recursive: true, force: true });
  }
});

test('home sessions can be listed, filtered, deleted, and purged by workspace cwd', async () => {
  const piRoot = await mkdtemp(join(tmpdir(), 'loom-home-cwd-pi-'));
  const projAlpha = join(piRoot, 'alpha');
  const projBeta = join(piRoot, 'beta');
  await mkdir(projAlpha, { recursive: true });
  await mkdir(projBeta, { recursive: true });
  const writePiSession = async (
    dir: string,
    id: string,
    cwd: string,
    name: string,
    timestamp: string,
  ) => {
    const file = join(dir, `${id}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id, timestamp, cwd }),
      JSON.stringify({ type: 'session_info', id: 'info-1', parentId: null, timestamp, name }),
      JSON.stringify({
        type: 'message',
        id: 'u-1',
        parentId: 'info-1',
        timestamp,
        message: { role: 'user', content: name },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-1',
        parentId: 'u-1',
        timestamp,
        message: {
          role: 'assistant',
          model: 'gpt-5',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
        },
      }),
    ].join('\n');
    await writeFile(file, `${lines}\n`, 'utf8');
  };
  await writePiSession(
    projAlpha,
    'pi-alpha',
    '/workspace/alpha',
    'Alpha Pi 会话',
    '2026-11-14T00:00:10.000Z',
  );
  await writePiSession(
    projBeta,
    'pi-beta',
    '/workspace/beta',
    'Beta Pi 会话',
    '2026-11-14T00:00:20.000Z',
  );
  try {
    await fixture(
      async (storage, base) => {
        await waitForPiSync(storage, base, 2);

        // One Loom-only session with explicit cwd (/workspace/alpha), one legacy Loom-only session without cwd.
        const loomAlphaId = randomUUID();
        await storage.create({
          id: loomAlphaId,
          sessionId: 'loom-alpha',
          createdAt: '2026-11-14T00:00:30Z',
          request: { model: 'gpt-5', messages: [{ role: 'user', content: 'Alpha Loom 会话' }] },
          summary: { firstUser: 'Alpha Loom 会话', cwd: '/workspace/alpha' },
        });
        await storage.complete(loomAlphaId, {
          status: 'complete',
          rawResponse: 'raw',
          response: {
            model: 'gpt-5',
            messages: [{ role: 'assistant', content: 'ok' }],
            usage: null,
          },
          summary: { responseModel: 'gpt-5', complete: true, cwd: '/workspace/alpha' },
        });
        await add(storage, 'loom-no-cwd', 5);
        await storage.homeSummaryPage(0, 20);
        while ((await storage.refreshHomeCache(10)).pending) {}

        // Unfiltered summary returns all 4 sessions and 3 workspace buckets ordered by recency with null last.
        const allRes = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc`)
        ).json()) as {
          total: number;
          workspaces: Array<{ cwd: string | null; count: number; updated: string | null }>;
          rows: Array<{ sessionId: string; cwd?: string | null }>;
        };
        assert.equal(allRes.total, 4);
        assert.deepEqual(
          allRes.workspaces.map((w) => [w.cwd, w.count]),
          [
            ['/workspace/alpha', 2],
            ['/workspace/beta', 1],
            [null, 1],
          ],
        );

        // Filtering by /workspace/alpha returns only its 2 sessions while keeping all 3 workspace options.
        const alphaRes = (await (
          await fetch(
            `${base}/api/home/sessions?format=summary&sort=updated&dir=desc&cwd=${encodeURIComponent('/workspace/alpha')}`,
          )
        ).json()) as {
          total: number;
          selectableTotal: number;
          selectablePiTotal: number;
          selectableLoomTotal: number;
          workspaces: Array<{ cwd: string | null; count: number }>;
          rows: Array<{ sessionId: string; cwd?: string | null }>;
        };
        assert.equal(alphaRes.total, 2);
        assert.equal(alphaRes.selectableTotal, 2);
        assert.equal(alphaRes.selectablePiTotal, 1);
        assert.equal(alphaRes.selectableLoomTotal, 1);
        assert.deepEqual(alphaRes.rows.map((r) => r.sessionId).sort(), ['loom-alpha', 'pi-alpha']);
        assert.equal(alphaRes.workspaces.length, 3);

        // Filtering by __none__ returns only the session without cwd.
        const noneRes = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc&cwd=__none__`)
        ).json()) as {
          total: number;
          activePiTotal: number;
          trashPiTotal: number;
          selectablePiTotal: number;
          rows: Array<{ sessionId: string }>;
        };
        assert.equal(noneRes.total, 1);
        assert.equal(noneRes.selectablePiTotal, 0);
        assert.equal(noneRes.activePiTotal, 2);
        assert.equal(noneRes.trashPiTotal, 0);
        assert.deepEqual(
          noneRes.rows.map((r) => r.sessionId),
          ['loom-no-cwd'],
        );

        // Deleting allMatching scoped to /workspace/alpha moves ONLY alpha sessions to trash.
        const delAlpha = await fetch(`${base}/api/home/sessions/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '', cwd: '/workspace/alpha' }),
        });
        assert.equal(delAlpha.status, 200);
        const remainingActive = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc`)
        ).json()) as { total: number; trashTotal: number; rows: Array<{ sessionId: string }> };
        assert.equal(remainingActive.total, 2);
        assert.equal(remainingActive.trashTotal, 2);
        assert.deepEqual(remainingActive.rows.map((r) => r.sessionId).sort(), [
          'loom-no-cwd',
          'pi-beta',
        ]);

        // Recycle bin filtered by /workspace/alpha shows both trashed alpha sessions and supports scoped purge.
        const alphaTrash = (await (
          await fetch(
            `${base}/api/home/sessions?format=summary&sort=updated&dir=desc&view=trash&cwd=${encodeURIComponent('/workspace/alpha')}`,
          )
        ).json()) as { total: number; rows: Array<{ sessionId: string; cwd?: string | null }> };
        assert.equal(alphaTrash.total, 2);
        assert.deepEqual(alphaTrash.rows.map((r) => r.sessionId).sort(), [
          'loom-alpha',
          'pi-alpha',
        ]);
        const purgeAlpha = await fetch(`${base}/api/home/sessions/purge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '', cwd: '/workspace/alpha' }),
        });
        assert.equal(purgeAlpha.status, 200);
        const afterPurgeTrash = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc&view=trash`)
        ).json()) as { total: number };
        assert.equal(afterPurgeTrash.total, 0);
      },
      { piRoots: [piRoot] },
    );
  } finally {
    await rm(piRoot, { recursive: true, force: true });
  }
});

test('POST /api/home/sessions/delete and /purge support kind=loom and kind=pi category filtering', async () => {
  const piRoot = await mkdtemp(join(tmpdir(), 'context-loom-kind-pi-'));
  const projDir = join(piRoot, '--workspace-kind--');
  await mkdir(projDir, { recursive: true });
  await writeFile(
    join(projDir, '2026-11-15T00-00-10-000Z_pi-only.jsonl'),
    `${[
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'pi-kind',
        timestamp: '2026-11-15T00:00:10.000Z',
        cwd: '/workspace/kind',
      }),
      JSON.stringify({
        type: 'session_info',
        id: 'info-1',
        parentId: null,
        timestamp: '2026-11-15T00:00:10.000Z',
        name: 'Pi 分类测试',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-1',
        parentId: 'info-1',
        timestamp: '2026-11-15T00:00:10.000Z',
        message: { role: 'user', content: 'Pi 分类测试' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-1',
        parentId: 'u-1',
        timestamp: '2026-11-15T00:00:10.000Z',
        message: {
          role: 'assistant',
          model: 'gpt-5',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60 },
        },
      }),
    ].join('\n')}\n`,
    'utf8',
  );
  try {
    await fixture(
      async (storage, base) => {
        await waitForPiSync(storage, base, 1);

        await add(storage, 'loom-kind-1', 1);
        await add(storage, 'loom-kind-2', 2);
        await storage.homeSummaryPage(0, 20);
        while ((await storage.refreshHomeCache(10)).pending) {}

        // Invalid kind is rejected with 400 on both endpoints.
        const badDelete = await fetch(`${base}/api/home/sessions/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '', kind: 'unknown' }),
        });
        assert.equal(badDelete.status, 400);
        const badPurge = await fetch(`${base}/api/home/sessions/purge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '', kind: 'unknown' }),
        });
        assert.equal(badPurge.status, 400);

        // Delete only Loom-only sessions -> Pi session stays active.
        const delLoom = await fetch(`${base}/api/home/sessions/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '', kind: 'loom' }),
        });
        assert.equal(delLoom.status, 200);
        const afterDelLoom = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc`)
        ).json()) as { total: number; trashTotal: number; rows: Array<{ sessionId: string }> };
        assert.equal(afterDelLoom.total, 1);
        assert.equal(afterDelLoom.trashTotal, 2);
        assert.deepEqual(
          afterDelLoom.rows.map((r) => r.sessionId),
          ['pi-kind'],
        );

        // Delete remaining Pi session -> trash now has 2 Loom + 1 Pi.
        const delPi = await fetch(`${base}/api/home/sessions/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '', kind: 'pi' }),
        });
        assert.equal(delPi.status, 200);
        const trashBeforePurge = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc&view=trash`)
        ).json()) as {
          total: number;
          selectablePiTotal: number;
          selectableLoomTotal: number;
        };
        assert.equal(trashBeforePurge.total, 3);
        assert.equal(trashBeforePurge.selectablePiTotal, 1);
        assert.equal(trashBeforePurge.selectableLoomTotal, 2);

        // Purge only Loom-only sessions in trash -> Pi session remains in trash.
        const purgeLoom = await fetch(`${base}/api/home/sessions/purge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '', kind: 'loom' }),
        });
        assert.equal(purgeLoom.status, 200);
        const trashAfterLoomPurge = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc&view=trash`)
        ).json()) as {
          total: number;
          selectablePiTotal: number;
          selectableLoomTotal: number;
          rows: Array<{ sessionId: string; trashKind?: string }>;
        };
        assert.equal(trashAfterLoomPurge.total, 1);
        assert.equal(trashAfterLoomPurge.selectablePiTotal, 1);
        assert.equal(trashAfterLoomPurge.selectableLoomTotal, 0);
        assert.deepEqual(
          trashAfterLoomPurge.rows.map((r) => [r.sessionId, r.trashKind]),
          [['pi-kind', 'pi']],
        );
      },
      { piRoots: [piRoot] },
    );
  } finally {
    await rm(piRoot, { recursive: true, force: true });
  }
});

test('GET /api/home/sessions and DELETE support filtering sessions by any used model and provider', async () => {
  const piRoot = await mkdtemp(join(tmpdir(), 'context-loom-model-filter-pi-'));
  const projDir = join(piRoot, '--workspace-models--');
  await mkdir(projDir, { recursive: true });
  await writeFile(
    join(projDir, '2026-11-16T00-00-10-000Z_pi-multi.jsonl'),
    `${[
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'pi-multi-model',
        timestamp: '2026-11-16T00:00:10.000Z',
        cwd: '/workspace/models',
      }),
      JSON.stringify({
        type: 'session_info',
        id: 'info-1',
        parentId: null,
        timestamp: '2026-11-16T00:00:10.000Z',
        name: 'Pi 多模型会话',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-1',
        parentId: 'info-1',
        timestamp: '2026-11-16T00:00:10.000Z',
        message: { role: 'user', content: '第一轮' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-1',
        parentId: 'u-1',
        timestamp: '2026-11-16T00:00:11.000Z',
        message: {
          role: 'assistant',
          provider: 'deepseek',
          model: 'deepseek-chat',
          content: [{ type: 'text', text: 'ok1' }],
          usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60 },
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-2',
        parentId: 'a-1',
        timestamp: '2026-11-16T00:00:20.000Z',
        message: { role: 'user', content: '第二轮' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-2',
        parentId: 'u-2',
        timestamp: '2026-11-16T00:00:21.000Z',
        message: {
          role: 'assistant',
          provider: 'my-relay',
          model: 'gpt-5',
          content: [{ type: 'text', text: 'ok2' }],
          usage: { input: 80, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 100 },
        },
      }),
    ].join('\n')}\n`,
    'utf8',
  );
  try {
    await fixture(
      async (storage, base) => {
        await waitForPiSync(storage, base, 1);

        // Session A: earlier request used claude-sonnet-4, latest request used gpt-5.
        const multiReq1 = randomUUID();
        await storage.create({
          id: multiReq1,
          sessionId: 'loom-multi-model',
          createdAt: '2026-11-16T00:01:00Z',
          request: {
            model: 'claude-sonnet-4',
            messages: [{ role: 'user', content: '多模型会话' }],
          },
          summary: { firstUser: '多模型会话', model: 'claude-sonnet-4', provider: 'anthropic' },
        });
        await storage.complete(multiReq1, {
          status: 'complete',
          rawResponse: 'raw',
          response: {
            model: 'claude-sonnet-4',
            messages: [{ role: 'assistant', content: 'ok' }],
            usage: null,
          },
          summary: { responseModel: 'claude-sonnet-4', provider: 'anthropic', complete: true },
        });
        const multiReq2 = randomUUID();
        await storage.create({
          id: multiReq2,
          sessionId: 'loom-multi-model',
          createdAt: '2026-11-16T00:02:00Z',
          request: { model: 'gpt-5', messages: [{ role: 'user', content: '切到 gpt-5' }] },
          summary: { model: 'gpt-5', provider: 'openai' },
        });
        await storage.complete(multiReq2, {
          status: 'complete',
          rawResponse: 'raw',
          response: {
            model: 'gpt-5',
            messages: [{ role: 'assistant', content: 'ok' }],
            usage: null,
          },
          summary: { responseModel: 'gpt-5', provider: 'openai', complete: true },
        });

        // Session B: only used gpt-5 (openai).
        const gptOnlyReq = randomUUID();
        await storage.create({
          id: gptOnlyReq,
          sessionId: 'loom-gpt-only',
          createdAt: '2026-11-16T00:03:00Z',
          request: { model: 'gpt-5', messages: [{ role: 'user', content: '纯 GPT-5 会话' }] },
          summary: { firstUser: '纯 GPT-5 会话', model: 'gpt-5', provider: 'openai' },
        });
        await storage.complete(gptOnlyReq, {
          status: 'complete',
          rawResponse: 'raw',
          response: {
            model: 'gpt-5',
            messages: [{ role: 'assistant', content: 'ok' }],
            usage: null,
          },
          summary: { responseModel: 'gpt-5', provider: 'openai', complete: true },
        });

        await storage.homeSummaryPage(0, 20);
        while ((await storage.refreshHomeCache(10)).pending) {}

        // Filtering by earlier model claude-sonnet-4 finds loom-multi-model even though its latest model is gpt-5.
        const claudeRes = (await (
          await fetch(
            `${base}/api/home/sessions?format=summary&sort=updated&dir=desc&model=${encodeURIComponent('claude-sonnet-4')}`,
          )
        ).json()) as { total: number; rows: Array<{ sessionId: string }> };
        assert.equal(claudeRes.total, 1);
        assert.deepEqual(
          claudeRes.rows.map((r) => r.sessionId),
          ['loom-multi-model'],
        );

        // Filtering by earlier Pi-history model deepseek-chat finds pi-multi-model.
        const deepseekRes = (await (
          await fetch(
            `${base}/api/home/sessions?format=summary&sort=updated&dir=desc&model=${encodeURIComponent('deepseek-chat')}`,
          )
        ).json()) as { total: number; rows: Array<{ sessionId: string }> };
        assert.equal(deepseekRes.total, 1);
        assert.deepEqual(
          deepseekRes.rows.map((r) => r.sessionId),
          ['pi-multi-model'],
        );

        // Filtering by gpt-5 across all providers returns all 3 sessions.
        const gptAllRes = (await (
          await fetch(
            `${base}/api/home/sessions?format=summary&sort=updated&dir=desc&model=${encodeURIComponent('gpt-5')}`,
          )
        ).json()) as { total: number; rows: Array<{ sessionId: string }> };
        assert.equal(gptAllRes.total, 3);
        assert.deepEqual(gptAllRes.rows.map((r) => r.sessionId).sort(), [
          'loom-gpt-only',
          'loom-multi-model',
          'pi-multi-model',
        ]);

        // Filtering by gpt-5 + provider=my-relay returns ONLY pi-multi-model.
        const gptRelayRes = (await (
          await fetch(
            `${base}/api/home/sessions?format=summary&sort=updated&dir=desc&model=${encodeURIComponent('gpt-5')}&provider=${encodeURIComponent('my-relay')}`,
          )
        ).json()) as { total: number; rows: Array<{ sessionId: string }> };
        assert.equal(gptRelayRes.total, 1);
        assert.deepEqual(
          gptRelayRes.rows.map((r) => r.sessionId),
          ['pi-multi-model'],
        );

        // Deleting allMatching scoped to model=claude-sonnet-4 removes only loom-multi-model.
        const delClaude = await fetch(`${base}/api/home/sessions/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ allMatching: true, query: '', model: 'claude-sonnet-4' }),
        });
        assert.equal(delClaude.status, 200);
        const remaining = (await (
          await fetch(`${base}/api/home/sessions?format=summary&sort=updated&dir=desc`)
        ).json()) as { total: number; rows: Array<{ sessionId: string }> };
        assert.equal(remaining.total, 2);
        assert.deepEqual(remaining.rows.map((r) => r.sessionId).sort(), [
          'loom-gpt-only',
          'pi-multi-model',
        ]);
      },
      { piRoots: [piRoot] },
    );
  } finally {
    await rm(piRoot, { recursive: true, force: true });
  }
});

test('HomeIndex.refresh does not overwrite fresher rows written concurrently by refreshSessions', () => {
  using db = new DatabaseSync(':memory:');
  createStorageSchema(db);
  const makeRow = (sessionId: string, trashed: boolean): HomeSessionRow => ({
    key: `session:${sessionId}`,
    sessionId,
    sourceId: null,
    conflict: false,
    sessionName: trashed ? '已删会话' : '活跃会话',
    firstUser: trashed ? '已删会话' : '活跃会话',
    question: null,
    requests: 1,
    interrupted: 0,
    tokens: 100,
    tokenCount: 1,
    model: 'gpt-5',
    updated: '2026-11-16T00:00:00Z',
    cost: { amount: 0, covered: 1, count: 1 },
    ...(trashed ? { loomDeleted: true, trashKind: 'pi' as const } : {}),
  });

  // Case 1: refreshSessions clears home_cache_dirty while refresh() is mid-load.
  let state: 'active' | 'trashed' = 'active';
  let intercepted = false;
  const index = new HomeIndex(db, (session) => {
    const snapshot = state;
    if (!intercepted && session === 's1') {
      intercepted = true;
      state = 'trashed';
      index.refreshSessions(['s1']);
    }
    return [makeRow(session, snapshot === 'trashed')];
  });
  db.prepare('INSERT INTO home_session_versions(session_id, revision) VALUES(?, 1)').run('s1');
  db.prepare('INSERT INTO home_cache_dirty(session_id, revision) VALUES(?, 1)').run('s1');

  index.refresh(1);
  const afterClear = index.page(0, 10, 'updated', 'desc', '', 'trash');
  assert.equal(afterClear.total, 1);
  assert.equal(afterClear.rows[0]?.loomDeleted, true);
  assert.equal(index.page(0, 10, 'updated', 'desc', '', 'active').total, 0);

  // Case 2 (ABA): refreshSessions clears dirty AND a subsequent write re-inserts dirty with revision=1.
  let state2: 'active' | 'trashed' = 'active';
  let intercepted2 = false;
  const index2 = new HomeIndex(
    db,
    (session) => {
      const snapshot = state2;
      if (!intercepted2 && session === 's2') {
        intercepted2 = true;
        state2 = 'trashed';
        index2.refreshSessions(['s2']);
        db.prepare('INSERT INTO home_cache_dirty(session_id, revision) VALUES(?, 1)').run('s2');
      }
      return [makeRow(session, snapshot === 'trashed')];
    },
    false,
  );
  db.prepare('INSERT INTO home_session_versions(session_id, revision) VALUES(?, 1)').run('s2');
  db.prepare('INSERT INTO home_cache_dirty(session_id, revision) VALUES(?, 1)').run('s2');

  index2.refresh(1);
  const afterAba = index2.page(0, 10, 'updated', 'desc', '', 'trash');
  assert.equal(afterAba.total, 2);
  assert.equal(index2.page(0, 10, 'updated', 'desc', '', 'active').total, 0);
});

test('active session detail hides captured-trash records until new records or restore', async () => {
  await fixture(async (storage, base) => {
    const oldIds = [await add(storage, 's', 1), await add(storage, 's', 2)];
    for (const id of ['one', 'two']) {
      await storage.putPiSource({
        id,
        sessionId: 's',
        path: `/${id}.jsonl`,
        root: '/',
        identity: id,
        status: 'available',
      });
    }
    await storage.homeSummaryPage(0, 20);
    while ((await storage.refreshHomeCache(10)).pending) {}
    await storage.deleteHomeSessions([{ sessionId: 's', key: 'session:s' }]);
    await storage.deleteHomeSessions([{ sessionId: 's', sourceId: 'one', key: 'source:one' }]);
    await storage.homeSummaryPage(0, 20);
    while ((await storage.refreshHomeCache(10)).pending) {}

    // The raw storage read keeps records for the recycle bin and cost history.
    assert.equal((await storage.list(['s'])).length, 2);
    const page = (await (
      await fetch(`${base}/api/requests?session=s&view=page&limit=10`)
    ).json()) as {
      total: number;
      records: Array<{ id: string }>;
    };
    assert.equal(page.total, 0);
    assert.deepEqual(page.records, []);
    const legacy = (await (await fetch(`${base}/api/requests?session=s`)).json()) as Array<{
      id: string;
    }>;
    assert.deepEqual(legacy, []);
    const homeBefore = (await (await fetch(`${base}/api/home/sessions`)).json()) as {
      records: Array<{ id: string; sessionId: string }>;
    };
    assert.deepEqual(
      homeBefore.records.filter((row) => row.sessionId === 's'),
      [],
    );

    // A newly recorded request after the trash snapshot is not part of the hidden snapshot.
    const newId = randomUUID();
    await storage.create({
      id: newId,
      sessionId: 's',
      createdAt: new Date().toISOString(),
      request: { messages: [{ role: 'user', content: 'question new' }] },
      summary: { firstUser: 'Title' },
    });
    await storage.complete(newId, {
      status: 'complete',
      rawResponse: 'raw',
      response: { model: 'test', messages: [{ role: 'assistant', content: 'reply' }], usage: null },
      summary: { responseModel: 'test', complete: true },
    });
    await storage.homeSummaryPage(0, 20);
    while ((await storage.refreshHomeCache(10)).pending) {}
    const pageNew = (await (
      await fetch(`${base}/api/requests?session=s&view=page&limit=10`)
    ).json()) as {
      total: number;
      records: Array<{ id: string }>;
    };
    assert.equal(pageNew.total, 1);
    assert.deepEqual(
      pageNew.records.map((row) => row.id),
      [newId],
    );

    // Restoring the captured trash row makes the original records visible again.
    const restoreRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'captured:s', sessionId: 's', sourceId: null }),
    });
    assert.equal(restoreRes.status, 200);
    const pageRestored = (await (
      await fetch(`${base}/api/requests?session=s&view=page&limit=10`)
    ).json()) as {
      total: number;
      records: Array<{ id: string }>;
    };
    assert.equal(pageRestored.total, 3);
    assert.deepEqual(pageRestored.records.map((row) => row.id).sort(), [...oldIds, newId].sort());
  });
});

test('active session detail hides Loom-only session trash records until restore', async () => {
  await fixture(async (storage, base) => {
    const id = randomUUID();
    const session = 'loom-only-detail-session';
    await storage.create({
      id,
      sessionId: session,
      createdAt: '2026-11-14T00:00:11Z',
      request: { model: 'gpt-5', messages: [{ role: 'user', content: 'loom only question' }] },
      summary: { firstUser: 'Loom 独占会话' },
    });
    await storage.complete(id, {
      status: 'complete',
      rawResponse: 'raw',
      response: {
        model: 'gpt-5',
        messages: [{ role: 'assistant', content: 'reply' }],
        usage: {
          prompt_tokens: 2000,
          completion_tokens: 400,
          total_tokens: 2400,
          prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 0 },
        },
      },
      summary: {
        responseModel: 'gpt-5',
        complete: true,
        usage: {
          prompt_tokens: 2000,
          completion_tokens: 400,
          total_tokens: 2400,
          prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 0 },
        },
      },
    });
    await storage.homeSummaryPage(0, 20);
    while ((await storage.refreshHomeCache(10)).pending) {}
    const overview = async () => {
      const totals = await storage.listSessionCostTotals();
      return {
        amount: Number(totals.reduce((acc, item) => acc + item.amount, 0).toFixed(8)),
        covered: totals.reduce((acc, item) => acc + item.covered, 0),
        count: totals.reduce((acc, item) => acc + item.count, 0),
        totalTokens: totals.reduce((acc, item) => acc + (item.totalTokens ?? 0), 0),
      };
    };
    const baseline = await overview();
    assert.ok(baseline.amount > 0);

    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: `session:${session}`, sessionId: session, sourceId: null }],
      }),
    });
    assert.equal(delRes.status, 200);

    // The raw storage read keeps records for the recycle bin and cost history.
    assert.equal((await storage.list([session])).length, 1);
    assert.deepEqual(await overview(), baseline);

    // Active detail views hide the whole Loom-only session while it is in the recycle bin.
    const page = (await (
      await fetch(`${base}/api/requests?session=${session}&view=page&limit=10`)
    ).json()) as {
      total: number;
      records: Array<{ id: string }>;
    };
    assert.equal(page.total, 0);
    assert.deepEqual(page.records, []);
    const legacy = (await (
      await fetch(`${base}/api/requests?session=${session}`)
    ).json()) as Array<{
      id: string;
    }>;
    assert.deepEqual(legacy, []);

    // Direct lookup by record id stays available for already-linked URLs.
    const detailRes = await fetch(`${base}/api/requests/${id}`);
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as { id: string };
    assert.equal(detail.id, id);

    // Restoring the session makes its records visible in active detail views again.
    const restoreRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: `session:${session}`, sessionId: session, sourceId: null }),
    });
    assert.equal(restoreRes.status, 200);
    const pageRestored = (await (
      await fetch(`${base}/api/requests?session=${session}&view=page&limit=10`)
    ).json()) as {
      total: number;
      records: Array<{ id: string }>;
    };
    assert.equal(pageRestored.total, 1);
    assert.deepEqual(
      pageRestored.records.map((row) => row.id),
      [id],
    );
    const legacyRestored = (await (
      await fetch(`${base}/api/requests?session=${session}`)
    ).json()) as Array<{ id: string }>;
    assert.deepEqual(
      legacyRestored.map((row) => row.id),
      [id],
    );
    assert.deepEqual(await overview(), baseline);
  });
});

test('captured purge blocked by active Pi sources reports the active-session hint', async () => {
  await fixture(async (storage, base) => {
    await add(storage, 's', 0);
    for (const id of ['one', 'two']) {
      await storage.putPiSource({
        id,
        sessionId: 's',
        path: `/${id}.jsonl`,
        root: '/',
        identity: id,
        status: 'available',
      });
    }
    await storage.deleteHomeSessions([{ sessionId: 's', key: 'session:s' }]);
    await storage.homeSummaryPage(0, 20);
    while ((await storage.refreshHomeCache(10)).pending) {}
    const purgeRes = await fetch(`${base}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 's', key: 'captured:s' }] }),
    });
    assert.equal(purgeRes.status, 409);
    const body = (await purgeRes.json()) as { error: string; activeBlocked: string[] };
    assert.deepEqual(body.activeBlocked, ['s']);
    assert.match(body.error, /active Pi history sources/);
  });
});

test('homeSessionPage works on read-only workers with uncached costs and pre-migration schemas', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-home-ro-page-'));
  const dbPath = join(dir, 'loom.sqlite');
  try {
    // 1. Fresh DB before HomeIndex schema (no session_trash / deleted_session_costs)
    const initial = new AsyncStorage(dbPath);
    try {
      await add(initial, 'fresh-session', 0);
      const page = await initial.homeSessionPage(0, 20);
      assert.equal(page.total, 1);
      assert.equal(page.rows[0]?.sessionId, 'fresh-session');
    } finally {
      await initial.close();
    }

    // 2. Loom trash row whose session has an uncached request cost must not write on a read-only worker
    const writable = new AsyncStorage(dbPath);
    try {
      const id = randomUUID();
      await writable.create({
        id,
        sessionId: 'trashed-uncached',
        createdAt: '2026-11-14T00:00:01Z',
        request: { messages: [{ role: 'user', content: 'cost check' }] },
        summary: { firstUser: 'Cost Check', model: 'gpt-4o' },
      });
      await writable.complete(id, {
        status: 'complete',
        rawResponse: 'raw',
        response: {
          model: 'gpt-4o',
          messages: [{ role: 'assistant', content: 'ok' }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        },
        summary: {
          firstUser: 'Cost Check',
          model: 'gpt-4o',
          responseModel: 'gpt-4o',
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        },
      });
      await writable.deleteHomeSessions([
        { sessionId: 'trashed-uncached', key: 'session:trashed-uncached' },
      ]);
      // Drop cached cost and remove coverage column to simulate an unmigrated DB
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec('DELETE FROM request_costs');
        raw.exec('DELETE FROM request_cost_unavailable');
        raw.exec(`
          CREATE TABLE deleted_session_costs_legacy (
            key TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            source_id TEXT,
            summary TEXT NOT NULL,
            deleted_at TEXT NOT NULL
          );
          INSERT INTO deleted_session_costs_legacy (key, session_id, source_id, summary, deleted_at)
            SELECT key, session_id, source_id, summary, deleted_at FROM deleted_session_costs;
          DROP TABLE deleted_session_costs;
          ALTER TABLE deleted_session_costs_legacy RENAME TO deleted_session_costs;
        `);
      } finally {
        raw.close();
      }
      const page = await writable.homeSessionPage(0, 20);
      assert.equal(
        page.rows.some((row) => row.sessionId === 'trashed-uncached'),
        false,
      );
      assert.equal(
        page.rows.some((row) => row.sessionId === 'fresh-session'),
        true,
      );
    } finally {
      await writable.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('warmHomeCache yields before the hard read deadline so slow sessions finish without aborting or warning', async () => {
  await fixture(
    async (storage, base) => {
      // Warm the read worker before the tight deadline so full-suite load cannot turn the first read into a 503.
      await storage.homeSummaryPage(0, 20);
      // Warm the Home worker as well: its cold start otherwise competes with the injected delay
      // inside the tight 700ms hard deadline under full-suite load.
      assert.deepEqual(await storage.refreshHomeCache(1), { updated: 0, pending: 0 });
      await add(storage, 'slow-1', 1);
      await add(storage, 'slow-2', 2);
      await add(storage, 'slow-3', 3);
      const original = storage.refreshHomeCache.bind(storage);
      let calls = 0;
      let aborted = 0;
      const callsPerSignal = new Map<AbortSignal, number>();
      storage.refreshHomeCache = async (limit) => {
        calls++;
        const signal = readScope.getStore();
        assert.ok(signal);
        callsPerSignal.set(signal, (callsPerSignal.get(signal) ?? 0) + 1);
        await delay(320);
        if (signal.aborted) {
          aborted++;
          throw new ReadDeadlineError();
        }
        return original(limit);
      };
      const first = await fetch(`${base}/api/home/sessions?format=summary`);
      assert.equal(first.status, 200);
      const deadline = performance.now() + 8000;
      for (;;) {
        const res = await fetch(`${base}/api/home/sessions?format=summary`);
        const body = (await res.json()) as { pending: number; rows: { sessionId: string }[] };
        if (body.pending === 0 && body.rows.length === 3) break;
        assert.ok(
          performance.now() < deadline,
          'home cache did not finish across soft-budget batches',
        );
        await delay(50);
      }
      assert.equal(aborted, 0, 'soft budget should yield before the hard read deadline aborts');
      assert.ok(calls >= 3);
      assert.equal(
        Math.max(...callsPerSignal.values()),
        1,
        'each soft-budget batch should yield after one slow session',
      );
      assert.ok(
        callsPerSignal.size >= 3,
        'each slow session should run under a fresh read deadline',
      );
      const status = (await (await fetch(`${base}/api/status`)).json()) as { warnings: string[] };
      assert.equal(
        status.warnings.some((warning) => warning.includes('Home index update failed')),
        false,
        `expected no Home index warning, got: ${JSON.stringify(status.warnings)}`,
      );
    },
    { readTimeoutMs: 700 },
  );
});

test('transient background ReadDeadlineError retries quietly and warns only after consecutive timeouts', async () => {
  await fixture(
    async (storage, base) => {
      await add(storage, 'slow-overview', 1);
      const original = storage.listSessionCostTotals.bind(storage);
      let attempts = 0;
      storage.listSessionCostTotals = async () => {
        attempts++;
        if (attempts <= 2) throw new ReadDeadlineError();
        return original();
      };
      const first = await fetch(`${base}/api/home/overview`);
      assert.equal(first.status, 200);
      const deadline = performance.now() + 10_000;
      for (;;) {
        const body = (await (await fetch(`${base}/api/home/overview`)).json()) as {
          totals: unknown[] | null;
          stale: boolean;
          error: string | null;
        };
        if (Array.isArray(body.totals) && body.totals.length === 1 && !body.stale) {
          assert.equal(body.error, null);
          break;
        }
        assert.ok(
          performance.now() < deadline,
          'overview did not recover after transient timeouts',
        );
        await delay(50);
      }
      assert.equal(attempts, 3);
      const status = (await (await fetch(`${base}/api/status`)).json()) as { warnings: string[] };
      assert.equal(
        status.warnings.some((warning) => warning.includes('Home summary update failed')),
        false,
        `expected no warning after 2 transient timeouts, got: ${JSON.stringify(status.warnings)}`,
      );
    },
    { readTimeoutMs: 2000, overviewTimeoutMs: 2000 },
  );
});

test('consecutive Home index deadlines warn only on the third timeout and then recover', async () => {
  await fixture(
    async (storage, base) => {
      await storage.homeSummaryPage(0, 20);
      assert.deepEqual(await storage.refreshHomeCache(1), { updated: 0, pending: 0 });
      await add(storage, 'slow-home', 1);
      const original = storage.refreshHomeCache.bind(storage);
      const thirdAttempt = Promise.withResolvers<void>();
      const releaseThird = Promise.withResolvers<void>();
      let attempts = 0;
      storage.refreshHomeCache = async (limit) => {
        attempts++;
        if (attempts <= 2) throw new ReadDeadlineError();
        if (attempts === 3) {
          thirdAttempt.resolve();
          await releaseThird.promise;
          throw new ReadDeadlineError();
        }
        return original(limit);
      };
      const homeWarnings = async () => {
        const status = (await (await fetch(`${base}/api/status`)).json()) as { warnings: string[] };
        return status.warnings.filter((warning) => warning.includes('Home index update failed'));
      };
      const first = await fetch(`${base}/api/home/sessions?format=summary`);
      assert.equal(first.status, 200);
      await Promise.race([
        thirdAttempt.promise,
        delay(8000, undefined, { ref: false }).then(() =>
          assert.fail('home cache did not reach the third timeout'),
        ),
      ]);
      assert.deepEqual(await homeWarnings(), [], 'first two timeouts must retry quietly');
      releaseThird.resolve();
      const warningDeadline = performance.now() + 5000;
      for (;;) {
        if ((await homeWarnings()).length > 0) break;
        assert.ok(performance.now() < warningDeadline, 'third timeout did not warn');
        await delay(20);
      }
      const deadline = performance.now() + 10_000;
      for (;;) {
        const response = await fetch(`${base}/api/home/sessions?format=summary`);
        const body = (await response.json()) as { pending: number; rows: { sessionId: string }[] };
        if (body.pending === 0 && body.rows.length === 1) break;
        assert.ok(performance.now() < deadline, 'home cache did not recover after timeouts');
        await delay(50);
      }
      assert.ok(attempts >= 4);
    },
    { readTimeoutMs: 5000 },
  );
});
