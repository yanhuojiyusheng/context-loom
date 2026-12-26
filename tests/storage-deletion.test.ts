import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

const completion = { status: 'complete', response: { complete: true }, rawResponse: '' } as const;
const record = () => ({
  id: randomUUID(),
  sessionId: 'session',
  createdAt: '2026-11-16T00:00:00Z',
  request: { messages: [{ role: 'user', content: 'private context' }] },
});

test('deletion survives restart and blocks both delayed writes and full offline replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-deletion-'));
  const path = join(dir, 'loom.sqlite');
  let storage = new Storage(path);
  const input = record();
  try {
    storage.create(input);
    assert.equal(storage.delete(input.id), true);
    storage.close();
    storage = new Storage(path);
    storage.create(input);
    storage.complete(input.id, completion);
    assert.equal(storage.get(input.id), undefined);
    assert.equal(
      storage.replayPiRequest(input),
      true,
      'ACK permits discarding an obsolete archive',
    );
    assert.equal(storage.get(input.id), undefined);
    assert.deepEqual(storage.list(), []);
    const next = record();
    storage.create(next);
    storage.complete(next.id, completion);
    assert.equal(storage.list().length, 1, 'deletion is scoped to one request ID');
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deletion markers roll back with a failed deletion and retain no request bodies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-deletion-atomic-'));
  const path = join(dir, 'loom.sqlite');
  const storage = new Storage(path);
  const db = new DatabaseSync(path);
  const input = record();
  try {
    storage.create(input);
    storage.complete(input.id, completion);
    db.exec(
      "CREATE TRIGGER reject_delete BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT, 'reject deletion'); END",
    );
    assert.throws(() => storage.delete(input.id), /reject deletion/);
    assert(storage.get(input.id));
    assert.equal(db.prepare('SELECT count(*) AS n FROM deleted_requests').get()?.n, 0);
    db.exec('DROP TRIGGER reject_delete');
    assert.equal(storage.delete(input.id), true);
    assert.deepEqual(
      db
        .prepare('SELECT id FROM deleted_requests')
        .all()
        .map((row) => row.id),
      [input.id],
    );
    assert.equal(db.prepare('SELECT count(*) AS n FROM content_objects').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM request_snapshots').get()?.n, 0);
  } finally {
    db.close();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a live completion reclaims only the bodies of the Pi archive it replaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-capture-release-'));
  const path = join(dir, 'loom.sqlite');
  const storage = new Storage(path);
  const db = new DatabaseSync(path);
  const archived = record();
  const live = { ...record(), summary: { piRequestId: archived.id } };
  try {
    assert.equal(
      storage.replayPiRequest({ ...archived, assistant: { responseId: 'reply' } }),
      true,
    );
    const archivedBody = db
      .prepare('SELECT response FROM records WHERE id=?')
      .get(archived.id)?.response;
    assert(typeof archivedBody === 'number');
    db.exec(`INSERT INTO content_objects(hash, raw_size) VALUES ('unrelated', 0)`);
    // A whole-store sweep in the completion transaction would reach this unrelated object.
    db.exec(`CREATE TRIGGER reject_unrelated_sweep BEFORE DELETE ON content_objects
      WHEN OLD.hash='unrelated' BEGIN SELECT RAISE(ABORT, 'swept unrelated content'); END`);
    storage.create(live);
    storage.complete(live.id, { ...completion, summary: { responseId: 'reply' } });
    assert.equal(storage.get(archived.id), undefined);
    assert.equal(storage.get(live.id)?.status, 'complete');
    assert.equal(
      db.prepare('SELECT id FROM content_objects WHERE id=?').get(archivedBody),
      undefined,
    );
  } finally {
    db.close();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing version 12 database gains deletion protection without rewriting saved requests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-deletion-existing-'));
  const path = join(dir, 'loom.sqlite');
  let storage = new Storage(path);
  const input = record();
  try {
    storage.create(input);
    storage.complete(input.id, completion);
    const before = storage.get(input.id);
    storage.close();
    const db = new DatabaseSync(path);
    db.exec('DROP TABLE deleted_requests');
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 12);
    db.close();
    storage = new Storage(path);
    assert.deepEqual(storage.get(input.id), before);
    assert.equal(storage.delete(input.id), true);
    assert.equal(storage.replayPiRequest(input), true);
    assert.equal(storage.get(input.id), undefined);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruned records cannot return through replay and in-progress requests remain usable', () => {
  const storage = new Storage(':memory:');
  const old = record();
  const active = record();
  try {
    storage.create(old);
    storage.complete(old.id, completion);
    storage.create(active);
    assert.deepEqual(storage.pruneRecords({ keepLatest: 0 }), {
      deleted: 1,
      retainedInProgress: 1,
      retainedDeletionMarkers: 1,
    });
    storage.create(old);
    storage.complete(old.id, completion);
    assert.equal(storage.get(old.id), undefined);
    assert.equal(storage.replayPiRequest(old), true);
    assert.equal(storage.get(old.id), undefined);
    storage.complete(active.id, completion);
    assert.equal(storage.get(active.id)?.status, 'complete');
    assert.equal(storage.delete('not-a-record'), false);
    storage.create({ ...record(), id: 'not-a-record' });
    assert(
      storage.get('not-a-record'),
      'a failed deletion must not reserve an unrelated future ID',
    );
  } finally {
    storage.close();
  }
});

test('cleaning one conflicting Pi source keeps accepting new records for the session', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({
      id: 's1',
      sessionId: 'session',
      path: '/a',
      root: '/',
      identity: 's1',
      status: 'available',
    });
    storage.putPiSource({
      id: 's2',
      sessionId: 'session',
      path: '/b',
      root: '/',
      identity: 's2',
      status: 'available',
    });
    const deleted = storage.deleteHomeSessions([
      { sessionId: 'session', sourceId: 's1', key: 'source:s1' },
    ]);
    assert.deepEqual(
      deleted.purged.map((item) => item.sourceId),
      ['s1'],
    );
    storage.create(record());
    assert.equal(storage.list().length, 1);
  } finally {
    storage.close();
  }
});

