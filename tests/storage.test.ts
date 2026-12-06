import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { Storage } from '../src/storage.ts';
import { ContentStore } from '../src/storage-content.ts';
import { storageSchemaVersion } from '../src/storage-schema.ts';
import { SnapshotStore, snapshotUnits } from '../src/storage-snapshots.ts';
import {
  createLegacyDatabase,
  makeVersion8,
  makeVersion9,
  makeVersion10,
} from './legacy-schema.ts';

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

// Freeze the old three-table layout, reconstructing the new content references first.
function makeLegacy(db: DatabaseSync, version: 0 | 1 = 0) {
  const content = new ContentStore(db),
    snapshots = new SnapshotStore(db, content);
  const records = db
    .prepare('SELECT * FROM records')
    .all()
    .map((row) => {
      const response = row.response === null ? null : content.read(Number(row.response));
      const raw =
        Number(row.raw_shared) === 1 && response !== null
          ? JSON.parse(response).raw
          : row.raw_response === null
            ? null
            : content.read(Number(row.raw_response));
      return {
        id: String(row.id),
        session_id: row.session_id === null ? null : String(row.session_id),
        branch_id: row.branch_id === null ? null : String(row.branch_id),
        created_at: String(row.created_at),
        status: String(row.status),
        error: row.error === null ? null : String(row.error),
        summary: String(row.summary),
        request: snapshots.read(Number(row.request)),
        forwarded_request: snapshots.read(Number(row.forwarded_request)),
        response,
        raw_response: raw === null ? null : deflateSync(raw),
      };
    });
  const units = db
    .prepare('SELECT * FROM units')
    .all()
    .map((row) => ({
      id: Number(row.id),
      scope: String(row.scope),
      kind: String(row.kind),
      hash: String(row.hash),
      content: deflateSync(content.read(Number(row.content))),
    }));
  db.exec('PRAGMA foreign_keys=OFF');
  for (const row of db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all())
    db.exec(`DROP TABLE "${String(row.name).replaceAll('"', '""')}"`);
  createLegacyDatabase(db, version);
  db.exec('DELETE FROM records');
  const insert = db.prepare(
    'INSERT INTO records(id,session_id,branch_id,created_at,status,error,summary,request,forwarded_request,response,raw_response) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
  );
  const unit = db.prepare('INSERT INTO units(id,scope,kind,hash,content) VALUES(?,?,?,?,?)');
  const reference = db.prepare('INSERT INTO refs(record_id,unit_id) VALUES(?,?)');
  for (const row of units) unit.run(row.id, row.scope, row.kind, row.hash, row.content);
  for (const row of records) {
    insert.run(
      row.id,
      row.session_id,
      row.branch_id,
      row.created_at,
      row.status,
      row.error,
      row.summary,
      row.request,
      row.forwarded_request,
      row.response,
      row.raw_response,
    );
    for (const id of new Set([
      ...snapshotUnits(row.request),
      ...snapshotUnits(row.forwarded_request),
    ]))
      reference.run(row.id, id);
  }
  db.exec('PRAGMA foreign_keys=ON');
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

test('相同快照只还原一次，两份正文仍可各自修改', () =>
  fixture((storage) => {
    const request = {
      model: 'model',
      messages: [
        { role: 'user', content: '中文 🙂\n"quoted"' },
        { role: 'assistant', content: '' },
      ],
      tools: [],
      temperature: 0,
      stop: null,
    };
    storage.create({ id: 'a', createdAt: '1', request });
    const detail = storage.getDetail('a');
    assert.ok(detail);
    assert.equal(detail.forwardedSame, true);
    assert.equal(
      detail.requestBodyBytes,
      Buffer.byteLength(JSON.stringify(detail.request), 'utf8'),
    );
    assert.deepEqual(detail.forwardedRequest, detail.request);
    const received = detail.request.messages as { content: string }[];
    const forwarded = detail.forwardedRequest.messages as { content: string }[];
    assert.ok(received[0] && forwarded[0]);
    assert.notEqual(received[0], forwarded[0]);
    received[0].content = 'caller edit';
    assert.equal(forwarded[0].content, '中文 🙂\n"quoted"');
  }));

test('请求体大小按存储的 JSON 字节数精确统计', () =>
  fixture((storage) => {
    const request = { messages: [{ role: 'user', content: 'short' }] };
    const forwarded = {
      messages: [
        { role: 'user', content: 'longer 中文🙂 \u0000 "escaped\\"' },
        { role: 'tool', content: [{ type: 'text', text: 'x' }] },
      ],
      temperature: 0.5,
      nested: { list: [1, 2.5, null, true, '文本'], empty: [], object: {} },
      tools: null,
    };
    storage.create({ id: 'a', createdAt: '1', request, forwardedRequest: forwarded });
    const detail = storage.getDetail('a');
    assert.ok(detail);
    assert.equal(detail.forwardedSame, false);
    assert.equal(detail.requestBodyBytes, Buffer.byteLength(JSON.stringify(forwarded), 'utf8'));
    assert.deepEqual(detail.forwardedRequest, forwarded);
    assert.equal(JSON.stringify(storage.get('a')?.request), JSON.stringify(request));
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

test('旧版本数据库在改动前被拒绝并提示显式迁移', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-migration-'));
  const path = join(dir, 'test.db');
  try {
    // 从零构造旧库：没有经过新版本打开，日志模式仍是 rollback journal。
    const created = new DatabaseSync(path);
    createLegacyDatabase(created);
    created.close();
    const before = readFileSync(path);
    assert.throws(
      () => new Storage(path),
      /Database schema version 0 requires an explicit offline migration to version 12/,
    );
    // 拒绝发生在建表、备份和 journal_mode 之前：原库一个字节都没变，也没有备份文件。
    assert.deepEqual(readFileSync(path), before);
    assert.equal(readdirSync(dir).filter((name) => name.includes('.backup-')).length, 0);
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 0);
    assert.equal(check.prepare('PRAGMA journal_mode').get()?.journal_mode, 'delete');
    assert.equal(check.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const downgrade = { 8: makeVersion8, 9: makeVersion9, 10: makeVersion10 } as const;
for (const version of [8, 9, 10] as const) {
  test(`版本 ${version} 数据库被拒绝且不改动表结构`, () => {
    const dir = mkdtempSync(join(tmpdir(), `loom-v${version}-`));
    const path = join(dir, 'test.db');
    try {
      const initial = new Storage(path);
      initial.create({ id: 'old', createdAt: '1', request: { messages: ['saved'] } });
      initial.close();
      const legacy = new DatabaseSync(path);
      downgrade[version](legacy);
      legacy.close();
      const before = readFileSync(path);
      assert.throws(
        () => new Storage(path),
        new RegExp(`Database schema version ${version} requires an explicit offline migration`),
      );
      assert.deepEqual(readFileSync(path), before);
      assert.equal(readdirSync(dir).filter((name) => name.includes('.backup-')).length, 0);
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, version);
        assert.equal(
          check
            .prepare(
              "SELECT count(*) AS n FROM pragma_table_info('records') WHERE name = 'raw_shared'",
            )
            .get()?.n,
          0,
        );
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('版本 1 数据库被拒绝且不补建后续表', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-v1-'));
  const path = join(dir, 'test.db');
  try {
    const initial = new Storage(path);
    initial.create({ id: 'old', createdAt: '1', request: { messages: ['saved'] } });
    initial.close();
    const legacy = new DatabaseSync(path);
    makeLegacy(legacy, 1);
    legacy.close();

    assert.throws(
      () => new Storage(path),
      /Database schema version 1 requires an explicit offline migration/,
    );
    assert.equal(readdirSync(dir).filter((name) => name.includes('.backup-')).length, 0);
    const current = new DatabaseSync(path, { readOnly: true });
    assert.equal(current.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(
      current.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'pi_sources'").get()?.n,
      0,
    );
    current.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('缺少关键约束的旧库报告无法识别且不被改动', () => {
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
      assert.equal(
        readdirSync(dir).filter((name) => name.includes('.backup-')).length,
        0,
        description,
      );
      const check = new DatabaseSync(path, { readOnly: true });
      assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 0, description);
      assert.equal(check.prepare('SELECT id FROM records').get()?.id, 'old', description);
      check.close();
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

test('被拒绝的旧库不会被部分建表，等待离线迁移', () => {
  // 迁移仍是 Task 3 的独立工作：这里只保证旧的启动升级路径彻底消失，
  // 不会留下「建了一半」的库。将来的迁移测试应基于保留的 legacy-schema.ts 构造旧库。
  const dir = mkdtempSync(join(tmpdir(), 'loom-no-partial-'));
  const path = join(dir, 'test.db');
  try {
    const storage = new Storage(path);
    storage.create({ id: 'old', createdAt: '1', request: { messages: ['safe'] } });
    storage.close();
    const db = new DatabaseSync(path);
    makeLegacy(db);
    db.exec('DROP INDEX records_created; CREATE VIEW records_created AS SELECT 1');
    db.close();
    assert.throws(() => new Storage(path), /explicit offline migration/);
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, 0);
    assert.equal(check.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
    assert.equal(
      check.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'pi_sources'").get()?.n,
      0,
    );
    assert.equal(
      check.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'records_created'").get()
        ?.n,
      1,
    );
    check.close();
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
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, storageSchemaVersion);
    db.close();
    storage.close();
    // Windows has no POSIX mode bits: chmod is a no-op there and read-only is a file attribute.
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readdirSync(dir).filter((name) => name.includes('.backup-')).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('多个进程同时创建数据库', async () => {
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
    // 旧库对每个进程都是明确的拒绝，不会有一个进程悄悄升级它。
    await assert.rejects(run(), /explicit offline migration/);
    assert.equal(readdirSync(dir).filter((name) => name.includes('.backup-')).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('现有版本数据库补建索引并保持其他孤立内容', () =>
  fixture((storage, db) => {
    storage.create({ id: 'a', createdAt: '1', request: { messages: ['a'] } });
    db.prepare("INSERT INTO units(scope,kind,hash,content) VALUES('orphan','x','x',?)").run(
      new ContentStore(db).put('orphan'),
    );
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

test('WAL 模式的旧库被拒绝且已提交数据仍在', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-wal-'));
  const path = join(dir, 'test.db');
  try {
    const initial = new Storage(path);
    initial.close();
    const db = new DatabaseSync(path);
    makeLegacy(db);
    db.exec(
      "INSERT INTO records(id, created_at, status, summary, request, forwarded_request) VALUES ('wal', '1', 'in_progress', '{}', '[]', '[]')",
    );
    assert.equal(String(db.prepare('PRAGMA journal_mode').get()?.journal_mode), 'wal');
    assert.throws(() => new Storage(path), /explicit offline migration/);
    assert.equal(db.prepare('SELECT id FROM records').get()?.id, 'wal');
    assert.equal(String(db.prepare('PRAGMA journal_mode').get()?.journal_mode), 'wal');
    db.close();
    assert.equal(
      readdirSync(dir).find((name) => name.includes('.backup-')),
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Responses 的 input 数组与 Anthropic 的 system 数组按单元去重并完整还原', () =>
  fixture((storage, db) => {
    const sharedInput = {
      role: 'user',
      content: [{ type: 'input_text', text: '重复上下文'.repeat(200) }],
    };
    const sharedSystem = { type: 'text', text: '大型系统提示'.repeat(200) };
    storage.create({
      id: 'resp-1',
      sessionId: 's-proto',
      createdAt: '2026-01-01T00:00:00Z',
      request: { model: 'gpt-5', input: [sharedInput] },
    });
    storage.create({
      id: 'resp-2',
      sessionId: 's-proto',
      createdAt: '2026-01-01T00:00:01Z',
      request: {
        model: 'gpt-5',
        input: [sharedInput, { role: 'user', content: [{ type: 'input_text', text: '追问' }] }],
      },
    });
    storage.create({
      id: 'anth-1',
      sessionId: 's-proto',
      createdAt: '2026-01-01T00:00:02Z',
      request: {
        model: 'claude-sonnet',
        system: [sharedSystem],
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    storage.create({
      id: 'anth-2',
      sessionId: 's-proto',
      createdAt: '2026-01-01T00:00:03Z',
      request: {
        model: 'claude-sonnet',
        system: [sharedSystem],
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'user', content: 'again' },
        ],
      },
    });
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM units WHERE kind = 'input'").get()?.n,
      2,
      'repeated Responses input items should share one unit',
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM units WHERE kind = 'system'").get()?.n,
      1,
      'repeated Anthropic system blocks should share one unit',
    );
    assert.deepEqual(storage.getDetail('resp-2')?.request.input, [
      sharedInput,
      { role: 'user', content: [{ type: 'input_text', text: '追问' }] },
    ]);
    assert.deepEqual(storage.getDetail('anth-2')?.request.system, [sharedSystem]);
  }));
