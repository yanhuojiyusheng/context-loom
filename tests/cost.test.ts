import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  deepSeekPeriod,
  estimateCost,
  makeCostSnapshot,
  officialPrice,
  snapshotCapturedReply,
  snapshotPiReply,
} from '../src/cost.ts';

test('pi estimation uses the concrete response model and rejects incomplete usage', () => {
  const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  const response = { role: 'assistant', model: 'gateway', responseModel: 'deepseek-flash', usage };
  assert.equal(snapshotPiReply(response, '2026-11-01T01:00:00Z')?.amount, 0.15);
  assert.equal(snapshotPiReply({ ...response, usage: { input: 1 } }, '2026-11-01T01:00:00Z'), null);
  assert.equal(
    snapshotPiReply({ ...response, responseModel: 'unknown' }, '2026-11-01T01:00:00Z'),
    null,
  );
});

test('DeepSeek snapshots preserve discounted prices and do not guess holidays', () => {
  const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  assert.equal(makeCostSnapshot('deepseek-flash', '2027-11-01T01:00:00Z', usage)?.amount, 0.3);
  assert.equal(makeCostSnapshot('deepseek-flash', '2027-02-08T01:00:00Z', usage)?.amount, 0.15);
  assert.equal(makeCostSnapshot('deepseek-flash', '2028-11-01T01:00:00Z', usage), null);
  const peak = makeCostSnapshot('deepseek-flash', '2026-11-02T01:00:00Z', usage, false);
  const off = makeCostSnapshot('deepseek-flash', '2026-11-01T01:00:00Z', usage);
  assert.equal(peak?.amount, 0.3);
  assert.equal(off?.amount, 0.15);
  assert.equal(off?.rates.input, 0.15);
  assert.ok(off?.priceVersion);
});

test('DeepSeek price period respects Beijing time and unknown holidays', () => {
  assert.equal(deepSeekPeriod('2026-11-02T00:59:59Z'), 'off-peak');
  assert.equal(deepSeekPeriod('2026-11-02T01:00:00Z'), 'peak');
  assert.equal(deepSeekPeriod('2026-10-01T02:00:00Z'), 'off-peak');
  assert.equal(deepSeekPeriod('2027-11-01T01:00:00Z'), 'peak');
  assert.equal(deepSeekPeriod('2027-02-05T01:00:00Z'), 'off-peak');
  assert.equal(deepSeekPeriod('2027-02-15T01:00:00Z'), 'peak');
  assert.equal(deepSeekPeriod('2027-06-09T01:00:00Z'), 'off-peak');
  assert.equal(deepSeekPeriod('2027-09-15T01:00:00Z'), 'off-peak');
  assert.equal(deepSeekPeriod('2027-10-07T01:00:00Z'), 'off-peak');
  assert.equal(deepSeekPeriod('2027-10-08T01:00:00Z'), 'peak');
  assert.equal(deepSeekPeriod('2028-11-01T01:00:00Z'), 'unknown');
  assert.equal(deepSeekPeriod('2027-11-01T00:59:59Z'), 'off-peak');
  assert.equal(deepSeekPeriod('2027-10-31T02:00:00Z'), 'off-peak');
  assert.equal(deepSeekPeriod('2027-11-01T01:00:00Z', false), 'peak');
  assert.equal(deepSeekPeriod('2027-11-01T01:00:00Z', true), 'off-peak');
  assert.equal(deepSeekPeriod('2026-11-02T01:00:00Z', false), 'peak');
  assert.equal(deepSeekPeriod('2026-11-02T01:00:00Z', true), 'off-peak');
  assert.equal(deepSeekPeriod('2026-11-01T02:00:00Z'), 'off-peak');
  assert.equal(deepSeekPeriod('bad date'), 'unknown');
});