test('cleaned Pi sessions suppress stale pre-cleanup writes and auto-revive on new requests', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({
      id: 's1',
      sessionId: 'session',
      path: '/a',
      root: '/',
      identity: 's1',
      status: 'available',
    });
    storage.deleteHomeSessions([{ sessionId: 'session', sourceId: 's1', key: 'session:session' }]);
    storage.purgeTrashedSessions([
      { sessionId: 'session', sourceId: 's1', key: 'session:session' },
    ]);

    // 1) Pre-cleanup stale late create is rejected, while offline replay is silently suppressed (no retry loop)
    const stale = record(); // createdAt: 2026-11-16T00:00:00Z (older than cleaned_at)
    assert.throws(() => storage.create(stale), /Pi session was cleaned/);
    assert.deepEqual(storage.replayPiRequestOutcome(record()), { kind: 'suppressed' });
    assert.equal(storage.list().length, 0);

    // 2) Brand-new request after cleanup auto-revives the session and lifts the cleaned fence
    const resumed = {
      ...record(),
      createdAt: new Date(Date.now() + 5_000).toISOString(),
    };
    storage.create(resumed);
    storage.complete(resumed.id, completion);
    assert.equal(storage.list().length, 1);
    assert.equal(storage.get(resumed.id)?.status, 'complete');
  } finally {
    storage.close();
  }
});

