import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync, inflateSync } from 'node:zlib';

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
export type Completion = {
  status: 'complete' | 'error' | 'interrupted';
  response: unknown;
  rawResponse: string;
  error?: string | null;
  summary?: Record<string, unknown>;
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
        if (version > 1) throw new Error(`Unsupported database version ${version}`);
        if (version === 1) {
          this.validateLegacy();
          this.validateConstraints();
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
    const backupFd = openSync(backupPath, 'r');
    try {
      fsyncSync(backupFd);
    } finally {
      closeSync(backupFd);
    }
    const dirFd = openSync(dirname(path), 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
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
      const row = this.db.prepare('SELECT status, summary FROM records WHERE id = ?').get(id);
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

  list() {
    return this.db
      .prepare(
        'SELECT id, session_id, branch_id, created_at, status, error, summary FROM records ORDER BY created_at DESC, id DESC',
      )
      .all()
      .map((row) => this.summary(row));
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

  close(): void {
    this.db.close();
  }
}
