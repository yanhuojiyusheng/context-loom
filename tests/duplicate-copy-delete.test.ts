import assert from 'node:assert/strict';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { CanonicalTurn } from '../src/agent-history.ts';
import { Storage } from '../src/storage.ts';
import { jsonHash } from '../src/storage-codec.ts';

function fixture(run: (store: Storage, base: string) => void) {
  const base = mkdtempSync(join(tmpdir(), 'loom-duplicate-copy-delete-'));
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

type SourceInput = Parameters<Storage['upsertAgentSource']>[0];

function seedCopy(
  store: Storage,
  base: string,
  sessionId: string,
  label: string,
  options: { identity?: string; updatedAt?: string; cwd?: string } = {},
) {
  const root = join(base, `root-${label}`);
  mkdirSync(root, { recursive: true });
  const file = join(root, `${sessionId}.jsonl`);
  const content = '{"type":"user","text":"hello"}\n';
  writeFileSync(file, content, 'utf8');
  const input: SourceInput = {
    id: `source-${label}`,
    agent: 'codex',
    sessionId,
    path: file,
    dir: root,
    root,
    identity: options.identity ?? `identity-${label}`,
    size: 100,
    mtimeMs: 1,
    cwd: options.cwd ?? root,
    sessionName: `Session ${sessionId}`,
    firstUser: 'hello',
    origin: null,
    parentSession: null,
    lastModel: 'workbuddy/deepseek-v4.1-flash',
    lastProvider: 'provider',
    updatedAt: options.updatedAt ?? '2026-12-21T00:00:00.000Z',
    replies: 1,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 15,
    truncated: false,
    warnings: [],
    backend: 'jsonl',
    artifactKind: 'file',
  };
  assert.equal(store.upsertAgentSource(input), 'ready');
  return { root, file, input, content };
}

type DshSourceInput = Parameters<Storage['upsertDshSource']>[0];

function seedDshCopy(
  store: Storage,
  base: string,
  sessionId: string,
  label: string,
  options: { identity?: string; updatedAt?: string } = {},
) {
  const root = join(base, `dsh-root-${label}`);
  mkdirSync(root, { recursive: true });
  const file = join(root, `${sessionId}.jsonl`);
  writeFileSync(file, '{"type":"user","text":"hello"}\n', 'utf8');
  const input: DshSourceInput = {
    id: `dsh-source-${label}`,
    sessionId,
    path: file,
    dir: root,
    root,
    backend: 'jsonl',
    identity: options.identity ?? `dsh-identity-${label}`,
    size: 100,
    mtimeMs: 1,
    cwd: root,
    sessionName: `DSH ${sessionId}`,
    firstUser: 'hello',
    origin: null,
    parentSession: null,
    lastModel: 'workbuddy/deepseek-v4.1-flash',
    lastProvider: 'provider',
    updatedAt: options.updatedAt ?? '2026-12-21T00:00:00.000Z',
    replies: 1,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 15,
    truncated: false,
    warnings: [],
  };
  assert.equal(store.upsertDshSource(input), 'ready');
  return { root, file, input };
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
        prompt_tokens: 10,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0 },
      },
    },
    summary: { responseModel: 'workbuddy/deepseek-v4.1-flash', complete: true },
  });
}

function importTurn(
  store: Storage,
  sourceId: string,
  sessionId: string,
  id: string,
  createdAt = '2026-12-21T00:00:02.000Z',
) {
  const messages = [{ role: 'user', content: 'changed' }];
  const usage = {
    prompt_tokens: 10,
    completion_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0 },
  };
  const turn: CanonicalTurn = {
    id,
    agent: 'codex',
    sourceId,
    sessionId,
    seq: 1,
    turn: 1,
    step: 1,
    createdAt,
    contentHash: `hash-${id}`,
    unitHashes: {
      messages: messages.map((message) => jsonHash(JSON.stringify(message))),
      tools: [],
    },
    request: { model: 'workbuddy/deepseek-v4.1-flash', messages },
    response: {
      messages: [{ role: 'assistant', content: 'ok' }],
      model: 'workbuddy/deepseek-v4.1-flash',
      responseId: null,
      usage,
      complete: true,
      parseError: false,
      upstreamError: null,
    },
    status: 'complete',
    summary: {
      source: 'codex-history',
      client: 'codex',
      provider: 'provider',
      responseId: null,
      responseModel: 'workbuddy/deepseek-v4.1-flash',
      usage,
      agentHistory: { contentHash: `hash-${id}` },
    },
  };
  return store.importAgentRequests([turn]);
}

function pageRows(store: Storage, view: 'active' | 'trash') {
  return store.homeSummaryPage(0, 20, 'updated', 'desc', '', view).rows;
}

