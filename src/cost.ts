import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// 所有价格均为美元 / 百万 token，价格数据由调用方提供。
export interface CostRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: Array<CostRates & { inputTokensAbove: number }>;
}

export interface DynamicPriceCatalog {
  revision: string;
  updatedAt?: string;
  providers: Record<string, Record<string, CostRates>>;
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

export const costCacheVersion = `${catalog.revision}:deepseek-calendar-2026-2027-v2:lookup-v5:reconcile-v1:clone-v2:deepseek-cache-write-v1:google-pricing-2026-11-18-v1:openai-pricing-2026-11-18-v1:deepseek-flash-eco-v1:qualified-split-v2:pi-recorded-cost-v1:deepseek-flash-date-v1:google-cache-read-v1:xiaomi-cache-write-v1:anthropic-cache-1h-v1:magpie-qualified-v1:google-streaming-window-v1:routing-group-price-v1:effort-suffix-v1:pi-copy-dedup-v1:deepseek-fallback-v1`;

type CatalogEntry = { provider: string; model: string; version: string; rates: CostRates };

// Google 模型在 googleRatesForTime 中有精确的历史调价时间窗，动态目录不能覆盖其 2026-12 前基准价。
export const TIME_WINDOWED_GOOGLE_MODELS: ReadonlySet<string> = new Set([
  'gemini-2.5-pro',
  'gemini-3.6-flash',
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-robotics-er-2-preview',
  'gemini-robotics-er-2-streaming-preview',
]);

const catalogProviders = new Set(Object.keys(catalog.providers).map((p) => p.toLowerCase()));

function validRateNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function normalizeCostRates(raw: unknown): CostRates | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    !validRateNumber(obj.input) ||
    !validRateNumber(obj.output) ||
    !validRateNumber(obj.cacheRead) ||
    !validRateNumber(obj.cacheWrite)
  )
    return null;
  const base: CostRates = {
    input: obj.input,
    output: obj.output,
    cacheRead: obj.cacheRead,
    cacheWrite: obj.cacheWrite,
  };
  if (Array.isArray(obj.tiers) && obj.tiers.length > 0) {
    const tiers: Array<CostRates & { inputTokensAbove: number }> = [];
    for (const entry of obj.tiers) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const t = entry as Record<string, unknown>;
      if (
        !validRateNumber(t.inputTokensAbove) ||
        !validRateNumber(t.input) ||
        !validRateNumber(t.output) ||
        !validRateNumber(t.cacheRead) ||
        !validRateNumber(t.cacheWrite)
      )
        continue;
      tiers.push({
        inputTokensAbove: t.inputTokensAbove,
        input: t.input,
        output: t.output,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite,
      });
    }
    if (tiers.length > 0) base.tiers = tiers;
  }
  return base;
}

function hasPositiveRate(rates: CostRates): boolean {
  return (
    rates.input > 0 ||
    rates.output > 0 ||
    rates.cacheRead > 0 ||
    rates.cacheWrite > 0 ||
    Boolean(
      rates.tiers?.some((t) => t.input > 0 || t.output > 0 || t.cacheRead > 0 || t.cacheWrite > 0),
    )
  );
}

/** Normalize raw model entries synced from Pi's modelRegistry into a deterministic price overlay. */
export function normalizePiModelPrices(
  rawModels: unknown,
  updatedAt = new Date().toISOString(),
): DynamicPriceCatalog | null {
  if (!Array.isArray(rawModels)) return null;
  const providersMap = new Map<string, Map<string, CostRates>>();
  for (const item of rawModels) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const rawProvider =
      typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : '';
    const provider = rawProvider === 'z-ai' ? 'zai' : rawProvider;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!provider || !id || provider.length > 100 || id.length > 200) continue;
    const cost = normalizeCostRates(entry.cost);
    if (!cost || !hasPositiveRate(cost)) continue;
    let bucket = providersMap.get(provider);
    if (!bucket) {
      bucket = new Map();
      providersMap.set(provider, bucket);
    }
    bucket.set(id, cost);
  }
  const providers: Record<string, Record<string, CostRates>> = {};
  for (const provider of [...providersMap.keys()].sort()) {
    const models = providersMap.get(provider);
    if (!models?.size) continue;
    const sorted: Record<string, CostRates> = {};
    for (const id of [...models.keys()].sort()) {
      const rate = models.get(id);
      if (rate) sorted[id] = rate;
    }
    providers[provider] = sorted;
  }
  if (!Object.keys(providers).length) return null;
  const revision = createHash('sha256')
    .update(JSON.stringify(providers))
    .digest('hex')
    .slice(0, 12);
  return { revision, updatedAt, providers };
}

