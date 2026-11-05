export interface CostRecord {
  responseId?: unknown;
  branchId?: unknown;
  historyParentId?: unknown;
  complete?: unknown;
  createdAt?: unknown;
  usage?: unknown;
  cost?: unknown;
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
    return [...choices].filter((i) =>
      isHistory ? matches(item, others[i]!) : matches(others[i]!, item),
    );
  };
  const historyMatches = history.map((item) => candidates(item, true));
  const actualMatches = actual.map((item) => candidates(item, false));
  const values: CostRecord[] = [];
  for (const [i, item] of history.entries()) {
    const target = historyMatches[i];
    if (target?.length === 1 && actualMatches[target[0]!]?.length === 1) continue;
    values.push(item);
  }
  for (const [i, item] of actual.entries()) {
    const candidates = actualMatches[i];
    const h = candidates?.length === 1 ? candidates[0] : undefined;
    const matched = h !== undefined && historyMatches[h]?.length === 1 ? history[h] : undefined;
    values.push({ ...item, ...(matched ?? {}), cost: item.cost ?? matched?.cost });
  }
  return values;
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