function sessionSources(store: Storage, sessionId: string, includeCleaned = false) {
  return store
    .listAgentSources({ includeCleaned })
    .filter((row) => row.sessionId === sessionId)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function cleanedFence(store: Storage, agent: string, sessionId: string) {
  const db = (store as unknown as { db: DatabaseSync }).db;
  return db
    .prepare(
      'SELECT cleaned_identity, cleaned_size, cleaned_mtime_ms FROM agent_cleaned_sessions WHERE agent=? AND session_id=?',
    )
    .get(agent, sessionId) as
    | { cleaned_identity?: unknown; cleaned_size?: unknown; cleaned_mtime_ms?: unknown }
    | undefined;
}

function recordExists(store: Storage, id: string) {
  const db = (store as unknown as { db: DatabaseSync }).db;
  return Boolean(db.prepare('SELECT 1 FROM records WHERE id=?').get(id));
}

function deletedRequestExists(store: Storage, id: string) {
  const db = (store as unknown as { db: DatabaseSync }).db;
  return Boolean(db.prepare('SELECT 1 FROM deleted_requests WHERE id=?').get(id));
}

function deletedCostExists(store: Storage, key: string) {
  const db = (store as unknown as { db: DatabaseSync }).db;
  return Boolean(db.prepare('SELECT 1 FROM deleted_session_costs WHERE key=?').get(key));
}

test('two identical copies delete once, restore both, purge cleanly, and keep other sessions', () => {
  fixture((store, base) => {
    const sessionId = ['duplicate', 'truth'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'copy-a', { identity: 'same-identity' });
    const copyB = seedCopy(store, base, sessionId, 'copy-b', { identity: 'same-identity' });
    const otherSession = ['other', 'session'].join('-');
    const other = seedCopy(store, base, otherSession, 'other-copy');
    addRecord(store, 'duplicate-record-1', sessionId);
    addRecord(store, 'duplicate-record-2', sessionId);
    addRecord(store, 'other-record', otherSession);
    drain(store);

    const initial = pageRows(store, 'active');
    assert.equal(initial.find((row) => row.key === key)?.requests, 2);
    assert.equal(sessionSources(store, sessionId).length, 2);

    const deleted = store.deleteHomeSessions([{ sessionId, key }]);
    assert.deepEqual(deleted.deleted, [sessionId]);
    assert.deepEqual(store.resolveHomeDeleteAgentSources([{ sessionId, key }]), []);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === `session:${otherSession}`),
      true,
    );
    const trash = pageRows(store, 'trash').filter((row) => row.key === key);
    assert.equal(trash.length, 1);
    assert.equal(trash[0]?.requests, 2);
    assert.equal(trash[0]?.trashKind, 'agent');
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );
    for (const copy of [copyA, copyB, other]) {
      assert.equal(existsSync(copy.file), true);
      assert.equal(readFileSync(copy.file, 'utf8'), copy.content);
    }
    assert.equal(sessionSources(store, otherSession)[0]?.status, 'available');

    // A rescan during Trash must not resurrect the duplicate rows.
    assert.equal(store.upsertAgentSource(copyA.input), 'skipped-cleaned');
    assert.equal(store.upsertAgentSource(copyB.input), 'skipped-cleaned');
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);

    assert.equal(store.restoreTrashedSession(key), true);
    assert.deepEqual(pageRows(store, 'trash'), []);
    const restoredRows = pageRows(store, 'active');
    assert.equal(restoredRows.find((row) => row.key === key)?.requests, 2);
    assert.deepEqual(
      sessionSources(store, sessionId).map((row) => row.status),
      ['available', 'available'],
    );
    assert.equal(restoredRows.find((row) => row.key === `session:${otherSession}`)?.requests, 1);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.deepEqual(pageRows(store, 'trash'), []);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );
    assert.equal(
      pageRows(store, 'active').find((row) => row.key === `session:${otherSession}`)?.requests,
      1,
    );
    assert.equal(sessionSources(store, otherSession)[0]?.status, 'available');

    // Unchanged copies stay fenced by the retained cleanup identity.
    assert.equal(store.upsertAgentSource(copyA.input), 'skipped-cleaned');
    assert.equal(store.upsertAgentSource(copyB.input), 'skipped-cleaned');
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(pageRows(store, 'trash').length, 0);
    for (const copy of [copyA, copyB, other]) {
      assert.equal(existsSync(copy.file), true);
      assert.equal(readFileSync(copy.file, 'utf8'), copy.content);
    }
  });
});

test('archiveLocalFiles true archives only the selected copy and keeps the duplicate file', () => {
  fixture((store, base) => {
    const sessionId = ['archived', 'duplicate'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'archive-a', {
      identity: 'archive-identity-a',
    });
    const copyB = seedCopy(store, base, sessionId, 'archive-b', {
      identity: 'archive-identity-b',
    });
    addRecord(store, 'archived-duplicate-record', sessionId);
    drain(store);

    const candidates = store.resolveHomeDeleteAgentSources([{ sessionId, key }]);
    assert.equal(candidates.length, 1);
    const candidate = candidates[0]!;
    const selected = candidate.path === copyA.file ? copyA : copyB;
    const kept = selected === copyA ? copyB : copyA;
    assert.equal(candidate.path, selected.file);
    assert.equal(existsSync(candidate.path), true);
    const archiveName = '00000000-0000-4000-8000-000000000001.jsonl-trash.json.gz';
    const archivePath = join(base, archiveName);
    renameSync(selected.file, archivePath);

    const deleted = store.deleteHomeSessions([{ sessionId, key }], {
      archivedAgentFiles: {
        [candidate.sourceId]: {
          kind: 'file',
          archiveName,
          sha256: 'test-sha256',
          fileCount: 1,
          originalBytes: Buffer.byteLength(selected.content),
          compressedBytes: 10,
        },
      },
    });
    assert.deepEqual(deleted.deleted, [sessionId]);
    assert.equal(existsSync(selected.file), false);
    assert.equal(existsSync(kept.file), true);
    assert.equal(readFileSync(kept.file, 'utf8'), kept.content);
    assert.equal(existsSync(archivePath), true);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    const trash = pageRows(store, 'trash').filter((row) => row.key === key);
    assert.equal(trash.length, 1);
    assert.equal(trash[0]?.localFileArchived?.archiveName, archiveName);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );

    // The kept copy is fenced by its own cleaned source row, not just the archived copy's fence.
    assert.equal(store.upsertAgentSource(kept.input), 'skipped-cleaned');
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);

    const purged = store.purgeTrashedSessions([{ sessionId, key }]);
    assert.deepEqual(purged.purged, [key]);
    assert.deepEqual(purged.agentArchivedFiles, [{ agent: 'codex', archiveName }]);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.deepEqual(pageRows(store, 'trash'), []);
    assert.equal(existsSync(kept.file), true);
    assert.equal(readFileSync(kept.file, 'utf8'), kept.content);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );
    assert.equal(store.upsertAgentSource(kept.input), 'skipped-cleaned');
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
  });
});

test('different-identity duplicate copies stay fenced across delete, rescan, and purge', () => {
  fixture((store, base) => {
    const sessionId = ['distinct', 'identity', 'copies'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'distinct-a', {
      identity: 'copy-identity-a',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    const copyB = seedCopy(store, base, sessionId, 'distinct-b', {
      identity: 'copy-identity-b',
      updatedAt: '2026-12-21T00:00:00.000Z',
    });
    const otherSession = ['distinct', 'other'].join('-');
    seedCopy(store, base, otherSession, 'distinct-other');
    addRecord(store, 'distinct-record-a', sessionId);
    addRecord(store, 'distinct-record-b', sessionId);
    addRecord(store, 'distinct-other-record', otherSession);
    drain(store);
    assert.equal(sessionSources(store, sessionId).length, 2);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );

    // Each distinct root is fenced by its own cleaned source row during Trash.
    assert.equal(store.upsertAgentSource(copyA.input), 'skipped-cleaned');
    assert.equal(store.upsertAgentSource(copyB.input), 'skipped-cleaned');
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.deepEqual(pageRows(store, 'trash'), []);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );

    // Both unchanged identities stay fenced after purge and cannot resurrect a ghost row.
    assert.equal(store.upsertAgentSource(copyA.input), 'skipped-cleaned');
    assert.equal(store.upsertAgentSource(copyB.input), 'skipped-cleaned');
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(
      pageRows(store, 'active').find((row) => row.key === `session:${otherSession}`)?.requests,
      1,
    );
    for (const copy of [copyA, copyB]) {
      assert.equal(existsSync(copy.file), true);
      assert.equal(readFileSync(copy.file, 'utf8'), copy.content);
    }

    // A genuinely changed copy clears the fence and is accepted as a new source.
    assert.equal(
      store.upsertAgentSource({
        ...copyA.input,
        identity: 'copy-identity-a-changed',
        size: 101,
        mtimeMs: 2,
      }),
      'ready',
    );
    drain(store);
    assert.equal(
      sessionSources(store, sessionId).filter((row) => row.status === 'available').length,
      1,
    );
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      true,
    );
  });
});