const DEEPSEEK_FLASH_PATTERN =
  /^(?:deepseek\/)?deepseek(?:-v4\.1|-4\.1)-flash(?:-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))?(?:-cm)?(?:-eco)?$/i;

function buildCatalogIndex(dynamic: DynamicPriceCatalog | null) {
  const byModel = new Map<string, CatalogEntry[]>();
  const byQualified = new Map<string, CatalogEntry[]>();
  const builtinOwnerByModel = new Map<string, string>();
  const builtinQualifiedKeys = new Set<string>();
  const setOrAppend = (map: Map<string, CatalogEntry[]>, key: string, entry: CatalogEntry) => {
    const bucket = map.get(key);
    if (!bucket) {
      map.set(key, [entry]);
      return;
    }
    const existingIdx = bucket.findIndex(
      (item) =>
        item.provider.toLowerCase() === entry.provider.toLowerCase() &&
        item.model.toLowerCase() === entry.model.toLowerCase(),
    );
    if (existingIdx >= 0) bucket[existingIdx] = entry;
    else bucket.push(entry);
  };
  for (const [provider, models] of Object.entries(catalog.providers)) {
    for (const [id, rates] of Object.entries(models)) {
      const entry: CatalogEntry = { provider, model: id, version: catalog.revision, rates };
      const modelLower = id.toLowerCase();
      const qualifiedLower = `${provider}/${id}`.toLowerCase();
      setOrAppend(byModel, modelLower, entry);
      setOrAppend(byQualified, qualifiedLower, entry);
      builtinQualifiedKeys.add(qualifiedLower);
      if (!builtinOwnerByModel.has(modelLower))
        builtinOwnerByModel.set(modelLower, provider.toLowerCase());
    }
  }
  if (dynamic) {
    const dynamicVersion = `pi-sync:${dynamic.revision}`;
    for (const [provider, models] of Object.entries(dynamic.providers)) {
      const providerLower = provider.toLowerCase();
      for (const [id, rates] of Object.entries(models)) {
        if (!hasPositiveRate(rates)) continue;
        if (
          providerLower === 'google' &&
          TIME_WINDOWED_GOOGLE_MODELS.has(id) &&
          catalog.providers.google?.[id]
        ) {
          continue;
        }
        const entry: CatalogEntry = { provider, model: id, version: dynamicVersion, rates };
        const modelLower = id.toLowerCase();
        setOrAppend(byQualified, `${provider}/${id}`.toLowerCase(), entry);
        // 内置已归属某原厂的模型 ID 或限定名，不让第三方网关/聚合商覆盖其未限定索引，
        // 避免如 `magpie` 下的 `xiaomi/mimo-v2.6-flash` 或 `opendesign/deepseek-v4.1-flash-1214` 屏蔽原厂规则。
        const builtinOwner = builtinOwnerByModel.get(modelLower);
        const shadowsBuiltinQualified = builtinQualifiedKeys.has(modelLower);
        const parsedId = modelLower.includes('/') ? splitQualifiedModel(id) : null;
        const parsedTailLower = parsedId ? parsedId.model.toLowerCase() : '';
        const shadowsBuiltinViaGateway =
          parsedId !== null &&
          (DEEPSEEK_FLASH_PATTERN.test(parsedTailLower) ||
            builtinOwnerByModel.has(parsedTailLower) ||
            builtinQualifiedKeys.has(parsedTailLower));
        if (
          (!builtinOwner || builtinOwner === providerLower) &&
          !shadowsBuiltinQualified &&
          !shadowsBuiltinViaGateway
        ) {
          setOrAppend(byModel, modelLower, entry);
        }
      }
    }
  }
  return { byModel, byQualified };
}

let dynamicCatalog: DynamicPriceCatalog | null = null;
// 目录在启动时只建一次索引；Pi 扩展同步更新模型价格时热重建索引。
let catalogIndex = buildCatalogIndex(null);

