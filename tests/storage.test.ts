import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Storage } from '../src/storage.ts';

function fixture(fn: (storage: Storage, db: DatabaseSync) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-'));
  const path = join(dir, 'test.db');
  const storage = new Storage(path);
  const db = new DatabaseSync(path);
  try {
    fn(storage, db);
  } finally {
    db.close();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const count = (db: DatabaseSync) => Number(db.prepare('SELECT count(*) AS n FROM units').get()?.n);

// Remove the tables introduced in version 2 so the fixture has the actual legacy schema.
function makeLegacy(db: DatabaseSync, version: 0 | 1 = 0) {
  db.exec(`
    ALTER TABLE records DROP COLUMN question;
    DROP TABLE request_cost_unavailable;
    DROP TABLE session_cost_totals;
    DROP TABLE pi_cost_views;
    DROP TABLE request_costs;
    DROP TABLE pi_costs;
    DROP TABLE pi_roots;
    DROP TABLE pi_entries;
    DROP TABLE pi_generations;
    DROP TABLE pi_sources;
    DROP TABLE pi_hidden;
    DROP TABLE pi_sync_state;
    PRAGMA user_version = ${version};
  `);
}

test('an automatic SQLite rollback preserves the original transaction error', () =>
  fixture((storage) => {
    const internal = storage as unknown as { db: DatabaseSync; transaction(fn: () => void): void };
    internal.db.exec(
      'CREATE TABLE rollback_test (id INTEGER PRIMARY KEY); INSERT INTO rollback_test VALUES (1)',
    );
    assert.throws(
      () =>
        internal.transaction(() =>
          internal.db.exec('INSERT OR ROLLBACK INTO rollback_test VALUES (1)'),
        ),
      /UNIQUE constraint failed/,
    );
    internal.db.exec('INSERT INTO rollback_test VALUES (2)');
  }));

test('保存并还原进行中请求及完成的响应', () =>
  fixture((storage) => {
    const request = {
      model: 'model',
      messages: [{ role: 'user', content: '你好' }],
      tools: [{ name: 'x' }],
    };
    storage.create({ id: 'a', sessionId: 's', createdAt: '2026-01-01', request });
    assert.equal(storage.get('a')?.status, 'in_progress');
    assert.deepEqual(storage.get('a')?.request, request);
    storage.complete('a', {
      status: 'complete',
      response: { complete: true },
      rawResponse: 'data: 你好\n',
    });
    assert.equal(storage.get('a')?.rawResponse, 'data: 你好\n');
    assert.deepEqual(storage.get('a')?.response, { complete: true });
    assert.equal(storage.list()[0]?.status, 'complete');
  }));

test('键序、不同快照和非数组字段完整往返', () =>
  fixture((storage) => {
    const request = JSON.parse('{"z":1,"messages":[{"b":2,"a":1}],"tools":null,"a":2}') as Record<
      string,
      unknown
    >;
    const forwarded = { ...request, tools: [{ function: { name: 'test' } }] };
    storage.create({ id: 'a', createdAt: '1', request, forwardedRequest: forwarded });
    assert.equal(JSON.stringify(storage.get('a')?.request), JSON.stringify(request));
    assert.equal(JSON.stringify(storage.get('a')?.forwardedRequest), JSON.stringify(forwarded));
  }));

test('同会话共享内容，不同会话和无会话互相隔离，删除仅清理无引用内容', () =>
  fixture((storage, db) => {
    const request = { messages: [{ x: 1, y: 2 }], tools: [{ name: 'f' }] };
    for (const [id, sessionId] of [
      ['a', 's'],
      ['b', 's'],
      ['c', 't'],
      ['d', null],
      ['e', null],
    ] as const)
      storage.create({ id, sessionId, createdAt: id, request });
    assert.equal(count(db), 8);
    storage.create({
      id: 'f',
      sessionId: 's',
      createdAt: 'f',
      request: { messages: [{ y: 2, x: 1 }] },
    });
    assert.equal(count(db), 9);
    assert.equal(storage.delete('a'), true);
    assert.equal(count(db), 9);
    assert.deepEqual(storage.get('b')?.request, request);
    assert.equal(storage.delete('b'), true);
    assert.equal(count(db), 7);
    assert.equal(storage.delete('missing'), false);
  }));

test('会话过滤及上一条记录只匹配同一会话并处理相同时间', () =>
  fixture((storage) => {
    const request = { messages: [] };
    for (const [id, sessionId, createdAt] of [
      ['a', 's', '1'],
      ['b', 's', '2'],
      ['c', 's', '2'],
      ['d', 'other', '2'],
      ['e', null, '1'],
      ['f', null, '2'],
    ] as const)
      storage.create({ id, sessionId, createdAt, request });
    assert.deepEqual(
      storage.list(['s']).map((item) => item.id),
      ['c', 'b', 'a'],
    );
    assert.deepEqual(storage.list([]), []);
    assert.equal(storage.previousRecordId('c'), 'b');
    assert.equal(storage.previousRecordId('b'), 'a');
    assert.equal(storage.previousRecordId('a'), undefined);
    assert.equal(storage.previousRecordId('f'), 'e');
    assert.equal(storage.previousRecordId('missing'), undefined);
  }));

test('写入失败时事务回滚且重启恢复只影响进行中记录', () =>
  fixture((storage, db) => {
    const request = { messages: [{ content: 'first' }] };
    storage.create({ id: 'a', createdAt: '1', request });
    assert.throws(() =>
      storage.create({ id: 'a', createdAt: '2', request: { messages: ['new'] } }),
    );
    assert.equal(count(db), 1);
    assert.throws(() =>
      storage.complete('missing', { status: 'complete', response: {}, rawResponse: '' }),
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.throws(() =>
      storage.complete('a', { status: 'complete', response: circular, rawResponse: '' }),
    );
    assert.equal(storage.get('a')?.status, 'in_progress');
    assert.equal(storage.recover(), 1);
    assert.equal(storage.get('a')?.status, 'interrupted');
    assert.equal(storage.recover(), 0);
  }));

test('旧版本数据库升级前备份数据并设置私有权限', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-migration-'));
  const path = join(dir, 'test.db');
  try {
    const initial = new Storage(path);
    initial.create({ id: 'old', createdAt: '1', request: { messages: ['saved'] } });
    initial.close();
    const legacy = new DatabaseSync(path);
    makeLegacy(legacy);
    legacy.close();
    const upgraded = new Storage(path);
    assert.deepEqual(upgraded.get('old')?.request, { messages: ['saved'] });
    upgraded.close();
    const backups = readdirSync(dir).filter((name) => name.startsWith('test.db.backup-'));
    assert.equal(backups.length, 1);
    const backupName = backups[0];
    assert.ok(backupName);
    // Windows has no POSIX mode bits: chmod is a no-op there and read-only is a file attribute.
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, backupName)).mode & 0o777, 0o600);
    }
    const backup = new DatabaseSync(join(dir, backupName));
    assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 0);
    assert.equal(backup.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
    backup.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const version of [8, 9] as const) {
  test(`版本 ${version} 升级前备份原始数据库`, () => {
    const dir = mkdtempSync(join(tmpdir(), `loom-v${version}-`));
    const path = join(dir, 'test.db');
    try {
      const initial = new Storage(path);
      initial.create({ id: 'old', createdAt: '1', request: { messages: ['saved'] } });
      initial.close();
      const legacy = new DatabaseSync(path);
      legacy.exec(`ALTER TABLE session_cost_totals DROP COLUMN revision;
        ${version === 8 ? 'ALTER TABLE records DROP COLUMN question;' : ''}
        PRAGMA user_version = ${version}`);
      legacy.close();
      const upgraded = new Storage(path);
      assert.deepEqual(upgraded.get('old')?.request, { messages: ['saved'] });
      upgraded.close();
      const backups = readdirSync(dir).filter((name) => name.startsWith('test.db.backup-'));
      assert.equal(backups.length, 1);
      const backup = new DatabaseSync(join(dir, backups[0]!), { readOnly: true });
      try {
        assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, version);
        assert.equal(backup.prepare('SELECT id FROM records').get()?.id, 'old');
        assert.equal(backup.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      } finally {
        backup.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('版本 1 升级前备份并保留记录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-v1-'));
  const path = join(dir, 'test.db');
  try {
    const initial = new Storage(path);
    initial.create({ id: 'old', createdAt: '1', request: { messages: ['saved'] } });
    initial.close();
    const legacy = new DatabaseSync(path);
    makeLegacy(legacy, 1);
    legacy.close();

    const upgraded = new Storage(path);
    assert.deepEqual(upgraded.get('old')?.request, { messages: ['saved'] });
    upgraded.close();
    const backupName = readdirSync(dir).find((name) => name.startsWith('test.db.backup-'));
    assert.ok(backupName);
    const backup = new DatabaseSync(join(dir, backupName));
    assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(backup.prepare('SELECT id FROM records').get()?.id, 'old');
    assert.equal(
      backup.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'pi_sources'").get()?.n,
      0,
    );
    backup.close();
    const current = new DatabaseSync(path);
    assert.equal(current.prepare('PRAGMA user_version').get()?.user_version, 10);
    assert.equal(
      current.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'pi_sources'").get()?.n,
      1,
    );
    current.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('缺少关键约束的旧库拒绝升级并保留备份', () => {
  const schemas = [
    [
      '缺少外键',
      'id TEXT PRIMARY KEY',
      'created_at TEXT NOT NULL',
      'record_id TEXT NOT NULL, unit_id INTEGER NOT NULL, PRIMARY KEY(record_id, unit_id)',
    ],
    [
      '缺少主键',
      'id TEXT',
      'created_at TEXT NOT NULL',
      'record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE, unit_id INTEGER NOT NULL REFERENCES units(id), PRIMARY KEY(record_id, unit_id)',
    ],
    [
      '缺少非空约束',
      'id TEXT PRIMARY KEY',
      'created_at TEXT',
      'record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE, unit_id INTEGER NOT NULL REFERENCES units(id), PRIMARY KEY(record_id, unit_id)',
    ],
    [
      '缺少级联删除',
      'id TEXT PRIMARY KEY',
      'created_at TEXT NOT NULL',
      'record_id TEXT NOT NULL REFERENCES records(id), unit_id INTEGER NOT NULL REFERENCES units(id), PRIMARY KEY(record_id, unit_id)',
    ],
  ] as const;
  for (const [description, id, createdAt, refs] of schemas) {
    const dir = mkdtempSync(join(tmpdir(), 'loom-incomplete-'));
    const path = join(dir, 'test.db');
    try {
      const db = new DatabaseSync(path);
      db.exec(`
        CREATE TABLE records (${id}, session_id TEXT, branch_id TEXT, ${createdAt},
          status TEXT NOT NULL, error TEXT, summary TEXT NOT NULL, request TEXT NOT NULL,
          forwarded_request TEXT NOT NULL, response TEXT, raw_response BLOB);
        CREATE TABLE units (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL,
          hash TEXT NOT NULL, content BLOB NOT NULL);
        CREATE TABLE refs (${refs});
        INSERT INTO records(id, created_at, status, summary, request, forwarded_request)
          VALUES ('old', '1', 'in_progress', '{}', '[]', '[]');
      `);
      db.close();
      assert.throws(() => new Storage(path), /Unrecognized/, description);
      const backups = readdirSync(dir).filter((name) => name.startsWith('test.db.backup-'));
      assert.equal(backups.length, 1, description);
      const backupName = backups[0];
      assert.ok(backupName);
      for (const file of [path, join(dir, backupName)]) {
        const check = new DatabaseSync(file);
        assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 0);
        assert.equal(check.prepare('SELECT id FROM records').get()?.id, 'old');
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('未知数据库及未来版本不会被当成旧库修改', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-unknown-'));
  const path = join(dir, 'test.db');
  try {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE private_data(value TEXT); INSERT INTO private_data VALUES ('keep')");
    db.close();
    assert.throws(() => new Storage(path), /Unrecognized/);
    const check = new DatabaseSync(path);
    assert.equal(check.prepare('SELECT value FROM private_data').get()?.value, 'keep');
    check.exec('PRAGMA user_version = 99');
    check.close();
    assert.throws(() => new Storage(path), /Unsupported database version/);
    assert.equal(readdirSync(dir).filter((name) => name.includes('.backup-')).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移失败时回滚原库并保留升级前备份', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-failed-'));
  const path = join(dir, 'test.db');
  try {
    const storage = new Storage(path);
    storage.create({ id: 'old', createdAt: '1', request: { messages: ['safe'] } });
    storage.close();
    const db = new DatabaseSync(path);
    makeLegacy(db);
    db.exec('DROP INDEX records_created; CREATE VIEW records_created AS SELECT 1');
    db.close();
    assert.throws(() => new Storage(path), /records_created/);
    const backups = readdirSync(dir).filter((name) => name.startsWith('test.db.backup-'));
    assert.equal(backups.length, 1);
    const backupName = backups[0];
    assert.ok(backupName);
    for (const file of [path, join(dir, backupName)]) {
      const check = new DatabaseSync(file);
      assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 0);
      assert.equal(check.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('中断遗留空数据库可恢复并建立引用索引', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-empty-'));
  const path = join(dir, 'test.db');
  try {
    new DatabaseSync(path).close();
    const storage = new Storage(path);
    const db = new DatabaseSync(path);
    const indexes = db.prepare('PRAGMA index_list(refs)').all();
    assert.ok(indexes.some((index) => index.name === 'refs_unit'));
    db.close();
    storage.close();
    assert.equal(readdirSync(dir).filter((name) => name.includes('.backup-')).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('多个进程同时创建或升级数据库', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-concurrent-'));
  const path = join(dir, 'test.db');
  const module = pathToFileURL(join(process.cwd(), 'src/storage.ts')).href;
  const run = async () => {
    const results = await Promise.allSettled(
      Array.from(
        { length: 8 },
        () =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, [
              '--input-type=module',
              '-e',
              `import { Storage } from ${JSON.stringify(module)}; const s = new Storage(process.argv[1]); s.close();`,
              path,
            ]);
            let errors = '';
            child.stderr.on('data', (chunk: Buffer) => {
              errors += chunk.toString();
            });
            child.on('error', reject);
            child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(errors))));
          }),
      ),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  };
  try {
    await run();
    const db = new DatabaseSync(path);
    makeLegacy(db);
    db.close();
    await run();
    assert.equal(readdirSync(dir).filter((name) => name.includes('.backup-')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('现有版本数据库补建索引并保持其他孤立内容', () =>
  fixture((storage, db) => {
    storage.create({ id: 'a', createdAt: '1', request: { messages: ['a'] } });
    db.exec("INSERT INTO units(scope, kind, hash, content) VALUES ('orphan', 'x', 'x', X'00')");
    assert.equal(storage.delete('a'), true);
    assert.equal(count(db), 1);
    db.exec('DROP INDEX refs_unit');
    const reopened = new Storage(String(db.prepare('PRAGMA database_list').get()?.file));
    reopened.close();
    assert.ok(
      db
        .prepare('PRAGMA index_list(refs)')
        .all()
        .some((index) => index.name === 'refs_unit'),
    );
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM refs WHERE unit_id = ?').all(1);
    assert.ok(plan.some((row) => String(row.detail).includes('refs_unit')));
  }));

test('WAL 模式升级备份包含已提交数据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-wal-'));
  const path = join(dir, 'test.db');
  try {
    const initial = new Storage(path);
    initial.close();
    const db = new DatabaseSync(path);
    makeLegacy(db);
    db.exec(
      "PRAGMA journal_mode = WAL; INSERT INTO records(id, created_at, status, summary, request, forwarded_request) VALUES ('wal', '1', 'in_progress', '{}', '[]', '[]')",
    );
    const upgraded = new Storage(path);
    assert.equal(upgraded.get('wal')?.id, 'wal');
    upgraded.close();
    const backupName = readdirSync(dir).find((name) => name.includes('.backup-'));
    assert.ok(backupName);
    const backup = new DatabaseSync(join(dir, backupName));
    assert.equal(backup.prepare('SELECT id FROM records').get()?.id, 'wal');
    backup.close();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
