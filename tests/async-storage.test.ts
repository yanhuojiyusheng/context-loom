import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';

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