export function setDynamicPriceCatalog(next: DynamicPriceCatalog | null): boolean {
  const prevRev = dynamicCatalog?.revision ?? null;
  const nextRev = next?.revision ?? null;
  if (prevRev === nextRev) return false;
  dynamicCatalog = next;
  catalogIndex = buildCatalogIndex(next);
  return true;
}

export function getDynamicPriceCatalog(): DynamicPriceCatalog | null {
  return dynamicCatalog;
}

export function effectiveCostCacheVersion(): string {
  return dynamicCatalog
    ? `${costCacheVersion}:pi-sync-${dynamicCatalog.revision}`
    : costCacheVersion;
}

const GOOGLE_RESOURCE_PREFIXES: ReadonlyArray<[string, string | undefined]> = [
  ['google-vertex/publishers/google/models/', 'google-vertex'],
  ['google-vertex/models/', 'google-vertex'],
  ['google/models/', 'google'],
  ['models/', undefined],
];

const GOOGLE_MODEL_ALIASES: Record<string, string> = {
  'gemini-3-flash': 'google/gemini-3-flash-preview',
  'gemini-3.1-pro': 'google/gemini-3.1-pro-preview',
};

export interface QualifiedModel {
  /** Provider prefix before `/`, when explicitly encoded in the model string. */
  provider?: string;
  /** Model segment after stripping provider (and nested catalog vendor / Google resource) prefixes. */
  model: string;
  /** Raw remainder after the provider prefix when split; preserves nested vendor when present. */
  rest: string;
  /** True when the input used a Google `models/...` resource path. */
  googleResource: boolean;
  /** Set when the input names a routing group (`group/<id>` or `magpie/group/<id>`), never a provider. */
  routingGroup?: string;
}

/**
 * Split `<provider>/<model>` or 3-layer `<gateway>/<provider>/<model>` names such as:
 * - `opendesign/deepseek-v4.1-flash-eco` → provider `opendesign`, model `deepseek-v4.1-flash-eco`
 * - `commandcode/deepseek/deepseek-v4.1-flash` → provider `commandcode`, model `deepseek-v4.1-flash`
 * - `magpie/opendesign/deepseek-v4.1-flash-eco` → provider `opendesign`, model `deepseek-v4.1-flash-eco`
 * - `group/sol` or `magpie/group/sol` → routingGroup `group/sol` (NOT a provider!)
 * - `google-vertex/publishers/google/models/...` → provider `google-vertex`, model `...`
 */
export function splitQualifiedModel(raw: string): QualifiedModel {
  let trimmed = raw.trim();
  // Unwrap leading `magpie/` gateway wrapper when followed by a nested route/provider/model.
  if (trimmed.toLowerCase().startsWith('magpie/')) {
    const inner = trimmed.slice('magpie/'.length).trim();
    if (inner.includes('/')) trimmed = inner;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('group/') && trimmed.length > 'group/'.length) {
    return {
      model: trimmed,
      rest: trimmed,
      googleResource: false,
      routingGroup: trimmed,
    };
  }
  for (const [prefix, provider] of GOOGLE_RESOURCE_PREFIXES) {
    if (lower.startsWith(prefix)) {
      const model = trimmed.slice(prefix.length).trim();
      return {
        ...(provider ? { provider } : {}),
        model: model || trimmed,
        rest: model || trimmed,
        googleResource: true,
      };
    }
  }
  const slash = trimmed.indexOf('/');
  if (slash > 0 && slash < trimmed.length - 1) {
    const first = trimmed.slice(0, slash).trim();
    const rest = trimmed.slice(slash + 1).trim();
    if (first && rest) {
      const innerSlash = rest.indexOf('/');
      if (innerSlash > 0 && innerSlash < rest.length - 1) {
        const second = rest.slice(0, innerSlash).trim();
        const third = rest.slice(innerSlash + 1).trim();
        const secondLower = second.toLowerCase();
        if (second && third && secondLower !== 'models') {
          if (catalogProviders.has(secondLower) || secondLower === 'z-ai') {
            return { provider: first, model: third, rest, googleResource: false };
          }
          // Non-catalog middle segment (e.g. `org/subprovider/model`): keep compound provider and leaf model.
          const lastSlash = rest.lastIndexOf('/');
          const leaf = rest.slice(lastSlash + 1).trim();
          const compound = `${first}/${rest.slice(0, lastSlash).trim()}`;
          if (leaf && !rest.toLowerCase().includes('/models/')) {
            return { provider: compound, model: leaf, rest: leaf, googleResource: false };
          }
        }
      }
      return { provider: first, model: rest, rest, googleResource: false };
    }
  }
  return { model: trimmed, rest: trimmed, googleResource: false };
}