test('official price lookup rejects unknown and ambiguous model names', () => {
  assert.equal(officialPrice('deepseek-flash')?.provider, 'deepseek');
  assert.equal(officialPrice('deepseek/deepseek-flash')?.model, 'deepseek-flash');
  assert.equal(officialPrice('z-ai/glm-5.3-flash')?.provider, 'zai');
  assert.equal(officialPrice('codex/gpt-6.1-terra')?.provider, 'openai');
  assert.equal(officialPrice('codex/unknown-model'), null);
  assert.equal(officialPrice('unknown-model'), null);
});

test('MiMo V2.5 uses the official price only during its published period', () => {
  const usage = { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 0 };
  assert.equal(makeCostSnapshot('mimo-v2.5', '2026-05-26T15:59:59Z', usage), null);
  assert.equal(makeCostSnapshot('mimo-v2.5', '2026-09-03T13:15:30Z', usage)?.amount, 0.4228);
  assert.equal(makeCostSnapshot('xiaomi/mimo-v2.5', '2026-10-21T02:00:00Z', usage), null);
});

test('DeepSeek V4.1 Flash variants use DeepSeek official Flash pricing', () => {
  const aliases = [
    'deepseek/deepseek-v4.1-flash-1017',
    'commandcode/deepseek/deepseek-v4.1-flash',
    'deepseek/deepseek-v4.1-flash-1017-cm',
    'workbuddy/deepseek-v4.1-flash',
    'opendesign/deepseek-v4.1-flash',
    'deepseek-v4.1-flash',
  ];
  const canonical = officialPrice('deepseek/deepseek-flash');
  assert.ok(canonical);
  for (const alias of aliases) {
    assert.deepEqual(officialPrice(alias), canonical, alias);
    assert.equal(
      makeCostSnapshot(alias, '2026-11-02T01:00:00Z', {
        input: 1_000_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      })?.amount,
      0.3,
    );
    assert.equal(
      makeCostSnapshot(alias, '2026-11-01T01:00:00Z', {
        input: 1_000_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      })?.amount,
      0.15,
    );
  }
  for (const alias of [
    'group/sol',
    'evil-deepseek-v4.1-flash',
    'deepseek-v4.1-flash-pro',
    'deepseek-v4.1-flash-9999',
    'other/deepseek-v4.1-flash',
    'deepseek/deepseek-v4.1-flash-1017-cm-extra',
  ])
    assert.equal(officialPrice(alias), null, alias);
  assert.equal(officialPrice('mistral/deepseek-v4-1-flash-1017')?.provider, 'mistral');
});

test('estimates each token category and chooses the highest applicable input tier', () => {
  const rates = {
    input: 1,
    output: 5,
    cacheRead: 0.1,
    cacheWrite: 1.25,
    tiers: [{ inputTokensAbove: 100, input: 2, output: 7, cacheRead: 0.2, cacheWrite: 2.5 }],
  };
  assert.equal(
    estimateCost({ input: 60, output: 20, cacheRead: 30, cacheWrite: 20 }, rates),
    0.000316,
  );
  assert.equal(
    estimateCost({ input: 50, output: 10, cacheRead: 30, cacheWrite: 20 }, rates),
    0.000128,
  );
});

test('rejects invalid token counts and rates', () => {
  const rates = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
  assert.equal(
    estimateCost({ input: 1, output: 2, cacheRead: 0, cacheWrite: 1, cacheWrite1h: 2 }, rates),
    null,
  );
  assert.equal(estimateCost({ input: 1, output: -1, cacheRead: 0, cacheWrite: 0 }, rates), null);
});

test('captured replies read cached_tokens when cache write was explicitly reported', () => {
  // 网页和 usage 汇总早就认 cached_tokens；同一份 usage 不能在费用解析里变成未知。
  const usage = {
    prompt_tokens: 1_000_000,
    completion_tokens: 0,
    cached_tokens: 400_000,
    cache_write_tokens: 0,
  };
  const viaAlias = snapshotCapturedReply('deepseek-flash', usage, '2026-11-02T01:00:00Z');
  const viaDetails = snapshotCapturedReply(
    'deepseek-flash',
    {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 400_000, cache_write_tokens: 0 },
    },
    '2026-11-02T01:00:00Z',
  );
  assert.deepEqual(viaAlias, viaDetails);
  assert.equal(viaAlias?.amount, 0.1824);
});

