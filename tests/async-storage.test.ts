import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { isTransientStorageError } from '../src/storage-errors.ts';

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
