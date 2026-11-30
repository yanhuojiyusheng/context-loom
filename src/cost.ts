import { readFileSync } from 'node:fs';

// 所有价格均为美元 / 百万 token，价格数据由调用方提供。
export interface CostRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: Array<CostRates & { inputTokensAbove: number }>;
}

export interface CostUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
}

export interface CostSnapshot {
  model: string;
  provider: string;
  timestamp: string;
  priceVersion: string;
  rates: CostRates;
  amount: number;
  period: string;
}

const catalog = JSON.parse(readFileSync(new URL('./prices.json', import.meta.url), 'utf8')) as {
  revision: string;
  providers: Record<string, Record<string, CostRates>>;
};

export const costCacheVersion = `${catalog.revision}:deepseek-calendar-2026-2027-v2:lookup-v5:reconcile-v1:clone-v2:deepseek-cache-write-v1:google-pricing-2026-11-18-v1:openai-pricing-2026-11-18-v1:deepseek-flash-eco-v1`;

type CatalogEntry = { provider: string; model: string; version: string; rates: CostRates };

// 目录在启动时只建一次索引；逐条回复计费不再扫描整张价格表。
const catalogIndex = (() => {
  const byModel = new Map<string, CatalogEntry[]>(),
    byQualified = new Map<string, CatalogEntry[]>();
  const add = (map: Map<string, CatalogEntry[]>, key: string, entry: CatalogEntry) => {
    const bucket = map.get(key);
    if (bucket) bucket.push(entry);
    else map.set(key, [entry]);
  };
  for (const [provider, models] of Object.entries(catalog.providers))
    for (const [id, rates] of Object.entries(models)) {
      const entry = { provider, model: id, version: catalog.revision, rates };
      add(byModel, id.toLowerCase(), entry);
      add(byQualified, `${provider}/${id}`.toLowerCase(), entry);
    }
  return { byModel, byQualified };
})();

const GOOGLE_MODEL_PREFIXES = [
  'google-vertex/publishers/google/models/',
  'google-vertex/models/',
  'google/models/',
  'google-vertex/',
  'google-gemini-cli/',
  'google-antigravity/',
  'models/',
];

const GOOGLE_MODEL_ALIASES: Record<string, string> = {
  'gemini-3-flash': 'google/gemini-3-flash-preview',
  'gemini-3.1-pro': 'google/gemini-3.1-pro-preview',
};

// 已验证的别名映射到原厂目录，其余名称仍要求精确匹配。
export function officialPrice(model: string): CatalogEntry | null {
  const name = model.trim().toLowerCase();
  const googlePrefix = GOOGLE_MODEL_PREFIXES.find((prefix) => name.startsWith(prefix));
  const strippedGoogle = googlePrefix ? name.slice(googlePrefix.length) : undefined;
  const googleAlias =
    strippedGoogle !== undefined
      ? (GOOGLE_MODEL_ALIASES[strippedGoogle] ?? `google/${strippedGoogle}`)
      : GOOGLE_MODEL_ALIASES[name];
  const canonical =
    /^(?:(?:deepseek|workbuddy|opendesign|commandcode\/deepseek)\/)?deepseek(?:-v4\.1|-4\.1)-flash(?:-1017)?(?:-cm)?(?:-eco)?$/.test(
      name,
    )
      ? 'deepseek/deepseek-flash'
      : name.startsWith('z-ai/')
        ? `zai/${name.slice(5)}`
        : name.startsWith('codex/')
          ? `openai/${name.slice(6)}`
          : name.startsWith('openai-codex/')
            ? `openai/${name.slice(13)}`
            : (googleAlias ?? name);
  // 同一目录名可能同时命中未限定名和 provider/id；按对象去重后仍要求唯一候选。
  const candidates = [
    ...new Set([
      ...(catalogIndex.byModel.get(canonical) ?? []),
      ...(catalogIndex.byQualified.get(canonical) ?? []),
    ]),
  ];
  if (candidates.length !== 1) return null;
  const result = candidates[0];
  if (!result || (googlePrefix && result.provider !== 'google')) return null;
  if (
    [
      result.rates.input,
      result.rates.output,
      result.rates.cacheRead,
      result.rates.cacheWrite,
    ].every((rate) => rate === 0)
  )
    return null;
  return result;
}

