import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { Storage } from '../src/storage.ts';
import { makeVersion } from './legacy-schema.ts';

const source = {
  id: 'source',
  sessionId: 'session',
  path: '/synthetic/file',
  root: '/synthetic',
  identity: 'device:inode',
  status: 'available',
};
const entry = (id: string, offset: number) => ({
  id,
  parentId: null,
  type: 'message',
  timestamp: null,
  offset,
  raw: { id },
});

test('checkpoint and entries commit atomically and survive worker restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-checkpoint-'));
  const path = join(dir, 'db.sqlite');
  let storage = new AsyncStorage(path);
  try {
    await storage.putPiSource(source);
    assert.deepEqual(await storage.listPiSourceRefs(), [{ ...source, activeGeneration: 0 }]);
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('a', 0)],
      checkpoint: { hash: 'prefix-10' },
    });
    await assert.rejects(
      storage.commitPiBatch({
        sourceId: source.id,
        generation: 0,
        expectedOffset: 10,
        offset: 10,
        entries: [],
        checkpoint: {
          hash: 'prefix-10',
          segments: [{ offset: 0, length: 10, hash: 'a'.repeat(64) }],
          segmentFingerprint: 'wrong',
        },
      }),
      /Invalid pi segment fingerprint/,
    );
    await assert.rejects(
      storage.commitPiBatch({
        sourceId: source.id,
        generation: 0,
        expectedOffset: 10,
        offset: 20,
        entries: [entry('b', 10), entry('a', 15)],
        checkpoint: { hash: 'prefix-20' },
      }),
    );
    await storage.close();
    storage = new AsyncStorage(path);
    assert.deepEqual(await storage.getPiCheckpoint(source.id, 0), { hash: 'prefix-10' });
    assert.deepEqual(await storage.listPiGenerations(source.id), [
      { generation: 0, offset: 10, checkpoint: { hash: 'prefix-10' }, active: true },
    ]);
    assert.deepEqual(
      (await storage.listPiEntries(source.id)).map((e) => e.id),
      ['a'],
    );
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 10,
      offset: 20,
      entries: [entry('b', 10)],
    });
    assert.equal(await storage.getPiCheckpoint(source.id, 0), undefined);
    const generation = await storage.beginPiGeneration(source.id);
    assert.equal((await storage.listPiGenerations(source.id)).length, 2);
    await storage.discardPiGeneration(source.id, generation);
    assert.equal((await storage.listPiGenerations(source.id)).length, 1);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('copying a verified generation is bounded, durable, and keeps the active view intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-copy-'));
  const path = join(dir, 'db.sqlite');
  let storage = new AsyncStorage(path);
  try {
    await storage.putPiSource(source);
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 2000020,
      entries: [entry('a', 10), entry('b', 20), entry('large', 30), entry('last', 2000010)],
      checkpoint: { hash: 'old' },
    });
    const next = await storage.beginPiGeneration(source.id);
    assert.equal(
      await storage.copyPiGenerationBatch(source.id, 0, next, 0, 2, { hash: 'target' }),
      30,
    );
    assert.deepEqual(
      (await storage.listPiEntries(source.id)).map((item) => item.id),
      ['a', 'b', 'large', 'last'],
    );
    await assert.rejects(
      storage.copyPiGenerationBatch(source.id, 0, next, 0, 2, { hash: 'target' }),
      /progress/i,
    );
    await assert.rejects(
      storage.copyPiGenerationBatch(source.id, 0, 0, 2000020, 2, { hash: 'target' }),
    );
    await storage.close();
    storage = new AsyncStorage(path);
    assert.equal(await storage.getPiProgress(source.id, next), 30);
    assert.deepEqual(await storage.getPiCheckpoint(source.id, next), { hash: 'target' });
    assert.equal(
      await storage.copyPiGenerationBatch(source.id, 0, next, 30, 1, { hash: 'target' }),
      2000010,
    );
    assert.equal(
      await storage.copyPiGenerationBatch(source.id, 0, next, 2000010, 64, { hash: 'target' }),
      2000020,
    );
    await storage.activatePiGeneration(source.id, next);
    assert.deepEqual(
      (await storage.listPiEntries(source.id)).map((item) => item.id),
      ['a', 'b', 'large', 'last'],
    );
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('copying the final batch uses the committed end even across a large offset span', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    const entries = Array.from({ length: 20 }, (_, index) =>
      entry(`entry-${index}`, index * 200_000),
    );
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 4_000_000,
      entries,
      checkpoint: { hash: 'original' },
    });
    const next = storage.beginPiGeneration(source.id);
    assert.equal(
      storage.copyPiGenerationBatch(source.id, 0, next, 0, 256, { hash: 'copied' }),
      4_000_000,
    );
    storage.activatePiGeneration(source.id, next);
    assert.deepEqual(
      storage.listPiEntries(source.id).map((item) => item.id),
      entries.map((item) => item.id),
    );
  } finally {
    storage.close();
  }
});

