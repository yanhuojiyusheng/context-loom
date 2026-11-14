import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';
import { compareSequences } from '../src/storage-diff.ts';

test('标识差异覆盖重复元素、插入、删除和重排，操作可以精确重建另一侧', () => {
  const cases: [string[], string[]][] = [
    [[], ['a']],
    [
      ['a', 'b'],
      ['a', 'b', 'c'],
    ],
    [
      ['a', 'b', 'c'],
      ['x', 'a', 'b', 'c'],
    ],
    [
      ['a', 'b', 'c'],
      ['c', 'a', 'b'],
    ],
    [
      ['a', 'b', 'a', 'c'],
      ['a', 'c', 'b', 'a'],
    ],
    [
      ['a', 'b', 'c', 'd', 'e'],
      ['a', 'x', 'c', 'y', 'e'],
    ],
    [['a'], []],
  ];
  for (const [before, after] of cases) {
    const changes = compareSequences(before, after);
    const restored = [...before];
    for (const change of [...changes].reverse())
      restored.splice(change.beforeIndex, change.removed.length, ...change.added);
    assert.deepEqual(restored, after);
  }
  assert.deepEqual(compareSequences(['a', 'b'], ['a', 'b', 'c']), [
    { beforeIndex: 2, afterIndex: 2, removed: [], added: ['c'] },
  ]);
});

test('比较只读清单和哈希，损坏正文不影响对比；跨会话拒绝，原始和转发可分别比较', () => {
  const storage = new Storage(':memory:');
  const db = (storage as unknown as { db: DatabaseSync }).db;
  try {
    storage.create({
      id: 'a',
      sessionId: 's',
      createdAt: '1',
      request: { messages: [{ content: 'a' }], temperature: 1 },
      forwardedRequest: { messages: [{ content: 'a' }], temperature: 0 },
    });
    storage.create({
      id: 'b',
      sessionId: 's',
      createdAt: '2',
      request: { messages: [{ content: 'a' }, { content: 'b' }], temperature: 2 },
      forwardedRequest: { messages: [{ content: 'a' }, { content: 'b' }], temperature: 0 },
    });
    storage.create({ id: 'c', sessionId: 'other', createdAt: '3', request: {} });
    db.exec("UPDATE content_objects SET body=X'0000' WHERE id IN (SELECT content FROM units)");
    const diff = storage.compareRequests('a', 'b');
    assert.ok(diff);
    assert.equal(diff.equal, false);
    assert.equal(diff.fields.find((f) => f.key === 'messages')?.kind, 'references');
    assert.equal(diff.fields.find((f) => f.key === 'temperature')?.kind, 'value');
    assert.equal(
      storage.compareRequests('a', 'b', 'forwarded')?.fields.some((f) => f.key === 'temperature'),
      false,
    );
    assert.equal(storage.compareRequests('a', 'a')?.equal, true);
    assert.equal(storage.compareRequests('missing', 'b'), undefined);
    assert.throws(() => storage.compareRequests('a', 'c'), /same session/);
    assert.throws(() => storage.get('a'));
  } finally {
    storage.close();
  }
});

test('HTTP 对比接口绕过完整详情，校验参数并区分不存在和跨会话', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-diff-api-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const ids = [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
  ];
  for (const [i, id] of ids.entries())
    await storage.create({
      id,
      sessionId: i === 2 ? 'other' : 's',
      createdAt: String(i),
      request: { messages: [{ content: String(i) }] },
    });
  const loom = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  await loom.ready();
  await new Promise<void>((resolve) => loom.listen(0, '127.0.0.1', resolve));
  const address = loom.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const url = `${base}/api/requests/diff?before=${ids[0]}&after=${ids[1]}`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { equal: boolean }).equal, false);
    assert.equal((await fetch(`${url}&version=unknown`)).status, 400);
    assert.equal((await fetch(url.replace(ids[1] ?? '', ids[2] ?? ''))).status, 400);
    assert.equal((await fetch(`${base}/api/requests/diff?before=invalid`)).status, 400);
    assert.equal(
      (await fetch(url.replace(ids[1] ?? '', '44444444-4444-4444-8444-444444444444'))).status,
      404,
    );
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve, reject) => loom.close((e) => (e ? reject(e) : resolve())));
    await loom.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
