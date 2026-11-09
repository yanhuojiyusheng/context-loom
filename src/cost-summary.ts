import { officialPrice } from './cost.ts';

export interface CostRecord {
  responseId?: unknown;
  responseModel?: unknown;
  branchId?: unknown;
  historyParentId?: unknown;
  complete?: unknown;
  createdAt?: unknown;
  usage?: unknown;
  cost?: unknown;
  model?: unknown;
}
export interface ModelUsage {
  day: string;
  model: string;
  tokens: number;
  tokenCount: number;
  amount: number;
  costCount: number;
  count: number;
}
export interface CostTotal {
  amount: number;
  covered: number;
  count: number;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function tokens(usage: unknown): [number | undefined, number | undefined, number | undefined] {
  const data = object(usage),
    detail = object(data.prompt_tokens_details);
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  return [
    count(data.prompt_tokens),
    [
      detail.cached_tokens,
      data.prompt_cache_hit_tokens,
      data.cached_read_tokens,
      data.cached_tokens,
    ]
      .map(count)
      .find((x) => x !== undefined),
    count(data.completion_tokens),
  ];
}
/** 两侧口径相同，只用另一方补齐缺失的字段，不覆盖已知值。 */
function mergedUsage(primary: unknown, secondary: unknown): unknown {
  const left = object(primary),
    right = object(secondary);
  // 捕获侧没有 usage 时才整份沿用历史；有两份时只补缺，不丢任何已知字段。
  if (typeof primary !== 'object' || primary === null) return secondary ?? primary;
  if (!Object.keys(right).length) return primary;
  const [prompt, cached, output] = tokens(primary);
  const [otherPrompt, otherCached, otherOutput] = tokens(secondary);
  const patch = {
    ...(prompt === undefined && otherPrompt !== undefined ? { prompt_tokens: otherPrompt } : {}),
    ...(cached === undefined && otherCached !== undefined ? { cached_tokens: otherCached } : {}),
    ...(output === undefined && otherOutput !== undefined
      ? { completion_tokens: otherOutput }
      : {}),
  };
  return Object.keys(patch).length ? { ...left, ...patch } : primary;
}
function priced(cost: unknown): boolean {
  const amount = object(cost).amount;
  return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0;
}
/** 历史可能只记路由别名；费用跟着可定价的模型走，两边都不可定价时保留捕获侧原名。 */
function attributedModel(historyModel: unknown, capturedModel: unknown): unknown {
  const known = (model: unknown) =>
    typeof model === 'string' && model.trim() !== '' && officialPrice(model) !== null;
  return known(capturedModel) || !known(historyModel)
    ? (capturedModel ?? historyModel)
    : historyModel;
}
function matches(history: CostRecord, actual: CostRecord): boolean {
  if (
    typeof history.responseId === 'string' &&
    history.responseId &&
    typeof actual.responseId === 'string' &&
    actual.responseId
  )
    return history.responseId === actual.responseId;
  if (!history.historyParentId || history.historyParentId !== actual.branchId || !actual.complete)
    return false;
  const left = tokens(history.usage),
    right = tokens(actual.usage);
  const h = Date.parse(String(history.createdAt ?? '')),
    a = Date.parse(String(actual.createdAt ?? ''));
  return (
    Number.isFinite(h) &&
    Number.isFinite(a) &&
    h >= a &&
    left.every((x, i) => x !== undefined && x === right[i])
  );
}
/** Count a reply once only when both sides have exactly one matching candidate. */
export function reconcileSessionRecords(history: CostRecord[], actual: CostRecord[]): CostRecord[] {
  const key = (item: CostRecord, isHistory: boolean) => {
    const branch = isHistory ? item.historyParentId : item.branchId;
    const parts = tokens(item.usage);
    return branch && (isHistory || item.complete) && parts.every((x) => x !== undefined)
      ? JSON.stringify([branch, ...parts])
      : undefined;
  };
  const makeIndex = (items: CostRecord[], isHistory: boolean) => {
    const ids = new Map<string, number[]>(),
      keys = new Map<string, number[]>();
    const add = (map: Map<string, number[]>, value: string, i: number) => {
      const bucket = map.get(value);
      if (bucket) bucket.push(i);
      else map.set(value, [i]);
    };
    items.forEach((item, i) => {
      if (typeof item.responseId === 'string' && item.responseId) add(ids, item.responseId, i);
      const k = key(item, isHistory);
      if (k) add(keys, k, i);
    });
    return { ids, keys };
  };
  const actualIndex = makeIndex(actual, false),
    historyIndex = makeIndex(history, true);
  const candidates = (item: CostRecord, isHistory: boolean): number[] => {
    const index = isHistory ? actualIndex : historyIndex,
      others = isHistory ? actual : history;
    const k = key(item, isHistory);
    const choices = new Set([
      ...(typeof item.responseId === 'string' ? (index.ids.get(item.responseId) ?? []) : []),
      ...(k ? (index.keys.get(k) ?? []) : []),
    ]);
    return [...choices].filter((i) => {
      const other = others[i];
      return other !== undefined && (isHistory ? matches(item, other) : matches(other, item));
    });
  };
  const historyMatches = history.map((item) => candidates(item, true));
  const actualMatches = actual.map((item) => candidates(item, false));
  const values: CostRecord[] = [];
  for (const [i, item] of history.entries()) {
    const target = historyMatches[i];
    const only = target?.length === 1 ? target[0] : undefined;
    if (only !== undefined && actualMatches[only]?.length === 1) continue;
    values.push(item);
  }
  for (const [i, item] of actual.entries()) {
    const candidates = actualMatches[i];
    const h = candidates?.length === 1 ? candidates[0] : undefined;
    const matched = h !== undefined && historyMatches[h]?.length === 1 ? history[h] : undefined;
    const cost = item.cost ?? matched?.cost;
    // 历史价格快照只能和它自己的模型一起用，否则页面会拿捕获模型解释历史金额。
    const model = !matched
      ? item.model
      : item.cost === undefined && priced(matched.cost)
        ? matched.model
        : attributedModel(matched.model, item.model);
    values.push({
      ...item,
      ...(matched ?? {}),
      // 历史里不完整的 usage（例如只有 prompt_tokens）不能盖掉更完整的捕获 usage。
      ...(matched ? { usage: mergedUsage(item.usage, matched.usage) } : {}),
      ...(model === undefined ? {} : { model }),
      cost,
    });
  }
  return values;
}

export function modelLabel(record: CostRecord): string {
  const candidates = [object(record.cost).model, record.responseModel, record.model]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .map((value) => value.trim());
  for (const candidate of candidates) {
    const price = officialPrice(candidate);
    if (price) return price.model;
  }
  return candidates[0] ?? '未知模型';
}

export function modelUsageByDay(records: readonly CostRecord[]): ModelUsage[] {
  const groups = new Map<string, ModelUsage>();
  for (const record of records) {
    const time = typeof record.createdAt === 'string' ? Date.parse(record.createdAt) : NaN;
    if (!Number.isFinite(time)) continue;
    const day = new Date(time).toISOString().slice(0, 10);
    const model = modelLabel(record);
    const key = JSON.stringify([day, model]);
    const bucket = groups.get(key) ?? {
      day,
      model,
      tokens: 0,
      tokenCount: 0,
      amount: 0,
      costCount: 0,
      count: 0,
    };
    bucket.count++;
    const [input, , output] = tokens(record.usage);
    if (input !== undefined && output !== undefined) {
      bucket.tokens += input + output;
      bucket.tokenCount++;
    }
    const amount = object(record.cost).amount;
    if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
      bucket.amount += amount;
      bucket.costCount++;
    }
    groups.set(key, bucket);
  }
  return [...groups.values()].sort(
    (a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model),
  );
}

export function sumUsage(records: readonly CostRecord[]) {
  const result = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    pairedInputTokens: 0,
    inputCount: 0,
    outputCount: 0,
    totalCount: 0,
    cachedCount: 0,
  };
  for (const record of records) {
    const [input, cached, output] = tokens(record.usage);
    if (input !== undefined) {
      result.inputTokens += input;
      result.inputCount++;
    }
    if (output !== undefined) {
      result.outputTokens += output;
      result.outputCount++;
    }
    if (input !== undefined && output !== undefined) {
      result.totalTokens += input + output;
      result.totalCount++;
    }
    if (input !== undefined && cached !== undefined && cached <= input) {
      result.cachedTokens += cached;
      result.pairedInputTokens += input;
      result.cachedCount++;
    }
  }
  return result;
}

export function sumSessionCosts(history: CostRecord[], actual: CostRecord[]): CostTotal {
  const values = reconcileSessionRecords(history, actual);
  let amount = 0,
    covered = 0;
  for (const value of values) {
    const candidate = object(value.cost).amount;
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
      amount += candidate;
      covered++;
    }
  }
  return { amount, covered, count: values.length };
}
