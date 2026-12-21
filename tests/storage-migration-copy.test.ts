import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { ContentStore } from '../src/storage-content.ts';
import {
  type MigrationCopyReport,
  migrateStorageCopy,
  verifyStorageCopy,
} from '../src/storage-migration-copy.ts';

/**
 * 版本 10 的精确形状：下列 DDL 取自改版前的建库语句（git 96e2675:src/storage.ts），
 * 依次叠加版本 2–10 的升级，不是用当前测试夹具改造出来的近似旧库。
 * pi_entries.raw 是未压缩的条目 JSON 文本，也没有 pi_entry_bodies。
 */
import { schema10Ddl } from './storage-migration-fixture.ts';

type Fixture = { dir: string; source: string; target: string };

function temporary(label: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), `loom-migration-copy-${label}-`));
  return { dir, source: join(dir, 'old.sqlite'), target: join(dir, 'new.sqlite') };
}

function cleanup(fixture: Fixture): void {
  rmSync(fixture.dir, { recursive: true, force: true });
}

function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** 一个覆盖各表、各 JSON 形状、多代与隐藏标记的合成 schema 10 库。 */
function createSchema10(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(schema10Ddl);
    const insertRecord = db.prepare(`INSERT INTO records
      (id, session_id, branch_id, created_at, status, error, summary, request, forwarded_request,
        response, raw_response, question)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const sharedText =
      '{ "zzz" : 3,\n  "raw" : "data: {\\"delta\\":1}\\n\\ndata: [DONE]\\n\\n",\n  "model" : "shared-model",\n  "usage" : {"prompt_tokens":3,"completion_tokens":4} }';
    insertRecord.run(
      'shared',
      'session-a',
      'branch-a',
      '2026-11-01T00:00:00.000Z',
      'complete',
      null,
      '{"title":"共享","unknown":true}',
      JSON.stringify([
        ['model', 'value', 'm'],
        ['messages', 'refs', [1]],
      ]),
      JSON.stringify([
        ['model', 'value', 'forwarded-m'],
        ['messages', 'refs', [1]],
      ]),
      sharedText,
      deflateSync('data: {"delta":1}\n\ndata: [DONE]\n\n'),
      null,
    );
    const splitText = '{"model":["weird"],"raw":"trimmed","extra":{"z":1,"a":[2,3]}}';
    insertRecord.run(
      'split',
      'session-a',
      null,
      '2026-11-01T00:01:00.000Z',
      'complete',
      null,
      '{}',
      JSON.stringify([['messages', 'refs', [7, 1]]]),
      JSON.stringify([['messages', 'refs', [7, 1]]]),
      splitText,
      deflateSync('data: {"delta":"full"}\n\ndata: [DONE]\n\n'),
      '{"turn":2}',
    );
    insertRecord.run(
      'pending',
      'session-b',
      null,
      '2026-11-01T00:02:00.000Z',
      'in_progress',
      null,
      '{}',
      '[]',
      '[]',
      null,
      deflateSync('data: {"delta":"partial"}'),
      null,
    );
    insertRecord.run(
      'failed',
      null,
      null,
      '2026-11-01T00:03:00.000Z',
      'error',
      'boom',
      '{}',
      '[]',
      '[]',
      'null',
      null,
      null,
    );
    const insertUnit = db.prepare(
      'INSERT INTO units (id, scope, kind, hash, content) VALUES (?, ?, ?, ?, ?)',
    );
    insertUnit.run(1, 'session-a', 'request', 'h1', deflateSync('{"k":1}'));
    insertUnit.run(7, 'global', 'tool', 'h2', deflateSync('["valid",7]'));
    // 非对象响应：数组 JSON 没有 model/usage，投影必须是 NULL 而不是缺省值。
    insertRecord.run(
      'array',
      'session-b',
      null,
      '2026-11-01T00:04:00.000Z',
      'complete',
      null,
      '{}',
      '[]',
      '[]',
      '[1, "two", {"nested": true}]',
      null,
      null,
    );
    db.prepare('INSERT INTO refs (record_id, unit_id) VALUES (?, ?)').run('shared', 1);
    db.prepare('INSERT INTO refs (record_id, unit_id) VALUES (?, ?)').run('split', 7);
    db.prepare('INSERT INTO refs (record_id, unit_id) VALUES (?, ?)').run('split', 1);

    db.prepare('INSERT INTO pi_roots (path, identity) VALUES (?, ?)').run(
      '/syn/root',
      'root-identity',
    );
    db.prepare(`INSERT INTO pi_sources
      (id, session_id, path, root, identity, status, active_generation)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      'src',
      'session-a',
      '/syn/root/a.jsonl',
      '/syn/root',
      'dev:1',
      'available',
      2,
    );
    db.prepare(`INSERT INTO pi_sources
      (id, session_id, path, root, identity, status, active_generation)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      'other',
      'session-b',
      '/syn/root/b.jsonl',
      '/syn/root',
      'dev:2',
      'cleaned',
      0,
    );
    const insertGeneration = db.prepare(
      'INSERT INTO pi_generations (source_id, generation, offset, checkpoint) VALUES (?, ?, ?, ?)',
    );
    insertGeneration.run('src', 0, 2, '{"hash":"g0","header":{"parentSession":"/syn/root/z"}}');
    insertGeneration.run(
      'src',
      1,
      0,
      '{"hash":"g1","line":12,"segments":[{"offset":0,"hash":"s"}]}',
    );
    insertGeneration.run('src', 2, 3, null);
    insertGeneration.run('other', 0, 1, null);

    const insertEntry = db.prepare(`INSERT INTO pi_entries
      (source_id, generation, id, parent_id, type, timestamp, offset, raw)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const entries: [
      string,
      number,
      string,
      string | null,
      string,
      string | null,
      number,
      unknown,
    ][] = [
      [
        'src',
        0,
        'u1',
        null,
        'message',
        '2026-11-01T00:00:00Z',
        0,
        {
          id: 'u1',
          type: 'message',
          message: { role: 'user', content: 'first prompt  ' },
          unknown: { z: 1, a: 2 },
        },
      ],
      [
        'src',
        0,
        'a1',
        'u1',
        'message',
        '2026-11-01T00:00:01Z',
        1,
        {
          id: 'a1',
          type: 'message',
          message: {
            role: 'assistant',
            model: 'deepseek-flash',
            responseModel: 'deepseek-flash-2026',
            responseId: 'resp-1',
            content: [
              { type: 'text', text: 'answer' },
              { type: 'image', data: 'AAA' },
            ],
            usage: {
              input: 10,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              cacheWrite1h: 5,
              totalTokens: 12,
            },
          },
        },
      ],
      [
        'src',
        1,
        'info',
        null,
        'session_info',
        '2026-11-01T00:00:02Z',
        0,
        {
          id: 'info',
          type: 'session_info',
          name: '会话标题',
          message: {
            role: 'assistant',
            content: [{ text: 'not-first' }, { text: 'second' }],
            usage: { input: true, output: 1.5, cacheRead: null, totalTokens: 'x' },
          },
        },
      ],
      [
        'src',
        1,
        'u2',
        null,
        'message',
        '2026-11-01T00:00:03Z',
        1,
        {
          id: 'u2',
          type: 'message',
          message: { role: 'user', content: [{ type: 'text', text: 'block prompt' }] },
        },
      ],
      [
        'src',
        2,
        'long',
        null,
        'message',
        '2026-11-01T00:00:04Z',
        2,
        {
          id: 'long',
          type: 'message',
          message: { role: 'user', content: '😀'.repeat(1200) },
          note: { nested: { order: 'z-first', after: 'a' } },
        },
      ],
      [
        'src',
        2,
        'empty',
        null,
        'custom',
        null,
        0,
        { id: 'empty', type: 'custom', payload: [1, 2, { b: true, a: null }] },
      ],
      [
        'other',
        0,
        'other-1',
        null,
        'message',
        null,
        0,
        { id: 'other-1', type: 'message', message: { role: 'assistant', content: 'text' } },
      ],
    ];
    for (const [sourceId, generation, id, parentId, type, timestamp, offset, raw] of entries)
      insertEntry.run(
        sourceId,
        generation,
        id,
        parentId,
        type,
        timestamp,
        offset,
        JSON.stringify(raw),
      );

    db.prepare(`INSERT INTO pi_hidden
      (session_id, source_id, generation, baseline_offset, baseline_identity, baseline_hash)
      VALUES (?, ?, ?, ?, ?, ?)`).run('session-a', 'src', 1, 2, 'dev:1', 'hash-base');
    db.prepare('INSERT INTO pi_hidden (session_id) VALUES (?)').run('session-z');
    db.prepare(`INSERT INTO pi_sync_state
      (id, phase, completed, failed, error, failures) VALUES (1, ?, ?, ?, ?, ?)`).run(
      'idle',
      5,
      2,
      '{"message":"earlier"}',
      '[{"id":"x"}]',
    );
    db.prepare('INSERT INTO request_costs (record_id, snapshot) VALUES (?, ?)').run(
      'shared',
      '{"model":"m","amount":0.5}',
    );
    db.prepare(`INSERT INTO pi_costs (source_id, entry_id, content_hash, snapshot)
      VALUES (?, ?, ?, ?)`).run('src', 'a1', 'hash-a1', '{"amount":0.1}');
    db.prepare(`INSERT INTO pi_cost_views (source_id, generation, offset, version, records)
      VALUES (?, ?, ?, ?, ?)`).run('src', 1, 2, 'v1', '{"stale":true}');
    db.prepare('INSERT INTO request_cost_unavailable (record_id, version) VALUES (?, ?)').run(
      'failed',
      'v0',
    );
    db.prepare(`INSERT INTO session_cost_totals (scope, fingerprint, summary, revision)
      VALUES (?, ?, ?, ?)`).run('session-a', 'fp', '{"total":0.6}', 'rev-1');
  } finally {
    db.close();
  }
}

