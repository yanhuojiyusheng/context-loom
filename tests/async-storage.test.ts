import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Worker } from 'node:worker_threads';
import { AsyncStorage } from '../src/async-storage.ts';
import { ReadDeadlineError, readScope, runRead } from '../src/read-deadline.ts';
import { isDispatchedDeadlineError, isTransientStorageError } from '../src/storage-errors.ts';
import { WriteQueue } from '../src/write-queue.ts';

test('a brief external write lock does not lose a queued record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-busy-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const other = new DatabaseSync(path);
  try {
    other.exec('BEGIN IMMEDIATE');
    const pending = store.create({
      id: 'locked',
      createdAt: new Date().toISOString(),
      request: {},
      summary: {},
    });
    const state = await Promise.race([
      pending.then(
        () => 'completed',
        () => 'failed',
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 100)),
    ]);
    assert.equal(state, 'waiting');
    other.exec('COMMIT');
    await pending;
    assert.equal((await store.get('locked'))?.id, 'locked');
  } finally {
    try {
      other.exec('ROLLBACK');
    } catch {
      /* already committed */
    }
    other.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the auxiliary home worker resolves a viewed Pi history title', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-home-history-title-'));
  const path = join(dir, 'session.jsonl');
  const database = join(dir, 'loom.sqlite');
  let store = new AsyncStorage(database);
  try {
    const title = '这条历史会话有真实标题';
    await writeFile(
      path,
      [
        { type: 'session', id: 'history' },
        { type: 'message', message: { role: 'user', content: title } },
      ]
        .map((entry) => `${JSON.stringify(entry)}\n`)
        .join(''),
    );
    await store.putPiSource({
      id: 'source',
      sessionId: 'history',
      path,
      root: dir,
      identity: 'history',
      status: 'active',
    });
    await store.create({
      id: 'named-request',
      sessionId: 'named',
      createdAt: '2026-01-01T00:00:00Z',
      request: {},
      summary: { firstUser: '已有标题' },
    });
    await store.refreshHomeCache(2);
    await store.close();
    const legacy = new DatabaseSync(database);
    try {
      legacy.exec(`DROP INDEX home_dirty_title_order;
        ALTER TABLE home_cache_dirty DROP COLUMN resolve_title;
        UPDATE home_cache_state SET version=replace(version,'home-index-v2','home-index-v1');`);
    } finally {
      legacy.close();
    }
    store = new AsyncStorage(database);
    await store.waitUntilReady();
    assert.deepEqual(await store.refreshHomeCache(2), { updated: 2, pending: 0 });
    const before = await store.homeSummaryPage(1, 1);
    assert.equal(before.rows[0]?.sessionId, 'history');
    assert.equal(before.rows[0]?.firstUser, null);
    assert.equal(before.rows[0]?.titleNeedsContext, true);
    // Wait for the preceding title request on the primary worker's background queue.
    await store.setPiSyncState({ phase: 'idle', completed: 1, failed: 0, error: null });
    assert.deepEqual(await store.refreshHomeCache(1), { updated: 1, pending: 0 });
    const after = await store.homeSummaryPage(1, 1);
    assert.equal(after.rows[0]?.firstUser, title);
    assert.equal(after.rows[0]?.titleResolved, true);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('close before initialization rejects later operations but drains earlier ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-closing-'));
  const store = new AsyncStorage(join(dir, 'loom.sqlite'));
  try {
    const before = store.setPiSyncState({ phase: 'idle', completed: 1, failed: 0, error: null });
    const closing = store.close();
    await assert.rejects(store.getPiSyncState(), /Storage is closing/);
    await before;
    await closing;
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('live request writes overtake queued history operations and close drains them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-priority-'));
  const store = new AsyncStorage(join(dir, 'loom.sqlite'));
  const order: string[] = [];
  try {
    await store.waitUntilReady();
    const history = Array.from({ length: 12 }, (_, index) =>
      store
        .setPiSyncState({ phase: 'importing', completed: index, failed: 0, error: null })
        .then(() => {
          order.push(`history-${index}`);
        }),
    );
    const live = store
      .create({
        id: 'live',
        createdAt: new Date().toISOString(),
        request: { model: 'test', messages: [] },
        summary: {},
      })
      .then(async () => {
        order.push('create');
        await store.complete('live', {
          status: 'complete',
          response: {},
          rawResponse: '',
          summary: {},
        });
        order.push('complete');
      });
    await Promise.all([...history, live]);
    assert.equal(order[1], 'create', 'a live request waits for at most the batch already running');
    assert.ok(order.indexOf('complete') < order.indexOf('history-2'), order.join(', '));
    assert.equal((await store.get('live'))?.status, 'complete');
    const pending = store.setPiSyncState({ phase: 'idle', completed: 12, failed: 0, error: null });
    await store.close();
    await pending;
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an interactive detail read overtakes queued history batches while live writes stay ahead', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-interactive-'));
  const store = new AsyncStorage(join(dir, 'loom.sqlite'));
  const order: string[] = [];
  try {
    await store.waitUntilReady();
    // Hold the first dispatched job until both higher-priority jobs are queued. A dispatched
    // worker job cannot be preempted, and relying on its duration makes this test race.
    const worker = (store as unknown as { worker: { postMessage: (message: unknown) => void } })
      .worker;
    const post = worker.postMessage.bind(worker);
    let firstJob: unknown;
    worker.postMessage = (message) => {
      worker.postMessage = post;
      firstJob = message;
    };
    const history = Array.from({ length: 12 }, (_, index) =>
      store
        .setPiSyncState({ phase: 'importing', completed: index, failed: 0, error: null })
        .then(() => {
          order.push(`history-${index}`);
        }),
    );
    await Promise.resolve();
    const detail = store.listPiSourceRefs().then((refs) => {
      order.push('detail');
      return refs;
    });
    const live = store
      .create({
        id: 'live',
        createdAt: new Date().toISOString(),
        request: { model: 'test', messages: [] },
        summary: {},
      })
      .then(() => {
        order.push('create');
      });
    await Promise.resolve();
    assert.ok(firstJob);
    post(firstJob);
    await Promise.all([...history, detail, live]);
    assert.deepEqual(await detail, []);
    assert.ok(order.indexOf('detail') < order.indexOf('history-1'), order.join(', '));
    assert.ok(order.indexOf('create') < order.indexOf('detail'), order.join(', '));
    assert.ok(order.indexOf('create') < order.indexOf('history-1'), order.join(', '));
    assert.equal(
      order.filter((entry) => entry.startsWith('history-')).length,
      12,
      'every history batch still runs',
    );
    await store.close();
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an expired history read drops queued backfill but keeps a dispatched commit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-history-deadline-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  const { worker, interactive } = store as unknown as {
    worker: Worker;
    interactive: { method: string }[];
  };
  const postMessage = worker.postMessage.bind(worker);
  const dispatched = Promise.withResolvers<void>();
  const active = new AbortController();
  const queued = new AbortController();
  let held: { method: string } | undefined;
  let commits = 0;
  const post = t.mock.method(worker, 'postMessage', (message: { method: string }) => {
    if (message.method === 'commitPiHistoryBackfill' && ++commits === 1) {
      held = message;
      dispatched.resolve();
    } else postMessage(message);
  });
  try {
    await store.waitUntilReady();
    for (const id of ['active', 'queued']) {
      await store.putPiSource({
        id,
        sessionId: id,
        path: join(dir, `${id}.jsonl`),
        root: dir,
        identity: id,
        status: 'available',
      });
      await store.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 20,
        entries: [
          {
            id: 'reply',
            parentId: null,
            type: 'message',
            offset: 0,
            timestamp: '2026-11-01T01:00:00Z',
            raw: {
              type: 'message',
              message: {
                role: 'assistant',
                model: 'deepseek-flash',
                usage: { input: 100, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 101 },
              },
            },
          },
        ],
      });
    }
    using db = new DatabaseSync(path);
    db.exec('DELETE FROM pi_costs');
    const timeout = AbortSignal.timeout(5000);
    const first = readScope.run(AbortSignal.any([active.signal, timeout]), () =>
      store.listPiSources('active'),
    );
    const firstExpired = assert.rejects(first, ReadDeadlineError);
    await Promise.race([dispatched.promise, first.then(() => assert.fail('no cost commit'))]);
    const second = readScope.run(AbortSignal.any([queued.signal, timeout]), () =>
      store.listPiSources('queued'),
    );
    const secondExpired = assert.rejects(second, ReadDeadlineError);
    while (!interactive.some((job) => job.method === 'commitPiHistoryBackfill')) {
      timeout.throwIfAborted();
      await nextTurn();
    }
    queued.abort(new ReadDeadlineError());
    active.abort(new ReadDeadlineError());
    await Promise.all([firstExpired, secondExpired]);
    postMessage(held);
    held = undefined;
    await store.setPiSyncState({ phase: 'idle', completed: 1, failed: 0, error: null });
    assert.equal((await store.getPiSyncState())?.completed, 1);
    for (const table of ['pi_costs', 'pi_cost_views']) {
      assert.deepEqual(
        db
          .prepare(`SELECT source_id FROM ${table}`)
          .all()
          .map((row) => row.source_id),
        ['active'],
      );
    }
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM session_cost_totals WHERE scope = ?')
        .get('row:source:active')?.n,
      1,
    );
    assert.equal(commits, 1);
  } finally {
    active.abort(new ReadDeadlineError());
    queued.abort(new ReadDeadlineError());
    if (held) postMessage(held);
    post.mock.restore();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pending proxy records and Pi payloads each get a turn on the writer', async () => {
  const store = new AsyncStorage(':memory:');
  const order: string[] = [];
  const key = (i: number) => i.toString(16).padStart(16, '0');
  try {
    await store.waitUntilReady();
    await store.readPiPayload(key(0));
    await store.readPiPayload(key(0));
    // While this read is in flight, queue up both kinds of write.
    const read = store.readPiPayload(key(0));
    const payloads = Array.from({ length: 5 }, (_, i) =>
      store.putPiPayload(key(i), `payload-${i}`, i).then(() => order.push(`payload-${i}`)),
    );
    const createdAt = new Date().toISOString();
    const proxy = store.create({ id: 'proxy', createdAt, request: {} }).then(async () => {
      order.push('create');
      await store.complete('proxy', { status: 'complete', response: {}, rawResponse: '' });
      order.push('complete');
    });
    const batches = Array.from({ length: 3 }, (_, i) =>
      store
        .writeRecordBatch(
          [
            { method: 'create', input: { id: `batch-${i}-a`, createdAt, request: {} } },
            { method: 'create', input: { id: `batch-${i}-b`, createdAt, request: {} } },
          ],
          30_000,
        )
        .then(() => order.push(`batch-${i}`)),
    );
    await Promise.all([read, ...payloads, proxy, ...batches]);
    assert.deepEqual(order, [
      'create',
      'batch-0',
      'payload-0',
      'batch-1',
      'batch-2',
      'payload-1',
      'complete',
      'payload-2',
      'payload-3',
      'payload-4',
    ]);
    assert.equal(await store.readPiPayload(key(4)), 'payload-4');
    assert.equal(await store.recordStatus('proxy'), 'complete');
  } finally {
    await store.close();
  }
});

