import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  modelLabel,
  modelUsageByDay,
  providerLabel,
  reconcileSessionRecords,
  reconcileSessionRecordsWithUnmatched,
  sumSessionCosts,
} from '../src/cost-summary.ts';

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
        provider: 'Unknown provider',
        model: 'model-a',
        tokens: 13,
        tokenCount: 1,
        amount: 0.25,
        costCount: 1,
        count: 2,
      },
      {
        day: '2026-01-02',
        provider: 'Unknown provider',
        model: 'Unknown model',
        tokens: 6,
        tokenCount: 1,
        amount: 0,
        costCount: 1,
        count: 1,
      },
    ],
  );
});

test('model usage splits provider prefixes from model names while resolving router aliases', () => {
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
    {
      createdAt: '2026-01-01T07:30:00Z',
      provider: 'magpie',
      model: 'opendesign/deepseek-v4.1-flash-eco',
      cost: { provider: 'deepseek', model: 'deepseek-flash', amount: 0.2 },
    },
    { createdAt: '2026-01-01T08:00:00Z', model: 'codex/gpt-6.1-sol' },
    { createdAt: '2026-01-01T09:00:00Z', model: 'custom-route/foo' },
  ]);
  assert.deepEqual(
    rows.map((row) => [row.provider, row.model, row.count]),
    [
      ['codex', 'gpt-6.1-sol', 1],
      ['codex', 'gpt-6.1-terra', 1],
      ['custom-route', 'foo', 1],
      ['deepseek', 'deepseek-flash', 1],
      ['deepseek', 'deepseek-v4.1-flash-1017', 1],
      ['openai', 'gpt-6.1-terra', 3],
      ['opendesign', 'deepseek-v4.1-flash-eco', 1],
      ['workbuddy', 'deepseek-v4.1-flash', 1],
    ],
  );
});

test('group/* is treated as a routing group rather than a provider, and 3-layer names resolve cleanly', () => {
  assert.equal(providerLabel({ model: 'group/sol', responseModel: 'gpt-6.1-terra' }), 'openai');
  assert.equal(modelLabel({ model: 'group/sol', responseModel: 'gpt-6.1-terra' }), 'gpt-6.1-terra');
  assert.equal(
    providerLabel({
      provider: 'magpie',
      model: 'group/sol',
      responseModel: 'opendesign/deepseek-v4.1-flash-eco',
    }),
    'opendesign',
  );
  assert.equal(
    modelLabel({
      provider: 'magpie',
      model: 'group/sol',
      responseModel: 'opendesign/deepseek-v4.1-flash-eco',
    }),
    'deepseek-v4.1-flash-eco',
  );
  assert.equal(
    providerLabel({
      provider: 'magpie',
      model: 'group/sol',
      responseModel: 'gpt-6.1-terra',
      cost: { provider: 'openai', model: 'gpt-6.1-terra' },
    }),
    'openai',
  );
  assert.equal(providerLabel({ model: 'group/sol' }), 'Unknown provider');
  assert.equal(modelLabel({ model: 'group/sol' }), 'group/sol');
  assert.equal(providerLabel({ model: 'magpie/opendesign/deepseek-v4.1-flash-eco' }), 'opendesign');
  assert.equal(
    modelLabel({ model: 'magpie/opendesign/deepseek-v4.1-flash-eco' }),
    'deepseek-v4.1-flash-eco',
  );
  assert.equal(providerLabel({ model: 'commandcode/deepseek/deepseek-v4.1-flash' }), 'commandcode');
  assert.equal(
    modelLabel({ model: 'commandcode/deepseek/deepseek-v4.1-flash' }),
    'deepseek-v4.1-flash',
  );
  assert.equal(
    providerLabel({ model: 'relay/opendesign/deepseek-v4.1-flash-eco' }),
    'relay/opendesign',
  );
  assert.equal(
    modelLabel({ model: 'relay/opendesign/deepseek-v4.1-flash-eco' }),
    'deepseek-v4.1-flash-eco',
  );
  assert.equal(
    modelLabel({ responseModel: 'group/sol', cost: { model: 'gpt-6.1-terra' } }),
    'gpt-6.1-terra',
  );
  assert.equal(
    modelLabel({ responseModel: 'router-alias', cost: { model: 'gpt-6.1-terra' } }),
    'gpt-6.1-terra',
  );
  assert.equal(
    modelLabel({ responseModel: 'gpt-6.1-terra', cost: { model: 'deepseek-flash' } }),
    'gpt-6.1-terra',
  );
});