function copyFixture(label: string, batchSize?: number): Fixture {
  const fixture = temporary(label);
  createSchema10(fixture.source);
  const options = batchSize === undefined ? {} : { batchSize };
  migrateStorageCopy(fixture.source, fixture.target, options);
  return fixture;
}

const expectedCopied: MigrationCopyReport['copied'] = {
  records: 5,
  units: 2,
  refs: 3,
  pi_roots: 1,
  pi_sources: 2,
  pi_generations: 4,
  pi_entries: 7,
  pi_hidden: 2,
  pi_sync_state: 1,
  request_costs: 1,
  pi_costs: 1,
};

test('schema 10 全库复制到 schema 12，逻辑内容与来源一致', () => {
  const fixture = temporary('full');
  try {
    createSchema10(fixture.source);
    const report = migrateStorageCopy(fixture.source, fixture.target);
    assert.deepEqual(report.copied, expectedCopied);
    assert.equal(report.sourceVersion, 10);
    assert.equal(report.targetVersion, 12);
    // 派生缓存不复制，行数作为「需要重算」的证据报告出来。
    assert.deepEqual(report.cleared, {
      pi_cost_views: 1,
      request_cost_unavailable: 1,
      session_cost_totals: 1,
    });

    const target = new DatabaseSync(fixture.target, { readOnly: true });
    try {
      assert.equal(target.prepare('PRAGMA user_version').get()?.user_version, 12);
      for (const table of [
        'pi_cost_views',
        'request_cost_unavailable',
        'session_cost_totals',
      ] as const)
        assert.equal(
          target.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n,
          0,
          `${table} must be left empty for recomputation`,
        );
      assert.equal(
        target
          .prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name = 'pi_entry_bodies'")
          .get()?.n,
        1,
      );
      const record = target
        .prepare(
          'SELECT response, raw_shared, response_model, response_usage FROM records WHERE id = ?',
        )
        .get('shared') as Record<string, unknown>;
      assert.equal(record.raw_shared, 1);
      assert.equal(record.response_model, '"shared-model"');
      assert.equal(record.response_usage, '{"prompt_tokens":3,"completion_tokens":4}');
      assert.equal(
        new ContentStore(target).read(Number(record.response)),
        '{ "zzz" : 3,\n  "raw" : "data: {\\"delta\\":1}\\n\\ndata: [DONE]\\n\\n",\n  "model" : "shared-model",\n  "usage" : {"prompt_tokens":3,"completion_tokens":4} }',
        'the response text is not re-serialized, so whitespace and field order survive',
      );

      const body = target
        .prepare(
          'SELECT body FROM pi_entry_bodies WHERE source_id = ? AND generation = ? AND id = ?',
        )
        .get('src', 2, 'long') as Record<string, unknown>;
      assert.equal(
        new ContentStore(target).read(Number(body.body)).includes('😀'.repeat(1200)),
        true,
        'entry bodies keep the original JSON text',
      );
    } finally {
      target.close();
    }
  } finally {
    cleanup(fixture);
  }
});