test('time spent waiting for the worker is deducted from the lock budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-budget-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const locker = new DatabaseSync(path);
  const input = (id: string) => ({
    id,
    createdAt: new Date().toISOString(),
    request: {},
    summary: {},
  });
  try {
    await store.create(input('warm'));
    locker.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const budget = 250;
    const rejectedAt = (promise: Promise<unknown>) =>
      promise.then(
        () => {
          throw new Error('expected the locked write to fail');
        },
        (error: Error) => ({ error, at: performance.now() }),
      );
    const firstStarted = performance.now();
    const first = rejectedAt(store.create(input('first'), budget));
    const second = rejectedAt(store.create(input('second'), budget));
    const firstFailure = await first;
    const secondFailure = await second;
    assert.match(firstFailure.error.message, /locked/i);
    assert.match(secondFailure.error.message, /locked|deadline/i);
    assert.ok(
      firstFailure.at - firstStarted >= budget - 20,
      `the first write actually waited its budget (${Math.round(firstFailure.at - firstStarted)} ms)`,
    );
    assert.ok(
      secondFailure.at - firstFailure.at < 120,
      `the queued write must not get a fresh budget (${Math.round(secondFailure.at - firstFailure.at)} ms)`,
    );
  } finally {
    try {
      locker.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    locker.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an expired worker job is never dispatched even if the database unlocks before dispatch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-expired-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const locker = new DatabaseSync(path);
  try {
    locker.exec('BEGIN IMMEDIATE');
    const first = store.create({ id: 'blocking', createdAt: 'now', request: {} }, 100).catch(() => {
      locker.exec('ROLLBACK');
    });
    const second = store.create({ id: 'expired', createdAt: 'now', request: {} }, 10);
    const rejection = assert.rejects(second, /deadline/i);
    await first;
    await rejection;
    assert.equal(await store.get('expired'), undefined);
  } finally {
    locker.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a dispatched write past its budget and grace is terminated and the writer restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-watchdog-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  try {
    await store.waitUntilReady();
    const worker = (store as unknown as { worker: Worker }).worker;
    const target = worker as unknown as {
      postMessage: (message: unknown) => void;
      terminate: () => Promise<number>;
    };
    const post = target.postMessage.bind(worker);
    const terminate = target.terminate.bind(worker);
    let swallowed = false;
    let terminated = false;
    target.postMessage = (message) => {
      if (!swallowed && (message as { method: string }).method === 'create') {
        swallowed = true;
        return;
      }
      post(message);
    };
    target.terminate = () => {
      terminated = true;
      return terminate();
    };
    const started = performance.now();
    await assert.rejects(
      store.create({ id: 'hung', createdAt: 'now', request: {} }, 50),
      (error: Error) => error.name === 'StorageDeadlineError',
    );
    assert.ok(performance.now() - started >= 50, 'the job budget is respected before termination');
    assert.equal(terminated, true, 'the watchdog terminates the stuck worker');
    await store.create({ id: 'after-restart', createdAt: 'now', request: {} });
    assert.equal((await store.get('after-restart'))?.id, 'after-restart');
    assert.equal(await store.get('hung'), undefined);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('watchdog timeout marks queued jobs as not dispatched while the running job stays dispatched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-watchdog-queued-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  try {
    await store.waitUntilReady();
    const worker = (store as unknown as { worker: Worker }).worker;
    const target = worker as unknown as { postMessage: (message: unknown) => void };
    const post = target.postMessage.bind(worker);
    let swallowed = false;
    target.postMessage = (message) => {
      if (!swallowed && (message as { method: string }).method === 'create') {
        swallowed = true;
        return;
      }
      post(message);
    };
    const running = store.create({ id: 'running', createdAt: 'now', request: {} }, 20);
    const queued = store.create({ id: 'queued', createdAt: 'now', request: {} }, 5000);
    const [runningError, queuedError] = await Promise.all([
      running.then(
        () => undefined,
        (error: Error) => error,
      ),
      queued.then(
        () => undefined,
        (error: Error) => error,
      ),
    ]);
    assert.equal(runningError?.name, 'StorageDeadlineError');
    assert.equal(isDispatchedDeadlineError(runningError), true);
    assert.equal(queuedError?.name, 'StorageDeadlineError');
    assert.equal(isDispatchedDeadlineError(queuedError), false);
    assert.match(queuedError?.message ?? '', /before dispatch/i);
    assert.equal(await store.get('queued'), undefined);
    await store.waitUntilReady();
    await store.create({ id: 'after-restart', createdAt: 'now', request: {} });
    assert.equal((await store.get('after-restart'))?.id, 'after-restart');
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('watchdog restart does not mark other in-progress requests as interrupted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-watchdog-live-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  try {
    await store.waitUntilReady();
    await store.create({ id: 'live-stream', createdAt: 'now', request: {} });
    assert.equal(await store.recordStatus('live-stream'), 'in_progress');
    const worker = (store as unknown as { worker: Worker }).worker;
    const target = worker as unknown as { postMessage: (message: unknown) => void };
    const post = target.postMessage.bind(worker);
    let swallowed = false;
    target.postMessage = (message) => {
      if (!swallowed && (message as { method: string }).method === 'create') {
        swallowed = true;
        return;
      }
      post(message);
    };
    await assert.rejects(
      store.create({ id: 'hung-2', createdAt: 'now', request: {} }, 50),
      (error: Error) => error.name === 'StorageDeadlineError',
    );
    assert.equal(await store.recordStatus('live-stream'), 'in_progress');
    await store.complete('live-stream', { status: 'complete', response: {}, rawResponse: '' });
    assert.equal(await store.recordStatus('live-stream'), 'complete');
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('complete rejects missing or non-progress records without creating or overwriting', async () => {
  const store = new AsyncStorage(':memory:');
  try {
    await store.waitUntilReady();
    const completion = { status: 'complete' as const, response: { ok: true }, rawResponse: '' };
    await assert.rejects(store.complete('missing', completion), /not in progress/);
    assert.equal(await store.get('missing'), undefined);
    await store.create({ id: 'present', createdAt: 'now', request: {} });
    await store.complete('present', completion);
    assert.equal(await store.recordStatus('present'), 'complete');
    await assert.rejects(
      store.complete('present', {
        status: 'error',
        response: { overwritten: true },
        rawResponse: '',
      }),
      /not in progress/,
    );
    assert.equal(await store.recordStatus('present'), 'complete');
  } finally {
    await store.close();
  }
});

test('a guarded completion finishes a create whose committed result was lost', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-guarded-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  const queue = new WriteQueue(store, { deadlineMs: 1000, retryDelayMs: 0 });
  try {
    await store.waitUntilReady();
    const worker = (store as unknown as { worker: Worker }).worker;
    const target = worker as unknown as {
      emit: (event: string | symbol, ...args: unknown[]) => boolean;
    };
    const emit = target.emit.bind(worker);
    let dropped = false;
    target.emit = (event, ...args) => {
      const message = args[0] as { id?: unknown } | undefined;
      if (!dropped && event === 'message' && typeof message?.id === 'number') {
        dropped = true;
        return true;
      }
      return emit(event, ...args);
    };
    const request = queue.create({
      id: 'committed-lost',
      createdAt: new Date().toISOString(),
      request: {},
    });
    assert.deepEqual(await request.done, { ok: false, reason: 'timeout' });
    assert.equal(dropped, true);
    // Let the replacement TypeScript worker finish booting before starting the 1s complete budget.
    await store.maintenance();
    const end = request.complete({
      status: 'complete',
      response: { ok: true },
      rawResponse: '',
    });
    assert.deepEqual(await end.done, { ok: true });
    assert.equal(await store.recordStatus('committed-lost'), 'complete');
  } finally {
    await queue.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('closing terminates a worker stuck on an in-flight write instead of hanging', async () => {
  const store = new AsyncStorage(':memory:');
  await store.waitUntilReady();
  const worker = (store as unknown as { worker: Worker }).worker;
  const target = worker as unknown as {
    postMessage: (message: unknown) => void;
    terminate: () => Promise<number>;
  };
  const post = target.postMessage.bind(worker);
  const terminate = target.terminate.bind(worker);
  let swallowed = false;
  let terminated = false;
  target.postMessage = (message) => {
    if (!swallowed && (message as { method: string }).method === 'create') {
      swallowed = true;
      return;
    }
    post(message);
  };
  target.terminate = () => {
    terminated = true;
    return terminate();
  };
  const stuck = store.create({ id: 'stuck', createdAt: 'now', request: {} }, 50);
  const stuckRejection = assert.rejects(
    stuck,
    (error: Error) => error.name === 'StorageDeadlineError',
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  const started = performance.now();
  const closing = store.close().then(
    () => 'resolved',
    () => 'rejected',
  );
  const outcome = await Promise.race([
    closing,
    new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 3000)),
  ]);
  if (outcome === 'timeout') {
    target.terminate = terminate;
    void terminate();
    await closing;
    assert.fail('close waited forever behind the stuck worker');
  }
  const elapsed = performance.now() - started;
  assert.equal(outcome, 'rejected', 'closing cannot claim success after losing the stuck write');
  assert.ok(elapsed < 3000, `close settled in ${Math.round(elapsed)} ms`);
  assert.equal(terminated, true, 'the watchdog terminates the stuck worker during shutdown');
  await stuckRejection;
  const state = store as unknown as {
    pending: Map<number, unknown>;
    inFlightWatchdog?: unknown;
  };
  assert.equal(state.pending.size, 0);
  assert.equal(state.inFlightWatchdog, undefined);
});

test('a cold home index worker can inspect an initialized database during a write transaction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-home-refresh-open-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const writer = new DatabaseSync(path);
  try {
    writer.exec('BEGIN IMMEDIATE');
    const result = await runRead(
      new AbortController().signal,
      () => store.refreshHomeCache(1),
      2000,
    );
    assert.deepEqual(result, { updated: 0, pending: 0 });
  } finally {
    writer.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a background home refresh never holds the writer past its deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-home-refresh-deadline-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  await store.create({
    id: 'live',
    sessionId: 'test',
    createdAt: 'now',
    request: { messages: [] },
  });
  // 记录主连接真正派发了哪些作业：首页重建若占着这条唯一的连接，后续写入就排不上。
  const dispatched: string[] = [];
  const worker = (store as unknown as { worker: { postMessage: (message: unknown) => void } })
    .worker;
  const post = worker.postMessage.bind(worker);
  worker.postMessage = (message) => {
    dispatched.push((message as { method: string }).method);
    post(message);
  };
  // 真实锁住整库，让首页索引的派生写入无法完成。
  const other = new DatabaseSync(path);
  other.exec('BEGIN EXCLUSIVE');
  try {
    const started = performance.now();
    await assert.rejects(
      runRead(new AbortController().signal, () => store.refreshHomeCache(1), 150),
      ReadDeadlineError,
    );
    assert.ok(performance.now() - started < 2000, 'refresh deadline must not wait for the lock');
    // 超时后首页索引连接被终止，主连接必须立刻能派发真实写入，而不是排在它后面。
    void store.create({ id: 'after', createdAt: 'now', request: { messages: [] } }).catch(() => {});
    const dispatchDeadline = performance.now() + 1000;
    while (!dispatched.includes('create') && performance.now() < dispatchDeadline)
      await new Promise((resolve) => setImmediate(resolve));
    assert.ok(dispatched.includes('create'), 'write was still queued behind the expired refresh');
  } finally {
    try {
      other.exec('ROLLBACK');
    } catch {
      /* already released */
    }
    other.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('idle maintenance reports WAL busy readers and reclaims after release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-idle-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const reader = new DatabaseSync(path);
  try {
    reader.exec('BEGIN; SELECT * FROM records');
    await store.create({ id: 'live', createdAt: 'now', request: { messages: [] } });
    await new Promise((r) => setImmediate(r));
    assert.equal(await store.maintainWhenIdle(), true);
    assert.equal(store.maintenanceState?.checkpoint.busy, true);
    assert.ok((store.maintenanceState?.walBytes ?? 0) > 0);
    reader.exec('ROLLBACK');
    await new Promise((r) => setImmediate(r));
    assert.equal(await store.maintainWhenIdle(), true);
    assert.equal(store.maintenanceState?.checkpoint.busy, false);
    assert.equal(store.maintenanceState?.walBytes, 0);
  } finally {
    reader.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('worker errors keep the sqlite code so only transient locks look retryable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-error-'));
  const path = join(dir, 'loom.sqlite');
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  try {
    const input = {
      id: 'duplicate',
      createdAt: new Date().toISOString(),
      request: {},
      summary: {},
    };
    await store.create(input);
    const error = await store.create(input).then(
      () => undefined,
      (failure: Error & { code?: string; errcode?: number }) => failure,
    );
    assert.ok(error instanceof Error, 'the second insert must fail');
    assert.equal(error.code, 'ERR_SQLITE_ERROR', 'the worker must not reduce the error to text');
    assert.equal(typeof error.errcode, 'number');
    assert.equal(isTransientStorageError(error), false, 'a constraint error is not worth a retry');
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
