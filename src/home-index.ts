import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isKnownAgentId, KNOWN_AGENT_IDS, type KnownAgentId } from './agent-registry.ts';
import type { ArchivedLocalMeta } from './agent-trash.ts';
import { effectiveCostCacheVersion } from './cost.ts';
import { modelLabel, providerLabel } from './cost-summary.ts';
import type { ArchivedDshDirMeta } from './dsh-trash.ts';
import type { DshSessionOrigin, LoomClient } from './dsh-wire.ts';
import type { PiCapture } from './pi-request-journal.ts';
import type { ArchivedPiFileMeta } from './pi-trash.ts';
import {
  annotateHomeRowEnvironment,
  getCachedHostEnvironment,
  type HomeSessionEnvFilter,
  inferSessionEnvironment,
  isHomeSessionEnvFilter,
  type SessionEnvironmentKind,
} from './session-env.ts';
import {
  duplicateTitleKey,
  homeRowTitle,
  isAutomatedSession,
  matchesSessionTitle,
} from './session-title.ts';
import type { HomeSessionSort, HomeSortDirection } from './storage.ts';
import { isTransientStorageError } from './storage-errors.ts';
import { isTemporaryWorkspace } from './temporary-workspace.ts';

export type HomeSessionView = 'active' | 'trash';
export type HomeSessionDeleteKind = 'all' | 'loom' | 'pi';
export type HomeSessionAgentFilter = '' | KnownAgentId | 'proxy';
export type HomeSessionAgentKind = Exclude<HomeSessionAgentFilter, ''>;
export {
  type HomeSessionEnvFilter,
  isHomeSessionEnvFilter,
  type SessionEnvironmentKind,
} from './session-env.ts';

const HOME_AGENT_ORDER: readonly HomeSessionAgentKind[] = [
  'pi',
  'dsh',
  'hermes',
  'claude-code',
  'codex',
  'opencode',
  'openclaw',
  'antigravity',
  'gemini-cli',
  'proxy',
];
const HOME_AGENT_ORDER_INDEX = new Map<HomeSessionAgentKind, number>(
  HOME_AGENT_ORDER.map((agent, index) => [agent, index]),
);
export type HomeSessionQuickFilter =
  | ''
  | 'duplicates'
  | 'dead_workspace'
  | 'empty_failed'
  | 'subagent'
  | 'stale_30d'
  | 'stale_90d';
export type HomeSessionDeleteFilter =
  | ''
  | 'duplicates_older'
  | 'dead_workspace'
  | 'empty_failed'
  | 'subagent'
  | 'stale_30d'
  | 'stale_90d';
export function isHomeSessionAgentFilter(value: unknown): value is HomeSessionAgentFilter {
  return value === '' || value === 'proxy' || isKnownAgentId(value);
}
export function homeRowAgent(
  row: Pick<
    HomeSessionRow,
    | 'client'
    | 'source'
    | 'sourceId'
    | 'piCapture'
    | 'trashKind'
    | 'dshSource'
    | 'dshFileArchived'
    | 'agentSource'
    | 'localFileArchived'
  >,
): KnownAgentId | 'proxy' {
  if (row.agentSource?.agent && isKnownAgentId(row.agentSource.agent)) return row.agentSource.agent;
  if (row.client && isKnownAgentId(row.client)) return row.client;
  if (row.dshSource || row.dshFileArchived || row.trashKind === 'dsh') return 'dsh';
  if (row.source || row.sourceId || row.piCapture || row.trashKind === 'pi') return 'pi';
  return 'proxy';
}
export function isHomeSessionQuickFilter(value: unknown): value is HomeSessionQuickFilter {
  return (
    value === '' ||
    value === 'duplicates' ||
    value === 'dead_workspace' ||
    value === 'empty_failed' ||
    value === 'subagent' ||
    value === 'stale_30d' ||
    value === 'stale_90d'
  );
}
export function isHomeSessionDeleteFilter(value: unknown): value is HomeSessionDeleteFilter {
  return (
    value === '' ||
    value === 'duplicates_older' ||
    value === 'dead_workspace' ||
    value === 'empty_failed' ||
    value === 'subagent' ||
    value === 'stale_30d' ||
    value === 'stale_90d'
  );
}
export const noWorkspaceFilter = '__none__';
const trashRowKeyPrefix = 'trash:';
function homeRowStorageKey(row: Pick<HomeSessionRow, 'key' | 'loomDeleted'>): string {
  return row.loomDeleted ? `${trashRowKeyPrefix}${row.key}` : row.key;
}
function publicHomeRowKey(key: unknown): string {
  const stored = String(key);
  return stored.startsWith(trashRowKeyPrefix) ? stored.slice(trashRowKeyPrefix.length) : stored;
}

export interface HomeDuplicateGroup {
  groupKey: string;
  title: string;
  count: number;
  totalRequests: number;
  totalTokens: number;
  totalCost: number;
  costCovered: number;
  latestUpdated: string | null;
  rows: HomeSessionRow[];
}

export interface HomeWorkspaceSummary {
  cwd: string | null;
  count: number;
  updated: string | null;
}