test('迁移不改动源库文件，也不产生 WAL/SHM 或目标覆盖', () => {
  const fixture = temporary('readonly-source');
  try {
    createSchema10(fixture.source);
    const before = fileHash(fixture.source);
    const sourceFiles = readdirSync(fixture.dir).sort();
    migrateStorageCopy(fixture.source, fixture.target);
    assert.equal(fileHash(fixture.source), before);
    assert.deepEqual(
      readdirSync(fixture.dir)
        .filter((name) => name !== 'new.sqlite')
        .sort(),
      sourceFiles,
      'the source gains no journal, WAL or backup file',
    );
    const source = new DatabaseSync(fixture.source, { readOnly: true });
    try {
      assert.equal(source.prepare('PRAGMA user_version').get()?.user_version, 10);
      assert.equal(
        source
          .prepare("SELECT COUNT(*) AS n FROM pragma_table_info('pi_entries') WHERE name = 'raw'")
          .get()?.n,
        1,
      );
    } finally {
      source.close();
    }
  } finally {
    cleanup(fixture);
  }
});

test('WAL 模式的 schema 10 源库同样只读复制，主文件字节不变', () => {
  const fixture = temporary('wal-source');
  // 写连接保持打开，这样 WAL 里还有未 checkpoint 的帧，源库就是真实运行时的形状。
  const wal = new DatabaseSync(fixture.source);
  try {
    createSchema10(fixture.source);
    wal.exec('PRAGMA journal_mode = WAL');
    wal.prepare('UPDATE records SET summary = ? WHERE id = ?').run('{"wal":true}', 'pending');
    const before = fileHash(fixture.source);
    assert.equal(readdirSync(fixture.dir).includes('old.sqlite-wal'), true, 'WAL frames exist');

    const report = migrateStorageCopy(fixture.source, fixture.target);
    assert.equal(report.copied.records, 5);
    verifyStorageCopy(fixture.source, fixture.target);
    assert.equal(fileHash(fixture.source), before, 'the source database file is untouched');

    const target = new DatabaseSync(fixture.target, { readOnly: true });
    try {
      // 未 checkpoint 的写入也必须被复制：只读快照读得到它，复制就不能丢。
      assert.equal(
        target.prepare('SELECT summary FROM records WHERE id = ?').get('pending')?.summary,
        '{"wal":true}',
      );
    } finally {
      target.close();
    }
  } finally {
    wal.close();
    cleanup(fixture);
  }
});

