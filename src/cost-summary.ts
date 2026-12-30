import { officialPrice, splitQualifiedModel } from './cost.ts';

export interface CostRecord {
  source?: unknown;
  responseId?: unknown;
  responseModel?: unknown;
  branchId?: unknown;
  historyParentId?: unknown;
  complete?: unknown;
  createdAt?: unknown;
  usage?: unknown;
  cost?: unknown;
  model?: unknown;
  provider?: unknown;
  upstream?: unknown;
}
export interface ModelUsage {
  day: string;
  provider: string;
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
function responseIdOf(record: CostRecord): string | undefined {
  return typeof record.responseId === 'string' && record.responseId ? record.responseId : undefined;
}
function replyModels(record: CostRecord): string[] {
  return [
    ...new Set(
      [nonEmptyString(record.model), nonEmptyString(record.responseModel)].filter(
        (value): value is string => value !== undefined,
      ),
    ),
  ];
}
function replyProvider(record: CostRecord): string | undefined {
  return nonEmptyString(record.provider);
}
function unknownResponseIdPairCompatible(offline: CostRecord, history: CostRecord): boolean {
  const actualTime = Date.parse(String(offline.createdAt ?? '')),
    historyTime = Date.parse(String(history.createdAt ?? ''));
  if (!Number.isFinite(actualTime) || !Number.isFinite(historyTime) || historyTime < actualTime)
    return false;
  const offlineModels = replyModels(offline),
    historyModels = replyModels(history);
  if (
    offlineModels.length &&
    historyModels.length &&
    !offlineModels.some((model) => historyModels.includes(model))
  )
    return false;
  const offlineProvider = replyProvider(offline),
    historyProvider = replyProvider(history);
  return !(offlineProvider && historyProvider && offlineProvider !== historyProvider);
}
/**
 * Keep the captured offline archive when one reply has exactly one complete
 * pi-offline copy and one complete pi-history copy on the same branch.
 * Missing response IDs pair only on identical complete token usage, and stay
 * ambiguous unless time and model/provider evidence is compatible too.
 */
function piOfflineHistoryPairCompatible(offline: CostRecord, history: CostRecord): boolean {
  if (offline.complete !== true || history.complete !== true) return false;
  const validIdForm = (record: CostRecord) =>
    record.responseId === undefined ||
    record.responseId === null ||
    record.responseId === '' ||
    responseIdOf(record) !== undefined;
  if (!validIdForm(offline) || !validIdForm(history)) return false;
  const offlineId = responseIdOf(offline),
    historyId = responseIdOf(history);
  if (offlineId && historyId)
    return offlineId === historyId && (offline.branchId ?? null) === (history.branchId ?? null);
  const branch = nonEmptyString(offline.branchId);
  if (!branch || nonEmptyString(history.branchId) !== branch) return false;
  const left = tokens(offline.usage),
    right = tokens(history.usage);
  if (!left.every((value, i) => value !== undefined && value === right[i])) return false;
  return unknownResponseIdPairCompatible(offline, history);
}
function dedupePiOfflineHistoryPairs(
  actual: CostRecord[],
  historyRecords: CostRecord[],
): CostRecord[] {
  const offline: number[] = [],
    history: number[] = [];
  actual.forEach((record, index) => {
    if (record.complete !== true) return;
    if (record.source === 'pi-offline') offline.push(index);
    else if (record.source === 'pi-history') history.push(index);
  });
  if (!offline.length || !history.length) return actual;
  const compatible = (off: CostRecord, hist: CostRecord): boolean => {
    if (!piOfflineHistoryPairCompatible(off, hist)) return false;
    if (Boolean(responseIdOf(off)) === Boolean(responseIdOf(hist))) return true;
    return historyRecords.some((entry) => matches(entry, off) && matches(entry, hist));
  };
  const skipped = new Set<number>();
  for (const historyIndex of history) {
    const hist = actual[historyIndex];
    if (!hist) continue;
    const matches = offline.filter((index) => {
      const off = actual[index];
      return off !== undefined && compatible(off, hist);
    });
    const only = matches.length === 1 ? matches[0] : undefined;
    if (only === undefined) continue;
    const off = actual[only];
    if (!off) continue;
    const reciprocal = history.filter((index) => {
      const candidate = actual[index];
      return candidate !== undefined && compatible(off, candidate);
    });
    if (reciprocal.length === 1) skipped.add(historyIndex);
  }
  return skipped.size ? actual.filter((_, i) => !skipped.has(i)) : actual;
}

export type ReconciledSessionRecords = {
  records: CostRecord[];
  unmatchedHistory: CostRecord[];
};

/** Count a reply once only when both sides have exactly one matching candidate. */
export function reconcileSessionRecords(history: CostRecord[], actual: CostRecord[]): CostRecord[] {
  return reconcileSessionRecordsWithUnmatched(history, actual).records;
}

export function reconcileSessionRecordsWithUnmatched(
  history: CostRecord[],
  actual: CostRecord[],
): ReconciledSessionRecords {
  return reconcileUniqueSessionRecords(history, dedupePiOfflineHistoryPairs(actual, history));
}

function reconcileUniqueSessionRecords(
  history: CostRecord[],
  actual: CostRecord[],
): ReconciledSessionRecords {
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
  const unmatchedHistory: CostRecord[] = [];
  for (const [i, item] of history.entries()) {
    const target = historyMatches[i];
    const only = target?.length === 1 ? target[0] : undefined;
    if (only !== undefined && actualMatches[only]?.length === 1) continue;
    unmatchedHistory.push(item);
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
    const provider = nonEmptyString(item.provider) ?? nonEmptyString(matched?.provider);
    values.push({
      ...item,
      ...(matched ?? {}),
      // 历史里不完整的 usage（例如只有 prompt_tokens）不能盖掉更完整的捕获 usage。
      ...(matched ? { usage: mergedUsage(item.usage, matched.usage) } : {}),
      ...(model === undefined ? {} : { model }),
      ...(provider === undefined ? {} : { provider }),
      cost,
    });
  }
  return { records: values, unmatchedHistory };
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

const MODEL_PREFIX_PROVIDERS: ReadonlyArray<[RegExp, string]> = [
  [/^claude(?:[-_.]|$)/i, 'anthropic'],
  [/^(?:gpt[-_.]|o[134](?:[-_.]|$)|codex(?:[-_.]|$)|chatgpt)/i, 'openai'],
  [/^(?:gemini|gemma)(?:[-_.]|$)/i, 'google'],
  [/^deepseek(?:[-_.]|$)/i, 'deepseek'],
  [/^glm(?:[-_.]|$)/i, 'zai'],
  [/^grok(?:[-_.]|$)/i, 'xai'],
  [/^(?:kimi|moonshot)(?:[-_.]|$)/i, 'moonshotai'],
  [/^minimax(?:[-_.]|$)/i, 'minimax'],
  [/^(?:mistral|codestral|pixtral|ministral)(?:[-_.]|$)/i, 'mistral'],
  [/^mimo(?:[-_.]|$)/i, 'xiaomi'],
  [/^(?:qwen|qwq)(?:[-_.\d]|$)/i, 'qwen'],
];

const UPSTREAM_HOST_PROVIDERS: Readonly<Record<string, string>> = {
  'api.anthropic.com': 'anthropic',
  'api.openai.com': 'openai',
  'generativelanguage.googleapis.com': 'google',
  'api.deepseek.com': 'deepseek',
  'api.x.ai': 'xai',
  'api.mistral.ai': 'mistral',
  'api.moonshot.cn': 'moonshotai',
  'api.moonshot.ai': 'moonshotai',
  'openrouter.ai': 'openrouter',
  'open.bigmodel.cn': 'zai',
  'api.minimax.chat': 'minimax',
  'api.minimaxi.com': 'minimax',
  'dashscope.aliyuncs.com': 'qwen',
};

function providerFromUpstream(upstream: unknown): string | undefined {
  const raw = nonEmptyString(upstream);
  if (!raw) return undefined;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]')
      return undefined;
    return UPSTREAM_HOST_PROVIDERS[host] ?? host;
  } catch {
    return undefined;
  }
}

