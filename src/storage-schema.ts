import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { classifyVersionZeroSchema } from './storage-migration-legacy.ts';

/**
 * On-disk schema version of the storage database. `src/storage.ts` creates new databases in this
 * format; anything older is only reachable through the explicit offline migration, never through
 * an automatic upgrade at startup.
 */
export const storageSchemaVersion = 12;
export const restartRecoveryError = 'Interrupted by restart';

/** Newest legacy version the offline migration must be able to read as a source. */
export const lastMigratableSchemaVersion = 11;

/**
 * Refusal for a database that needs the offline migration before this version can open it. The
 * legacy database is left untouched: no table is upgraded and no snapshot is taken.
 */
export function legacySchemaError(version: number): Error {
  return new Error(
    `Database schema version ${version} requires an explicit offline migration to version ${storageSchemaVersion}: stop the service and migrate the database offline; automatic upgrade is no longer performed`,
  );
}

/** Clear refusal for a zero-byte or empty-schema database opened by an offline command. */
export function emptyStorageDatabaseError(databasePath: string): Error {
  return new Error(`Record database is empty or corrupt: ${databasePath}`);
}

/** Reject an empty version 0 schema on an already-open read-only connection. */
export function assertNonEmptyStorageSchema(db: DatabaseSync, databasePath: string): void {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version === 0 && classifyVersionZeroSchema(db) === 'empty')
    throw emptyStorageDatabaseError(databasePath);
}

/** Read-only precheck shared by offline storage commands before opening a writable database. */
export function assertOfflineStorageReadable(databasePath: string): void {
  if (statSync(databasePath).size === 0) throw emptyStorageDatabaseError(databasePath);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assertNonEmptyStorageSchema(db, databasePath);
  } finally {
    db.close();
  }
}

/** Reject a database that is not exactly the current schema before an offline command opens it. */
export function assertCurrentStorageSchema(db: DatabaseSync): void {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version > storageSchemaVersion) throw new Error(`Unsupported database version ${version}`);
  if (version !== storageSchemaVersion) throw legacySchemaError(version);
}

/**
 * Create the current schema in an empty (or already current) database. Every statement is
 * idempotent so concurrent first starts converge. Requests reference bounded-depth snapshots;
 * `records.response` / `raw_response` reference immutable content objects. `raw_shared` says
 * the raw stream is already present in response JSON, and `response_model` /
 * `response_usage` are JSON texts of the response's own `model` / `usage` values for cost
 * lookups that must not decompress the body.
 */