test('已有目标文件时拒绝覆盖并保留原内容', () => {
  const fixture = temporary('existing-target');
  try {
    createSchema10(fixture.source);
    const existing = new DatabaseSync(fixture.target);
    existing.exec("CREATE TABLE keep(value TEXT); INSERT INTO keep VALUES ('untouched')");
    existing.close();
    const before = fileHash(fixture.target);
    assert.throws(
      () => migrateStorageCopy(fixture.source, fixture.target),
      /Migration target already exists, refusing to overwrite/,
    );
    assert.equal(fileHash(fixture.target), before);
    const check = new DatabaseSync(fixture.target, { readOnly: true });
    try {
      assert.equal(check.prepare('SELECT value FROM keep').get()?.value, 'untouched');
    } finally {
      check.close();
    }
  } finally {
    cleanup(fixture);
  }
});

test('源库仅支持 schema10/11：更高、过旧版本和陌生表都被拒绝', () => {
  const fixture = temporary('source-version');
  try {
    createSchema10(fixture.source);
    const db = new DatabaseSync(fixture.source);
    db.exec('PRAGMA user_version = 12');
    db.close();
    assert.throws(
      () => migrateStorageCopy(fixture.source, fixture.target),
      /Unsupported migration source schema version 12/,
    );
    assert.equal(readdirSync(fixture.dir).includes('new.sqlite'), false);

    const older = new DatabaseSync(fixture.source);
    older.exec('PRAGMA user_version = 9');
    older.close();
    assert.throws(
      () => migrateStorageCopy(fixture.source, fixture.target),
      /Unsupported migration source schema version 9/,
    );

    const extra = new DatabaseSync(fixture.source);
    extra.exec('PRAGMA user_version = 10; CREATE TABLE mystery(value TEXT)');
    extra.close();
    assert.throws(
      () => migrateStorageCopy(fixture.source, fixture.target),
      /source database tables do not match schema 10/,
    );
    assert.equal(readdirSync(fixture.dir).includes('new.sqlite'), false);
  } finally {
    cleanup(fixture);
  }
});