test('DeepSeek captured replies price known usage without a separate cache-write counter', () => {
  const timestamp = '2026-11-14T11:48:34.553Z';
  const usage = {
    prompt_tokens: 203530,
    completion_tokens: 2454,
    prompt_tokens_details: { cached_read_tokens: 201856, cached_tokens: 201856 },
  };
  for (const model of [
    'opendesign/deepseek-v4.1-flash',
    'deepseek-flash',
    'commandcode/deepseek/deepseek-v4.1-flash',
  ]) {
    const cost = snapshotCapturedReply(model, usage, timestamp);
    assert.equal(cost?.provider, 'deepseek');
    assert.equal(cost?.model, 'deepseek-flash');
    assert.equal(cost?.period, 'off-peak');
    assert.equal(cost?.amount, (1674 * 0.15 + 201856 * 0.003 + 2454 * 0.6) / 1_000_000);
    assert.deepEqual(
      cost,
      snapshotCapturedReply(
        model,
        {
          ...usage,
          prompt_tokens_details: { ...usage.prompt_tokens_details, cache_write_tokens: 0 },
        },
        timestamp,
      ),
    );
  }
  assert.equal(
    snapshotCapturedReply('deepseek-flash', { ...usage, completion_tokens: undefined }, timestamp),
    null,
  );
  assert.equal(
    snapshotCapturedReply(
      'deepseek-flash',
      { ...usage, prompt_tokens_details: { cached_tokens: 203531 } },
      timestamp,
    ),
    null,
  );
  assert.equal(
    snapshotCapturedReply(
      'deepseek-flash',
      { ...usage, prompt_tokens_details: { cached_tokens: 201856, cache_write_tokens: -1 } },
      timestamp,
    ),
    null,
  );
});

test('captured replies keep required cache fields unknown when the protocol omits them', () => {
  assert.equal(
    snapshotCapturedReply(
      'deepseek-flash',
      { prompt_tokens: 1_000_000, completion_tokens: 0 },
      '2026-11-02T01:00:00Z',
    ),
    null,
  );
  assert.ok(officialPrice('codex/gpt-6.1-sol'));
  assert.equal(
    snapshotCapturedReply(
      'codex/gpt-6.1-sol',
      {
        prompt_tokens: 1_000_000,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0 },
      },
      '2026-11-02T01:00:00Z',
    ),
    null,
  );
});

test('catalog index keeps free and ambiguous models unpriced', () => {
  // 免费模型（全零价）仍按未知处理，不能因为建了索引就变成 $0。
  assert.equal(officialPrice('zai/glm-5.2-highspeed'), null);
  assert.equal(officialPrice('glm-5.2-highspeed'), null);
  assert.equal(
    makeCostSnapshot('zai/glm-5.3-highspeed', '2026-11-02T01:00:00Z', {
      input: 1_000_000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }),
    null,
  );
});

test('indexed price lookup resolves every catalog entry and qualified name', () => {
  const catalog = JSON.parse(
    readFileSync(new URL('../src/prices.json', import.meta.url), 'utf8'),
  ) as { providers: Record<string, Record<string, unknown>> };
  for (const [provider, models] of Object.entries(catalog.providers))
    for (const model of Object.keys(models)) {
      const entry = officialPrice(`${provider}/${model}`);
      if (entry) {
        assert.equal(entry.provider, provider, model);
        assert.equal(entry.model, model, model);
      } else {
        // 只有全零价的免费模型允许返回 null。
        const rates = models[model] as Record<string, number>;
        assert.ok(
          ['input', 'output', 'cacheRead', 'cacheWrite'].every((key) => rates[key] === 0),
          `${provider}/${model}`,
        );
      }
    }
});