export function createStorageSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS content_objects (
    id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, raw_size INTEGER NOT NULL,
    body BLOB
  );
  CREATE TABLE IF NOT EXISTS content_chunks (
    id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, raw_size INTEGER NOT NULL,
    body BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS content_parts (
    object_id INTEGER NOT NULL REFERENCES content_objects(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, chunk_id INTEGER NOT NULL REFERENCES content_chunks(id),
    PRIMARY KEY(object_id, position)
  );
  CREATE INDEX IF NOT EXISTS content_parts_chunk ON content_parts(chunk_id);
  CREATE TABLE IF NOT EXISTS request_snapshots (
    id INTEGER PRIMARY KEY, scope TEXT NOT NULL, hash TEXT NOT NULL, raw_size INTEGER NOT NULL,
    body INTEGER NOT NULL REFERENCES content_objects(id),
    parent_id INTEGER REFERENCES request_snapshots(id), depth INTEGER NOT NULL,
    UNIQUE(scope, hash)
  );
  CREATE INDEX IF NOT EXISTS request_snapshots_parent ON request_snapshots(parent_id);
  CREATE INDEX IF NOT EXISTS request_snapshots_body ON request_snapshots(body);
  CREATE INDEX IF NOT EXISTS request_snapshots_recent ON request_snapshots(scope, id DESC);
  CREATE TABLE IF NOT EXISTS pi_payloads (
    key TEXT PRIMARY KEY, body INTEGER NOT NULL REFERENCES content_objects(id),
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pi_payloads_body ON pi_payloads(body);
  CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY, session_id TEXT, branch_id TEXT, created_at TEXT NOT NULL,
    status TEXT NOT NULL, error TEXT, summary TEXT NOT NULL,
    request INTEGER NOT NULL REFERENCES request_snapshots(id),
    forwarded_request INTEGER NOT NULL REFERENCES request_snapshots(id),
    response INTEGER REFERENCES content_objects(id), raw_response INTEGER REFERENCES content_objects(id),
    raw_shared INTEGER NOT NULL DEFAULT 0,
    response_model TEXT, response_usage TEXT, question TEXT
  );
  -- 只保留 ID，防止删除后的延迟写入、补录和历史重建重新创建请求。
  CREATE TABLE IF NOT EXISTS deleted_requests (id TEXT PRIMARY KEY);
  -- 审核请求的会话归属与目标摘要存在 question 里；普通请求为 NULL。
  CREATE INDEX IF NOT EXISTS records_created ON records(created_at DESC);
  CREATE INDEX IF NOT EXISTS records_session_order ON records(session_id, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS records_in_progress ON records(id) WHERE status = 'in_progress';
  CREATE INDEX IF NOT EXISTS records_question ON records(created_at DESC) WHERE question IS NOT NULL;
  CREATE INDEX IF NOT EXISTS records_captured_session ON records(session_id, branch_id, created_at)
    WHERE COALESCE(json_extract(summary,'$.source'),'')<>'pi-history';
  CREATE INDEX IF NOT EXISTS records_captured_reply ON records(session_id, json_extract(summary,'$.responseId'), branch_id)
    WHERE COALESCE(json_extract(summary,'$.source'),'')<>'pi-history';
  CREATE INDEX IF NOT EXISTS records_live_session ON records(session_id, created_at)
    WHERE COALESCE(json_extract(summary,'$.source'),'') NOT LIKE '%-history';
  CREATE INDEX IF NOT EXISTS records_request ON records(request);
  CREATE INDEX IF NOT EXISTS records_forwarded ON records(forwarded_request);
  CREATE INDEX IF NOT EXISTS records_response ON records(response);
  CREATE INDEX IF NOT EXISTS records_raw_response ON records(raw_response);
  CREATE TABLE IF NOT EXISTS units (
    id INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL,
    hash TEXT NOT NULL, content INTEGER NOT NULL REFERENCES content_objects(id)
  );
  CREATE INDEX IF NOT EXISTS units_content ON units(content);
  CREATE INDEX IF NOT EXISTS units_lookup ON units(scope, kind, hash);
  CREATE TABLE IF NOT EXISTS refs (
    snapshot_id INTEGER NOT NULL REFERENCES request_snapshots(id) ON DELETE CASCADE,
    unit_id INTEGER NOT NULL REFERENCES units(id), PRIMARY KEY(snapshot_id, unit_id)
  );
  CREATE INDEX IF NOT EXISTS refs_unit ON refs(unit_id);
  CREATE TABLE IF NOT EXISTS pi_roots (path TEXT PRIMARY KEY, identity TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pi_sources (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
    path TEXT NOT NULL, root TEXT NOT NULL, identity TEXT NOT NULL, status TEXT NOT NULL,
    active_generation INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS pi_sources_path ON pi_sources(path);
  CREATE INDEX IF NOT EXISTS pi_sources_root ON pi_sources(root);
  CREATE INDEX IF NOT EXISTS pi_sources_session ON pi_sources(session_id, id);
  CREATE TABLE IF NOT EXISTS pi_generations (source_id TEXT NOT NULL REFERENCES pi_sources(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL, offset INTEGER NOT NULL DEFAULT 0, checkpoint TEXT,
    PRIMARY KEY(source_id, generation));
  -- pi_entries 只存元信息与查询投影（见 src/pi-entry-projection.ts）；pi_entry_bodies 持有
  -- 正文对象 ID，hash 是原 JSON 文本的 SHA-256（克隆身份与 pi_costs 快照都用它）。
  -- 投影列不声明类型：保留值的 SQLite 存储类（integer/real/text/null），以便沿用 json_type 判定。
  CREATE TABLE IF NOT EXISTS pi_entries (source_id TEXT NOT NULL, generation INTEGER NOT NULL, id TEXT NOT NULL,
    parent_id TEXT, type TEXT NOT NULL, timestamp TEXT, offset INTEGER NOT NULL,
    hash TEXT NOT NULL, role, model, response_model, response_id, name, first_text, preview,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
    has_cache_write_1h INTEGER NOT NULL DEFAULT 0, total_tokens, text_fields INTEGER NOT NULL,
    provider TEXT,
    PRIMARY KEY(source_id, generation, id), UNIQUE(source_id, generation, offset),
    FOREIGN KEY(source_id, generation) REFERENCES pi_generations(source_id, generation) ON DELETE CASCADE);
  -- 正文以完整条目键指向 pi_entries：代复制（改 generation）靠 ON UPDATE CASCADE 跟随，
  -- 裁剪/丢弃代（删条目）靠 ON DELETE CASCADE 一起清掉，不留下没有元信息的正文。
  CREATE TABLE IF NOT EXISTS pi_entry_bodies (
    source_id TEXT NOT NULL, generation INTEGER NOT NULL, id TEXT NOT NULL,
    body INTEGER NOT NULL REFERENCES content_objects(id),
    PRIMARY KEY(source_id, generation, id),
    FOREIGN KEY(source_id, generation, id) REFERENCES pi_entries(source_id, generation, id)
      ON DELETE CASCADE ON UPDATE CASCADE);
  CREATE INDEX IF NOT EXISTS pi_entry_bodies_content ON pi_entry_bodies(body);
  CREATE INDEX IF NOT EXISTS pi_entries_source_id ON pi_entries(source_id, id);
  CREATE INDEX IF NOT EXISTS pi_entries_source_timestamp ON pi_entries(source_id, generation, timestamp DESC);
  CREATE INDEX IF NOT EXISTS pi_entries_assistant_timestamp
    ON pi_entries(source_id, generation, timestamp DESC)
    WHERE type = 'message' AND role = 'assistant';
  CREATE TABLE IF NOT EXISTS pi_hidden (session_id TEXT PRIMARY KEY, source_id TEXT, generation INTEGER,
    baseline_offset INTEGER, baseline_identity TEXT, baseline_hash TEXT);
  CREATE TABLE IF NOT EXISTS pi_cleaned_sessions (
    session_id TEXT PRIMARY KEY,
    cleaned_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pi_sync_state (id INTEGER PRIMARY KEY CHECK(id = 1), phase TEXT NOT NULL,
    completed INTEGER NOT NULL, failed INTEGER NOT NULL, error TEXT,
    failures TEXT NOT NULL DEFAULT '[]');
  CREATE TABLE IF NOT EXISTS dsh_sources (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    path TEXT NOT NULL,
    dir TEXT NOT NULL,
    root TEXT NOT NULL,
    backend TEXT NOT NULL,
    identity TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    status TEXT NOT NULL,
    cwd TEXT,
    session_name TEXT,
    first_user TEXT,
    origin TEXT,
    parent_session TEXT,
    last_model TEXT,
    last_provider TEXT,
    updated_at TEXT,
    replies INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    total_tokens INTEGER,
    truncated INTEGER NOT NULL DEFAULT 0,
    warnings TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS dsh_sources_session ON dsh_sources(session_id, id);
  CREATE INDEX IF NOT EXISTS dsh_sources_path ON dsh_sources(path);
  CREATE INDEX IF NOT EXISTS dsh_sources_root ON dsh_sources(root);
  CREATE TABLE IF NOT EXISTS dsh_cleaned_sessions (
    session_id TEXT PRIMARY KEY,
    cleaned_at TEXT NOT NULL,
    cleaned_identity TEXT,
    cleaned_size INTEGER,
    cleaned_mtime_ms REAL
  );
  CREATE TABLE IF NOT EXISTS dsh_sync_state (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    phase TEXT NOT NULL,
    completed INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    error TEXT,
    failures TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS agent_sources (
    id TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    session_id TEXT NOT NULL,
    path TEXT NOT NULL,
    dir TEXT NOT NULL,
    root TEXT NOT NULL,
    backend TEXT NOT NULL,
    artifact_kind TEXT NOT NULL DEFAULT 'file',
    identity TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    status TEXT NOT NULL,
    cwd TEXT,
    session_name TEXT,
    first_user TEXT,
    origin TEXT,
    parent_session TEXT,
    last_model TEXT,
    last_provider TEXT,
    updated_at TEXT,
    replies INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    total_tokens INTEGER,
    truncated INTEGER NOT NULL DEFAULT 0,
    warnings TEXT NOT NULL DEFAULT '[]',
    model_usage TEXT
  );
  CREATE INDEX IF NOT EXISTS agent_sources_agent_session ON agent_sources(agent, session_id, id);
  CREATE INDEX IF NOT EXISTS agent_sources_session ON agent_sources(session_id, id);
  CREATE INDEX IF NOT EXISTS agent_sources_path ON agent_sources(path);
  CREATE INDEX IF NOT EXISTS agent_sources_root ON agent_sources(agent, root);
  CREATE TABLE IF NOT EXISTS agent_cleaned_sessions (
    agent TEXT NOT NULL,
    session_id TEXT NOT NULL,
    cleaned_at TEXT NOT NULL,
    cleaned_identity TEXT,
    cleaned_size INTEGER,
    cleaned_mtime_ms REAL,
    PRIMARY KEY(agent, session_id)
  );
  CREATE TABLE IF NOT EXISTS agent_sync_state (
    agent TEXT PRIMARY KEY,
    phase TEXT NOT NULL,
    completed INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    error TEXT,
    failures TEXT NOT NULL DEFAULT '[]'
  );
  INSERT OR IGNORE INTO agent_sources (
    id, agent, session_id, path, dir, root, backend, artifact_kind, identity, size, mtime_ms,
    status, cwd, session_name, first_user, origin, parent_session, last_model, last_provider,
    updated_at, replies, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
    total_tokens, truncated, warnings
  )
  SELECT
    id, 'dsh', session_id, path, dir, root, backend,
    CASE WHEN backend = 'jsonl' THEN 'dir' ELSE 'file' END,
    identity, size, mtime_ms, status, cwd, session_name, first_user, origin, parent_session,
    last_model, last_provider, updated_at, replies, input_tokens, output_tokens,
    cache_read_tokens, cache_write_tokens, total_tokens, truncated, warnings
  FROM dsh_sources;
  INSERT OR IGNORE INTO agent_cleaned_sessions (
    agent, session_id, cleaned_at, cleaned_identity, cleaned_size, cleaned_mtime_ms
  )
  SELECT 'dsh', session_id, cleaned_at, cleaned_identity, cleaned_size, cleaned_mtime_ms
  FROM dsh_cleaned_sessions;
  CREATE TABLE IF NOT EXISTS request_costs (
    record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
    snapshot TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pi_costs (
    source_id TEXT NOT NULL REFERENCES pi_sources(id) ON DELETE CASCADE,
    entry_id TEXT NOT NULL, content_hash TEXT NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(source_id, entry_id, content_hash)
  );
  CREATE TABLE IF NOT EXISTS pi_cost_views (
    source_id TEXT PRIMARY KEY REFERENCES pi_sources(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL, offset INTEGER NOT NULL, version TEXT NOT NULL, records TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS request_cost_unavailable (
    record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
    version TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_cost_totals (
    scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, summary TEXT NOT NULL,
    -- revision 记下算这笔总额时的输入；排序时对不上就当作未知，不用过期金额。
    revision TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS loom_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS context_edits (
    session_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    draft_json TEXT NOT NULL,
    active_json TEXT NOT NULL,
    draft_revision INTEGER NOT NULL DEFAULT 0,
    active_revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    applied_at TEXT
  );
  CREATE TABLE IF NOT EXISTS context_presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    builtin INTEGER NOT NULL DEFAULT 0,
    rules_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`);
  if (
    !db
      .prepare('PRAGMA table_info(pi_entries)')
      .all()
      .some((column) => column.name === 'provider')
  )
    db.exec('ALTER TABLE pi_entries ADD COLUMN provider TEXT');
  if (
    !db
      .prepare('PRAGMA table_info(agent_sources)')
      .all()
      .some((column) => column.name === 'model_usage')
  )
    db.exec('ALTER TABLE agent_sources ADD COLUMN model_usage TEXT');
  db.exec(`PRAGMA user_version = ${storageSchemaVersion}`);
}
