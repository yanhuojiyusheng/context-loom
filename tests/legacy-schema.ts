import type { DatabaseSync } from 'node:sqlite';

/**
 * 把刚建好的当前库改造成 records 的旧形状，用来构造迁移前的真实数据库。
 *
 * records.response 曾经是未压缩 JSON 文本（TEXT），也没有 raw_shared / response_model /
 * response_usage；判断旧库兼容性时列名与列类型都必须真的回到旧样子，所以整表重建而不是
 * 逐列 DROP（DROP COLUMN 改不了类型）。版本 9 之前还没有 records.question。
 */
export function makeLegacyRecords(db: DatabaseSync, question = true): void {
  db.exec(`CREATE TABLE records_legacy (
    id TEXT PRIMARY KEY, session_id TEXT, branch_id TEXT, created_at TEXT NOT NULL,
    status TEXT NOT NULL, error TEXT, summary TEXT NOT NULL,
    request TEXT NOT NULL, forwarded_request TEXT NOT NULL, response TEXT, raw_response BLOB
    ${question ? ', question TEXT' : ''}
  );
  INSERT INTO records_legacy (id, session_id, branch_id, created_at, status, error, summary,
    request, forwarded_request${question ? ', question' : ''})
    SELECT id, session_id, branch_id, created_at, status, error, summary, request,
      forwarded_request${question ? ', question' : ''} FROM records;
  DROP TABLE records;
  ALTER TABLE records_legacy RENAME TO records;
  CREATE INDEX IF NOT EXISTS records_created ON records(created_at DESC);
  CREATE INDEX IF NOT EXISTS records_session ON records(session_id, created_at DESC);`);
}

/** 版本 10：records 回到旧定义，session_cost_totals 还没有 revision。 */
export function makeVersion10(db: DatabaseSync): void {
  makeLegacyRecords(db);
  db.exec('ALTER TABLE session_cost_totals DROP COLUMN revision; PRAGMA user_version = 10');
}

/** 版本 9：同样没有 revision。列结构与 10 相同，只是版本号不同。 */
export function makeVersion9(db: DatabaseSync): void {
  makeLegacyRecords(db);
  db.exec('ALTER TABLE session_cost_totals DROP COLUMN revision; PRAGMA user_version = 9');
}

/** 版本 8：records 还没有 question。 */
export function makeVersion8(db: DatabaseSync): void {
  makeLegacyRecords(db, false);
  db.exec('ALTER TABLE session_cost_totals DROP COLUMN revision; PRAGMA user_version = 8');
}

/**
 * 从零建一个版本 0/1 的旧库（rollback journal，不是 WAL）：结构正是旧的 records/units/refs，
 * 用来验证「打开旧库失败时一个字节都不改」。
 */
export function createLegacyDatabase(db: DatabaseSync, version: 0 | 1 = 0): void {
  db.exec(`CREATE TABLE records (
    id TEXT PRIMARY KEY, session_id TEXT, branch_id TEXT, created_at TEXT NOT NULL,
    status TEXT NOT NULL, error TEXT, summary TEXT NOT NULL,
    request TEXT NOT NULL, forwarded_request TEXT NOT NULL, response TEXT, raw_response BLOB
  );
  CREATE INDEX records_created ON records(created_at DESC);
  CREATE INDEX records_session ON records(session_id, created_at DESC);
  CREATE TABLE units (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL,
    hash TEXT NOT NULL, content BLOB NOT NULL);
  CREATE TABLE refs (
    record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    unit_id INTEGER NOT NULL REFERENCES units(id), PRIMARY KEY(record_id, unit_id)
  );
  INSERT INTO records(id, created_at, status, summary, request, forwarded_request)
    VALUES ('old', '1', 'in_progress', '{}', '[]', '[]');
  PRAGMA user_version = ${version};`);
}

export type LegacyVersion = 0 | 1 | 2 | 4 | 5 | 6 | 8 | 9 | 10;

/**
 * 把当前库降级成某个旧版本的真实形状。逐版本回退 3–10 引入的列与表，供「旧库被拒绝」和将来
 * 的离线迁移测试共用；回退顺序与当初的升级顺序相反。
 */
export function makeVersion(db: DatabaseSync, version: LegacyVersion): void {
  makeLegacyRecords(db, version >= 9);
  if (version < 11) db.exec('DROP TABLE pi_entry_bodies');
  if (version < 10) db.exec('ALTER TABLE session_cost_totals DROP COLUMN revision');
  if (version < 8)
    db.exec(`DROP TABLE request_cost_unavailable; DROP TABLE session_cost_totals;
      DROP TABLE pi_cost_views`);
  if (version < 7) db.exec('DROP TABLE request_costs; DROP TABLE pi_costs');
  if (version < 6) db.exec('ALTER TABLE pi_sync_state DROP COLUMN failures');
  if (version < 5) db.exec('ALTER TABLE pi_hidden DROP COLUMN baseline_hash');
  if (version < 4) db.exec('DROP TABLE pi_roots');
  if (version < 3) db.exec('ALTER TABLE pi_generations DROP COLUMN checkpoint');
  if (version < 2)
    db.exec(`DROP TABLE pi_entries; DROP TABLE pi_generations; DROP TABLE pi_sources;
      DROP TABLE pi_hidden; DROP TABLE pi_sync_state`);
  db.exec(`PRAGMA user_version = ${version}`);
}
