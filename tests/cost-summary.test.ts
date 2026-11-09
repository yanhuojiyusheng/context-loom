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

test('model usage merges provider prefixes and priced aliases', () => {
  const rows = modelUsageByDay([
    { createdAt: '2026-01-01T01:00:00Z', model: 'codex/gpt-6.1-terra' },
    { createdAt: '2026-01-01T02:00:00Z', model: 'gpt-6.1-terra' },
    {
      createdAt: '2026-01-01T03:00:00Z',
      model: 'group/sol',
      cost: { model: 'gpt-6.1-terra' },
    },
    {
      createdAt: '2026-01-01T04:00:00Z',
      model: 'group/sol',
      responseModel: 'gpt-6.1-terra',
    },
    { createdAt: '2026-01-01T05:00:00Z', model: 'deepseek/deepseek-v4.1-flash-1017' },
    { createdAt: '2026-01-01T06:00:00Z', model: 'deepseek-flash' },
    { createdAt: '2026-01-01T07:00:00Z', model: 'workbuddy/deepseek-v4.1-flash' },
    { createdAt: '2026-01-01T08:00:00Z', model: 'codex/gpt-6.1-sol' },
    { createdAt: '2026-01-01T09:00:00Z', model: 'custom-route/foo' },
  ]);
  assert.deepEqual(
    rows.map((row) => [row.model, row.count]),
    [
      ['custom-route/foo', 1],
      ['deepseek-flash', 3],
      ['gpt-6.1-sol', 1],
      ['gpt-6.1-terra', 4],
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

test('partial history usage never replaces a fuller captured usage', () => {
  const captured = { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 80 };
  const records = reconcileSessionRecords(
    [{ responseId: 'x', usage: { prompt_tokens: 100 } }],
    [{ responseId: 'x', usage: captured }],
  );
  assert.equal(records.length, 1);
  const usage = records[0]?.usage as Record<string, unknown>;
  assert.deepEqual(
    { ...usage, ...(usage.prompt_tokens_details ?? {}) },
    { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 80 },
  );
});

test('captured and history usage fill each other without overwriting known fields', () => {
  const records = reconcileSessionRecords(
    [{ responseId: 'x', usage: { prompt_tokens: 100, cached_tokens: 40 } }],
    [{ responseId: 'x', usage: { prompt_tokens: 999, completion_tokens: 10 } }],
  );
  assert.equal(records.length, 1);
  const usage = records[0]?.usage as Record<string, unknown>;
  assert.equal(usage.prompt_tokens, 999);
  assert.equal(usage.completion_tokens, 10);
  assert.equal(usage.cached_tokens, 40);
});

test('captured priced model wins over an unpriced routing alias from history', () => {
  const records = reconcileSessionRecords(
    [{ responseId: 'x', model: 'group/sol', cost: null }],
    [{ responseId: 'x', model: 'codex/gpt-6.1-terra' }],
  );
  assert.equal(records[0]?.model, 'codex/gpt-6.1-terra');
  const bothKnown = reconcileSessionRecords(
    [{ responseId: 'y', model: 'deepseek-flash' }],
    [{ responseId: 'y', model: 'codex/gpt-4.1' }],
  );
  // 费用快照是按捕获响应算的，模型归属不能与金额来源相反。
  assert.equal(bothKnown[0]?.model, 'codex/gpt-4.1');
  const unknown = reconcileSessionRecords(
    [{ responseId: 'z', model: 'group/sol' }],
    [{ responseId: 'z' }],
  );
  assert.equal(unknown[0]?.model, 'group/sol');
});

test('history cost snapshot keeps the model its amount was priced with', () => {
  const records = reconcileSessionRecords(
    [{ responseId: 'x', model: 'deepseek-flash', cost: { amount: 3 } }],
    [{ responseId: 'x', model: 'codex/gpt-6.1-terra' }],
  );
  assert.equal(records.length, 1);
  assert.deepEqual(records[0]?.cost, { amount: 3 });
  assert.equal(records[0]?.model, 'deepseek-flash');
});
