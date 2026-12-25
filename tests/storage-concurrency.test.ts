import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { Storage } from '../src/storage.ts';
import { WriteQueue } from '../src/write-queue.ts';

const record = (id: string) => ({ id, createdAt: '2026-01-01', request: { messages: [] } });
const completion = { status: 'complete' as const, response: {}, rawResponse: '' };

async function temporary(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'loom-concurrency-'));
  return { dir, path: join(dir, 'loom.sqlite') };
}

test('file databases run in WAL with full durability and checkpoint on close', async () => {
  const { dir, path } = await temporary();
  const storage = new Storage(path);
  try {
    const state = storage.maintenance();
    assert.equal(state.journalMode, 'wal');
    assert.equal(state.synchronous, 2, 'synchronous=FULL keeps the durability promise');
    assert.equal(state.checkpoint.busy, false);
    storage.create(record('a'));
    storage.complete('a', completion);
    assert.ok(storage.maintenance().pageCount > 0);
    if (process.platform !== 'win32')
      assert.equal(
        statSync(`${path}-wal`).mode & 0o777,
        0o600,
        'the WAL holds the newest plaintext, so it gets the same owner-only mode as the database',
      );
  } finally {
    storage.close();
  }
  try {
    assert.equal(
      existsSync(`${path}-wal`) ? statSync(`${path}-wal`).size : 0,
      0,
      'close checkpoints the WAL so the database is a single file again',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an in-memory database keeps its own journal mode without failing startup', () => {
  const storage = new Storage(':memory:');
  try {
    assert.notEqual(storage.maintenance().journalMode, 'wal');
    storage.create(record('a'));
    assert.equal(storage.get('a')?.id, 'a');
  } finally {
    storage.close();
  }
});

test('a long external read does not block commits and releases the WAL afterwards', async () => {
  const { dir, path } = await temporary();
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const reader = new DatabaseSync(path);
  try {
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) AS n FROM records').get();
    // Before WAL this commit had to wait for the reader or fail with "database is locked".
    await store.create(record('during-read'));
    await store.complete('during-read', completion);
    assert.equal((await store.get('during-read'))?.status, 'complete');
    const busy = await store.checkpoint('truncate');
    assert.equal(busy.busy, true, 'a checkpoint cannot truncate while a reader is open');
    const duringRead = await store.maintenance();
    assert.equal(duringRead.journalMode, 'wal');
    assert.ok(duringRead.walBytes > 0, 'the uncheckpointed WAL is reported, not hidden');
    reader.exec('COMMIT');
    const recovered = await store.checkpoint('truncate');
    assert.equal(recovered.busy, false);
    assert.equal(
      (await store.maintenance()).walBytes,
      0,
      'a truncating checkpoint empties the WAL once readers are gone',
    );
  } finally {
    try {
      reader.exec('ROLLBACK');
    } catch {
      /* already committed */
    }
    reader.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('waiting for an external write lock is bounded by the accepted budget', async () => {
  const { dir, path } = await temporary();
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const locker = new DatabaseSync(path);
  try {
    await store.create(record('warm'));
    locker.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const started = performance.now();
    const stored = await new Promise<{ ok: boolean }>((resolve) => {
      const queue = new WriteQueue(store, {
        deadlineMs: 300,
        maxAttempts: 5,
        retryDelayMs: 20,
        maxRetryDelayMs: 100,
      });
      void queue.create(record('locked')).done.then((result) => resolve(result));
    });
    const waited = performance.now() - started;
    assert.equal(stored.ok, false, 'a write lock held past the budget is a clear failure');
    assert.ok(waited < 3000, `waited ${Math.round(waited)} ms for a 300 ms budget`);
    // Nothing claims the failed write landed.
    assert.equal(await store.get('locked'), undefined);
    locker.exec('ROLLBACK');
    const queue = new WriteQueue(store, { deadlineMs: 2000 });
    const retried = queue.create(record('after-lock'));
    assert.equal(retried.accepted, true);
    assert.deepEqual(await retried.done, { ok: true });
    assert.equal((await store.get('after-lock'))?.id, 'after-lock');
    await queue.close();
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

test('a short external write lock is retried and the record is stored once', async () => {
  const { dir, path } = await temporary();
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const locker = new DatabaseSync(path);
  try {
    await store.create(record('warm'));
    locker.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const release = setTimeout(() => {
      try {
        locker.exec('COMMIT');
      } catch {
        /* test teardown may release first */
      }
    }, 60);
    const queue = new WriteQueue(store, { deadlineMs: 5000, retryDelayMs: 20, maxAttempts: 6 });
    const request = queue.create(record('short-lock'));
    assert.deepEqual(await request.done, { ok: true });
    assert.deepEqual(await request.complete(completion).done, { ok: true });
    clearTimeout(release);
    assert.equal(storedRows(path, 'short-lock'), 1, 'the retried request exists exactly once');
    assert.equal((await store.get('short-lock'))?.status, 'complete');
    assert.equal(queue.stats.failed, 0);
    await queue.close();
  } finally {
    try {
      locker.exec('ROLLBACK');
    } catch {
      /* already committed */
    }
    locker.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a burst of queued writes shares WAL commits while preserving each record', async () => {
  const { dir, path } = await temporary();
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const queue = new WriteQueue(store);
  try {
    const before = statSync(`${path}-wal`).size;
    const tickets = Array.from({ length: 32 }, (_, i) => queue.create(record(`burst-${i}`)));
    assert.ok(
      (await Promise.all(tickets.map((ticket) => ticket.done))).every((result) => result.ok),
    );
    assert.equal((await store.list()).length, 32);
    const frames = (statSync(`${path}-wal`).size - before) / (4096 + 24);
    assert.ok(frames < 32, `expected fewer WAL frames than separate commits, got ${frames}`);
  } finally {
    await queue.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed write in a batch leaves other records and dependencies usable', async () => {
  const { dir, path } = await temporary();
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const queue = new WriteQueue(store);
  try {
    await store.create(record('existing'));
    const first = queue.create(record('first'));
    const duplicate = queue.create(record('existing'));
    const last = queue.create(record('last'));
    const dependent = duplicate.complete(completion);
    const finished = last.complete(completion);
    assert.deepEqual(await first.done, { ok: true });
    assert.equal((await duplicate.done).ok, false);
    assert.deepEqual(await last.done, { ok: true });
    assert.deepEqual(await dependent.done, { ok: false, reason: 'dependency' });
    assert.deepEqual(await finished.done, { ok: true });
    assert.equal((await store.get('existing'))?.status, 'in_progress');
    assert.equal((await store.get('last'))?.status, 'complete');
  } finally {
    await queue.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('simultaneous sessions, history sync and lists commit while an external reader stays open', async () => {
  const { dir, path } = await temporary();
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const queue = new WriteQueue(store);
  const reader = new DatabaseSync(path);
  try {
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM records').get();
    const sources = Array.from({ length: 4 }, (_, i) => ({
      id: `source-${i}`,
      sessionId: `session-${i}`,
      path: `/synthetic/${i}`,
      root: '/synthetic',
      identity: `inode-${i}`,
      status: 'available',
    }));
    await Promise.all(sources.map((source) => store.putPiSource(source)));
    const tickets = Array.from({ length: 500 }, (_, i) =>
      queue.create({ ...record(`parallel-${i}`), sessionId: `session-${i % 4}` }),
    );
    const requests = [
      ...tickets.map((ticket) => ticket.done),
      ...tickets.map((ticket) => ticket.complete(completion).done),
    ];
    const syncs = sources.map((source) =>
      store.commitPiBatch({
        sourceId: source.id,
        generation: 0,
        expectedOffset: 0,
        offset: 32,
        entries: Array.from({ length: 32 }, (_, i) => ({
          id: `entry-${i}`,
          parentId: i ? `entry-${i - 1}` : null,
          type: 'message',
          timestamp: '2026-11-01',
          offset: i,
          raw: { message: { role: i % 2 ? 'assistant' : 'user', content: 'history'.repeat(1024) } },
        })),
      }),
    );
    const lists = Array.from({ length: 8 }, () => store.homeSessionPage(0, 20, 'tokens'));
    const [results] = await Promise.all([Promise.all(requests), ...syncs, ...lists]);
    assert.equal(results.filter((result) => result.ok).length, 1000);
    const stored = await store.list();
    assert.equal(stored.length, 500);
    assert.ok(stored.every((row) => row.status === 'complete'));
    for (const source of sources) assert.equal((await store.listPiEntries(source.id)).length, 32);
    assert.equal(queue.stats.succeeded, 1000);
    assert.equal(queue.stats.rejectedFull, 0);
    assert.equal(queue.stats.failed + queue.stats.timedOut, 0);
    assert.equal(
      reader.prepare('SELECT count(*) AS n FROM records').get()?.n,
      0,
      'the old read snapshot stayed open throughout',
    );
    assert.equal((await store.checkpoint('truncate', 0)).busy, true);
    reader.exec('COMMIT');
    assert.equal(await store.maintainWhenIdle(), true);
    assert.equal(store.maintenanceState?.walBytes, 0);
  } finally {
    try {
      reader.exec('ROLLBACK');
    } catch {
      /* committed */
    }
    reader.close();
    await queue.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a read-only payload read keeps one WAL snapshot while another connection prunes it', async () => {
  const { dir, path } = await temporary();
  const writer = new Storage(path);
  const reader = new Storage(path, { readOnly: true });
  const key = '0123456789abcdef';
  const at = 123;
  const body = '{"messages":[{"role":"user","content":"keep"}]}';
  try {
    writer.putPiPayload(key, body, at);
    const content = (reader as unknown as { content: { read: (id: number) => string } }).content;
    const original = content.read.bind(content);
    let deleted = false;
    content.read = (id) => {
      if (!deleted) {
        deleted = true;
        writer.deletePiPayloads([{ key, at }]);
      }
      return original(id);
    };
    assert.equal(reader.readPiPayload(key), body);
    assert.equal(writer.listPiPayloads().length, 0);
    assert.equal(reader.readPiPayload(key), undefined);
    assert.equal(writer.checkpoint('truncate', 100).busy, false);
  } finally {
    reader.close();
    writer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function storedRows(path: string, id: string): number {
  const db = new DatabaseSync(path);
  try {
    return Number(db.prepare('SELECT count(*) AS n FROM records WHERE id = ?').get(id)?.n);
  } finally {
    db.close();
  }
}