const REASONING_EFFORT_SUFFIX_RE = /-(?:minimal|low|medium|high|xhigh)$/i;

function resolveCatalogCanonical(name: string): string {
  if (DEEPSEEK_FLASH_PATTERN.test(name)) return 'deepseek/deepseek-flash';
  if (name.startsWith('z-ai/')) return `zai/${name.slice(5)}`;
  return GOOGLE_MODEL_ALIASES[name] ?? name;
}

function lookupCatalogExact(candidate: string): CatalogEntry | null {
  const name = candidate.trim().toLowerCase();
  if (!name) return null;
  const canonical = resolveCatalogCanonical(name);
  // 精确限定名优先命中 byQualified，避免网关型动态条目在 byModel 中造成歧义。
  const qualified = canonical.includes('/') ? (catalogIndex.byQualified.get(canonical) ?? []) : [];
  const candidates =
    qualified.length === 1
      ? qualified
      : [
          ...new Set([
            ...(catalogIndex.byModel.get(canonical) ?? []),
            ...(catalogIndex.byQualified.get(canonical) ?? []),
          ]),
        ];
  if (candidates.length !== 1) return null;
  const result = candidates[0];
  if (!result) return null;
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

function lookupCatalog(candidate: string): CatalogEntry | null {
  const exact = lookupCatalogExact(candidate);
  if (exact) return exact;
  const trimmed = candidate.trim();
  if (REASONING_EFFORT_SUFFIX_RE.test(trimmed)) {
    const base = trimmed.replace(REASONING_EFFORT_SUFFIX_RE, '');
    if (base && !base.endsWith('/')) return lookupCatalogExact(base);
  }
  return null;
}

// 先按完整限定名精确匹配，再按 `<provider>/<model>` 拆出模型部分匹配原厂价格目录。
export function officialPrice(model: string): CatalogEntry | null {
  const parsed = splitQualifiedModel(model);
  // 路由组是虚拟分组，任何目录（含动态同步）都不能为其定价。
  if (parsed.routingGroup) return null;
  const direct = lookupCatalog(model);
  if (direct) return direct;
  // `magpie/` 网关包裹原厂限定名时，先尝试解包后的完整限定名，保持跨厂限制不变。
  const trimmed = model.trim();
  if (trimmed.toLowerCase().startsWith('magpie/')) {
    const inner = trimmed.slice('magpie/'.length).trim();
    if (inner.includes('/')) {
      const unwrapped = lookupCatalog(inner);
      if (unwrapped) return unwrapped;
    }
  }
  if (parsed.googleResource) {
    const tail = parsed.model.toLowerCase();
    const result = lookupCatalog(GOOGLE_MODEL_ALIASES[tail] ?? `google/${tail}`);
    return result?.provider === 'google' ? result : null;
  }
  if (!parsed.provider) return null;
  const providerLower = parsed.provider.toLowerCase();
  const rootProvider = providerLower.split('/')[0] ?? providerLower;
  // 已知原厂前缀（如 openai/xxx、google/xxx）未精确命中时不能跨厂借用其他原厂价格。
  if (catalogProviders.has(providerLower) || catalogProviders.has(rootProvider)) return null;
  // 非 Google 通道不接受 `models/...` 资源路径。
  if (parsed.rest.toLowerCase().startsWith('models/')) return null;
  const byRest = lookupCatalog(parsed.rest);
  if (byRest) return byRest;
  return parsed.model !== parsed.rest ? lookupCatalog(parsed.model) : null;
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
  if (holiday === undefined) {
    if (holidays) {
      const date = local.toISOString().slice(5, 10);
      holiday = holidays.some(
        ([start, end]) => start !== undefined && end !== undefined && date >= start && date <= end,
      );
    } else {
      // Beyond the built-in statutory holiday calendar (e.g. 2028+), fall back to the
      // standard weekday/weekend schedule rather than failing all weekday pricing as unknown.
      return 'peak';
    }
  }
  return holiday ? 'off-peak' : 'peak';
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

export interface ResolvedModelRates {
  model: string;
  provider: string;
  version: string;
  period: string;
  rates: CostRates;
}

function resolveBaseModelRates(
  model: string,
  timestamp: string,
  holiday?: boolean,
): ResolvedModelRates | null {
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
  return {
    model: price.model,
    provider: price.provider,
    version: price.version,
    period,
    rates,
  };
}

/** Pick active tiered rates for a given total input token size. */
export function selectRateTier(prices: CostRates, totalInputTokens: number): CostRates {
  const valid = (value: number) => Number.isFinite(value) && value >= 0;
  const tier = prices.tiers
    ?.filter((item) => valid(item.inputTokensAbove) && totalInputTokens > item.inputTokensAbove)
    .reduce<(CostRates & { inputTokensAbove: number }) | undefined>(
      (best, item) => (!best || item.inputTokensAbove > best.inputTokensAbove ? item : best),
      undefined,
    );
  return tier ?? prices;
}

/** Resolve active USD / 1M-token rates for a model at a timestamp and context size. */
export function resolveEffectiveRates(
  model: string,
  timestamp: string,
  totalInputTokens = 0,
  holiday?: boolean,
): ResolvedModelRates | null {
  const resolved = resolveBaseModelRates(model, timestamp, holiday);
  if (!resolved) return null;
  return {
    ...resolved,
    rates: selectRateTier(resolved.rates, totalInputTokens),
  };
}

export function makeCostSnapshot(
  model: string,
  timestamp: string,
  usage: CostUsage,
  holiday?: boolean,
): CostSnapshot | null {
  const resolved = resolveBaseModelRates(model, timestamp, holiday);
  if (!resolved) return null;
  const { provider, rates, period, version } = resolved;
  const amount = estimateCost(usage, rates);
  return amount === null
    ? null
    : {
        model: resolved.model,
        provider,
        timestamp,
        priceVersion:
          provider === 'deepseek'
            ? `${version}:deepseek-calendar-2026-2027-v2`
            : provider === 'google'
              ? `${version}:google-pricing-2026-11-18-v1`
              : version,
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

function extractPiRecordedCost(
  reply: Record<string, unknown>,
  usage: Record<string, unknown>,
  model: string,
  timestamp: string,
  requireProviderBilled: boolean,
): CostSnapshot | null {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return null;
  const recorded = asObject(usage.cost);
  const total = recorded.total;
  if (typeof total !== 'number' || !Number.isFinite(total)) return null;
  const fromProvider = recorded.totalFromProvider === true;
  if (requireProviderBilled) {
    if (!fromProvider || total < 0) return null;
  } else if (total <= 0) {
    return null;
  }
  const rateFromPart = (costPart: unknown, tokenCount: unknown): number => {
    if (
      typeof costPart === 'number' &&
      Number.isFinite(costPart) &&
      costPart >= 0 &&
      typeof tokenCount === 'number' &&
      Number.isFinite(tokenCount) &&
      tokenCount > 0
    ) {
      return (costPart * 1_000_000) / tokenCount;
    }
    return 0;
  };
  const parsed = splitQualifiedModel(model);
  const provider =
    typeof reply.provider === 'string' && reply.provider.trim()
      ? reply.provider.trim()
      : (parsed.provider ?? 'pi');
  return {
    model: parsed.model || model,
    provider,
    timestamp,
    priceVersion: fromProvider ? 'pi-provider-billed-v1' : 'pi-recorded-cost-v1',
    rates: {
      input: rateFromPart(recorded.input, usage.input),
      output: rateFromPart(recorded.output, usage.output),
      cacheRead: rateFromPart(recorded.cacheRead, usage.cacheRead),
      cacheWrite: rateFromPart(recorded.cacheWrite, usage.cacheWrite),
    },
    amount: total,
    period: fromProvider ? 'provider-billed' : 'pi-recorded',
  };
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
  // 供应商直接返回实报账单时优先采用，避免目录估算偏离实际计费。
  const providerBilled = extractPiRecordedCost(reply, usage, model, timestamp, true);
  if (providerBilled) return providerBilled;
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
  const costUsage: CostUsage = {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(typeof longWrite === 'number' ? { cacheWrite1h: longWrite } : {}),
  };
  // 方案 A：优先使用「内置 + Pi 同步目录 + 峰谷/调价规则」估算，目录未命中时回退采用 Pi 记录自带的 usage.cost。
  let estimated = makeCostSnapshot(model, timestamp, costUsage);
  if (
    !estimated &&
    !model.includes('/') &&
    typeof reply.provider === 'string' &&
    reply.provider.trim()
  ) {
    estimated = makeCostSnapshot(`${reply.provider.trim()}/${model}`, timestamp, costUsage);
  }
  if (estimated) return estimated;
  return extractPiRecordedCost(reply, usage, model, timestamp, false);
}

// OpenAI prompt_tokens includes cache hits and writes; required counts must be reported.
export function snapshotCapturedReply(
  model: unknown,
  usageValue: unknown,
  timestamp: string,
  providerHint?: unknown,
): CostSnapshot | null {
  if (typeof model !== 'string' || !model) return null;
  const usage = asObject(usageValue);
  const piUsage = asObject(usage.pi);
  const normalizedHint =
    typeof providerHint === 'string' && providerHint.trim() ? providerHint.trim() : undefined;
  const replyMeta = normalizedHint ? { provider: normalizedHint } : {};
  // Pi 历史/离线补录在 usage.pi 中保留了原始 Pi usage；供应商直接返回实报账单时优先采用。
  const providerBilled = extractPiRecordedCost(replyMeta, piUsage, model, timestamp, true);
  if (providerBilled) return providerBilled;
  const details = asObject(usage.prompt_tokens_details);
  const prompt = usage.prompt_tokens;
  const output = usage.completion_tokens;
  const provider = officialPrice(model)?.provider;
  // usage 汇总与网页早已支持 cached_tokens；费用解析必须认同一个别名。
  // Google Gemini 无缓存命中时会省略 cachedContentTokenCount / cached_tokens，缺省按 0 处理。
  const cacheRead =
    details.cached_tokens ??
    usage.prompt_cache_hit_tokens ??
    usage.cached_read_tokens ??
    usage.cached_tokens ??
    (provider === 'google' ? 0 : undefined);
  // DeepSeek, Google Gemini, and Xiaomi MiMo bill cache hits, cache misses, and output without a separate cache-write fee.
  // https://api-docs.deepseek.com/quick_start/pricing
  // https://ai.google.dev/gemini-api/docs/pricing
  const cacheWrite =
    details.cache_write_tokens ??
    usage.cache_creation_input_tokens ??
    usage.cache_write_tokens ??
    (provider === 'deepseek' || provider === 'google' || provider === 'xiaomi' ? 0 : undefined);
  const values = [prompt, output, cacheRead, cacheWrite];
  if (
    !values.every((value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  )
    return null;
  const [p, o, r, w] = values as [number, number, number, number];
  if (r + w > p) return null;
  const nativeLongWrite = asObject(usage.cache_creation).ephemeral_1h_input_tokens;
  const longWrite = piUsage.cacheWrite1h !== undefined ? piUsage.cacheWrite1h : nativeLongWrite;
  if (
    longWrite !== undefined &&
    (typeof longWrite !== 'number' ||
      !Number.isSafeInteger(longWrite) ||
      longWrite < 0 ||
      longWrite > w)
  )
    return null;
  const costUsage: CostUsage = {
    input: p - r - w,
    output: o,
    cacheRead: r,
    cacheWrite: w,
    ...(typeof longWrite === 'number' ? { cacheWrite1h: longWrite } : {}),
  };
  // 方案 A：优先使用「内置 + Pi 同步目录 + 峰谷/调价规则」估算，目录未命中时回退采用 Pi 记录自带的 usage.cost。
  let estimated = makeCostSnapshot(model, timestamp, costUsage);
  if (!estimated && !model.includes('/') && normalizedHint) {
    estimated = makeCostSnapshot(`${normalizedHint}/${model}`, timestamp, costUsage);
  }
  if (estimated) return estimated;
  return extractPiRecordedCost(replyMeta, piUsage, model, timestamp, false);
}

export function estimateCost(usage: CostUsage, prices: CostRates): number | null {
  const valid = (value: number) => Number.isFinite(value) && value >= 0;
  const { input, output, cacheRead, cacheWrite } = usage;
  const longWrite = usage.cacheWrite1h ?? 0;
  if (![input, output, cacheRead, cacheWrite, longWrite].every(valid) || longWrite > cacheWrite)
    return null;
  const totalInput = input + cacheRead + cacheWrite;
  const rates = selectRateTier(prices, totalInput);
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
