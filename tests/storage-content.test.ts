import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { ContentStore } from '../src/storage-content.ts';
import { createStorageSchema } from '../src/storage-schema.ts';

function fixture(fn: (store: ContentStore, db: DatabaseSync) => void) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  createStorageSchema(db);
  try {
    fn(new ContentStore(db), db);
  } finally {
    db.close();
  }
}
const image = () =>
  createHash('shake256', { outputLength: 512 * 1024 })
    .update('unchanged image')
    .digest('base64');

test('内容对象无损保存空文本、NUL、Unicode 和原始 JSON 格式', () =>
  fixture((store) => {
    for (const text of ['', 'A\0B😀界\r\n', '{ "z": 1, "a": [null,true] }']) {
      const id = store.put(text);
      assert.equal(store.read(id), text);
      assert.equal(store.put(text), id);
    }
  }));

test('在长正文开头插入文字后仍复用后续内容块', () =>
  fixture((store, db) => {
    const original = image();
    const changed = `${original.slice(0, 37)}新增加的一段说明😀${original.slice(37)}`;
    const a = store.put(original),
      b = store.put(changed);
    assert.notEqual(a, b);
    assert.equal(store.read(a), original);
    assert.equal(store.read(b), changed);
    const compressed = Number(
      db.prepare('SELECT coalesce(sum(length(body)),0) AS n FROM content_chunks').get()?.n,
    );
    assert.ok(
      compressed < deflateSync(original).length * 1.35,
      'small edit must not duplicate the large body',
    );
    const shared = Number(
      db
        .prepare(
          'SELECT count(*) AS n FROM content_parts a JOIN content_parts b ON a.chunk_id=b.chunk_id WHERE a.object_id=? AND b.object_id=?',
        )
        .get(a, b)?.n,
    );
    assert.ok(shared > 8, 'unchanged suffix must share multiple chunks');
  }));

test('重复图片嵌在不同 JSON 中可复用，且分块后 UTF-8 仍逐字恢复', () =>
  fixture((store, db) => {
    const data = image();
    const a = JSON.stringify({ text: '第一次', image: data, tail: '😀'.repeat(3000) });
    const b = JSON.stringify({ text: '第二次，增加内容', image: data, tail: '😀'.repeat(3000) });
    const x = store.put(a),
      y = store.put(b);
    assert.equal(store.read(x), a);
    assert.equal(store.read(y), b);
    assert.ok(
      Number(
        db
          .prepare(
            'SELECT count(*) AS n FROM content_parts a JOIN content_parts b ON a.chunk_id=b.chunk_id WHERE a.object_id=? AND b.object_id=?',
          )
          .get(x, y)?.n,
      ) > 8,
    );
  }));

test('缺块与有效 deflate 形式的篡改必须报错', () =>
  fixture((store, db) => {
    const id = store.put(image());
    const chunk = db
      .prepare('SELECT chunk_id FROM content_parts WHERE object_id=? ORDER BY position LIMIT 1')
      .get(id);
    assert.ok(chunk);
    db.prepare('UPDATE content_chunks SET body=? WHERE id=?').run(
      deflateSync('corrupted'),
      Number(chunk.chunk_id),
    );
    assert.throws(() => store.read(id), /corrupt|hash|size|length/i);
    db.prepare('DELETE FROM content_parts WHERE object_id=? AND position=0').run(id);
    assert.throws(() => store.read(id), /corrupt|hash|size|length|missing/i);
  }));

test('内容清理保留被引用对象并回收最后一个引用释放的块', () =>
  fixture((store, db) => {
    const id = store.put(image());
    db.prepare('INSERT INTO units(scope,kind,hash,content) VALUES(?,?,?,?)').run(
      's',
      'messages',
      'test',
      id,
    );
    store.collect();
    assert.equal(store.read(id), image());
    db.exec('DELETE FROM units');
    store.collect();
    assert.equal(db.prepare('SELECT count(*) AS n FROM content_objects').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM content_chunks').get()?.n, 0);
  }));

test('put 去重命中与 matches 校验都不重复解压正文', () =>
  fixture((store) => {
    const payload = image();
    const id = store.put(payload);
    const hash = createHash('sha256').update(Buffer.from(payload, 'utf8')).digest('hex');
    const originalRead = store.read.bind(store);
    let reads = 0;
    store.read = (objectId: number) => {
      reads += 1;
      return originalRead(objectId);
    };
    assert.equal(store.put(payload), id);
    assert.equal(store.matches(id, hash), true);
    assert.equal(store.matches(id, '0'.repeat(64)), false);
    assert.equal(reads, 0, 'dedup put and matches must not inflate content');
  }));
