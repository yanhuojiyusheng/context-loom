import type { DatabaseSync } from 'node:sqlite';
import { costCacheVersion } from './cost.ts';
import type { PiCapture } from './pi-request-journal.ts';
import { homeRowTitle, matchesSessionTitle } from './session-title.ts';
import type { HomeSessionSort, HomeSortDirection } from './storage.ts';
import { isTransientStorageError } from './storage-errors.ts';

/** Rebuildable metadata only. No request, response, or Pi-history body is stored here. */
export interface HomeSessionRow {
  key: string;
  sessionId: string;
  sourceId: string | null;
  conflict: boolean;
  sessionName: string | null;
  firstUser: string | null;
  titleResolved?: boolean;
  titleNeedsContext?: boolean;
  piCapture?: PiCapture;
  question: { goalId: string; objective: string | null } | null;
  requests: number;
  interrupted: number;
  tokens: number | null;
  tokenCount: number;
  model: string | null;
  updated: string | null;
  cost: { amount: number; covered: number; count: number };
  source?: Record<string, unknown>;
}
const version = `home-index-v2:${costCacheVersion}:session-title-v4:temporary-workspace-v1`;
const fields = {
  updated: 'updated',
  requests: 'requests',
  tokens: 'tokens',
  cost: 'amount',
  model: 'model',
};

export function createHomeSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS home_cache_state (
    id INTEGER PRIMARY KEY CHECK(id=1), version TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS home_session_versions (session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS home_cache_dirty (
    session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, resolve_title INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS home_session_rows (
    key TEXT PRIMARY KEY, session_id TEXT NOT NULL, source_id TEXT,
    updated TEXT, requests INTEGER NOT NULL, tokens INTEGER, amount REAL, model TEXT,
    summary TEXT NOT NULL, generated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS home_rows_session ON home_session_rows(session_id);`);
  if (
    !db
      .prepare('PRAGMA table_info(home_cache_dirty)')
      .all()
      .some((column) => column.name === 'resolve_title')
  )
    db.exec('ALTER TABLE home_cache_dirty ADD COLUMN resolve_title INTEGER NOT NULL DEFAULT 0');
  db.exec(
    `CREATE INDEX IF NOT EXISTS home_dirty_title_order ON home_cache_dirty(resolve_title DESC);`,
  );
  for (const [sort, column] of Object.entries(fields)) {
    for (const direction of ['asc', 'desc'])
      db.exec(`CREATE INDEX IF NOT EXISTS home_rank_${sort}_${direction}
      ON home_session_rows((${column} IS NULL), ${column} ${direction}, updated DESC, key)`);
  }
  const mark = (select: string) => `
    INSERT INTO home_session_versions(session_id,revision) ${select}
      ON CONFLICT(session_id) DO UPDATE SET revision=revision+1;
    INSERT INTO home_cache_dirty(session_id,revision) ${select}
      ON CONFLICT(session_id) DO UPDATE SET revision=revision+1;
    UPDATE home_cache_state SET revision=revision+1 WHERE id=1;`;
  const direct = (expression: string, guard?: string) =>
    `SELECT ${expression},1 WHERE ${expression} IS NOT NULL${guard ? ` AND ${guard}` : ''}`;
  const source = (expression: string, guard?: string) =>
    `SELECT session_id,1 FROM pi_sources WHERE id=${expression} AND session_id IS NOT NULL${guard ? ` AND ${guard}` : ''}`;
  const record = (expression: string, guard?: string) =>
    `SELECT session_id,1 FROM records WHERE id=${expression} AND session_id IS NOT NULL${guard ? ` AND ${guard}` : ''}`;
  for (const table of [
    'records',
    'pi_sources',
    'pi_hidden',
    'pi_generations',
    'request_costs',
    'pi_costs',
  ]) {
    const keyColumn =
      table === 'pi_generations' || table === 'pi_costs'
        ? 'source_id'
        : table === 'request_costs'
          ? 'record_id'
          : 'session_id';
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const refs: Array<{ ref: string; guard?: string }> =
        event === 'INSERT'
          ? [{ ref: 'NEW' }]
          : event === 'DELETE'
            ? [{ ref: 'OLD' }]
            : [{ ref: 'OLD', guard: `OLD.${keyColumn} IS NOT NEW.${keyColumn}` }, { ref: 'NEW' }];
      const body = refs
        .map(({ ref, guard }) =>
          mark(
            table === 'pi_generations' || table === 'pi_costs'
              ? source(`${ref}.source_id`, guard)
              : table === 'request_costs'
                ? record(`${ref}.record_id`, guard)
                : direct(`${ref}.session_id`, guard),
          ),
        )
        .join('\n');
      if (event === 'UPDATE') db.exec(`DROP TRIGGER IF EXISTS home_dirty_${table}_update;`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS home_dirty_${table}_${event.toLowerCase()}
        AFTER ${event} ON ${table} BEGIN ${body} END;`);
    }
  }
}

