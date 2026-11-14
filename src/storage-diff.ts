export type SequenceChange = {
  beforeIndex: number;
  afterIndex: number;
  removed: string[];
  added: string[];
};

/** Stable hash anchors in O(n log n), without materializing an n*m LCS matrix. */
export function compareSequences(
  before: readonly string[],
  after: readonly string[],
): SequenceChange[] {
  const positions = new Map<string, { values: number[]; next: number }>();
  for (const [index, value] of before.entries()) {
    const entry = positions.get(value) ?? { values: [], next: 0 };
    entry.values.push(index);
    positions.set(value, entry);
  }
  const pairs: { before: number; after: number; previous: number }[] = [];
  const tails: number[] = [];
  const indexes: number[] = [];
  for (const [afterIndex, value] of after.entries()) {
    const entry = positions.get(value);
    if (!entry) continue;
    const beforeIndex = entry.values[entry.next++];
    if (beforeIndex === undefined) continue;
    let low = 0,
      high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((tails[middle] ?? 0) < beforeIndex) low = middle + 1;
      else high = middle;
    }
    const pair = pairs.length;
    pairs.push({ before: beforeIndex, after: afterIndex, previous: indexes[low - 1] ?? -1 });
    tails[low] = beforeIndex;
    indexes[low] = pair;
  }
  const anchors: { before: number; after: number }[] = [];
  let next = indexes.at(-1) ?? -1;
  while (next >= 0) {
    const pair = pairs[next];
    if (!pair) throw new Error('Invalid comparison anchor');
    anchors.push(pair);
    next = pair.previous;
  }
  anchors.reverse();
  anchors.push({ before: before.length, after: after.length });
  let beforeIndex = 0,
    afterIndex = 0;
  const changes: SequenceChange[] = [];
  for (const anchor of anchors) {
    if (anchor.before > beforeIndex || anchor.after > afterIndex)
      changes.push({
        beforeIndex,
        afterIndex,
        removed: before.slice(beforeIndex, anchor.before),
        added: after.slice(afterIndex, anchor.after),
      });
    beforeIndex = anchor.before + 1;
    afterIndex = anchor.after + 1;
  }
  return changes;
}

export type ComparisonEntry = [string, 'value' | 'refs', unknown];
export type FieldDifference = {
  key: string;
  kind: 'references' | 'value';
  beforePresent: boolean;
  afterPresent: boolean;
  before?: unknown;
  after?: unknown;
  beforeCount?: number;
  afterCount?: number;
  changes?: SequenceChange[];
};

export function compareManifests(before: ComparisonEntry[], after: ComparisonEntry[]) {
  const oldFields = new Map(before.map((entry) => [entry[0], entry]));
  const newFields = new Map(after.map((entry) => [entry[0], entry]));
  const fields: FieldDifference[] = [];
  for (const key of new Set([...oldFields.keys(), ...newFields.keys()])) {
    const left = oldFields.get(key),
      right = newFields.get(key);
    if (JSON.stringify(left) === JSON.stringify(right)) continue;
    if ((!left || left[1] === 'refs') && (!right || right[1] === 'refs')) {
      const old = (left?.[2] ?? []) as string[],
        current = (right?.[2] ?? []) as string[];
      fields.push({
        key,
        kind: 'references',
        beforePresent: !!left,
        afterPresent: !!right,
        beforeCount: old.length,
        afterCount: current.length,
        changes: compareSequences(old, current),
      });
    } else
      fields.push({
        key,
        kind: 'value',
        beforePresent: !!left,
        afterPresent: !!right,
        ...(left ? { before: left[2] } : {}),
        ...(right ? { after: right[2] } : {}),
      });
  }
  const beforeOrder = before.map((entry) => entry[0]),
    afterOrder = after.map((entry) => entry[0]);
  const fieldOrderChanged = JSON.stringify(beforeOrder) !== JSON.stringify(afterOrder);
  return {
    equal: fields.length === 0 && !fieldOrderChanged,
    fieldOrderChanged,
    beforeOrder,
    afterOrder,
    fields,
  };
}