test('pruning and discarding remove only costs with no surviving generation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-cost-prune-'));
  const path = join(dir, 'db.sqlite');
  const storage = new Storage(path);
  try {
    storage.putPiSource(source);
    const priced = (id: string, offset: number, input: number) => ({
      ...entry(id, offset),
      timestamp: '2026-11-01T01:00:00Z',
      raw: {
        type: 'message',
        message: {
          role: 'assistant',
          model: 'group/sol',
          responseModel: 'codex/gpt-6.1-terra',
          usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      },
    });
    const commit = (generation: number, entries: ReturnType<typeof priced>[]) =>
      storage.commitPiBatch({
        sourceId: source.id,
        generation,
        expectedOffset: 0,
        offset: entries.length,
        entries,
        checkpoint: { hash: `generation-${generation}` },
      });
    commit(0, [priced('same', 0, 100), priced('changed', 1, 200), priced('old', 2, 300)]);
    const active = storage.beginPiGeneration(source.id);
    commit(active, [priced('same', 0, 100), priced('changed', 1, 400)]);
    storage.activatePiGeneration(source.id, active);
    const staged = storage.beginPiGeneration(source.id);
    commit(staged, [priced('old', 0, 300), priced('staged', 1, 500)]);
    using db = new DatabaseSync(path, { readOnly: true });
    const costs = () =>
      db
        .prepare('SELECT entry_id FROM pi_costs ORDER BY entry_id')
        .all()
        .map((row) => row.entry_id);
    assert.deepEqual(costs(), ['changed', 'changed', 'old', 'same', 'staged']);
    for (let index = 0; index < 3; index++)
      assert.equal(storage.prunePiGenerations(source.id, 1), true);
    assert.deepEqual(costs(), ['changed', 'old', 'same', 'staged']);
    storage.discardPiGeneration(source.id, staged);
    assert.deepEqual(costs(), ['changed', 'same']);
    assert.ok(storage.listPiEntries(source.id).every((item) => item.cost));
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruning is bounded, preserves hide baselines, and invalidates interrupted checkpoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-prune-'));
  const path = join(dir, 'db.sqlite');
  let storage = new AsyncStorage(path);
  try {
    await storage.putPiSource(source);
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 30,
      entries: [entry('a', 0), entry('b', 10), entry('c', 20)],
      checkpoint: { hash: 'old' },
    });
    await storage.hidePiSession(source.sessionId, {
      sourceId: source.id,
      generation: 0,
      offset: 30,
      identity: source.identity,
    });
    const next = await storage.beginPiGeneration(source.id);
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: next,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('new', 0)],
      checkpoint: { hash: 'new' },
    });
    await storage.activatePiGeneration(source.id, next);
    assert.equal(await storage.prunePiGenerations(source.id, 1), false);
    assert.equal((await storage.listPiGenerations(source.id)).length, 2);
    await storage.restorePiSession(source.sessionId);
    assert.equal(await storage.prunePiGenerations(source.id, 1), true);
    assert.equal(await storage.getPiCheckpoint(source.id, 0), undefined);
    assert.equal(await storage.getPiProgress(source.id, 0), 30);
    await storage.close();
    storage = new AsyncStorage(path);
    assert.equal(await storage.getPiCheckpoint(source.id, 0), undefined);
    assert.equal(await storage.prunePiGenerations(source.id, 1), true);
    assert.equal(await storage.prunePiGenerations(source.id, 1), true);
    assert.equal(await storage.prunePiGenerations(source.id, 1), false);
    assert.deepEqual(
      (await storage.listPiEntries(source.id)).map((item) => item.id),
      ['new'],
    );
    assert.deepEqual(
      (await storage.listPiGenerations(source.id)).map((item) => item.generation),
      [next],
    );
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version 5 database is refused and its sync state stays readable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-v5-'));
  const path = join(dir, 'db.sqlite');
  try {
    let storage = new Storage(path);
    storage.setPiSyncState({ phase: 'failed', completed: 2, failed: 1, error: 'Unavailable' });
    storage.close();
    const old = new DatabaseSync(path);
    makeVersion(old, 5);
    old.close();
    // 自动升级已经取消：旧库在启动时被明确拒绝，原样留给离线迁移。
    assert.throws(
      () => new Storage(path),
      /Database schema version 5 requires an explicit offline migration/,
    );
    assert.equal(
      readdirSync(dir).find((name) => name.includes('.backup-')),
      undefined,
    );
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 5);
    assert.equal(check.prepare('SELECT failed FROM pi_sync_state').get()?.failed, 1);
    assert.equal(
      check
        .prepare(
          "SELECT count(*) AS n FROM pragma_table_info('pi_sync_state') WHERE name = 'failures'",
        )
        .get()?.n,
      0,
    );
    check.close();
    // 迁移完成后（Task 3）这份数据仍要能读回来，这里保留字段语义作为迁移验收依据。
    storage = new Storage(':memory:');
    storage.setPiSyncState({
      phase: 'failed',
      completed: 2,
      failed: 2,
      error: 'Unavailable',
      failures: [{ root: '/sessions' }, { root: '/other', path: '/other/file.jsonl' }],
    });
    assert.deepEqual(storage.getPiSyncState()?.failures, [
      { root: '/sessions' },
      { root: '/other', path: '/other/file.jsonl' },
    ]);
    storage.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version 4 database is refused and hidden sessions keep their baseline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-v4-'));
  const path = join(dir, 'db.sqlite');
  try {
    const storage = new Storage(path);
    storage.putPiSource(source);
    storage.hidePiSession(source.sessionId, {
      sourceId: source.id,
      generation: 0,
      offset: 0,
      identity: source.identity,
    });
    storage.close();
    const old = new DatabaseSync(path);
    makeVersion(old, 4);
    old.close();
    assert.throws(
      () => new Storage(path),
      /Database schema version 4 requires an explicit offline migration/,
    );
    assert.equal(
      readdirSync(dir).find((name) => name.includes('.backup-')),
      undefined,
    );
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 4);
    assert.equal(
      check.prepare('SELECT baseline_identity FROM pi_hidden').get()?.baseline_identity,
      source.identity,
    );
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version 2 database is refused and its pi history stays stored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-v2-'));
  const path = join(dir, 'db.sqlite');
  try {
    const storage = new Storage(path);
    storage.putPiSource(source);
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('a', 0)],
    });
    storage.close();
    const old = new DatabaseSync(path);
    makeVersion(old, 2);
    old.close();
    assert.throws(
      () => new Storage(path),
      /Database schema version 2 requires an explicit offline migration/,
    );
    assert.equal(
      readdirSync(dir).find((name) => name.includes('.backup-')),
      undefined,
    );
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 2);
    assert.equal(check.prepare('SELECT offset FROM pi_generations').get()?.offset, 10);
    assert.equal(check.prepare('SELECT id FROM pi_entries').get()?.id, 'a');
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version 1 database is refused and captured requests stay stored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-migrate-'));
  const path = join(dir, 'db.sqlite');
  try {
    const storage = new Storage(path);
    storage.create({ id: 'request', createdAt: '2026', request: { messages: ['original'] } });
    storage.close();
    const db = new DatabaseSync(path);
    makeVersion(db, 1);
    db.close();
    assert.throws(
      () => new Storage(path),
      /Database schema version 1 requires an explicit offline migration/,
    );
    assert.equal(
      readdirSync(dir).find((name) => name.includes('.backup-')),
      undefined,
    );
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(check.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('existing sources without a recorded root identity are not silently trusted', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    assert.equal(storage.bindPiRoot(source.root, 'new-root'), 'changed');
    assert.equal(storage.listPiSources()[0]?.status, source.status);
    assert.equal(storage.bindPiRoot('/another-root', 'first'), true);
    assert.equal(storage.bindPiRoot('/another-root', 'first'), true);
    assert.equal(storage.bindPiRoot('/another-root', 'replacement'), 'changed');
    assert.equal(storage.bindPiRoot('/another-root', 'replacement'), true);
  } finally {
    storage.close();
  }
});

