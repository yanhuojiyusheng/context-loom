import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync, inflateSync } from 'node:zlib';
import { type AuditInfo, auditFingerprint, auditInfo, auditSessionId } from './audit-turns.ts';
import { reconcileClonedHistorySteps } from './clone-usage.ts';
import { costCacheVersion, snapshotCapturedReply, snapshotPiReply } from './cost.ts';
import {
  modelUsageByDay,
  reconcileSessionRecords,
  sumSessionCosts,
  sumUsage,
} from './cost-summary.ts';
import { type IntegritySegment, segmentFingerprint } from './pi-integrity.ts';

const piCostViewVersion = `${costCacheVersion}:model-usage-v1`;
const sessionTotalsVersion = `${piCostViewVersion}:model-v1`;
export type HomeSessionSort = 'requests' | 'tokens' | 'cost' | 'model' | 'updated';
export type HomeSortDirection = 'asc' | 'desc';

type SessionCostTotal = ReturnType<typeof sumSessionCosts> &
  ReturnType<typeof sumUsage> & {
    modelUsage: ReturnType<typeof modelUsageByDay>;
  };

export type RequestBody = Record<string, unknown>;
export type CreateRecord = {
  id: string;
  sessionId?: string | null;
  branchId?: string | null;
  createdAt: string;
  request: RequestBody;
  forwardedRequest?: RequestBody;
  summary?: Record<string, unknown>;
  question?: AuditInfo | null;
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
  verifiedFile?: unknown;
  /** Present only on a staging generation; records the active prefix it appends to. */
  staged?: { generation: number; offset: number; hash: string };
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
export type PiMerge = {
  sourceId: string;
  generation: number;
  /** Active generation and prefix the staged rows were parsed from. */
  baseGeneration: number;
  baseOffset: number;
  baseHash: string;
};
export type PiSyncState = {
  phase: string;
  completed: number;
  failed: number;
  error: string | null;
  failures?: { root: string; path?: string }[];
};
// 只看得懂审核提示词需要的文本形状：字符串或 {text} 数组。
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

type Row = Record<string, unknown>;
type SnapshotEntry = [string, 'value', unknown] | [string, 'refs', number[]];

export class Storage {
  private db: DatabaseSync;
  private overviewRevision = 0;
  private readonly totalsBatches = new Map<
    string,
    { sources: string; revision: number; iterator: Generator<void, SessionCostTotal[], void> }
  >();
  private readonly costBatches = new Map<
    string,
    {
      sourceId: string;
      identity: boolean;
      generation: unknown;
      offset: unknown;
      after: number;
      rows: ReturnType<Storage['listPiEntries']>;
    }
  >();
  private readonly cloneIdentities = new Map<
    string,
    { generation: unknown; offset: unknown; records: { id: string; contentHash: string }[] }
  >();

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
        if (version > 10) throw new Error(`Unsupported database version ${version}`);
        if (version >= 2 && version < 10 && !memory) this.backup(path);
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
        if (version < 8) {
          this.db.exec(`CREATE TABLE pi_cost_views (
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
          this.db.exec('ALTER TABLE records ADD COLUMN question TEXT; PRAGMA user_version = 9;');
        }
        if (version < 10) {
          // 首页按费用排序读的是缓存总额，缓存可能比最新请求旧。revision 记下算这笔总额时的输入
          // （generation、offset、条数、最后时间），排序时对不上就当作未知，不用过期金额。
          this.db.exec(
            "ALTER TABLE session_cost_totals ADD COLUMN revision TEXT NOT NULL DEFAULT ''; PRAGMA user_version = 10;",
          );
        }
        this.db.exec('CREATE INDEX IF NOT EXISTS refs_unit ON refs(unit_id)');
        this.db.exec('CREATE INDEX IF NOT EXISTS pi_sources_path ON pi_sources(path)');
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS pi_entries_source_timestamp ON pi_entries(source_id, generation, timestamp DESC)',
        );
        this.db.exec(`CREATE INDEX IF NOT EXISTS pi_entries_assistant_timestamp
          ON pi_entries(source_id, generation, timestamp DESC)
          WHERE type = 'message' AND json_extract(raw, '$.message.role') = 'assistant'`);
      });
      this.db.exec('PRAGMA busy_timeout = 1000');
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
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite may already have rolled back (for example, INSERT OR ROLLBACK).
      }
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
          'INSERT INTO records (id, session_id, branch_id, created_at, status, summary, request, forwarded_request, question) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
          input.question ? JSON.stringify(input.question) : null,
        );
      const insert = this.db.prepare('INSERT INTO refs (record_id, unit_id) VALUES (?, ?)');
      for (const id of refs) insert.run(input.id, id);
    });
    this.overviewRevision++;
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
    this.overviewRevision++;
  }

  private summary(row: Row) {
    return {
      id: String(row.id),
      sessionId: row.session_id as string | null,
      branchId: row.branch_id as string | null,
      createdAt: String(row.created_at),
      status: String(row.status),
      error: row.error as string | null,
      // 审核请求的会话归属与目标摘要；普通请求为 null。
      question: row.question == null ? null : (JSON.parse(String(row.question)) as AuditInfo),
      summary: JSON.parse(String(row.summary)) as Record<string, unknown>,
    };
  }

  /** Atomically keep the first successful estimate, even after price catalog updates. */
  saveRequestCost(id: string, snapshot: CostSnapshot): CostSnapshot {
    const result = this.transaction(() => {
      this.db
        .prepare('INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)')
        .run(id, JSON.stringify(snapshot));
      const row = this.db.prepare('SELECT snapshot FROM request_costs WHERE record_id = ?').get(id);
      if (!row) throw new Error('Failed to save request cost');
      return JSON.parse(String(row.snapshot)) as CostSnapshot;
    });
    this.overviewRevision++;
    return result;
  }

  /** The content hash distinguishes entries rewritten with the same pi entry ID. */
  savePiCost(
    sourceId: string,
    entryId: string,
    contentHash: string,
    snapshot: CostSnapshot,
  ): CostSnapshot {
    const result = this.transaction(() => {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
        )
        .run(sourceId, entryId, contentHash, JSON.stringify(snapshot));
      this.db.prepare('DELETE FROM pi_cost_views WHERE source_id = ?').run(sourceId);
      this.db.exec('DELETE FROM session_cost_totals');
      const row = this.db
        .prepare(
          'SELECT snapshot FROM pi_costs WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
        )
        .get(sourceId, entryId, contentHash);
      if (!row) throw new Error('Failed to save pi cost');
      return JSON.parse(String(row.snapshot)) as CostSnapshot;
    });
    this.overviewRevision++;
    return result;
  }

  list(sessionIds?: string[], persist = false) {
    const selectRows =
      this.db.prepare(`SELECT r.id, r.session_id, r.branch_id, r.created_at, r.status, r.error, r.summary,
        r.question,
        c.snapshot AS cost_snapshot, u.version AS unavailable_version,
        CASE WHEN c.record_id IS NULL AND (u.version IS NULL OR u.version <> ?) THEN json_extract(r.response, '$.model') END AS actual_model,
        CASE WHEN c.record_id IS NULL AND (u.version IS NULL OR u.version <> ?) THEN json_extract(r.response, '$.usage') END AS actual_usage
        FROM records r LEFT JOIN request_costs c ON c.record_id = r.id
        LEFT JOIN request_cost_unavailable u ON u.record_id = r.id
        ${sessionIds ? 'WHERE r.session_id IN (SELECT value FROM json_each(?))' : ''}
        ORDER BY r.created_at DESC, r.id DESC`);
    const readRows = () =>
      selectRows.all(
        ...(sessionIds
          ? [costCacheVersion, costCacheVersion, JSON.stringify(sessionIds)]
          : [costCacheVersion, costCacheVersion]),
      );
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)',
    );
    const unavailable =
      this.db.prepare(`INSERT INTO request_cost_unavailable (record_id,version) VALUES (?,?)
      ON CONFLICT(record_id) DO UPDATE SET version=excluded.version`);
    const mapRow = (row: ReturnType<typeof readRows>[number]) => {
      const item = this.summary(row);
      let cost =
        row.cost_snapshot == null ? null : (JSON.parse(String(row.cost_snapshot)) as CostSnapshot);
      if (!cost && row.actual_model != null && row.actual_usage != null) {
        cost = snapshotCapturedReply(
          row.actual_model,
          JSON.parse(String(row.actual_usage)),
          item.createdAt,
        );
        if (cost && persist) insert.run(item.id, JSON.stringify(cost));
      }
      if (
        persist &&
        !cost &&
        item.status !== 'in_progress' &&
        row.unavailable_version !== costCacheVersion
      )
        unavailable.run(item.id, costCacheVersion);
      if (cost) item.summary.cost = cost;
      return item;
    };
    // 读路径不能抢写锁：列表刷新、页面加载只算不存，回填缓存留给费用汇总那条路径。
    if (!persist) return readRows().map(mapRow);
    return this.transaction(() => readRows().map(mapRow));
  }

  /**
   * 审核请求靠提示词里的 goal id 归属，同一次审核靠提示词指纹认：同 goal 的两次审核
   * 提示词几乎不会相同，而一次审核的几十上百个请求指纹一致。轮次写进 branch_id，
   * 页面因此能按「第几次审核」分开看。
   */
  auditBranchId(sessionId: string, info: AuditInfo, createdAt: string): string {
    const fingerprint = info.fingerprint ?? createdAt;
    const row = this.db
      .prepare(
        `SELECT branch_id AS branchId FROM records
        WHERE session_id = ? AND branch_id IS NOT NULL AND question IS NOT NULL
          AND json_extract(question, '$.fingerprint') = ?
        ORDER BY created_at LIMIT 1`,
      )
      .get(sessionId, fingerprint);
    return row ? String(row.branchId) : `${sessionId}:${createdAt}`;
  }

  private assignAudit(id: string, info: AuditInfo, createdAt: string): number {
    const sessionId = auditSessionId(info);
    // 先按已有记录算出轮次，再把自己写进去，否则自身会参与分组。
    const branchId = this.auditBranchId(sessionId, info, createdAt);
    const result = this.db
      .prepare('UPDATE records SET session_id = ?, branch_id = ?, question = ? WHERE id = ?')
      .run(sessionId, branchId, JSON.stringify(info), id);
    return Number(result.changes);
  }

  /** 已归到审核会话、但还没记提示词指纹的记录（早期按空档切轮次时写的）。 */
  private listAuditsMissingFingerprint() {
    return this.db
      .prepare(
        `SELECT id, created_at AS createdAt, request, question FROM records
        WHERE question IS NOT NULL AND json_extract(question, '$.fingerprint') IS NULL
        ORDER BY created_at, id`,
      )
      .all()
      .map((row) => ({
        id: String(row.id),
        createdAt: String(row.createdAt),
        request: this.restore(String(row.request)),
        question: true,
      }));
  }

  /** 没有会话头的请求；请求体在这里一并解出，只为抽出审核标记。 */
  private listUnassigned() {
    return this.db
      .prepare(
        `SELECT id, created_at AS createdAt, request FROM records
        WHERE session_id LIKE 'unassigned-%' ORDER BY created_at, id`,
      )
      .all()
      .map((row) => ({
        id: String(row.id),
        createdAt: String(row.createdAt),
        request: this.restore(String(row.request)),
        question: false,
      }));
  }

  /**
   * 早期版本把没有会话头的请求逐条记成 unassigned-*；这里补做归属。审核记录按提示词
   * 指纹重新认轮次，顺带修掉早期只按请求空档切轮次时并进来的多次审核。重复调用是幂等
   * 的（指纹已记下的直接跳过）；改的是会话归属，费用汇总随之失效。
   */
  backfillAudit(): number {
    return this.transaction(() => {
      let changed = 0;
      const stale = this.listAuditsMissingFingerprint();
      for (const row of [...this.listUnassigned(), ...stale]) {
        const messages = object(row.request).messages;
        const info = auditInfo(messages);
        if (!info) continue;
        const fingerprint = auditFingerprint(messages);
        if (!fingerprint) continue;
        info.fingerprint = fingerprint;
        const answer = this.assignAudit(row.id, info, row.createdAt);
        changed += row.question ? Math.max(answer, 1) : answer;
      }
      if (changed > 0) {
        this.clearOverviewSnapshot();
        this.db.exec('DELETE FROM session_cost_totals');
      }
      return changed;
    });
  }

  previousRecordId(id: string): string | undefined {
    const row = this.db
      .prepare(`SELECT p.id FROM records current
      JOIN records p ON p.session_id IS current.session_id
      WHERE current.id = ? AND (p.created_at < current.created_at OR
        (p.created_at = current.created_at AND p.id < current.id))
      ORDER BY p.created_at DESC, p.id DESC LIMIT 1`)
      .get(id);
    return row ? String(row.id) : undefined;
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

  /** Like get(), but skips the inflated raw response that only the raw view needs. */
  getDetail(id: string) {
    const row = this.db
      .prepare(`SELECT id, session_id, branch_id, created_at, status, error, summary, request,
        forwarded_request, response, question FROM records WHERE id = ?`)
      .get(id);
    if (!row) return undefined;
    return {
      ...this.summary(row),
      request: this.restore(String(row.request)),
      forwardedRequest: this.restore(String(row.forwarded_request)),
      response: row.response === null ? null : (JSON.parse(String(row.response)) as unknown),
    };
  }

  /** Status only: detail caching needs the stored state without loading the record. */
  recordStatus(id: string): string | undefined {
    const row = this.db.prepare('SELECT status FROM records WHERE id = ?').get(id);
    return row ? String(row.status) : undefined;
  }

  delete(id: string): boolean {
    return this.transaction(() => this.deleteRecordIds([id]) > 0);
  }

  /**
   * Delete finished records only. In-progress records stay so a running response can still be
   * written, and pi tables are never touched. Cost caches keyed on records are invalidated.
   */
  pruneRecords(policy: { before?: string; keepLatest?: number }): {
    deleted: number;
    retainedInProgress: number;
  } {
    const hasBefore = policy.before !== undefined;
    const hasKeep = policy.keepLatest !== undefined;
    if (hasBefore === hasKeep) throw new Error('Prune needs exactly one of before or keepLatest');
    if (hasKeep) {
      const keep = policy.keepLatest;
      if (typeof keep !== 'number' || !Number.isSafeInteger(keep) || keep < 0)
        throw new Error('Invalid keepLatest');
    }
    return this.transaction(() => {
      const rows = hasBefore
        ? this.db
            .prepare("SELECT id FROM records WHERE status <> 'in_progress' AND created_at < ?")
            .all(String(policy.before))
        : this.db
            .prepare(`SELECT id FROM records WHERE status <> 'in_progress' AND id NOT IN (
              SELECT id FROM records WHERE status <> 'in_progress'
              ORDER BY created_at DESC, id DESC LIMIT ?
            )`)
            .all(Number(policy.keepLatest));
      const deleted = this.deleteRecordIds(rows.map((row) => String(row.id)));
      const retained = this.db
        .prepare("SELECT count(*) AS n FROM records WHERE status = 'in_progress'")
        .get();
      return { deleted, retainedInProgress: Number(retained?.n ?? 0) };
    });
  }

  private deleteRecordIds(ids: readonly string[]): number {
    if (!ids.length) return 0;
    const units = new Set<number>();
    const unitRows = this.db.prepare('SELECT unit_id FROM refs WHERE record_id = ?');
    const remove = this.db.prepare('DELETE FROM records WHERE id = ?');
    let deleted = 0;
    for (const id of ids) {
      for (const row of unitRows.all(id)) units.add(Number(row.unit_id));
      deleted += Number(remove.run(id).changes);
    }
    if (deleted > 0) this.clearOverviewSnapshot();
    const cleanup = this.db.prepare(
      'DELETE FROM units WHERE id = ? AND NOT EXISTS (SELECT 1 FROM refs WHERE refs.unit_id = units.id)',
    );
    for (const unit of units) cleanup.run(unit);
    return deleted;
  }

  /** Consistent snapshot of the whole database; the target file must not exist yet. */
  backupTo(target: string): void {
    this.db.prepare('VACUUM INTO ?').run(target);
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

  bindPiRoot(path: string, identity: string, commit = true): boolean | 'changed' {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT identity FROM pi_roots WHERE path = ?').get(path);
      if (existing?.identity === identity) return true;
      const changed = Boolean(
        existing || this.db.prepare('SELECT 1 FROM pi_sources WHERE root = ? LIMIT 1').get(path),
      );
      if (commit)
        this.db
          .prepare(`INSERT INTO pi_roots (path, identity) VALUES (?, ?)
            ON CONFLICT(path) DO UPDATE SET identity = excluded.identity`)
          .run(path, identity);
      // A replaced or previously unbound root may be scanned, but its first scan cannot prove
      // that sources from the previous root disappeared.
      return changed ? 'changed' : true;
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

  homeSessionPage(
    page: number,
    limit: number,
    sort: HomeSessionSort = 'updated',
    direction: HomeSortDirection = 'desc',
  ) {
    const tokenColumns =
      sort === 'tokens'
        ? `,
        SUM(CASE WHEN json_type(summary, '$.usage.prompt_tokens') IN ('integer', 'real')
          AND json_type(summary, '$.usage.completion_tokens') IN ('integer', 'real')
          THEN json_extract(summary, '$.usage.prompt_tokens') + json_extract(summary, '$.usage.completion_tokens')
          ELSE 0 END) AS tokens,
        SUM(CASE WHEN json_type(summary, '$.usage.prompt_tokens') IN ('integer', 'real')
          AND json_type(summary, '$.usage.completion_tokens') IN ('integer', 'real')
          THEN 1 ELSE 0 END) AS tokenCount`
        : '';
    const modelColumn =
      sort === 'model'
        ? `,
        (SELECT json_extract(r.summary, '$.model') FROM records r
          WHERE r.session_id = records.session_id ORDER BY r.created_at DESC LIMIT 1) AS model`
        : '';
    const cte = `WITH source_counts AS (
      SELECT session_id, COUNT(*) AS n FROM pi_sources WHERE status <> 'cleaned' GROUP BY session_id
    ), source_rows AS (
      SELECT s.id, s.session_id, c.n, s.active_generation AS generation,
        (SELECT g.offset FROM pi_generations g
          WHERE g.source_id = s.id AND g.generation = s.active_generation) AS offset
      FROM pi_sources s JOIN source_counts c ON c.session_id=s.session_id WHERE s.status <> 'cleaned'
    ), captured AS (
      SELECT session_id, MAX(created_at) AS updated, COUNT(*) AS requests${tokenColumns}${modelColumn}
      FROM records WHERE session_id IS NOT NULL GROUP BY session_id
    ), normal_ids AS (
      SELECT session_id FROM captured UNION SELECT session_id FROM source_rows WHERE n=1
    ), rows AS (
      SELECT n.session_id AS sessionId, s.id AS sourceId, 0 AS conflict,
        COALESCE(c.updated, '') AS updated,
        COALESCE(s.generation, '') AS generation, COALESCE(s.offset, '') AS offset,
        COALESCE(c.requests, 0) AS requests
      FROM normal_ids n LEFT JOIN source_rows s ON s.session_id=n.session_id AND s.n=1
      LEFT JOIN captured c ON c.session_id=n.session_id
      WHERE NOT (s.id IS NOT NULL AND EXISTS (SELECT 1 FROM pi_hidden h WHERE h.session_id=n.session_id))
      UNION ALL
      SELECT s.session_id, s.id, 1, '', s.generation, s.offset, 0 FROM source_rows s WHERE s.n>1
    )`;
    const sourceUpdated = `(SELECT MAX(e.timestamp) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND json_extract(e.raw, '$.message.role') = 'assistant')`;
    const sourceReplies = `(SELECT COUNT(*) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND json_extract(e.raw, '$.message.role') = 'assistant')`;
    const sourceTokens = `(SELECT SUM(json_extract(e.raw, '$.message.usage.totalTokens')) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND json_extract(e.raw, '$.message.role') = 'assistant')`;
    const sourceModel = `(SELECT COALESCE(NULLIF(json_extract(e.raw, '$.message.responseModel'), ''),
        NULLIF(json_extract(e.raw, '$.message.model'), '')) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND json_extract(e.raw, '$.message.role') = 'assistant'
      ORDER BY e.offset DESC LIMIT 1)`;
    const sortKeys: Record<HomeSessionSort, string> = {
      updated: `NULLIF(MAX(COALESCE(c.updated, ''), COALESCE(${sourceUpdated}, '')), '')`,
      requests: `MAX(COALESCE(c.requests, 0), COALESCE(${sourceReplies}, 0))`,
      tokens: `CASE WHEN COALESCE(c.tokenCount, 0) > 0 THEN c.tokens ELSE NULLIF(${sourceTokens}, 0) END`,
      cost: `CASE WHEN COALESCE(json_extract(t.summary, '$.covered'), 0) > 0
        THEN json_extract(t.summary, '$.amount') ELSE NULL END`,
      model: `COALESCE(c.model, ${sourceModel})`,
    };
    const order = direction === 'asc' ? 'ASC' : 'DESC';
    const sorted = this.db
      .prepare(
        `${cte} SELECT * FROM (
          SELECT rows.sessionId, rows.sourceId, rows.conflict,
            c.updated AS capturedUpdated, ${sortKeys[sort]} AS sortKey,
            COUNT(*) OVER () AS total
          FROM rows
          LEFT JOIN captured c ON rows.conflict = 0 AND c.session_id = rows.sessionId
          LEFT JOIN session_cost_totals t ON t.scope = CASE
            WHEN rows.conflict = 1 OR rows.requests = 0 THEN 'source:' || rows.sourceId
            ELSE 'session:' || rows.sessionId END
            -- 缓存总额只在算它的输入没变时可信：source 看 generation/offset，session 再看条数与最后时间。
            AND t.revision = rows.generation || ':' || rows.offset || ':' || rows.requests || ':' ||
              CASE WHEN rows.conflict = 1 OR rows.requests = 0 THEN '' ELSE rows.updated END
        ) ORDER BY (sortKey IS NULL) ASC, sortKey ${order}, capturedUpdated DESC, sessionId, sourceId
        LIMIT ? OFFSET ?`,
      )
      .all(limit, page * limit);
    const first = sorted[0];
    const total = first
      ? Number(first.total)
      : Number(this.db.prepare(`${cte} SELECT COUNT(*) AS total FROM rows`).get()?.total ?? 0);
    // 只有分页出现的少量行需要合并来源的最近回复时间。
    const sourceIds = sorted.flatMap((row) =>
      typeof row.sourceId === 'string' ? [row.sourceId] : [],
    );
    const updatedBySource = new Map<string, string>();
    if (sourceIds.length) {
      const placeholders = sourceIds.map(() => '?').join(',');
      const updated = this.db
        .prepare(
          `SELECT e.source_id AS sourceId, MAX(e.timestamp) AS updated FROM pi_entries e
          WHERE e.source_id IN (${placeholders})
            AND e.generation = (SELECT active_generation FROM pi_sources s WHERE s.id = e.source_id)
            AND e.type = 'message' AND json_extract(e.raw, '$.message.role') = 'assistant'
          GROUP BY e.source_id`,
        )
        .all(...sourceIds);
      for (const row of updated)
        if (typeof row.sourceId === 'string' && typeof row.updated === 'string')
          updatedBySource.set(row.sourceId, row.updated);
    }
    const hidden = this.db
      .prepare(`WITH counts AS (
        SELECT session_id, COUNT(*) AS n FROM pi_sources WHERE status <> 'cleaned' GROUP BY session_id
      ) SELECT s.id, s.session_id AS sessionId, s.path, s.status,
      1 AS hidden, (h.baseline_hash IS NOT NULL) AS hiddenBaselineEstablished
      FROM pi_hidden h JOIN pi_sources s ON s.session_id=h.session_id
      JOIN counts c ON c.session_id=s.session_id AND c.n=1
      WHERE s.status <> 'cleaned'`)
      .all();
    return {
      total,
      rows: sorted.map((row) => ({
        sessionId: row.sessionId,
        sourceId: row.sourceId,
        conflict: Number(row.conflict),
        updated:
          [
            typeof row.capturedUpdated === 'string' ? row.capturedUpdated : '',
            typeof row.sourceId === 'string' ? (updatedBySource.get(row.sourceId) ?? '') : '',
          ]
            .filter((value) => value)
            .map((value) => ({ value, time: Date.parse(value) }))
            .filter(({ time }) => Number.isFinite(time))
            .sort((a, b) => b.time - a.time)[0]?.value ?? '',
      })),
      hidden,
    };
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
  // 传数组时一次查询返回多个来源，避免首页逐行调用造成 N+1。
  listPiSources(filter?: string | string[]): Array<Record<string, unknown>> {
    const ids = filter === undefined ? null : Array.isArray(filter) ? filter : [filter];
    const filterArg = ids === null ? null : JSON.stringify(ids);
    const cacheEligible = `json_extract(e.raw, '$.message.role') = 'assistant' AND
      json_type(e.raw, '$.message.usage.input') IN ('integer', 'real') AND
      json_type(e.raw, '$.message.usage.cacheRead') IN ('integer', 'real') AND
      json_type(e.raw, '$.message.usage.cacheWrite') IN ('integer', 'real') AND
      json_extract(e.raw, '$.message.usage.input') >= 0 AND
      json_extract(e.raw, '$.message.usage.cacheRead') >= 0 AND
      json_extract(e.raw, '$.message.usage.cacheWrite') >= 0`;
    const inherited = `CASE WHEN json_extract(g.checkpoint, '$.header.parentSession') IS NULL
      OR json_extract(e.raw, '$.message.role') IS NOT 'assistant' THEN 0 ELSE EXISTS (
      SELECT 1 FROM pi_sources p CROSS JOIN pi_entries pe ON pe.source_id = p.id AND pe.generation = p.active_generation
      WHERE p.path = json_extract(g.checkpoint, '$.header.parentSession') AND p.status <> 'cleaned'
        AND p.id <> s.id AND (SELECT COUNT(*) FROM pi_sources q WHERE q.path = p.path AND q.status <> 'cleaned') = 1
        AND pe.id = e.id AND pe.raw = e.raw
    ) END`;
    const sources = this.db
      .prepare(`SELECT s.id, s.session_id AS sessionId, s.path, s.root, s.identity, s.status,
      json_extract(g.checkpoint, '$.header.parentSession') AS parentPath,
      CASE WHEN json_extract(g.checkpoint, '$.header.parentSession') IS NOT NULL THEN
        (SELECT COUNT(*) FROM pi_sources p WHERE p.path = json_extract(g.checkpoint, '$.header.parentSession') AND p.status <> 'cleaned') = 1
        AND json_extract(g.checkpoint, '$.header.parentSession') <> s.path
      END AS parentAvailable,
      SUM(CASE WHEN ${inherited} THEN json_extract(e.raw, '$.message.usage.totalTokens') END) AS inheritedTokens,
      SUM(CASE WHEN ${inherited} THEN 1 ELSE 0 END) AS inheritedReplies,
      SUM(CASE WHEN ${inherited} AND json_type(e.raw, '$.message.usage.totalTokens') IN ('integer', 'real') THEN 1 ELSE 0 END) AS inheritedTokenReplies,
      SUM(CASE WHEN json_extract(e.raw, '$.message.role') = 'assistant' AND json_type(e.raw, '$.message.usage.totalTokens') IN ('integer', 'real') THEN 1 ELSE 0 END) AS tokenReplies,
      s.active_generation AS activeGeneration, g.offset AS activeOffset,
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
      MAX(CASE WHEN e.type = 'message' AND json_extract(e.raw, '$.message.role') = 'assistant'
        THEN e.timestamp END) AS updatedAt,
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
      FROM pi_sources s LEFT JOIN pi_generations g ON g.source_id = s.id AND g.generation = s.active_generation
      LEFT JOIN pi_entries e
        ON e.source_id = s.id AND e.generation = s.active_generation
      ${ids === null ? '' : 'WHERE s.id IN (SELECT value FROM json_each(?))'}
      GROUP BY s.id ORDER BY s.id`)
      .all(...(ids === null ? [] : [filterArg]));
    const refs =
      ids === null
        ? sources
        : this.db
            .prepare(`SELECT s.id, s.session_id AS sessionId,
      s.path, s.status, s.active_generation AS activeGeneration, g.offset AS activeOffset
      FROM pi_sources s LEFT JOIN pi_generations g
      ON g.source_id = s.id AND g.generation = s.active_generation`)
            .all();
    const captures = this.list(
      ids === null ? undefined : sources.map((source) => String(source.sessionId)),
    );
    const parentEntries = new Map<string, Set<string>>();
    const readCache = this.db.prepare(
      'SELECT fingerprint, summary FROM session_cost_totals WHERE scope = ?',
    );
    const writeCache =
      this.db.prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary) VALUES (?,?,?)
      ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,summary=excluded.summary`);
    return sources.map((source) => {
      if (source.activeOffset === null || source.status === 'cleaned') return source;
      const uniqueSession =
        refs.filter(
          (candidate) => candidate.sessionId === source.sessionId && candidate.status !== 'cleaned',
        ).length === 1;
      const actual = (
        uniqueSession ? captures.filter((record) => record.sessionId === source.sessionId) : []
      ).map((record) => ({
        ...record.summary,
        branchId: record.branchId,
        createdAt: record.createdAt,
      }));
      const sessionFingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            costCacheVersion,
            source.id,
            source.activeGeneration,
            source.activeOffset,
            actual,
          ]),
        )
        .digest('hex');
      const sessionKey = `row:source:${source.id}`;
      const cachedSession = readCache.get(sessionKey);
      const sessionCosts =
        cachedSession?.fingerprint === sessionFingerprint
          ? JSON.parse(String(cachedSession.summary))
          : sumSessionCosts(this.listPiCostRecords(String(source.id)), actual);
      if (cachedSession?.fingerprint !== sessionFingerprint)
        writeCache.run(sessionKey, sessionFingerprint, JSON.stringify(sessionCosts));
      const withCosts = { ...source, sessionCosts };
      if (source.parentAvailable !== 1) return withCosts;
      const parent = refs.find(
        (candidate) => candidate.path === source.parentPath && candidate.status !== 'cleaned',
      );
      if (!parent) return withCosts;
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            costCacheVersion,
            source.id,
            source.activeGeneration,
            source.activeOffset,
            parent.id,
            parent.activeGeneration,
            parent.activeOffset,
            actual,
          ]),
        )
        .digest('hex');
      const cacheKey = `clone:source:${source.id}`;
      const cached = readCache.get(cacheKey);
      if (cached?.fingerprint === fingerprint)
        return { ...withCosts, cloneCosts: JSON.parse(String(cached.summary)) };
      let original = parentEntries.get(String(parent.id));
      if (!original) {
        original = new Set(
          this.listPiEntries(String(parent.id)).map((entry) =>
            JSON.stringify([
              entry.id,
              createHash('sha256').update(JSON.stringify(entry.raw)).digest('hex'),
            ]),
          ),
        );
        parentEntries.set(String(parent.id), original);
      }
      const records = reconcileSessionRecords(this.listPiCostRecords(String(source.id)), actual);
      const inherited: typeof records = [],
        current: typeof records = [];
      for (const record of records) {
        const identity = record as Record<string, unknown>;
        (original.has(JSON.stringify([identity.id, identity.contentHash]))
          ? inherited
          : current
        ).push(record);
      }
      const cloneCosts = {
        inherited: sumSessionCosts(inherited, []),
        current: sumSessionCosts(current, []),
      };
      writeCache.run(cacheKey, fingerprint, JSON.stringify(cloneCosts));
      return { ...withCosts, cloneCosts };
    });
  }

  /** One lightweight source row, so a detail request does not need a full source scan. */
  getPiSourceRef(sourceId: string) {
    return this.db
      .prepare(`SELECT id, session_id AS sessionId, path, root, identity, status,
      active_generation AS activeGeneration FROM pi_sources WHERE id = ?`)
      .get(sourceId);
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

  savePiVerifiedFile(
    sourceId: string,
    generation: number,
    hash: string,
    verifiedFile: unknown,
  ): void {
    this.db
      .prepare(`UPDATE pi_generations SET checkpoint = json_set(checkpoint, '$.verifiedFile', json(?))
      WHERE source_id = ? AND generation = ? AND json_extract(checkpoint, '$.hash') = ?
        AND generation = (SELECT active_generation FROM pi_sources WHERE id = ? AND status = 'available')`)
      .run(JSON.stringify(verifiedFile), sourceId, generation, hash, sourceId);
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
      // Keep the append marker across batches so a restart still knows the base prefix.
      const saved = this.db
        .prepare('SELECT checkpoint FROM pi_generations WHERE source_id = ? AND generation = ?')
        .get(batch.sourceId, batch.generation);
      const marker = saved?.checkpoint
        ? (JSON.parse(String(saved.checkpoint)) as PiCheckpoint).staged
        : undefined;
      const checkpoint =
        batch.checkpoint === undefined
          ? undefined
          : marker && !batch.checkpoint.staged
            ? { ...batch.checkpoint, staged: marker }
            : batch.checkpoint;
      this.db
        .prepare(
          'UPDATE pi_generations SET offset = ?, checkpoint = ? WHERE source_id = ? AND generation = ?',
        )
        .run(
          batch.offset,
          checkpoint === undefined ? null : JSON.stringify(checkpoint),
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

  /** Create a staging generation that only appends to an existing active prefix. */
  stagePiAppend(
    sourceId: string,
    baseGeneration: number,
    baseOffset: number,
    baseHash: string,
  ): number {
    if (!Number.isSafeInteger(baseOffset) || baseOffset <= 0 || !baseHash)
      throw new Error('Invalid pi append base');
    return this.transaction(() => {
      const source = this.db
        .prepare("SELECT active_generation FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
        .get(sourceId);
      if (!source || Number(source.active_generation) !== baseGeneration)
        throw new Error('Pi append base changed');
      const base = this.db
        .prepare(
          'SELECT offset, checkpoint FROM pi_generations WHERE source_id = ? AND generation = ?',
        )
        .get(sourceId, baseGeneration);
      const baseCheckpoint = base?.checkpoint
        ? (JSON.parse(String(base.checkpoint)) as PiCheckpoint)
        : undefined;
      if (!base || Number(base.offset) !== baseOffset || baseCheckpoint?.hash !== baseHash)
        throw new Error('Pi append base changed');
      const row = this.db
        .prepare(
          'SELECT COALESCE(MAX(generation), -1) + 1 AS generation FROM pi_generations WHERE source_id = ?',
        )
        .get(sourceId);
      const generation = Number(row?.generation);
      this.db
        .prepare(
          'INSERT INTO pi_generations (source_id, generation, offset, checkpoint) VALUES (?, ?, ?, ?)',
        )
        .run(
          sourceId,
          generation,
          baseOffset,
          JSON.stringify({
            hash: baseHash,
            ...(baseCheckpoint?.header ? { header: baseCheckpoint.header } : {}),
            staged: { generation: baseGeneration, offset: baseOffset, hash: baseHash },
          }),
        );
      return generation;
    });
  }

  /**
   * Atomically move a staged suffix into its base generation. Everything happens in one
   * transaction, so a crash or a failed guard leaves the active generation byte-for-byte
   * unchanged and the staged rows unreachable.
   */
  mergePiGeneration(merge: PiMerge): void {
    const { sourceId, generation, baseGeneration, baseOffset, baseHash } = merge;
    if (generation === baseGeneration || !baseHash) throw new Error('Invalid pi merge generation');
    this.transaction(() => {
      const source = this.db
        .prepare("SELECT active_generation FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
        .get(sourceId);
      if (!source || Number(source.active_generation) !== baseGeneration)
        throw new Error('Pi merge base changed');
      const rows = this.db
        .prepare(
          'SELECT generation, offset, checkpoint FROM pi_generations WHERE source_id = ? AND generation IN (?, ?)',
        )
        .all(sourceId, baseGeneration, generation);
      const base = rows.find((row) => Number(row.generation) === baseGeneration);
      const staged = rows.find((row) => Number(row.generation) === generation);
      if (!base || !staged) throw new Error('Pi merge generation is gone');
      const baseCheckpoint = base.checkpoint
        ? (JSON.parse(String(base.checkpoint)) as PiCheckpoint)
        : undefined;
      const stagedCheckpoint = staged.checkpoint
        ? (JSON.parse(String(staged.checkpoint)) as PiCheckpoint)
        : undefined;
      const marker = stagedCheckpoint?.staged;
      if (
        Number(base.offset) !== baseOffset ||
        baseCheckpoint?.hash !== baseHash ||
        !marker ||
        marker.generation !== baseGeneration ||
        marker.offset !== baseOffset ||
        marker.hash !== baseHash ||
        Number(staged.offset) < baseOffset
      )
        throw new Error('Pi merge base changed');
      // The resumed parser cannot see prefix IDs, so the merge itself rejects a reused id.
      if (
        this.db
          .prepare(`SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ? AND id IN
            (SELECT id FROM pi_entries WHERE source_id = ? AND generation = ?) LIMIT 1`)
          .get(sourceId, baseGeneration, sourceId, generation)
      )
        throw new Error('Duplicate pi entry id');
      this.db
        .prepare('UPDATE pi_entries SET generation = ? WHERE source_id = ? AND generation = ?')
        .run(baseGeneration, sourceId, generation);
      const { staged: _staged, ...next } = stagedCheckpoint ?? { hash: baseHash };
      this.db
        .prepare(
          'UPDATE pi_generations SET offset = ?, checkpoint = ? WHERE source_id = ? AND generation = ?',
        )
        .run(Number(staged.offset), JSON.stringify(next), sourceId, baseGeneration);
      this.db
        .prepare('DELETE FROM pi_generations WHERE source_id = ? AND generation = ?')
        .run(sourceId, generation);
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

  /**
   * 当前 generation、条目数与最后一个 offset。思考缓存的键用它：只追加时 offset 不变而条目数变，
   * 等长改写时三者可能全部不变，但 generation 会换。
   */
  piHistoryRevision(sourceId: string): string {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count, MAX(e.offset) AS offset, MAX(s.active_generation) AS generation
      FROM pi_entries e JOIN pi_sources s ON s.id = e.source_id AND s.active_generation = e.generation
      WHERE e.source_id = ?`)
      .get(sourceId);
    return `${String(row?.generation ?? '')}:${Number(row?.count ?? 0)}:${row?.offset == null ? '' : String(row.offset)}`;
  }

  listPiEntryPreview(sourceId: string) {
    return this.db
      .prepare(`SELECT e.id, e.type, e.timestamp,
      CASE WHEN json_type(e.raw, '$.message.content') = 'text'
        THEN substr(json_extract(e.raw, '$.message.content'), 1, 1000)
        WHEN json_type(e.raw, '$.message.content[0].text') = 'text'
        THEN substr(json_extract(e.raw, '$.message.content[0].text'), 1, 1000)
        ELSE NULL END AS text
      FROM pi_entries e JOIN pi_sources s ON s.id=e.source_id AND s.active_generation=e.generation
      WHERE e.source_id = ? ORDER BY e.offset DESC LIMIT 5`)
      .all(sourceId)
      .reverse();
  }

  listPiEntries(sourceId: string, after = -1, limit = -1) {
    const rows = this.db
      .prepare(`SELECT e.id, e.parent_id AS parentId, e.type, e.timestamp, e.offset, e.raw
      FROM pi_entries e JOIN pi_sources s ON s.id=e.source_id AND s.active_generation=e.generation
      WHERE e.source_id = ? AND e.offset > ? ORDER BY e.offset LIMIT ?`)
      .all(sourceId, after, limit);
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

  /** Compact, durable index of the latest history branch for cost reconciliation. */
  listPiCostRecords(
    sourceId: string,
    preparedRows?: ReturnType<Storage['listPiEntries']>,
    preparedOnly = false,
  ) {
    const source = this.db
      .prepare(`SELECT s.active_generation AS generation, g.offset
      FROM pi_sources s JOIN pi_generations g
      ON g.source_id = s.id AND g.generation = s.active_generation WHERE s.id = ?`)
      .get(sourceId);
    if (!source) throw new Error('Unknown pi source');
    const cached = this.db
      .prepare('SELECT generation, offset, version, records FROM pi_cost_views WHERE source_id = ?')
      .get(sourceId);
    if (
      cached &&
      cached.generation === source.generation &&
      cached.offset === source.offset &&
      cached.version === piCostViewVersion
    )
      return JSON.parse(String(cached.records)) as Array<Record<string, unknown>>;
    if (preparedOnly) throw new Error('Pi cost preparation expired');
    const rows = preparedRows ?? this.listPiEntries(sourceId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const path = [] as typeof rows;
    const seen = new Set<string>();
    let entry = rows.at(-1);
    while (entry) {
      if (seen.has(entry.id)) throw new Error('Cycle in pi history');
      seen.add(entry.id);
      path.push(entry);
      if (entry.parentId === null) break;
      const parent = byId.get(entry.parentId);
      if (!parent) throw new Error('Missing pi history parent');
      entry = parent;
    }
    const records = path.reverse().flatMap((row) => {
      const raw = row.raw as Record<string, unknown>;
      const message = raw?.message as Record<string, unknown> | undefined;
      if (row.type !== 'message' || message?.role !== 'assistant') return [];
      const usage = message.usage as Record<string, unknown> | undefined;
      const number = (value: unknown) =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
      const input = number(usage?.input),
        cached = number(usage?.cacheRead),
        write = number(usage?.cacheWrite);
      return [
        {
          id: row.id,
          contentHash:
            (row as typeof row & { preparedHash?: string }).preparedHash ??
            createHash('sha256').update(JSON.stringify(raw)).digest('hex'),
          history: true,
          historyParentId: row.parentId,
          createdAt: row.timestamp ?? '',
          complete: true,
          responseId: message.responseId,
          model:
            typeof message.responseModel === 'string' && message.responseModel.trim()
              ? message.responseModel
              : message.model,
          cost: row.cost ?? null,
          usage: {
            prompt_tokens:
              input !== undefined && cached !== undefined && write !== undefined
                ? input + cached + write
                : undefined,
            cached_tokens: cached,
            completion_tokens: number(usage?.output),
          },
        },
      ];
    });
    this.db
      .prepare(`INSERT INTO pi_cost_views (source_id,generation,offset,version,records) VALUES (?,?,?,?,?)
      ON CONFLICT(source_id) DO UPDATE SET generation=excluded.generation,offset=excluded.offset,version=excluded.version,records=excluded.records`)
      .run(
        sourceId,
        source.generation as number,
        source.offset as number,
        piCostViewVersion,
        JSON.stringify(records),
      );
    return JSON.parse(JSON.stringify(records)) as Array<Record<string, unknown>>;
  }

  private sessionCostSources() {
    return this.db
      .prepare(`SELECT s.id, s.session_id AS sessionId, s.active_generation AS generation,
      g.offset, s.path, json_extract(g.checkpoint, '$.header.parentSession') AS parentPath,
      EXISTS(SELECT 1 FROM pi_hidden h WHERE h.session_id = s.session_id) AS hidden
      FROM pi_sources s JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
      WHERE s.status <> 'cleaned' ORDER BY s.id`)
      .all();
  }

  sessionCostPreparation() {
    const sources = this.sessionCostSources();
    if (!sources.some((source) => typeof source.parentPath === 'string'))
      return sources.map((source) => ({ id: String(source.id), identity: false }));
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([sessionTotalsVersion, sources, this.list(undefined, true)]))
      .digest('hex');
    const cached = this.db
      .prepare('SELECT fingerprint FROM session_cost_totals WHERE scope = ?')
      .get('clones:global');
    if (cached?.fingerprint === fingerprint) return [];
    const parents = new Set(
      sources.map((source) => source.parentPath).filter((path) => typeof path === 'string'),
    );
    return sources.map((source) => ({
      id: String(source.id),
      identity:
        typeof source.parentPath === 'string' ||
        (typeof source.path === 'string' && parents.has(source.path)),
    }));
  }

  cancelCostBatch(token: string): void {
    this.costBatches.delete(token);
  }

  prepareSessionCostBatch(token: string, sourceId: string, identity: boolean): boolean {
    const source = this.db
      .prepare(`SELECT s.active_generation AS generation, g.offset
      FROM pi_sources s JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
      WHERE s.id=?`)
      .get(sourceId);
    if (!source) {
      this.costBatches.delete(token);
      return true;
    }
    let batch = this.costBatches.get(token);
    if (!batch) {
      const cached = this.db
        .prepare('SELECT generation, offset, version FROM pi_cost_views WHERE source_id=?')
        .get(sourceId);
      const identityCache = this.cloneIdentities.get(sourceId);
      if (
        cached?.generation === source.generation &&
        cached?.offset === source.offset &&
        cached?.version === piCostViewVersion &&
        (!identity ||
          (identityCache !== undefined &&
            identityCache.generation === source.generation &&
            identityCache.offset === source.offset))
      )
        return true;
      batch = {
        sourceId,
        identity,
        generation: source.generation,
        offset: source.offset,
        after: -1,
        rows: [],
      };
      this.costBatches.set(token, batch);
    }
    if (
      batch.sourceId !== sourceId ||
      batch.identity !== identity ||
      batch.generation !== source.generation ||
      batch.offset !== source.offset
    ) {
      this.costBatches.delete(token);
      return true;
    }
    const rows = this.listPiEntries(sourceId, batch.after, 32);
    for (const row of rows) {
      const raw = row.raw as Record<string, unknown>;
      const message = raw?.message as Record<string, unknown> | undefined;
      if (row.type === 'message' && message?.role === 'assistant') {
        const preparedHash = createHash('sha256').update(JSON.stringify(raw)).digest('hex');
        const compactRow = {
          ...row,
          preparedHash,
          raw: {
            message: {
              role: message.role,
              usage: message.usage,
              responseId: message.responseId,
              responseModel: message.responseModel,
              model: message.model,
            },
          },
        };
        batch.rows.push(compactRow);
      } else {
        batch.rows.push({ ...row, raw: {} });
      }
    }
    if (rows.length === 32) {
      const last = rows.at(-1);
      if (last) batch.after = last.offset;
      return false;
    }
    try {
      this.prepareSessionCostSource(sourceId, identity, batch.rows);
    } finally {
      this.costBatches.delete(token);
    }
    return true;
  }

  prepareSessionCostSource(
    sourceId: string,
    identity: boolean,
    preparedRows?: ReturnType<Storage['listPiEntries']>,
  ): void {
    const source = this.db
      .prepare(
        `SELECT s.active_generation AS generation, g.offset FROM pi_sources s JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation WHERE s.id=?`,
      )
      .get(sourceId);
    if (!source) return;
    this.listPiCostRecords(sourceId, preparedRows);
    if (!identity) return;
    const cached = this.cloneIdentities.get(sourceId);
    if (cached && cached.generation === source.generation && cached.offset === source.offset)
      return;
    const records = (preparedRows ?? this.listPiEntries(sourceId)).flatMap((entry) => {
      const raw = entry.raw as Record<string, unknown>;
      const message = raw?.message as Record<string, unknown> | undefined;
      return entry.type === 'message' && message?.role === 'assistant'
        ? [
            {
              id: entry.id,
              contentHash:
                (entry as typeof entry & { preparedHash?: string }).preparedHash ??
                createHash('sha256').update(JSON.stringify(raw)).digest('hex'),
            },
          ]
        : [];
    });
    this.cloneIdentities.set(sourceId, {
      generation: source.generation,
      offset: source.offset,
      records,
    });
  }

  private clearOverviewSnapshot(invalidate = true): void {
    if (invalidate) this.overviewRevision++;
    this.db
      .prepare(
        "DELETE FROM session_cost_totals WHERE scope IN ('overview:snapshot', 'clones:global')",
      )
      .run();
  }

  lastSessionCostTotals(): SessionCostTotal[] | null {
    const row = this.db
      .prepare(
        "SELECT summary FROM session_cost_totals WHERE scope IN ('overview:snapshot', 'clones:global') ORDER BY scope = 'overview:snapshot' DESC LIMIT 1",
      )
      .get();
    if (!row) return null;
    try {
      const value: unknown = JSON.parse(String(row.summary));
      return Array.isArray(value) ? (value as SessionCostTotal[]) : null;
    } catch {
      return null;
    }
  }

  private saveOverviewSnapshot(totals: SessionCostTotal[]): void {
    this.db
      .prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary) VALUES ('overview:snapshot',?,?)
      ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,summary=excluded.summary`)
      .run(sessionTotalsVersion, JSON.stringify(totals));
  }

  /** Return null if any source changed while its cost data was being prepared. */
  private sessionCostsPrepared(): boolean {
    const sources = this.sessionCostSources();
    const parents = new Set(
      sources.map((source) => source.parentPath).filter((path) => typeof path === 'string'),
    );
    if (parents.size) {
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([sessionTotalsVersion, sources, this.list(undefined, true)]))
        .digest('hex');
      const cached = this.db
        .prepare('SELECT fingerprint FROM session_cost_totals WHERE scope = ?')
        .get('clones:global');
      if (cached?.fingerprint === fingerprint) return true;
    }
    const prepared = this.db.prepare(
      'SELECT generation, offset, version FROM pi_cost_views WHERE source_id = ?',
    );
    for (const source of sources) {
      const id = String(source.id);
      const cost = prepared.get(id);
      if (
        !cost ||
        cost.generation !== source.generation ||
        cost.offset !== source.offset ||
        cost.version !== piCostViewVersion
      )
        return false;
      if (
        typeof source.parentPath === 'string' ||
        (typeof source.path === 'string' && parents.has(source.path))
      ) {
        const identity = this.cloneIdentities.get(id);
        if (
          !identity ||
          identity.generation !== source.generation ||
          identity.offset !== source.offset
        )
          return false;
      }
    }
    return true;
  }

  listPreparedSessionCostTotals(): SessionCostTotal[] | null {
    return this.sessionCostsPrepared() ? this.listSessionCostTotals() : null;
  }

  cancelTotalsBatch(token: string): void {
    this.totalsBatches.delete(token);
  }

  nextTotalsBatch(token: string): { done: boolean; result?: SessionCostTotal[] | null } {
    let batch = this.totalsBatches.get(token);
    if (!batch) {
      if (!this.sessionCostsPrepared()) return { done: true, result: null };
      batch = {
        sources: JSON.stringify(this.sessionCostSources()),
        revision: this.overviewRevision,
        iterator: this.sessionCostTotalsSteps(true),
      };
      this.totalsBatches.set(token, batch);
    }
    try {
      const step = batch.iterator.next();
      if (!step.done) return { done: false };
      this.totalsBatches.delete(token);
      const result =
        batch.revision === this.overviewRevision &&
        batch.sources === JSON.stringify(this.sessionCostSources())
          ? step.value
          : null;
      if (batch.revision !== this.overviewRevision) this.clearOverviewSnapshot(false);
      if (result) this.saveOverviewSnapshot(result);
      return { done: true, result };
    } catch (error) {
      this.totalsBatches.delete(token);
      if (error instanceof Error && error.message === 'Pi cost preparation expired')
        return { done: true, result: null };
      throw error;
    }
  }

  /** Persist each session total against its active history and captured request summaries. */
  listSessionCostTotals(): SessionCostTotal[] {
    const iterator = this.sessionCostTotalsSteps();
    for (;;) {
      const step = iterator.next();
      if (step.done) {
        this.saveOverviewSnapshot(step.value);
        return step.value;
      }
    }
  }

  private *sessionCostTotalsSteps(preparedOnly = false): Generator<void, SessionCostTotal[], void> {
    const sources = this.sessionCostSources();
    const captures = this.list(undefined, true);
    const grouped = new Map<string, typeof captures>();
    for (const record of captures) {
      const id = record.sessionId ?? `request:${record.id}`;
      const bucket = grouped.get(id) ?? [];
      bucket.push(record);
      grouped.set(id, bucket);
    }
    const sourcesBySession = new Map<string, typeof sources>();
    for (const source of sources) {
      const session = String(source.sessionId);
      const bucket = sourcesBySession.get(session) ?? [];
      bucket.push(source);
      sourcesBySession.set(session, bucket);
    }
    const scopes: {
      scope: string;
      source: (typeof sources)[number] | undefined;
      captures: typeof captures;
    }[] = [];
    for (const [session, records] of grouped) {
      const matching = sourcesBySession.get(session) ?? [];
      if (matching.length === 1 && matching[0]?.hidden) continue;
      scopes.push({
        scope: `session:${session}`,
        source: matching.length === 1 ? matching[0] : undefined,
        captures: records,
      });
    }
    for (const source of sources) {
      const session = String(source.sessionId);
      if (source.hidden && sourcesBySession.get(session)?.length === 1) continue;
      if (sourcesBySession.get(session)?.length === 1 && grouped.has(session)) continue;
      scopes.push({ scope: `source:${String(source.id)}`, source, captures: [] });
    }
    const readCache = this.db.prepare(
      'SELECT fingerprint, summary FROM session_cost_totals WHERE scope = ?',
    );
    const writeCache =
      this.db.prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary,revision)
      VALUES (?,?,?,?)
      ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,summary=excluded.summary,
      revision=excluded.revision`);
    if (sources.some((source) => typeof source.parentPath === 'string')) {
      const globalFingerprint = createHash('sha256')
        .update(JSON.stringify([sessionTotalsVersion, sources, captures]))
        .digest('hex');
      const cached = readCache.get('clones:global');
      if (cached?.fingerprint === globalFingerprint)
        return JSON.parse(String(cached.summary)) as SessionCostTotal[];
      const historyBySource: ReturnType<Storage['listPiCostRecords']>[] = [];
      for (const source of sources) {
        historyBySource.push(this.listPiCostRecords(String(source.id), undefined, preparedOnly));
        yield;
      }
      // Clone files contain all branches, including replies no longer on the parent's current branch.
      const parentPaths = new Set(
        sources.map((source) => source.parentPath).filter((path) => typeof path === 'string'),
      );
      const identityBySource = sources.map((source) => {
        if (
          typeof source.parentPath !== 'string' &&
          !(typeof source.path === 'string' && parentPaths.has(source.path))
        )
          return [];
        const id = String(source.id);
        const cachedIdentity = this.cloneIdentities.get(id);
        if (
          !cachedIdentity ||
          cachedIdentity.generation !== source.generation ||
          cachedIdentity.offset !== source.offset
        ) {
          if (preparedOnly) throw new Error('Pi cost preparation expired');
          this.prepareSessionCostSource(id, true);
        }
        return this.cloneIdentities.get(id)?.records ?? [];
      });
      const cloned = yield* reconcileClonedHistorySteps(
        sources.map((source, index) => ({
          path: String(source.path),
          ...(typeof source.parentPath === 'string' ? { parentPath: source.parentPath } : {}),
          records: identityBySource[index] ?? [],
        })),
      );
      const indexById = new Map(sources.map((source, index) => [String(source.id), index]));
      const seen = new Set<string>();
      const totals: SessionCostTotal[] = [];
      for (const { source, captures: records } of scopes) {
        const index = source ? indexById.get(String(source.id)) : undefined;
        const history = index === undefined ? [] : (historyBySource[index] ?? []);
        const keys = new Map(
          (index === undefined ? [] : (cloned[index] ?? [])).map((item) => [
            JSON.stringify([item.id, item.contentHash]),
            item.globalKey,
          ]),
        );
        const actual = records.map((record) => ({
          ...record.summary,
          branchId: record.branchId,
          createdAt: record.createdAt,
        }));
        const matched = reconcileSessionRecords(history, actual);
        const unique = matched.filter((record) => {
          const raw = record as Record<string, unknown>;
          const key = keys.get(JSON.stringify([raw.id, raw.contentHash]));
          if (!key) return true;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        let amount = 0,
          covered = 0;
        let inputTokens = 0,
          outputTokens = 0,
          cachedTokens = 0,
          pairedInputTokens = 0;
        let inputCount = 0,
          outputCount = 0,
          cachedCount = 0,
          totalCount = 0,
          totalTokens = 0;
        for (const record of unique) {
          const usage =
            record.usage && typeof record.usage === 'object'
              ? (record.usage as Record<string, unknown>)
              : {};
          const details =
            usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
              ? (usage.prompt_tokens_details as Record<string, unknown>)
              : {};
          const valid = (value: unknown): value is number =>
            typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
          const input = usage.prompt_tokens,
            output = usage.completion_tokens;
          const cached = [
            details.cached_tokens,
            usage.prompt_cache_hit_tokens,
            usage.cached_read_tokens,
            usage.cached_tokens,
          ].find(valid);
          if (valid(input)) {
            inputTokens += input;
            inputCount++;
          }
          if (valid(output)) {
            outputTokens += output;
            outputCount++;
          }
          if (valid(input) && valid(output)) {
            totalTokens += input + output;
            totalCount++;
          }
          if (valid(input) && valid(cached) && cached <= input) {
            cachedTokens += cached;
            pairedInputTokens += input;
            cachedCount++;
          }
          const cost = record.cost as { amount?: unknown } | null | undefined;
          if (
            typeof cost?.amount === 'number' &&
            Number.isFinite(cost.amount) &&
            cost.amount >= 0
          ) {
            amount += cost.amount;
            covered++;
          }
        }
        totals.push({
          modelUsage: modelUsageByDay(unique),
          amount,
          covered,
          count: unique.length,
          inputTokens,
          outputTokens,
          totalTokens,
          cachedTokens,
          pairedInputTokens,
          inputCount,
          outputCount,
          totalCount,
          cachedCount,
        });
        yield;
      }
      writeCache.run('clones:global', globalFingerprint, JSON.stringify(totals), '');
      return totals;
    }
    const totals: SessionCostTotal[] = [];
    for (const { scope, source, captures: records } of scopes) {
      const actual = records.map((record) => ({
        ...record.summary,
        branchId: record.branchId,
        createdAt: record.createdAt,
      }));
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            sessionTotalsVersion,
            source?.id,
            source?.generation,
            source?.offset,
            actual,
          ]),
        )
        .digest('hex');
      const cached = readCache.get(scope);
      if (cached?.fingerprint === fingerprint) {
        totals.push(JSON.parse(String(cached.summary)) as SessionCostTotal);
        yield;
        continue;
      }
      const history = source
        ? this.listPiCostRecords(String(source.id), undefined, preparedOnly)
        : [];
      const matched = reconcileSessionRecords(history, actual);
      const total = {
        ...sumSessionCosts(history, actual),
        ...sumUsage(matched),
        modelUsage: modelUsageByDay(matched),
      };
      // 与首页排序时的 revision 表达式对齐：generation:offset:条数:最后时间。对不上就说明缓存比
      // 最新请求旧，排序时不再拿它当金额（否则分页会按过期金额重复或漏行）。
      const requests = records.length;
      // 时间戳是字符串，不能用 Math.max 比较。
      let updated = '';
      for (const record of records) {
        if (record.createdAt > updated) updated = record.createdAt;
      }
      const revision = [
        source?.generation ?? '',
        source?.offset ?? '',
        requests,
        requests === 0 ? '' : updated,
      ].join(':');
      writeCache.run(scope, fingerprint, JSON.stringify(total), revision);
      totals.push(total);
      yield;
    }
    return totals;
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
    this.transaction(() => {
      this.clearOverviewSnapshot();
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
    });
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
      this.clearOverviewSnapshot();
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
      this.db.prepare('DELETE FROM pi_cost_views WHERE source_id = ?').run(sourceId);
      this.db.exec('DELETE FROM session_cost_totals');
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

/** Open a backup read-only and check its integrity and schema version. */
export function verifyBackup(path: string): { integrity: string; version: number } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = String(db.prepare('PRAGMA integrity_check').get()?.integrity_check);
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    return { integrity, version };
  } finally {
    db.close();
  }
}
