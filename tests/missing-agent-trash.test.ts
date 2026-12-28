import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

function fixture(run: (store: Storage, base: string) => void) {
  const base = mkdtempSync(join(tmpdir(), 'loom-missing-agent-trash-'));
  const store = new Storage(join(base, 'loom.sqlite'));
  try {
    run(store, base);
  } finally {
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
}

function drain(store: Storage) {
  for (let i = 0; i < 100; i++) if (!store.refreshHomeCache(10).pending) return;
  assert.fail('home cache did not drain');
}

function sourceInput(sessionId: string, root: string) {
  const file = join(root, `${sessionId}.jsonl`);
  return {
    file,
    input: {
      id: `source-${sessionId}`,
      agent: 'codex' as const,
      sessionId,
      path: file,
      dir: root,
      root,
      identity: `identity-${sessionId}`,
      size: 100,
      mtimeMs: 1,
      cwd: root,
      sessionName: `Session ${sessionId}`,
      firstUser: 'hello',
      origin: null,
      parentSession: null,
      lastModel: 'workbuddy/deepseek-v4.1-flash',
      lastProvider: 'provider',
      updatedAt: '2026-12-21T00:00:00.000Z',
      replies: 1,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 15,
      truncated: false,
      warnings: [],
      backend: 'jsonl',
      artifactKind: 'file' as const,
    },
  };
}

function seedMissingSource(store: Storage, base: string, sessionId: string) {
  const root = join(base, `root-${sessionId}`);
  mkdirSync(root, { recursive: true });
  const { file, input } = sourceInput(sessionId, root);
  const content = '{"type":"user","text":"hello"}\n';
  writeFileSync(file, content, 'utf8');
  assert.equal(store.upsertAgentSource(input), 'ready');
  assert.equal(store.markAgentSourcesMissing('codex', [], [root]), 1);
  return { root, file, input, content };
}

function seedAvailableSource(store: Storage, base: string, sessionId: string) {
  const root = join(base, `root-${sessionId}`);
  mkdirSync(root, { recursive: true });
  const { file, input } = sourceInput(sessionId, root);
  const content = '{"type":"user","text":"hello"}\n';
  writeFileSync(file, content, 'utf8');
  assert.equal(store.upsertAgentSource(input), 'ready');
  return { root, file, input, content };
}

function addRecord(store: Storage, id: string, sessionId: string) {
  store.create({
    id,
    sessionId,
    createdAt: '2026-12-21T00:00:00.000Z',
    request: { messages: [{ role: 'user', content: 'hello' }] },
    summary: { firstUser: 'hello', model: 'workbuddy/deepseek-v4.1-flash' },
  });
  store.complete(id, {
    status: 'complete',
    rawResponse: '',
    response: {
      model: 'workbuddy/deepseek-v4.1-flash',
      usage: {
        prompt_tokens: 1_000_000,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0 },
      },
    },
    summary: { responseModel: 'workbuddy/deepseek-v4.1-flash', complete: true },
  });
}

function activeRows(store: Storage) {
  return store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'active').rows;
}

function trashRows(store: Storage) {
  return store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').rows;
}

function sourceStatus(store: Storage, includeCleaned = false) {
  return new Map(
    store.listAgentSources({ includeCleaned }).map((row) => [row.sessionId, row.status] as const),
  );
}

