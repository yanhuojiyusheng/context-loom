import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync, inflateSync } from 'node:zlib';
import { snapshotCapturedReply, snapshotPiReply } from './cost.ts';
import { type IntegritySegment, segmentFingerprint } from './pi-integrity.ts';

export type RequestBody = Record<string, unknown>;
export type CreateRecord = {
  id: string;
  sessionId?: string | null;
  branchId?: string | null;
  createdAt: string;
  request: RequestBody;
  forwardedRequest?: RequestBody;
  summary?: Record<string, unknown>;
};
export type CostSnapshot = {
  model: string;
  provider: string;
  timestamp: string;
  priceVersion: string;
  rates: { input: number; output: number; cacheRead: number; cacheWrite: number };
  amount: number;
  period: string;
};
export type Completion = {
  status: 'complete' | 'error' | 'interrupted';
  response: unknown;
  rawResponse: string;
  error?: string | null;
  summary?: Record<string, unknown>;
};
export type PiSource = {
  id: string;
  sessionId: string;
  path: string;
  root: string;
  identity: string;
  status: string;
};
export type PiEntry = {
  id: string;
  parentId: string | null;
  type: string;
  timestamp: string | null;
  offset: number;
  raw: unknown;
};
export type PiCheckpoint = {
  hash: string;
  header?: Record<string, unknown>;
  line?: number;
  segments?: IntegritySegment[];
  segmentFingerprint?: string;
};
export type PiGeneration = {
  generation: number;
  offset: number;
  checkpoint: PiCheckpoint | null;
  active: boolean;
};
export type PiBatch = {
  sourceId: string;
  generation: number;
  expectedOffset: number;
  offset: number;
  entries: PiEntry[];
  checkpoint?: PiCheckpoint;
};
export type PiSyncState = {
  phase: string;
  completed: number;
  failed: number;
  error: string | null;
  failures?: { root: string; path?: string }[];
};
type Row = Record<string, unknown>;
type SnapshotEntry = [string, 'value', unknown] | [string, 'refs', number[]];

export class Storage {
  private db: DatabaseSync;

