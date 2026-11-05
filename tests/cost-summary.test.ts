import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileSessionRecords, sumSessionCosts } from '../src/cost-summary.ts';

test('session totals merge only unambiguous replies and preserve unknown cost coverage', () => {
  const history = [
    { responseId: 'x', cost: { amount: 1 } },
    { responseId: 'y', cost: { amount: 2 } },
    { responseId: 'missing' },
  ];
  const actual = [{ responseId: 'x' }, { responseId: 'y', cost: { amount: 3 } }];
  assert.deepEqual(sumSessionCosts(history, actual), { amount: 4, covered: 2, count: 3 });
  assert.deepEqual(
    sumSessionCosts(
      [
        { responseId: 'x', cost: { amount: 1 } },
        { responseId: 'x', cost: { amount: 2 } },
      ],
      [{ responseId: 'x', cost: { amount: 3 } }],
    ),
    { amount: 6, covered: 3, count: 3 },
  );
});
test('paired records retain clone identity and prefer the captured cost', () => {
  const history = [
    {
      responseId: 'x',
      id: 'history',
      contentHash: 'hash',
      usage: { prompt_tokens: 10 },
      cost: { amount: 1 },
    },
  ];
  const actual = [{ responseId: 'x', cost: { amount: 2 } }];
  assert.deepEqual(reconcileSessionRecords(history, actual), [
    { ...history[0], cost: { amount: 2 } },
  ]);
});

test('legacy fallback matches branch time and complete token usage', () => {
  const usage = { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 80 };
  const history = [
    { historyParentId: 'a', createdAt: '2026-01-02T00:00:00Z', usage, cost: { amount: 1 } },
  ];
  const actual = [{ branchId: 'a', complete: true, createdAt: '2026-01-01T00:00:00Z', usage }];
  assert.deepEqual(sumSessionCosts(history, actual), { amount: 1, covered: 1, count: 1 });
});
