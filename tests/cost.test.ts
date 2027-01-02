import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AnthropicResponse } from '../src/anthropic.ts';
import {
  costCacheVersion,
  deepSeekPeriod,
  effectiveCostCacheVersion,
  estimateCost,
  makeCostSnapshot,
  normalizePiModelPrices,
  officialPrice,
  setDynamicPriceCatalog,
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

test('DeepSeek snapshots preserve discounted prices and fall back cleanly past built-in holiday years', () => {
  const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  assert.equal(makeCostSnapshot('deepseek-flash', '2027-11-01T01:00:00Z', usage)?.amount, 0.3);
  assert.equal(makeCostSnapshot('deepseek-flash', '2027-02-08T01:00:00Z', usage)?.amount, 0.15);
  // 2028-11-01 is a Wednesday; falls back to weekday peak pricing instead of returning null.
  assert.equal(makeCostSnapshot('deepseek-flash', '2028-11-01T01:00:00Z', usage)?.amount, 0.3);
  assert.equal(
    makeCostSnapshot('deepseek-flash', '2028-11-01T01:00:00Z', usage, true)?.amount,
    0.15,
  );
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
  assert.equal(deepSeekPeriod('2028-11-01T01:00:00Z'), 'peak');
  assert.equal(deepSeekPeriod('2028-11-01T01:00:00Z', true), 'off-peak');
  assert.equal(deepSeekPeriod('2028-11-04T01:00:00Z'), 'off-peak');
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
    'opendesign/deepseek-v4.1-flash-1214',
    'deepseek-v4.1-flash',
    // 同一模型的 Eco 变体与 Flash 同价；无前缀写法取自误配的模型名。
    'opendesign/deepseek-v4.1-flash-eco',
    'deepseek-4.1-flash',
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
    'group/deepseek-flash',
    'magpie/group/deepseek-flash',
    'evil-deepseek-v4.1-flash',
    'deepseek-v4.1-flash-pro',
    'deepseek-v4.1-flash-9999',
    'deepseek/deepseek-v4.1-flash-1017-cm-extra',
    'openai/deepseek-v4.1-flash',
  ])
    assert.equal(officialPrice(alias), null, alias);
  assert.deepEqual(officialPrice('other/deepseek-v4.1-flash'), canonical);
  assert.deepEqual(officialPrice('magpie/opendesign/deepseek-v4.1-flash-eco'), canonical);
  assert.deepEqual(officialPrice('relay/opendesign/deepseek-v4.1-flash-eco'), canonical);
  assert.equal(officialPrice('opendesign/gpt-6.2-sol')?.model, 'gpt-6.2-sol');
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
    'opendesign/deepseek-v4.1-flash-1214',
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

test('Google models resolve official channels and reject unverified prefixes', () => {
  const hydrogen = officialPrice('google/gemini-4-hydrogen');
  assert.ok(hydrogen);
  assert.equal(hydrogen.provider, 'google');
  assert.equal(hydrogen.model, 'gemini-4-hydrogen');
  for (const alias of [
    'gemini-4-hydrogen',
    'google/models/gemini-4-hydrogen',
    'models/gemini-4-hydrogen',
    'google-vertex/gemini-4-hydrogen',
    'google-vertex/models/gemini-4-hydrogen',
    'google-vertex/publishers/google/models/gemini-4-hydrogen',
    'google-gemini-cli/gemini-4-hydrogen',
    'google-antigravity/gemini-4-hydrogen',
  ]) {
    assert.deepEqual(officialPrice(alias), hydrogen, alias);
  }
  assert.equal(officialPrice('gemini-4-carbon')?.model, 'gemini-4-carbon');
  assert.deepEqual(officialPrice('gemini-3-flash'), officialPrice('google/gemini-3-flash-preview'));
  assert.deepEqual(officialPrice('gemini-3.1-pro'), officialPrice('google/gemini-3.1-pro-preview'));
  for (const invalid of [
    'other/models/gemini-4-hydrogen',
    'openai/gemini-4-hydrogen',
    'openai/models/gpt-5',
    'google/unknown-model',
    'gemma-4-31b-it',
  ]) {
    assert.equal(officialPrice(invalid), null, invalid);
  }
  assert.deepEqual(officialPrice('opendesign/gemini-4-hydrogen'), hydrogen);
});

test('Google scheduled price changes and auto-routing follow Pacific Time', () => {
  const oneMillionInput = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  const over200k = { input: 200_001, output: 0, cacheRead: 0, cacheWrite: 0 };
  // Gemini 4 Carbon / Argon: 2026-12-01 00:00 PST (08:00Z) 起从 $2/$10/$0.1 调为 $4/$20/$0.2
  for (const model of ['gemini-4-carbon', 'gemini-4-argon']) {
    assert.equal(
      makeCostSnapshot(model, '2026-12-01T07:59:59Z', oneMillionInput)?.amount,
      2,
      model,
    );
    assert.equal(
      makeCostSnapshot(model, '2026-12-01T08:00:00Z', oneMillionInput)?.amount,
      4,
      model,
    );
  }
  // Gemini 3.8 / 3.7 / 3.6 Flash: 2027-01-01 00:00 PST (08:00Z) 起从 $0.75 调为 $1.5
  for (const model of ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash']) {
    assert.equal(
      makeCostSnapshot(model, '2027-01-01T07:59:59Z', oneMillionInput)?.amount,
      0.75,
      model,
    );
    assert.equal(
      makeCostSnapshot(model, '2027-01-01T08:00:00Z', oneMillionInput)?.amount,
      1.5,
      model,
    );
  }
  // Gemini Robotics ER 2: 2027-01-01 00:00 PST (08:00Z) 起从 $1 调为 $2
  assert.equal(
    makeCostSnapshot('gemini-robotics-er-2-preview', '2027-01-01T07:59:59Z', oneMillionInput)
      ?.amount,
    1,
  );
  assert.equal(
    makeCostSnapshot('gemini-robotics-er-2-preview', '2027-01-01T08:00:00Z', oneMillionInput)
      ?.amount,
    2,
  );
  // Gemini 2.5 Pro: 2026-12-01 00:00 PST 起自动路由至 Gemini 3.8 Flash 并按其费率计费
  const under200k = { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  assert.equal(
    makeCostSnapshot('gemini-2.5-pro', '2026-12-01T07:59:59Z', under200k)?.amount,
    0.125,
  );
  assert.equal(
    makeCostSnapshot('gemini-2.5-pro', '2026-12-01T07:59:59Z', over200k)?.amount,
    (200_001 * 2.5) / 1_000_000,
  );
  assert.equal(
    makeCostSnapshot('gemini-2.5-pro', '2026-12-01T08:00:00Z', under200k)?.amount,
    0.075,
  );
  assert.equal(
    makeCostSnapshot('gemini-2.5-pro', '2026-12-01T08:00:00Z', over200k)?.amount,
    (200_001 * 0.75) / 1_000_000,
  );
  assert.equal(makeCostSnapshot('gemini-2.5-pro', '2027-01-01T08:00:00Z', under200k)?.amount, 0.15);
});

test('Google captured replies price known usage without a separate cache-write counter', () => {
  const timestamp = '2026-11-18T07:16:29.000Z';
  const usage = {
    prompt_tokens: 126035,
    completion_tokens: 135,
    prompt_tokens_details: { cached_tokens: 123986 },
    total_tokens: 126214,
  };
  const cost = snapshotCapturedReply('google/models/gemini-4-hydrogen', usage, timestamp);
  assert.equal(cost?.provider, 'google');
  assert.equal(cost?.model, 'gemini-4-hydrogen');
  const expected = (2049 * 1.5 + 123986 * 0.075 + 135 * 7.5) / 1_000_000;
  assert.ok(Math.abs((cost?.amount ?? 0) - expected) < 1e-12);
  const noCacheHit = snapshotCapturedReply(
    'google/models/gemini-4-hydrogen',
    { prompt_tokens: 11089, completion_tokens: 5, total_tokens: 11124 },
    timestamp,
  );
  assert.equal(noCacheHit?.provider, 'google');
  assert.equal(noCacheHit?.model, 'gemini-4-hydrogen');
  const expectedNoCache = (11089 * 1.5 + 5 * 7.5) / 1_000_000;
  assert.ok(Math.abs((noCacheHit?.amount ?? 0) - expectedNoCache) < 1e-12);
  assert.equal(
    snapshotCapturedReply(
      'google/models/gemini-4-hydrogen',
      {
        prompt_tokens: 1000,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 1001 },
      },
      timestamp,
    ),
    null,
  );
  assert.equal(
    snapshotCapturedReply(
      'google/models/gemini-4-hydrogen',
      {
        prompt_tokens: 1000,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: -1 },
      },
      timestamp,
    ),
    null,
  );
});

