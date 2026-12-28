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
    archivedCost,
  };
}

test('Loom repeat deletion preserves archived cost whose backing records and Pi history were cleaned', () => {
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
    archivedCost,
  } = fixture();
  try {
    capture('c1', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    drain();
    near(overview(), 2 * single, 'initial overview');

    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(costOf(rowByKey(trashRows(), 'session:a')), 2 * single, 'first Loom snapshot');
    assert.equal(archivedCost('session:a')?.coverageKeys.length, 1);

    // The missing Pi source cleanup removes its records and Pi history while the Loom trash
    // snapshot keeps the archived cost that can no longer be reconstructed.
    assert.equal(storage.cleanupMissingPiSource('p1', 'p1', 0), true);
    drain();
    near(overview(), 2 * single, 'overview after cleanup preserves archived cost');
    near(costOf(rowByKey(trashRows(), 'session:a')), 2 * single, 'Loom row after cleanup');

    capture('c2', millisecondsLater(2));
    // No available Pi source remains, so deleting the active row takes the Loom repeat path.
    putSource('p1', 'missing');
    drain();
    near(overview(), 3 * single, 'overview after new capture');
    const active = rowByKey(activeRows(), 'session:a');
    assert.ok(active, 'active row with new capture');
    near(costOf(active), single, 'active row carries only the new capture');

    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const repeated = rowByKey(trashRows(), 'session:a');
    assert.equal(repeated?.trashKind, 'loom');
    near(costOf(repeated), 3 * single, 'repeated Loom row keeps archived cost plus new capture');
    near(overview(), 3 * single, 'overview after repeat delete');
    near(lineSum(), 3 * single, 'line sum after repeat delete');
    const archived = archivedCost('session:a');
    assert.ok(archived);
    near(Number(archived.summary.amount), 3 * single, 'archived summary after repeat delete');
    assert.equal(Number(archived.summary.count), 3);
    assert.equal(archived.coverageKeys.length, 1);
  } finally {
    storage.close();
  }
});

test('Loom repeat deletion merges only new records and does not double count existing archived records or history', () => {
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
    archivedCost,
  } = fixture();
  try {
    capture('c1', baseTimestamp);
    addHistoryEntry('p1', 'e1', baseTimestamp, 0, 1);
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(costOf(rowByKey(trashRows(), 'session:a')), 2 * single, 'first Loom snapshot');
    assert.equal(archivedCost('session:a')?.coverageKeys.length, 1);

    capture('c2', millisecondsLater(2));
    drain();
    near(overview(), 3 * single, 'overview before repeat delete');
    near(costOf(rowByKey(activeRows(), 'session:a')), single, 'active row new capture');

    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const repeated = rowByKey(trashRows(), 'session:a');
    assert.equal(repeated?.trashKind, 'loom');
    near(
      costOf(repeated),
      3 * single,
      'repeated Loom row counts old snapshot and new capture once',
    );
    near(overview(), 3 * single, 'overview after repeat delete');
    near(lineSum(), 3 * single, 'line sum after repeat delete');
    const archived = archivedCost('session:a');
    assert.ok(archived);
    near(Number(archived.summary.amount), 3 * single, 'archived summary after repeat delete');
    assert.equal(Number(archived.summary.covered), 3);
    assert.equal(Number(archived.summary.count), 3);
    assert.equal(archived.coverageKeys.length, 1);
  } finally {
    storage.close();
  }
});