test('provider attribution prefers explicit pi provider, inherits on reconcile, and splits same model by provider', () => {
  assert.equal(providerLabel({ provider: 'openai-codex', model: 'gpt-6.1-terra' }), 'openai-codex');
  assert.equal(
    providerLabel({
      model: 'claude-custom-preview',
      upstream: 'https://relay.example/v1/messages',
    }),
    'anthropic',
  );
  assert.equal(
    providerLabel({
      model: 'private-model',
      upstream: 'https://relay.example/v1/chat/completions',
    }),
    'relay.example',
  );
  assert.equal(
    providerLabel({
      model: 'private-model',
      upstream: 'http://127.0.0.1:8317/v1/chat/completions',
    }),
    'Unknown provider',
  );
  const reconciled = reconcileSessionRecords(
    [
      {
        responseId: 'r1',
        provider: 'google-antigravity',
        model: 'gemini-3-flash',
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    ],
    [
      {
        responseId: 'r1',
        model: 'gemini-3-flash',
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    ],
  );
  assert.equal(reconciled[0]?.provider, 'google-antigravity');
  const usageRows = modelUsageByDay([
    {
      createdAt: '2026-01-01T01:00:00Z',
      provider: 'openai',
      model: 'gpt-6.1-terra',
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    },
    {
      createdAt: '2026-01-01T02:00:00Z',
      provider: 'openai-codex',
      model: 'gpt-6.1-terra',
      usage: { prompt_tokens: 200, completion_tokens: 40 },
    },
  ]);
  assert.deepEqual(
    usageRows.map((row) => [row.provider, row.model, row.tokens]),
    [
      ['openai', 'gpt-6.1-terra', 120],
      ['openai-codex', 'gpt-6.1-terra', 240],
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

test('exact complete pi-offline/pi-history pair merges once and keeps the offline archive', () => {
  const base = {
    responseId: 'reply-1',
    branchId: 'user',
    complete: true,
    usage: { prompt_tokens: 135, cached_tokens: 30, completion_tokens: 20 },
  };
  const history = [
    {
      ...base,
      history: true,
      historyParentId: 'user',
      cost: { amount: 9 },
    },
  ];
  for (const offlineCost of [5, 1]) {
    const offline = { ...base, source: 'pi-offline', cost: { amount: offlineCost } };
    const imported = {
      ...base,
      source: 'pi-history',
      cost: { amount: offlineCost === 5 ? 1 : 5 },
    };
    for (const actual of [
      [offline, imported],
      [imported, offline],
    ]) {
      const records = reconcileSessionRecords(history, actual);
      assert.equal(records.length, 1);
      assert.equal(records[0]?.source, 'pi-offline');
      assert.deepEqual(records[0]?.cost, { amount: offlineCost });
      assert.deepEqual(sumSessionCosts(history, actual), {
        amount: offlineCost,
        covered: 1,
        count: 1,
      });
      const withoutHistory = reconcileSessionRecords([], actual);
      assert.equal(withoutHistory.length, 1);
      assert.equal(withoutHistory[0]?.source, 'pi-offline');
      assert.deepEqual(sumSessionCosts([], actual), {
        amount: offlineCost,
        covered: 1,
        count: 1,
      });
    }
  }
});

test('reconcile reports unmatched history separately after offline pair dedupe', () => {
  const base = {
    responseId: 'R1',
    branchId: 'user',
    complete: true,
    usage: { prompt_tokens: 135, cached_tokens: 30, completion_tokens: 20 },
  };
  const history = [
    { ...base, history: true, historyParentId: 'user', cost: { amount: 1 } },
    {
      ...base,
      responseId: 'R2',
      history: true,
      historyParentId: 'h1',
      cost: { amount: 1 },
    },
  ];
  const actual = [
    { ...base, source: 'pi-offline', cost: { amount: 1 } },
    { ...base, source: 'pi-history', cost: { amount: 1 } },
  ];
  for (const order of [actual, [...actual].reverse()]) {
    const result = reconcileSessionRecordsWithUnmatched(history, order);
    assert.deepEqual(
      result.unmatchedHistory.map((record) => record.responseId),
      ['R2'],
    );
    assert.equal(result.records.length, 2);
    assert.equal(result.records[0]?.responseId, 'R2');
    assert.equal(result.records[1]?.responseId, 'R1');
    assert.equal(result.records[1]?.source, 'pi-offline');
  }
});

test('pi pair dedupe leaves incomplete copies and different branches or requests distinct', () => {
  const base = {
    responseId: 'reply-1',
    branchId: 'user',
    complete: true,
    source: 'pi-history',
    usage: { prompt_tokens: 135, cached_tokens: 30, completion_tokens: 20 },
    cost: { amount: 1 },
  };
  const offline = { ...base, source: 'pi-offline', cost: { amount: 2 } };
  assert.equal(reconcileSessionRecords([], [offline, { ...base, complete: false }]).length, 2);
  assert.equal(
    reconcileSessionRecords([], [offline, { ...base, branchId: 'other-branch' }]).length,
    2,
  );
  assert.equal(
    reconcileSessionRecords([], [offline, { ...base, responseId: 'reply-2' }]).length,
    2,
  );
});

test('reconcile preserves independent non-Pi complete replies with the same response id', () => {
  const actual = [
    {
      responseId: 'chatcmpl-1',
      branchId: null,
      complete: true,
      source: 'proxy',
      provider: 'openai',
      cost: { amount: 1 },
    },
    {
      responseId: 'chatcmpl-1',
      branchId: null,
      complete: true,
      source: 'proxy',
      provider: 'openrouter',
      cost: { amount: 1 },
    },
  ];
  const records = reconcileSessionRecords([], actual);
  assert.equal(records.length, 2);
  assert.deepEqual(sumSessionCosts([], actual), { amount: 2, covered: 2, count: 2 });
  const twoHistory = [
    {
      responseId: 'reply-1',
      branchId: 'user',
      complete: true,
      source: 'pi-history',
      cost: { amount: 1 },
    },
    {
      responseId: 'reply-1',
      branchId: 'user',
      complete: true,
      source: 'pi-history',
      cost: { amount: 2 },
    },
  ];
  assert.equal(reconcileSessionRecords([], twoHistory).length, 2);
});

test('missing responseId pi pairs require unambiguous matching tokens, time, model and provider', () => {
  const base = {
    branchId: 'u1',
    complete: true,
    source: 'pi-history',
    createdAt: '2026-11-01T00:00:01Z',
    model: 'deepseek-chat',
    provider: 'deepseek',
    usage: { prompt_tokens: 100, cached_tokens: 20, completion_tokens: 5 },
    cost: { amount: 1 },
  };
  const offline = {
    ...base,
    source: 'pi-offline',
    createdAt: '2026-11-01T00:00:00Z',
    cost: { amount: 3 },
  };
  for (const actual of [
    [offline, { ...base }],
    [{ ...base }, offline],
  ]) {
    assert.equal(reconcileSessionRecords([], actual).length, 1);
    assert.equal(reconcileSessionRecords([], actual)[0]?.source, 'pi-offline');
    assert.deepEqual(sumSessionCosts([], actual), { amount: 3, covered: 1, count: 1 });
  }
  for (const conflict of [
    { ...base, responseId: 'other' },
    { ...offline, responseId: 'known' },
    { ...base, model: 'other-model' },
    { ...base, provider: 'openrouter' },
    { ...base, createdAt: '2026-10-01T00:00:00Z' },
    { ...base, createdAt: 'bad' },
    { ...base, complete: false },
    { ...base, branchId: 'u2' },
    { ...base, branchId: null },
    { ...base, usage: { prompt_tokens: 100, cached_tokens: 20 } },
    { ...base, createdAt: undefined },
  ]) {
    assert.equal(reconcileSessionRecords([], [offline, conflict]).length, 2);
  }
  const secondHistory = { ...base, cost: { amount: 2 } };
  assert.equal(reconcileSessionRecords([], [offline, secondHistory, { ...base }]).length, 3);
});

test('missing responseId pi pairs allow routing/response model aliases without pricing provider fallback', () => {
  const usage = { prompt_tokens: 100, cached_tokens: 20, completion_tokens: 5 };
  const offline = {
    branchId: 'u1',
    complete: true,
    source: 'pi-offline',
    createdAt: '2026-11-01T00:00:00Z',
    model: 'workbuddy/deepseek-v4.1-flash',
    responseModel: 'deepseek/deepseek-v4.1-flash',
    usage,
    cost: { amount: 3, provider: 'deepseek' },
  };
  const history = {
    branchId: 'u1',
    complete: true,
    source: 'pi-history',
    createdAt: '2026-11-01T00:00:01Z',
    provider: 'workbuddy',
    responseModel: 'workbuddy/deepseek-v4.1-flash',
    usage,
    cost: { amount: 1 },
  };
  for (const actual of [
    [offline, history],
    [history, offline],
  ]) {
    assert.equal(reconcileSessionRecords([], actual).length, 1);
    assert.equal(reconcileSessionRecords([], actual)[0]?.source, 'pi-offline');
  }
  assert.equal(
    reconcileSessionRecords([], [offline, { ...history, responseModel: 'other/model' }]).length,
    2,
  );
  assert.equal(
    reconcileSessionRecords([], [{ ...offline, provider: 'openrouter' }, history]).length,
    2,
  );
});

test('mixed responseId forms of one complete Pi reply count once without over-merging', () => {
  const usage = { prompt_tokens: 100, cached_tokens: 20, completion_tokens: 5 };
  const base = {
    branchId: 'u1',
    complete: true,
    createdAt: '2026-11-01T00:00:01Z',
    model: 'deepseek-chat',
    provider: 'deepseek',
    usage,
    cost: { amount: 1 },
  };
  const withId = <T extends Record<string, unknown>>(record: T, responseId: string | undefined) =>
    responseId === undefined ? record : { ...record, responseId };
  const offline = (responseId: string | undefined) =>
    withId(
      {
        ...base,
        source: 'pi-offline',
        createdAt: '2026-11-01T00:00:00Z',
        cost: { amount: 3 },
      },
      responseId,
    );
  const imported = (responseId: string | undefined) =>
    withId({ ...base, source: 'pi-history', createdAt: '2026-11-01T00:00:01Z' }, responseId);
  const history = (responseId: string | undefined) =>
    withId(
      {
        ...base,
        historyParentId: 'u1',
        createdAt: '2026-11-01T00:00:02Z',
      },
      responseId,
    );
  for (const offlineId of [undefined, '', 'R1']) {
    for (const importedId of [undefined, '', 'R1']) {
      for (const historyId of [undefined, '', 'R1']) {
        const actual = [offline(offlineId), imported(importedId)];
        const historyItems = [history(historyId)];
        const records = reconcileSessionRecords(historyItems, actual);
        assert.equal(
          records.length,
          1,
          `forms offline=${String(offlineId)} imported=${String(importedId)} history=${String(historyId)}`,
        );
        assert.equal(records[0]?.source, 'pi-offline');
        assert.deepEqual(sumSessionCosts(historyItems, actual), {
          amount: 3,
          covered: 1,
          count: 1,
        });
      }
    }
  }
  // Two offline captures remain ambiguous even when one has a known responseId.
  assert.equal(
    reconcileSessionRecords([history('R1')], [offline(undefined), offline('R1'), imported('R1')])
      .length,
    4,
  );
  // A different branch keeps the missing-id capture separate from the known-id pair.
  assert.equal(
    reconcileSessionRecords(
      [history('R1')],
      [offline(undefined), { ...imported('R1'), branchId: 'u2' }],
    ).length,
    3,
  );
  // Incompatible tokens or provider leave the reply ambiguous instead of over-merging.
  assert.equal(
    reconcileSessionRecords(
      [history('R1')],
      [offline(undefined), { ...imported('R1'), usage: { ...usage, prompt_tokens: 101 } }],
    ).length,
    3,
  );
  assert.equal(
    reconcileSessionRecords(
      [history('R1')],
      [offline(undefined), { ...imported('R1'), provider: 'openrouter' }],
    ).length,
    3,
  );
});
