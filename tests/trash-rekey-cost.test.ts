import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

const single = 0.15;
const model = 'workbuddy/deepseek-v4.1-flash';
const usage = {
  prompt_tokens: 1_000_000,
  completion_tokens: 0,
  prompt_tokens_details: { cached_tokens: 0 },
};
const rawMessage = {
  type: 'message',
  message: {
    role: 'assistant',
    model,
    usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
  },
};

function fixture() {
  const storage = new Storage(':memory:');
  const db = (storage as unknown as { db: DatabaseSync }).db;
  // Pin to a future UTC 16:00 (00:00 UTC+8) anchor so timestamps stay strictly after Date.now()
  // and always fall in DeepSeek's off-peak window (single = 0.15) regardless of wall-clock time.
  let clock = Date.parse(
    `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T16:00:00.000Z`,
  );
  const nextTimestamp = () => {
    clock += 60_000;
    return new Date(clock).toISOString();
  };
  const drain = () => {
    for (let i = 0; i < 200; i++) if (!storage.refreshHomeCache(20).pending) return;
    assert.fail('home cache did not drain');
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
  const capture = (id: string) => {
    storage.create({
      id,
      sessionId: 'a',
      createdAt: nextTimestamp(),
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
  const history = (
    sourceId: string,
    id: string,
    offset: number,
    parentId: string | null = null,
  ) => {
    storage.commitPiBatch({
      sourceId,
      generation: 0,
      expectedOffset: offset,
      offset: offset + 1,
      entries: [
        {
          id,
          parentId,
          type: 'message',
          timestamp: nextTimestamp(),
          offset,
          raw: rawMessage,
        },
      ],
    });
  };
  const overview = () =>
    storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
  const activeRows = () => storage.homeSummaryPage(0, 50).rows;
  const trashRows = () => storage.homeSummaryPage(0, 50, 'updated', 'desc', '', 'trash').rows;
  const lineSum = () =>
    [...activeRows(), ...trashRows()].reduce((sum, row) => sum + Number(row.cost?.amount ?? 0), 0);
  const rowByKey = (rows: ReturnType<typeof activeRows>, key: string) =>
    rows.find((row) => row.key === key);
  const costOf = (row: ReturnType<typeof activeRows>[number] | undefined) =>
    Number(row?.cost?.amount ?? Number.NaN);
  const near = (actual: number, expected: number, label: string) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} != ${expected}`);
  return {
    storage,
    db,
    drain,
    putSource,
    capture,
    history,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
  };
}

test('orphan conflict-source archived cost stays attributed after a non-conflict re-delete', () => {
  const {
    storage,
    drain,
    putSource,
    capture,
    history,
    overview,
    activeRows,
    trashRows,
    lineSum,
    rowByKey,
    costOf,
    near,
  } = fixture();
  try {
    putSource('p1', 'missing');
    putSource('p2', 'available');
    capture('r1');
    history('p2', 'e1', 0);
    drain();
    near(overview(), 2 * single, 'initial overview');
    near(lineSum(), 2 * single, 'initial line sum');

    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'source:p2' }]);
    drain();
    const conflictRow = rowByKey(trashRows(), 'source:p2');
    assert.equal(conflictRow?.trashKind, 'pi');
    assert.equal(conflictRow?.sourceId, 'p2');
    near(costOf(conflictRow), single, 'conflict row snapshot');
    near(overview(), 2 * single, 'overview after conflict delete');
    near(lineSum(), 2 * single, 'line sum after conflict delete');

    assert.equal(storage.restoreTrashedSession('source:p2'), true);
    drain();
    near(overview(), 2 * single, 'overview after conflict restore');
    near(lineSum(), 2 * single, 'line sum after conflict restore');

    history('p2', 'e2', 0);
    drain();
    near(overview(), 3 * single, 'overview after new history on revived source');
    near(lineSum(), 3 * single, 'line sum after new history on revived source');

    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p2', key: 'session:a' }]);
    drain();
    near(overview(), 3 * single, 'overview after non-conflict re-delete');
    near(lineSum(), 3 * single, 'line sum after non-conflict re-delete');
    const rekeyedRow = rowByKey(trashRows(), 'session:a');
    assert.equal(rekeyedRow?.trashKind, 'pi');
    assert.equal(rekeyedRow?.sourceId, 'p2');
    near(costOf(rekeyedRow), 3 * single, 're-deleted row keeps orphaned conflict-source cost');
    near(
      activeRows().reduce((sum, row) => sum + Number(row.cost?.amount ?? 0), 0),
      0,
      'active rows do not absorb the archived cost',
    );
  } finally {
    storage.close();
  }
});

test('residual archived cost after restore stays attributed when a later delete switches keys', () => {
  const {
    storage,
    drain,
    putSource,
    capture,
    history,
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
    history('p1', 'h1', 0);
    capture('r1');
    drain();
    near(overview(), 2 * single, 'initial overview');
    near(lineSum(), 2 * single, 'initial line sum');

    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), 2 * single, 'overview after first Pi delete');
    near(lineSum(), 2 * single, 'line sum after first Pi delete');

    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    near(overview(), 2 * single, 'overview after first restore');
    near(lineSum(), 2 * single, 'line sum after first restore');

    history('p1', 'h2', 0);
    putSource('p1', 'missing');
    drain();
    near(overview(), 3 * single, 'overview after h2');
    near(lineSum(), 3 * single, 'line sum after h2');

    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), 3 * single, 'overview after Loom delete');
    near(lineSum(), 3 * single, 'line sum after Loom delete');

    putSource('p1', 'available');
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    near(overview(), 3 * single, 'overview after Loom restore');
    near(lineSum(), 3 * single, 'line sum after Loom restore');
    near(costOf(rowByKey(activeRows(), 'session:a')), 3 * single, 'active row after Loom restore');

    history('p1', 'h3', 1, 'h2');
    drain();
    near(overview(), 4 * single, 'overview after h3');
    near(lineSum(), 4 * single, 'line sum after h3');

    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), 4 * single, 'overview after key-switching delete');
    near(lineSum(), 4 * single, 'line sum after key-switching delete');
    const rekeyedRow = rowByKey(trashRows(), 'source:p1');
    assert.equal(rekeyedRow?.trashKind, 'pi');
    assert.equal(rekeyedRow?.sourceId, 'p1');
    near(costOf(rekeyedRow), 4 * single, 're-deleted row keeps the restored residual cost');
    assert.equal(rowByKey(trashRows(), 'session:a'), undefined);
  } finally {
    storage.close();
  }
});
