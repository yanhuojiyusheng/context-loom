import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

test('WAL homepage, session and detail reads finish while a request write is blocked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-reader-'));
  const path = join(dir, 'loom.sqlite');
  const seed = new Storage(path);
  seed.create({
    id: 'old',
    sessionId: 'session',
    createdAt: '2026-01-01',
    summary: { firstUser: 'User task' },
    request: { messages: [{ role: 'user', content: 'User task' }] },
  });
  seed.homeSummaryPage(0, 20);
  while (seed.refreshHomeCache(10).pending) {}
  seed.close();
  const store = new AsyncStorage(path);
  await store.waitUntilReady();
  const lock = new DatabaseSync(path);
  lock.exec('BEGIN IMMEDIATE');
  let settled = false;
  const writing = store
    .create({ id: 'new', sessionId: 'session', createdAt: '2026-01-02', request: { messages: [] } })
    .finally(() => {
      settled = true;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [home, session, detail] = await Promise.race([
      Promise.all([
        store.homeSummaryPage(0, 20),
        store.sessionRecordPage('session', 100),
        store.getDetail('old'),
      ]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Interactive reads waited for the writer')),
          5000,
        );
      }),
    ]);
    assert.equal(home.rows[0]?.sessionId, 'session');
    assert.equal(session.total, 1);
    assert.equal(detail?.id, 'old');
    assert.equal(settled, false, 'the write must still be blocked during the successful reads');
  } finally {
    clearTimeout(timer);
    lock.exec('ROLLBACK');
    lock.close();
    await writing;
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a detail read keeps one committed WAL snapshot while another connection deletes its content graph', () => {
  for (const method of ['get', 'getDetail'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'loom-reader-snapshot-'));
    const path = join(dir, 'loom.sqlite');
    const writer = new Storage(path);
    writer.create({
      id: 'old',
      sessionId: 'session',
      createdAt: '2026-01-01',
      request: { messages: [{ role: 'user', content: 'Keep this committed context' }] },
    });
    const reader = new Storage(path, { readOnly: true });
    try {
      const content = (reader as unknown as { content: { read: (id: number) => string } }).content;
      const original = content.read.bind(content);
      let deleted = false;
      content.read = (id) => {
        if (!deleted) {
          deleted = true;
          assert.equal(writer.delete('old'), true);
        }
        return original(id);
      };
      const row = reader[method]('old');
      assert.deepEqual(row?.request.messages, [
        { role: 'user', content: 'Keep this committed context' },
      ]);
      assert.equal(writer.get('old'), undefined);
      assert.equal(
        writer.checkpoint('truncate', 100).busy,
        false,
        'the reader must release its snapshot after returning',
      );
    } finally {
      reader.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('HTTP home reads include hidden-session metadata without waiting for a blocked writer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-reader-http-'));
  const path = join(dir, 'loom.sqlite');
  const seed = new Storage(path);
  seed.create({
    id: 'old',
    sessionId: 'session',
    createdAt: '2026-01-01',
    summary: { firstUser: 'User task' },
    request: { messages: [{ role: 'user', content: 'User task' }] },
  });
  seed.homeSummaryPage(0, 20);
  while (seed.refreshHomeCache(10).pending) {}
  seed.close();
  const storage = new AsyncStorage(path);
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  await server.ready();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  // Start the reader before taking the lock so the test measures read/write isolation.
  await storage.homeSummaryPage(0, 20);
  const lock = new DatabaseSync(path);
  lock.exec('BEGIN IMMEDIATE');
  let settled = false;
  const writing = storage
    .create({ id: 'new', sessionId: 'session', createdAt: '2026-01-02', request: { messages: [] } })
    .finally(() => {
      settled = true;
    });
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/home/sessions?format=summary`,
      { signal: AbortSignal.timeout(3000) },
    );
    assert.equal(response.status, 200);
    const page = await response.json();
    assert.equal(page.rows[0].sessionId, 'session');
    assert.deepEqual(page.hidden, []);
    assert.equal(
      settled,
      false,
      'the entire HTTP response must finish while the writer is still blocked',
    );
  } finally {
    lock.exec('ROLLBACK');
    lock.close();
    await writing;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