test('metadata-only missing agent source trashes, restores, purges, and can reappear', () => {
  fixture((store, base) => {
    const sessionId = 'missing-metadata';
    const seeded = seedMissingSource(store, base, sessionId);
    const key = `session:${sessionId}`;
    drain(store);

    const initial = activeRows(store);
    assert.equal(initial.length, 1);
    assert.equal(initial[0]?.key, key);
    assert.equal(initial[0]?.requests, 0);
    assert.equal(initial[0]?.agentSource?.status, 'missing');

    const deleted = store.deleteHomeSessions([{ sessionId, key }]);
    assert.deepEqual(deleted.deleted, [sessionId]);
    assert.deepEqual(activeRows(store), []);
    const trash = trashRows(store);
    assert.equal(trash.length, 1);
    assert.equal(trash[0]?.key, key);
    assert.equal(trash[0]?.trashKind, 'loom');
    assert.equal(trash[0]?.requests, 0);
    assert.equal(existsSync(seeded.file), true);
    assert.equal(readFileSync(seeded.file, 'utf8'), seeded.content);
    assert.equal(sourceStatus(store).get(sessionId), 'missing');

    assert.equal(store.restoreTrashedSession(key), true);
    const restored = activeRows(store);
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.key, key);
    assert.equal(restored[0]?.requests, 0);
    assert.equal(restored[0]?.agentSource?.status, 'missing');
    assert.deepEqual(trashRows(store), []);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const purged = store.purgeTrashedSessions([{ sessionId, key }]);
    assert.deepEqual(purged.purged, [key]);
    assert.deepEqual(activeRows(store), []);
    assert.deepEqual(trashRows(store), []);
    assert.equal(sourceStatus(store, true).get(sessionId), 'cleaned');
    assert.equal(existsSync(seeded.file), true);
    assert.equal(readFileSync(seeded.file, 'utf8'), seeded.content);

    assert.equal(
      store.upsertAgentSource({
        ...seeded.input,
        identity: 'identity-reappeared',
        size: 101,
        mtimeMs: 2,
      }),
      'ready',
    );
    drain(store);
    assert.equal(sourceStatus(store).get(sessionId), 'available');
    assert.equal(activeRows(store)[0]?.key, key);
    assert.equal(existsSync(seeded.file), true);
  });
});

test('reappeared agent source stays visible while its old trash row awaits restore', () => {
  fixture((store, base) => {
    const sessionId = ['reappeared', 'agent'].join('-');
    const seeded = seedMissingSource(store, base, sessionId);
    const key = `session:${sessionId}`;
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.deepEqual(activeRows(store), []);
    assert.equal(trashRows(store).length, 1);

    assert.equal(store.upsertAgentSource({ ...seeded.input, mtimeMs: 2 }), 'ready');
    drain(store);
    assert.equal(sourceStatus(store).get(sessionId), 'available');
    assert.equal(activeRows(store)[0]?.key, key);
    assert.equal(trashRows(store).length, 1);
    assert.equal(existsSync(seeded.file), true);
    assert.equal(readFileSync(seeded.file, 'utf8'), seeded.content);

    assert.equal(store.restoreTrashedSession(key), true);
    assert.equal(activeRows(store).length, 1);
    assert.deepEqual(trashRows(store), []);
  });
});

test('missing agent source with requests hides ghost rows, restores cost, and purges cleanly', () => {
  fixture((store, base) => {
    const sessionId = 'missing-with-record';
    const seeded = seedMissingSource(store, base, sessionId);
    addRecord(store, 'record-missing', sessionId);
    const key = `session:${sessionId}`;
    drain(store);

    const before = activeRows(store);
    assert.equal(before.length, 1);
    assert.equal(before[0]?.key, key);
    assert.equal(before[0]?.requests, 1);
    const originalAmount = before[0]?.cost.amount ?? 0;
    assert.ok(originalAmount > 0);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.deepEqual(activeRows(store), []);
    const trash = trashRows(store);
    assert.equal(trash.length, 1);
    assert.equal(trash[0]?.trashKind, 'loom');
    assert.equal(trash[0]?.requests, 1);
    assert.equal(existsSync(seeded.file), true);
    assert.equal(readFileSync(seeded.file, 'utf8'), seeded.content);

    assert.equal(store.restoreTrashedSession(key), true);
    const restored = activeRows(store);
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.requests, 1);
    assert.ok(Math.abs((restored[0]?.cost.amount ?? 0) - originalAmount) < 1e-9);
    assert.equal(restored[0]?.agentSource?.status, 'missing');
    assert.deepEqual(trashRows(store), []);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.deepEqual(activeRows(store), []);
    const purged = store.purgeTrashedSessions([{ sessionId, key }]);
    assert.deepEqual(purged.purged, [key]);
    assert.deepEqual(activeRows(store), []);
    assert.deepEqual(trashRows(store), []);
    assert.deepEqual(store.list([sessionId]), []);
    assert.equal(sourceStatus(store, true).get(sessionId), 'cleaned');
    assert.equal(existsSync(seeded.file), true);
    assert.equal(readFileSync(seeded.file, 'utf8'), seeded.content);
  });
});

