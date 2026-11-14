import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { projectPiEntry } from '../src/pi-entry-projection.ts';
import { Storage } from '../src/storage.ts';
import { ContentStore } from '../src/storage-content.ts';
import { migrateStorageCopy, verifyStorageCopy } from '../src/storage-migration-copy.ts';
import { SnapshotStore } from '../src/storage-snapshots.ts';
import { createSchema11 } from './storage-v11-fixture.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'loom-migrate-incremental-'));
  const source = join(dir, 'old.sqlite'),
    target = join(dir, 'new.sqlite');
  const db = new DatabaseSync(source);
  createSchema11(db);
  db.exec('BEGIN');
  const unit = db.prepare('INSERT INTO units(id,scope,kind,hash,content) VALUES(?,?,?,?,?)');
  const record = db.prepare(
    `INSERT INTO records(id,session_id,created_at,status,summary,request,forwarded_request,response,raw_response,raw_shared,response_model,response_usage) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const ref = db.prepare('INSERT INTO refs(record_id,unit_id) VALUES(?,?)');
  for (let i = 1; i <= 128; i++) {
    const text = JSON.stringify({ role: 'user', content: `repeated text\0😀 ${i}` });
    unit.run(
      i,
      'session:s',
      'messages',
      createHash('sha256').update(text).digest('hex'),
      deflateSync(text),
    );
    const manifest = JSON.stringify([
      ['messages', 'refs', Array.from({ length: i }, (_, n) => n + 1)],
      ['unknown', 'value', { z: '\0😀', a: [2, 1] }],
    ]);
    const raw = `data: {"delta":${i}}\n\n`;
    const response = `{ "raw": ${JSON.stringify(raw)}, "model": "test", "custom": [3,2,1] }`;
    record.run(
      String(i),
      's',
      String(i),
      'complete',
      '{}',
      manifest,
      manifest,
      deflateSync(response),
      null,
      1,
      JSON.stringify('test'),
      null,
    );
    for (let id = 1; id <= i; id++) ref.run(String(i), id);
  }
  const raw = {
    id: 'pi-1',
    type: 'message',
    message: {
      role: 'assistant',
      model: 'deepseek-flash',
      responseId: 'reply',
      content: [{ type: 'text', text: `Windows\0😀${'界'.repeat(1100)}` }],
      usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0 },
    },
    unknown: { z: 1, a: [null, false] },
  };
  const rawText = JSON.stringify(raw),
    p = projectPiEntry(raw);
  db.exec(
    "INSERT INTO pi_roots VALUES('/fixture','root'); INSERT INTO pi_sources VALUES('pi','s','/fixture/pi.jsonl','/fixture','device:inode','available',0); INSERT INTO pi_generations VALUES('pi',0,1,NULL)",
  );
  const columns =
    'source_id,generation,id,parent_id,type,timestamp,offset,hash,role,model,response_model,response_id,text_fields,name,first_text,preview,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cache_write_1h_tokens,has_cache_write_1h,total_tokens';
  db.prepare(
    'INSERT INTO pi_entries(' +
      columns +
      ') VALUES(' +
      columns
        .split(',')
        .map(() => '?')
        .join(',') +
      ')',
  ).run(
    'pi',
    0,
    'pi-1',
    null,
    'message',
    '1',
    0,
    createHash('sha256').update(rawText).digest('hex'),
    p.role,
    p.model,
    p.responseModel,
    p.responseId,
    p.textFields,
    p.name,
    p.firstText,
    p.preview,
    p.input,
    p.output,
    p.cacheRead,
    p.cacheWrite,
    p.cacheWrite1h,
    p.hasCacheWrite1h,
    p.totalTokens,
  );
  db.prepare('INSERT INTO pi_entry_bodies VALUES(?,?,?,?)').run(
    'pi',
    0,
    'pi-1',
    deflateSync(rawText),
  );
  db.exec('COMMIT');
  db.close();
  return { dir, source, target, raw };
}
const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

test('schema11 无损转换为增量快照，逻辑引用一致且源文件不变', () => {
  const f = fixture();
  const before = hash(f.source);
  try {
    const report = migrateStorageCopy(f.source, f.target, { batchSize: 11 });
    const verified = verifyStorageCopy(f.source, f.target, { batchSize: 7 });
    assert.equal(report.sourceVersion, 11);
    assert.equal(report.targetVersion, 12);
    assert.equal(verified.integrity, 'ok');
    assert.equal(verified.compared.refs, (128 * 129) / 2);
    const db = new DatabaseSync(f.target);
    const content = new ContentStore(db),
      snapshots = new SnapshotStore(db, content);
    assert.ok(Number(db.prepare('SELECT count(*) AS n FROM refs').get()?.n) < (128 * 129) / 2 / 4);
    const saved = db.prepare("SELECT * FROM records WHERE id='128'").get();
    assert.ok(saved);
    assert.equal(JSON.parse(snapshots.read(Number(saved.request)))[0][2].length, 128);
    assert.equal(
      content.read(Number(saved.response)),
      '{ "raw": ' +
        JSON.stringify('data: {"delta":128}\n\n') +
        ', "model": "test", "custom": [3,2,1] }',
    );
    db.close();
    assert.equal(hash(f.source), before);
    const storage = new Storage(f.target);
    try {
      const record = storage.get('73');
      assert.ok(record);
      assert.equal((record.request.messages as unknown[]).length, 73);
      assert.deepEqual(storage.listPiEntries('pi')[0]?.raw, f.raw);
    } finally {
      storage.close();
    }
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('迁移核验拒绝缺失逻辑引用与有效压缩形式的正文篡改', () => {
  const f = fixture();
  try {
    migrateStorageCopy(f.source, f.target);
    let db = new DatabaseSync(f.target);
    db.exec('DELETE FROM refs WHERE snapshot_id=(SELECT max(snapshot_id) FROM refs)');
    db.close();
    assert.throws(() => verifyStorageCopy(f.source, f.target), /references|refs|snapshot/i);
    rmSync(f.target);
    migrateStorageCopy(f.source, f.target);
    db = new DatabaseSync(f.target);
    db.exec(
      "UPDATE request_snapshots SET scope='wrong-session' WHERE id=(SELECT request FROM records WHERE id='1')",
    );
    db.close();
    assert.throws(() => verifyStorageCopy(f.source, f.target), /snapshot scope/i);
    db = new DatabaseSync(f.target);
    db.exec("UPDATE request_snapshots SET scope='session:s' WHERE scope='wrong-session'");
    db.prepare(
      "UPDATE content_objects SET body=? WHERE id=(SELECT response FROM records WHERE id='1')",
    ).run(deflateSync('null'));
    db.close();
    assert.throws(() => verifyStorageCopy(f.source, f.target), /Corrupt|differs/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