test('changed duplicate rescan during Trash survives purge and remains syncable', () => {
  fixture((store, base) => {
    const sessionId = ['changed', 'duplicate', 'purge'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'changed-a', {
      identity: 'changed-identity-a',
    });
    const copyB = seedCopy(store, base, sessionId, 'changed-b', {
      identity: 'changed-identity-b',
    });
    addRecord(store, 'changed-record-a', sessionId);
    addRecord(store, 'changed-record-b', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);

    // During Trash, B changes and is rescanned: the fence is legally cleared and B is available.
    const changedB = { ...copyB.input, size: 140, mtimeMs: 5 };
    const changedContent = '{"type":"user","text":"changed"}\n';
    writeFileSync(copyB.file, changedContent, 'utf8');
    assert.equal(store.upsertAgentSource(changedB), 'ready');
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'available'],
    );

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.deepEqual(pageRows(store, 'trash'), []);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'available'],
    );

    // Old A stays fenced, while the changed B can be resynced and imported without losing history.
    assert.equal(store.upsertAgentSource(copyA.input), 'skipped-cleaned');
    assert.equal(store.upsertAgentSource(changedB), 'ready');
    assert.deepEqual(
      importTurn(
        store,
        changedB.id,
        sessionId,
        'changed-imported-record',
        '2026-12-21T01:00:00.000Z',
      ),
      ['imported'],
    );
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 3);
    assert.equal(existsSync(copyA.file), true);
    assert.equal(readFileSync(copyB.file, 'utf8'), changedContent);
  });
});

test('dsh dual-copy delete, changed rescan, and purge keep unchanged copy fenced without ghost', () => {
  fixture((store, base) => {
    const sessionId = ['dsh', 'duplicate', 'fence'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedDshCopy(store, base, sessionId, 'a', {
      identity: 'dsh-identity-a',
    });
    const copyB = seedDshCopy(store, base, sessionId, 'b', {
      identity: 'dsh-identity-b',
    });
    addRecord(store, 'dsh-duplicate-record', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.equal(store.getTrashedSession({ sessionId })?.kind, 'dsh');
    const changedB = {
      ...copyB.input,
      identity: 'dsh-identity-b-changed',
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertDshSource(changedB), 'ready');
    assert.equal(store.upsertDshSource(copyA.input), 'skipped-cleaned');
    drain(store);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'available'],
    );

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.equal(store.upsertDshSource(copyA.input), 'skipped-cleaned');
    const updatedB = { ...changedB, size: 141, mtimeMs: 6 };
    assert.equal(store.upsertDshSource(updatedB), 'ready');
    drain(store);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'available'],
    );
    assert.equal(
      pageRows(store, 'trash').some((row) => row.key === key),
      false,
    );

    // Removing the changed copy and purging again leaves A fenced without an Active ghost row.
    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.equal(store.upsertDshSource(copyA.input), 'skipped-cleaned');
    drain(store);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
  });
});

test('changed duplicate during Trash leaves unchanged copy fenced without a fence row', () => {
  fixture((store, base) => {
    const sessionId = ['changed', 'trash', 'fence'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'trash-fence-a', {
      identity: 'trash-fence-identity-a',
    });
    const copyB = seedCopy(store, base, sessionId, 'trash-fence-b', {
      identity: 'trash-fence-identity-b',
    });
    addRecord(store, 'trash-fence-record', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const changedB = {
      ...copyB.input,
      identity: 'trash-fence-identity-b-changed',
      size: 140,
      mtimeMs: 5,
    };
    writeFileSync(copyB.file, '{"type":"user","text":"changed"}\n', 'utf8');
    assert.equal(store.upsertAgentSource(changedB), 'ready');
    drain(store);
    assert.equal(cleanedFence(store, 'codex', sessionId), undefined);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'available'],
    );
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 1);

    // A remains fenced by its cleaned row even though the fence row was cleared by changed B.
    assert.equal(store.upsertAgentSource(copyA.input), 'skipped-cleaned');
    assert.equal(store.upsertAgentSource(copyA.input), 'skipped-cleaned');
    drain(store);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'available'],
    );
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 1);
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);
  });
});

test('purge with remaining records rebuilds fence and keeps changed duplicate updateable', () => {
  fixture((store, base) => {
    const sessionId = ['purge', 'remaining', 'fence'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'remaining-a', {
      identity: 'remaining-identity-a',
    });
    const copyB = seedCopy(store, base, sessionId, 'remaining-b', {
      identity: 'remaining-identity-b',
    });
    addRecord(store, 'remaining-owned-record', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const changedB = {
      ...copyB.input,
      identity: 'remaining-identity-b-changed',
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertAgentSource(changedB), 'ready');
    assert.deepEqual(
      importTurn(
        store,
        changedB.id,
        sessionId,
        'remaining-extra-record',
        '2026-12-21T00:05:00.000Z',
      ),
      ['imported'],
    );
    drain(store);

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.equal(store.list([sessionId]).length, 2);
    assert.equal(cleanedFence(store, 'codex', sessionId), undefined);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'available'],
    );
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);

    // Changed B keeps syncing; unchanged A stays fenced.
    const updatedB = { ...changedB, size: 141, mtimeMs: 6 };
    assert.equal(store.upsertAgentSource(updatedB), 'ready');
    assert.equal(store.upsertAgentSource(copyA.input), 'skipped-cleaned');
    drain(store);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'available'],
    );
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);

    // Deleting the changed copy and purging leaves the unchanged copy fenced, without a ghost row.
    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );
    assert.equal(store.upsertAgentSource(copyA.input), 'skipped-cleaned');
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.deepEqual(pageRows(store, 'trash'), []);
  });
});