test('pi batches are atomic and generations preserve the visible history', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('a', 0)],
    });
    assert.throws(() =>
      storage.commitPiBatch({
        sourceId: source.id,
        generation: 0,
        expectedOffset: 10,
        offset: 20,
        entries: [entry('b', 10), entry('a', 15)],
      }),
    );
    assert.equal(storage.getPiProgress(source.id, 0), 10);
    assert.deepEqual(
      storage.listPiEntries(source.id).map((e) => e.id),
      ['a'],
    );
    const next = storage.beginPiGeneration(source.id);
    storage.commitPiBatch({
      sourceId: source.id,
      generation: next,
      expectedOffset: 0,
      offset: 8,
      entries: [entry('c', 0)],
    });
    assert.deepEqual(
      storage.listPiEntries(source.id).map((e) => e.id),
      ['a'],
    );
    storage.activatePiGeneration(source.id, next);
    assert.deepEqual(
      storage.listPiEntries(source.id).map((e) => e.id),
      ['c'],
    );
    assert.throws(() => storage.discardPiGeneration(source.id, next));
    storage.discardPiGeneration(source.id, 0);
  } finally {
    storage.close();
  }
});

test('hide baselines require matching committed activity and support manual restoration', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('old', 0)],
    });
    storage.hidePiSession('session', {
      sourceId: source.id,
      generation: 0,
      identity: source.identity,
      offset: 20,
    });
    assert.equal(
      storage.restorePiSessionForActivity('session', source.id, 0, source.identity, 20),
      false,
    );
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 10,
      offset: 30,
      entries: [entry('existing', 10), entry('new', 20)],
    });
    assert.equal(
      storage.restorePiSessionForActivity('session', source.id, 0, source.identity, 10),
      false,
    );
    assert.equal(storage.restorePiSessionForActivity('session', source.id, 0, 'other', 20), false);
    assert.equal(
      storage.restorePiSessionForActivity('session', source.id, 0, source.identity, 20),
      true,
    );
    storage.hidePiSession('session');
    assert.equal(
      storage.restorePiSessionForActivity('session', source.id, 0, source.identity, 20),
      false,
    );
    assert.equal(storage.restorePiSession('session'), true);
  } finally {
    storage.close();
  }
});

