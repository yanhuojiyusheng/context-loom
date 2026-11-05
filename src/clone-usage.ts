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
  const visit = (index: number): Array<CloneRecord & { inherited: boolean; globalKey: string }> => {
    const cached = memo.get(index);
    if (cached) return cached;
    const parent = parents[index];
    const inherited =
      parent !== undefined && !cycle.has(index) && !cycle.has(parent) ? visit(parent) : [];
    const byRecord = new Map(
      inherited.map((row) => [JSON.stringify([row.id, row.contentHash]), row.globalKey]),
    );
    const result = sources[index]!.records.map((record) => {
      const original = byRecord.get(JSON.stringify([record.id, record.contentHash]));
      return {
        ...record,
        inherited: original !== undefined,
        globalKey: original ?? JSON.stringify([index, record.id, record.contentHash]),
      };
    });
    memo.set(index, result);
    return result;
  };
  return sources.map((_, index) => visit(index));
}