/** One row per ranked session; writes mark a key, and background work replaces just that key. */
export class HomeIndex {
  private readonly db: DatabaseSync;
  private readonly load: (session: string, resolveTitle: boolean) => HomeSessionRow[];
  private sweep: { after: number; through: number } | undefined;

  constructor(
    db: DatabaseSync,
    load: (session: string, resolveTitle: boolean) => HomeSessionRow[],
    initialize = true,
  ) {
    this.db = db;
    this.load = load;
    if (!initialize) return;
    createHomeSchema(db);
    const state = db.prepare('SELECT version FROM home_cache_state WHERE id=1').get();
    if (state?.version !== version) {
      db.exec('SAVEPOINT home_seed');
      try {
        db.prepare(`INSERT INTO home_cache_state(id,version,revision) VALUES(1,?,1)
          ON CONFLICT(id) DO UPDATE SET version=excluded.version,revision=revision+1`).run(version);
        db.exec(`INSERT OR IGNORE INTO home_session_versions(session_id,revision)
          SELECT session_id,1 FROM records WHERE session_id IS NOT NULL GROUP BY session_id
          UNION SELECT session_id,1 FROM pi_sources;
          INSERT INTO home_cache_dirty(session_id,revision)
          SELECT session_id,1 FROM home_session_versions WHERE 1
          ON CONFLICT(session_id) DO UPDATE SET revision=revision+1;`);
        db.exec('RELEASE home_seed');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK TO home_seed; RELEASE home_seed');
        throw error;
      }
    }
  }

  revision(session?: string): string {
    return String(
      session === undefined
        ? (this.db.prepare('SELECT revision FROM home_cache_state WHERE id=1').get()?.revision ?? 0)
        : (this.db
            .prepare('SELECT revision FROM home_session_versions WHERE session_id=?')
            .get(session)?.revision ?? 0),
    );
  }