test('cleaned sibling sources do not block hidden-session activity restoration', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    storage.putPiSource({
      ...source,
      id: 'cleaned-sibling',
      path: '/synthetic/cleaned',
      identity: 'device:cleaned',
      status: 'cleaned',
    });
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('old', 0)],
    });
    storage.hidePiSession('session', {
      sourceId: source.id,
      generation: 0,
      identity: source.identity,
      offset: 20,
      hash: 'baseline-hash',
    });
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 10,
      offset: 30,
      entries: [entry('existing', 10), entry('new', 20)],
    });
    storage.activatePiGeneration(source.id, 0, {
      sessionId: 'session',
      baselineGeneration: 0,
      identity: source.identity,
      offset: 20,
      hash: 'baseline-hash',
    });
    assert.equal(storage.listHiddenPiSessions().length, 0);

    storage.hidePiSession('session', {
      sourceId: source.id,
      generation: 0,
      identity: source.identity,
      offset: 30,
      hash: 'baseline-hash',
    });
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 30,
      offset: 40,
      entries: [entry('newer', 30)],
    });
    assert.equal(
      storage.restorePiSessionForActivity('session', source.id, 0, source.identity, 30),
      true,
    );
  } finally {
    storage.close();
  }
});

test('worker persists pi progress and state across reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-storage-'));
  const path = join(dir, 'db.sqlite');
  try {
    let storage = new AsyncStorage(path);
    await storage.putPiSource(source);
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('a', 0)],
    });
    await storage.setPiSyncState({ phase: 'importing', completed: 1, failed: 0, error: null });
    await storage.close();
    storage = new AsyncStorage(path);
    assert.equal(await storage.getPiProgress(source.id, 0), 10);
    assert.equal((await storage.getPiSyncState())?.phase, 'importing');
    assert.equal((await storage.listPiEntries(source.id))[0]?.id, 'a');
    await storage.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('metadata cannot restore a hidden session', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    storage.hidePiSession('session', {
      sourceId: source.id,
      generation: 0,
      identity: source.identity,
      offset: 0,
    });
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [{ ...entry('meta', 0), type: 'session_info' }],
    });
    assert.equal(
      storage.restorePiSessionForActivity('session', source.id, 0, source.identity, 0),
      false,
    );
  } finally {
    storage.close();
  }
});