test('损坏的响应正文让迁移失败，且不留下目标文件', () => {
  for (const [label, response, rawResponse] of [
    ['invalid json', '{"broken":', null],
    ['invalid raw deflate', '{"model":"m"}', new Uint8Array([1, 2, 3, 4])],
  ] as const) {
    const fixture = temporary('corrupt');
    try {
      createSchema10(fixture.source);
      const db = new DatabaseSync(fixture.source);
      db.prepare('UPDATE records SET response = ?, raw_response = ? WHERE id = ?').run(
        response,
        rawResponse,
        'split',
      );
      db.close();
      assert.throws(
        () => migrateStorageCopy(fixture.source, fixture.target),
        /records id=split: /,
        label,
      );
      assert.equal(
        readdirSync(fixture.dir).includes('new.sqlite'),
        false,
        `${label}: no half-built target is left behind`,
      );
    } finally {
      cleanup(fixture);
    }
  }
});

test('未完成记录的损坏原始流在复制时即被拒绝', () => {
  const f = temporary('null-response-corrupt');
  try {
    createSchema10(f.source);
    const db = new DatabaseSync(f.source);
    db.prepare('UPDATE records SET raw_response=? WHERE id=?').run(
      new Uint8Array([9, 9, 9, 9]),
      'pending',
    );
    db.close();
    assert.throws(
      () => migrateStorageCopy(f.source, f.target),
      /records id=pending: raw_response is not valid deflate/,
    );
    assert.equal(readdirSync(f.dir).includes('new.sqlite'), false);
  } finally {
    cleanup(f);
  }
});

test('完整迁移通过验证：响应原文、原始流、pi 原文/投影、引用与完整性检查', () => {
  const fixture = copyFixture('verify');
  try {
    const verification = verifyStorageCopy(fixture.source, fixture.target);
    assert.deepEqual(verification.compared, expectedCopied);
    assert.equal(verification.integrity, 'ok');
    assert.equal(verification.sourceVersion, 10);
    assert.equal(verification.targetVersion, 12);
    assert.deepEqual(verification.cleared, {
      pi_cost_views: 1,
      request_cost_unavailable: 1,
      session_cost_totals: 1,
    });
  } finally {
    cleanup(fixture);
  }
});