export type PeakStatus = 'peak' | 'off-peak' | 'unknown';

// 2026 年放假安排：https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
const holidays2026 = [
  ['01-01', '01-03'],
  ['02-15', '02-23'],
  ['04-04', '04-06'],
  ['05-01', '05-05'],
  ['06-19', '06-21'],
  ['09-25', '09-27'],
  ['10-01', '10-07'],
];
// 2027 年放假安排：https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
const holidays2027 = [
  ['01-01', '01-03'],
  ['02-05', '02-13'],
  ['04-03', '04-05'],
  ['05-01', '05-05'],
  ['06-09', '06-09'],
  ['09-15', '09-15'],
  ['10-01', '10-07'],
];
export function deepSeekPeriod(timestamp: string, holiday?: boolean): PeakStatus {
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return 'unknown';
  const local = new Date(ms + 8 * 60 * 60 * 1000);
  const day = local.getUTCDay();
  const hour = local.getUTCHours();
  if (day === 0 || day === 6 || !((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)))
    return 'off-peak';
  const holidays =
    local.getUTCFullYear() === 2026
      ? holidays2026
      : local.getUTCFullYear() === 2027
        ? holidays2027
        : undefined;
  if (holiday === undefined && holidays) {
    const date = local.toISOString().slice(5, 10);
    holiday = holidays.some(
      ([start, end]) => start !== undefined && end !== undefined && date >= start && date <= end,
    );
  }
  return holiday === undefined ? 'unknown' : holiday ? 'off-peak' : 'peak';
}

// Google 官方调价和路由切换时间以美国太平洋时间（PST, UTC-8）零点为准。
// https://ai.google.dev/gemini-api/docs/pricing
const GOOGLE_DEC_2026_PT = Date.parse('2026-12-01T08:00:00Z');
const GOOGLE_JAN_2027_PT = Date.parse('2027-01-01T08:00:00Z');