test('confirmed missing source cleanup rejects active requests and late creates', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({ ...source, status: 'missing' });
    storage.create({ id: 'r', sessionId: source.sessionId, createdAt: '2026', request: {} });
    assert.throws(() => storage.cleanupMissingPiSource(source.id, source.identity, 0));
    storage.complete('r', { status: 'complete', response: {}, rawResponse: '' });
    assert.equal(storage.cleanupMissingPiSource(source.id, 'wrong', 0), false);
    assert.equal(storage.cleanupMissingPiSource(source.id, source.identity, 0), true);
    assert.equal(storage.get('r'), undefined);
    assert.throws(() =>
      storage.create({ id: 'late', sessionId: source.sessionId, createdAt: '2026', request: {} }),
    );
  } finally {
    storage.close();
  }
});

test('cleaned sources require explicit rebind before importing again', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({ ...source, status: 'missing' });
    assert.equal(storage.listPiSourceRefs()[0]?.status, 'missing');
    const deleted = {
      id: '11111111-1111-4111-8111-111111111111',
      sessionId: source.sessionId,
      createdAt: '2026',
      request: {},
    };
    storage.create(deleted);
    storage.complete(deleted.id, { status: 'complete', response: {}, rawResponse: '' });
    assert.equal(storage.cleanupMissingPiSource(source.id, source.identity, 0), true);
    assert.equal(storage.listPiSourceRefs()[0]?.status, 'cleaned');
    assert.throws(() => storage.putPiSource(source));
    assert.throws(() => storage.beginPiGeneration(source.id));
    assert.equal(storage.rebindCleanedPiSource(source.id, source.identity), true);
    storage.putPiSource(source);
    assert.equal(storage.replayPiRequest(deleted), true);
    assert.equal(
      storage.get(deleted.id),
      undefined,
      'rebinding must not restore deleted request IDs',
    );
    assert.equal(storage.getPiProgress(source.id, 0), 0);
    storage.create({ id: 'new', sessionId: source.sessionId, createdAt: '2026', request: {} });
  } finally {
    storage.close();
  }
});