test('purging a missing agent source preserves other sessions, existing sources, and local files', () => {
  fixture((store, base) => {
    const targetSession = 'missing-target';
    const availableSession = 'available-other';
    const missingOtherSession = 'missing-other';
    const target = seedMissingSource(store, base, targetSession);
    const available = seedAvailableSource(store, base, availableSession);
    const otherMissing = seedMissingSource(store, base, missingOtherSession);
    addRecord(store, 'available-record', availableSession);
    drain(store);

    const keys = new Map(activeRows(store).map((row) => [row.key, row] as const));
    assert.equal(keys.get(`session:${availableSession}`)?.requests, 1);
    assert.equal(keys.get(`session:${missingOtherSession}`)?.agentSource?.status, 'missing');

    const key = `session:${targetSession}`;
    assert.deepEqual(store.deleteHomeSessions([{ sessionId: targetSession, key }]).deleted, [
      targetSession,
    ]);
    const afterDelete = new Map(activeRows(store).map((row) => [row.key, row] as const));
    assert.equal(afterDelete.has(key), false);
    assert.equal(afterDelete.get(`session:${availableSession}`)?.requests, 1);
    assert.equal(afterDelete.get(`session:${missingOtherSession}`)?.agentSource?.status, 'missing');
    assert.equal(sourceStatus(store).get(availableSession), 'available');
    assert.equal(sourceStatus(store).get(missingOtherSession), 'missing');

    const purged = store.purgeTrashedSessions([{ sessionId: targetSession, key }]);
    assert.deepEqual(purged.purged, [key]);
    const afterPurge = new Map(activeRows(store).map((row) => [row.key, row] as const));
    assert.equal(afterPurge.has(key), false);
    assert.equal(afterPurge.get(`session:${availableSession}`)?.requests, 1);
    assert.equal(afterPurge.get(`session:${missingOtherSession}`)?.agentSource?.status, 'missing');
    assert.equal(sourceStatus(store, true).get(targetSession), 'cleaned');
    assert.equal(sourceStatus(store, true).get(availableSession), 'available');
    assert.equal(sourceStatus(store, true).get(missingOtherSession), 'missing');
    assert.equal(store.list([availableSession]).length, 1);
    assert.equal(existsSync(target.file), true);
    assert.equal(readFileSync(target.file, 'utf8'), target.content);
    assert.equal(existsSync(available.file), true);
    assert.equal(readFileSync(available.file, 'utf8'), available.content);
    assert.equal(existsSync(otherMissing.file), true);
    assert.equal(readFileSync(otherMissing.file, 'utf8'), otherMissing.content);
  });
});

test('mixed missing and available copies hide ghost rows through restore and purge', () => {
  fixture((store, base) => {
    const sessionId = ['mixed', 'copies'].join('-');
    const key = `session:${sessionId}`;
    const missing = seedMissingSource(store, base, sessionId);
    rmSync(missing.file);
    const root = join(base, 'root-mixed-available');
    mkdirSync(root, { recursive: true });
    const file = join(root, `${sessionId}.jsonl`);
    writeFileSync(file, '{"type":"user","text":"hello"}\n', 'utf8');
    const availableInput = {
      ...missing.input,
      id: 'source-mixed-available',
      path: file,
      dir: root,
      root,
      identity: 'identity-mixed-available',
    };
    assert.equal(store.upsertAgentSource(availableInput), 'ready');
    drain(store);
    assert.equal(activeRows(store).length, 1);

    const statuses = () =>
      new Map(
        store
          .listAgentSources({ includeCleaned: true })
          .filter((row) => row.sessionId === sessionId)
          .map((row) => [row.id, row.status] as const),
      );

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.deepEqual(activeRows(store), []);
    assert.equal(trashRows(store).length, 1);
    assert.deepEqual(Object.fromEntries(statuses()), {
      [missing.input.id]: 'cleaned',
      'source-mixed-available': 'cleaned',
    });
    assert.equal(existsSync(missing.file), false);
    assert.equal(existsSync(file), true);

    assert.equal(store.restoreTrashedSession(key), true);
    assert.equal(activeRows(store).length, 1);
    assert.deepEqual(Object.fromEntries(statuses()), {
      [missing.input.id]: 'missing',
      'source-mixed-available': 'available',
    });

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.deepEqual(activeRows(store), []);
    assert.deepEqual(trashRows(store), []);
    assert.deepEqual(Object.fromEntries(statuses()), {
      [missing.input.id]: 'cleaned',
      'source-mixed-available': 'cleaned',
    });
    assert.equal(existsSync(missing.file), false);
    assert.equal(existsSync(file), true);
    assert.equal(readFileSync(file, 'utf8'), '{"type":"user","text":"hello"}\n');
  });
});