export function providerLabel(record: CostRecord): string {
  // 模型名自身带 `<provider>/<model>`（如 opendesign/deepseek-v4.1-flash-eco）时，
  // 前缀就是实际路由供应商；`group/...` 只是路由组而非供应商，跳过继续看实际响应模型与计费归属。
  const rawModels = [record.model, record.responseModel]
    .map(nonEmptyString)
    .filter((value): value is string => value !== undefined);
  let routedByGroup = false;
  for (const candidate of rawModels) {
    const parsed = splitQualifiedModel(candidate);
    if (parsed.routingGroup) routedByGroup = true;
    if (parsed.provider) return parsed.provider;
  }
  const explicit = nonEmptyString(record.provider);
  const gatewayExplicit = routedByGroup && explicit?.toLowerCase() === 'magpie';
  if (explicit && !gatewayExplicit) return explicit;
  const costProvider = nonEmptyString(object(record.cost).provider);
  if (costProvider) return costProvider;
  const candidates = [object(record.cost).model, ...rawModels]
    .map(nonEmptyString)
    .filter((value): value is string => value !== undefined);
  for (const candidate of candidates) {
    const price = officialPrice(candidate);
    if (price) return price.provider;
  }
  for (const candidate of candidates) {
    const parsed = splitQualifiedModel(candidate);
    if (parsed.routingGroup) continue;
    for (const [pattern, vendor] of MODEL_PREFIX_PROVIDERS) {
      if (pattern.test(parsed.model)) return vendor;
    }
  }
  return explicit ?? providerFromUpstream(record.upstream) ?? 'Unknown provider';
}

export function modelLabel(record: CostRecord): string {
  const responseModel = nonEmptyString(record.responseModel);
  const requestModel = nonEmptyString(record.model);
  const costModel = nonEmptyString(object(record.cost).model);
  if (responseModel) {
    const parsed = splitQualifiedModel(responseModel);
    if (costModel && (parsed.routingGroup || !officialPrice(responseModel)))
      return splitQualifiedModel(costModel).model;
    return parsed.model;
  }
  if (requestModel) {
    const parsed = splitQualifiedModel(requestModel);
    // 路由组（如 group/sol）或未定价别名在费用快照已有具体模型时，使用已解析的模型名。
    if (costModel && (parsed.routingGroup || !officialPrice(requestModel)))
      return splitQualifiedModel(costModel).model;
    return parsed.model;
  }
  if (costModel) return splitQualifiedModel(costModel).model;
  return 'Unknown model';
}

export function modelUsageByDay(records: readonly CostRecord[]): ModelUsage[] {
  const groups = new Map<string, ModelUsage>();
  for (const record of records) {
    const time = typeof record.createdAt === 'string' ? Date.parse(record.createdAt) : NaN;
    if (!Number.isFinite(time)) continue;
    const day = new Date(time).toISOString().slice(0, 10);
    const provider = providerLabel(record);
    const model = modelLabel(record);
    const key = JSON.stringify([day, provider, model]);
    const bucket = groups.get(key) ?? {
      day,
      provider,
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
    (a, b) =>
      a.day.localeCompare(b.day) ||
      a.provider.localeCompare(b.provider) ||
      a.model.localeCompare(b.model),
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
