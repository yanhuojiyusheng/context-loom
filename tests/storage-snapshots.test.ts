import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ContentStore } from '../src/storage-content.ts';
import { createStorageSchema } from '../src/storage-schema.ts';
import { SnapshotStore } from '../src/storage-snapshots.ts';

function fixture(fn: (snapshots: SnapshotStore, db: DatabaseSync) => void) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  createStorageSchema(db);
  const content = new ContentStore(db);
  for (let i = 1; i <= 200; i++) {
    const body = content.put(JSON.stringify({ role: 'user', content: `message ${i}` }));
    db.prepare('INSERT INTO units(id,scope,kind,hash,content) VALUES(?,?,?,?,?)').run(
      i,
      'session:s',
      'messages',
      String(i),
      body,
    );
  }
  try {
    fn(new SnapshotStore(db, content), db);
  } finally {
    db.close();
  }
}
const manifest = (n: number) =>
  JSON.stringify([
    ['model', 'value', 'test'],
    ['messages', 'refs', Array.from({ length: n }, (_, i) => i + 1)],
    ['tools', 'refs', []],
  ]);

test('长会话增量保存清单、限制恢复深度并能随机还原', () =>
  fixture((snapshots, db) => {
    const ids: number[] = [];
    for (let n = 1; n <= 160; n++) ids.push(snapshots.save('session:s', manifest(n)));
    for (const n of [160, 1, 47, 99, 3, 155])
      assert.equal(snapshots.read(ids[n - 1] ?? 0), manifest(n));
    assert.ok(Number(db.prepare('SELECT max(depth) AS n FROM request_snapshots').get()?.n) <= 16);
    assert.ok(
      Number(db.prepare('SELECT count(*) AS n FROM refs').get()?.n) < (160 * 161) / 2 / 4,
      'references should grow by changes and bounded checkpoints',
    );
    assert.equal(snapshots.save('session:s', manifest(160)), ids[159]);
  }));

test('原始与转发版本交替追加仍复用对应基础，不退化成完整引用列表', () =>
  fixture((snapshots, db) => {
    const saved: { id: number; text: string }[] = [];
    for (let n = 1; n <= 160; n++)
      for (const model of ['original-model', 'forwarded-model']) {
        const text = JSON.stringify([
          ['model', 'value', model],
          ['messages', 'refs', Array.from({ length: n }, (_, i) => i + 1)],
        ]);
        saved.push({ id: snapshots.save('session:s', text), text });
      }
    for (const index of [319, 0, 137, 209, 25]) {
      const item = saved[index];
      assert.ok(item);
      assert.equal(snapshots.read(item.id), item.text);
    }
    const count = Number(db.prepare('SELECT count(*) AS n FROM refs').get()?.n);
    assert.ok(
      count < (160 * 161) / 4,
      `alternating versions must not store every accumulated reference: ${count}`,
    );
    assert.ok(Number(db.prepare('SELECT max(depth) AS n FROM request_snapshots').get()?.n) <= 16);
  }));

test('字段重排、未知值、NUL、消息缩短和重排保持原清单', () =>
  fixture((snapshots) => {
    for (const text of [
      manifest(120),
      JSON.stringify([
        ['x', 'value', { b: '\0😀', a: null }],
        ['messages', 'refs', [4, 3, 1]],
        ['model', 'value', false],
      ]),
      manifest(2),
      JSON.stringify([
        ['messages', 'refs', [2, 1, 2]],
        ['new', 'value', [1, null]],
      ]),
    ]) {
      const id = snapshots.save('session:s', text);
      assert.equal(snapshots.read(id), text);
    }
  }));

test('无记录的基础快照在仍被后代引用时保留，释放最后引用后可清理', () =>
  fixture((snapshots, db) => {
    const first = snapshots.save('session:s', manifest(100));
    const next = snapshots.save('session:s', manifest(101));
    db.prepare(
      'INSERT INTO records(id,created_at,status,summary,request,forwarded_request) VALUES(?,?,?,?,?,?)',
    ).run('a', '1', 'complete', '{}', next, next);
    snapshots.collect();
    assert.equal(snapshots.read(next), manifest(101));
    assert.ok(db.prepare('SELECT id FROM request_snapshots WHERE id=?').get(first));
    db.exec('DELETE FROM records');
    snapshots.collect();
    assert.equal(db.prepare('SELECT count(*) AS n FROM request_snapshots').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM refs').get()?.n, 0);
  }));

test('定向回收保留被引用的基础快照，并在最后一个子快照释放后回收整条链', () =>
  fixture((snapshots, db) => {
    const first = snapshots.save('session:s', manifest(100));
    const next = snapshots.save('session:s', manifest(101));
    const unrelated = snapshots.save('session:other', manifest(100));
    assert.equal(
      db.prepare('SELECT parent_id FROM request_snapshots WHERE id=?').get(next)?.parent_id,
      first,
    );
    db.prepare(
      'INSERT INTO records(id,created_at,status,summary,request,forwarded_request) VALUES(?,?,?,?,?,?)',
    ).run('a', '1', 'complete', '{}', next, next);
    assert.deepEqual(snapshots.release([first, next]), { units: [], bodies: [] });
    assert.equal(snapshots.read(next), manifest(101));
    db.exec('DELETE FROM records');
    const released = snapshots.release([first, next]);
    assert.equal(released.bodies.length, 2);
    assert.equal(new Set(released.units).size, 101);
    assert.deepEqual(
      db
        .prepare('SELECT id FROM request_snapshots')
        .all()
        .map((row) => row.id),
      [unrelated],
    );
  }));

test('快照损坏或父版本丢失明确失败', () =>
  fixture((snapshots, db) => {
    const first = snapshots.save('session:s', manifest(100));
    const next = snapshots.save('session:s', manifest(101));
    db.prepare('UPDATE request_snapshots SET scope=? WHERE id=?').run('session:other', first);
    assert.throws(() => snapshots.read(next), /snapshot scope/i);
    db.prepare('UPDATE request_snapshots SET scope=? WHERE id=?').run('session:s', first);
    db.exec('PRAGMA foreign_keys=OFF');
    db.prepare('DELETE FROM request_snapshots WHERE id=?').run(first);
    assert.throws(() => snapshots.read(next), /missing|corrupt|parent/i);
  }));

test('相邻父子候选保存时共享单次链恢复缓存，不重复解压公共祖先', () =>
  fixture((snapshots, db) => {
    for (let n = 1; n <= 12; n++) snapshots.save('session:s', manifest(n));
    const store = (snapshots as unknown as { content: ContentStore }).content;
    const originalRead = store.read.bind(store);
    let reads = 0;
    store.read = (id: number) => {
      reads += 1;
      return originalRead(id);
    };
    const latest = snapshots.save('session:s', manifest(13));
    // 候选 12 与候选 11 互为父子：若不共享缓存需读 12 + 11 = 23 次，共享缓存只读 12 次。
    assert.equal(reads, 12);
    assert.equal(
      originalRead(
        Number(db.prepare('SELECT body FROM request_snapshots WHERE id=?').get(latest)?.body),
      ).length > 0,
      true,
    );
  }));