  requestTitles(sessions: string[]): void {
    if (!sessions.length) return;
    const nested = this.db.isTransaction;
    if (!nested) this.db.exec('BEGIN IMMEDIATE');
    try {
      const pending = Number(
        this.db.prepare('SELECT COUNT(*) AS n FROM home_cache_dirty WHERE resolve_title=1').get()
          ?.n,
      );
      const mark = this.db.prepare(`INSERT INTO home_cache_dirty(session_id,revision,resolve_title)
        VALUES(?,1,1) ON CONFLICT(session_id) DO UPDATE SET revision=revision+1,resolve_title=1
        WHERE resolve_title=0`);
      let available = 20 - pending;
      for (const session of sessions) {
        if (available <= 0) break;
        if (mark.run(session).changes) available--;
      }
      if (!nested) this.db.exec('COMMIT');
    } catch (error) {
      if (!nested && this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  refresh(limit = 4): { updated: number; pending: number } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('Invalid home refresh limit');
    const through = Number(
      this.db.prepare('SELECT MAX(rowid) AS last FROM home_cache_dirty').get()?.last ?? 0,
    );
    let dirty = this.sweep
      ? this.db
          .prepare(`SELECT rowid,session_id,revision,resolve_title FROM home_cache_dirty
          WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`)
          .all(this.sweep.after, this.sweep.through, limit)
      : [];
    if (!dirty.length) {
      this.sweep = undefined;
      dirty = this.db
        .prepare(`SELECT rowid,session_id,revision,resolve_title FROM home_cache_dirty
        ORDER BY resolve_title DESC,rowid LIMIT ?`)
        .all(limit);
    }
    const insert = this.db.prepare(`INSERT INTO home_session_rows
      (key,session_id,source_id,updated,requests,tokens,amount,model,summary,generated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    let attempted = 0;
    try {
      for (const item of dirty) {
        attempted = Number(item.rowid);
        const session = String(item.session_id);
        const rows = this.load(session, item.resolve_title === 1);
        this.db.exec('SAVEPOINT home_refresh');
        try {
          this.db.prepare('DELETE FROM home_session_rows WHERE session_id=?').run(session);
          for (const row of rows)
            insert.run(
              row.key,
              row.sessionId,
              row.sourceId,
              row.updated,
              row.requests,
              row.tokens,
              row.cost.covered ? row.cost.amount : null,
              row.model,
              JSON.stringify(row),
              new Date().toISOString(),
            );
          const cleared = this.db
            .prepare('DELETE FROM home_cache_dirty WHERE session_id=? AND revision=?')
            .run(session, Number(item.revision));
          // Keep a newer revision pending at the end of the queue so other sessions get a turn.
          if (cleared.changes === 0)
            this.db
              .prepare(`UPDATE home_cache_dirty
                SET rowid=(SELECT MAX(rowid)+1 FROM home_cache_dirty) WHERE session_id=?`)
              .run(session);
          this.db.exec('RELEASE home_refresh');
        } catch (error) {
          // SQLite may already have rolled back the whole transaction, including this savepoint.
          if (this.db.isTransaction) this.db.exec('ROLLBACK TO home_refresh; RELEASE home_refresh');
          throw error;
        }
      }
    } catch (error) {
      // A database-wide lock is not evidence of a broken session. Resume the current sweep
      // after the lock clears, skipping rows only when their refresh genuinely failed.
      if (!isTransientStorageError(error))
        this.sweep = { after: attempted, through: this.sweep?.through ?? through };
      throw error;
    }
    if (this.sweep) this.sweep.after = attempted;
    return {
      updated: dirty.length,
      pending: Number(this.db.prepare('SELECT COUNT(*) AS n FROM home_cache_dirty').get()?.n ?? 0),
    };
  }

  page(
    page: number,
    limit: number,
    sort: HomeSessionSort,
    direction: HomeSortDirection,
    query = '',
  ) {
    if (
      !Number.isSafeInteger(page) ||
      page < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Object.hasOwn(fields, sort) ||
      !['asc', 'desc'].includes(direction) ||
      typeof query !== 'string' ||
      query.trim().length > 200
    )
      throw new Error('Invalid home page');
    const column = fields[sort];
    const needle = query.trim();
    const read = () => {
      const pending = Number(
        this.db.prepare('SELECT COUNT(*) AS n FROM home_cache_dirty').get()?.n ?? 0,
      );
      if (!needle) {
        const rows = this.db
          .prepare(`SELECT summary,generated_at FROM home_session_rows
        ORDER BY (${column} IS NULL), ${column} ${direction}, updated DESC, key LIMIT ? OFFSET ?`)
          .all(limit, page * limit);
        return {
          total: Number(
            this.db.prepare('SELECT COUNT(*) AS n FROM home_session_rows').get()?.n ?? 0,
          ),
          rows: rows.map((row) => JSON.parse(String(row.summary)) as HomeSessionRow),
          generatedAt: rows.map((row) => String(row.generated_at)).sort()[0] ?? null,
          revision: this.revision(),
          stale: pending > 0,
          pending,
        };
      }
      const offset = page * limit;
      let total = 0;
      const matched: HomeSessionRow[] = [];
      let generatedAt: string | null = null;
      const statement = this.db.prepare(`SELECT summary,generated_at FROM home_session_rows
        ORDER BY (${column} IS NULL), ${column} ${direction}, updated DESC, key`);
      for (const row of statement.iterate()) {
        const parsed = JSON.parse(String(row.summary)) as HomeSessionRow;
        if (!matchesSessionTitle(homeRowTitle(parsed), needle)) continue;
        if (total >= offset && matched.length < limit) {
          matched.push(parsed);
          const at = String(row.generated_at);
          if (generatedAt === null || at < generatedAt) generatedAt = at;
        }
        total++;
      }
      return {
        total,
        rows: matched,
        generatedAt,
        revision: this.revision(),
        stale: pending > 0,
        pending,
      };
    };
    if (this.db.isTransaction) return read();
    this.db.exec('BEGIN');
    try {
      const result = read();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