test('Xiaomi MiMo V2.6 captured replies price without cache_write_tokens and resist gateway dynamic collisions', () => {
  const timestamp = '2026-12-11T08:00:00Z';
  const overlay = normalizePiModelPrices([
    {
      provider: 'magpie',
      id: 'xiaomi/mimo-v2.6-flash',
      cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
    },
    {
      provider: 'magpie',
      id: 'opendesign/deepseek-v4.1-flash-1214',
      cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
    },
    {
      provider: 'magpie',
      id: 'google/models/gemini-4-hydrogen',
      cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    },
  ]);
  setDynamicPriceCatalog(overlay);
  try {
    assert.equal(officialPrice('xiaomi/mimo-v2.6-flash')?.provider, 'xiaomi');
    assert.equal(officialPrice('opendesign/deepseek-v4.1-flash-1214')?.provider, 'deepseek');
    assert.equal(officialPrice('google/models/gemini-4-hydrogen')?.provider, 'google');
    const googleNoCache = snapshotCapturedReply(
      'google/models/gemini-4-hydrogen',
      { prompt_tokens: 76133, completion_tokens: 326, total_tokens: 77289 },
      timestamp,
      'magpie',
    );
    assert.equal(googleNoCache?.provider, 'google');
    assert.equal(googleNoCache?.model, 'gemini-4-hydrogen');
    assert.ok(
      Math.abs((googleNoCache?.amount ?? 0) - (76133 * 1.5 + 326 * 7.5) / 1_000_000) < 1e-12,
    );

    const mimoCost = snapshotCapturedReply(
      'xiaomi/mimo-v2.6-flash',
      {
        prompt_tokens: 109736,
        completion_tokens: 339,
        prompt_tokens_details: { cached_tokens: 108352 },
      },
      timestamp,
      'magpie',
    );
    assert.equal(mimoCost?.provider, 'xiaomi');
    assert.equal(mimoCost?.model, 'mimo-v2.6-flash');
    const expectedMimo = (1384 * 0.14 + 108352 * 0.0028 + 339 * 0.28) / 1_000_000;
    assert.ok(Math.abs((mimoCost?.amount ?? 0) - expectedMimo) < 1e-12);

    // Peak hour in Beijing (10:00 BJT = 02:00Z on weekday 2026-12-23) must still use DeepSeek peak rate, not shadowed by magpie.
    const dsCost = snapshotCapturedReply(
      'opendesign/deepseek-v4.1-flash-1214',
      {
        prompt_tokens: 665982,
        completion_tokens: 960,
        prompt_tokens_details: { cached_tokens: 665088 },
      },
      '2026-12-23T02:00:00Z',
      'magpie',
    );
    assert.equal(dsCost?.provider, 'deepseek');
    assert.equal(dsCost?.model, 'deepseek-flash');
    assert.equal(dsCost?.period, 'peak');
    const expectedDs = (894 * 0.3 + 665088 * 0.006 + 960 * 1.2) / 1_000_000;
    assert.ok(Math.abs((dsCost?.amount ?? 0) - expectedDs) < 1e-12);
  } finally {
    setDynamicPriceCatalog(null);
  }
});

