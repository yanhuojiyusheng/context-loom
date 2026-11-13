// Schema 10 DDL from 96e2675, shared by offline migration tests.
export const schema10Ddl = `CREATE TABLE records (
    id TEXT PRIMARY KEY, session_id TEXT, branch_id TEXT, created_at TEXT NOT NULL,
    status TEXT NOT NULL, error TEXT, summary TEXT NOT NULL,
    request TEXT NOT NULL, forwarded_request TEXT NOT NULL, response TEXT, raw_response BLOB
  );
  CREATE INDEX records_created ON records(created_at DESC);
  CREATE INDEX records_session ON records(session_id, created_at DESC);
  CREATE TABLE units (
    id INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL,
    hash TEXT NOT NULL, content BLOB NOT NULL
  );
  CREATE INDEX units_lookup ON units(scope, kind, hash);
  CREATE TABLE refs (
    record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
    unit_id INTEGER NOT NULL REFERENCES units(id), PRIMARY KEY(record_id, unit_id)
  );
  CREATE TABLE pi_sources (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, path TEXT NOT NULL,
    root TEXT NOT NULL, identity TEXT NOT NULL, status TEXT NOT NULL, active_generation INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE pi_generations (source_id TEXT NOT NULL REFERENCES pi_sources(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL, offset INTEGER NOT NULL DEFAULT 0, checkpoint TEXT,
    PRIMARY KEY(source_id, generation));
  CREATE TABLE pi_entries (source_id TEXT NOT NULL, generation INTEGER NOT NULL, id TEXT NOT NULL,
    parent_id TEXT, type TEXT NOT NULL, timestamp TEXT, offset INTEGER NOT NULL, raw TEXT NOT NULL,
    PRIMARY KEY(source_id, generation, id), UNIQUE(source_id, generation, offset),
    FOREIGN KEY(source_id, generation) REFERENCES pi_generations(source_id, generation) ON DELETE CASCADE);
  CREATE TABLE pi_hidden (session_id TEXT PRIMARY KEY, source_id TEXT, generation INTEGER,
    baseline_offset INTEGER, baseline_identity TEXT, baseline_hash TEXT);
  CREATE TABLE pi_sync_state (id INTEGER PRIMARY KEY CHECK(id = 1), phase TEXT NOT NULL,
    completed INTEGER NOT NULL, failed INTEGER NOT NULL, error TEXT,
    failures TEXT NOT NULL DEFAULT '[]');
  CREATE TABLE request_costs (
    record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
    snapshot TEXT NOT NULL
  );
  CREATE TABLE pi_costs (
    source_id TEXT NOT NULL REFERENCES pi_sources(id) ON DELETE CASCADE,
    entry_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    PRIMARY KEY(source_id, entry_id, content_hash)
  );
  CREATE TABLE pi_cost_views (
    source_id TEXT PRIMARY KEY REFERENCES pi_sources(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL, offset INTEGER NOT NULL, version TEXT NOT NULL, records TEXT NOT NULL
  );
  CREATE TABLE request_cost_unavailable (
    record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
    version TEXT NOT NULL
  );
  CREATE TABLE session_cost_totals (
    scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, summary TEXT NOT NULL,
    revision TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE pi_roots (path TEXT PRIMARY KEY, identity TEXT NOT NULL);
  CREATE INDEX refs_unit ON refs(unit_id);
  CREATE INDEX pi_sources_path ON pi_sources(path);
  CREATE INDEX pi_entries_source_timestamp ON pi_entries(source_id, generation, timestamp DESC);
  CREATE INDEX pi_entries_assistant_timestamp
    ON pi_entries(source_id, generation, timestamp DESC)
    WHERE type = 'message' AND json_extract(raw, '$.message.role') = 'assistant';
  ALTER TABLE records ADD COLUMN question TEXT;
  PRAGMA user_version = 10;`;