  constructor(path: string) {
    const memory = path === ':memory:';
    const existed = !memory && existsSync(path);
    if (!memory && !existed) {
      try {
        const fd = openSync(path, 'wx', 0o600);
        closeSync(fd);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.transaction(() => {
        const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
        if (version > 7) throw new Error(`Unsupported database version ${version}`);
        if (version >= 2 && version <= 6 && !memory) this.backup(path);
        if (version === 1) {
          this.validateLegacy();
          this.validateConstraints();
          if (!memory) this.backup(path);
        }
        if (version === 0) {
          const empty =
            Number(
              this.db
                .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
                .get()?.n,
            ) === 0;
          if (!empty) {
            this.validateLegacy();
            if (!memory) this.backup(path);
            this.validateConstraints();
          }
          this.db.exec(`      CREATE TABLE IF NOT EXISTS records (
        id TEXT PRIMARY KEY, session_id TEXT, branch_id TEXT, created_at TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, summary TEXT NOT NULL,
        request TEXT NOT NULL, forwarded_request TEXT NOT NULL, response TEXT, raw_response BLOB
      );
      CREATE INDEX IF NOT EXISTS records_created ON records(created_at DESC);
      CREATE INDEX IF NOT EXISTS records_session ON records(session_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS units (
        id INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL,
        hash TEXT NOT NULL, content BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS units_lookup ON units(scope, kind, hash);
      CREATE TABLE IF NOT EXISTS refs (
        record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
        unit_id INTEGER NOT NULL REFERENCES units(id), PRIMARY KEY(record_id, unit_id)
      );`);
          this.db.exec('PRAGMA user_version = 1');
        }
        if (version < 2) {
          this.db.exec(`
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
          this.db.exec(
            'ALTER TABLE pi_generations ADD COLUMN checkpoint TEXT; PRAGMA user_version = 3',
          );
        }
        if (version < 4) {
          this.db.exec(
            'CREATE TABLE pi_roots (path TEXT PRIMARY KEY, identity TEXT NOT NULL); PRAGMA user_version = 4',
          );
        }
        if (version < 5) {
          this.db.exec(
            'ALTER TABLE pi_hidden ADD COLUMN baseline_hash TEXT; PRAGMA user_version = 5',
          );
        }
        if (version < 6) {
          this.db.exec(
            "ALTER TABLE pi_sync_state ADD COLUMN failures TEXT NOT NULL DEFAULT '[]'; PRAGMA user_version = 6",
          );
        }
        if (version < 7) {
          this.db.exec(`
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
        this.db.exec('CREATE INDEX IF NOT EXISTS refs_unit ON refs(unit_id)');
      });
      this.db.exec('PRAGMA busy_timeout = 0');
      if (!memory) chmodSync(path, 0o600);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private validateLegacy(): void {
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
    const tables = this.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    if (tables.map((row) => row.name).join(',') !== 'records,refs,units')
      throw new Error('Unrecognized version 0 database');
    for (const [table, columns] of Object.entries(expected)) {
      const actual = this.db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => row.name);
      if (actual.join(',') !== columns.join(','))
        throw new Error('Unrecognized version 0 database');
    }
  }

  private validateConstraints(): void {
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
      const actual = this.db.prepare(`PRAGMA table_info(${table})`).all();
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
    const foreignKeys = this.db.prepare('PRAGMA foreign_key_list(refs)').all();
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

  private backup(path: string): void {
    const backupPath = `${path}.backup-${randomUUID()}`;
    const fd = openSync(backupPath, 'wx', 0o600);
    closeSync(fd);
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      reader.prepare('VACUUM INTO ?').run(backupPath);
    } finally {
      reader.close();
    }
    // Windows refuses FlushFileBuffers on a read-only handle (EPERM), so the backup is opened
    // writable there. The file is still exclusively ours (mode 0o600, created above).
    const backupFd = openSync(backupPath, process.platform === 'win32' ? 'r+' : 'r');
    try {
      fsyncSync(backupFd);
    } finally {
      closeSync(backupFd);
    }
    // fsync on a directory is POSIX-only: Windows rejects FlushFileBuffers on a directory
    // handle, and failing the upgrade there would leave the user unable to start at all.
    if (process.platform !== 'win32') {
      const dirFd = openSync(dirname(path), 'r');
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    }
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private snapshot(body: RequestBody, scope: string, refs: Set<number>): string {
    const entries: SnapshotEntry[] = Object.entries(body).map(([key, value]) => {
      if ((key !== 'messages' && key !== 'tools') || !Array.isArray(value))
        return [key, 'value', value];
      const ids = value.map((item: unknown) => {
        const json = JSON.stringify(item);
        if (json === undefined) throw new TypeError('Request contains a non-JSON value');
        const hash = createHash('sha256').update(json).digest('hex');
        const candidates = this.db
          .prepare('SELECT id, content FROM units WHERE scope = ? AND kind = ? AND hash = ?')
          .all(scope, key, hash);
        let id: number | undefined;
        for (const candidate of candidates) {
          if (inflateSync(candidate.content as Uint8Array).toString() === json) {
            id = Number(candidate.id);
            break;
          }
        }
        if (id === undefined) {
          id = Number(
            this.db
              .prepare('INSERT INTO units (scope, kind, hash, content) VALUES (?, ?, ?, ?)')
              .run(scope, key, hash, deflateSync(json)).lastInsertRowid,
          );
        }
        refs.add(id);
        return id;
      });
      return [key, 'refs', ids];
    });
    return JSON.stringify(entries);
  }

  private restore(snapshot: string): RequestBody {
    const result: RequestBody = {};
    for (const [key, kind, value] of JSON.parse(snapshot) as SnapshotEntry[]) {
      if (kind === 'value') {
        Object.defineProperty(result, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        const items = value.map((id) => {
          const row = this.db.prepare('SELECT content FROM units WHERE id = ?').get(id);
          if (!row) throw new Error(`Missing content unit ${id}`);
          return JSON.parse(inflateSync(row.content as Uint8Array).toString()) as unknown;
        });
        Object.defineProperty(result, key, {
          value: items,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
    return result;
  }

  create(input: CreateRecord): void {
    this.transaction(() => {
      if (
        input.sessionId &&
        this.db
          .prepare("SELECT 1 FROM pi_sources WHERE session_id = ? AND status = 'cleaned'")
          .get(input.sessionId)
      )
        throw new Error('Pi session was cleaned');
      const refs = new Set<number>();
      // A separate prefix prevents a session identifier from colliding with an anonymous request.
      const scope = input.sessionId == null ? `request:${input.id}` : `session:${input.sessionId}`;
      const request = this.snapshot(input.request, scope, refs);
      const forwarded = this.snapshot(input.forwardedRequest ?? input.request, scope, refs);
      this.db
        .prepare(
          'INSERT INTO records (id, session_id, branch_id, created_at, status, summary, request, forwarded_request) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          input.id,
          input.sessionId ?? null,
          input.branchId ?? null,
          input.createdAt,
          'in_progress',
          JSON.stringify(input.summary ?? {}),
          request,
          forwarded,
        );
      const insert = this.db.prepare('INSERT INTO refs (record_id, unit_id) VALUES (?, ?)');
      for (const id of refs) insert.run(input.id, id);
    });
  }

  complete(id: string, completion: Completion): void {
    this.transaction(() => {
      const row = this.db
        .prepare('SELECT status, summary, created_at FROM records WHERE id = ?')
        .get(id);
      if (row?.status !== 'in_progress') throw new Error(`Request ${id} is not in progress`);
      const response = JSON.stringify(completion.response);
      if (response === undefined) throw new TypeError('Response must be JSON serializable');
      this.db
        .prepare(
          'UPDATE records SET status = ?, error = ?, summary = ?, response = ?, raw_response = ? WHERE id = ?',
        )
        .run(
          completion.status,
          completion.error ?? null,
          JSON.stringify({ ...JSON.parse(String(row.summary)), ...completion.summary }),
          response,
          deflateSync(completion.rawResponse),
          id,
        );
      const cost = snapshotCapturedReply(
        completion.summary?.responseModel,
        completion.summary?.usage,
        String(row.created_at),
      );
      if (cost)
        this.db
          .prepare('INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)')
          .run(id, JSON.stringify(cost));
    });
  }

  private summary(row: Row) {
    return {
      id: String(row.id),
      sessionId: row.session_id as string | null,
      branchId: row.branch_id as string | null,
      createdAt: String(row.created_at),
      status: String(row.status),
      error: row.error as string | null,
      summary: JSON.parse(String(row.summary)) as Record<string, unknown>,
    };
  }

  /** Atomically keep the first successful estimate, even after price catalog updates. */
  saveRequestCost(id: string, snapshot: CostSnapshot): CostSnapshot {
    return this.transaction(() => {
      this.db
        .prepare('INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)')
        .run(id, JSON.stringify(snapshot));
      const row = this.db.prepare('SELECT snapshot FROM request_costs WHERE record_id = ?').get(id);
      if (!row) throw new Error('Failed to save request cost');
      return JSON.parse(String(row.snapshot)) as CostSnapshot;
    });
  }

  /** The content hash distinguishes entries rewritten with the same pi entry ID. */
  savePiCost(
    sourceId: string,
    entryId: string,
    contentHash: string,
    snapshot: CostSnapshot,
  ): CostSnapshot {
    return this.transaction(() => {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
        )
        .run(sourceId, entryId, contentHash, JSON.stringify(snapshot));
      const row = this.db
        .prepare(
          'SELECT snapshot FROM pi_costs WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
        )
        .get(sourceId, entryId, contentHash);
      if (!row) throw new Error('Failed to save pi cost');
      return JSON.parse(String(row.snapshot)) as CostSnapshot;
    });
  }

  list() {
    const rows = this.db
      .prepare(`SELECT r.id, r.session_id, r.branch_id, r.created_at, r.status, r.error, r.summary,
        c.snapshot AS cost_snapshot,
        CASE WHEN c.record_id IS NULL THEN json_extract(r.response, '$.model') END AS actual_model,
        CASE WHEN c.record_id IS NULL THEN json_extract(r.response, '$.usage') END AS actual_usage
        FROM records r LEFT JOIN request_costs c ON c.record_id = r.id
        ORDER BY r.created_at DESC, r.id DESC`)
      .all();
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)',
    );
    return this.transaction(() =>
      rows.map((row) => {
        const item = this.summary(row);
        let cost =
          row.cost_snapshot == null
            ? null
            : (JSON.parse(String(row.cost_snapshot)) as CostSnapshot);
        if (!cost && row.actual_model != null && row.actual_usage != null) {
          cost = snapshotCapturedReply(
            row.actual_model,
            JSON.parse(String(row.actual_usage)),
            item.createdAt,
          );
          if (cost) insert.run(item.id, JSON.stringify(cost));
        }
        if (cost) item.summary.cost = cost;
        return item;
      }),
    );
  }

  get(id: string) {
    const row = this.db.prepare('SELECT * FROM records WHERE id = ?').get(id);
    if (!row) return undefined;
    return {
      ...this.summary(row),
      request: this.restore(String(row.request)),
      forwardedRequest: this.restore(String(row.forwarded_request)),
      response: row.response === null ? null : (JSON.parse(String(row.response)) as unknown),
      rawResponse:
        row.raw_response === null ? null : inflateSync(row.raw_response as Uint8Array).toString(),
    };
  }

  delete(id: string): boolean {
    return this.transaction(() => {
      const units = this.db.prepare('SELECT unit_id FROM refs WHERE record_id = ?').all(id);
      const result = this.db.prepare('DELETE FROM records WHERE id = ?').run(id);
      const cleanup = this.db.prepare(
        'DELETE FROM units WHERE id = ? AND NOT EXISTS (SELECT 1 FROM refs WHERE refs.unit_id = units.id)',
      );
      for (const unit of units) cleanup.run(unit.unit_id as number);
      return Number(result.changes) > 0;
    });
  }

  recover(): number {
    return Number(
      this.db
        .prepare(
          "UPDATE records SET status = 'interrupted', error = 'Interrupted by restart' WHERE status = 'in_progress'",
        )
        .run().changes,
    );
  }

  bindPiRoot(path: string, identity: string): boolean {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT identity FROM pi_roots WHERE path = ?').get(path);
      if (existing) return existing.identity === identity;
      // Existing sources with no root identity cannot safely establish a new baseline.
      if (this.db.prepare('SELECT 1 FROM pi_sources WHERE root = ? LIMIT 1').get(path))
        return false;
      this.db.prepare('INSERT INTO pi_roots (path, identity) VALUES (?, ?)').run(path, identity);
      return true;
    });
  }

  putPiSource(source: PiSource): void {
    this.transaction(() => {
      const existing = this.db
        .prepare('SELECT session_id, identity, status FROM pi_sources WHERE id = ?')
        .get(source.id);
      if (
        existing &&
        (existing.session_id !== source.sessionId || existing.identity !== source.identity)
      )
        throw new Error('Pi source identity mismatch');
      if (existing?.status === 'cleaned') throw new Error('Pi source was cleaned');
      this.db
        .prepare(`INSERT INTO pi_sources (id, session_id, path, root, identity, status) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET path=excluded.path, root=excluded.root, status=excluded.status`)
        .run(source.id, source.sessionId, source.path, source.root, source.identity, source.status);
      this.db
        .prepare('INSERT OR IGNORE INTO pi_generations (source_id, generation) VALUES (?, 0)')
        .run(source.id);
    });
  }

  // 扫描只需要来源身份，避免读取和汇总全部历史消息。
  listPiSourceRefs() {
    return this.db
      .prepare(`SELECT id, session_id AS sessionId, path, root, identity, status,
      active_generation AS activeGeneration FROM pi_sources ORDER BY id`)
      .all();
  }

  // 网页显示标题与用量：名字取最后一条 session_info，
  // 标题退回首条用户文本（与 pi 的会话名规则一致），用量只汇总 assistant 消息自带的 usage。
  listPiSources() {
    const cacheEligible = `json_extract(e.raw, '$.message.role') = 'assistant' AND
      json_type(e.raw, '$.message.usage.input') IN ('integer', 'real') AND
      json_type(e.raw, '$.message.usage.cacheRead') IN ('integer', 'real') AND
      json_type(e.raw, '$.message.usage.cacheWrite') IN ('integer', 'real') AND
      json_extract(e.raw, '$.message.usage.input') >= 0 AND
      json_extract(e.raw, '$.message.usage.cacheRead') >= 0 AND
      json_extract(e.raw, '$.message.usage.cacheWrite') >= 0`;
    return this.db
      .prepare(`SELECT s.id, s.session_id AS sessionId, s.path, s.root, s.identity, s.status,
      s.active_generation AS activeGeneration,
      (SELECT json_extract(e.raw, '$.name') FROM pi_entries e
        WHERE e.source_id = s.id AND e.generation = s.active_generation AND e.type = 'session_info'
        ORDER BY e.offset DESC LIMIT 1) AS sessionName,
      (SELECT COALESCE(json_extract(e.raw, '$.message.content[0].text'),
          CASE WHEN json_type(e.raw, '$.message.content') = 'text'
            THEN json_extract(e.raw, '$.message.content') END)
        FROM pi_entries e
        WHERE e.source_id = s.id AND e.generation = s.active_generation AND e.type = 'message'
          AND json_extract(e.raw, '$.message.role') = 'user'
          AND (json_type(e.raw, '$.message.content') = 'text'
            OR json_extract(e.raw, '$.message.content[0].text') IS NOT NULL)
        ORDER BY e.offset LIMIT 1) AS firstUser,
      (SELECT COALESCE(NULLIF(json_extract(e.raw, '$.message.responseModel'), ''),
          NULLIF(json_extract(e.raw, '$.message.model'), ''))
        FROM pi_entries e
        WHERE e.source_id = s.id AND e.generation = s.active_generation
          AND json_extract(e.raw, '$.message.role') = 'assistant'
          AND ((json_type(e.raw, '$.message.responseModel') = 'text' AND json_extract(e.raw, '$.message.responseModel') <> '')
            OR (json_type(e.raw, '$.message.model') = 'text' AND json_extract(e.raw, '$.message.model') <> ''))
        ORDER BY e.offset DESC LIMIT 1) AS lastModel,
      MAX(e.timestamp) AS updatedAt,
      SUM(CASE WHEN json_extract(e.raw, '$.message.role') = 'assistant'
        THEN json_extract(e.raw, '$.message.usage.input') END) AS inputTokens,
      SUM(CASE WHEN json_extract(e.raw, '$.message.role') = 'assistant'
        THEN json_extract(e.raw, '$.message.usage.output') END) AS outputTokens,
      SUM(CASE WHEN json_extract(e.raw, '$.message.role') = 'assistant'
        THEN json_extract(e.raw, '$.message.usage.cacheRead') END) AS cacheReadTokens,
      SUM(CASE WHEN json_extract(e.raw, '$.message.role') = 'assistant'
        THEN json_extract(e.raw, '$.message.usage.cacheWrite') END) AS cacheWriteTokens,
      SUM(CASE WHEN json_extract(e.raw, '$.message.role') = 'assistant'
        THEN json_extract(e.raw, '$.message.usage.totalTokens') END) AS totalTokens,
      SUM(CASE WHEN ${cacheEligible} THEN
        json_extract(e.raw, '$.message.usage.input') + json_extract(e.raw, '$.message.usage.cacheRead') +
        json_extract(e.raw, '$.message.usage.cacheWrite') END) AS cachePairedInputTokens,
      SUM(CASE WHEN ${cacheEligible} THEN json_extract(e.raw, '$.message.usage.cacheRead') END) AS cachePairedReadTokens,
      SUM(CASE WHEN json_extract(e.raw, '$.message.role') = 'assistant' THEN 1 ELSE 0 END) AS replies
      FROM pi_sources s LEFT JOIN pi_entries e
        ON e.source_id = s.id AND e.generation = s.active_generation
      GROUP BY s.id ORDER BY s.id`)
      .all();
  }

  beginPiGeneration(sourceId: string): number {
    return this.transaction(() => {
      if (
        !this.db
          .prepare("SELECT id FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
          .get(sourceId)
      )
        throw new Error('Unknown pi source');
      const row = this.db
        .prepare(
          'SELECT COALESCE(MAX(generation), -1) + 1 AS generation FROM pi_generations WHERE source_id = ?',
        )
        .get(sourceId);
      const generation = Number(row?.generation);
      this.db
        .prepare('INSERT INTO pi_generations (source_id, generation) VALUES (?, ?)')
        .run(sourceId, generation);
      return generation;
    });
  }

  getPiProgress(sourceId: string, generation: number) {
    const row = this.db
      .prepare('SELECT offset FROM pi_generations WHERE source_id = ? AND generation = ?')
      .get(sourceId, generation);
    return row ? Number(row.offset) : undefined;
  }

  getPiCheckpoint(sourceId: string, generation: number): PiCheckpoint | undefined {
    const row = this.db
      .prepare('SELECT checkpoint FROM pi_generations WHERE source_id = ? AND generation = ?')
      .get(sourceId, generation);
    return row?.checkpoint == null
      ? undefined
      : (JSON.parse(String(row.checkpoint)) as PiCheckpoint);
  }

  listPiGenerations(sourceId: string): PiGeneration[] {
    return this.db
      .prepare(`SELECT g.generation, g.offset, g.checkpoint,
      g.generation = s.active_generation AS active FROM pi_generations g
      JOIN pi_sources s ON s.id = g.source_id WHERE g.source_id = ? ORDER BY g.generation`)
      .all(sourceId)
      .map((row) => ({
        generation: Number(row.generation),
        offset: Number(row.offset),
        checkpoint:
          row.checkpoint === null ? null : (JSON.parse(String(row.checkpoint)) as PiCheckpoint),
        active: Boolean(row.active),
      }));
  }

  commitPiBatch(batch: PiBatch): void {
    this.transaction(() => {
      if (
        !Number.isSafeInteger(batch.expectedOffset) ||
        !Number.isSafeInteger(batch.offset) ||
        batch.expectedOffset < 0 ||
        batch.offset < batch.expectedOffset
      )
        throw new Error('Invalid pi progress');
      if (this.getPiProgress(batch.sourceId, batch.generation) !== batch.expectedOffset)
        throw new Error('Pi progress mismatch');
      const insert = this.db.prepare(
        'INSERT INTO pi_entries (source_id, generation, id, parent_id, type, timestamp, offset, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const insertCost = this.db.prepare(
        'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
      );
      let previous = batch.expectedOffset - 1;
      for (const entry of batch.entries) {
        if (
          !Number.isSafeInteger(entry.offset) ||
          entry.offset < batch.expectedOffset ||
          entry.offset <= previous ||
          entry.offset >= batch.offset
        )
          throw new Error('Invalid pi entry offset');
        const raw = JSON.stringify(entry.raw);
        if (raw === undefined) throw new TypeError('Pi entry must be JSON serializable');
        insert.run(
          batch.sourceId,
          batch.generation,
          entry.id,
          entry.parentId,
          entry.type,
          entry.timestamp,
          entry.offset,
          raw,
        );
        if (
          entry.type === 'message' &&
          entry.timestamp &&
          entry.raw &&
          typeof entry.raw === 'object'
        ) {
          const message = (entry.raw as Record<string, unknown>).message;
          const cost = snapshotPiReply(message, entry.timestamp);
          if (cost)
            insertCost.run(
              batch.sourceId,
              entry.id,
              createHash('sha256').update(raw).digest('hex'),
              JSON.stringify(cost),
            );
        }
        previous = entry.offset;
      }
      if (
        batch.checkpoint !== undefined &&
        (typeof batch.checkpoint.hash !== 'string' || !batch.checkpoint.hash)
      )
        throw new Error('Invalid pi checkpoint');
      if (
        batch.checkpoint?.segmentFingerprint !== undefined &&
        (!batch.checkpoint.segments ||
          segmentFingerprint(batch.checkpoint.segments, batch.offset) !==
            batch.checkpoint.segmentFingerprint)
      )
        throw new Error('Invalid pi segment fingerprint');
      this.db
        .prepare(
          'UPDATE pi_generations SET offset = ?, checkpoint = ? WHERE source_id = ? AND generation = ?',
        )
        .run(
          batch.offset,
          batch.checkpoint === undefined ? null : JSON.stringify(batch.checkpoint),
          batch.sourceId,
          batch.generation,
        );
    });
  }

  /** Copy a bounded prefix batch inside SQLite without materializing raw entries in JS. */
  copyPiGenerationBatch(
    sourceId: string,
    fromGeneration: number,
    generation: number,
    expectedOffset: number,
    limit: number,
    checkpoint: PiCheckpoint,
  ): number {
    if (!Number.isSafeInteger(limit) || limit < 1 || !checkpoint?.hash)
      throw new Error('Invalid pi copy limit or checkpoint');
    return this.transaction(() => {
      const source = this.db
        .prepare("SELECT active_generation FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
        .get(sourceId);
      if (
        !source ||
        Number(source.active_generation) !== fromGeneration ||
        generation === fromGeneration
      )
        throw new Error('Invalid pi copy generation');
      const end = this.getPiProgress(sourceId, fromGeneration);
      if (
        !Number.isSafeInteger(expectedOffset) ||
        expectedOffset < 0 ||
        end === undefined ||
        expectedOffset > end ||
        this.getPiProgress(sourceId, generation) !== expectedOffset
      )
        throw new Error('Pi progress mismatch');
      const rows = this.db
        .prepare(
          'SELECT offset FROM pi_entries WHERE source_id = ? AND generation = ? AND offset >= ? ORDER BY offset LIMIT ?',
        )
        .all(sourceId, fromGeneration, expectedOffset, limit + 1);
      let count = Math.min(limit, rows.length);
      while (count > 1 && Number(rows[count]?.offset ?? end) - expectedOffset > 1024 * 1024)
        count--;
      const offset = Number(rows[count]?.offset ?? end);
      this.db
        .prepare(`INSERT INTO pi_entries (source_id, generation, id, parent_id, type, timestamp, offset, raw)
        SELECT source_id, ?, id, parent_id, type, timestamp, offset, raw FROM pi_entries
        WHERE source_id = ? AND generation = ? AND offset >= ? AND offset < ?`)
        .run(generation, sourceId, fromGeneration, expectedOffset, offset);
      this.db
        .prepare(
          'UPDATE pi_generations SET offset = ?, checkpoint = ? WHERE source_id = ? AND generation = ?',
        )
        .run(offset, JSON.stringify(checkpoint), sourceId, generation);
      return offset;
    });
  }

  activatePiGeneration(
    sourceId: string,
    generation: number,
    proof?: {
      sessionId: string;
      baselineGeneration: number;
      identity: string;
      offset: number;
      hash: string;
    },
  ): void {
    this.transaction(() => {
      if (this.getPiProgress(sourceId, generation) === undefined)
        throw new Error('Unknown pi generation');
      this.db
        .prepare('UPDATE pi_sources SET active_generation = ? WHERE id = ?')
        .run(generation, sourceId);
      if (proof) {
        this.db
          .prepare(`DELETE FROM pi_hidden WHERE session_id = ? AND source_id = ?
          AND generation = ? AND baseline_identity = ? AND baseline_offset = ? AND baseline_hash = ?
          AND EXISTS (SELECT 1 FROM pi_sources WHERE id = ? AND session_id = ? AND identity = ? AND active_generation = ? AND status = 'available')
          AND (SELECT COUNT(*) FROM pi_sources WHERE session_id = pi_hidden.session_id) = 1
          AND EXISTS (SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ? AND offset >= ?
            AND type IN ('message', 'custom_message', 'branch_summary', 'compaction', 'context_edit'))`)
          .run(
            proof.sessionId,
            sourceId,
            proof.baselineGeneration,
            proof.identity,
            proof.offset,
            proof.hash,
            sourceId,
            proof.sessionId,
            proof.identity,
            generation,
            sourceId,
            generation,
            proof.offset,
          );
      }
    });
  }

  /** Remove one bounded batch from an obsolete generation after a successful activation. */
  prunePiGenerations(sourceId: string, limit: number): boolean {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid pi prune limit');
    return this.transaction(() => {
      const obsolete = this.db
        .prepare(`SELECT g.generation FROM pi_generations g
          JOIN pi_sources s ON s.id = g.source_id
          WHERE g.source_id = ? AND g.generation <> s.active_generation
            AND NOT EXISTS (SELECT 1 FROM pi_hidden h WHERE h.source_id = g.source_id AND h.generation = g.generation)
          ORDER BY g.generation LIMIT 1`)
        .get(sourceId);
      if (!obsolete) return false;
      const generation = Number(obsolete.generation);
      // A crash during pruning must not make this incomplete generation resumable.
      this.db
        .prepare(
          'UPDATE pi_generations SET checkpoint = NULL WHERE source_id = ? AND generation = ?',
        )
        .run(sourceId, generation);
      this.db
        .prepare(`DELETE FROM pi_entries WHERE rowid IN
          (SELECT rowid FROM pi_entries WHERE source_id = ? AND generation = ? LIMIT ?)`)
        .run(sourceId, generation, limit);
      this.db
        .prepare(`DELETE FROM pi_generations WHERE source_id = ? AND generation = ?
          AND NOT EXISTS (SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ?)`)
        .run(sourceId, generation, sourceId, generation);
      return true;
    });
  }

  discardPiGeneration(sourceId: string, generation: number): void {
    this.transaction(() => {
      const source = this.db
        .prepare('SELECT active_generation FROM pi_sources WHERE id = ?')
        .get(sourceId);
      if (!source || Number(source.active_generation) === generation)
        throw new Error('Cannot discard active pi generation');
      this.db
        .prepare('DELETE FROM pi_generations WHERE source_id = ? AND generation = ?')
        .run(sourceId, generation);
    });
  }

  listPiEntries(sourceId: string) {
    const rows = this.db
      .prepare(`SELECT e.id, e.parent_id AS parentId, e.type, e.timestamp, e.offset, e.raw
      FROM pi_entries e JOIN pi_sources s ON s.id=e.source_id AND s.active_generation=e.generation
      WHERE e.source_id = ? ORDER BY e.offset`)
      .all(sourceId);
    const getCost = this.db.prepare(
      'SELECT snapshot FROM pi_costs WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
    );
    const insertCost = this.db.prepare(
      'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
    );
    return this.transaction(() =>
      rows.map((row) => {
        const rawText = String(row.raw);
        const raw = JSON.parse(rawText) as unknown;
        let cost: CostSnapshot | null = null;
        if (row.type === 'message' && row.timestamp && raw && typeof raw === 'object') {
          const hash = createHash('sha256').update(rawText).digest('hex');
          const saved = getCost.get(sourceId, row.id as string, hash);
          if (saved) {
            cost = JSON.parse(String(saved.snapshot)) as CostSnapshot;
          } else {
            cost = snapshotPiReply((raw as Record<string, unknown>).message, String(row.timestamp));
            if (cost) insertCost.run(sourceId, row.id as string, hash, JSON.stringify(cost));
          }
        }
        return {
          id: String(row.id),
          parentId: row.parentId as string | null,
          type: String(row.type),
          timestamp: row.timestamp as string | null,
          offset: Number(row.offset),
          raw,
          ...(cost ? { cost } : {}),
        };
      }),
    );
  }

  hidePiSession(
    sessionId: string,
    baseline?: {
      sourceId: string;
      generation: number;
      offset: number;
      identity: string;
      hash?: string;
    },
  ): void {
    if (baseline) {
      const source = this.db
        .prepare('SELECT session_id, identity, active_generation FROM pi_sources WHERE id = ?')
        .get(baseline.sourceId);
      const progress = this.getPiProgress(baseline.sourceId, baseline.generation);
      if (
        !source ||
        source.session_id !== sessionId ||
        source.identity !== baseline.identity ||
        Number(source.active_generation) !== baseline.generation ||
        progress === undefined ||
        !Number.isSafeInteger(baseline.offset) ||
        baseline.offset < progress
      )
        throw new Error('Invalid pi hide baseline');
    }
    this.db
      .prepare(`INSERT INTO pi_hidden (session_id, source_id, generation, baseline_offset, baseline_identity, baseline_hash) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET source_id=excluded.source_id, generation=excluded.generation,
      baseline_offset=excluded.baseline_offset, baseline_identity=excluded.baseline_identity, baseline_hash=excluded.baseline_hash`)
      .run(
        sessionId,
        baseline?.sourceId ?? null,
        baseline?.generation ?? null,
        baseline?.offset ?? null,
        baseline?.identity ?? null,
        baseline?.hash ?? null,
      );
  }

  listHiddenPiSessions() {
    return this.db
      .prepare(
        'SELECT session_id AS sessionId, source_id AS sourceId, generation, baseline_offset AS baselineOffset, baseline_identity AS baselineIdentity, baseline_hash AS baselineHash FROM pi_hidden ORDER BY session_id',
      )
      .all();
  }

  restorePiSession(sessionId: string): boolean {
    return (
      Number(this.db.prepare('DELETE FROM pi_hidden WHERE session_id = ?').run(sessionId).changes) >
      0
    );
  }

  restorePiSessionForActivity(
    sessionId: string,
    sourceId: string,
    generation: number,
    identity: string,
    offset: number,
  ): boolean {
    return (
      Number(
        this.db
          .prepare(`DELETE FROM pi_hidden WHERE session_id = ? AND source_id = ? AND generation = ?
      AND baseline_identity = ? AND baseline_offset IS NOT NULL AND baseline_offset <= ?
      AND EXISTS (SELECT 1 FROM pi_sources WHERE id = ? AND session_id = ? AND identity = ? AND active_generation = ? AND status = 'available')
      AND (SELECT COUNT(*) FROM pi_sources WHERE session_id = pi_hidden.session_id) = 1
      AND EXISTS (SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ? AND offset = ?
        AND type IN ('message', 'custom_message', 'branch_summary', 'compaction', 'context_edit'))`)
          .run(
            sessionId,
            sourceId,
            generation,
            identity,
            offset,
            sourceId,
            sessionId,
            identity,
            generation,
            sourceId,
            generation,
            offset,
          ).changes,
      ) > 0
    );
  }

  /** Caller must revalidate the filesystem and exclude pending request creation before invoking. */
  cleanupMissingPiSource(sourceId: string, identity: string, generation: number): boolean {
    return this.transaction(() => {
      const source = this.db
        .prepare(
          'SELECT session_id, identity, status, active_generation FROM pi_sources WHERE id = ?',
        )
        .get(sourceId);
      if (
        !source ||
        source.identity !== identity ||
        source.status !== 'missing' ||
        Number(source.active_generation) !== generation
      )
        return false;
      const sessionId = String(source.session_id);
      if (
        Number(
          this.db
            .prepare('SELECT COUNT(*) AS n FROM pi_sources WHERE session_id = ?')
            .get(sessionId)?.n,
        ) !== 1
      )
        return false;
      if (
        this.db
          .prepare("SELECT 1 FROM records WHERE session_id = ? AND status = 'in_progress'")
          .get(sessionId)
      )
        throw new Error('Pi session has requests in progress');
      const units = this.db
        .prepare(
          'SELECT DISTINCT refs.unit_id FROM refs JOIN records ON records.id = refs.record_id WHERE records.session_id = ?',
        )
        .all(sessionId);
      this.db.prepare('DELETE FROM records WHERE session_id = ?').run(sessionId);
      const cleanup = this.db.prepare(
        'DELETE FROM units WHERE id = ? AND NOT EXISTS (SELECT 1 FROM refs WHERE refs.unit_id = units.id)',
      );
      for (const unit of units) cleanup.run(unit.unit_id as number);
      this.db.prepare('DELETE FROM pi_costs WHERE source_id = ?').run(sourceId);
      this.db.prepare('DELETE FROM pi_generations WHERE source_id = ?').run(sourceId);
      this.db.prepare('DELETE FROM pi_hidden WHERE session_id = ?').run(sessionId);
      this.db.prepare("UPDATE pi_sources SET status = 'cleaned' WHERE id = ?").run(sourceId);
      return true;
    });
  }

  /** Only after a fresh discovery and draining work submitted before cleanup. */
  rebindCleanedPiSource(sourceId: string, identity: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          "UPDATE pi_sources SET status = 'available', active_generation = 0 WHERE id = ? AND identity = ? AND status = 'cleaned'",
        )
        .run(sourceId, identity);
      if (Number(result.changes) === 0) return false;
      this.db
        .prepare('INSERT INTO pi_generations (source_id, generation) VALUES (?, 0)')
        .run(sourceId);
      return true;
    });
  }

  setPiSyncState(state: PiSyncState): void {
    this.db
      .prepare(`INSERT INTO pi_sync_state (id, phase, completed, failed, error, failures) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET phase=excluded.phase, completed=excluded.completed, failed=excluded.failed, error=excluded.error, failures=excluded.failures`)
      .run(
        state.phase,
        state.completed,
        state.failed,
        state.error,
        JSON.stringify(state.failures ?? []),
      );
  }

  getPiSyncState(): PiSyncState | undefined {
    const row = this.db
      .prepare('SELECT phase, completed, failed, error, failures FROM pi_sync_state WHERE id = 1')
      .get();
    if (!row) return undefined;
    return {
      phase: String(row.phase),
      completed: Number(row.completed),
      failed: Number(row.failed),
      error: row.error === null ? null : String(row.error),
      failures: JSON.parse(String(row.failures)),
    };
  }

  close(): void {
    this.db.close();
  }
}