test('delete candidate resolution skips existsSync for a single candidate but probes duplicates', (t) => {
  fixture((store, base) => {
    const singleId = ['single', 'candidate'].join('-');
    seedCopy(store, base, singleId, 'single-copy');
    drain(store);

    const originalExistsSync = fs.existsSync;
    const probed: string[] = [];
    const existsMock = t.mock.method(fs, 'existsSync', (path: string) => {
      probed.push(path);
      return originalExistsSync(path);
    });
    syncBuiltinESMExports();
    try {
      probed.length = 0;
      const single = store.resolveHomeDeleteAgentSources([
        { sessionId: singleId, key: `session:${singleId}` },
      ]);
      assert.equal(single.length, 1);
      assert.equal(probed.length, 0);

      const duplicateId = ['multi', 'candidate'].join('-');
      const copyA = seedCopy(store, base, duplicateId, 'multi-a');
      const copyB = seedCopy(store, base, duplicateId, 'multi-b');
      drain(store);
      probed.length = 0;
      const multiple = store.resolveHomeDeleteAgentSources([
        { sessionId: duplicateId, key: `session:${duplicateId}` },
      ]);
      assert.equal(multiple.length, 1);
      assert.ok(probed.length >= 1);
      assert.ok(probed.every((path) => path === copyA.file || path === copyB.file));
    } finally {
      existsMock.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test('stale old-path duplicate rows delete, restore as missing/available, and purge without ghost', () => {
  fixture((store, base) => {
    const sessionId = ['stale', 'duplicate'].join('-');
    const key = `session:${sessionId}`;
    const stale = seedCopy(store, base, sessionId, 'stale-root', {
      identity: 'identity-stale',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    const live = seedCopy(store, base, sessionId, 'live-root', {
      identity: 'identity-live',
      updatedAt: '2026-12-21T00:00:00.000Z',
    });
    rmSync(stale.file);
    drain(store);
    assert.deepEqual(
      sessionSources(store, sessionId).map((row) => [row.id, row.status]),
      [
        ['source-live-root', 'available'],
        ['source-stale-root', 'available'],
      ],
    );

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );

    assert.equal(store.restoreTrashedSession(key), true);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      true,
    );
    assert.deepEqual(
      sessionSources(store, sessionId).map((row) => [row.id, row.status]),
      [
        ['source-live-root', 'available'],
        ['source-stale-root', 'missing'],
      ],
    );
    assert.deepEqual(pageRows(store, 'trash'), []);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.deepEqual(pageRows(store, 'trash'), []);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned', 'cleaned'],
    );

    // The preferred live copy owns the cleanup fence, so rescanning it cannot resurrect the row.
    assert.equal(store.upsertAgentSource(live.input), 'skipped-cleaned');
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(existsSync(live.file), true);
    assert.equal(readFileSync(live.file, 'utf8'), live.content);
    assert.equal(existsSync(stale.file), false);
  });
});

test('restoring an archived duplicate reactivates the kept copy and accepts rescan', () => {
  fixture((store, base) => {
    const sessionId = ['restored', 'archive'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'restore-a', { identity: 'same-identity' });
    const copyB = seedCopy(store, base, sessionId, 'restore-b', { identity: 'same-identity' });
    addRecord(store, 'restored-archive-record', sessionId);
    drain(store);

    const candidates = store.resolveHomeDeleteAgentSources([{ sessionId, key }]);
    assert.equal(candidates.length, 1);
    const candidate = candidates[0]!;
    const selected = candidate.path === copyA.file ? copyA : copyB;
    const kept = selected === copyA ? copyB : copyA;
    const archiveName = '00000000-0000-4000-8000-000000000002.jsonl-trash.json.gz';
    const archivePath = join(base, archiveName);
    renameSync(selected.file, archivePath);
    const deleted = store.deleteHomeSessions([{ sessionId, key }], {
      archivedAgentFiles: {
        [candidate.sourceId]: {
          kind: 'file',
          archiveName,
          sha256: 'test-sha256',
          fileCount: 1,
          originalBytes: Buffer.byteLength(selected.content),
          compressedBytes: 10,
        },
      },
    });
    assert.deepEqual(deleted.deleted, [sessionId]);

    // The route restores the archived file before restoring the database row.
    renameSync(archivePath, selected.file);
    assert.equal(store.restoreTrashedSession(key), true);
    assert.deepEqual(pageRows(store, 'trash'), []);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      true,
    );
    assert.equal(existsSync(kept.file), true);
    assert.equal(readFileSync(kept.file, 'utf8'), kept.content);
    assert.deepEqual(
      sessionSources(store, sessionId).map((row) => [row.id, row.status]),
      [[kept.input.id, 'available']],
    );

    assert.equal(store.upsertAgentSource(selected.input), 'ready');
    drain(store);
    assert.deepEqual(
      sessionSources(store, sessionId).map((row) => [row.id, row.status]),
      [
        [copyA.input.id, 'available'],
        [copyB.input.id, 'available'],
      ],
    );
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      true,
    );
  });
});

test('purge keeps a temporarily missing active copy recoverable and syncable', () => {
  fixture((store, base) => {
    const sessionId = ['missing', 'active', 'single'].join('-');
    const key = `session:${sessionId}`;
    const copy = seedCopy(store, base, sessionId, 'single-active', {
      identity: 'single-active-original',
    });
    addRecord(store, 'single-owned-old', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const revived = { ...copy.input, identity: 'single-active-revived', size: 140, mtimeMs: 5 };
    assert.equal(store.upsertAgentSource(revived), 'ready');
    assert.deepEqual(
      importTurn(
        store,
        copy.input.id,
        sessionId,
        'single-active-imported',
        '2026-12-21T01:00:00.000Z',
      ),
      ['imported'],
    );
    assert.equal(store.markAgentSourcesMissing('codex', [], [copy.root]), 1);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['missing'],
    );

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['missing'],
    );
    assert.equal(cleanedFence(store, 'codex', sessionId), undefined);
    assert.equal(recordExists(store, 'single-owned-old'), true);
    assert.equal(recordExists(store, 'single-active-imported'), true);
    assert.equal(deletedRequestExists(store, 'single-owned-old'), false);
    assert.equal(deletedRequestExists(store, 'single-active-imported'), false);

    assert.equal(store.upsertAgentSource(revived), 'ready');
    drain(store);
    assert.deepEqual(
      sessionSources(store, sessionId).map((row) => row.status),
      ['available'],
    );
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);

    const grown = { ...revived, size: 141, mtimeMs: 6 };
    assert.equal(store.upsertAgentSource(grown), 'ready');
    assert.deepEqual(
      importTurn(
        store,
        copy.input.id,
        sessionId,
        'single-active-later',
        '2026-12-21T02:00:00.000Z',
      ),
      ['imported'],
    );
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 3);
  });
});