test('OpenAI latest GPT-6.2, specialized, and Codex models use official Standard pricing', () => {
  const timestamp = '2026-11-18T08:00:00Z';
  assert.equal(officialPrice('gpt-6.2-astra')?.provider, 'openai');
  assert.equal(officialPrice('gpt-6.2-sol')?.provider, 'openai');
  assert.equal(officialPrice('codex/gpt-6.2-astra')?.model, 'gpt-6.2-astra');
  assert.equal(officialPrice('openai-codex/gpt-6.2-sol')?.model, 'gpt-6.2-sol');
  assert.equal(officialPrice('gpt-6-cyber')?.provider, 'openai');
  assert.equal(officialPrice('gpt-6-rosalind')?.provider, 'openai');
  assert.equal(officialPrice('gpt-6.2-astra-law')?.provider, 'openai');
  assert.equal(officialPrice('gpt-5.2-codex')?.provider, 'openai');
  assert.equal(officialPrice('openai-codex/unknown-model'), null);

  // 短上下文 (<= 272K total input) 与 30m 缓存写入
  const solShort = makeCostSnapshot('gpt-6.2-sol', timestamp, {
    input: 100_000,
    output: 10_000,
    cacheRead: 100_000,
    cacheWrite: 50_000,
  });
  assert.ok(
    Math.abs(
      (solShort?.amount ?? 0) -
        (100_000 * 2 + 10_000 * 10 + 100_000 * 0.1 + 50_000 * 2.5) / 1_000_000,
    ) < 1e-12,
  );

  // 长上下文 (> 272K total input): 输入与缓存翻倍，输出 1.5 倍
  const astraLong = makeCostSnapshot('gpt-6.2-astra', timestamp, {
    input: 200_000,
    output: 10_000,
    cacheRead: 50_000,
    cacheWrite: 22_001,
  });
  assert.ok(
    Math.abs(
      (astraLong?.amount ?? 0) -
        (200_000 * 16 + 10_000 * 60 + 50_000 * 0.8 + 22_001 * 20) / 1_000_000,
    ) < 1e-12,
  );

  // GPT-6 Cyber: 短上下文含 cache write 25，长上下文 (>272K) 40 / 150 / 4
  const cyberLong = makeCostSnapshot('gpt-6-cyber', timestamp, {
    input: 272_001,
    output: 1_000,
    cacheRead: 0,
    cacheWrite: 0,
  });
  assert.ok(Math.abs((cyberLong?.amount ?? 0) - (272_001 * 40 + 1_000 * 150) / 1_000_000) < 1e-12);

  // OpenAI 必须显式上报 cached_tokens 与 cache_write_tokens，缺失保持未知
  const captured = snapshotCapturedReply(
    'openai-codex/gpt-6.2-sol',
    {
      prompt_tokens: 10_000,
      completion_tokens: 1_000,
      prompt_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 1_000 },
    },
    timestamp,
  );
  assert.equal(captured?.provider, 'openai');
  assert.equal(captured?.model, 'gpt-6.2-sol');
  assert.ok(
    Math.abs(
      (captured?.amount ?? 0) - (5_000 * 2 + 1_000 * 10 + 4_000 * 0.1 + 1_000 * 2.5) / 1_000_000,
    ) < 1e-12,
  );
  assert.equal(
    snapshotCapturedReply(
      'gpt-6.2-sol',
      {
        prompt_tokens: 10_000,
        completion_tokens: 1_000,
        prompt_tokens_details: { cached_tokens: 4_000 },
      },
      timestamp,
    ),
    null,
  );
});