test('含 NUL 的 Windows 输出按 Unicode 字符保留摘要，并严格校验正文和摘要', () => {
  const fixture = temporary('nul-text');
  try {
    createSchema10(fixture.source);
    const text = `Windows\u0000命令输出\r\n${'😀中文'.repeat(500)}`;
    const raws = [
      { id: 'u1', message: { role: 'user', content: text } },
      { id: 'a1', message: { role: 'toolResult', content: [{ type: 'text', text }] } },
    ];
    const source = new DatabaseSync(fixture.source);
    try {
      const update = source.prepare('UPDATE pi_entries SET raw = ? WHERE id = ?');
      for (const raw of raws) update.run(JSON.stringify(raw), raw.id);
    } finally {
      source.close();
    }
    migrateStorageCopy(fixture.source, fixture.target);
    assert.equal(verifyStorageCopy(fixture.source, fixture.target).integrity, 'ok');
    const target = new DatabaseSync(fixture.target);
    try {
      const expected = Array.from(text).slice(0, 1000).join('');
      for (const raw of raws) {
        const row = target
          .prepare(`SELECT e.first_text, e.preview, b.body FROM pi_entries e
            JOIN pi_entry_bodies b USING (source_id, generation, id) WHERE e.id = ?`)
          .get(raw.id);
        assert.equal(row?.first_text, expected);
        assert.equal(row?.preview, expected);
        assert.equal(new ContentStore(target).read(Number(row?.body)), JSON.stringify(raw));
      }
      // 不得把这次修复做成跳过校验：NUL 后的摘要被截掉仍须报错。
      target.prepare("UPDATE pi_entries SET preview = 'Windows' WHERE id = 'u1'").run();
    } finally {
      target.close();
    }
    assert.throws(() => verifyStorageCopy(fixture.source, fixture.target), /preview differs/);
  } finally {
    cleanup(fixture);
  }
});

test('小批次复制与默认批次得到同样的库', () => {
  const one = copyFixture('batch-one', 1);
  const big = copyFixture('batch-big', 1000);
  try {
    assert.deepEqual(
      verifyStorageCopy(one.source, one.target, { batchSize: 1 }).compared,
      expectedCopied,
    );
    assert.deepEqual(
      verifyStorageCopy(big.source, big.target, { batchSize: 1000 }).compared,
      expectedCopied,
    );
    const read = (path: string) => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return db
          .prepare(
            'SELECT id, hash, role, model, response_model, name, first_text, preview, input_tokens, has_cache_write_1h FROM pi_entries ORDER BY source_id, generation, id',
          )
          .all();
      } finally {
        db.close();
      }
    };
    assert.deepEqual(read(one.target), read(big.target));
  } finally {
    cleanup(one);
    cleanup(big);
  }
});

test('批次大小必须为正整数', () => {
  const fixture = temporary('batch-invalid');
  try {
    createSchema10(fixture.source);
    assert.throws(
      () => migrateStorageCopy(fixture.source, fixture.target, { batchSize: 0 }),
      /batch size must be a positive integer/,
    );
    assert.throws(
      () => migrateStorageCopy(fixture.source, fixture.target, { batchSize: 1.5 }),
      /batch size must be a positive integer/,
    );
    assert.throws(
      () => migrateStorageCopy(fixture.source, fixture.source),
      /must be different files/,
    );
  } finally {
    cleanup(fixture);
  }
});

test('a version 12 migration target made before deletion markers still verifies', () => {
  const fixture = temporary('existing-schema12');
  try {
    createSchema10(fixture.source);
    migrateStorageCopy(fixture.source, fixture.target);
    const db = new DatabaseSync(fixture.target);
    db.exec('DROP TABLE deleted_requests');
    db.close();
    assert.equal(verifyStorageCopy(fixture.source, fixture.target).integrity, 'ok');
  } finally {
    cleanup(fixture);
  }
});