test('dual-copy purge keeps revived missing active copy while old copy stays fenced', () => {
  fixture((store, base) => {
    const sessionId = ['missing', 'active', 'dual'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'dual-missing-a', {
      identity: 'dual-missing-a-original',
    });
    const copyB = seedCopy(store, base, sessionId, 'dual-missing-b', {
      identity: 'dual-missing-b-original',
    });
    addRecord(store, 'dual-owned-old', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const trashed = store.getTrashedSession({ key });
    assert.equal(trashed?.kind, 'agent');
    const oldCopy = trashed?.sourceId === copyA.input.id ? copyA : copyB;
    const activeCopy = oldCopy === copyA ? copyB : copyA;
    assert.equal(trashed?.sourceId, oldCopy.input.id);

    const revived = {
      ...activeCopy.input,
      identity: `${activeCopy.input.identity}-revived`,
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertAgentSource(revived), 'ready');
    assert.deepEqual(
      importTurn(
        store,
        activeCopy.input.id,
        sessionId,
        'dual-active-imported',
        '2026-12-21T01:00:00.000Z',
      ),
      ['imported'],
    );
    assert.equal(store.markAgentSourcesMissing('codex', [], [activeCopy.root]), 1);

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    const statuses = Object.fromEntries(
      sessionSources(store, sessionId, true).map((row) => [row.id, row.status]),
    );
    assert.equal(statuses[activeCopy.input.id], 'missing');
    assert.equal(statuses[oldCopy.input.id], 'cleaned');
    assert.equal(cleanedFence(store, 'codex', sessionId), undefined);
    assert.equal(recordExists(store, 'dual-owned-old'), true);
    assert.equal(recordExists(store, 'dual-active-imported'), true);
    assert.equal(deletedRequestExists(store, 'dual-owned-old'), false);
    assert.equal(deletedRequestExists(store, 'dual-active-imported'), false);

    assert.equal(store.upsertAgentSource(revived), 'ready');
    assert.equal(store.upsertAgentSource(oldCopy.input), 'skipped-cleaned');
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);

    const grown = { ...revived, size: 141, mtimeMs: 6 };
    assert.equal(store.upsertAgentSource(grown), 'ready');
    assert.deepEqual(
      importTurn(
        store,
        activeCopy.input.id,
        sessionId,
        'dual-active-later',
        '2026-12-21T02:00:00.000Z',
      ),
      ['imported'],
    );
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 3);
  });
});

test('expired purge skips records for a revived available source without blocking imports', () => {
  fixture((store, base) => {
    const sessionId = ['revived', 'available', 'expired'].join('-');
    const key = `session:${sessionId}`;
    const copy = seedCopy(store, base, sessionId, 'revived-available', {
      identity: 'revived-available-original',
    });
    assert.deepEqual(importTurn(store, copy.input.id, sessionId, 'revived-owned-turn'), [
      'imported',
    ]);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const revived = { ...copy.input, identity: 'revived-available-changed', size: 140, mtimeMs: 5 };
    assert.equal(store.upsertAgentSource(revived), 'ready');
    const future = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString();
    assert.equal(store.purgeExpiredTrash(future).purged, 1);
    assert.equal(store.getTrashedSession({ key }), undefined);
    assert.equal(recordExists(store, 'revived-owned-turn'), true);
    assert.equal(deletedRequestExists(store, 'revived-owned-turn'), false);
    assert.deepEqual(
      sessionSources(store, sessionId).map((row) => row.status),
      ['available'],
    );

    assert.deepEqual(
      importTurn(
        store,
        copy.input.id,
        sessionId,
        'revived-after-purge',
        '2026-12-21T01:00:00.000Z',
      ),
      ['imported'],
    );
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);
    assert.equal(deletedRequestExists(store, 'revived-after-purge'), false);
  });
});

test('expired purge still deletes records and fences an unrevived old copy', () => {
  fixture((store, base) => {
    const sessionId = ['unrevived', 'old', 'expired'].join('-');
    const key = `session:${sessionId}`;
    const copy = seedCopy(store, base, sessionId, 'unrevived-old', {
      identity: 'unrevived-old-identity',
    });
    addRecord(store, 'unrevived-old-record', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const future = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString();
    assert.equal(store.purgeExpiredTrash(future).purged, 1);
    assert.equal(recordExists(store, 'unrevived-old-record'), false);
    assert.equal(deletedRequestExists(store, 'unrevived-old-record'), true);
    assert.deepEqual(
      sessionSources(store, sessionId, true).map((row) => row.status),
      ['cleaned'],
    );
    const fence = cleanedFence(store, 'codex', sessionId);
    assert.equal(fence?.cleaned_identity, copy.input.identity);
    assert.equal(Number(fence?.cleaned_size), copy.input.size);
    assert.equal(Number(fence?.cleaned_mtime_ms), copy.input.mtimeMs);
    assert.equal(store.upsertAgentSource(copy.input), 'skipped-cleaned');
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
  });
});

test('dual-copy purge keeps records when a non-trash-source copy is revived', () => {
  fixture((store, base) => {
    const sessionId = ['other', 'revived', 'manual'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'other-manual-a', {
      identity: 'other-manual-a-original',
    });
    const copyB = seedCopy(store, base, sessionId, 'other-manual-b', {
      identity: 'other-manual-b-original',
    });
    addRecord(store, 'other-manual-old', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const trashed = store.getTrashedSession({ key });
    assert.equal(trashed?.kind, 'agent');
    const trashedCopy = trashed?.sourceId === copyA.input.id ? copyA : copyB;
    const revivedCopy = trashedCopy === copyA ? copyB : copyA;
    assert.equal(trashed?.sourceId, trashedCopy.input.id);
    drain(store);
    assert.equal(
      pageRows(store, 'active').some((row) => row.key === key),
      false,
    );
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);

    const revived = {
      ...revivedCopy.input,
      identity: `${revivedCopy.input.identity}-revived`,
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertAgentSource(revived), 'ready');
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 1);
    assert.equal(store.list([sessionId]).length, 1);
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);
    assert.deepEqual(
      importTurn(
        store,
        revivedCopy.input.id,
        sessionId,
        'other-manual-imported',
        '2026-12-21T01:00:00.000Z',
      ),
      ['imported'],
    );
    assert.equal(store.markAgentSourcesMissing('codex', [], [revivedCopy.root]), 1);
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);
    assert.equal(store.list([sessionId]).length, 2);

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    const statuses = Object.fromEntries(
      sessionSources(store, sessionId, true).map((row) => [row.id, row.status]),
    );
    assert.equal(statuses[revivedCopy.input.id], 'missing');
    assert.equal(statuses[trashedCopy.input.id], 'cleaned');
    assert.equal(cleanedFence(store, 'codex', sessionId), undefined);
    assert.equal(recordExists(store, 'other-manual-old'), true);
    assert.equal(recordExists(store, 'other-manual-imported'), true);
    assert.equal(deletedRequestExists(store, 'other-manual-old'), false);
    assert.equal(deletedRequestExists(store, 'other-manual-imported'), false);

    assert.equal(store.upsertAgentSource(revived), 'ready');
    assert.equal(store.upsertAgentSource(trashedCopy.input), 'skipped-cleaned');
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);

    const grown = { ...revived, size: 141, mtimeMs: 6 };
    assert.equal(store.upsertAgentSource(grown), 'ready');
    assert.deepEqual(
      importTurn(
        store,
        revivedCopy.input.id,
        sessionId,
        'other-manual-later',
        '2026-12-21T02:00:00.000Z',
      ),
      ['imported'],
    );
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 3);
  });
});

