export interface CloneRecord {
  id: string;
  contentHash: string;
}

export interface CloneSource {
  path: string;
  parentPath?: string;
  records: readonly CloneRecord[];
}

type CloneRow = CloneRecord & { inherited: boolean; globalKey: string };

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
): Generator<void, Array<CloneRow[]>, void> {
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
  // 每个起点都重走一遍祖先链会让克隆链退化成平方级；一次遍历就能标出所有环节点。
  const cycle = new Set<number>();
  const marks = new Uint8Array(sources.length);
  for (let start = 0; start < sources.length; start++) {
    if (marks[start]) continue;
    const path: number[] = [];
    const positions = new Map<number, number>();
    let current: number | undefined = start;
    while (current !== undefined && marks[current] === 0) {
      marks[current] = 1;
      positions.set(current, path.length);
      path.push(current);
      current = parents[current];
    }
    const origin = current === undefined ? undefined : positions.get(current);
    if (origin !== undefined) for (const item of path.slice(origin)) cycle.add(item);
    for (const item of path) marks[item] = 2;
  }
  const inheritsParent = (index: number): boolean => {
    const parent = parents[index];
    return parent !== undefined && !cycle.has(index) && !cycle.has(parent);
  };
  // 只有能继承的节点是子节点；其余节点各自是根，互不可见。
  const children: number[][] = sources.map(() => []);
  for (let index = 0; index < sources.length; index++) {
    const parent = parents[index];
    if (parent !== undefined && inheritsParent(index)) children[parent]?.push(index);
  }
  const result: Array<CloneRow[]> = new Array(sources.length);
  // 子节点只认同直接父节点的记录（克隆文件复制的是上一代内容），因此按父节点建表。
  const indexes = new Map<number, Map<string, string>>();
  let operations = 0;
  const ordered: number[] = [];
  for (let root = 0; root < sources.length; root++) {
    if (inheritsParent(root)) continue;
    const stack = [root];
    while (stack.length) {
      const index = stack.pop();
      if (index === undefined) break;
      ordered.push(index);
      for (const child of children[index] ?? []) stack.push(child);
    }
  }
  for (const index of ordered) {
    const parent = inheritsParent(index) ? parents[index] : undefined;
    const from = parent === undefined ? undefined : indexes.get(parent);
    const source = sources[index];
    if (!source) continue;
    const rows: CloneRow[] = [];
    const byRecord = children[index]?.length ? new Map<string, string>() : undefined;
    for (const record of source.records) {
      const key = JSON.stringify([record.id, record.contentHash]);
      const original = from?.get(key);
      const globalKey = original ?? JSON.stringify([index, record.id, record.contentHash]);
      rows.push({ ...record, inherited: original !== undefined, globalKey });
      byRecord?.set(key, globalKey);
      if (++operations % 128 === 0) yield;
    }
    if (byRecord) indexes.set(index, byRecord);
    result[index] = rows;
    yield;
  }
  return result;
}
