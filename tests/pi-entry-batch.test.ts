import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { Storage } from '../src/storage.ts';

const source = {
  id: 'source',
  sessionId: 'session',
  path: '/synthetic/file',
  root: '/synthetic',
  identity: 'device:inode',
  status: 'available',
};
const timestamp = '2026-11-01T01:00:00Z';
const entry = (id: string, offset: number, raw: unknown = { id }) => ({
  id,
  parentId: null,
  type: 'message',
  timestamp,
  offset,
  raw,
});
const assistant = (id: string, text: string) => ({
  id,
  type: 'message',
  timestamp,
  message: {
    role: 'assistant',
    model: 'deepseek-flash',
    content: [{ type: 'text', text }],
    usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
  },
});
const utf8 = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

function withStorage(fn: (storage: Storage, path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-batch-'));
  const path = join(dir, 'db.sqlite');
  const storage = new Storage(path);
  try {
    storage.putPiSource(source);
    fn(storage, path);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const commit = (
  storage: Storage,
  entries: ReturnType<typeof entry>[],
  expectedOffset: number,
  offset: number,
  generation = 0,
) => storage.commitPiBatch({ sourceId: source.id, generation, expectedOffset, offset, entries });

test('paged reads cover the whole history and match the full read row for row', () =>
  withStorage((storage) => {
    commit(
      storage,
      [
        entry('a', 0, { type: 'message', message: { role: 'user', content: '你好' } }),
        entry('b', 10, assistant('b', 'plain english reply')),
        entry('c', 20, assistant('c', '中文回复 / mixed')),
        entry('d', 30, { type: 'custom', note: 'not a message' }),
        entry('e', 40, assistant('e', 'x'.repeat(500))),
      ],
      0,
      50,
    );
    const full = storage.listPiEntries(source.id);
    assert.equal(full.length, 5);
    const rows: typeof full = [];
    const revisions = new Set<string>();
    let after = -1;
    for (let guard = 0; guard < 10; guard++) {
      const batch = storage.listPiEntriesBatch(source.id, after, 2);
      assert.equal(batch.revision, storage.piHistoryRevision(source.id));
      revisions.add(batch.revision);
      rows.push(...batch.rows);
      after = batch.nextAfter;
      if (batch.done) break;
    }
    assert.equal(revisions.size, 1);
    // 行形状必须与完整读取相同（含 raw 与 cost 快照），分批只是切分方式不同。
    assert.deepEqual(rows, full);
    assert.ok(rows[1]?.cost);
    assert.equal(storage.listPiEntriesBatch(source.id, after).rows.length, 0);
  }));

test('pages stop at the inflated byte budget but still return one oversized entry', () =>
  withStorage((storage) => {
    commit(
      storage,
      [
        entry('small', 0, { type: 'custom', note: 'small' }),
        entry('huge', 10, assistant('huge', '巨'.repeat(4000))),
        entry('tail', 20, { type: 'custom', note: 'tail' }),
      ],
      0,
      30,
    );
    const maxBytes = 2000;
    const pages: { ids: string[]; bytes: number; done: boolean }[] = [];
    let after = -1;
    for (let guard = 0; guard < 10; guard++) {
      const batch = storage.listPiEntriesBatch(source.id, after, 8, maxBytes);
      pages.push({
        ids: batch.rows.map((row) => row.id),
        bytes: batch.rows.reduce((sum, row) => sum + utf8(row.raw), 0),
        done: batch.done,
      });
      // 游标必须前进，否则超预算的单条会变成死循环。
      assert.ok(batch.nextAfter > after);
      after = batch.nextAfter;
      if (batch.done) break;
    }
    assert.deepEqual(
      pages.map((page) => page.ids),
      [['small'], ['huge'], ['tail']],
    );
    assert.equal(pages[0]?.done, false);
    assert.ok((pages[0]?.bytes ?? 0) <= maxBytes);
    // 单条超过预算时仍然返回它，同一页也不塞入后面的行。
    assert.ok((pages[1]?.bytes ?? 0) > maxBytes);
    assert.equal(pages[2]?.done, true);
  }));

test('an old revision is rejected after an append or a generation switch', () =>
  withStorage((storage) => {
    commit(storage, [entry('a', 0, assistant('a', 'first'))], 0, 10);
    const revision = storage.listPiEntriesBatch(source.id, -1, 8).revision;
    assert.equal(revision, storage.piHistoryRevision(source.id));
    assert.deepEqual(storage.listPiEntriesBatch(source.id, 0, 8, undefined, revision).rows, []);
    const reject = (sourceId = source.id) =>
      assert.throws(
        () => storage.listPiEntriesBatch(sourceId, 0, 8, undefined, revision),
        (error: Error & { name?: string; expected?: string; actual?: string }) => {
          assert.equal(error.name, 'PiRevisionMismatchError');
          assert.equal(error.expected, revision);
          assert.notEqual(error.actual, revision);
          assert.match(error.message, /Pi history changed/);
          return true;
        },
      );
    commit(storage, [entry('b', 10, assistant('b', 'second'))], 10, 20);
    reject();
    const next = storage.beginPiGeneration(source.id);
    commit(storage, [entry('a', 0, assistant('a', 'first'))], 0, 10, next);
    storage.activatePiGeneration(source.id, next);
    reject();
    // 切换后的新 revision 可以正常驱动分页。
    const fresh = storage.listPiEntriesBatch(source.id, -1, 8);
    assert.equal(fresh.revision, storage.piHistoryRevision(source.id));
    assert.notEqual(fresh.revision, revision);
    assert.deepEqual(
      fresh.rows.map((row) => row.id),
      ['a'],
    );
  }));

test('the worker forwards pages, keeps cost rows, and surfaces revision errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-batch-worker-'));
  const store = new AsyncStorage(join(dir, 'db.sqlite'));
  try {
    await store.putPiSource(source);
    await store.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 30,
      entries: [entry('a', 0, assistant('a', 'one')), entry('b', 10, assistant('b', 'two'))],
    });
    const first = await store.listPiEntriesBatch(source.id, -1, 1);
    assert.deepEqual(
      first.rows.map((row) => row.id),
      ['a'],
    );
    assert.equal(first.done, false);
    assert.ok(first.rows[0]?.cost);
    const second = await store.listPiEntriesBatch(
      source.id,
      first.nextAfter,
      1,
      1024 * 1024,
      first.revision,
    );
    assert.deepEqual(
      second.rows.map((row) => row.id),
      ['b'],
    );
    assert.equal(second.done, true);
    assert.deepEqual([...first.rows, ...second.rows], await store.listPiEntries(source.id));
    // 追加后再用旧 revision 读，worker 必须还原同一个错误类型，而不是变成普通失败。
    await store.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 30,
      offset: 40,
      entries: [entry('c', 30, assistant('c', 'three'))],
    });
    await assert.rejects(store.listPiEntriesBatch(source.id, 30, 8, undefined, first.revision), {
      name: 'PiRevisionMismatchError',
    });
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a paged read is interactive: live writes stay ahead, queued history does not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-batch-priority-'));
  const store = new AsyncStorage(join(dir, 'db.sqlite'));
  const order: string[] = [];
  try {
    await store.waitUntilReady();
    await store.putPiSource(source);
    await store.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('a', 0, assistant('a', 'only'))],
    });
    // 派发中的任务无法抢占；扣住第一个任务，让后续任务都排在队列里再放行。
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
    const page = store.listPiEntriesBatch(source.id).then((batch) => {
      order.push('batch');
      return batch;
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
    const [, batch] = await Promise.all([Promise.all([...history, live]), page]);
    assert.deepEqual(
      batch.rows.map((row) => row.id),
      ['a'],
    );
    assert.equal(batch.done, true);
    assert.ok(order.indexOf('create') < order.indexOf('batch'), order.join(', '));
    assert.ok(order.indexOf('batch') < order.indexOf('history-1'), order.join(', '));
    await store.close();
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing body is reported instead of silently shortening the history', () =>
  withStorage((storage, path) => {
    commit(
      storage,
      [entry('a', 0, assistant('a', 'one')), entry('b', 10, assistant('b', 'two'))],
      0,
      20,
    );
    const db = new DatabaseSync(path);
    try {
      db.prepare('DELETE FROM pi_entry_bodies WHERE source_id = ? AND id = ?').run(source.id, 'a');
    } finally {
      db.close();
    }
    const missing = (error: Error & { name?: string; entryId?: string }) => {
      assert.equal(error.name, 'PiEntryBodyMissingError');
      assert.equal(error.entryId, 'a');
      assert.match(error.message, /has no stored body/);
      return true;
    };
    // 完整读取与分批读取都必须报错：跳过缺正文的条目会把残缺历史显示成完整历史。
    assert.throws(() => storage.listPiEntries(source.id), missing);
    assert.throws(() => storage.listPiEntriesBatch(source.id, -1, 8), missing);
  }));

test('the worker keeps a missing-body error identifiable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-batch-missing-'));
  const path = join(dir, 'db.sqlite');
  const store = new AsyncStorage(path);
  try {
    await store.putPiSource(source);
    await store.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('a', 0, assistant('a', 'one'))],
    });
    const db = new DatabaseSync(path);
    try {
      db.prepare('DELETE FROM pi_entry_bodies WHERE source_id = ? AND id = ?').run(source.id, 'a');
    } finally {
      db.close();
    }
    await assert.rejects(store.listPiEntriesBatch(source.id), { name: 'PiEntryBodyMissingError' });
    await assert.rejects(store.listPiEntries(source.id), { name: 'PiEntryBodyMissingError' });
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
