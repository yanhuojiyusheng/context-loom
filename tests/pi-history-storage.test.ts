import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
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

test('version 2 upgrade preserves pi history and creates a version 2 backup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-v2-'));
  const path = join(dir, 'db.sqlite');
  try {
    let storage = new Storage(path);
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
    old.exec(
      'DROP TABLE pi_roots; ALTER TABLE pi_generations DROP COLUMN checkpoint; PRAGMA user_version = 2',
    );
    old.close();
    storage = new Storage(path);
    assert.equal(storage.getPiProgress(source.id, 0), 10);
    assert.equal(storage.getPiCheckpoint(source.id, 0), undefined);
    assert.equal(storage.listPiEntries(source.id)[0]?.id, 'a');
    storage.close();
    const backup = readdirSync(dir).find((name) => name.startsWith('db.sqlite.backup-'));
    assert.ok(backup);
    const check = new DatabaseSync(join(dir, backup), { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 2);
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version 1 upgrade backs up and retains captured requests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-migrate-'));
  const path = join(dir, 'db.sqlite');
  try {
    let storage = new Storage(path);
    storage.create({ id: 'request', createdAt: '2026', request: { messages: ['original'] } });
    storage.close();
    const db = new DatabaseSync(path);
    db.exec(
      'DROP TABLE pi_roots; DROP TABLE pi_entries; DROP TABLE pi_generations; DROP TABLE pi_sources; DROP TABLE pi_hidden; DROP TABLE pi_sync_state; PRAGMA user_version = 1',
    );
    db.close();
    storage = new Storage(path);
    assert.deepEqual(storage.get('request')?.request, { messages: ['original'] });
    storage.putPiSource(source);
    storage.close();
    const backup = readdirSync(dir).find((name) => name.startsWith('db.sqlite.backup-'));
    assert.ok(backup);
    const check = new DatabaseSync(join(dir, backup), { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 1);
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('existing sources without a recorded root identity are not silently trusted', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    assert.equal(storage.bindPiRoot(source.root, 'new-root'), false);
    assert.equal(storage.listPiSources()[0]?.status, source.status);
    assert.equal(storage.bindPiRoot('/another-root', 'first'), true);
    assert.equal(storage.bindPiRoot('/another-root', 'first'), true);
    assert.equal(storage.bindPiRoot('/another-root', 'replacement'), false);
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
    assert.equal(storage.cleanupMissingPiSource(source.id, source.identity, 0), true);
    assert.throws(() => storage.putPiSource(source));
    assert.throws(() => storage.beginPiGeneration(source.id));
    assert.equal(storage.rebindCleanedPiSource(source.id, source.identity), true);
    storage.putPiSource(source);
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
