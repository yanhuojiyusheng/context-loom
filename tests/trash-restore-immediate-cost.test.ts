import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

const SINGLE_COST = 0.15;
const MODEL = 'workbuddy/deepseek-v4.1-flash';
const USAGE = {
  prompt_tokens: 1_000_000,
  completion_tokens: 0,
  prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
};

function activeRow(storage: Storage) {
  return storage.homeSummaryPage(0, 20).rows.find((row) => row.sessionId === 'a');
}

function assertSingleCost(row: ReturnType<typeof activeRow>, label: string) {
  assert.ok(row, `${label}: active row missing`);
  assert.equal(row.cost?.amount, SINGLE_COST, `${label}: cost amount`);
  assert.equal(row.cost?.covered, 1, `${label}: cost covered`);
  assert.equal(row.cost?.count, 1, `${label}: cost count`);
}

test('restoring a Loom trash row immediately shows a single cost without a stale double-count window', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({
      id: 'r1',
      sessionId: 'a',
      createdAt: '2026-11-01T00:00:00Z',
      request: { messages: [{ role: 'user', content: 'hello' }] },
      summary: { firstUser: 'hello', model: 'route' },
    });
    storage.complete('r1', {
      status: 'complete',
      rawResponse: 'raw',
      response: {
        model: MODEL,
        usage: USAGE,
        messages: [{ role: 'assistant', content: 'reply' }],
      },
      summary: { responseModel: MODEL, usage: USAGE, complete: true },
    });
    storage.refreshHomeCache(10);
    assertSingleCost(activeRow(storage), 'before Loom delete');
    assert.equal(
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0),
      SINGLE_COST,
    );

    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    const trashed = storage
      .homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash')
      .rows.find((row) => row.key === 'session:a');
    assert.ok(trashed, 'Loom trash row missing');
    assert.equal(trashed.cost?.amount, SINGLE_COST);
    assert.equal(trashed.cost?.covered, 1);
    assert.equal(trashed.cost?.count, 1);

    assert.equal(storage.restoreTrashedSession('session:a'), true);
    const immediate = activeRow(storage);
    assert.ok(immediate, 'restored active row missing');
    assert.equal(
      immediate.cost?.amount,
      SINGLE_COST,
      `restored row cost expected ${SINGLE_COST} got ${immediate.cost?.amount}/covered ${immediate.cost?.covered}`,
    );
    assert.equal(immediate.cost?.covered, 1, 'restored row cost covered');
    assert.equal(immediate.cost?.count, 1, 'restored row cost count');
    assert.equal(
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0),
      SINGLE_COST,
    );

    storage.refreshHomeCache(10);
    assertSingleCost(activeRow(storage), 'after refreshHomeCache');
    assert.equal(
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0),
      SINGLE_COST,
    );
  } finally {
    storage.close();
  }
});
