import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';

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