test('built-in prices.json includes latest Pi 1.11.0 models across providers', () => {
  assert.equal(officialPrice('claude-sonnet-5-6')?.rates.input, 2);
  assert.equal(officialPrice('claude-opus-5-6')?.rates.output, 20);
  assert.equal(officialPrice('claude-fable-5-2')?.rates.input, 8);
  assert.equal(officialPrice('gpt-6.3-astra')?.rates.input, 8);
  assert.equal(officialPrice('gemini-4-neon')?.rates.input, 3);
  assert.equal(officialPrice('gemini-helium')?.rates.output, 7.5);
  assert.equal(officialPrice('glm-5.4')?.provider, 'zai');
  assert.equal(officialPrice('MiniMax-M4')?.provider, 'minimax');
  assert.equal(officialPrice('mistral-5-flash')?.provider, 'mistral');
});

test('snapshotPiReply honors provider-billed cost, prefers catalog rules (Plan A), and falls back to positive Pi usage.cost', () => {
  const usage = {
    input: 1_000_000,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0.3, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.3 },
  };
  // Plan A: DeepSeek off-peak rule still takes precedence over Pi catalog-derived cost (0.15 vs 0.3)
  const dsOffPeak = snapshotPiReply(
    { role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', usage },
    '2026-11-01T01:00:00Z',
  );
  assert.equal(dsOffPeak?.amount, 0.15);
  assert.equal(dsOffPeak?.period, 'off-peak');

  // Provider-billed cost (totalFromProvider: true) always takes highest priority
  const billed = snapshotPiReply(
    {
      role: 'assistant',
      provider: 'openrouter',
      model: 'deepseek-flash',
      usage: { ...usage, cost: { ...usage.cost, total: 0.1234, totalFromProvider: true } },
    },
    '2026-11-01T01:00:00Z',
  );
  assert.equal(billed?.amount, 0.1234);
  assert.equal(billed?.period, 'provider-billed');
  assert.equal(billed?.priceVersion, 'pi-provider-billed-v1');

  // Unknown model falls back to positive Pi-recorded usage.cost
  const fallback = snapshotPiReply(
    {
      role: 'assistant',
      provider: 'my-custom',
      model: 'custom-unlisted-model',
      usage: {
        input: 1000,
        output: 500,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
      },
    },
    '2026-12-23T00:00:00Z',
  );
  assert.equal(fallback?.amount, 0.03);
  assert.equal(fallback?.provider, 'my-custom');
  assert.equal(fallback?.period, 'pi-recorded');

  // Unpriced model with Pi default total=0 (not totalFromProvider) stays null instead of $0.0000
  const unpricedZero = snapshotPiReply(
    {
      role: 'assistant',
      provider: 'my-custom',
      model: 'custom-unlisted-model',
      usage: {
        input: 1000,
        output: 500,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
    '2026-12-23T00:00:00Z',
  );
  assert.equal(unpricedZero, null);
});

test('dynamic Pi model price overlay adds new models, updates rates, and preserves canonical ownership', () => {
  try {
    const catalog = normalizePiModelPrices([
      {
        provider: 'custom-lab',
        id: 'future-model-x1',
        cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 6.25 },
      },
      // Cross-provider duplicate of built-in deepseek-flash must not make unqualified lookup ambiguous
      {
        provider: 'minimax',
        id: 'DeepSeek-Flash',
        cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
      },
      // All-zero entries are ignored
      {
        provider: 'custom-lab',
        id: 'free-model',
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
    assert.ok(catalog);
    assert.equal(setDynamicPriceCatalog(catalog), true);
    assert.equal(setDynamicPriceCatalog(catalog), false);
    assert.notEqual(effectiveCostCacheVersion(), costCacheVersion);
    assert.equal(officialPrice('future-model-x1')?.rates.input, 5);
    assert.equal(officialPrice('custom-lab/future-model-x1')?.rates.output, 15);
    assert.equal(officialPrice('custom-lab/free-model'), null);
    // Unqualified deepseek-flash still resolves unambiguously to DeepSeek
    assert.equal(officialPrice('deepseek-flash')?.provider, 'deepseek');
    // Qualified minimax/DeepSeek-Flash still resolves explicitly
    assert.equal(officialPrice('minimax/DeepSeek-Flash')?.provider, 'minimax');
  } finally {
    setDynamicPriceCatalog(null);
    assert.equal(effectiveCostCacheVersion(), costCacheVersion);
  }
});

test('Anthropic native 1h cache writes use the long-write rate', () => {
  const response = new AnthropicResponse();
  assert.equal(
    response.consume({
      type: 'message',
      id: 'msg-1',
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 1_000,
        output_tokens: 100,
        cache_read_input_tokens: 2_000,
        cache_creation_input_tokens: 10_000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10_000 },
      },
    }),
    true,
  );
  const decoded = response.result(false);
  const cost = snapshotCapturedReply(decoded.model, decoded.usage, '2026-12-24T01:00:00Z');
  assert.ok(cost);
  assert.equal(cost.provider, 'anthropic');
  assert.equal(cost.amount, (1_000 * 3 + 100 * 15 + 2_000 * 0.3 + 10_000 * 3 * 2) / 1_000_000);
  // 1h 写入量不能超过缓存写入总数。
  assert.equal(
    snapshotCapturedReply(
      'claude-sonnet-4-6',
      {
        prompt_tokens: 13_000,
        completion_tokens: 100,
        prompt_tokens_details: { cached_tokens: 2_000 },
        cache_write_tokens: 10_000,
        cache_creation: { ephemeral_1h_input_tokens: 10_001 },
      },
      '2026-12-24T01:00:00Z',
    ),
    null,
  );
});

test('magpie-wrapped official qualified names resolve without cross-provider borrowing', () => {
  assert.deepEqual(officialPrice('magpie/openai/gpt-5.4'), officialPrice('openai/gpt-5.4'));
  assert.deepEqual(
    officialPrice('magpie/google/gemini-2.5-pro'),
    officialPrice('google/gemini-2.5-pro'),
  );
  assert.deepEqual(
    officialPrice('magpie/deepseek/deepseek-flash'),
    officialPrice('deepseek/deepseek-flash'),
  );
  assert.equal(officialPrice('magpie/openai/gemini-2.5-pro'), null);
  assert.equal(officialPrice('magpie/google/deepseek-flash'), null);
  assert.equal(officialPrice('magpie/group/sol'), null);
});

test('dynamic catalog preserves Google time windows and never prices routing groups', () => {
  const overlay = normalizePiModelPrices([
    {
      provider: 'google',
      id: 'gemini-robotics-er-2-streaming-preview',
      cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 },
    },
    {
      provider: 'magpie',
      id: 'group/sol',
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    },
  ]);
  assert.ok(overlay);
  setDynamicPriceCatalog(overlay);
  try {
    const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
    const before = makeCostSnapshot(
      'gemini-robotics-er-2-streaming-preview',
      '2027-01-01T07:59:59Z',
      usage,
    );
    assert.equal(before?.rates.input, 1);
    assert.equal(before?.amount, 1);
    const after = makeCostSnapshot(
      'gemini-robotics-er-2-streaming-preview',
      '2027-01-01T08:00:00Z',
      usage,
    );
    assert.equal(after?.rates.input, 2);
    assert.equal(after?.amount, 2);
    assert.equal(officialPrice('group/sol'), null);
    assert.equal(officialPrice('magpie/group/sol'), null);
  } finally {
    setDynamicPriceCatalog(null);
  }
});

test('reasoning effort suffixes map to base catalog pricing without cross-provider leaks', () => {
  const cases: Array<[string, string]> = [
    ['gemini-4-neon-high', 'google/gemini-4-neon'],
    ['gemini-4-neon-xhigh', 'google/gemini-4-neon'],
    ['gemini-4-neon-medium', 'google/gemini-4-neon'],
    ['gemini-4-carbon-high', 'google/gemini-4-carbon'],
    ['gemini-4-argon-low', 'google/gemini-4-argon'],
    ['gemini-4-hydrogen-high', 'google/gemini-4-hydrogen'],
    ['gemini-4-hydrogen-xhigh', 'google/gemini-4-hydrogen'],
    ['gemini-helium-low', 'google/gemini-helium'],
    ['gemini-helium-medium', 'google/gemini-helium'],
    ['gemini-helium-high', 'google/gemini-helium'],
    ['gemini-helium-xhigh', 'google/gemini-helium'],
    ['google/gemini-4-neon-high', 'google/gemini-4-neon'],
    ['google/models/gemini-4-neon-high', 'google/gemini-4-neon'],
    ['magpie/google/gemini-4-neon-xhigh', 'google/gemini-4-neon'],
    ['gemini-3-flash-high', 'google/gemini-3-flash-preview'],
    ['gemini-3.1-pro-xhigh', 'google/gemini-3.1-pro-preview'],
    ['claude-opus-5-5-high', 'anthropic/claude-opus-5-5'],
  ];
  for (const [alias, expected] of cases) {
    assert.deepEqual(officialPrice(alias), officialPrice(expected), alias);
  }

  // Time-windowed Google rate changes still apply to effort-suffixed models.
  const oneMillionInput = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  assert.equal(
    makeCostSnapshot('gemini-4-carbon-high', '2026-12-01T07:59:59Z', oneMillionInput)?.amount,
    2,
  );
  assert.equal(
    makeCostSnapshot('gemini-4-carbon-high', '2026-12-01T08:00:00Z', oneMillionInput)?.amount,
    4,
  );

  // Antigravity Gemini usage payloads (with or without cached_tokens) compute full cost.
  const agyCost = snapshotCapturedReply(
    'gemini-4-neon-high',
    {
      prompt_tokens: 100_000,
      completion_tokens: 1_000,
      total_tokens: 101_000,
      prompt_tokens_details: { cached_tokens: 90_000 },
      cached_tokens: 90_000,
    },
    '2026-12-28T10:00:00Z',
    'google',
  );
  assert.ok(agyCost);
  assert.equal(agyCost.provider, 'google');
  assert.equal(agyCost.model, 'gemini-4-neon');
  assert.ok(
    Math.abs(agyCost.amount - (10_000 * 3 + 1_000 * 15 + 90_000 * 0.15) / 1_000_000) < 1e-12,
  );

  // Negative boundaries: cross-provider, unknown, highspeed, and routing groups remain unpriced.
  for (const invalid of [
    'openai/gemini-4-neon-high',
    'magpie/openai/gemini-4-neon-high',
    'unknown-model-high',
    'zai/glm-5.2-highspeed',
    'group/sol-high',
  ]) {
    assert.equal(officialPrice(invalid), null, invalid);
  }
});