test('验证器逐条比对，不放过目标里的任何正文或投影改动', () => {
  const tamper = [
    [
      'response text',
      (db: DatabaseSync) =>
        db
          .prepare('UPDATE records SET response = ? WHERE id = ?')
          .run(new ContentStore(db).put('{"model":"shared-model"}'), 'shared'),
      /records id=shared: response text differs/,
    ],
    [
      'raw stream dropped',
      (db: DatabaseSync) =>
        db
          .prepare('UPDATE records SET raw_response = NULL, raw_shared = 0 WHERE id = ?')
          .run('split'),
      /records id=split: raw_response.*(differs|missing)/,
    ],
    [
      'wrong share flag',
      (db: DatabaseSync) =>
        db.prepare('UPDATE records SET raw_shared = 0 WHERE id = ?').run('shared'),
      /records id=shared: raw_shared differs/,
    ],
    [
      'response projection',
      (db: DatabaseSync) =>
        db.prepare('UPDATE records SET response_usage = ? WHERE id = ?').run('{}', 'shared'),
      /records id=shared: response_usage differs/,
    ],
    [
      'pi body',
      (db: DatabaseSync) =>
        db
          .prepare(
            'UPDATE pi_entry_bodies SET body = ? WHERE source_id = ? AND generation = ? AND id = ?',
          )
          .run(new ContentStore(db).put('{"id":"a1"}'), 'src', 0, 'a1'),
      /pi_entries src\/0\/a1 body does not inflate to the source raw text/,
    ],
    [
      'missing body',
      (db: DatabaseSync) =>
        db
          .prepare('DELETE FROM pi_entry_bodies WHERE source_id = ? AND generation = ? AND id = ?')
          .run('src', 1, 'u2'),
      /pi_entries src\/1\/u2 has no pi_entry_bodies body/,
    ],
    [
      'pi projection',
      (db: DatabaseSync) =>
        db
          .prepare(
            'UPDATE pi_entries SET input_tokens = 999 WHERE source_id = ? AND generation = ? AND id = ?',
          )
          .run('src', 0, 'a1'),
      /pi_entries src\/0\/a1: input_tokens differs/,
    ],
    [
      'pi provider',
      (db: DatabaseSync) =>
        db
          .prepare(
            'UPDATE pi_entries SET provider = ? WHERE source_id = ? AND generation = ? AND id = ?',
          )
          .run('tampered', 'src', 0, 'a1'),
      /pi_entries src\/0\/a1: provider differs/,
    ],
    [
      'pi preview',
      (db: DatabaseSync) =>
        db
          .prepare(
            'UPDATE pi_entries SET preview = NULL WHERE source_id = ? AND generation = ? AND id = ?',
          )
          .run('src', 2, 'long'),
      /pi_entries src\/2\/long: preview differs/,
    ],
    [
      'pi hash',
      (db: DatabaseSync) =>
        db
          .prepare(
            'UPDATE pi_entries SET hash = ? WHERE source_id = ? AND generation = ? AND id = ?',
          )
          .run('0'.repeat(64), 'src', 0, 'u1'),
      /pi_entries src\/0\/u1: hash differs/,
    ],
    [
      'missing entry',
      (db: DatabaseSync) =>
        db
          .prepare('DELETE FROM pi_entries WHERE source_id = ? AND generation = ? AND id = ?')
          .run('src', 2, 'empty'),
      /Table pi_entries has 6 row\(s\) in the target but 7 in the source/,
    ],
    [
      'unit bytes',
      (db: DatabaseSync) =>
        db
          .prepare('UPDATE units SET content = ? WHERE id = ?')
          .run(new ContentStore(db).put('null'), 7),
      /units id=7: content differs/,
    ],
    [
      'generation checkpoint',
      (db: DatabaseSync) =>
        db
          .prepare(
            'UPDATE pi_generations SET checkpoint = NULL WHERE source_id = ? AND generation = ?',
          )
          .run('src', 1),
      /pi_generations source_id=src, generation=1: checkpoint differs|pi_generations source_id=src, generation=0: checkpoint differs/,
    ],
    [
      'hidden baseline',
      (db: DatabaseSync) =>
        db
          .prepare('UPDATE pi_hidden SET baseline_hash = NULL WHERE session_id = ?')
          .run('session-a'),
      /pi_hidden session_id=session-a: baseline_hash differs/,
    ],
    [
      'cost snapshot',
      (db: DatabaseSync) =>
        db
          .prepare(
            'UPDATE pi_costs SET snapshot = ? WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
          )
          .run('{"amount":9}', 'src', 'a1', 'hash-a1'),
      /pi_costs source_id=src, entry_id=a1, content_hash=hash-a1: snapshot differs/,
    ],
    [
      'unexpected deletion marker',
      (db: DatabaseSync) => db.prepare('INSERT INTO deleted_requests(id) VALUES (?)').run('shared'),
      /Migration target deleted_requests should be empty/,
    ],
    [
      'coord cache recomputed into target',
      (db: DatabaseSync) =>
        db
          .prepare(
            'INSERT INTO session_cost_totals (scope, fingerprint, summary, revision) VALUES (?, ?, ?, ?)',
          )
          .run('session-a', 'fp', '{}', 'rev'),
      /derived cache session_cost_totals should be empty/,
    ],
  ] as const;
  // 只构建并迁移一份合成源/目标库，后续篡改用例直接复制已迁移目标文件再做单点破坏。
  const base = temporary('tamper-base');
  createSchema10(base.source);
  try {
    migrateStorageCopy(base.source, base.target);
    for (const [label, mutate, expected] of tamper)
      verifyTamper(base.source, base.target, label, mutate, expected);
  } finally {
    cleanup(base);
  }
});

