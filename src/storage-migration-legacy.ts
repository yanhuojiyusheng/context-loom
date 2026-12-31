import { closeSync, openSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** Upgrade an exclusively owned working copy; the original stays read-only. SQL is the former
 * schema 0–10 upgrade path, without its automatic full-size backup on each upgrade. */
export function upgradeLegacyCopy(sourcePath: string, targetPath: string): void {
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  let owned = false;
  let target: DatabaseSync | undefined;
  try {
    const version = Number(source.prepare('PRAGMA user_version').get()?.user_version);
    if (!Number.isInteger(version) || version < 0 || version > 9)
      throw new Error(`Unsupported legacy schema version ${version}`);
    if (version <= 1) {
      validateLegacy(source);
      validateConstraints(source);
    }
    closeSync(openSync(targetPath, 'wx', 0o600));
    owned = true;
    source.prepare('VACUUM INTO ?').run(targetPath);
    target = new DatabaseSync(targetPath);
    const db = target;
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    try {
      db.exec('CREATE INDEX IF NOT EXISTS units_lookup ON units(scope, kind, hash)');
      if (version < 2) {
        db.exec(`
            CREATE TABLE pi_sources (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, path TEXT NOT NULL,
              root TEXT NOT NULL, identity TEXT NOT NULL, status TEXT NOT NULL, active_generation INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE pi_generations (source_id TEXT NOT NULL REFERENCES pi_sources(id) ON DELETE CASCADE,
              generation INTEGER NOT NULL, offset INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(source_id, generation));
            CREATE TABLE pi_entries (source_id TEXT NOT NULL, generation INTEGER NOT NULL, id TEXT NOT NULL,
              parent_id TEXT, type TEXT NOT NULL, timestamp TEXT, offset INTEGER NOT NULL, raw TEXT NOT NULL,
              PRIMARY KEY(source_id, generation, id), UNIQUE(source_id, generation, offset),
              FOREIGN KEY(source_id, generation) REFERENCES pi_generations(source_id, generation) ON DELETE CASCADE);
            CREATE TABLE pi_hidden (session_id TEXT PRIMARY KEY, source_id TEXT, generation INTEGER,
              baseline_offset INTEGER, baseline_identity TEXT);
            CREATE TABLE pi_sync_state (id INTEGER PRIMARY KEY CHECK(id = 1), phase TEXT NOT NULL,
              completed INTEGER NOT NULL, failed INTEGER NOT NULL, error TEXT);
            PRAGMA user_version = 2;
          `);
      }
      if (version < 3) {
        db.exec('ALTER TABLE pi_generations ADD COLUMN checkpoint TEXT; PRAGMA user_version = 3');
      }
      if (version < 4) {
        db.exec(
          'CREATE TABLE pi_roots (path TEXT PRIMARY KEY, identity TEXT NOT NULL); PRAGMA user_version = 4',
        );
      }
      if (version < 5) {
        db.exec('ALTER TABLE pi_hidden ADD COLUMN baseline_hash TEXT; PRAGMA user_version = 5');
      }
      if (version < 6) {
        db.exec(
          "ALTER TABLE pi_sync_state ADD COLUMN failures TEXT NOT NULL DEFAULT '[]'; PRAGMA user_version = 6",
        );
      }
      if (version < 7) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS request_costs (
              record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
              snapshot TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS pi_costs (
              source_id TEXT NOT NULL REFERENCES pi_sources(id) ON DELETE CASCADE,
              entry_id TEXT NOT NULL,
              content_hash TEXT NOT NULL,
              snapshot TEXT NOT NULL,
              PRIMARY KEY(source_id, entry_id, content_hash)
            );
            PRAGMA user_version = 7;
          `);
      }
      if (version < 8) {
        db.exec(`CREATE TABLE pi_cost_views (
            source_id TEXT PRIMARY KEY REFERENCES pi_sources(id) ON DELETE CASCADE,
            generation INTEGER NOT NULL, offset INTEGER NOT NULL, version TEXT NOT NULL, records TEXT NOT NULL
          );
          CREATE TABLE request_cost_unavailable (
            record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
            version TEXT NOT NULL
          );
          CREATE TABLE session_cost_totals (
            scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, summary TEXT NOT NULL
          ); PRAGMA user_version = 8;`);
      }
      if (version < 9) {
        // 没有会话头的请求（pi-goal 的审核等）现在直接按提示词里的 goal id 归属；
        // question 只是把目标摘要一并存下来，供列表和页面标题使用。
        db.exec('ALTER TABLE records ADD COLUMN question TEXT; PRAGMA user_version = 9;');
      }
      if (version < 10) {
        // 首页按费用排序读的是缓存总额，缓存可能比最新请求旧。revision 记下算这笔总额时的输入
        // （generation、offset、条数、最后时间），排序时对不上就当作未知，不用过期金额。
        db.exec(
          "ALTER TABLE session_cost_totals ADD COLUMN revision TEXT NOT NULL DEFAULT ''; PRAGMA user_version = 10;",
        );
      }
      db.exec('CREATE INDEX IF NOT EXISTS refs_unit ON refs(unit_id)');
      db.exec('CREATE INDEX IF NOT EXISTS pi_sources_path ON pi_sources(path)');
      db.exec(
        'CREATE INDEX IF NOT EXISTS pi_entries_source_timestamp ON pi_entries(source_id, generation, timestamp DESC)',
      );
      db.exec(`CREATE INDEX IF NOT EXISTS pi_entries_assistant_timestamp
          ON pi_entries(source_id, generation, timestamp DESC)
          WHERE type = 'message' AND json_extract(raw, '$.message.role') = 'assistant'`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    target?.close();
    target = undefined;
    if (owned) rmSync(targetPath, { force: true });
    throw error;
  } finally {
    target?.close();
    source.close();
  }
}

/** Error for a user_version=0 database that is not a recognizable legacy EAV schema. */
export function unsupportedLegacyVersionZeroError(): Error {
  return new Error(
    'Unrecognized version 0 database: empty or corrupt schema is not a supported legacy database',
  );
}

/** Validate the structural and constraint layout of an unversioned (user_version=0) legacy DB. */
export function validateLegacyVersionZero(db: DatabaseSync): void {
  validateLegacy(db);
  validateConstraints(db);
}

/**
 * Classify a user_version=0 database as an empty schema or a genuine legacy EAV schema.
 * Any non-empty schema with an unexpected shape is rejected as corrupt/unsupported.
 */
export function classifyVersionZeroSchema(db: DatabaseSync): 'empty' | 'legacy' {
  const table = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
    )
    .get();
  if (!table) return 'empty';
  validateLegacyVersionZero(db);
  return 'legacy';
}

/** Reject an empty or malformed user_version=0 database before a migration touches it. */
export function assertVersionZeroMigratable(path: string, currentSchemaVersion?: number): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    // A WAL-mode database can have header user_version=0 on page 1 while its uncheckpointed WAL
    // already holds a higher user_version; check SQLite's live view before classifying as v0.
    const liveVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (liveVersion > 0) {
      if (currentSchemaVersion !== undefined) {
        if (liveVersion > currentSchemaVersion)
          throw new Error(`Unsupported database version ${liveVersion}`);
        if (liveVersion === currentSchemaVersion)
          throw new Error(
            `Database schema ${liveVersion} is already up to date; no migration needed`,
          );
      }
      return;
    }
    if (classifyVersionZeroSchema(db) === 'empty') throw unsupportedLegacyVersionZeroError();
  } finally {
    db.close();
  }
}

function validateLegacy(db: DatabaseSync): void {
  const expected: Record<string, string[]> = {
    records: [
      'id',
      'session_id',
      'branch_id',
      'created_at',
      'status',
      'error',
      'summary',
      'request',
      'forwarded_request',
      'response',
      'raw_response',
    ],
    units: ['id', 'scope', 'kind', 'hash', 'content'],
    refs: ['record_id', 'unit_id'],
  };
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();
  if (tables.map((row) => row.name).join(',') !== 'records,refs,units')
    throw unsupportedLegacyVersionZeroError();
  for (const [table, columns] of Object.entries(expected)) {
    const actual = db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row.name);
    if (actual.join(',') !== columns.join(',')) throw unsupportedLegacyVersionZeroError();
  }
}

function validateConstraints(db: DatabaseSync): void {
  const expected: Record<string, Array<[string, string, number, number]>> = {
    records: [
      ['id', 'TEXT', 0, 1],
      ['session_id', 'TEXT', 0, 0],
      ['branch_id', 'TEXT', 0, 0],
      ['created_at', 'TEXT', 1, 0],
      ['status', 'TEXT', 1, 0],
      ['error', 'TEXT', 0, 0],
      ['summary', 'TEXT', 1, 0],
      ['request', 'TEXT', 1, 0],
      ['forwarded_request', 'TEXT', 1, 0],
      ['response', 'TEXT', 0, 0],
      ['raw_response', 'BLOB', 0, 0],
    ],
    units: [
      ['id', 'INTEGER', 0, 1],
      ['scope', 'TEXT', 1, 0],
      ['kind', 'TEXT', 1, 0],
      ['hash', 'TEXT', 1, 0],
      ['content', 'BLOB', 1, 0],
    ],
    refs: [
      ['record_id', 'TEXT', 1, 1],
      ['unit_id', 'INTEGER', 1, 2],
    ],
  };
  for (const [table, columns] of Object.entries(expected)) {
    const actual = db.prepare(`PRAGMA table_info(${table})`).all();
    if (
      actual.some((row, i) => {
        const column = columns[i];
        return (
          !column ||
          row.name !== column[0] ||
          String(row.type).toUpperCase() !== column[1] ||
          row.notnull !== column[2] ||
          row.pk !== column[3]
        );
      }) ||
      actual.length !== columns.length
    )
      throw new Error('Unrecognized database constraints');
  }
  const foreignKeys = db.prepare('PRAGMA foreign_key_list(refs)').all();
  const hasForeignKey = (from: string, table: string, onDelete: string) =>
    foreignKeys.some(
      (row) =>
        row.from === from &&
        row.table === table &&
        row.to === 'id' &&
        row.on_delete === onDelete &&
        row.on_update === 'NO ACTION',
    );
  if (
    foreignKeys.length !== 2 ||
    !hasForeignKey('record_id', 'records', 'CASCADE') ||
    !hasForeignKey('unit_id', 'units', 'NO ACTION')
  )
    throw new Error('Unrecognized database constraints');
}