/** Rebuildable metadata only. No request, response, or Pi-history body is stored here. */
export interface HomeSessionRow {
  key: string;
  sessionId: string;
  sourceId: string | null;
  conflict: boolean;
  cwd?: string | null;
  sessionName: string | null;
  firstUser: string | null;
  titleResolved?: boolean;
  titleNeedsContext?: boolean;
  client?: LoomClient;
  origin?: DshSessionOrigin;
  parentSession?: string | null;
  piCapture?: PiCapture;
  question: { goalId: string; objective: string | null } | null;
  requests: number;
  interrupted: number;
  tokens: number | null;
  tokenCount: number;
  model: string | null;
  usedModels?: Array<{ model: string; provider: string }>;
  updated: string | null;
  cost: { amount: number; covered: number; count: number };
  source?: Record<string, unknown>;
  agentSource?: {
    agent: KnownAgentId;
    id: string;
    path: string;
    dir: string;
    root: string;
    backend: string;
    artifactKind: 'file' | 'dir';
    status: string;
    replies: number;
    truncated?: boolean;
  };
  dshSource?: {
    id: string;
    path: string;
    dir: string;
    root: string;
    backend: 'jsonl' | 'sqlite';
    status: string;
    replies: number;
    truncated?: boolean;
  };
  loomDeleted?: boolean;
  trashKind?: 'loom' | 'pi' | 'dsh' | 'agent';
  deletedAt?: string;
  expiresAt?: string;
  piFileArchived?: ArchivedPiFileMeta;
  dshFileArchived?: ArchivedDshDirMeta;
  localFileArchived?: ArchivedLocalMeta;
  workspaceStatus?: 'missing' | 'temporary';
  env?: SessionEnvironmentKind;
  envDistro?: string;
}
export const trashRetentionMs = 7 * 24 * 60 * 60 * 1000;
function currentHomeIndexVersion(): string {
  return `home-index-v2:${effectiveCostCacheVersion()}:session-title-v4:temporary-workspace-v1:used-models-v2:trash-row-keys-v1:archived-history-v2:client-v1:dsh-sync-v1:multi-agent-v1`;
}
function matchesModelFilter(row: HomeSessionRow, model: string, provider: string): boolean {
  if (!model && !provider) return true;
  if (Array.isArray(row.usedModels)) {
    return row.usedModels.some(
      (entry) => (!model || entry.model === model) && (!provider || entry.provider === provider),
    );
  }
  if (!row.model) return false;
  const fallbackModel = modelLabel({ model: row.model });
  const fallbackProvider = providerLabel({ model: row.model });
  return (!model || fallbackModel === model) && (!provider || fallbackProvider === provider);
}
function createRowQuickFilterMatcher(
  filter: Exclude<HomeSessionQuickFilter, '' | 'duplicates'>,
  nowMs = Date.now(),
): (
  row: HomeSessionRow,
  rowCwd: string | null,
) => { matched: boolean; patch?: Partial<HomeSessionRow> } {
  const dirExistsCache = new Map<string, boolean>();
  const staleCutoffMs =
    filter === 'stale_90d'
      ? nowMs - 90 * 86_400_000
      : filter === 'stale_30d'
        ? nowMs - 30 * 86_400_000
        : null;
  const dirExists = (dir: string): boolean => {
    const cached = dirExistsCache.get(dir);
    if (cached !== undefined) return cached;
    let present = true;
    try {
      present = existsSync(dir);
    } catch {
      present = false;
    }
    dirExistsCache.set(dir, present);
    return present;
  };
  return (row, rowCwd) => {
    if (filter === 'dead_workspace') {
      const isTemp = Number(row.source?.temporaryWorkspace) === 1 || isTemporaryWorkspace(rowCwd);
      if (isTemp) return { matched: true, patch: { workspaceStatus: 'temporary' } };
      if (rowCwd !== null && isAbsolute(rowCwd) && !dirExists(rowCwd)) {
        return { matched: true, patch: { workspaceStatus: 'missing' } };
      }
      return { matched: false };
    }
    if (filter === 'empty_failed') {
      const replies = Number(
        row.source?.replies ?? row.agentSource?.replies ?? row.dshSource?.replies ?? 0,
      );
      const isEmpty = row.requests === 0 && replies === 0;
      const hasInterrupted = row.interrupted > 0;
      return { matched: isEmpty || hasInterrupted };
    }
    if (filter === 'subagent') {
      return { matched: isAutomatedSession(row) };
    }
    if (staleCutoffMs !== null) {
      const updatedMs = row.updated ? Date.parse(row.updated) : Number.NaN;
      return { matched: Number.isFinite(updatedMs) && updatedMs <= staleCutoffMs };
    }
    return { matched: false };
  };
}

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
    key TEXT PRIMARY KEY, session_id TEXT NOT NULL, source_id TEXT, cwd TEXT,
    updated TEXT, requests INTEGER NOT NULL, tokens INTEGER, amount REAL, model TEXT,
    summary TEXT NOT NULL, generated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS home_rows_session ON home_session_rows(session_id);
  CREATE TABLE IF NOT EXISTS session_trash (
    key TEXT PRIMARY KEY, kind TEXT NOT NULL, session_id TEXT NOT NULL, source_id TEXT,
    path TEXT, root TEXT, identity TEXT,
    summary TEXT NOT NULL, deleted_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    record_ids TEXT
  );
  CREATE INDEX IF NOT EXISTS session_trash_session ON session_trash(session_id);
  CREATE INDEX IF NOT EXISTS session_trash_source ON session_trash(source_id);
  CREATE INDEX IF NOT EXISTS session_trash_expires ON session_trash(expires_at);
  CREATE TABLE IF NOT EXISTS deleted_session_costs (
    key TEXT PRIMARY KEY, session_id TEXT NOT NULL, source_id TEXT,
    summary TEXT NOT NULL, deleted_at TEXT NOT NULL, coverage TEXT
  );
  CREATE INDEX IF NOT EXISTS deleted_session_costs_session ON deleted_session_costs(session_id);`);
  // Migrate any legacy pi_deleted_sessions rows into session_trash seamlessly.
  if (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pi_deleted_sessions'")
      .get()
  ) {
    const legacyRows = db
      .prepare(
        'SELECT key,session_id,source_id,path,root,identity,summary,deleted_at FROM pi_deleted_sessions',
      )
      .all();
    const insertTrash = db.prepare(`INSERT OR IGNORE INTO session_trash
      (key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    for (const row of legacyRows) {
      const deletedAt = String(row.deleted_at);
      const parsedAt = Date.parse(deletedAt);
      const expiresAt = new Date(
        (Number.isFinite(parsedAt) ? parsedAt : Date.now()) + trashRetentionMs,
      ).toISOString();
      const summary = {
        ...(JSON.parse(String(row.summary)) as HomeSessionRow),
        loomDeleted: true,
        trashKind: 'pi' as const,
        deletedAt,
        expiresAt,
      };
      insertTrash.run(
        String(row.key),
        'pi',
        String(row.session_id),
        String(row.source_id),
        String(row.path),
        String(row.root),
        String(row.identity),
        JSON.stringify(summary),
        deletedAt,
        expiresAt,
      );
    }
    db.exec(`DROP TRIGGER IF EXISTS home_dirty_pi_deleted_sessions_insert;
      DROP TRIGGER IF EXISTS home_dirty_pi_deleted_sessions_update;
      DROP TRIGGER IF EXISTS home_dirty_pi_deleted_sessions_delete;
      DROP TABLE IF EXISTS pi_deleted_sessions;`);
  }
  if (
    !db
      .prepare('PRAGMA table_info(home_session_rows)')
      .all()
      .some((column) => column.name === 'cwd')
  ) {
    db.exec('ALTER TABLE home_session_rows ADD COLUMN cwd TEXT');
    db.exec(`UPDATE home_session_rows
      SET cwd = COALESCE(
        NULLIF(TRIM(json_extract(summary, '$.cwd')), ''),
        NULLIF(TRIM(json_extract(summary, '$.source.cwd')), ''),
        (
          SELECT NULLIF(TRIM(json_extract(g.checkpoint, '$.header.cwd')), '')
          FROM pi_sources s
          JOIN pi_generations g ON g.source_id = s.id AND g.generation = s.active_generation
          WHERE s.id = home_session_rows.source_id AND s.status <> 'cleaned'
        )
      )
      WHERE cwd IS NULL`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS home_rows_cwd ON home_session_rows(cwd);');
  if (
    !db
      .prepare('PRAGMA table_info(session_trash)')
      .all()
      .some((column) => column.name === 'record_ids')
  )
    db.exec('ALTER TABLE session_trash ADD COLUMN record_ids TEXT');
  if (
    !db
      .prepare('PRAGMA table_info(deleted_session_costs)')
      .all()
      .some((column) => column.name === 'coverage')
  )
    db.exec('ALTER TABLE deleted_session_costs ADD COLUMN coverage TEXT');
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
  const trackedTables = [
    'records',
    'pi_sources',
    'pi_hidden',
    'session_trash',
    'deleted_session_costs',
    'pi_generations',
    'request_costs',
    'pi_costs',
    ...(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dsh_sources'").get()
      ? ['dsh_sources']
      : []),
    ...(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agent_sources'").get()
      ? ['agent_sources']
      : []),
  ];
  for (const table of trackedTables) {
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
    const targetVersion = currentHomeIndexVersion();
    if (state?.version !== targetVersion) {
      db.exec('SAVEPOINT home_seed');
      try {
        db.prepare(`INSERT INTO home_cache_state(id,version,revision) VALUES(1,?,1)
          ON CONFLICT(id) DO UPDATE SET version=excluded.version,revision=revision+1`).run(
          targetVersion,
        );
        const dshUnion = db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dsh_sources'")
          .get()
          ? " UNION SELECT session_id,1 FROM dsh_sources WHERE status <> 'cleaned'"
          : '';
        const agentUnion = db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agent_sources'")
          .get()
          ? " UNION SELECT session_id,1 FROM agent_sources WHERE status <> 'cleaned'"
          : '';
        db.exec(`INSERT OR IGNORE INTO home_session_versions(session_id,revision)
          SELECT session_id,1 FROM records WHERE session_id IS NOT NULL GROUP BY session_id
          UNION SELECT session_id,1 FROM pi_sources${dshUnion}${agentUnion};
          INSERT INTO home_cache_dirty(session_id,revision)
          SELECT v.session_id,1 FROM home_session_versions v
          LEFT JOIN (
            SELECT session_id, MAX(updated) AS latest_updated
            FROM home_session_rows GROUP BY session_id
          ) r ON r.session_id = v.session_id
          ORDER BY COALESCE(r.latest_updated, '') DESC, v.session_id DESC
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

  invalidateAll(): void {
    const targetVersion = currentHomeIndexVersion();
    const nested = this.db.isTransaction;
    if (!nested) this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(`INSERT INTO home_cache_state(id,version,revision) VALUES(1,?,1)
          ON CONFLICT(id) DO UPDATE SET version=excluded.version,revision=revision+1`)
        .run(targetVersion);
      const dshUnion = this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dsh_sources'")
        .get()
        ? " UNION SELECT session_id,1 FROM dsh_sources WHERE status <> 'cleaned'"
        : '';
      const agentUnion = this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agent_sources'")
        .get()
        ? " UNION SELECT session_id,1 FROM agent_sources WHERE status <> 'cleaned'"
        : '';
      this.db.exec(`INSERT OR IGNORE INTO home_session_versions(session_id,revision)
        SELECT session_id,1 FROM records WHERE session_id IS NOT NULL GROUP BY session_id
        UNION SELECT session_id,1 FROM pi_sources${dshUnion}${agentUnion};
        INSERT INTO home_cache_dirty(session_id,revision)
        SELECT v.session_id,1 FROM home_session_versions v
        LEFT JOIN (
          SELECT session_id, MAX(updated) AS latest_updated
          FROM home_session_rows GROUP BY session_id
        ) r ON r.session_id = v.session_id
        ORDER BY COALESCE(r.latest_updated, '') DESC, v.session_id DESC
        ON CONFLICT(session_id) DO UPDATE SET revision=revision+1;`);
      if (!nested) this.db.exec('COMMIT');
    } catch (error) {
      if (!nested && this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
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
          .prepare(`SELECT d.rowid,d.session_id,d.revision,d.resolve_title,COALESCE(v.revision,0) AS version
          FROM home_cache_dirty d
          LEFT JOIN home_session_versions v ON v.session_id=d.session_id
          WHERE d.rowid>? AND d.rowid<=? ORDER BY d.rowid LIMIT ?`)
          .all(this.sweep.after, this.sweep.through, limit)
      : [];
    if (!dirty.length) {
      this.sweep = undefined;
      dirty = this.db
        .prepare(`SELECT d.rowid,d.session_id,d.revision,d.resolve_title,COALESCE(v.revision,0) AS version
        FROM home_cache_dirty d
        LEFT JOIN home_session_versions v ON v.session_id=d.session_id
        ORDER BY d.resolve_title DESC,d.rowid LIMIT ?`)
        .all(limit);
    }
    const insert = this.db.prepare(`INSERT INTO home_session_rows
      (key,session_id,source_id,cwd,updated,requests,tokens,amount,model,summary,generated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    let attempted = 0;
    try {
      for (const item of dirty) {
        attempted = Number(item.rowid);
        const session = String(item.session_id);
        const rows = this.load(session, item.resolve_title === 1);
        const nested = this.db.isTransaction;
        if (nested) this.db.exec('SAVEPOINT home_refresh');
        else this.db.exec('BEGIN IMMEDIATE');
        try {
          const currentDirty = this.db
            .prepare('SELECT revision FROM home_cache_dirty WHERE session_id=?')
            .get(session) as { revision?: number } | undefined;
          const currentVersion = this.db
            .prepare('SELECT revision FROM home_session_versions WHERE session_id=?')
            .get(session) as { revision?: number } | undefined;
          if (
            !currentDirty ||
            Number(currentDirty.revision) !== Number(item.revision) ||
            Number(currentVersion?.revision ?? 0) !== Number(item.version)
          ) {
            if (currentDirty) {
              this.db
                .prepare(`UPDATE home_cache_dirty
                  SET rowid=(SELECT MAX(rowid)+1 FROM home_cache_dirty) WHERE session_id=?`)
                .run(session);
            }
            if (nested) this.db.exec('RELEASE home_refresh');
            else this.db.exec('COMMIT');
            continue;
          }
          this.db.prepare('DELETE FROM home_session_rows WHERE session_id=?').run(session);
          for (const row of rows) {
            const cwd = typeof row.cwd === 'string' && row.cwd.trim() ? row.cwd.trim() : null;
            insert.run(
              homeRowStorageKey(row),
              row.sessionId,
              row.sourceId,
              cwd,
              row.updated,
              row.requests,
              row.tokens,
              row.cost.covered ? row.cost.amount : null,
              row.model,
              JSON.stringify(row),
              new Date().toISOString(),
            );
          }
          const cleared = this.db
            .prepare('DELETE FROM home_cache_dirty WHERE session_id=? AND revision=?')
            .run(session, Number(item.revision));
          // Keep a newer revision pending at the end of the queue so other sessions get a turn.
          if (cleared.changes === 0)
            this.db
              .prepare(`UPDATE home_cache_dirty
                SET rowid=(SELECT MAX(rowid)+1 FROM home_cache_dirty) WHERE session_id=?`)
              .run(session);
          if (nested) this.db.exec('RELEASE home_refresh');
          else this.db.exec('COMMIT');
        } catch (error) {
          // SQLite may already have rolled back the whole transaction, including this savepoint.
          if (this.db.isTransaction) {
            if (nested) this.db.exec('ROLLBACK TO home_refresh; RELEASE home_refresh');
            else this.db.exec('ROLLBACK');
          }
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

  refreshSessions(sessions: string[]): void {
    const unique = [...new Set(sessions.filter(Boolean))];
    if (!unique.length) return;
    const insert = this.db.prepare(`INSERT INTO home_session_rows
      (key,session_id,source_id,cwd,updated,requests,tokens,amount,model,summary,generated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    const bumpVersion = this.db.prepare(
      `INSERT INTO home_session_versions(session_id,revision) VALUES(?,1)
      ON CONFLICT(session_id) DO UPDATE SET revision=revision+1`,
    );
    const run = () => {
      for (const session of unique) {
        const rows = this.load(session, false);
        this.db.prepare('DELETE FROM home_session_rows WHERE session_id=?').run(session);
        for (const row of rows) {
          const cwd = typeof row.cwd === 'string' && row.cwd.trim() ? row.cwd.trim() : null;
          insert.run(
            homeRowStorageKey(row),
            row.sessionId,
            row.sourceId,
            cwd,
            row.updated,
            row.requests,
            row.tokens,
            row.cost.covered ? row.cost.amount : null,
            row.model,
            JSON.stringify(row),
            new Date().toISOString(),
          );
        }
        this.db.prepare('DELETE FROM home_cache_dirty WHERE session_id=?').run(session);
        bumpVersion.run(session);
      }
    };
    if (this.db.isTransaction) {
      run();
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  matchingSelectableTargets(
    query = '',
    view: HomeSessionView = 'active',
    cwd = '',
    kind: HomeSessionDeleteKind = 'all',
    model = '',
    provider = '',
    deleteFilter: HomeSessionDeleteFilter = '',
    agent: HomeSessionAgentFilter = '',
    env: HomeSessionEnvFilter = '',
  ): Array<{ key: string; sessionId: string; sourceId: string | null }> {
    const needle = query.trim();
    const workspace = cwd.trim();
    const modelFilter = model.trim();
    const providerFilter = provider.trim();
    const agentFilter: HomeSessionAgentFilter = isHomeSessionAgentFilter(agent) ? agent : '';
    const envFilter: HomeSessionEnvFilter = isHomeSessionEnvFilter(env) ? env : '';
    const hostEnv = getCachedHostEnvironment();
    const filter =
      view === 'trash'
        ? "json_extract(summary, '$.loomDeleted') = 1"
        : "COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1";
    const cwdClause = !workspace
      ? ''
      : workspace === noWorkspaceFilter
        ? ' AND cwd IS NULL'
        : ' AND cwd = ?';
    const cwdParams = workspace && workspace !== noWorkspaceFilter ? [workspace] : [];
    const matchesKind = (parsed: HomeSessionRow): boolean => {
      if (kind === 'all') return true;
      if (view === 'trash') {
        return kind === 'pi' ? parsed.trashKind === 'pi' : parsed.trashKind !== 'pi';
      }
      return kind === 'pi'
        ? parsed.source?.status === 'available'
        : parsed.source?.status !== 'available';
    };
    if (deleteFilter === 'duplicates_older' && view === 'active') {
      const groupMap = new Map<string, HomeSessionRow[]>();
      const statement = this.db.prepare(
        `SELECT summary FROM home_session_rows WHERE ${filter}${cwdClause}`,
      );
      for (const row of statement.iterate(...cwdParams)) {
        const parsed = JSON.parse(String(row.summary)) as HomeSessionRow;
        if (needle && !matchesSessionTitle(homeRowTitle(parsed), needle)) continue;
        if (agentFilter && homeRowAgent(parsed) !== agentFilter) continue;
        if (envFilter && inferSessionEnvironment(parsed, hostEnv)?.env !== envFilter) continue;
        if (
          (modelFilter || providerFilter) &&
          !matchesModelFilter(parsed, modelFilter, providerFilter)
        )
          continue;
        const dup = duplicateTitleKey(parsed);
        if (!dup) continue;
        let list = groupMap.get(dup.key);
        if (!list) {
          list = [];
          groupMap.set(dup.key, list);
        }
        list.push(parsed);
      }
      const targets: Array<{ key: string; sessionId: string; sourceId: string | null }> = [];
      for (const rows of groupMap.values()) {
        if (rows.length < 2) continue;
        rows.sort(
          (a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.key.localeCompare(b.key),
        );
        for (const older of rows.slice(1)) {
          if (!matchesKind(older)) continue;
          targets.push({
            key: older.key,
            sessionId: older.sessionId,
            sourceId: older.sourceId,
          });
        }
      }
      return targets;
    }
    const rowQuickMatcher =
      view === 'active' && deleteFilter !== '' && deleteFilter !== 'duplicates_older'
        ? createRowQuickFilterMatcher(deleteFilter)
        : null;
    const targets: Array<{ key: string; sessionId: string; sourceId: string | null }> = [];
    const kindClause =
      kind === 'all'
        ? ''
        : view === 'trash'
          ? kind === 'pi'
            ? " AND json_extract(summary, '$.trashKind') = 'pi'"
            : " AND COALESCE(json_extract(summary, '$.trashKind'), '') <> 'pi'"
          : kind === 'pi'
            ? " AND json_extract(summary, '$.source.status') = 'available'"
            : " AND COALESCE(json_extract(summary, '$.source.status'), '') <> 'available'";
    const statement = this.db.prepare(
      `SELECT key, session_id, source_id, cwd, summary FROM home_session_rows WHERE ${filter}${cwdClause}${kindClause}`,
    );
    for (const row of statement.iterate(...cwdParams)) {
      if (needle || modelFilter || providerFilter || rowQuickMatcher || agentFilter || envFilter) {
        const parsed = JSON.parse(String(row.summary)) as HomeSessionRow;
        if (needle && !matchesSessionTitle(homeRowTitle(parsed), needle)) continue;
        if (agentFilter && homeRowAgent(parsed) !== agentFilter) continue;
        if (envFilter) {
          const rowCwd =
            row.cwd !== null
              ? String(row.cwd)
              : typeof parsed.cwd === 'string' && parsed.cwd.trim()
                ? parsed.cwd.trim()
                : null;
          const withCwd =
            parsed.cwd === undefined && rowCwd !== null ? { ...parsed, cwd: rowCwd } : parsed;
          if (inferSessionEnvironment(withCwd, hostEnv)?.env !== envFilter) continue;
        }
        if (
          (modelFilter || providerFilter) &&
          !matchesModelFilter(parsed, modelFilter, providerFilter)
        )
          continue;
        if (rowQuickMatcher) {
          const rowCwd =
            row.cwd !== null
              ? String(row.cwd)
              : typeof parsed.cwd === 'string' && parsed.cwd.trim()
                ? parsed.cwd.trim()
                : null;
          if (!rowQuickMatcher(parsed, rowCwd).matched) continue;
        }
      }
      targets.push({
        key: publicHomeRowKey(row.key),
        sessionId: String(row.session_id),
        sourceId: row.source_id === null ? null : String(row.source_id),
      });
    }
    return targets;
  }

  private availableAgentsForView(view: HomeSessionView): HomeSessionAgentKind[] {
    const filter =
      view === 'trash'
        ? "json_extract(summary, '$.loomDeleted') = 1"
        : "COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1";
    const knownAgentSqlList = KNOWN_AGENT_IDS.map((id) => `'${id}'`).join(',');
    const rows = this.db
      .prepare(
        `SELECT DISTINCT
          CASE
            WHEN json_extract(summary, '$.agentSource.agent') IN (${knownAgentSqlList})
              THEN json_extract(summary, '$.agentSource.agent')
            WHEN json_extract(summary, '$.client') IN (${knownAgentSqlList})
              THEN json_extract(summary, '$.client')
            WHEN json_extract(summary, '$.dshSource') IS NOT NULL
              OR (json_extract(summary, '$.dshFileArchived') IS NOT NULL AND json_extract(summary, '$.dshFileArchived') <> 0)
              OR json_extract(summary, '$.trashKind') = 'dsh'
              THEN 'dsh'
            WHEN json_extract(summary, '$.source') IS NOT NULL
              OR (json_extract(summary, '$.sourceId') IS NOT NULL AND json_extract(summary, '$.sourceId') <> '')
              OR (json_extract(summary, '$.piCapture') IS NOT NULL AND json_extract(summary, '$.piCapture') <> 0)
              OR json_extract(summary, '$.trashKind') = 'pi'
              THEN 'pi'
            ELSE 'proxy'
          END AS agent
        FROM home_session_rows
        WHERE ${filter}`,
      )
      .all() as Array<{ agent?: unknown }>;
    const found: HomeSessionAgentKind[] = [];
    for (const row of rows) {
      if (isHomeSessionAgentFilter(row.agent) && row.agent !== '') {
        found.push(row.agent);
      }
    }
    found.sort(
      (a, b) =>
        (HOME_AGENT_ORDER_INDEX.get(a) ?? Number.MAX_SAFE_INTEGER) -
        (HOME_AGENT_ORDER_INDEX.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
    return found;
  }

  private availableEnvsForView(
    view: HomeSessionView,
    hostEnv: ReturnType<typeof getCachedHostEnvironment>,
  ): {
    availableEnvs: SessionEnvironmentKind[];
    availableAgentEnvs: Partial<Record<HomeSessionAgentKind, SessionEnvironmentKind[]>>;
  } {
    const filter =
      view === 'trash'
        ? "json_extract(summary, '$.loomDeleted') = 1"
        : "COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1";
    const knownAgentSqlList = KNOWN_AGENT_IDS.map((id) => `'${id}'`).join(',');
    const rows = this.db
      .prepare(
        `SELECT DISTINCT
          CASE
            WHEN json_extract(summary, '$.agentSource.agent') IN (${knownAgentSqlList})
              THEN json_extract(summary, '$.agentSource.agent')
            WHEN json_extract(summary, '$.client') IN (${knownAgentSqlList})
              THEN json_extract(summary, '$.client')
            WHEN json_extract(summary, '$.dshSource') IS NOT NULL
              OR (json_extract(summary, '$.dshFileArchived') IS NOT NULL AND json_extract(summary, '$.dshFileArchived') <> 0)
              OR json_extract(summary, '$.trashKind') = 'dsh'
              THEN 'dsh'
            WHEN json_extract(summary, '$.source') IS NOT NULL
              OR (json_extract(summary, '$.sourceId') IS NOT NULL AND json_extract(summary, '$.sourceId') <> '')
              OR (json_extract(summary, '$.piCapture') IS NOT NULL AND json_extract(summary, '$.piCapture') <> 0)
              OR json_extract(summary, '$.trashKind') = 'pi'
              THEN 'pi'
            ELSE 'proxy'
          END AS agent,
          cwd,
          json_extract(summary, '$.agentSource.root') AS agent_root,
          json_extract(summary, '$.dshSource.root') AS dsh_root,
          json_extract(summary, '$.source.root') AS source_root,
          json_extract(summary, '$.source.cwd') AS source_cwd
        FROM home_session_rows
        WHERE ${filter}`,
      )
      .all() as Array<{
      agent?: unknown;
      cwd?: unknown;
      agent_root?: unknown;
      dsh_root?: unknown;
      source_root?: unknown;
      source_cwd?: unknown;
    }>;
    let hasWindows = false;
    let hasWsl = false;
    const perAgent = new Map<HomeSessionAgentKind, Set<SessionEnvironmentKind>>();
    for (const row of rows) {
      const info = inferSessionEnvironment(
        {
          cwd: typeof row.cwd === 'string' ? row.cwd : null,
          ...(typeof row.agent_root === 'string' ? { agentSource: { root: row.agent_root } } : {}),
          ...(typeof row.dsh_root === 'string' ? { dshSource: { root: row.dsh_root } } : {}),
          ...(typeof row.source_root === 'string' || typeof row.source_cwd === 'string'
            ? {
                source: {
                  ...(typeof row.source_root === 'string' ? { root: row.source_root } : {}),
                  ...(typeof row.source_cwd === 'string' ? { cwd: row.source_cwd } : {}),
                },
              }
            : {}),
        },
        hostEnv,
      );
      if (!info) continue;
      if (info.env === 'windows') hasWindows = true;
      else if (info.env === 'wsl') hasWsl = true;
      if (isHomeSessionAgentFilter(row.agent) && row.agent !== '') {
        let set = perAgent.get(row.agent);
        if (!set) {
          set = new Set<SessionEnvironmentKind>();
          perAgent.set(row.agent, set);
        }
        set.add(info.env);
      }
    }
    const availableEnvs: SessionEnvironmentKind[] = [];
    if (hasWindows) availableEnvs.push('windows');
    if (hasWsl) availableEnvs.push('wsl');
    const availableAgentEnvs: Partial<Record<HomeSessionAgentKind, SessionEnvironmentKind[]>> = {};
    for (const [agentKind, set] of perAgent) {
      const list: SessionEnvironmentKind[] = [];
      if (set.has('windows')) list.push('windows');
      if (set.has('wsl')) list.push('wsl');
      if (list.length > 0) availableAgentEnvs[agentKind] = list;
    }
    return { availableEnvs, availableAgentEnvs };
  }

  page(
    page: number,
    limit: number,
    sort: HomeSessionSort,
    direction: HomeSortDirection,
    query = '',
    view: HomeSessionView = 'active',
    cwd = '',
    model = '',
    provider = '',
    quickFilter: HomeSessionQuickFilter = '',
    agent: HomeSessionAgentFilter = '',
    env: HomeSessionEnvFilter = '',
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
      query.trim().length > 200 ||
      (view !== 'active' && view !== 'trash') ||
      typeof cwd !== 'string' ||
      cwd.trim().length > 1000 ||
      typeof model !== 'string' ||
      model.trim().length > 200 ||
      typeof provider !== 'string' ||
      provider.trim().length > 200 ||
      !isHomeSessionQuickFilter(quickFilter) ||
      !isHomeSessionAgentFilter(agent) ||
      !isHomeSessionEnvFilter(env)
    )
      throw new Error('Invalid home page');
    const column = fields[sort];
    const needle = query.trim();
    const workspace = cwd.trim();
    const modelFilter = model.trim();
    const providerFilter = provider.trim();
    const agentFilter: HomeSessionAgentFilter = agent;
    const envFilter: HomeSessionEnvFilter = env;
    const hostEnv = getCachedHostEnvironment();
    const duplicateMode = quickFilter === 'duplicates' && view === 'active';
    const rowQuickFilter =
      view === 'active' && quickFilter !== '' && quickFilter !== 'duplicates' ? quickFilter : '';
    const rowQuickMatcher = rowQuickFilter ? createRowQuickFilterMatcher(rowQuickFilter) : null;
    const matchesWorkspace = (value: string | null): boolean => {
      if (!workspace) return true;
      if (workspace === noWorkspaceFilter) return value === null;
      return value === workspace;
    };
    const read = () => {
      const pending = Number(
        this.db.prepare('SELECT COUNT(*) AS n FROM home_cache_dirty').get()?.n ?? 0,
      );
      const globalPiCounts = this.db
        .prepare(
          `SELECT
            COALESCE(SUM(CASE WHEN COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1 AND json_extract(summary, '$.source.status') = 'available' THEN 1 ELSE 0 END), 0) AS active_pi_total,
            COALESCE(SUM(CASE WHEN json_extract(summary, '$.loomDeleted') = 1 AND json_extract(summary, '$.trashKind') = 'pi' THEN 1 ELSE 0 END), 0) AS trash_pi_total
          FROM home_session_rows`,
        )
        .get() as { active_pi_total?: number; trash_pi_total?: number } | undefined;
      const globalActivePiTotal = Number(globalPiCounts?.active_pi_total ?? 0);
      const globalTrashPiTotal = Number(globalPiCounts?.trash_pi_total ?? 0);
      const availableAgents = this.availableAgentsForView(view);
      const { availableEnvs, availableAgentEnvs } = this.availableEnvsForView(view, hostEnv);
      if (duplicateMode) {
        let activeTotal = 0;
        let trashTotal = 0;
        let generatedAt: string | null = null;
        const unresolvedTitleSessions: string[] = [];
        const workspaceBuckets = new Map<
          string | null,
          { count: number; updated: string | null }
        >();
        const groupMap = new Map<
          string,
          {
            groupKey: string;
            title: string;
            totalRequests: number;
            totalTokens: number;
            totalCost: number;
            costCovered: number;
            latestUpdated: string | null;
            rows: HomeSessionRow[];
          }
        >();
        const statement = this.db.prepare(`SELECT summary,cwd,generated_at FROM home_session_rows
          ORDER BY (${column} IS NULL), ${column} ${direction}, updated DESC, key`);
        for (const row of statement.iterate()) {
          const parsed = JSON.parse(String(row.summary)) as HomeSessionRow;
          if (needle && !matchesSessionTitle(homeRowTitle(parsed), needle)) continue;
          if (agentFilter && homeRowAgent(parsed) !== agentFilter) continue;
          if (
            (modelFilter || providerFilter) &&
            !matchesModelFilter(parsed, modelFilter, providerFilter)
          )
            continue;
          const rowCwd =
            row.cwd !== null
              ? String(row.cwd)
              : typeof parsed.cwd === 'string' && parsed.cwd.trim()
                ? parsed.cwd.trim()
                : null;
          const withCwd =
            parsed.cwd === undefined && rowCwd !== null ? { ...parsed, cwd: rowCwd } : parsed;
          const annotated = annotateHomeRowEnvironment(withCwd, hostEnv);
          if (envFilter && annotated.env !== envFilter) continue;
          const isTrashed = parsed.loomDeleted === true;
          if (!isTrashed) {
            const existing = workspaceBuckets.get(rowCwd);
            if (existing) {
              existing.count++;
              if (parsed.updated && (!existing.updated || parsed.updated > existing.updated)) {
                existing.updated = parsed.updated;
              }
            } else {
              workspaceBuckets.set(rowCwd, { count: 1, updated: parsed.updated ?? null });
            }
          }
          if (!matchesWorkspace(rowCwd)) continue;
          if (isTrashed) {
            trashTotal++;
            continue;
          }
          activeTotal++;
          const normalizedRow = annotated;
          if (
            normalizedRow.titleNeedsContext &&
            !normalizedRow.titleResolved &&
            unresolvedTitleSessions.length < 40
          ) {
            unresolvedTitleSessions.push(normalizedRow.sessionId);
          }
          const dup = duplicateTitleKey(normalizedRow);
          if (!dup) continue;
          let group = groupMap.get(dup.key);
          if (!group) {
            group = {
              groupKey: dup.key,
              title: dup.title,
              totalRequests: 0,
              totalTokens: 0,
              totalCost: 0,
              costCovered: 0,
              latestUpdated: null,
              rows: [],
            };
            groupMap.set(dup.key, group);
          }
          group.rows.push(normalizedRow);
          group.totalRequests += normalizedRow.requests;
          group.totalTokens += normalizedRow.tokens ?? 0;
          if (normalizedRow.cost.covered > 0) {
            group.totalCost += normalizedRow.cost.amount;
            group.costCovered += normalizedRow.cost.covered;
          }
          if (
            normalizedRow.updated &&
            (!group.latestUpdated || normalizedRow.updated > group.latestUpdated)
          ) {
            group.latestUpdated = normalizedRow.updated;
          }
          const at = String(row.generated_at);
          if (generatedAt === null || at < generatedAt) generatedAt = at;
        }
        const dirSign = direction === 'asc' ? 1 : -1;
        const allGroups: HomeDuplicateGroup[] = [...groupMap.values()]
          .filter((group) => group.rows.length >= 2)
          .map((group) => {
            group.rows.sort(
              (a, b) =>
                (b.updated ?? '').localeCompare(a.updated ?? '') || a.key.localeCompare(b.key),
            );
            return { ...group, count: group.rows.length };
          })
          .sort((a, b) => {
            let cmp = 0;
            if (sort === 'requests') cmp = a.totalRequests - b.totalRequests;
            else if (sort === 'tokens') cmp = a.totalTokens - b.totalTokens;
            else if (sort === 'cost') cmp = a.totalCost - b.totalCost;
            else if (sort === 'model')
              cmp = (a.rows[0]?.model ?? '').localeCompare(b.rows[0]?.model ?? '');
            else cmp = (a.latestUpdated ?? '').localeCompare(b.latestUpdated ?? '');
            if (cmp !== 0) return cmp * dirSign;
            if (a.count !== b.count) return b.count - a.count;
            if ((a.latestUpdated ?? '') !== (b.latestUpdated ?? ''))
              return (b.latestUpdated ?? '').localeCompare(a.latestUpdated ?? '');
            return a.groupKey.localeCompare(b.groupKey);
          });
        const duplicateSessionTotal = allGroups.reduce((sum, g) => sum + g.count, 0);
        const selectablePiTotal = allGroups.reduce(
          (sum, g) => sum + g.rows.filter((r) => r.source?.status === 'available').length,
          0,
        );
        const selectableDshTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows.filter(
              (r) => r.dshSource?.status === 'available' && r.dshSource?.backend === 'jsonl',
            ).length,
          0,
        );
        const selectableHermesTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows.filter(
              (r) => r.agentSource?.agent === 'hermes' && r.agentSource?.status === 'available',
            ).length,
          0,
        );
        const selectableOpenCodeTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows.filter(
              (r) => r.agentSource?.agent === 'opencode' && r.agentSource?.status === 'available',
            ).length,
          0,
        );
        const selectableCodexTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows.filter(
              (r) => r.agentSource?.agent === 'codex' && r.agentSource?.status === 'available',
            ).length,
          0,
        );
        const selectableOpenClawTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows.filter(
              (r) => r.agentSource?.agent === 'openclaw' && r.agentSource?.status === 'available',
            ).length,
          0,
        );
        const selectableAntigravityTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows.filter(
              (r) =>
                r.agentSource?.agent === 'antigravity' && r.agentSource?.status === 'available',
            ).length,
          0,
        );
        const selectableLoomTotal = Math.max(0, duplicateSessionTotal - selectablePiTotal);
        const olderDuplicateTotal = Math.max(0, duplicateSessionTotal - allGroups.length);
        const olderDuplicatePiTotal = allGroups.reduce(
          (sum, g) => sum + g.rows.slice(1).filter((r) => r.source?.status === 'available').length,
          0,
        );
        const olderDuplicateDshTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows
              .slice(1)
              .filter(
                (r) => r.dshSource?.status === 'available' && r.dshSource?.backend === 'jsonl',
              ).length,
          0,
        );
        const olderDuplicateHermesTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows
              .slice(1)
              .filter(
                (r) => r.agentSource?.agent === 'hermes' && r.agentSource?.status === 'available',
              ).length,
          0,
        );
        const olderDuplicateOpenCodeTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows
              .slice(1)
              .filter(
                (r) => r.agentSource?.agent === 'opencode' && r.agentSource?.status === 'available',
              ).length,
          0,
        );
        const olderDuplicateCodexTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows
              .slice(1)
              .filter(
                (r) => r.agentSource?.agent === 'codex' && r.agentSource?.status === 'available',
              ).length,
          0,
        );
        const olderDuplicateOpenClawTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows
              .slice(1)
              .filter(
                (r) => r.agentSource?.agent === 'openclaw' && r.agentSource?.status === 'available',
              ).length,
          0,
        );
        const olderDuplicateAntigravityTotal = allGroups.reduce(
          (sum, g) =>
            sum +
            g.rows
              .slice(1)
              .filter(
                (r) =>
                  r.agentSource?.agent === 'antigravity' && r.agentSource?.status === 'available',
              ).length,
          0,
        );
        const olderDuplicateLoomTotal = Math.max(0, olderDuplicateTotal - olderDuplicatePiTotal);
        const olderDuplicatePiOnlyGroups = allGroups.filter(
          (g) =>
            g.rows.length >= 2 && g.rows.slice(1).every((r) => r.source?.status === 'available'),
        );
        const olderDuplicateLoomOnlyGroups = allGroups.filter(
          (g) =>
            g.rows.length >= 2 && g.rows.slice(1).every((r) => r.source?.status !== 'available'),
        );
        const olderDuplicatePiOnlyGroupTotal = olderDuplicatePiOnlyGroups.length;
        const olderDuplicatePiOnlyNewestPiTotal = olderDuplicatePiOnlyGroups.filter(
          (g) => g.rows[0]?.source?.status === 'available',
        ).length;
        const olderDuplicateLoomOnlyGroupTotal = olderDuplicateLoomOnlyGroups.length;
        const olderDuplicateLoomOnlyNewestPiTotal = olderDuplicateLoomOnlyGroups.filter(
          (g) => g.rows[0]?.source?.status === 'available',
        ).length;
        const pagedGroups = allGroups.slice(page * limit, (page + 1) * limit);
        const workspaces: HomeWorkspaceSummary[] = [...workspaceBuckets.entries()]
          .map(([bucketCwd, bucket]) => ({
            cwd: bucketCwd,
            count: bucket.count,
            updated: bucket.updated,
          }))
          .sort((a, b) => {
            if ((a.cwd === null) !== (b.cwd === null)) return a.cwd === null ? 1 : -1;
            if ((a.updated ?? '') !== (b.updated ?? '')) {
              return (b.updated ?? '').localeCompare(a.updated ?? '');
            }
            if (a.count !== b.count) return b.count - a.count;
            return (a.cwd ?? '').localeCompare(b.cwd ?? '');
          });
        return {
          total: allGroups.length,
          activeTotal,
          trashTotal,
          activePiTotal: globalActivePiTotal,
          trashPiTotal: globalTrashPiTotal,
          selectableTotal: duplicateSessionTotal,
          selectablePiTotal,
          selectableDshTotal,
          selectableHermesTotal,
          selectableOpenCodeTotal,
          selectableCodexTotal,
          selectableOpenClawTotal,
          selectableAntigravityTotal,
          selectableLoomTotal,
          duplicateGroupTotal: allGroups.length,
          duplicateSessionTotal,
          olderDuplicateTotal,
          olderDuplicatePiTotal,
          olderDuplicateDshTotal,
          olderDuplicateHermesTotal,
          olderDuplicateOpenCodeTotal,
          olderDuplicateCodexTotal,
          olderDuplicateOpenClawTotal,
          olderDuplicateAntigravityTotal,
          olderDuplicateLoomTotal,
          olderDuplicatePiOnlyGroupTotal,
          olderDuplicatePiOnlyNewestPiTotal,
          olderDuplicateLoomOnlyGroupTotal,
          olderDuplicateLoomOnlyNewestPiTotal,
          unresolvedTitleSessions,
          groups: pagedGroups,
          workspaces,
          availableAgents,
          availableEnvs,
          availableAgentEnvs,
          hostEnv: hostEnv.kind,
          rows: pagedGroups.flatMap((group) => group.rows),
          generatedAt,
          revision: this.revision(),
          stale: pending > 0,
          pending,
        };
      }
      if (
        !needle &&
        !modelFilter &&
        !providerFilter &&
        !rowQuickMatcher &&
        !agentFilter &&
        !envFilter
      ) {
        const filter =
          view === 'trash'
            ? "json_extract(summary, '$.loomDeleted') = 1"
            : "COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1";
        const cwdClause = !workspace
          ? ''
          : workspace === noWorkspaceFilter
            ? ' AND cwd IS NULL'
            : ' AND cwd = ?';
        const cwdParams = workspace && workspace !== noWorkspaceFilter ? [workspace] : [];
        const rows = this.db
          .prepare(`SELECT summary,cwd,generated_at FROM home_session_rows
        WHERE ${filter}${cwdClause}
        ORDER BY (${column} IS NULL), ${column} ${direction}, updated DESC, key LIMIT ? OFFSET ?`)
          .all(...cwdParams, limit, page * limit);
        const counts = this.db
          .prepare(
            `SELECT
              COALESCE(SUM(CASE WHEN COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1 THEN 1 ELSE 0 END), 0) AS active_total,
              COALESCE(SUM(CASE WHEN COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1 AND json_extract(summary, '$.source.status') = 'available' THEN 1 ELSE 0 END), 0) AS active_pi_total,
              COALESCE(SUM(CASE WHEN COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1 AND json_extract(summary, '$.dshSource.status') = 'available' AND json_extract(summary, '$.dshSource.backend') = 'jsonl' THEN 1 ELSE 0 END), 0) AS active_dsh_total,
              COALESCE(SUM(CASE WHEN COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1 AND json_extract(summary, '$.agentSource.agent') = 'hermes' AND json_extract(summary, '$.agentSource.status') = 'available' THEN 1 ELSE 0 END), 0) AS active_hermes_total,
              COALESCE(SUM(CASE WHEN COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1 AND json_extract(summary, '$.agentSource.agent') = 'opencode' AND json_extract(summary, '$.agentSource.status') = 'available' THEN 1 ELSE 0 END), 0) AS active_opencode_total,
              COALESCE(SUM(CASE WHEN COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1 AND json_extract(summary, '$.agentSource.agent') = 'codex' AND json_extract(summary, '$.agentSource.status') = 'available' THEN 1 ELSE 0 END), 0) AS active_codex_total,
              COALESCE(SUM(CASE WHEN COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1 AND json_extract(summary, '$.agentSource.agent') = 'openclaw' AND json_extract(summary, '$.agentSource.status') = 'available' THEN 1 ELSE 0 END), 0) AS active_openclaw_total,
              COALESCE(SUM(CASE WHEN COALESCE(json_extract(summary, '$.loomDeleted'), 0) <> 1 AND json_extract(summary, '$.agentSource.agent') = 'antigravity' AND json_extract(summary, '$.agentSource.status') = 'available' THEN 1 ELSE 0 END), 0) AS active_antigravity_total,
              COALESCE(SUM(CASE WHEN json_extract(summary, '$.loomDeleted') = 1 THEN 1 ELSE 0 END), 0) AS trash_total,
              COALESCE(SUM(CASE WHEN json_extract(summary, '$.loomDeleted') = 1 AND json_extract(summary, '$.trashKind') = 'pi' THEN 1 ELSE 0 END), 0) AS trash_pi_total,
              COALESCE(SUM(CASE WHEN json_extract(summary, '$.loomDeleted') = 1 AND json_extract(summary, '$.trashKind') = 'dsh' THEN 1 ELSE 0 END), 0) AS trash_dsh_total,
              COALESCE(SUM(CASE WHEN json_extract(summary, '$.loomDeleted') = 1 AND json_extract(summary, '$.trashKind') = 'agent' AND (json_extract(summary, '$.agentSource.agent') = 'hermes' OR json_extract(summary, '$.client') = 'hermes') THEN 1 ELSE 0 END), 0) AS trash_hermes_total,
              COALESCE(SUM(CASE WHEN json_extract(summary, '$.loomDeleted') = 1 AND json_extract(summary, '$.trashKind') = 'agent' AND (json_extract(summary, '$.agentSource.agent') = 'opencode' OR json_extract(summary, '$.client') = 'opencode') THEN 1 ELSE 0 END), 0) AS trash_opencode_total,
              COALESCE(SUM(CASE WHEN json_extract(summary, '$.loomDeleted') = 1 AND json_extract(summary, '$.trashKind') = 'agent' AND (json_extract(summary, '$.agentSource.agent') = 'codex' OR json_extract(summary, '$.client') = 'codex') THEN 1 ELSE 0 END), 0) AS trash_codex_total,
              COALESCE(SUM(CASE WHEN json_extract(summary, '$.loomDeleted') = 1 AND json_extract(summary, '$.trashKind') = 'agent' AND (json_extract(summary, '$.agentSource.agent') = 'openclaw' OR json_extract(summary, '$.client') = 'openclaw') THEN 1 ELSE 0 END), 0) AS trash_openclaw_total,
              COALESCE(SUM(CASE WHEN json_extract(summary, '$.loomDeleted') = 1 AND json_extract(summary, '$.trashKind') = 'agent' AND (json_extract(summary, '$.agentSource.agent') = 'antigravity' OR json_extract(summary, '$.client') = 'antigravity') THEN 1 ELSE 0 END), 0) AS trash_antigravity_total
            FROM home_session_rows
            WHERE 1=1${cwdClause}`,
          )
          .get(...cwdParams) as
          | {
              active_total?: number;
              active_pi_total?: number;
              active_dsh_total?: number;
              active_hermes_total?: number;
              active_opencode_total?: number;
              active_codex_total?: number;
              active_openclaw_total?: number;
              active_antigravity_total?: number;
              trash_total?: number;
              trash_pi_total?: number;
              trash_dsh_total?: number;
              trash_hermes_total?: number;
              trash_opencode_total?: number;
              trash_codex_total?: number;
              trash_openclaw_total?: number;
              trash_antigravity_total?: number;
            }
          | undefined;
        const workspaces = this.db
          .prepare(
            `SELECT cwd, COUNT(*) AS n, MAX(updated) AS latest
            FROM home_session_rows
            WHERE ${filter}
            GROUP BY cwd
            ORDER BY (cwd IS NULL), MAX(updated) DESC, COUNT(*) DESC, cwd ASC`,
          )
          .all()
          .map(
            (row): HomeWorkspaceSummary => ({
              cwd: row.cwd === null ? null : String(row.cwd),
              count: Number(row.n ?? 0),
              updated: row.latest === null ? null : String(row.latest),
            }),
          );
        const activeTotal = Number(counts?.active_total ?? 0);
        const activePiTotal = Number(counts?.active_pi_total ?? 0);
        const activeDshTotal = Number(counts?.active_dsh_total ?? 0);
        const activeHermesTotal = Number(counts?.active_hermes_total ?? 0);
        const activeOpenCodeTotal = Number(counts?.active_opencode_total ?? 0);
        const activeCodexTotal = Number(counts?.active_codex_total ?? 0);
        const activeOpenClawTotal = Number(counts?.active_openclaw_total ?? 0);
        const activeAntigravityTotal = Number(counts?.active_antigravity_total ?? 0);
        const trashTotal = Number(counts?.trash_total ?? 0);
        const trashPiTotal = Number(counts?.trash_pi_total ?? 0);
        const trashDshTotal = Number(counts?.trash_dsh_total ?? 0);
        const trashHermesTotal = Number(counts?.trash_hermes_total ?? 0);
        const trashOpenCodeTotal = Number(counts?.trash_opencode_total ?? 0);
        const trashCodexTotal = Number(counts?.trash_codex_total ?? 0);
        const trashOpenClawTotal = Number(counts?.trash_openclaw_total ?? 0);
        const trashAntigravityTotal = Number(counts?.trash_antigravity_total ?? 0);
        const selectableTotal = view === 'trash' ? trashTotal : activeTotal;
        const selectablePiTotal = view === 'trash' ? trashPiTotal : activePiTotal;
        const selectableDshTotal = view === 'trash' ? trashDshTotal : activeDshTotal;
        const selectableHermesTotal = view === 'trash' ? trashHermesTotal : activeHermesTotal;
        const selectableOpenCodeTotal = view === 'trash' ? trashOpenCodeTotal : activeOpenCodeTotal;
        const selectableCodexTotal = view === 'trash' ? trashCodexTotal : activeCodexTotal;
        const selectableOpenClawTotal = view === 'trash' ? trashOpenClawTotal : activeOpenClawTotal;
        const selectableAntigravityTotal =
          view === 'trash' ? trashAntigravityTotal : activeAntigravityTotal;
        const selectableLoomTotal = Math.max(0, selectableTotal - selectablePiTotal);
        return {
          total: view === 'trash' ? trashTotal : activeTotal,
          activeTotal,
          trashTotal,
          activePiTotal: globalActivePiTotal,
          trashPiTotal: globalTrashPiTotal,
          selectableTotal,
          selectablePiTotal,
          selectableDshTotal,
          selectableHermesTotal,
          selectableOpenCodeTotal,
          selectableCodexTotal,
          selectableOpenClawTotal,
          selectableAntigravityTotal,
          selectableLoomTotal,
          workspaces,
          availableAgents,
          availableEnvs,
          availableAgentEnvs,
          hostEnv: hostEnv.kind,
          rows: rows.map((row) => {
            const parsed = JSON.parse(String(row.summary)) as HomeSessionRow;
            const withCwd =
              parsed.cwd === undefined && row.cwd !== null
                ? { ...parsed, cwd: String(row.cwd) }
                : parsed;
            return annotateHomeRowEnvironment(withCwd, hostEnv);
          }),
          generatedAt: rows.map((row) => String(row.generated_at)).sort()[0] ?? null,
          revision: this.revision(),
          stale: pending > 0,
          pending,
        };
      }
      const offset = page * limit;
      let activeTotal = 0;
      let activePiTotal = 0;
      let activeDshTotal = 0;
      let activeHermesTotal = 0;
      let activeOpenCodeTotal = 0;
      let activeCodexTotal = 0;
      let activeOpenClawTotal = 0;
      let activeAntigravityTotal = 0;
      let trashTotal = 0;
      let trashPiTotal = 0;
      let trashDshTotal = 0;
      let trashHermesTotal = 0;
      let trashOpenCodeTotal = 0;
      let trashCodexTotal = 0;
      let trashOpenClawTotal = 0;
      let trashAntigravityTotal = 0;
      let viewCount = 0;
      const matched: HomeSessionRow[] = [];
      const workspaceBuckets = new Map<string | null, { count: number; updated: string | null }>();
      let generatedAt: string | null = null;
      const statement = this.db.prepare(`SELECT summary,cwd,generated_at FROM home_session_rows
        ORDER BY (${column} IS NULL), ${column} ${direction}, updated DESC, key`);
      for (const row of statement.iterate()) {
        const parsed = JSON.parse(String(row.summary)) as HomeSessionRow;
        if (needle && !matchesSessionTitle(homeRowTitle(parsed), needle)) continue;
        if (agentFilter && homeRowAgent(parsed) !== agentFilter) continue;
        if (
          (modelFilter || providerFilter) &&
          !matchesModelFilter(parsed, modelFilter, providerFilter)
        )
          continue;
        const rowCwd =
          row.cwd !== null
            ? String(row.cwd)
            : typeof parsed.cwd === 'string' && parsed.cwd.trim()
              ? parsed.cwd.trim()
              : null;
        const withCwd =
          parsed.cwd === undefined && rowCwd !== null ? { ...parsed, cwd: rowCwd } : parsed;
        const annotated = annotateHomeRowEnvironment(withCwd, hostEnv);
        if (envFilter && annotated.env !== envFilter) continue;
        const isTrashed = parsed.loomDeleted === true;
        let rowPatch: Partial<HomeSessionRow> | undefined;
        if (rowQuickMatcher && !isTrashed) {
          const check = rowQuickMatcher(parsed, rowCwd);
          if (!check.matched) continue;
          rowPatch = check.patch;
        }
        if (view === 'trash' ? isTrashed : !isTrashed) {
          const existing = workspaceBuckets.get(rowCwd);
          if (existing) {
            existing.count++;
            if (parsed.updated && (!existing.updated || parsed.updated > existing.updated)) {
              existing.updated = parsed.updated;
            }
          } else {
            workspaceBuckets.set(rowCwd, { count: 1, updated: parsed.updated ?? null });
          }
        }
        if (!matchesWorkspace(rowCwd)) continue;
        if (isTrashed) {
          trashTotal++;
          if (parsed.trashKind === 'pi') trashPiTotal++;
          if (parsed.trashKind === 'dsh') trashDshTotal++;
          if (
            parsed.trashKind === 'agent' &&
            (parsed.agentSource?.agent === 'hermes' || parsed.client === 'hermes')
          )
            trashHermesTotal++;
          if (
            parsed.trashKind === 'agent' &&
            (parsed.agentSource?.agent === 'opencode' || parsed.client === 'opencode')
          )
            trashOpenCodeTotal++;
          if (
            parsed.trashKind === 'agent' &&
            (parsed.agentSource?.agent === 'codex' || parsed.client === 'codex')
          )
            trashCodexTotal++;
          if (
            parsed.trashKind === 'agent' &&
            (parsed.agentSource?.agent === 'openclaw' || parsed.client === 'openclaw')
          )
            trashOpenClawTotal++;
          if (
            parsed.trashKind === 'agent' &&
            (parsed.agentSource?.agent === 'antigravity' || parsed.client === 'antigravity')
          )
            trashAntigravityTotal++;
        } else {
          activeTotal++;
          if (parsed.source?.status === 'available') activePiTotal++;
          if (parsed.dshSource?.status === 'available' && parsed.dshSource?.backend === 'jsonl')
            activeDshTotal++;
          if (parsed.agentSource?.agent === 'hermes' && parsed.agentSource?.status === 'available')
            activeHermesTotal++;
          if (
            parsed.agentSource?.agent === 'opencode' &&
            parsed.agentSource?.status === 'available'
          )
            activeOpenCodeTotal++;
          if (parsed.agentSource?.agent === 'codex' && parsed.agentSource?.status === 'available')
            activeCodexTotal++;
          if (
            parsed.agentSource?.agent === 'openclaw' &&
            parsed.agentSource?.status === 'available'
          )
            activeOpenClawTotal++;
          if (
            parsed.agentSource?.agent === 'antigravity' &&
            parsed.agentSource?.status === 'available'
          )
            activeAntigravityTotal++;
        }
        if (view === 'trash' ? isTrashed : !isTrashed) {
          if (viewCount >= offset && matched.length < limit) {
            matched.push(rowPatch ? { ...annotated, ...rowPatch } : annotated);
            const at = String(row.generated_at);
            if (generatedAt === null || at < generatedAt) generatedAt = at;
          }
          viewCount++;
        }
      }
      const workspaces: HomeWorkspaceSummary[] = [...workspaceBuckets.entries()]
        .map(([bucketCwd, bucket]) => ({
          cwd: bucketCwd,
          count: bucket.count,
          updated: bucket.updated,
        }))
        .sort((a, b) => {
          if ((a.cwd === null) !== (b.cwd === null)) return a.cwd === null ? 1 : -1;
          if ((a.updated ?? '') !== (b.updated ?? '')) {
            return (b.updated ?? '').localeCompare(a.updated ?? '');
          }
          if (a.count !== b.count) return b.count - a.count;
          return (a.cwd ?? '').localeCompare(b.cwd ?? '');
        });
      const selectableTotal = view === 'trash' ? trashTotal : activeTotal;
      const selectablePiTotal = view === 'trash' ? trashPiTotal : activePiTotal;
      const selectableDshTotal = view === 'trash' ? trashDshTotal : activeDshTotal;
      const selectableHermesTotal = view === 'trash' ? trashHermesTotal : activeHermesTotal;
      const selectableOpenCodeTotal = view === 'trash' ? trashOpenCodeTotal : activeOpenCodeTotal;
      const selectableCodexTotal = view === 'trash' ? trashCodexTotal : activeCodexTotal;
      const selectableOpenClawTotal = view === 'trash' ? trashOpenClawTotal : activeOpenClawTotal;
      const selectableAntigravityTotal =
        view === 'trash' ? trashAntigravityTotal : activeAntigravityTotal;
      const selectableLoomTotal = Math.max(0, selectableTotal - selectablePiTotal);
      return {
        total: view === 'trash' ? trashTotal : activeTotal,
        activeTotal,
        trashTotal,
        activePiTotal: globalActivePiTotal,
        trashPiTotal: globalTrashPiTotal,
        selectableTotal,
        selectablePiTotal,
        selectableDshTotal,
        selectableHermesTotal,
        selectableOpenCodeTotal,
        selectableCodexTotal,
        selectableOpenClawTotal,
        selectableAntigravityTotal,
        selectableLoomTotal,
        workspaces,
        availableAgents,
        availableEnvs,
        hostEnv: hostEnv.kind,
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