function verifyTamper(
  sourcePath: string,
  migratedTargetPath: string,
  label: string,
  mutate: (db: DatabaseSync) => void,
  expected: RegExp,
): void {
  const fixture = temporary('tamper');
  copyFileSync(migratedTargetPath, fixture.target);
  try {
    const db = new DatabaseSync(fixture.target);
    try {
      mutate(db);
    } finally {
      db.close();
    }
    assert.throws(() => verifyStorageCopy(sourcePath, fixture.target), expected, label);
  } finally {
    cleanup(fixture);
  }
}

test('校验支持有空洞的 rowid，并拒绝行数相同的引用替换', () => {
  const f = temporary('refs-order');
  try {
    createSchema10(f.source);
    const source = new DatabaseSync(f.source);
    source.exec("UPDATE refs SET rowid=99 WHERE record_id='split' AND unit_id=7");
    source.close();
    migrateStorageCopy(f.source, f.target);
    verifyStorageCopy(f.source, f.target);
    const target = new DatabaseSync(f.target);
    const id = Number(
      target.prepare("SELECT request FROM records WHERE id='shared'").get()?.request,
    );
    target.prepare('UPDATE refs SET unit_id=7 WHERE snapshot_id=? AND unit_id=1').run(id);
    target.close();
    assert.throws(() => verifyStorageCopy(f.source, f.target), /refs differ/);
  } finally {
    cleanup(f);
  }
});

test('验证器检查增量引用，缺少引用即报错', () => {
  const f = copyFixture('counts');
  try {
    const db = new DatabaseSync(f.target);
    db.exec('DELETE FROM refs WHERE unit_id=7');
    db.close();
    assert.throws(() => verifyStorageCopy(f.source, f.target), /refs differ/);
  } finally {
    cleanup(f);
  }
});

test('验证器拒绝版本不对的源或目标', () => {
  const fixture = copyFixture('verify-version');
  try {
    const source = new DatabaseSync(fixture.source);
    source.exec('PRAGMA user_version = 12');
    source.close();
    assert.throws(
      () => verifyStorageCopy(fixture.source, fixture.target),
      /Unsupported migration source schema version 12/,
    );
    const back = new DatabaseSync(fixture.source);
    back.exec('PRAGMA user_version = 10');
    back.close();
    const target = new DatabaseSync(fixture.target);
    target.exec('PRAGMA user_version = 10');
    target.close();
    assert.throws(
      () => verifyStorageCopy(fixture.source, fixture.target),
      /Migration target is schema version 10, expected 12/,
    );
  } finally {
    cleanup(fixture);
  }
});