test('cleanup refuses uncertain source ownership', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({ ...source, status: 'missing' });
    storage.putPiSource({ ...source, id: 'other', identity: 'other' });
    assert.equal(storage.cleanupMissingPiSource(source.id, source.identity, 0), false);
    assert.equal(storage.listPiSources().length, 2);
  } finally {
    storage.close();
  }
});

test('worker exposes cleanup and explicit rebind', async () => {
  const storage = new AsyncStorage(':memory:');
  try {
    await storage.putPiSource({ ...source, status: 'missing' });
    assert.equal(await storage.cleanupMissingPiSource(source.id, source.identity, 0), true);
    await assert.rejects(
      storage.create({ id: 'late', sessionId: source.sessionId, createdAt: '2026', request: {} }),
    );
    assert.equal(await storage.rebindCleanedPiSource(source.id, source.identity), true);
    assert.equal(await storage.getPiProgress(source.id, 0), 0);
  } finally {
    await storage.close();
  }
});

test('a staged append merges into the active generation atomically and rejects a moved base', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-merge-'));
  const path = join(dir, 'db.sqlite');
  let storage = new AsyncStorage(path);
  try {
    await storage.putPiSource(source);
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('a', 0)],
      checkpoint: { hash: 'prefix-10', line: 2 },
    });
    const staging = await storage.stagePiAppend(source.id, 0, 10, 'prefix-10');
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: staging,
      expectedOffset: 10,
      offset: 20,
      entries: [entry('b', 10)],
      checkpoint: { hash: 'prefix-20', line: 3 },
    });
    // The staged row is invisible to the active view and cannot leak through a partial read.
    assert.deepEqual(
      (await storage.listPiEntries(source.id)).map((e) => e.id),
      ['a'],
    );
    await assert.rejects(
      storage.mergePiGeneration({
        sourceId: source.id,
        generation: staging,
        baseGeneration: 0,
        baseOffset: 11,
        baseHash: 'prefix-10',
      }),
      /Pi merge base changed/,
    );
    assert.deepEqual(
      (await storage.listPiEntries(source.id)).map((e) => e.id),
      ['a'],
    );
    await storage.mergePiGeneration({
      sourceId: source.id,
      generation: staging,
      baseGeneration: 0,
      baseOffset: 10,
      baseHash: 'prefix-10',
    });
    assert.deepEqual(
      (await storage.listPiEntries(source.id)).map((e) => e.id),
      ['a', 'b'],
    );
    const [generation] = await storage.listPiGenerations(source.id);
    assert.equal(generation?.generation, 0);
    assert.equal(generation?.offset, 20);
    assert.deepEqual(generation?.checkpoint, { hash: 'prefix-20', line: 3 });
    assert.equal((await storage.listPiGenerations(source.id)).length, 1);
    await storage.close();
    storage = new AsyncStorage(path);
    assert.deepEqual(
      (await storage.listPiEntries(source.id)).map((e) => e.id),
      ['a', 'b'],
    );
    assert.deepEqual(await storage.getPiSourceRef(source.id), {
      ...source,
      activeGeneration: 0,
    });
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a staged append with a reused entry id is rejected and leaves the active rows untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-merge-duplicate-'));
  const path = join(dir, 'db.sqlite');
  try {
    const storage = new AsyncStorage(path);
    await storage.putPiSource(source);
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('a', 0)],
      checkpoint: { hash: 'prefix-10' },
    });
    const staging = await storage.stagePiAppend(source.id, 0, 10, 'prefix-10');
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: staging,
      expectedOffset: 10,
      offset: 15,
      entries: [entry('a', 10)],
      checkpoint: { hash: 'prefix-15' },
    });
    await assert.rejects(
      storage.mergePiGeneration({
        sourceId: source.id,
        generation: staging,
        baseGeneration: 0,
        baseOffset: 10,
        baseHash: 'prefix-10',
      }),
      /Duplicate pi entry id/,
    );
    assert.deepEqual(
      (await storage.listPiEntries(source.id)).map((e) => e.id),
      ['a'],
    );
    assert.equal((await storage.listPiGenerations(source.id))[0]?.offset, 10);
    await storage.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listPiSources resolves active branch anchors without correlated scalar subqueries', () => {
  const storage = new Storage(':memory:');
  try {
    const { db } = storage as unknown as { db: DatabaseSync };
    const prepare = db.prepare.bind(db);
    let sql = '';
    db.prepare = ((statement: string) => {
      if (statement.includes('WITH RECURSIVE')) sql = statement;
      return prepare(statement);
    }) as typeof db.prepare;
    try {
      storage.listPiSources();
    } finally {
      db.prepare = prepare;
    }
    assert.ok(sql.includes('WITH RECURSIVE'));
    const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => String(row.detail));
    const step = plan.findIndex((detail) => detail.includes('RECURSIVE STEP'));
    assert.ok(step > 0);
    const anchor = plan.slice(0, step);
    assert.ok(!anchor.some((detail) => detail.includes('CORRELATED SCALAR SUBQUERY')));
    assert.ok(
      anchor.some((detail) => detail.includes('(source_id=? AND generation=? AND offset=?)')),
    );
    assert.ok(
      plan.slice(step).some((detail) => detail.includes('(source_id=? AND generation=? AND id=?)')),
    );

    // Filtered single-source query must scope the anchor lookup to the requested source instead of scanning all entries.
    let filteredSql = '';
    db.prepare = ((statement: string) => {
      if (statement.includes('WITH RECURSIVE')) filteredSql = statement;
      return prepare(statement);
    }) as typeof db.prepare;
    try {
      storage.listPiSources(['s1']);
    } finally {
      db.prepare = prepare;
    }
    const filteredPlan = prepare(`EXPLAIN QUERY PLAN ${filteredSql}`)
      .all()
      .map((row) => String(row.detail));
    const filteredStep = filteredPlan.findIndex((detail) => detail.includes('RECURSIVE STEP'));
    assert.ok(filteredStep > 0);
    const filteredAnchor = filteredPlan.slice(0, filteredStep);
    assert.ok(!filteredAnchor.some((detail) => detail.includes('CORRELATED SCALAR SUBQUERY')));
    assert.ok(
      !filteredAnchor.some(
        (detail) => detail.includes('SCAN pi_entries') || detail.includes('SCAN x'),
      ),
      filteredAnchor.join('\n'),
    );
    assert.ok(
      filteredAnchor.some((detail) =>
        detail.includes(
          'SEARCH x USING COVERING INDEX sqlite_autoindex_pi_entries_2 (source_id=? AND generation=?)',
        ),
      ),
      filteredAnchor.join('\n'),
    );
  } finally {
    storage.close();
  }
});

test('listPiSources takes the title from the active branch after a rewind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-rewind-title-'));
  const path = join(dir, 'db.sqlite');
  const message = (
    id: string,
    parentId: string | null,
    role: string,
    content: string,
    offset: number,
  ) => ({
    id,
    parentId,
    type: 'message',
    timestamp: null,
    offset,
    raw: { id, type: 'message', message: { role, content } },
  });
  try {
    const storage = new AsyncStorage(path);
    await storage.putPiSource(source);
    await storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 100,
      entries: [
        message('u1', null, 'user', '旧分支问题', 0),
        message('a1', 'u1', 'assistant', '旧回答', 40),
        message('u2', null, 'user', '活跃分支问题', 70),
      ],
      checkpoint: { hash: 'prefix-100' },
    });
    const [row] = await storage.listPiSources(source.id);
    await storage.close();
    assert.equal(row?.firstUser, '活跃分支问题');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