test('expired purge keeps records when a non-trash-source copy is revived available', () => {
  fixture((store, base) => {
    const sessionId = ['other', 'revived', 'expired'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'other-expired-a', {
      identity: 'other-expired-a-original',
    });
    const copyB = seedCopy(store, base, sessionId, 'other-expired-b', {
      identity: 'other-expired-b-original',
    });
    addRecord(store, 'other-expired-old', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const trashed = store.getTrashedSession({ key });
    assert.equal(trashed?.kind, 'agent');
    const trashedCopy = trashed?.sourceId === copyA.input.id ? copyA : copyB;
    const revivedCopy = trashedCopy === copyA ? copyB : copyA;
    const revived = {
      ...revivedCopy.input,
      identity: `${revivedCopy.input.identity}-revived`,
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertAgentSource(revived), 'ready');
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 1);
    assert.equal(store.list([sessionId]).length, 1);
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);

    const future = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString();
    assert.equal(store.purgeExpiredTrash(future).purged, 1);
    assert.equal(store.getTrashedSession({ key }), undefined);
    assert.equal(recordExists(store, 'other-expired-old'), true);
    assert.equal(deletedRequestExists(store, 'other-expired-old'), false);
    const statuses = Object.fromEntries(
      sessionSources(store, sessionId, true).map((row) => [row.id, row.status]),
    );
    assert.equal(statuses[revivedCopy.input.id], 'available');
    assert.equal(statuses[trashedCopy.input.id], 'cleaned');
    assert.equal(cleanedFence(store, 'codex', sessionId), undefined);

    assert.equal(store.upsertAgentSource(revived), 'ready');
    assert.deepEqual(
      importTurn(
        store,
        revivedCopy.input.id,
        sessionId,
        'other-expired-imported',
        '2026-12-21T01:00:00.000Z',
      ),
      ['imported'],
    );
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 2);
    assert.equal(deletedRequestExists(store, 'other-expired-imported'), false);
  });
});

test('dsh dual-copy manual purge keeps records after non-trash-source copy is revived missing', () => {
  fixture((store, base) => {
    const sessionId = ['dsh', 'revived', 'missing'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedDshCopy(store, base, sessionId, 'dsh-revive-missing-a', {
      identity: 'dsh-revive-missing-a-original',
    });
    const copyB = seedDshCopy(store, base, sessionId, 'dsh-revive-missing-b', {
      identity: 'dsh-revive-missing-b-original',
    });
    addRecord(store, 'dsh-revive-missing-old', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const trashed = store.getTrashedSession({ key });
    assert.equal(trashed?.kind, 'dsh');
    const trashedCopy = trashed?.sourceId === copyA.input.id ? copyA : copyB;
    const revivedCopy = trashedCopy === copyA ? copyB : copyA;
    const revived = {
      ...revivedCopy.input,
      identity: `${revivedCopy.input.identity}-revived`,
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertDshSource(revived), 'ready');
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 1);
    assert.equal(store.list([sessionId]).length, 1);
    assert.equal(store.markAgentSourcesMissing('dsh', [], [revivedCopy.root]), 1);
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 1);
    assert.equal(store.list([sessionId]).length, 1);

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    const statuses = Object.fromEntries(
      sessionSources(store, sessionId, true).map((row) => [row.id, row.status]),
    );
    assert.equal(statuses[revivedCopy.input.id], 'missing');
    assert.equal(statuses[trashedCopy.input.id], 'cleaned');
    assert.equal(recordExists(store, 'dsh-revive-missing-old'), true);
    assert.equal(deletedRequestExists(store, 'dsh-revive-missing-old'), false);
    assert.equal(cleanedFence(store, 'dsh', sessionId), undefined);
    assert.equal(store.upsertDshSource(revived), 'ready');
    assert.equal(store.upsertDshSource(trashedCopy.input), 'skipped-cleaned');
  });
});

