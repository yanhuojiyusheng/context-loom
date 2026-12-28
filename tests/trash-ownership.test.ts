import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

const single = 0.15;
const model = 'workbuddy/deepseek-v4.1-flash';
const baseTimestamp = '2026-11-01T00:00:00Z';
const usage = {
  prompt_tokens: 1_000_000,
  completion_tokens: 0,
  prompt_tokens_details: { cached_tokens: 0 },
};
const raw = {
  type: 'message',
  message: {
    role: 'assistant',
    model,
    usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
  },
};

// Pin to a future UTC 16:00 (00:00 UTC+8) anchor so timestamps stay strictly after Date.now()
// and always fall in DeepSeek's off-peak window (single = 0.15) regardless of wall-clock time.
const millisecondsLater = (minutes: number) =>
  new Date(
    Date.parse(`${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T16:00:00.000Z`) +
      minutes * 60_000,
  ).toISOString();

function fixture() {
  const storage = new Storage(':memory:');
  const db = (storage as unknown as { db: DatabaseSync }).db;
  const drain = () => {
    for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
    assert.fail('home cache did not drain');
  };
  const capture = (id: string, createdAt: string) => {
    storage.create({
      id,
      sessionId: 'a',
      createdAt,
      request: { messages: [{ role: 'user', content: id }] },
      summary: { firstUser: id, model },
    });
    storage.complete(id, {
      status: 'complete',
      rawResponse: 'raw',
      response: { model, usage, messages: [{ role: 'assistant', content: 'reply' }] },
      summary: { responseModel: model, usage, complete: true },
    });
  };
  const putSource = (id: string, status: 'available' | 'missing') =>
    storage.putPiSource({
      id,
      sessionId: 'a',
      path: `/${id}`,
      root: '/',
      identity: id,
      status,
    });
  const addHistoryEntry = (
    sourceId: string,
    id: string,
    timestamp: string,
    expectedOffset: number,
    offset: number,
    parentId: string | null = null,
  ) => {
    putSource(sourceId, 'available');
    storage.commitPiBatch({
      sourceId,
      generation: 0,
      expectedOffset,
      offset,
      entries: [
        {
          id,
          parentId,
          type: 'message',
          timestamp,
          offset: expectedOffset,
          raw,
        },
      ],
    });
    putSource(sourceId, 'missing');
  };
  const overview = () =>
    storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
  const activeRows = () => storage.homeSummaryPage(0, 20).rows;
  const trashRows = () => storage.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').rows;
  const lineSum = () =>
    [...activeRows(), ...trashRows()].reduce((sum, row) => sum + Number(row.cost?.amount ?? 0), 0);
  const rowByKey = (rows: ReturnType<typeof activeRows>, key: string) =>
    rows.find((row) => row.key === key);
  const costOf = (row: ReturnType<typeof activeRows>[number] | undefined) =>
    Number(row?.cost?.amount ?? Number.NaN);
  const near = (actual: number, expected: number, label: string) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} != ${expected}`);
  const trashRecordIds = (key: string): string[] => {
    const row = db.prepare('SELECT record_ids FROM session_trash WHERE key=?').get(key) as
      | { record_ids?: unknown }
      | undefined;
    if (row?.record_ids == null) return [];
    const parsed = JSON.parse(String(row.record_ids)) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  };
  const archivedCost = (key: string) => {
    const row = db
      .prepare('SELECT summary, coverage FROM deleted_session_costs WHERE key=?')
      .get(key) as { summary?: unknown; coverage?: unknown } | undefined;
    if (!row) return undefined;
    return {
      summary: JSON.parse(String(row.summary)) as {
        amount?: unknown;
        covered?: unknown;
        count?: unknown;
      },
      coverageKeys: (() => {
        if (row.coverage == null) return [] as string[];
        const parsed = JSON.parse(String(row.coverage)) as unknown;
        return Array.isArray(parsed) ? parsed.map(String) : [];
      })(),
    };
  };
  const assertUniqueOwnership = () => {
    const rows = db.prepare('SELECT key, record_ids FROM session_trash').all() as Array<{
      key?: unknown;
      record_ids?: unknown;
    }>;
    const owners = new Map<string, string>();
    for (const row of rows) {
      if (row.record_ids == null) continue;
      const parsed = JSON.parse(String(row.record_ids)) as unknown;
      if (!Array.isArray(parsed)) continue;
      for (const id of parsed) {
        const recordId = String(id);
        const existing = owners.get(recordId);
        assert.equal(
          existing,
          undefined,
          `record ${recordId} owned by both ${existing} and ${String(row.key)}`,
        );
        owners.set(recordId, String(row.key));
      }
    }
  };
  const recordExists = (id: string) =>
    Boolean(db.prepare('SELECT 1 FROM records WHERE id=?').get(id));
  const piEntryCount = (sourceId: string) =>
    Number(
      (
        db.prepare('SELECT COUNT(*) AS n FROM pi_entries WHERE source_id=?').get(sourceId) as
          | { n?: unknown }
          | undefined
      )?.n ?? -1,
    );
  return {
    storage,
    db,
    drain,
    capture,
    putSource,
    addHistoryEntry,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
    trashRecordIds,
    archivedCost,
    assertUniqueOwnership,
    recordExists,
    piEntryCount,
  };
}

test('repeated deletion after a cleaned Pi source is revived keeps all owned records and cost', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
    trashRecordIds,
    archivedCost,
    assertUniqueOwnership,
  } = fixture();
  try {
    capture('c1', baseTimestamp);
    putSource('p1', 'missing');
    drain();
    near(overview(), single, 'initial overview');
    near(lineSum(), single, 'initial line sum');

    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const firstLoom = rowByKey(trashRows(), 'session:a');
    assert.equal(firstLoom?.trashKind, 'loom');
    assert.equal(firstLoom?.requests, 1);
    near(costOf(firstLoom), single, 'first Loom snapshot');
    near(overview(), single, 'overview after first delete');
    near(lineSum(), single, 'line sum after first delete');

    capture('c2', millisecondsLater(2));
    putSource('p1', 'available');
    drain();
    near(overview(), 2 * single, 'overview after c2');
    near(lineSum(), 2 * single, 'line sum after c2');
    assert.equal(rowByKey(activeRows(), 'session:a')?.requests, 1);
    near(costOf(rowByKey(activeRows(), 'session:a')), single, 'active c2');

    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    const firstPi = rowByKey(trashRows(), 'source:p1');
    assert.equal(firstPi?.trashKind, 'pi');
    assert.equal(firstPi?.requests, 1);
    near(costOf(firstPi), single, 'first Pi row');
    assert.deepEqual(trashRecordIds('source:p1'), ['c2']);
    const firstArchived = archivedCost('source:p1');
    assert.ok(firstArchived);
    near(Number(firstArchived.summary.amount), single, 'first Pi archived cost');
    assert.equal(Number(firstArchived.summary.count), 1);
    assertUniqueOwnership();
    near(overview(), 2 * single, 'overview after Pi delete');
    near(lineSum(), 2 * single, 'line sum after Pi delete');

    capture('c3', millisecondsLater(4));
    drain();
    const revivedActive = rowByKey(activeRows(), 'session:a');
    assert.equal(revivedActive?.requests, 1);
    near(costOf(revivedActive), single, 'revived active c3');
    assert.equal(rowByKey(trashRows(), 'source:p1')?.requests, 1);
    near(
      costOf(rowByKey(trashRows(), 'source:p1')),
      single,
      'retained Pi row before repeat delete',
    );
    near(overview(), 3 * single, 'overview after revive');
    near(lineSum(), 3 * single, 'line sum after revive');

    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    const repeatedPi = rowByKey(trashRows(), 'source:p1');
    assert.equal(repeatedPi?.trashKind, 'pi');
    assert.equal(repeatedPi?.requests, 2, 'repeated Pi row must report both owned requests');
    near(costOf(repeatedPi), 2 * single, 'repeated Pi row must retain both owned costs');
    assert.deepEqual(trashRecordIds('source:p1').sort(), ['c2', 'c3']);
    const repeatedArchived = archivedCost('source:p1');
    assert.ok(repeatedArchived);
    near(Number(repeatedArchived.summary.amount), 2 * single, 'repeated archived cost');
    assert.equal(Number(repeatedArchived.summary.count), 2);
    assertUniqueOwnership();
    near(overview(), 3 * single, 'overview after repeat delete');
    near(lineSum(), 3 * single, 'line sum after repeat delete');
    assert.equal(rowByKey(trashRows(), 'session:a')?.trashKind, 'loom');
    near(costOf(rowByKey(trashRows(), 'session:a')), single, 'Loom row after repeat delete');

    const purged = storage.purgeTrashedSessions([{ sessionId: 'a', key: 'source:p1' }]);
    drain();
    assert.deepEqual(purged.purged, ['source:p1']);
    assert.equal(rowByKey(trashRows(), 'source:p1'), undefined);
    near(overview(), 3 * single, 'overview after purging repeated Pi row');
    near(costOf(rowByKey(trashRows(), 'session:a')), single, 'Loom row after Pi purge');
  } finally {
    storage.close();
  }
});

test('deleting a second Pi source does not duplicate Loom-covered ownership and restoring the first keeps costs', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    addHistoryEntry,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
    trashRecordIds,
    archivedCost,
    assertUniqueOwnership,
    recordExists,
  } = fixture();
  try {
    capture('r0', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    drain();
    near(overview(), 2 * single, 'initial overview');
    near(lineSum(), 2 * single, 'initial line sum');

    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const loom = rowByKey(trashRows(), 'session:a');
    assert.equal(loom?.trashKind, 'loom');
    assert.equal(loom?.requests, 1);
    near(costOf(loom), 2 * single, 'Loom snapshot');
    assert.equal(archivedCost('session:a')?.coverageKeys.length, 1);
    near(overview(), 2 * single, 'overview after Loom delete');
    near(lineSum(), 2 * single, 'line sum after Loom delete');

    capture('r1', millisecondsLater(2));
    drain();
    near(overview(), 3 * single, 'overview after r1');
    near(lineSum(), 3 * single, 'line sum after r1');
    assert.equal(rowByKey(activeRows(), 'session:a')?.requests, 1);
    near(costOf(rowByKey(activeRows(), 'session:a')), single, 'active r1');

    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    const p1 = rowByKey(trashRows(), 'source:p1');
    assert.equal(p1?.trashKind, 'pi');
    assert.equal(p1?.requests, 1);
    near(costOf(p1), single, 'p1 Pi row');
    assert.deepEqual(trashRecordIds('source:p1'), ['r1']);
    near(Number(archivedCost('source:p1')?.summary.amount), single, 'p1 archived cost');
    assertUniqueOwnership();
    near(overview(), 3 * single, 'overview after p1 delete');
    near(lineSum(), 3 * single, 'line sum after p1 delete');

    putSource('p2', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'session:a' }]);
    drain();
    const p2 = rowByKey(trashRows(), 'source:p2');
    assert.equal(p2?.trashKind, 'pi');
    assert.equal(p2?.requests, 0);
    near(costOf(p2), 0, 'p2 Pi row cost');
    assert.ok(
      !trashRecordIds('source:p2').includes('r1'),
      'p2 must not claim a record already owned by p1',
    );
    assertUniqueOwnership();
    near(overview(), 3 * single, 'overview after p2 delete');
    near(lineSum(), 3 * single, 'line sum after p2 delete');

    assert.equal(storage.restoreTrashedSession('source:p1'), true);
    drain();
    assert.equal(rowByKey(trashRows(), 'source:p1'), undefined);
    assert.ok(recordExists('r1'), 'restoring p1 must keep its owned record');
    const restoredActive = rowByKey(activeRows(), 'session:a');
    assert.ok(restoredActive, 'restored r1 should appear as an active session row');
    assert.equal(restoredActive?.requests, 1);
    near(costOf(restoredActive), single, 'restored active r1');
    near(costOf(rowByKey(trashRows(), 'session:a')), 2 * single, 'Loom row after restore');
    near(overview(), 3 * single, 'overview after p1 restore');
    near(lineSum(), 3 * single, 'line sum after p1 restore');

    const purged = storage.purgeTrashedSessions([{ sessionId: 'a', key: 'source:p2' }]);
    drain();
    assert.deepEqual(purged.purged, ['source:p2']);
    assert.equal(rowByKey(trashRows(), 'source:p2'), undefined);
    assert.ok(recordExists('r1'), 'purging p2 must not delete p1-owned r1');
    const activeAfterPurge = rowByKey(activeRows(), 'session:a');
    assert.ok(activeAfterPurge, 'r1 should stay active after p2 purge');
    near(costOf(activeAfterPurge), single, 'active r1 after p2 purge');
    near(overview(), 3 * single, 'overview after p2 purge');
    near(lineSum(), 3 * single, 'line sum after p2 purge');
  } finally {
    storage.close();
  }
});

test('Loom repeat deletion includes newly arrived uncovered Pi history in coverage and retained cost', () => {
  const {
    storage,
    drain,
    capture,
    addHistoryEntry,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
    trashRecordIds,
    archivedCost,
    recordExists,
    piEntryCount,
  } = fixture();
  try {
    capture('c1', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    drain();
    near(overview(), 2 * single, 'initial overview');
    near(lineSum(), 2 * single, 'initial line sum');

    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const firstLoom = rowByKey(trashRows(), 'session:a');
    assert.equal(firstLoom?.trashKind, 'loom');
    assert.equal(firstLoom?.requests, 1);
    near(costOf(firstLoom), 2 * single, 'first Loom snapshot');
    assert.deepEqual(archivedCost('session:a')?.coverageKeys.length, 1);
    near(overview(), 2 * single, 'overview after first delete');
    near(lineSum(), 2 * single, 'line sum after first delete');

    capture('c2', millisecondsLater(2));
    addHistoryEntry('p1', 'e2', millisecondsLater(3), 1, 2, 'e1');
    drain();
    near(overview(), 4 * single, 'overview after c2 and e2');
    near(lineSum(), 4 * single, 'line sum after c2 and e2');
    assert.equal(rowByKey(activeRows(), 'session:a')?.requests, 1);
    near(costOf(rowByKey(activeRows(), 'session:a')), 2 * single, 'active c2 and e2');
    near(costOf(rowByKey(trashRows(), 'session:a')), 2 * single, 'Loom row before repeat delete');

    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    const repeatedLoom = rowByKey(trashRows(), 'session:a');
    assert.equal(repeatedLoom?.trashKind, 'loom');
    assert.equal(repeatedLoom?.requests, 2);
    near(costOf(repeatedLoom), 4 * single, 'repeated Loom row must include e2');
    assert.deepEqual(trashRecordIds('session:a').sort(), ['c1', 'c2']);
    const archived = archivedCost('session:a');
    assert.ok(archived);
    near(Number(archived.summary.amount), 4 * single, 'repeated archived cost');
    assert.equal(Number(archived.summary.covered), 4);
    assert.equal(Number(archived.summary.count), 4);
    assert.equal(archived.coverageKeys.length, 2);
    near(overview(), 4 * single, 'overview after repeat deletion');
    near(lineSum(), 4 * single, 'line sum after repeat deletion');

    const purged = storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.deepEqual(purged.purged, ['session:a']);
    assert.equal(rowByKey(trashRows(), 'session:a'), undefined);
    assert.equal(activeRows().length, 0);
    assert.equal(trashRows().length, 0);
    near(lineSum(), 0, 'line sum after purge');
    near(overview(), 4 * single, 'overview after purge keeps archived cost');
    assert.equal(recordExists('c1'), false);
    assert.equal(recordExists('c2'), false);
    assert.equal(piEntryCount('p1'), 0);
  } finally {
    storage.close();
  }
});

test('missing Pi source with uncovered history keeps its active row visible and consistent with summary cost', () => {
  const {
    storage,
    drain,
    capture,
    addHistoryEntry,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
  } = fixture();
  try {
    capture('r0', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    drain();
    near(overview(), 2 * single, 'initial overview');
    near(lineSum(), 2 * single, 'initial line sum');

    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const loom = rowByKey(trashRows(), 'session:a');
    assert.equal(loom?.trashKind, 'loom');
    assert.equal(loom?.requests, 1);
    near(costOf(loom), 2 * single, 'Loom snapshot');
    near(overview(), 2 * single, 'overview after Loom delete');
    near(lineSum(), 2 * single, 'line sum after Loom delete');

    addHistoryEntry('p1', 'e2', millisecondsLater(3), 1, 2, 'e1');
    drain();
    near(overview(), 3 * single, 'overview after uncovered e2');
    near(lineSum(), 3 * single, 'line sum after uncovered e2');
    const active = rowByKey(activeRows(), 'session:a');
    assert.ok(active, 'active row with uncovered Pi history must remain visible');
    assert.equal(active?.requests, 0);
    near(costOf(active), single, 'active uncovered history cost');
    const archivedLoom = rowByKey(trashRows(), 'session:a');
    assert.equal(archivedLoom?.trashKind, 'loom');
    assert.equal(archivedLoom?.requests, 1);
    near(costOf(archivedLoom), 2 * single, 'Loom row cost');
    const legacy = storage.homeSessionPage(0, 20);
    const summary = storage.homeSummaryPage(0, 20);
    assert.equal(summary.total, legacy.total);
    assert.ok(legacy.rows.some((row) => row.sessionId === 'a'));
  } finally {
    storage.close();
  }
});

test('purging then deleting the same key again preserves the archived cost in the new Loom row', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    overview,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('r2', millisecondsLater(2));
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const loom = rowByKey(trashRows(), 'session:a');
    assert.equal(loom?.trashKind, 'loom');
    near(costOf(loom), 2 * single, 'new Loom row must include retained archived cost');
    near(overview(), 2 * single, 'overview after second delete');
    near(lineSum(), 2 * single, 'line sum after second delete');
    const archived = archivedCost('session:a');
    assert.ok(archived);
    near(Number(archived.summary.amount), 2 * single, 'archived cost after second delete');
  } finally {
    storage.close();
  }
});

test('restoring a Loom row with retained archived cost keeps the orphaned archived cost', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    overview,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'available');
    putSource('p2', 'missing');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const loom = rowByKey(trashRows(), 'session:a');
    assert.equal(loom?.trashKind, 'loom');
    assert.equal(loom?.requests, 0);
    near(costOf(loom), single, 'Loom row cost must match archived cost');
    near(overview(), single, 'overview after Loom delete');
    near(lineSum(), single, 'line sum after Loom delete');
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    near(overview(), single, 'overview after restore keeps archived cost');
    near(lineSum(), single, 'line sum after restore attributes the retained archived cost');
    const archived = archivedCost('session:a');
    assert.ok(archived);
    near(Number(archived.summary.amount), single, 'residual archived cost after restore');
  } finally {
    storage.close();
  }
});

test('restoring a Pi trash row attributes its retained archived cost to the active row', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    overview,
    activeRows,
    lineSum,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'source:p1' }]);
    drain();
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    const active = rowByKey(activeRows(), 'session:a');
    assert.ok(active, 'restored Pi row must be visible as an active row');
    near(costOf(active), single, 'active row must carry the retained archived cost');
    assert.equal(active?.requests, 0, 'restore must not invent request records');
    near(overview(), single, 'overview stays aligned with the active row');
    near(lineSum(), single, 'line sum matches overview after restore');
    const archived = archivedCost('session:a');
    assert.ok(archived, 'permanent archived cost is retained for deduplication');
    near(Number(archived.summary.amount), single, 'archived cost remains after restore');
  } finally {
    storage.close();
  }
});

test('restoring a Pi row with history keeps overview and active-row cost aligned', () => {
  const {
    storage,
    drain,
    capture,
    addHistoryEntry,
    putSource,
    overview,
    activeRows,
    lineSum,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    const active = rowByKey(activeRows(), 'session:a');
    assert.ok(active, 'restored Pi row must be visible as an active row');
    near(costOf(active), 2 * single, 'active row must include retained record and history cost');
    assert.equal(active?.requests, 0, 'restore must not invent request records');
    near(overview(), 2 * single, 'overview stays aligned with the active row');
    near(lineSum(), 2 * single, 'line sum matches overview after restore');
    const archived = archivedCost('session:a');
    assert.ok(archived, 'permanent archived cost is retained for deduplication');
    near(Number(archived.summary.amount), 2 * single, 'archived cost remains after restore');
  } finally {
    storage.close();
  }
});

test('legacy homeSessionPage does not list a Loom-trashed session as active', () => {
  const { storage, drain, capture, putSource } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'missing');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const legacy = storage.homeSessionPage(0, 20);
    const summary = storage.homeSummaryPage(0, 20);
    assert.equal(legacy.total, 0);
    assert.equal(legacy.rows.length, 0);
    assert.equal(summary.total, 0);
    assert.equal(summary.trashTotal, 1);
  } finally {
    storage.close();
  }
});

test('purging a Loom row does not double count Pi history when a Pi row owns all records', () => {
  const { storage, drain, capture, putSource, addHistoryEntry, overview, lineSum, near } =
    fixture();
  try {
    capture('c1', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    putSource('p2', 'missing');
    drain();
    near(overview(), 2 * single, 'initial overview');
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('c2', millisecondsLater(2));
    putSource('p2', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'session:a' }]);
    drain();
    near(overview(), 3 * single, 'overview before purging Loom row');
    storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), 3 * single, 'overview after purging Loom row');
    assert.ok(lineSum() <= 3 * single + 1e-9, 'line sum must not exceed overview');
  } finally {
    storage.close();
  }
});

test('repeated Pi deletion after purge merges the retained archived cost', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    overview,
    lineSum,
    trashRows,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('r2', millisecondsLater(2));
    drain();
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), 2 * single, 'overview after second Pi delete');
    near(lineSum(), 2 * single, 'line sum after second Pi delete');
    near(Number(archivedCost('session:a')?.summary.amount), 2 * single, 'merged archived cost');
    near(costOf(rowByKey(trashRows(), 'session:a')), 2 * single, 'merged trash row cost');
  } finally {
    storage.close();
  }
});

test('Pi deletion with a zero new snapshot keeps an orphan archived cost and restore', () => {
  const {
    storage,
    db,
    drain,
    capture,
    putSource,
    overview,
    lineSum,
    trashRows,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'missing');
    drain();
    const summary = {
      amount: single,
      covered: 1,
      count: 1,
      inputTokens: 1_000_000,
      outputTokens: 0,
      totalTokens: 1_000_000,
      cachedTokens: 0,
      pairedInputTokens: 1_000_000,
      inputCount: 1,
      outputCount: 1,
      totalCount: 1,
      cachedCount: 1,
      modelUsage: [],
    };
    db.prepare(
      "INSERT INTO deleted_session_costs(key,session_id,source_id,summary,deleted_at,coverage) VALUES('source:p1','a','p1',?,?,'[]')",
    ).run(JSON.stringify(summary), new Date().toISOString());
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    storage.putPiSource({
      id: 'p1',
      sessionId: 'a',
      path: '/p1',
      root: '/',
      identity: 'p1',
      status: 'available',
    });
    storage.putPiSource({
      id: 'p3',
      sessionId: 'a',
      path: '/p3',
      root: '/',
      identity: 'p3',
      status: 'missing',
    });
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    near(costOf(rowByKey(trashRows(), 'source:p1')), single, 'Pi row keeps archived cost');
    near(Number(archivedCost('source:p1')?.summary.amount), single, 'archived cost remains');
    near(overview(), 2 * single, 'overview after Pi delete');
    near(lineSum(), 2 * single, 'line sum after Pi delete');
    assert.equal(storage.restoreTrashedSession('source:p1'), true);
    drain();
    near(overview(), 2 * single, 'overview after restore');
    near(Number(archivedCost('source:p1')?.summary.amount), single, 'restore keeps residual cost');
  } finally {
    storage.close();
  }
});

test('renaming a colliding Pi trash row merges existing archived cost without a UNIQUE failure', () => {
  const { storage, drain, capture, addHistoryEntry, overview, lineSum } = fixture();
  const source = (id: string, status: 'available' | 'missing') =>
    storage.putPiSource({ id, sessionId: 'a', path: `/${id}`, root: '/', identity: id, status });
  try {
    capture('r1', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    source('p2', 'missing');
    drain();
    source('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    storage.purgeTrashedSessions([{ sessionId: 'a', key: 'source:p1' }]);
    drain();
    source('p2', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'session:a' }]);
    drain();
    capture('r2', millisecondsLater(2));
    drain();
    source('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    source('p2', 'missing');
    capture('r3', millisecondsLater(4));
    drain();
    assert.doesNotThrow(() =>
      storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'session:a' }]),
    );
    drain();
    assert.ok(overview() >= lineSum() - 1e-9, 'overview must cover the row sum after rename');
  } finally {
    storage.close();
  }
});

test('purging a Pi trash row that still references a live source keeps its history', () => {
  const { storage, db, drain, capture, putSource, addHistoryEntry, overview, piEntryCount, near } =
    fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    db.prepare("UPDATE pi_sources SET status='available', active_generation=0 WHERE id='p1'").run();
    db.prepare(
      "INSERT OR IGNORE INTO pi_generations (source_id, generation) VALUES ('p1', 0)",
    ).run();
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    db.prepare("UPDATE pi_sources SET status='available' WHERE id='p1'").run();
    drain();
    const before = overview();
    storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.equal(piEntryCount('p1'), 1);
    assert.equal(storage.listPiCostRecords('p1').length, 1);
    near(overview(), before, 'overview keeps live Pi history after purge');
  } finally {
    storage.close();
  }
});

test('restoring a legacy Loom row without record_ids does not double count its record', () => {
  const {
    storage,
    db,
    drain,
    capture,
    putSource,
    overview,
    activeRows,
    rowByKey,
    costOf,
    recordExists,
    near,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'missing');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    db.prepare("UPDATE session_trash SET record_ids=NULL WHERE key='session:a'").run();
    const before = overview();
    near(before, single, 'overview before restore');
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    assert.ok(recordExists('r1'));
    near(costOf(rowByKey(activeRows(), 'session:a')), single, 'restored record cost');
    near(overview(), before, 'overview after legacy restore');
  } finally {
    storage.close();
  }
});

test('repeated Pi deletion with the same trash row merges costs after a cleaned source rebind', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    overview,
    lineSum,
    trashRows,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), single, 'overview after first Pi delete');
    assert.equal(storage.rebindCleanedPiSource('p1', 'p1'), true);
    capture('r2', millisecondsLater(2));
    drain();
    near(overview(), 2 * single, 'overview after rebound record');
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), 2 * single, 'overview after repeated Pi delete');
    near(lineSum(), 2 * single, 'line sum after repeated Pi delete');
    near(costOf(rowByKey(trashRows(), 'session:a')), 2 * single, 'repeated row cost');
    near(Number(archivedCost('session:a')?.summary.amount), 2 * single, 'repeated archived cost');
  } finally {
    storage.close();
  }
});

test('repeated conflict Pi deletion with the same trash row keeps prior history coverage', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    addHistoryEntry,
    overview,
    lineSum,
    trashRows,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    putSource('p3', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    near(overview(), 2 * single, 'overview after first conflict delete');
    near(Number(archivedCost('source:p1')?.summary.amount), single, 'first conflict archived cost');
    assert.equal(archivedCost('source:p1')?.coverageKeys.length, 1);
    assert.equal(storage.rebindCleanedPiSource('p1', 'p1'), true);
    capture('r2', millisecondsLater(2));
    addHistoryEntry('p1', 'e2', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    putSource('p3', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    near(overview(), 4 * single, 'overview after repeated conflict delete');
    near(lineSum(), 4 * single, 'line sum after repeated conflict delete');
    near(costOf(rowByKey(trashRows(), 'source:p1')), 2 * single, 'repeated conflict row cost');
    near(
      Number(archivedCost('source:p1')?.summary.amount),
      2 * single,
      'repeated conflict archived cost',
    );
    assert.equal(archivedCost('source:p1')?.coverageKeys.length, 2);
  } finally {
    storage.close();
  }
});

test('restoring a Pi trash row keeps archived cost without double counting reimported history', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    addHistoryEntry,
    overview,
    lineSum,
    near,
    archivedCost,
    recordExists,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    near(overview(), 2 * single, 'overview after Pi delete');
    near(lineSum(), 2 * single, 'line sum after Pi delete');
    assert.ok(archivedCost('session:a'));
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    assert.ok(archivedCost('session:a'));
    near(overview(), 2 * single, 'overview immediately after restore');
    assert.equal(recordExists('r1'), false);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    const history = storage.listPiCostRecords('p1')[0] as { contentHash: string };
    storage.create({
      id: 'r1b',
      sessionId: 'a',
      createdAt: baseTimestamp,
      request: { messages: [{ role: 'user', content: 'r1b' }] },
      summary: {
        firstUser: 'r1b',
        model,
        source: 'pi-history',
        piHistory: {
          sourceId: 'p1',
          entryId: 'e1',
          contentHash: history.contentHash,
          entryHash: 'e1',
          captureFallback: false,
          reconstructed: true,
        },
      },
    });
    storage.complete('r1b', {
      status: 'complete',
      rawResponse: 'raw',
      response: { model, usage, messages: [{ role: 'assistant', content: 'reply' }] },
      summary: { responseModel: model, usage, complete: true },
    });
    drain();
    near(overview(), 2 * single, 'overview after sync reimports covered history');
    assert.equal(recordExists('r1b'), true);
    capture('r2', millisecondsLater(2));
    drain();
    near(overview(), 3 * single, 'overview after new capture');
  } finally {
    storage.close();
  }
});

test('repeated Pi deletion in an entries-only session does not recount archived history', () => {
  const {
    storage,
    drain,
    putSource,
    addHistoryEntry,
    overview,
    lineSum,
    trashRows,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    near(overview(), single, 'overview after first delete');
    assert.equal(storage.rebindCleanedPiSource('p1', 'p1'), true);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    drain();
    near(overview(), single, 'overview after history is reimported');
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    near(overview(), single, 'overview after second delete');
    near(lineSum(), single, 'line sum after second delete');
    near(costOf(rowByKey(trashRows(), 'session:a')), single, 'trash row cost');
    near(Number(archivedCost('session:a')?.summary.amount), single, 'archived cost');
  } finally {
    storage.close();
  }
});

test('Pi deletion does not remove records owned by another trash row', () => {
  const { storage, drain, capture, putSource, recordExists } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'missing');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('r2', millisecondsLater(1));
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    putSource('p2', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'session:a' }]);
    drain();
    assert.equal(recordExists('r2'), true);
    assert.equal(storage.restoreTrashedSession('source:p1'), true);
    drain();
    assert.equal(recordExists('r2'), true);
  } finally {
    storage.close();
  }
});

test('deleting an active row covered by a Loom snapshot removes the active row and matches overview', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    addHistoryEntry,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    putSource('p1', 'missing');
    drain();
    near(overview(), 2 * single, 'overview after initial capture and history');
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(costOf(rowByKey(trashRows(), 'session:a')), 2 * single, 'Loom snapshot cost');
    putSource('p1', 'available');
    capture('r2', millisecondsLater(1));
    drain();
    near(overview(), 3 * single, 'overview after r2');
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(costOf(rowByKey(trashRows(), 'source:p1')), single, 'captured Pi trash cost');
    near(costOf(rowByKey(trashRows(), 'session:a')), 2 * single, 'Loom snapshot stays intact');
    putSource('p2', 'missing');
    addHistoryEntry('p2', 'e2', millisecondsLater(2), 0, 1);
    drain();
    near(costOf(rowByKey(activeRows(), 'session:a')), single, 'active p2 history row cost');
    near(overview(), 4 * single, 'overview before final active delete');
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'session:a' }]);
    drain();
    assert.equal(rowByKey(activeRows(), 'session:a'), undefined);
    near(costOf(rowByKey(trashRows(), 'session:a')), 3 * single, 'Loom snapshot absorbs e2');
    near(costOf(rowByKey(trashRows(), 'source:p1')), single, 'captured Pi trash cost remains');
    near(lineSum(), overview(), 'line sum matches overview after active delete');
  } finally {
    storage.close();
  }
});

test('restored orphan archived cost stays attributed when a second Pi source enters conflict', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    overview,
    activeRows,
    lineSum,
    rowByKey,
    costOf,
    near,
  } = fixture();
  try {
    putSource('p1', 'available');
    capture('r1', baseTimestamp);
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    putSource('p2', 'available');
    drain();
    near(costOf(rowByKey(activeRows(), 'source:p1')), single, 'conflict row keeps archived cost');
    near(
      costOf(rowByKey(activeRows(), 'source:p2')),
      0,
      'second conflict row has no archived cost',
    );
    near(overview(), single, 'overview keeps archived cost');
    near(lineSum(), overview(), 'line sum matches overview in conflict state');
  } finally {
    storage.close();
  }
});

test('deleting an active Pi row with a conflicting archived key does not create a ghost cost row', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
    archivedCost,
  } = fixture();
  try {
    capture('r1', baseTimestamp);
    putSource('p1', 'missing');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('r2', millisecondsLater(2));
    putSource('p1', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    putSource('p2', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'session:a' }]);
    drain();
    near(overview(), 2 * single, 'overview after deleting p2 row');
    near(costOf(rowByKey(trashRows(), 'source:p2')), 0, 'no ghost cost on p2 trash row');
    assert.equal(archivedCost('source:p2'), undefined);
    near(lineSum(), overview(), 'line sum matches overview after deleting p2 row');
    assert.equal(storage.restoreTrashedSession('source:p1'), true);
    drain();
    near(costOf(rowByKey(activeRows(), 'session:a')), 2 * single, 'restored active row cost');
    near(costOf(rowByKey(trashRows(), 'source:p2')), 0, 'p2 trash row stays costless');
    near(lineSum(), overview(), 'line sum matches overview after restoring p1');
  } finally {
    storage.close();
  }
});

test('deleting an orphan-attributed conflict source row does not double count the archived cost', () => {
  const {
    storage,
    drain,
    capture,
    putSource,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
  } = fixture();
  try {
    putSource('p1', 'available');
    capture('r1', baseTimestamp);
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    putSource('p2', 'available');
    drain();
    near(costOf(rowByKey(activeRows(), 'source:p1')), single, 'conflict row carries orphan cost');
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    near(costOf(rowByKey(activeRows(), 'session:a')), single, 'active row keeps orphan cost');
    near(costOf(rowByKey(trashRows(), 'source:p1')), 0, 'deleted conflict row has no ghost cost');
    near(overview(), single, 'overview stays unchanged');
    near(lineSum(), overview(), 'line sum matches overview after deleting attributed row');
  } finally {
    storage.close();
  }
});

test('restoring one source after deleting both history conflict sources attributes the archived cost', () => {
  const {
    storage,
    drain,
    addHistoryEntry,
    putSource,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
  } = fixture();
  try {
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    addHistoryEntry('p2', 'e2', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    putSource('p2', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'source:p2' }]);
    drain();
    assert.equal(storage.restoreTrashedSession('source:p1'), true);
    drain();
    near(
      costOf(rowByKey(activeRows(), 'session:a')),
      single,
      'restored active row gets orphan cost',
    );
    near(costOf(rowByKey(trashRows(), 'session:a')), single, 'remaining trash row keeps its cost');
    near(overview(), 2 * single, 'overview stays unchanged');
    near(lineSum(), overview(), 'line sum matches overview after restoring p1 only');
  } finally {
    storage.close();
  }
});

test('restored conflict source keeps archived history attributed alongside new live history', () => {
  const {
    storage,
    drain,
    addHistoryEntry,
    putSource,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
  } = fixture();
  try {
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    addHistoryEntry('p2', 'e2', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    putSource('p2', 'available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'source:p1' }]);
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'source:p2' }]);
    drain();
    assert.equal(storage.restoreTrashedSession('source:p1'), true);
    drain();
    addHistoryEntry('p1', 'e3', baseTimestamp, 0, 1);
    drain();
    near(
      costOf(rowByKey(activeRows(), 'session:a')),
      2 * single,
      'active row keeps live and archived cost',
    );
    near(costOf(rowByKey(trashRows(), 'session:a')), single, 'remaining trash row keeps its cost');
    near(overview(), 3 * single, 'overview includes live e3 and both archived costs');
    near(lineSum(), overview(), 'line sum matches overview after new live history');
  } finally {
    storage.close();
  }
});

test('restoring a Loom trash row does not double-count history reconciled with its restored capture', () => {
  const { storage, drain, putSource, overview, activeRows, trashRows, lineSum, near } = fixture();
  try {
    // Capture r1 and matching Pi history h1 (same responseId + usage) -> reconciled total = 1 * single
    storage.create({
      id: 'r1',
      sessionId: 'a',
      createdAt: baseTimestamp,
      request: { messages: [{ role: 'user', content: 'r1' }] },
      summary: { firstUser: 'r1', model },
    });
    storage.complete('r1', {
      status: 'complete',
      rawResponse: 'raw',
      response: { model, usage, messages: [{ role: 'assistant', content: 'reply' }] },
      summary: { responseModel: model, responseId: 'resp-h1', usage, complete: true },
    });
    putSource('p1', 'available');
    storage.commitPiBatch({
      sourceId: 'p1',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [
        {
          id: 'h1',
          parentId: null,
          type: 'message',
          timestamp: '2026-11-01T00:00:01Z',
          offset: 0,
          raw: {
            type: 'message',
            message: {
              ...raw.message,
              responseId: 'resp-h1',
            },
          },
        },
      ],
    });
    putSource('p1', 'missing');
    drain();
    near(overview(), single, 'initial reconciled overview');

    // Delete Loom row -> archived cost covers h1 and owns r1
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), single, 'overview after Loom delete');

    // p1 comes back with a new reply h2, then p1 is deleted (retaining pi_entries)
    putSource('p1', 'available');
    storage.commitPiBatch({
      sourceId: 'p1',
      generation: 0,
      expectedOffset: 1,
      offset: 2,
      entries: [
        {
          id: 'h2',
          parentId: 'h1',
          type: 'message',
          timestamp: '2026-11-01T00:00:05Z',
          offset: 1,
          raw,
        },
      ],
    });
    drain();
    near(overview(), 2 * single, 'overview after h2');

    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }], {
      archivedPiFiles: {
        p1: {
          archiveName: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d.jsonl.gz',
          sha256: 'a'.repeat(64),
          originalBytes: 128,
          compressedBytes: 64,
        },
      },
    });
    drain();
    near(overview(), 2 * single, 'overview after p1 delete');

    // Restore Loom row -> r1 becomes active; h1 reconciled with r1 must NOT be transferred onto source:p1
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    near(overview(), 2 * single, 'overview must stay 2 * single after Loom restore');
    near(lineSum(), 2 * single, 'line sum must stay 2 * single after Loom restore');
    assert.equal(activeRows().length, 1);
    assert.equal(trashRows().length, 1);
  } finally {
    storage.close();
  }
});

test('plain Pi delete restored after file identity change does not double-count on rescan', () => {
  const { storage, drain, addHistoryEntry, putSource, overview, activeRows, lineSum, near } =
    fixture();
  try {
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    putSource('p1', 'available');
    drain();
    near(overview(), single, 'initial overview');

    // Plain delete (no archivedPiFiles) clears pi_entries and records deleted_session_costs
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), single, 'overview after plain Pi delete');

    // Restore with a different file identity (simulating file rewrite / inode change)
    assert.equal(storage.restoreTrashedSession('session:a', 'different-identity'), true);
    // Rescan discovers the rewritten file under a new source id p2 with the same reply
    addHistoryEntry('p2', 'e1', baseTimestamp, 0, 1);
    putSource('p2', 'available');
    drain();

    near(overview(), single, 'overview must stay single-counted after identity-changing restore');
    near(lineSum(), single, 'line sum must stay single-counted');
    assert.equal(activeRows().length, 1);
  } finally {
    storage.close();
  }
});

test('archive delete and restore with mixed pi_entries and pi-history records subtracts both on rescan', () => {
  const { storage, drain, putSource, overview, lineSum, near } = fixture();
  try {
    // Source p1 has e1 in pi_entries AND e2 already imported as a pi-history record
    putSource('p1', 'available');
    storage.commitPiBatch({
      sourceId: 'p1',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [
        {
          id: 'e1',
          parentId: null,
          type: 'message',
          timestamp: baseTimestamp,
          offset: 0,
          raw,
        },
      ],
    });
    storage.create({
      id: 'hist-e2',
      sessionId: 'a',
      createdAt: '2026-11-01T00:00:02Z',
      request: { messages: [{ role: 'user', content: 'e2' }] },
      summary: {
        firstUser: 'e2',
        model,
        source: 'pi-history',
        piHistory: {
          sourceId: 'p1',
          entryId: 'e2',
          contentHash: 'hash-e2',
          entryHash: 'e2',
          captureFallback: false,
          reconstructed: true,
        },
      },
    });
    storage.complete('hist-e2', {
      status: 'complete',
      rawResponse: 'raw',
      response: { model, usage, messages: [{ role: 'assistant', content: 'reply2' }] },
      summary: { responseModel: model, usage, complete: true },
    });
    drain();
    near(overview(), 2 * single, 'initial mixed pi_entries + pi-history overview');

    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }], {
      archivedPiFiles: {
        p1: {
          archiveName: '11111111-2222-4333-8444-555555555555.jsonl.gz',
          sha256: 'b'.repeat(64),
          originalBytes: 256,
          compressedBytes: 128,
        },
      },
    });
    drain();
    near(overview(), 2 * single, 'overview after archive delete');

    assert.equal(storage.restoreTrashedSession('session:a', 'new-inode'), true);
    // Rescan recreates both e1 and e2 under a new source id p2
    putSource('p2', 'available');
    storage.commitPiBatch({
      sourceId: 'p2',
      generation: 0,
      expectedOffset: 0,
      offset: 2,
      entries: [
        {
          id: 'e1',
          parentId: null,
          type: 'message',
          timestamp: baseTimestamp,
          offset: 0,
          raw,
        },
        {
          id: 'e2',
          parentId: 'e1',
          type: 'message',
          timestamp: '2026-11-01T00:00:02Z',
          offset: 1,
          raw,
        },
      ],
    });
    drain();
    near(overview(), 2 * single, 'overview after rescan must not double-count pi_entries');
    near(lineSum(), 2 * single, 'line sum after rescan must match overview');
  } finally {
    storage.close();
  }
});
