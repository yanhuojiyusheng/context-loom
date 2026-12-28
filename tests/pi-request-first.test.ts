import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { Storage } from '../src/storage.ts';
import { LegacyPiSync as PiSync } from './pi-sync-legacy.ts';

const time = '2026-11-13T00:00:00.000Z';
const history = (sessionId: string) =>
  `${JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: time, cwd: '/tmp' })}\n${JSON.stringify({ type: 'message', id: 'one', parentId: null, timestamp: time, message: { role: 'user', content: '原生历史\0🙂' } })}\n`;
const capture = (sessionId: string) => ({
  id: `request-${sessionId}`,
  sessionId,
  createdAt: time,
  request: { model: 'test', messages: [{ role: 'user', content: '已捕获请求\0🙂' }] },
});

test('saved requests replace duplicate Pi bodies and deleting all requests restores an unchanged file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-request-first-'));
  const file = join(dir, 'captured.jsonl');
  await writeFile(file, history('captured'));
  await writeFile(join(dir, 'fallback.jsonl'), history('fallback'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  let sync = new PiSync(storage, { roots: [dir], batchEntries: 1 });
  try {
    await sync.scan();
    const sources = await storage.listPiSourceRefs();
    const captured = sources.find((source) => source.sessionId === 'captured');
    const fallback = sources.find((source) => source.sessionId === 'fallback');
    assert.ok(captured && fallback);
    assert.equal((await storage.listPiEntries(String(captured.id))).length, 1);
    await storage.create(capture('captured'));
    await sync.scan();
    assert.deepEqual(await storage.listPiEntries(String(captured.id)), []);
    assert.equal((await storage.listPiEntries(String(fallback.id))).length, 1);
    assert.equal(
      (await storage.listPiGenerations(String(captured.id))).find((row) => row.active)?.checkpoint
        ?.requestOnly,
      true,
    );
    assert.equal(Number((await storage.listPiSources(String(captured.id)))[0]?.requestOnly), 1);
    assert.deepEqual((await storage.get('request-captured'))?.request, capture('captured').request);
    assert.equal(await readFile(file, 'utf8'), history('captured'), 'Pi files remain untouched');
    await sync.stop();
    sync = new PiSync(storage, { roots: [dir], batchEntries: 1 });
    await sync.scan();
    assert.deepEqual(await storage.listPiEntries(String(captured.id)), []);
    await storage.delete('request-captured');
    await sync.scan();
    const entries = await storage.listPiEntries(String(captured.id));
    assert.equal(entries.length, 1);
    const restored = entries[0];
    assert.ok(restored);
    assert.equal(
      (restored.raw as { message: { content: string } }).message.content,
      '原生历史\0🙂',
    );
    assert.notEqual(
      (await storage.listPiGenerations(String(captured.id))).find((row) => row.active)?.checkpoint
        ?.requestOnly,
      true,
    );
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('bounded request-first cleanup preserves shared image chunks and unrelated fallback history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-request-first-shared-'));
  const storage = new Storage(join(dir, 'store.sqlite'));
  const data = createHash('shake256', { outputLength: 96 * 1024 })
    .update('shared-image')
    .digest('base64');
  const message = {
    role: 'user',
    content: [
      { type: 'text', text: '共享图片\0🙂' },
      { type: 'image', data, mimeType: 'image/png' },
    ],
  };
  const entries = Array.from({ length: 7 }, (_, offset) => ({
    id: `entry-${offset}`,
    parentId: offset ? `entry-${offset - 1}` : null,
    type: 'message',
    timestamp: time,
    offset,
    raw: { id: `entry-${offset}`, type: 'message', timestamp: time, message },
  }));
  try {
    for (const id of ['captured', 'fallback']) {
      storage.putPiSource({
        id,
        sessionId: id,
        path: join(dir, `${id}.jsonl`),
        root: dir,
        identity: `inode-${id}`,
        status: 'available',
      });
      storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 7,
        entries,
        checkpoint: { hash: `hash-${id}` },
      });
    }
    storage.create({
      id: 'saved',
      sessionId: 'captured',
      createdAt: time,
      request: { model: 'test', messages: [message] },
    });
    assert.equal(storage.purgeCapturedPiHistory(2), 2);
    assert.equal(storage.listPiEntries('captured').length, 5);
    assert.equal(storage.listPiEntries('fallback').length, 7);
    let removed = 2;
    for (;;) {
      const count = storage.purgeCapturedPiHistory(2);
      assert.ok(count <= 2);
      if (!count) break;
      removed += count;
    }
    assert.equal(removed, 7);
    assert.deepEqual(storage.listPiEntries('captured'), []);
    assert.deepEqual(
      storage.listPiEntries('fallback').map((entry) => entry.raw),
      entries.map((entry) => entry.raw),
    );
    assert.deepEqual(storage.get('saved')?.request, { model: 'test', messages: [message] });
    assert.equal(storage.listPiGenerations('captured')[0]?.checkpoint?.requestOnly, true);
    assert.notEqual(storage.listPiGenerations('fallback')[0]?.checkpoint?.requestOnly, true);
    assert.throws(() => storage.purgeCapturedPiHistory(0), /limit/);
  } finally {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('request-first sources retain Pi session names across cleanup and metadata-only updates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-request-first-name-'));
  const file = join(dir, 'named.jsonl');
  const named = (name: string) =>
    `${history('named')}${JSON.stringify({
      type: 'session_info',
      id: 'session-name',
      parentId: 'one',
      timestamp: time,
      name,
    })}\n`;
  await writeFile(file, named('原来的名字🙂'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    await sync.scan();
    assert.equal((await storage.listPiSources())[0]?.sessionName, '原来的名字🙂');
    await storage.create(capture('named'));
    await sync.scan();
    assert.equal((await storage.listPiSources())[0]?.sessionName, '原来的名字🙂');
    await writeFile(file, named('修改后的名字🙂'));
    await sync.scan();
    const source = (await storage.listPiSources())[0];
    assert.ok(source);
    assert.equal(source.sessionName, '修改后的名字🙂');
    assert.deepEqual(await storage.listPiEntries(String(source.id)), []);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a request arriving during import prevents a late batch from storing duplicate bodies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-request-first-race-'));
  await writeFile(join(dir, 'race.jsonl'), history('race'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const commit = storage.commitPiBatch.bind(storage);
  let injected = false;
  storage.commitPiBatch = async (batch) => {
    if (!injected) {
      injected = true;
      await storage.create(capture('race'));
    }
    return commit(batch);
  };
  const sync = new PiSync(storage, { roots: [dir], batchEntries: 1 });
  try {
    await sync.scan();
    assert.equal(injected, true);
    assert.equal((await storage.getPiSyncState())?.failed, 0);
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    assert.deepEqual(await storage.listPiEntries(String(source.id)), []);
    assert.equal(
      (await storage.listPiGenerations(String(source.id))).find((row) => row.active)?.checkpoint
        ?.requestOnly,
      true,
    );
    assert.ok(await storage.get('request-race'));
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
