import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

// 先把来源规模拉开，才能看出页面轮询是否仍然全库扫描。所有数据都属于本测试自己的临时库。
test('paged source polling reads only its own page and plans on indexes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-source-poll-'));
  const path = join(dir, 'db.sqlite');
  const storage = new Storage(path);
  try {
    // 400 个会话 × 5 个来源，共 2000 行；另加 50 个各自的隐藏会话。
    for (let session = 0; session < 400; session++) {
      for (let clone = 0; clone < 5; clone++) {
        storage.putPiSource({
          id: `source-${String(session).padStart(3, '0')}-${clone}`,
          sessionId: `session-${String(session).padStart(3, '0')}`,
          path: join(dir, `file-${session}-${clone}.jsonl`),
          root: dir,
          identity: `device-${session}-${clone}`,
          status: 'available',
        });
      }
    }
    for (let s = 0; s < 50; s++) {
      storage.putPiSource({
        id: `hidden-${s}`,
        sessionId: `hidden-session-${s}`,
        path: join(dir, `hidden-${s}.jsonl`),
        root: dir,
        identity: `hidden-device-${s}`,
        status: 'available',
      });
      storage.hidePiSession(`hidden-session-${s}`);
    }

    const selected = storage.piSourcePage(undefined, 'session-399');
    assert.equal(selected.rows.length, 5, '按会话查看一次给出该会话的全部来源');
    assert.equal(selected.next, null);
    assert.ok(selected.rows.every((row) => row.sessionId === 'session-399'));
    assert.ok(
      selected.rows.every((row) => row.conflict),
      '五个来源互相构成冲突',
    );
    assert.ok(
      selected.rows.every((row) => !row.hidden),
      '多来源会话不推测归属',
    );

    const page = storage.piSourcePage(undefined);
    assert.equal(page.rows.length, 20, '列表页只取 20 个来源');
    assert.equal(page.rows[0]?.id, 'hidden-0');
    const after = storage.piSourcePage(page.next ?? undefined);
    assert.equal(after.rows.length, 20);
    assert.ok((after.rows[0]?.id ?? '') > (page.rows.at(-1)?.id ?? ''), '游标继续向后');

    const hiddenAlone = storage.piSourcePage(undefined, 'hidden-session-7');
    assert.equal(hiddenAlone.rows.length, 1);
    assert.equal(hiddenAlone.rows[0]?.hidden, true);
    assert.equal(hiddenAlone.rows[0]?.conflict, false);
  } finally {
    storage.close();
  }

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const plan = (sql: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((row) => row.detail)
        .join(' / ');
    const session = plan(
      `SELECT s.id, s.session_id AS sessionId, s.status,
      (SELECT count(*) FROM pi_sources p WHERE p.session_id = s.session_id) AS peers,
      h.session_id IS NOT NULL AS hiddenSession,
      h.baseline_offset IS NOT NULL AS hiddenBaselineEstablished
      FROM pi_sources s LEFT JOIN pi_hidden h ON h.session_id = s.session_id
      WHERE s.session_id = 'session-399' ORDER BY s.id`,
    );
    assert.match(session, /USING (COVERING )?INDEX pi_sources_session/, session);
    assert.doesNotMatch(session, /SCAN pi_sources(?! USING)/, session);
    assert.match(session, /pi_hidden/, session);
    const cursor = plan(
      `SELECT s.id, s.session_id AS sessionId, s.status FROM pi_sources s
      LEFT JOIN pi_hidden h ON h.session_id = s.session_id
      WHERE s.id > 'source-000-0' ORDER BY s.id LIMIT 20`,
    );
    assert.doesNotMatch(cursor, /SCAN pi_sources(?! USING)/, cursor);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// 旧版本创建的窄索引必须被升级，否则现存库上的“同会话来源”仍要扫描整张表。
test('a database with the older single-column source index is upgraded on open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-source-index-'));
  const path = join(dir, 'db.sqlite');
  const storage = new Storage(path);
  try {
    storage.putPiSource({
      id: 'source-a',
      sessionId: 'session-a',
      path: join(dir, 'a.jsonl'),
      root: dir,
      identity: 'device-a',
      status: 'available',
    });
  } finally {
    storage.close();
  }
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`DROP INDEX pi_sources_session;
      CREATE INDEX pi_sources_session ON pi_sources(session_id);`);
  } finally {
    legacy.close();
  }
  const reopened = new Storage(path);
  try {
    const page = reopened.piSourcePage(undefined, 'session-a');
    assert.deepEqual(
      page.rows.map((row) => row.id),
      ['source-a'],
    );
  } finally {
    reopened.close();
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const index = db
      .prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='pi_sources_session'")
      .get() as { sql: string } | undefined;
    assert.match(String(index?.sql), /pi_sources_session ON pi_sources\(session_id, id\)/);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