function googleRatesForTime(model: string, base: CostRates, time: number): CostRates {
  if ((model === 'gemini-4-carbon' || model === 'gemini-4-argon') && time >= GOOGLE_DEC_2026_PT)
    return { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
  if (
    (model === 'gemini-3.8-flash' ||
      model === 'gemini-3.7-flash' ||
      model === 'gemini-3.6-flash') &&
    time >= GOOGLE_JAN_2027_PT
  )
    return { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 };
  if (model === 'gemini-2.5-pro' && time >= GOOGLE_DEC_2026_PT)
    return time >= GOOGLE_JAN_2027_PT
      ? { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 }
      : { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 };
  if (model === 'gemini-robotics-er-2-preview' && time >= GOOGLE_JAN_2027_PT)
    return { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 };
  if (model === 'gemini-robotics-er-2-streaming-preview' && time >= GOOGLE_JAN_2027_PT)
    return { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 };
  return base;
}

export function makeCostSnapshot(
  model: string,
  timestamp: string,
  usage: CostUsage,
  holiday?: boolean,
): CostSnapshot | null {
  const price = officialPrice(model);
  const time = Date.parse(timestamp);
  if (!price || !Number.isFinite(time)) return null;
  // 小米 2026-05-27 调价，V2.5 于 2026-10-21 下线，均以北京时间为准。
  // https://mimo.mi.com/docs/en-US/news/v2.5-price-update
  // https://mimo.mi.com/models/zh-CN/mimo-v2.5
  if (
    price.provider === 'xiaomi' &&
    price.model === 'mimo-v2.5' &&
    (time < Date.parse('2026-05-26T16:00:00Z') || time >= Date.parse('2026-10-21T02:00:00Z'))
  )
    return null;
  const period = price.provider === 'deepseek' ? deepSeekPeriod(timestamp, holiday) : 'standard';
  if (period === 'unknown') return null;
  const factor = period === 'off-peak' ? 0.5 : 1;
  const scale = (rates: CostRates): CostRates => ({
    input: rates.input * factor,
    output: rates.output * factor,
    cacheRead: rates.cacheRead * factor,
    cacheWrite: rates.cacheWrite * factor,
    ...(rates.tiers
      ? {
          tiers: rates.tiers.map((tier) => ({
            ...scale(tier),
            inputTokensAbove: tier.inputTokensAbove,
          })),
        }
      : {}),
  });
  const rates = scale(
    price.provider === 'google' ? googleRatesForTime(price.model, price.rates, time) : price.rates,
  );
  const amount = estimateCost(usage, rates);
  return amount === null
    ? null
    : {
        model: price.model,
        provider: price.provider,
        timestamp,
        priceVersion:
          price.provider === 'deepseek'
            ? `${price.version}:deepseek-calendar-2026-2027-v2`
            : price.provider === 'google'
              ? `${price.version}:google-pricing-2026-11-18-v1`
              : price.version,
        rates,
        amount,
        period,
      };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Pi usage splits uncached input, cache reads and cache writes into separate fields. */
export function snapshotPiReply(message: unknown, timestamp: string): CostSnapshot | null {
  const reply = asObject(message);
  const usage = asObject(reply.usage);
  const model =
    typeof reply.responseModel === 'string' && reply.responseModel
      ? reply.responseModel
      : reply.model;
  if (reply.role !== 'assistant' || typeof model !== 'string') return null;
  const fields = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  if (
    !fields.every((value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  )
    return null;
  const [input, output, cacheRead, cacheWrite] = fields as [number, number, number, number];
  const longWrite = usage.cacheWrite1h;
  if (
    longWrite !== undefined &&
    (typeof longWrite !== 'number' || !Number.isSafeInteger(longWrite) || longWrite < 0)
  )
    return null;
  return makeCostSnapshot(model, timestamp, {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(typeof longWrite === 'number' ? { cacheWrite1h: longWrite } : {}),
  });
}

// OpenAI prompt_tokens includes cache hits and writes; required counts must be reported.
export function snapshotCapturedReply(
  model: unknown,
  usageValue: unknown,
  timestamp: string,
): CostSnapshot | null {
  if (typeof model !== 'string' || !model) return null;
  const usage = asObject(usageValue);
  const details = asObject(usage.prompt_tokens_details);
  const prompt = usage.prompt_tokens;
  const output = usage.completion_tokens;
  // usage 汇总与网页早已支持 cached_tokens；费用解析必须认同一个别名。
  const cacheRead =
    details.cached_tokens ??
    usage.prompt_cache_hit_tokens ??
    usage.cached_read_tokens ??
    usage.cached_tokens;
  // DeepSeek and Google Gemini bill cache hits, cache misses and output; no separate cache-write counter is needed.
  // https://api-docs.deepseek.com/quick_start/pricing
  // https://ai.google.dev/gemini-api/docs/pricing
  const provider = officialPrice(model)?.provider;
  const cacheWrite =
    details.cache_write_tokens ??
    usage.cache_creation_input_tokens ??
    usage.cache_write_tokens ??
    (provider === 'deepseek' || provider === 'google' ? 0 : undefined);
  const values = [prompt, output, cacheRead, cacheWrite];
  if (
    !values.every((value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  )
    return null;
  const [p, o, r, w] = values as [number, number, number, number];
  if (r + w > p) return null;
  return makeCostSnapshot(model, timestamp, {
    input: p - r - w,
    output: o,
    cacheRead: r,
    cacheWrite: w,
  });
}

export function estimateCost(usage: CostUsage, prices: CostRates): number | null {
  const valid = (value: number) => Number.isFinite(value) && value >= 0;
  const { input, output, cacheRead, cacheWrite } = usage;
  const longWrite = usage.cacheWrite1h ?? 0;
  if (![input, output, cacheRead, cacheWrite, longWrite].every(valid) || longWrite > cacheWrite)
    return null;
  const totalInput = input + cacheRead + cacheWrite;
  const tier = prices.tiers
    ?.filter((item) => valid(item.inputTokensAbove) && totalInput > item.inputTokensAbove)
    .reduce<(CostRates & { inputTokensAbove: number }) | undefined>(
      (best, item) => (!best || item.inputTokensAbove > best.inputTokensAbove ? item : best),
      undefined,
    );
  const rates = tier ?? prices;
  if (![rates.input, rates.output, rates.cacheRead, rates.cacheWrite].every(valid)) return null;
  return (
    (input * rates.input +
      output * rates.output +
      cacheRead * rates.cacheRead +
      (cacheWrite - longWrite) * rates.cacheWrite +
      longWrite * rates.input * 2) /
    1_000_000
  );
}
