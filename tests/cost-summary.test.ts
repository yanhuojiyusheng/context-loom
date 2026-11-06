import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelUsageByDay, reconcileSessionRecords, sumSessionCosts } from '../src/cost-summary.ts';

test('model usage groups by UTC date and retains missing-data coverage', () => {
  assert.deepEqual(
    modelUsageByDay([
      {
        createdAt: '2026-01-01T23:30:00-02:00',
        model: 'model-a',
        usage: { prompt_tokens: 10, completion_tokens: 3 },
        cost: { amount: 0.25 },
      },
      {
        createdAt: '2026-01-02T01:45:00Z',
        model: 'model-a',
        usage: { prompt_tokens: 4 },
        cost: null,
      },
      {
        createdAt: '2026-01-02T03:00:00Z',
        usage: { prompt_tokens: 5, completion_tokens: 1 },
        cost: { amount: 0 },
      },
      { createdAt: 'bad', model: 'model-a', usage: { prompt_tokens: 9, completion_tokens: 1 } },
    ]),
    [
      {
        day: '2026-01-02',
        model: 'model-a',
        tokens: 13,
        tokenCount: 1,
        amount: 0.25,
        costCount: 1,
        count: 2,
      },
      {
        day: '2026-01-02',
        model: '未知模型',
        tokens: 6,
        tokenCount: 1,
        amount: 0,
        costCount: 1,
        count: 1,
      },
    ],
  );
});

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

test('matched history with missing usage keeps captured usage', () => {
  const usage = { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 80 };
  const records = reconcileSessionRecords(
    [{ responseId: 'x', usage: {} }],
    [{ responseId: 'x', usage }],
  );
  assert.equal(records.length, 1);
  assert.deepEqual(records[0]?.usage, usage);
});

test('legacy fallback matches branch time and complete token usage', () => {
  const usage = { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 80 };
  const history = [
    { historyParentId: 'a', createdAt: '2026-01-02T00:00:00Z', usage, cost: { amount: 1 } },
  ];
  const actual = [{ branchId: 'a', complete: true, createdAt: '2026-01-01T00:00:00Z', usage }];
  assert.deepEqual(sumSessionCosts(history, actual), { amount: 1, covered: 1, count: 1 });
});