test('restoring captured trash keeps the cleaned-session fence while sources remain cleaned', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({
      id: 's1',
      sessionId: 'session',
      path: '/a',
      root: '/',
      identity: 's1',
      status: 'available',
    });
    storage.putPiSource({
      id: 's2',
      sessionId: 'session',
      path: '/b',
      root: '/',
      identity: 's2',
      status: 'available',
    });
    const first = record();
    storage.create(first);
    storage.complete(first.id, completion);
    storage.deleteHomeSessions([{ sessionId: 'session', key: 'session:session' }]);
    storage.deleteHomeSessions([{ sessionId: 'session', sourceId: 's1', key: 'source:s1' }]);
    storage.deleteHomeSessions([{ sessionId: 'session', sourceId: 's2', key: 'session:session' }]);
    assert.equal(storage.restoreTrashedSession('captured:session'), true);
    const stale = record();
    assert.deepEqual(storage.replayPiRequestOutcome(stale), { kind: 'suppressed' });
    assert.throws(() => storage.create(stale), /Pi session was cleaned/);
  } finally {
    storage.close();
  }
});

test('legacy cleaned Pi sources without pi_cleaned_sessions metadata auto-revive cleanly on resume', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-legacy-cleaned-'));
  const path = join(dir, 'loom.sqlite');
  let storage = new Storage(path);
  try {
    storage.putPiSource({
      id: 's-legacy',
      sessionId: 'session',
      path: '/legacy.jsonl',
      root: '/',
      identity: 's-legacy',
      status: 'available',
    });
    storage.deleteHomeSessions([
      { sessionId: 'session', sourceId: 's-legacy', key: 'session:session' },
    ]);
    storage.purgeTrashedSessions([
      { sessionId: 'session', sourceId: 's-legacy', key: 'session:session' },
    ]);
    storage.close();

    // Simulate a database cleaned before pi_cleaned_sessions existed
    const raw = new DatabaseSync(path);
    raw.exec('DELETE FROM pi_cleaned_sessions');
    raw.close();

    storage = new Storage(path);
    const replay = {
      ...record(),
      assistant: {
        role: 'assistant' as const,
        content: [{ type: 'text', text: 'resumed ok' }],
        stopReason: 'stop',
      },
    };
    const outcome = storage.replayPiRequestOutcome(replay);
    assert.equal(outcome.kind, 'saved');
    assert.equal(storage.list().length, 1);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('purge preserves hidden state for sessions with active Pi sources after single record deletion', () => {
  const storage = new Storage(':memory:');
  try {
    for (const id of ['s1', 's2']) {
      storage.putPiSource({
        id,
        sessionId: 'session',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    }
    const input = record();
    storage.create(input);
    storage.complete(input.id, completion);
    storage.deleteHomeSessions([{ sessionId: 'session', key: 'session:session' }]);
    storage.deleteHomeSessions([{ sessionId: 'session', sourceId: 's1', key: 'source:s1' }]);
    storage.hidePiSession('session');
    assert.equal(storage.delete(input.id), true);
    storage.purgeTrashedSessions([{ sessionId: 'session', key: 'captured:session' }]);
    assert.deepEqual(
      storage.listHiddenPiSessions().map((row) => row.sessionId),
      ['session'],
    );
  } finally {
    storage.close();
  }
});

test('expired trash purge preserves hidden state after retention pruning removes captured records', () => {
  const storage = new Storage(':memory:');
  try {
    for (const id of ['s1', 's2']) {
      storage.putPiSource({
        id,
        sessionId: 'session',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    }
    const input = record();
    storage.create(input);
    storage.complete(input.id, completion);
    storage.deleteHomeSessions([{ sessionId: 'session', key: 'session:session' }]);
    storage.hidePiSession('session');
    assert.equal(storage.pruneRecords({ keepLatest: 0 }).deleted, 1);
    const result = storage.purgeExpiredTrash('2099-01-01T00:00:00.000Z');
    assert.equal(result.purged, 1);
    assert.equal(result.remaining, 0);
    assert.deepEqual(
      storage.listHiddenPiSessions().map((row) => row.sessionId),
      ['session'],
    );
  } finally {
    storage.close();
  }
});

test('purging a Loom trash row removes only the records it owns', () => {
  const storage = new Storage(':memory:');
  try {
    const old = record();
    storage.create(old);
    storage.complete(old.id, completion);
    storage.deleteHomeSessions([{ sessionId: 'session', key: 'session:session' }]);
    const fresh = { ...record(), createdAt: '2026-11-17T00:00:00Z' };
    storage.create(fresh);
    storage.complete(fresh.id, completion);
    assert.deepEqual(
      storage.sessionRecordPage('session').records.map((item) => item.id),
      [fresh.id],
    );
    const result = storage.purgeTrashedSessions([{ sessionId: 'session', key: 'session:session' }]);
    assert.deepEqual(result.purged, ['session:session']);
    assert.equal(storage.get(old.id), undefined);
    assert.equal(storage.get(fresh.id)?.status, 'complete');
    assert.deepEqual(
      storage.sessionRecordPage('session').records.map((item) => item.id),
      [fresh.id],
    );
  } finally {
    storage.close();
  }
});

test('expired Loom trash purge preserves same-session records created after deletion', () => {
  const storage = new Storage(':memory:');
  try {
    const old = record();
    storage.create(old);
    storage.complete(old.id, completion);
    storage.deleteHomeSessions([{ sessionId: 'session', key: 'session:session' }]);
    const fresh = { ...record(), createdAt: '2026-11-17T00:00:00Z' };
    storage.create(fresh);
    storage.complete(fresh.id, completion);
    const result = storage.purgeExpiredTrash('2099-01-01T00:00:00.000Z');
    assert.equal(result.purged, 1);
    assert.equal(storage.get(old.id), undefined);
    assert.equal(storage.get(fresh.id)?.status, 'complete');
    assert.equal(storage.sessionRecordPage('session').total, 1);
  } finally {
    storage.close();
  }
});

test('reviving a cleaned session preserves captured trash ownership of older records', () => {
  const storage = new Storage(':memory:');
  try {
    for (const id of ['s1', 's2']) {
      storage.putPiSource({
        id,
        sessionId: 'session',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    }
    const old = record();
    storage.create(old);
    storage.complete(old.id, completion);
    storage.deleteHomeSessions([{ sessionId: 'session', key: 'session:session' }]);
    storage.deleteHomeSessions([{ sessionId: 'session', sourceId: 's1', key: 'source:s1' }]);
    storage.deleteHomeSessions([{ sessionId: 'session', sourceId: 's2', key: 'session:session' }]);
    const fresh = {
      ...record(),
      createdAt: new Date(Date.now() + 5_000).toISOString(),
    };
    storage.create(fresh);
    storage.complete(fresh.id, completion);
    assert.equal(
      storage.listTrashedSessions([{ sessionId: 'session', key: 'captured:session' }]).length,
      1,
    );
    assert.deepEqual(
      storage.sessionRecordPage('session').records.map((item) => item.id),
      [fresh.id],
    );
    storage.purgeTrashedSessions([{ sessionId: 'session', key: 'captured:session' }]);
    assert.equal(storage.get(old.id), undefined);
    assert.equal(storage.get(fresh.id)?.status, 'complete');
  } finally {
    storage.close();
  }
});

test('purging a Loom trash row preserves hidden state after a missing Pi source becomes available', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({
      id: 's1',
      sessionId: 'session',
      path: '/s1',
      root: '/',
      identity: 's1',
      status: 'missing',
    });
    const input = record();
    storage.create(input);
    storage.complete(input.id, completion);
    storage.deleteHomeSessions([{ sessionId: 'session', key: 'session:session' }]);
    storage.putPiSource({
      id: 's1',
      sessionId: 'session',
      path: '/s1',
      root: '/',
      identity: 's1',
      status: 'available',
    });
    storage.hidePiSession('session');
    const result = storage.purgeTrashedSessions([{ sessionId: 'session', key: 'session:session' }]);
    assert.deepEqual(result.purged, ['session:session']);
    assert.deepEqual(
      storage.listHiddenPiSessions().map((row) => row.sessionId),
      ['session'],
    );
  } finally {
    storage.close();
  }
});

test('deleting a Pi source does not fence records owned by another trash entry in deleted_requests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-record-deleted-exclude-'));
  const dbPath = join(dir, 'loom.sqlite');
  const storage = new Storage(dbPath);
  try {
    for (const id of ['s1', 's2']) {
      storage.putPiSource({
        id,
        sessionId: 'session',
        path: `/${id}.jsonl`,
        root: '/',
        identity: id,
        status: 'available',
      });
    }
    const owned = {
      ...record(),
      summary: { firstUser: 'hello', piRequestId: 'pi-req-owned-1' },
    };
    storage.create(owned);
    storage.complete(owned.id, completion);
    // Delete captured row first -> captured:session owns `owned.id`
    storage.deleteHomeSessions([{ sessionId: 'session', key: 'session:session' }]);
    // Now delete both Pi sources so the second hits the !isConflictRow !capturedTrashed path
    storage.deleteHomeSessions([{ sessionId: 'session', sourceId: 's1', key: 'source:s1' }]);
    storage.deleteHomeSessions([{ sessionId: 'session', sourceId: 's2', key: 'session:session' }]);
    storage.close();

    const raw = new DatabaseSync(dbPath);
    try {
      const fenced = raw
        .prepare('SELECT id FROM deleted_requests')
        .all()
        .map((row) => String(row.id));
      assert.equal(fenced.includes(owned.id), false);
      assert.equal(fenced.includes('pi-req-owned-1'), false);
    } finally {
      raw.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reviveCleanedPiSession works without deleted_session_costs.coverage and preserves archived/record-owning Pi trash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-revive-legacy-'));
  const dbPath = join(dir, 'loom.sqlite');
  let storage = new Storage(dbPath);
  try {
    storage.putPiSource({
      id: 's-arch',
      sessionId: 'session',
      path: '/s-arch.jsonl',
      root: '/',
      identity: 's-arch',
      status: 'available',
    });
    const old = record();
    storage.create(old);
    storage.complete(old.id, completion);
    storage.deleteHomeSessions(
      [{ sessionId: 'session', sourceId: 's-arch', key: 'session:session' }],
      {
        archivedPiFiles: {
          's-arch': {
            archiveName: 'arch-1.jsonl.gz',
            sha256: 'a'.repeat(64),
            originalBytes: 128,
            compressedBytes: 64,
          },
        },
      },
    );
    storage.close();

    // Simulate legacy deleted_session_costs without the coverage column before HomeIndex migrates it
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE deleted_session_costs_legacy (
          key TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          source_id TEXT,
          summary TEXT NOT NULL,
          deleted_at TEXT NOT NULL
        );
        INSERT INTO deleted_session_costs_legacy (key, session_id, source_id, summary, deleted_at)
          SELECT key, session_id, source_id, summary, deleted_at FROM deleted_session_costs;
        DROP TABLE deleted_session_costs;
        ALTER TABLE deleted_session_costs_legacy RENAME TO deleted_session_costs;
      `);
    } finally {
      raw.close();
    }

    // Reopen without touching home() first and create a brand new request to trigger reviveCleanedPiSession
    storage = new Storage(dbPath);
    const fresh = {
      ...record(),
      createdAt: new Date(Date.now() + 5_000).toISOString(),
    };
    storage.create(fresh);
    storage.complete(fresh.id, completion);

    // Archived Pi source must NOT be flipped to available; its trash entry & archive must stay intact,
    // and the previously trashed record `old` must remain hidden from active session records.
    assert.deepEqual(
      storage.listPiSources().filter((source) => source.id === 's-arch'),
      [],
    );
    const trashed = storage.listTrashedSessions([{ sessionId: 'session', key: 'session:session' }]);
    assert.equal(trashed.length, 1);
    assert.equal(trashed[0]?.summary.piFileArchived?.archiveName, 'arch-1.jsonl.gz');
    assert.deepEqual(
      storage.sessionRecordPage('session').records.map((item) => item.id),
      [fresh.id],
    );
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