test('dsh dual-copy expired purge keeps records after non-trash-source copy is revived available', () => {
  fixture((store, base) => {
    const sessionId = ['dsh', 'revived', 'expired'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedDshCopy(store, base, sessionId, 'dsh-revive-expired-a', {
      identity: 'dsh-revive-expired-a-original',
    });
    const copyB = seedDshCopy(store, base, sessionId, 'dsh-revive-expired-b', {
      identity: 'dsh-revive-expired-b-original',
    });
    addRecord(store, 'dsh-revive-expired-old', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    const trashed = store.getTrashedSession({ key });
    assert.equal(trashed?.kind, 'dsh');
    const trashedCopy = trashed?.sourceId === copyA.input.id ? copyA : copyB;
    const revivedCopy = trashedCopy === copyA ? copyB : copyA;
    const revived = {
      ...revivedCopy.input,
      identity: `${revivedCopy.input.identity}-revived`,
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertDshSource(revived), 'ready');
    drain(store);
    assert.equal(pageRows(store, 'active').find((row) => row.key === key)?.requests, 1);
    assert.equal(store.list([sessionId]).length, 1);
    assert.equal(pageRows(store, 'trash').filter((row) => row.key === key).length, 1);

    const future = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString();
    assert.equal(store.purgeExpiredTrash(future).purged, 1);
    const statuses = Object.fromEntries(
      sessionSources(store, sessionId, true).map((row) => [row.id, row.status]),
    );
    assert.equal(statuses[revivedCopy.input.id], 'available');
    assert.equal(statuses[trashedCopy.input.id], 'cleaned');
    assert.equal(recordExists(store, 'dsh-revive-expired-old'), true);
    assert.equal(deletedRequestExists(store, 'dsh-revive-expired-old'), false);
    assert.equal(cleanedFence(store, 'dsh', sessionId), undefined);
  });
});

test('archived DSH session revived with live records keeps one cost and cleans snapshot on purge', () => {
  fixture((store, base) => {
    const sessionId = 'dsh-cost-archived-revived';
    const key = `session:${sessionId}`;
    const copy = seedDshCopy(store, base, sessionId, 'cost-dsh-archived', {
      identity: 'dsh-cost-archived-original',
    });
    const cwd = copy.root;
    addRecord(store, 'dsh-cost-old', sessionId);
    drain(store);

    const singleSessionCost = (label: string) => {
      const totals = store.listSessionCostTotals();
      assert.equal(totals.length, 1, `${label} session totals: ${JSON.stringify(totals)}`);
      const total = totals[0];
      assert.equal(total?.count, 1, `${label} cost count: ${JSON.stringify(total)}`);
      assert.equal(total?.covered, 1, `${label} cost covered: ${JSON.stringify(total)}`);
      assert.ok((total?.amount ?? 0) > 0, `${label} cost amount: ${JSON.stringify(total)}`);
      return total?.amount ?? 0;
    };
    const assertOverviewCost = (expectedAmount: number, label: string) => {
      for (const [scope, totals] of [
        ['global', store.homeOverviewSnapshot().totals ?? []],
        ['workspace', store.homeOverviewSnapshot(cwd).totals ?? []],
      ] as const) {
        assert.equal(totals.length, 1, `${label} ${scope} overview: ${JSON.stringify(totals)}`);
        assert.equal(
          totals[0]?.count,
          1,
          `${label} ${scope} overview count: ${JSON.stringify(totals[0])}`,
        );
        assert.ok(
          Math.abs((totals[0]?.amount ?? 0) - expectedAmount) < 1e-9,
          `${label} ${scope} overview amount expected ${expectedAmount}: ${JSON.stringify(totals[0])}`,
        );
      }
    };

    const liveAmount = singleSessionCost('initial');
    assertOverviewCost(liveAmount, 'initial');
    assert.deepEqual(
      store.deleteHomeSessions([{ sessionId, key }], {
        archivedDshFiles: {
          [copy.input.id]: {
            archiveName: 'archived-dsh.dsh-trash.json.gz',
            sha256: 'deadbeef',
            fileCount: 1,
            originalBytes: 10,
            compressedBytes: 5,
          },
        },
      }).deleted,
      [sessionId],
    );
    drain(store);
    const trashRow = (store as unknown as { db: DatabaseSync }).db
      .prepare('SELECT record_ids FROM session_trash WHERE key=?')
      .get(key) as { record_ids?: unknown } | undefined;
    assert.equal(trashRow?.record_ids, null);
    assert.equal(deletedCostExists(store, key), true);
    const archivedAmount = singleSessionCost('archived trashed');
    assert.ok(archivedAmount > 0);
    assertOverviewCost(archivedAmount, 'archived trashed');

    const revived = {
      ...copy.input,
      identity: `${copy.input.identity}-revived`,
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertDshSource(revived), 'ready');
    addRecord(store, 'dsh-cost-live', sessionId);
    drain(store);
    assert.equal(singleSessionCost('revived live'), liveAmount);
    assertOverviewCost(liveAmount, 'revived live');

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.equal(deletedCostExists(store, key), false);
    assert.equal(singleSessionCost('after purge'), liveAmount);
    assertOverviewCost(liveAmount, 'after purge');
  });
});

test('revived dual-copy agent session cost is not double counted with archived trash snapshot', () => {
  fixture((store, base) => {
    const sessionId = ['cost', 'revived', 'dual'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'cost-revive-a', {
      identity: 'cost-revive-a-original',
      cwd: base,
    });
    const copyB = seedCopy(store, base, sessionId, 'cost-revive-b', {
      identity: 'cost-revive-b-original',
      cwd: base,
    });
    addRecord(store, 'cost-revive-old', sessionId);
    drain(store);

    const singleSessionCost = (label: string) => {
      const totals = store.listSessionCostTotals();
      assert.equal(totals.length, 1, `${label} session totals: ${JSON.stringify(totals)}`);
      const total = totals[0];
      assert.equal(total?.count, 1, `${label} cost count: ${JSON.stringify(total)}`);
      assert.equal(total?.covered, 1, `${label} cost covered: ${JSON.stringify(total)}`);
      assert.ok((total?.amount ?? 0) > 0, `${label} cost amount: ${JSON.stringify(total)}`);
      return total?.amount ?? 0;
    };
    const assertOverviewCost = (expectedAmount: number, label: string) => {
      const totals = store.homeOverviewSnapshot(base).totals ?? [];
      assert.equal(totals.length, 1, `${label} overview: ${JSON.stringify(totals)}`);
      assert.equal(totals[0]?.count, 1, `${label} overview count: ${JSON.stringify(totals[0])}`);
      assert.ok(
        Math.abs((totals[0]?.amount ?? 0) - expectedAmount) < 1e-9,
        `${label} overview amount: ${JSON.stringify(totals[0])}`,
      );
    };

    const expectedAmount = singleSessionCost('initial');
    assertOverviewCost(expectedAmount, 'initial');
    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    drain(store);
    const trashedOverview = store.homeOverviewSnapshot(base).totals ?? [];
    assert.equal(trashedOverview.length, 1, `trashed overview: ${JSON.stringify(trashedOverview)}`);
    assert.equal(
      trashedOverview[0]?.count,
      1,
      `trashed overview count: ${JSON.stringify(trashedOverview[0])}`,
    );
    assert.equal(singleSessionCost('trashed'), Number(trashedOverview[0]?.amount ?? 0));

    const trashed = store.getTrashedSession({ key });
    assert.equal(trashed?.kind, 'agent');
    const trashedCopy = trashed?.sourceId === copyA.input.id ? copyA : copyB;
    const revivedCopy = trashedCopy === copyA ? copyB : copyA;
    const revived = {
      ...revivedCopy.input,
      identity: `${revivedCopy.input.identity}-revived`,
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertAgentSource(revived), 'ready');
    drain(store);
    assertOverviewCost(expectedAmount, 'revived available');
    assert.equal(singleSessionCost('revived available'), expectedAmount);

    assert.equal(store.markAgentSourcesMissing('codex', [], [revivedCopy.root]), 1);
    drain(store);
    assertOverviewCost(expectedAmount, 'revived missing');
    assert.equal(singleSessionCost('revived missing'), expectedAmount);

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assert.equal(recordExists(store, 'cost-revive-old'), true);
    assertOverviewCost(expectedAmount, 'after purge');
    assert.equal(singleSessionCost('after purge'), expectedAmount);
  });
});

test('archived dual-copy agent cost remains visible after kept copy reopens', () => {
  fixture((store, base) => {
    const sessionId = ['cost', 'archived', 'revived'].join('-');
    const key = `session:${sessionId}`;
    const copyA = seedCopy(store, base, sessionId, 'cost-arch-a', {
      identity: 'cost-arch-a-original',
      cwd: base,
    });
    const copyB = seedCopy(store, base, sessionId, 'cost-arch-b', {
      identity: 'cost-arch-b-original',
      cwd: base,
    });
    addRecord(store, 'cost-arch-old', sessionId);
    drain(store);
    const initial = store.listSessionCostTotals();
    assert.equal(initial.length, 1, `initial totals: ${JSON.stringify(initial)}`);
    assert.ok((initial[0]?.amount ?? 0) > 0);

    const candidates = store.resolveHomeDeleteAgentSources([{ sessionId, key }]);
    assert.equal(candidates.length, 1);
    const candidate = candidates[0]!;
    const selected = candidate.path === copyA.file ? copyA : copyB;
    const kept = selected === copyA ? copyB : copyA;
    const archiveName = '00000000-0000-4000-8000-000000000002.jsonl-trash.json.gz';
    const archivePath = join(base, archiveName);
    renameSync(selected.file, archivePath);
    const deleted = store.deleteHomeSessions([{ sessionId, key }], {
      archivedAgentFiles: {
        [candidate.sourceId]: {
          kind: 'file',
          archiveName,
          sha256: 'test-sha256',
          fileCount: 1,
          originalBytes: Buffer.byteLength(selected.content),
          compressedBytes: 10,
        },
      },
    });
    assert.deepEqual(deleted.deleted, [sessionId]);
    assert.equal(recordExists(store, 'cost-arch-old'), false);
    drain(store);
    const archivedTotals = store.listSessionCostTotals();
    assert.equal(archivedTotals.length, 1, `archived totals: ${JSON.stringify(archivedTotals)}`);
    const expectedAmount = archivedTotals[0]?.amount ?? 0;
    assert.ok(expectedAmount > 0);

    const assertArchivedCost = (label: string) => {
      const listTotals = store.listSessionCostTotals();
      assert.equal(listTotals.length, 1, `${label} totals: ${JSON.stringify(listTotals)}`);
      assert.equal(listTotals[0]?.count, 1, `${label} count: ${JSON.stringify(listTotals[0])}`);
      assert.ok(
        Math.abs((listTotals[0]?.amount ?? 0) - expectedAmount) < 1e-9,
        `${label} amount: ${JSON.stringify(listTotals[0])}`,
      );
      const overview = store.homeOverviewSnapshot(base).totals ?? [];
      assert.equal(overview.length, 1, `${label} overview: ${JSON.stringify(overview)}`);
      assert.equal(
        overview[0]?.count,
        1,
        `${label} overview count: ${JSON.stringify(overview[0])}`,
      );
      assert.ok(
        Math.abs((overview[0]?.amount ?? 0) - expectedAmount) < 1e-9,
        `${label} overview amount: ${JSON.stringify(overview[0])}`,
      );
    };
    assertArchivedCost('archived trashed');

    const reopened = {
      ...kept.input,
      identity: `${kept.input.identity}-reopened`,
      size: 140,
      mtimeMs: 5,
    };
    assert.equal(store.upsertAgentSource(reopened), 'ready');
    drain(store);
    assertArchivedCost('archived reopened');

    assert.deepEqual(store.purgeTrashedSessions([{ sessionId, key }]).purged, [key]);
    assertArchivedCost('archived reopened after purge');
  });
});

test('stale agent trash key suppression preserves sibling captured archived costs on same session', () => {
  fixture((store, base) => {
    const sessionId = 'shared-captured-and-agent';
    const key = `session:${sessionId}`;
    const copy = seedCopy(store, base, sessionId, 'shared-agent-copy', {
      identity: 'shared-agent-copy-orig',
      cwd: base,
    });
    addRecord(store, 'agent-turn-1', sessionId);
    drain(store);

    assert.deepEqual(store.deleteHomeSessions([{ sessionId, key }]).deleted, [sessionId]);
    drain(store);

    // Simulate an independent earlier Loom captured-cost archive sharing the same session_id.
    const db = (store as unknown as { db: DatabaseSync }).db;
    const capturedKey = `captured:${sessionId}:extra`;
    const extraSummary = {
      amount: 0.42,
      covered: 1,
      count: 1,
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cachedTokens: 0,
      pairedInputTokens: 100,
      inputCount: 1,
      outputCount: 1,
      totalCount: 1,
      cachedCount: 0,
      modelUsage: [],
      cwd: base,
    };
    db.prepare(
      'INSERT INTO deleted_session_costs(key,session_id,source_id,summary,deleted_at,coverage) VALUES(?,?,?,?,?,NULL)',
    ).run(capturedKey, sessionId, null, JSON.stringify(extraSummary), new Date().toISOString());

    // Revive the agent source so session_trash key `session:${sessionId}` becomes stale.
    assert.equal(
      store.upsertAgentSource({
        ...copy.input,
        identity: 'shared-agent-copy-revived',
        size: 160,
        mtimeMs: 10,
      }),
      'ready',
    );
    drain(store);

    const listTotals = store.listSessionCostTotals();
    const overviewTotals = store.homeOverviewSnapshot(base).totals ?? [];
    for (const [label, totals] of [
      ['listSessionCostTotals', listTotals],
      ['homeOverviewSnapshot(cwd)', overviewTotals],
    ] as const) {
      const sumAmount = totals.reduce((acc, item) => acc + item.amount, 0);
      assert.ok(
        sumAmount >= 0.42,
        `${label} must keep sibling captured archived cost (got ${sumAmount}): ${JSON.stringify(totals)}`,
      );
      assert.equal(
        totals.some((item) => Math.abs(item.amount - 0.42) < 1e-9),
        true,
        `${label} should include captured:${sessionId}:extra`,
      );
    }
  });
});
