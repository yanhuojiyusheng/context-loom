import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

function fixture(fn: (storage: Storage, db: DatabaseSync, path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'loom-incremental-'));
  const path = join(dir, 'test.db');
  const storage = new Storage(path),
    db = new DatabaseSync(path);
  try {
    fn(storage, db, path);
  } finally {
    db.close();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const request = (n: number) => ({
  model: 'test',
  messages: Array.from({ length: n }, (_, i) => ({ role: 'user', content: `message ${i}` })),
  tools: [{ name: 'fixed' }],
});

test('240 次连续请求只增加变化的引用，任意历史请求均能恢复', () =>
  fixture((storage, db) => {
    for (let n = 1; n <= 240; n++)
      storage.create({
        id: String(n),
        sessionId: 's',
        createdAt: String(n).padStart(4, '0'),
        request: request(n),
      });
    for (const n of [240, 1, 100, 73, 239])
      assert.deepEqual(storage.get(String(n))?.request, request(n));
    assert.ok(Number(db.prepare('SELECT count(*) AS n FROM refs').get()?.n) < (240 * 241) / 2 / 4);
    assert.equal(db.prepare('SELECT count(*) AS n FROM units').get()?.n, 241);
    const record = storage.get('240');
    assert.ok(record);
    const received = record.request.messages as { content: string }[];
    const forwarded = record.forwardedRequest.messages as { content: string }[];
    assert.ok(received[0]);
    assert.notEqual(received[0], forwarded[0]);
    received[0].content = 'caller edit';
    assert.equal(forwarded[0]?.content, 'message 0');
    assert.deepEqual(storage.get('240')?.request, request(240));
  }));

test('删除基础请求不会损坏子版本，删除全部请求后释放快照与内容', () =>
  fixture((storage, db) => {
    for (let n = 100; n < 105; n++)
      storage.create({ id: String(n), sessionId: 's', createdAt: String(n), request: request(n) });
    assert.equal(storage.delete('100'), true);
    assert.deepEqual(storage.get('104')?.request, request(104));
    for (let n = 101; n < 105; n++) storage.delete(String(n));
    for (const table of ['units', 'refs', 'request_snapshots', 'content_objects', 'content_chunks'])
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0, table);
  }));

test('小改动的大消息和不同响应复用图片片段，原始/转发均精确还原', () =>
  fixture((storage, db) => {
    const image = createHash('shake256', { outputLength: 128 * 1024 })
      .update('image')
      .digest('base64');
    const original = {
      z: '\0😀',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'first' },
            { type: 'image', data: image },
          ],
        },
      ],
    };
    const actual = { ...original, z: 'changed' };
    for (const [id, value] of [
      ['a', original],
      ['b', actual],
    ] as const) {
      storage.create({
        id,
        sessionId: 's',
        createdAt: id,
        request: value,
        forwardedRequest: { ...value, temperature: 0 },
      });
      const raw = `data: ${image}\n\n`;
      storage.complete(id, { status: 'complete', response: { raw, custom: id }, rawResponse: raw });
      assert.equal(JSON.stringify(storage.get(id)?.request), JSON.stringify(value));
      assert.deepEqual(storage.get(id)?.forwardedRequest, { ...value, temperature: 0 });
      assert.equal(storage.get(id)?.rawResponse, raw);
    }
    const total = Number(db.prepare('SELECT sum(raw_size) AS n FROM content_chunks').get()?.n);
    assert.ok(
      total < Buffer.byteLength(image) * 1.7,
      'image should be shared across requests and responses',
    );
  }));

test('失败事务后再次写入不能读到失效的对象或快照 ID', () =>
  fixture((storage, db) => {
    storage.create({ id: 'a', sessionId: 's', createdAt: '1', request: request(80) });
    assert.throws(() =>
      storage.create({ id: 'a', sessionId: 's', createdAt: '2', request: request(90) }),
    );
    storage.create({ id: 'b', sessionId: 's', createdAt: '3', request: request(85) });
    assert.deepEqual(storage.get('b')?.request, request(85));
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  }));
