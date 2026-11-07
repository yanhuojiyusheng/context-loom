export interface CloneRecord {
  id: string;
  contentHash: string;
}

export interface CloneSource {
  path: string;
  parentPath?: string;
  records: readonly CloneRecord[];
}

/** Identify copied records only when both ancestry and original content are known. */
export function reconcileClonedHistory(sources: readonly CloneSource[]) {
  const steps = reconcileClonedHistorySteps(sources);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export function* reconcileClonedHistorySteps(
  sources: readonly CloneSource[],
): Generator<void, Array<Array<CloneRecord & { inherited: boolean; globalKey: string }>>, void> {
  const byPath = new Map<string, number[]>();
  sources.forEach((source, index) => {
    const bucket = byPath.get(source.path) ?? [];
    bucket.push(index);
    byPath.set(source.path, bucket);
  });
  const parents = sources.map((source) => {
    const matches = source.parentPath ? byPath.get(source.parentPath) : undefined;
    return matches?.length === 1 ? matches[0] : undefined;
  });
  const cycle = new Set<number>();
  for (let start = 0; start < sources.length; start++) {
    const path: number[] = [];
    let current: number | undefined = start;
    while (current !== undefined && !path.includes(current)) {
      path.push(current);
      current = parents[current];
    }
    if (current !== undefined)
      for (const item of path.slice(path.indexOf(current))) cycle.add(item);
  }
  const memo = new Map<number, Array<CloneRecord & { inherited: boolean; globalKey: string }>>();
  function* visit(
    index: number,
  ): Generator<void, Array<CloneRecord & { inherited: boolean; globalKey: string }>, void> {
    const cached = memo.get(index);
    if (cached) return cached;
    const parent = parents[index];
    const inherited =
      parent !== undefined && !cycle.has(index) && !cycle.has(parent) ? yield* visit(parent) : [];
    const byRecord = new Map<string, string>();
    let count = 0;
    for (const row of inherited) {
      byRecord.set(JSON.stringify([row.id, row.contentHash]), row.globalKey);
      if (++count % 128 === 0) yield;
    }
    const result: Array<CloneRecord & { inherited: boolean; globalKey: string }> = [];
    for (const record of sources[index]!.records) {
      const original = byRecord.get(JSON.stringify([record.id, record.contentHash]));
      result.push({
        ...record,
        inherited: original !== undefined,
        globalKey: original ?? JSON.stringify([index, record.id, record.contentHash]),
      });
      if (++count % 128 === 0) yield;
    }
    memo.set(index, result);
    return result;
  }
  const result: Array<Array<CloneRecord & { inherited: boolean; globalKey: string }>> = [];
  for (let index = 0; index < sources.length; index++) {
    result.push(yield* visit(index));
    yield;
  }
  return result;
}
