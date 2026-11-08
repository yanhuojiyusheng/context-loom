import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileClonedHistory } from '../src/clone-usage.ts';

test('identifies copied entries along pi ancestry and counts them once globally', () => {
  const records = [
    { id: 'a', contentHash: 'hash-a' },
    { id: 'b', contentHash: 'hash-b' },
  ];
  const result = reconcileClonedHistory([
    { path: '/root', records },
    {
      path: '/child',
      parentPath: '/root',
      records: [...records, { id: 'c', contentHash: 'hash-c' }],
    },
    {
      path: '/grandchild',
      parentPath: '/child',
      records: [...records, { id: 'c', contentHash: 'hash-c' }, { id: 'd', contentHash: 'hash-d' }],
    },
    { path: '/other', records: [{ id: 'a', contentHash: 'hash-a' }] },
  ]);
  assert.deepEqual(
    result.map((rows) => rows.map((r) => r.inherited)),
    [[false, false], [true, true, false], [true, true, true, false], [false]],
  );
  assert.equal(new Set(result.flat().map((r) => r.globalKey)).size, 5);
});

test('missing parents, rewritten records and cycles never cause unproven inheritance', () => {
  const result = reconcileClonedHistory([
    {
      path: '/missing-parent-child',
      parentPath: '/absent',
      records: [{ id: 'a', contentHash: 'x' }],
    },
    { path: '/parent', records: [{ id: 'a', contentHash: 'original' }] },
    { path: '/changed', parentPath: '/parent', records: [{ id: 'a', contentHash: 'changed' }] },
    { path: '/loop-a', parentPath: '/loop-b', records: [{ id: 'a', contentHash: 'x' }] },
    { path: '/loop-b', parentPath: '/loop-a', records: [{ id: 'a', contentHash: 'x' }] },
  ]);
  assert.equal(
    result.flat().every((r) => !r.inherited),
    true,
  );
  assert.equal(new Set(result.flat().map((r) => r.globalKey)).size, 5);
});

test('long clone chains finish in linear time', () => {
  const chain = (length: number) =>
    Array.from({ length }, (_, index) => ({
      path: `/chain/${index}`,
      ...(index ? { parentPath: `/chain/${index - 1}` } : {}),
      records: [
        { id: 'shared', contentHash: 'hash' },
        { id: `own${index}`, contentHash: 'hash' },
      ],
    }));
  const started = performance.now();
  const result = reconcileClonedHistory(chain(5_000));
  const elapsed = performance.now() - started;
  assert.deepEqual(
    result.at(-1)?.map((row) => row.inherited),
    [true, false],
  );
  // 旧实现每个节点重走整条祖先链，5000 层要 28 秒；线性实现应在秒级以内完成。
  assert.ok(elapsed < 2_000, `clone chain took ${elapsed.toFixed(0)}ms`);
});
