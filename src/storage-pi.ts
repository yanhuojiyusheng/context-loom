import { createHash } from 'node:crypto';
import { type FSWatcher, lstatSync, realpathSync, statSync, watch } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as immediate } from 'node:timers/promises';
import { effectiveCostCacheVersion, snapshotPiReply } from './cost.ts';
import { reconcileSessionRecords, sumSessionCosts } from './cost-summary.ts';
import { projectPiEntry } from './pi-entry-projection.ts';
import { piScanStamp, segmentFingerprint } from './pi-integrity.ts';
import { jsonHash } from './storage-codec.ts';
import type { ContentStore } from './storage-content.ts';
import type { StorageCostState } from './storage-costs.ts';
import { PiEntryBodyMissingError, PiRevisionMismatchError } from './storage-errors.ts';
import { capturedTrashRecordIds } from './storage-requests.ts';
import type {
  CostSnapshot,
  PiBatch,
  PiCheckpoint,
  PiCleanupProof,
  PiCostBackfill,
  PiCostEntry,
  PiEntryBatch,
  PiEntryRow,
  PiGeneration,
  PiHistoryBackfill,
  PiMerge,
  PiSource,
  PiSourceRef,
  PiSyncState,
  RecordSummary,
} from './storage-types.ts';
import { isTemporaryWorkspace } from './temporary-workspace.ts';

export type StoragePiContext = {
  db: DatabaseSync;
  content: ContentStore;
  readOnly: boolean;
  deferCostWrites: boolean;
  costState: StorageCostState;
  transaction<T>(fn: () => T, budgetMs?: number): T;
  readTransaction<T>(fn: () => T): T;
  clearOverviewSnapshot(invalidate?: boolean): void;
  bumpOverviewRevision(): void;
  collectGarbage(): void;
  list(sessionIds?: string[], persist?: boolean, limit?: number): RecordSummary[];
  listPiCostEntries(sourceId: string, after?: number, limit?: number): PiCostEntry[];
  listPiCostRecords(
    sourceId: string,
    preparedRows?: PiCostEntry[],
    preparedOnly?: boolean,
  ): Array<Record<string, unknown>>;
  commitPiCostBackfill(costs: PiCostBackfill[]): boolean;
  getPiHistoryBackfill(): PiHistoryBackfill | undefined;
};

export function putPiPayload(
  ctx: StoragePiContext,
  key: string,
  body: string,
  at: number,
  budgetMs?: number,
): void {
  if (!/^[a-f0-9]{16}$/.test(key) || !Number.isFinite(at))
    throw new Error('Invalid raw payload key or time');
  ctx.transaction(() => {
    const existing = ctx.db.prepare('SELECT body FROM pi_payloads WHERE key=?').get(key);
    if (existing && ctx.content.read(Number(existing.body)) !== body)
      throw new Error('Raw payload key collision');
    const content = existing ? Number(existing.body) : ctx.content.put(body);
    ctx.db
      .prepare(`INSERT INTO pi_payloads(key,body,created_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET created_at=max(excluded.created_at,pi_payloads.created_at+1)`)
      .run(key, content, at);
  }, budgetMs);
}

export function readPiPayload(ctx: StoragePiContext, key: string): string | undefined {
  if (!/^[a-f0-9]{16}$/.test(key)) return undefined;
  return ctx.readTransaction(() => {
    const row = ctx.db.prepare('SELECT body FROM pi_payloads WHERE key=?').get(key);
    return row ? ctx.content.read(Number(row.body)) : undefined;
  });
}

export function listPiPayloads(ctx: StoragePiContext): { key: string; at: number }[] {
  return ctx.db
    .prepare('SELECT key,created_at FROM pi_payloads ORDER BY created_at DESC,key DESC')
    .all()
    .map((row) => ({ key: String(row.key), at: Number(row.created_at) }));
}

export function deletePiPayloads(
  ctx: StoragePiContext,
  entries: readonly { key: string; at: number }[],
): void {
  ctx.transaction(() => {
    const select = ctx.db.prepare('SELECT body FROM pi_payloads WHERE key=? AND created_at=?');
    const remove = ctx.db.prepare('DELETE FROM pi_payloads WHERE key=? AND created_at=?');
    const released: number[] = [];
    for (const { key, at } of entries) {
      const row = select.get(key, at);
      if (row) {
        remove.run(key, at);
        released.push(Number(row.body));
      }
    }
    ctx.content.release(released);
  });
}

export function bindPiRoot(
  ctx: StoragePiContext,
  path: string,
  identity: string,
  commit = true,
): boolean | 'changed' {
  const bind = () => {
    const existing = ctx.db.prepare('SELECT identity FROM pi_roots WHERE path = ?').get(path);
    if (existing?.identity === identity) return true;
    const changed = Boolean(
      existing || ctx.db.prepare('SELECT 1 FROM pi_sources WHERE root = ? LIMIT 1').get(path),
    );
    if (commit)
      ctx.db
        .prepare(`INSERT INTO pi_roots (path, identity) VALUES (?, ?)
            ON CONFLICT(path) DO UPDATE SET identity = excluded.identity`)
        .run(path, identity);
    // A replaced or previously unbound root may be scanned, but its first scan cannot prove
    // that sources from the previous root disappeared.
    return changed ? ('changed' as const) : true;
  };
  return commit ? ctx.transaction(bind) : bind();
}

export function putPiSource(ctx: StoragePiContext, source: PiSource): void {
  ctx.transaction(() => {
    const existing = ctx.db
      .prepare('SELECT session_id, identity, status FROM pi_sources WHERE id = ?')
      .get(source.id);
    if (
      existing &&
      (existing.session_id !== source.sessionId || existing.identity !== source.identity)
    )
      throw new Error('Pi source identity mismatch');
    if (existing?.status === 'cleaned') throw new Error('Pi source was cleaned');
    ctx.db
      .prepare(`INSERT INTO pi_sources (id, session_id, path, root, identity, status) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET path=excluded.path, root=excluded.root, status=excluded.status`)
      .run(source.id, source.sessionId, source.path, source.root, source.identity, source.status);
    ctx.db
      .prepare('INSERT OR IGNORE INTO pi_generations (source_id, generation) VALUES (?, 0)')
      .run(source.id);
  });
}

export function capturedPiSessions(ctx: StoragePiContext): string[] {
  return ctx.db
    .prepare(`SELECT DISTINCT session_id FROM records
      WHERE session_id IS NOT NULL`)
    .all()
    .map((row) => String(row.session_id));
}

/** One background batch; original Pi files and shared request objects remain untouched. */
export function purgeCapturedPiHistory(
  ctx: StoragePiContext,
  limit = 256,
  sourceId?: string,
): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096)
    throw new Error('Invalid Pi history purge limit');
  return ctx.transaction(() => {
    const rows = ctx.db
      .prepare(`SELECT e.rowid AS row_id, e.source_id, b.body
        FROM pi_entries e
        LEFT JOIN pi_entry_bodies b ON b.source_id=e.source_id
          AND b.generation=e.generation AND b.id=e.id
        WHERE ${
          sourceId === undefined
            ? `e.source_id IN (
          SELECT s.id FROM pi_sources s WHERE s.status<>'cleaned' AND EXISTS
            (SELECT 1 FROM records r WHERE r.session_id=s.session_id))`
            : 'e.source_id=?'
        }
        ORDER BY e.offset DESC, e.rowid DESC
        LIMIT ?`)
      .all(...(sourceId === undefined ? [limit] : [sourceId, limit]));
    if (!rows.length) return 0;
    const sources = [...new Set(rows.map((row) => String(row.source_id)))];
    const ids = JSON.stringify(sources);
    ctx.db
      .prepare(`UPDATE pi_generations SET checkpoint=json_set(
        COALESCE(checkpoint,'{"hash":"request-only"}'),'$.requestOnly',json('true'),
        '$.sessionName',COALESCE((SELECT e.name FROM pi_entries e
          WHERE e.source_id=pi_generations.source_id AND e.generation=pi_generations.generation
            AND e.type='session_info' ORDER BY e.offset DESC LIMIT 1),
          json_extract(checkpoint,'$.sessionName')))
        WHERE source_id IN (SELECT value FROM json_each(?))
          AND COALESCE(json_extract(checkpoint,'$.requestOnly'),0)<>1`)
      .run(ids);
    ctx.db
      .prepare('DELETE FROM pi_entries WHERE rowid IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(rows.map((row) => Number(row.row_id))));
    ctx.db
      .prepare('DELETE FROM pi_costs WHERE source_id IN (SELECT value FROM json_each(?))')
      .run(ids);
    ctx.db
      .prepare('DELETE FROM pi_cost_views WHERE source_id IN (SELECT value FROM json_each(?))')
      .run(ids);
    const sessions = JSON.stringify(
      ctx.db
        .prepare(
          'SELECT DISTINCT session_id FROM pi_sources WHERE id IN (SELECT value FROM json_each(?))',
        )
        .all(ids)
        .map((row) => String(row.session_id)),
    );
    ctx.db
      .prepare(
        `DELETE FROM session_cost_totals
          WHERE scope IN ('clones:global', 'clones:group')
            OR scope LIKE 'clone:source:%'
            OR scope IN (SELECT 'source:' || value FROM json_each(?))
            OR scope IN (SELECT 'row:source:' || value FROM json_each(?))
            OR scope IN (SELECT 'session:' || value FROM json_each(?))`,
      )
      .run(ids, ids, sessions);
    for (const source of sources) ctx.costState.cloneIdentities.delete(source);
    ctx.costState.costBatches.clear();
    ctx.costState.totalsBatches.clear();
    ctx.clearOverviewSnapshot();
    ctx.content.release(rows.flatMap((row) => (row.body == null ? [] : [Number(row.body)])));
    return rows.length;
  });
}

// 扫描只需要来源身份，避免读取和汇总全部历史消息。
export function listPiSourceRefs(ctx: StoragePiContext) {
  return ctx.db
    .prepare(`SELECT id, session_id AS sessionId, path, root, identity, status,
      active_generation AS activeGeneration FROM pi_sources ORDER BY id`)
    .all();
}

/**
 * 会话详情页每两秒轮询一次：筛选、游标、冲突来源数和隐藏基线都由 SQLite 完成，
 * 不再把全库来源引用和全部隐藏记录搬到应用层过滤。页面再按返回的 ID 取整行。
 */
export function piSourcePage(
  ctx: StoragePiContext,
  after: string | undefined,
  sessionId?: string,
): { rows: PiSourceRef[]; next: string | null } {
  const params: Record<string, string | number> = {};
  // 与旧实现一致：已清理的来源既不进结果，也不参与会话内来源计数。
  const where: string[] = ["s.status <> 'cleaned'"];
  // 单会话查询一次给出该会话的全部来源，忽略游标；游标只用于列表页。
  if (sessionId !== undefined) {
    where.push('s.session_id = :session');
    params.session = sessionId;
  } else if (after !== undefined && after !== '') {
    where.push('s.id > :after');
    params.after = after;
  }
  // 按会话查看时一次给出该会话的全部来源（与旧行为一致），列表页才受 20 行游标限制。
  const limit = sessionId === undefined ? 'LIMIT 20' : '';
  const rows = ctx.db
    .prepare(
      `SELECT s.id, s.session_id AS sessionId, s.status,
        (SELECT count(*) FROM pi_sources p
          WHERE p.session_id = s.session_id AND p.status <> 'cleaned') AS peers,
        h.session_id IS NOT NULL AS hiddenSession,
        h.baseline_offset IS NOT NULL AS hiddenBaselineEstablished
        FROM pi_sources s LEFT JOIN pi_hidden h ON h.session_id = s.session_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY s.id ${limit}`,
    )
    .all(params)
    .flatMap((row) => {
      const peers = Number(row.peers);
      const conflict = peers > 1;
      const ref: PiSourceRef = {
        id: String(row.id),
        sessionId: String(row.sessionId),
        conflict,
        hidden: !conflict && Boolean(row.hiddenSession),
        hiddenBaselineEstablished: Boolean(row.hiddenBaselineEstablished),
      };
      return String(row.status) === 'cleaned' ? [] : [ref];
    });
  const last = rows.at(-1);
  let next: string | null = null;
  // 按会话查看时不提供游标：一次给出该会话的全部来源，与旧行为一致。
  if (last && sessionId === undefined) {
    const more = ctx.db
      .prepare(`SELECT 1 AS more FROM pi_sources s WHERE s.id > :after
          AND s.status <> 'cleaned' LIMIT 1`)
      .get({ after: last.id });
    next = more ? last.id : null;
  }
  return { rows, next };
}

// 网页显示标题与用量：名字取最后一条 session_info，
// 标题退回首条用户文本（与 pi 的会话名规则一致），用量只汇总 assistant 消息自带的 usage。
// 传数组时一次查询返回多个来源，避免首页逐行调用造成 N+1。
export function listPiSources(
  ctx: StoragePiContext,
  filter?: string | string[],
): Array<Record<string, unknown>> {
  const ids = filter === undefined ? null : Array.isArray(filter) ? filter : [filter];
  const filterArg = ids === null ? null : JSON.stringify(ids);
  const cacheEligible = `e.role = 'assistant' AND
      typeof(e.input_tokens) IN ('integer', 'real') AND
      typeof(e.cache_read_tokens) IN ('integer', 'real') AND
      typeof(e.cache_write_tokens) IN ('integer', 'real') AND
      e.input_tokens >= 0 AND
      e.cache_read_tokens >= 0 AND
      e.cache_write_tokens >= 0`;
  // Resolve the unique parent once per source and join each matching entry once. Repeating
  // correlated parent/entry lookups inside every aggregate made clone-heavy lists expensive.
  const inherited = "e.role = 'assistant' AND pe.id IS NOT NULL";
  const sources = ctx.db
    .prepare(`WITH RECURSIVE
      active(source_id, generation) AS (
        SELECT s.id, s.active_generation FROM pi_sources s
        ${ids === null ? '' : 'WHERE s.id IN (SELECT value FROM json_each(?))'}
      ),
      anchors(source_id, generation, offset) AS (
        SELECT x.source_id, x.generation, MAX(x.offset)
        FROM active a
        JOIN pi_entries x ON x.source_id = a.source_id AND x.generation = a.generation
        GROUP BY x.source_id, x.generation
      ),
      branch(source_id, generation, id, parent_id, type, role, first_text, offset) AS (
        SELECT m.source_id, m.generation, e.id, e.parent_id, e.type, e.role, e.first_text, e.offset
        FROM anchors m
        JOIN pi_entries e ON e.source_id = m.source_id AND e.generation = m.generation
          AND e.offset = m.offset
        UNION
        SELECT b.source_id, b.generation, p.id, p.parent_id, p.type, p.role, p.first_text, p.offset
        FROM branch b
        JOIN pi_entries p ON p.source_id = b.source_id AND p.generation = b.generation
          AND p.id = b.parent_id
      ),
      titles AS (
        SELECT source_id, first_text FROM (
          SELECT source_id, first_text,
            ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY offset) AS rn
          FROM branch
          WHERE type = 'message' AND role = 'user' AND first_text IS NOT NULL
        ) WHERE rn = 1
      )
      SELECT s.id, s.session_id AS sessionId, s.path, s.root, s.identity, s.status,
      json_extract(g.checkpoint, '$.header.parentSession') AS parentPath,
      json_extract(g.checkpoint, '$.header.cwd') AS workspaceCwd,
      CASE WHEN json_extract(g.checkpoint, '$.header.parentSession') IS NOT NULL THEN p.id IS NOT NULL
      END AS parentAvailable,
      SUM(CASE WHEN ${inherited} THEN e.total_tokens END) AS inheritedTokens,
      SUM(CASE WHEN ${inherited} THEN 1 ELSE 0 END) AS inheritedReplies,
      SUM(CASE WHEN ${inherited} AND typeof(e.total_tokens) IN ('integer', 'real') THEN 1 ELSE 0 END) AS inheritedTokenReplies,
      SUM(CASE WHEN e.role = 'assistant' AND typeof(e.total_tokens) IN ('integer', 'real') THEN 1 ELSE 0 END) AS tokenReplies,
      s.active_generation AS activeGeneration, g.offset AS activeOffset,
      COALESCE(json_extract(g.checkpoint, '$.requestOnly'), 0) AS requestOnly,
      COALESCE((SELECT e.name FROM pi_entries e
        WHERE e.source_id = s.id AND e.generation = s.active_generation AND e.type = 'session_info'
        ORDER BY e.offset DESC LIMIT 1), json_extract(g.checkpoint, '$.sessionName')) AS sessionName,
      t.first_text AS firstUser,
      (SELECT COALESCE(NULLIF(e.response_model, ''), NULLIF(e.model, ''))
        FROM pi_entries e
        WHERE e.source_id = s.id AND e.generation = s.active_generation
          AND e.role = 'assistant'
          AND ((typeof(e.response_model) = 'text' AND e.response_model <> '')
            OR (typeof(e.model) = 'text' AND e.model <> ''))
        ORDER BY e.offset DESC LIMIT 1) AS lastModel,
      MAX(CASE WHEN e.type = 'message' AND e.role = 'assistant'
        THEN e.timestamp END) AS updatedAt,
      SUM(CASE WHEN e.role = 'assistant' THEN e.input_tokens END) AS inputTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN e.output_tokens END) AS outputTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN e.cache_read_tokens END) AS cacheReadTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN e.cache_write_tokens END) AS cacheWriteTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN e.total_tokens END) AS totalTokens,
      SUM(CASE WHEN ${cacheEligible} THEN
        e.input_tokens + e.cache_read_tokens + e.cache_write_tokens END) AS cachePairedInputTokens,
      SUM(CASE WHEN ${cacheEligible} THEN e.cache_read_tokens END) AS cachePairedReadTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN 1 ELSE 0 END) AS replies
      FROM pi_sources s LEFT JOIN pi_generations g ON g.source_id = s.id AND g.generation = s.active_generation
      LEFT JOIN pi_sources p ON p.path = json_extract(g.checkpoint, '$.header.parentSession')
        AND p.status <> 'cleaned' AND p.id <> s.id
        AND (SELECT COUNT(*) FROM pi_sources q WHERE q.path = p.path AND q.status <> 'cleaned') = 1
      LEFT JOIN pi_entries e
        ON e.source_id = s.id AND e.generation = s.active_generation
      LEFT JOIN pi_entries pe ON pe.source_id = p.id AND pe.generation = p.active_generation
        AND pe.id = e.id AND pe.hash = e.hash
      LEFT JOIN titles t ON t.source_id = s.id
      ${ids === null ? '' : 'WHERE s.id IN (SELECT value FROM json_each(?))'}
      GROUP BY s.id ORDER BY s.id`)
    .all(...(ids === null ? [] : [filterArg, filterArg]))
    .map(
      ({ workspaceCwd, ...source }): Record<string, unknown> => ({
        ...source,
        cwd: typeof workspaceCwd === 'string' && workspaceCwd.trim() ? workspaceCwd.trim() : null,
        temporaryWorkspace: Number(isTemporaryWorkspace(workspaceCwd)),
      }),
    );
  const refs =
    ids === null
      ? sources
      : ctx.db
          .prepare(`SELECT s.id, s.session_id AS sessionId,
      s.path, s.status, s.active_generation AS activeGeneration, g.offset AS activeOffset
      FROM pi_sources s LEFT JOIN pi_generations g
      ON g.source_id = s.id AND g.generation = s.active_generation`)
          .all();
  const sessionIds = ids === null ? undefined : sources.map((source) => String(source.sessionId));
  const captures = ctx.list(sessionIds);
  // Captured recycle-bin snapshots keep their records for restore and cost history, but a
  // captured request row must not count them twice; records added after the snapshot stay active.
  const hiddenCaptures = new Set(capturedTrashRecordIds(ctx.db, sessionIds));
  const parentEntries = new Map<string, Set<string>>();
  const readCache = ctx.db.prepare(
    'SELECT fingerprint, summary FROM session_cost_totals WHERE scope = ?',
  );
  const writeCache = ctx.deferCostWrites
    ? undefined
    : ctx.db.prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary) VALUES (?,?,?)
      ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,summary=excluded.summary`);
  const saveCache = (scope: string, fingerprint: string, value: unknown, previous: unknown) => {
    const summary = JSON.stringify(value);
    if (writeCache) writeCache.run(scope, fingerprint, summary);
    else
      ctx.getPiHistoryBackfill()?.totals.push({
        scope,
        fingerprint,
        summary,
        previous: typeof previous === 'string' ? previous : null,
      });
  };
  return sources.map((source) => {
    if (source.activeOffset === null || source.status === 'cleaned') return source;
    const uniqueSession =
      refs.filter(
        (candidate) => candidate.sessionId === source.sessionId && candidate.status !== 'cleaned',
      ).length === 1;
    const actual = (
      uniqueSession
        ? captures.filter(
            (record) =>
              record.sessionId === source.sessionId && !hiddenCaptures.has(String(record.id)),
          )
        : []
    ).map((record) => ({
      ...record.summary,
      branchId: record.branchId,
      createdAt: record.createdAt,
    }));
    const activeCostVersion = effectiveCostCacheVersion();
    const sessionFingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          activeCostVersion,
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
        : sumSessionCosts(ctx.listPiCostRecords(String(source.id)), actual);
    if (cachedSession?.fingerprint !== sessionFingerprint)
      saveCache(sessionKey, sessionFingerprint, sessionCosts, cachedSession?.fingerprint);
    const withCosts = { ...source, sessionCosts };
    if (source.parentAvailable !== 1) return withCosts;
    const parent = refs.find(
      (candidate) => candidate.path === source.parentPath && candidate.status !== 'cleaned',
    );
    if (!parent) return withCosts;
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          activeCostVersion,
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
        ctx
          .listPiCostEntries(String(parent.id))
          .map((entry) => JSON.stringify([entry.id, entry.contentHash])),
      );
      parentEntries.set(String(parent.id), original);
    }
    const records = reconcileSessionRecords(ctx.listPiCostRecords(String(source.id)), actual);
    const inheritedRecords: typeof records = [],
      current: typeof records = [];
    for (const record of records) {
      const identity = record as Record<string, unknown>;
      (original.has(JSON.stringify([identity.id, identity.contentHash]))
        ? inheritedRecords
        : current
      ).push(record);
    }
    const cloneCosts = {
      inherited: sumSessionCosts(inheritedRecords, []),
      current: sumSessionCosts(current, []),
    };
    saveCache(cacheKey, fingerprint, cloneCosts, cached?.fingerprint);
    return { ...withCosts, cloneCosts };
  });
}

/** One lightweight source row, so a detail request does not need a full source scan. */
export function getPiSourceRef(ctx: StoragePiContext, sourceId: string) {
  return ctx.db
    .prepare(`SELECT id, session_id AS sessionId, path, root, identity, status,
      active_generation AS activeGeneration FROM pi_sources WHERE id = ?`)
    .get(sourceId);
}

export function beginPiGeneration(ctx: StoragePiContext, sourceId: string): number {
  return ctx.transaction(() => {
    if (
      !ctx.db
        .prepare("SELECT id FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
        .get(sourceId)
    )
      throw new Error('Unknown pi source');
    const row = ctx.db
      .prepare(
        'SELECT COALESCE(MAX(generation), -1) + 1 AS generation FROM pi_generations WHERE source_id = ?',
      )
      .get(sourceId);
    const generation = Number(row?.generation);
    ctx.db
      .prepare('INSERT INTO pi_generations (source_id, generation) VALUES (?, ?)')
      .run(sourceId, generation);
    return generation;
  });
}

export function getPiProgress(ctx: StoragePiContext, sourceId: string, generation: number) {
  const row = ctx.db
    .prepare('SELECT offset FROM pi_generations WHERE source_id = ? AND generation = ?')
    .get(sourceId, generation);
  return row ? Number(row.offset) : undefined;
}

export function getPiCheckpoint(
  ctx: StoragePiContext,
  sourceId: string,
  generation: number,
): PiCheckpoint | undefined {
  const row = ctx.db
    .prepare('SELECT checkpoint FROM pi_generations WHERE source_id = ? AND generation = ?')
    .get(sourceId, generation);
  return row?.checkpoint == null ? undefined : (JSON.parse(String(row.checkpoint)) as PiCheckpoint);
}

export function listPiGenerations(ctx: StoragePiContext, sourceId: string): PiGeneration[] {
  return ctx.db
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

export function savePiVerifiedFile(
  ctx: StoragePiContext,
  sourceId: string,
  generation: number,
  hash: string,
  verifiedFile: unknown,
): void {
  ctx.db
    .prepare(`UPDATE pi_generations SET checkpoint = json_set(checkpoint, '$.verifiedFile', json(?))
      WHERE source_id = ? AND generation = ? AND json_extract(checkpoint, '$.hash') = ?
        AND generation = (SELECT active_generation FROM pi_sources WHERE id = ? AND status = 'available')`)
    .run(JSON.stringify(verifiedFile), sourceId, generation, hash, sourceId);
}

export function commitPiBatch(ctx: StoragePiContext, batch: PiBatch): void {
  ctx.transaction(() => {
    if (
      !Number.isSafeInteger(batch.expectedOffset) ||
      !Number.isSafeInteger(batch.offset) ||
      batch.expectedOffset < 0 ||
      batch.offset < batch.expectedOffset
    )
      throw new Error('Invalid pi progress');
    if (getPiProgress(ctx, batch.sourceId, batch.generation) !== batch.expectedOffset)
      throw new Error('Pi progress mismatch');
    const insert = ctx.db.prepare(
      `INSERT INTO pi_entries (source_id, generation, id, parent_id, type, timestamp, offset, hash,
          role, model, response_model, response_id, name, first_text, preview, input_tokens,
          output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
          has_cache_write_1h, total_tokens, text_fields, provider)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertBody = ctx.db.prepare(
      'INSERT INTO pi_entry_bodies (source_id, generation, id, body) VALUES (?, ?, ?, ?)',
    );
    const insertCost = ctx.db.prepare(
      'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
    );
    let previous = batch.expectedOffset - 1;
    const requestOnly =
      batch.preferRequests === true &&
      Boolean(
        ctx.db
          .prepare(
            `SELECT 1 FROM pi_sources s JOIN records r ON r.session_id=s.session_id
         WHERE s.id=? LIMIT 1`,
          )
          .get(batch.sourceId),
      );
    for (const entry of requestOnly ? [] : batch.entries) {
      if (
        !Number.isSafeInteger(entry.offset) ||
        entry.offset < batch.expectedOffset ||
        entry.offset <= previous ||
        entry.offset >= batch.offset
      )
        throw new Error('Invalid pi entry offset');
      const text = JSON.stringify(entry.raw);
      if (text === undefined) throw new TypeError('Pi entry must be JSON serializable');
      const hash = jsonHash(text);
      const fields = projectPiEntry(entry.raw);
      insert.run(
        batch.sourceId,
        batch.generation,
        entry.id,
        entry.parentId,
        entry.type,
        entry.timestamp,
        entry.offset,
        hash,
        fields.role,
        fields.model,
        fields.responseModel,
        fields.responseId,
        fields.name,
        fields.firstText,
        fields.preview,
        fields.input,
        fields.output,
        fields.cacheRead,
        fields.cacheWrite,
        fields.cacheWrite1h,
        fields.hasCacheWrite1h,
        fields.totalTokens,
        fields.textFields,
        fields.provider,
      );
      insertBody.run(batch.sourceId, batch.generation, entry.id, ctx.content.put(text));
      if (
        entry.type === 'message' &&
        entry.timestamp &&
        entry.raw &&
        typeof entry.raw === 'object'
      ) {
        const message = (entry.raw as Record<string, unknown>).message;
        const cost = snapshotPiReply(message, entry.timestamp);
        if (cost) insertCost.run(batch.sourceId, entry.id, hash, JSON.stringify(cost));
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
    const saved = ctx.db
      .prepare('SELECT checkpoint FROM pi_generations WHERE source_id = ? AND generation = ?')
      .get(batch.sourceId, batch.generation);
    const savedCheckpoint = saved?.checkpoint
      ? (JSON.parse(String(saved.checkpoint)) as PiCheckpoint)
      : undefined;
    const marker = savedCheckpoint?.staged;
    const checkpoint =
      batch.checkpoint === undefined
        ? undefined
        : {
            ...batch.checkpoint,
            ...(marker && !batch.checkpoint.staged ? { staged: marker } : {}),
            ...(requestOnly || savedCheckpoint?.requestOnly ? { requestOnly: true } : {}),
          };
    ctx.db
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

/** Copy a bounded prefix batch inside SQLite without materializing entry bodies in JS. */
export function copyPiGenerationBatch(
  ctx: StoragePiContext,
  sourceId: string,
  fromGeneration: number,
  generation: number,
  expectedOffset: number,
  limit: number,
  checkpoint: PiCheckpoint,
): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || !checkpoint?.hash)
    throw new Error('Invalid pi copy limit or checkpoint');
  return ctx.transaction(() => {
    const source = ctx.db
      .prepare("SELECT active_generation FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
      .get(sourceId);
    if (
      !source ||
      Number(source.active_generation) !== fromGeneration ||
      generation === fromGeneration
    )
      throw new Error('Invalid pi copy generation');
    const end = getPiProgress(ctx, sourceId, fromGeneration);
    if (
      !Number.isSafeInteger(expectedOffset) ||
      expectedOffset < 0 ||
      end === undefined ||
      expectedOffset > end ||
      getPiProgress(ctx, sourceId, generation) !== expectedOffset
    )
      throw new Error('Pi progress mismatch');
    const rows = ctx.db
      .prepare(
        'SELECT offset FROM pi_entries WHERE source_id = ? AND generation = ? AND offset >= ? ORDER BY offset LIMIT ?',
      )
      .all(sourceId, fromGeneration, expectedOffset, limit + 1);
    let count = Math.min(limit, rows.length);
    while (
      count > 1 &&
      count < rows.length &&
      Number(rows[count]?.offset) - expectedOffset > 1024 * 1024
    )
      count--;
    const offset = Number(rows[count]?.offset ?? end);
    ctx.db
      .prepare(`INSERT INTO pi_entries (source_id, generation, id, parent_id, type, timestamp, offset, hash,
          role, model, response_model, response_id, name, first_text, preview, input_tokens,
          output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
          has_cache_write_1h, total_tokens, text_fields, provider)
        SELECT source_id, ?, id, parent_id, type, timestamp, offset, hash,
          role, model, response_model, response_id, name, first_text, preview, input_tokens,
          output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
          has_cache_write_1h, total_tokens, text_fields, provider FROM pi_entries
        WHERE source_id = ? AND generation = ? AND offset >= ? AND offset < ?`)
      .run(generation, sourceId, fromGeneration, expectedOffset, offset);
    // 正文表没有 offset，按条目表的 offset 范围挑同一批正文。
    ctx.db
      .prepare(`INSERT INTO pi_entry_bodies (source_id, generation, id, body)
        SELECT b.source_id, ?, b.id, b.body FROM pi_entry_bodies b
        JOIN pi_entries e ON e.source_id = b.source_id AND e.generation = b.generation AND e.id = b.id
        WHERE b.source_id = ? AND b.generation = ? AND e.offset >= ? AND e.offset < ?`)
      .run(generation, sourceId, fromGeneration, expectedOffset, offset);
    ctx.db
      .prepare(
        'UPDATE pi_generations SET offset = ?, checkpoint = ? WHERE source_id = ? AND generation = ?',
      )
      .run(offset, JSON.stringify(checkpoint), sourceId, generation);
    return offset;
  });
}

/** Create a staging generation that only appends to an existing active prefix. */
export function stagePiAppend(
  ctx: StoragePiContext,
  sourceId: string,
  baseGeneration: number,
  baseOffset: number,
  baseHash: string,
): number {
  if (!Number.isSafeInteger(baseOffset) || baseOffset <= 0 || !baseHash)
    throw new Error('Invalid pi append base');
  return ctx.transaction(() => {
    const source = ctx.db
      .prepare("SELECT active_generation FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
      .get(sourceId);
    if (!source || Number(source.active_generation) !== baseGeneration)
      throw new Error('Pi append base changed');
    const base = ctx.db
      .prepare(
        'SELECT offset, checkpoint FROM pi_generations WHERE source_id = ? AND generation = ?',
      )
      .get(sourceId, baseGeneration);
    const baseCheckpoint = base?.checkpoint
      ? (JSON.parse(String(base.checkpoint)) as PiCheckpoint)
      : undefined;
    if (!base || Number(base.offset) !== baseOffset || baseCheckpoint?.hash !== baseHash)
      throw new Error('Pi append base changed');
    const row = ctx.db
      .prepare(
        'SELECT COALESCE(MAX(generation), -1) + 1 AS generation FROM pi_generations WHERE source_id = ?',
      )
      .get(sourceId);
    const generation = Number(row?.generation);
    ctx.db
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
export function mergePiGeneration(ctx: StoragePiContext, merge: PiMerge): void {
  const { sourceId, generation, baseGeneration, baseOffset, baseHash } = merge;
  if (generation === baseGeneration || !baseHash) throw new Error('Invalid pi merge generation');
  ctx.transaction(() => {
    const source = ctx.db
      .prepare("SELECT active_generation FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
      .get(sourceId);
    if (!source || Number(source.active_generation) !== baseGeneration)
      throw new Error('Pi merge base changed');
    const rows = ctx.db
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
      ctx.db
        .prepare(`SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ? AND id IN
            (SELECT id FROM pi_entries WHERE source_id = ? AND generation = ?) LIMIT 1`)
        .get(sourceId, baseGeneration, sourceId, generation)
    )
      throw new Error('Duplicate pi entry id');
    ctx.db
      .prepare('UPDATE pi_entries SET generation = ? WHERE source_id = ? AND generation = ?')
      .run(baseGeneration, sourceId, generation);
    const { staged: _staged, ...next } = stagedCheckpoint ?? { hash: baseHash };
    ctx.db
      .prepare(
        'UPDATE pi_generations SET offset = ?, checkpoint = ? WHERE source_id = ? AND generation = ?',
      )
      .run(Number(staged.offset), JSON.stringify(next), sourceId, baseGeneration);
    ctx.db
      .prepare('DELETE FROM pi_generations WHERE source_id = ? AND generation = ?')
      .run(sourceId, generation);
  });
}

export function activatePiGeneration(
  ctx: StoragePiContext,
  sourceId: string,
  generation: number,
  proof?: {
    sessionId: string;
    baselineGeneration: number;
    identity: string;
    offset: number;
    hash: string;
    requestIds?: readonly string[];
    capturedActivity?: boolean;
  },
): void {
  ctx.transaction(() => {
    if (getPiProgress(ctx, sourceId, generation) === undefined)
      throw new Error('Unknown pi generation');
    ctx.db
      .prepare('UPDATE pi_sources SET active_generation = ? WHERE id = ?')
      .run(generation, sourceId);
    if (proof) {
      ctx.db
        .prepare(`DELETE FROM pi_hidden WHERE session_id = ? AND source_id = ?
          AND generation = ? AND baseline_identity = ? AND baseline_offset = ? AND baseline_hash = ?
          AND EXISTS (SELECT 1 FROM pi_sources WHERE id = ? AND session_id = ? AND identity = ? AND active_generation = ? AND status = 'available')
          AND (SELECT COUNT(*) FROM pi_sources WHERE session_id = pi_hidden.session_id AND status <> 'cleaned') = 1
          AND (EXISTS (SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ? AND offset >= ?
            AND type IN ('message', 'custom_message', 'branch_summary', 'compaction', 'context_edit'))
            OR EXISTS (SELECT 1 FROM records WHERE id IN (SELECT value FROM json_each(?))
              AND session_id = ? AND json_extract(summary,'$.source')='pi-history'
              AND json_extract(summary,'$.piHistory.sourceId') = ?)
            OR ? = 1)`)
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
          JSON.stringify(proof.requestIds ?? []),
          proof.sessionId,
          sourceId,
          proof.capturedActivity ? 1 : 0,
        );
    }
  });
}

/** Retain frozen costs for equal entries in every surviving generation. */
function releasePiGenerationCosts(
  ctx: StoragePiContext,
  sourceId: string,
  generation: number,
  rowIds?: string,
): void {
  const batch = rowIds === undefined ? '' : 'AND rowid IN (SELECT value FROM json_each(?))';
  ctx.db
    .prepare(`DELETE FROM pi_costs AS c WHERE c.source_id = ?
        AND (c.entry_id, c.content_hash) IN (
          SELECT id, hash FROM pi_entries WHERE source_id = ? AND generation = ? ${batch}
        )
        AND NOT EXISTS (
          SELECT 1 FROM pi_entries e WHERE e.source_id = c.source_id AND e.id = c.entry_id
            AND e.hash = c.content_hash AND e.generation <> ?
        )`)
    .run(sourceId, sourceId, generation, ...(rowIds === undefined ? [] : [rowIds]), generation);
}

/** Remove one bounded batch from an obsolete generation after a successful activation. */
export function prunePiGenerations(
  ctx: StoragePiContext,
  sourceId: string,
  limit: number,
): boolean {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid pi prune limit');
  return ctx.transaction(() => {
    const obsolete = ctx.db
      .prepare(`SELECT g.generation FROM pi_generations g
          JOIN pi_sources s ON s.id = g.source_id
          WHERE g.source_id = ? AND g.generation <> s.active_generation
            AND NOT EXISTS (SELECT 1 FROM pi_hidden h WHERE h.source_id = g.source_id AND h.generation = g.generation)
          ORDER BY g.generation LIMIT 1`)
      .get(sourceId);
    if (!obsolete) return false;
    const generation = Number(obsolete.generation);
    // A crash during pruning must not make this incomplete generation resumable.
    ctx.db
      .prepare('UPDATE pi_generations SET checkpoint = NULL WHERE source_id = ? AND generation = ?')
      .run(sourceId, generation);
    const bodyIds = ctx.db
      .prepare(`SELECT e.rowid AS row_id, b.body FROM pi_entries e LEFT JOIN pi_entry_bodies b
        ON e.source_id=b.source_id AND e.generation=b.generation AND e.id=b.id
        WHERE e.source_id=? AND e.generation=? LIMIT ?`)
      .all(sourceId, generation, limit);
    const rowIds = JSON.stringify(bodyIds.map((row) => Number(row.row_id)));
    releasePiGenerationCosts(ctx, sourceId, generation, rowIds);
    ctx.db
      .prepare('DELETE FROM pi_entries WHERE rowid IN (SELECT value FROM json_each(?))')
      .run(rowIds);
    ctx.content.release(bodyIds.flatMap((row) => (row.body == null ? [] : [Number(row.body)])));
    ctx.db
      .prepare(`DELETE FROM pi_generations WHERE source_id = ? AND generation = ?
          AND NOT EXISTS (SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ?)`)
      .run(sourceId, generation, sourceId, generation);
    return true;
  });
}

export function discardPiGeneration(
  ctx: StoragePiContext,
  sourceId: string,
  generation: number,
): void {
  ctx.transaction(() => {
    const source = ctx.db
      .prepare('SELECT active_generation FROM pi_sources WHERE id = ?')
      .get(sourceId);
    if (!source || Number(source.active_generation) === generation)
      throw new Error('Cannot discard active pi generation');
    const bodyIds = ctx.db
      .prepare('SELECT body FROM pi_entry_bodies WHERE source_id=? AND generation=?')
      .all(sourceId, generation);
    releasePiGenerationCosts(ctx, sourceId, generation);
    ctx.db
      .prepare('DELETE FROM pi_generations WHERE source_id = ? AND generation = ?')
      .run(sourceId, generation);
    ctx.content.release(bodyIds.flatMap((row) => (row.body == null ? [] : [Number(row.body)])));
  });
}

/**
 * 当前 generation、条目数与最后一个 offset。思考缓存的键用它：只追加时 offset 不变而条目数变，
 * 等长改写时三者可能全部不变，但 generation 会换。
 */
export function piHistoryRevision(ctx: StoragePiContext, sourceId: string): string {
  const row = ctx.db
    .prepare(`SELECT COUNT(e.id) AS count, MAX(e.offset) AS offset,
        s.active_generation AS generation,
        COALESCE(json_extract(g.checkpoint, '$.requestOnly'), 0) AS request_only
      FROM pi_sources s
      LEFT JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
      LEFT JOIN pi_entries e ON e.source_id=s.id AND e.generation=s.active_generation
      WHERE s.id = ? GROUP BY s.id`)
    .get(sourceId);
  return `${String(row?.generation ?? '')}:${Number(row?.count ?? 0)}:${row?.offset == null ? '' : String(row.offset)}:${Number(row?.request_only ?? 0)}`;
}

export function listPiEntryPreview(ctx: StoragePiContext, sourceId: string) {
  return ctx.db
    .prepare(`SELECT e.id, e.type, e.timestamp, e.preview AS text
      FROM pi_entries e JOIN pi_sources s ON s.id=e.source_id AND s.active_generation=e.generation
      WHERE e.source_id = ? ORDER BY e.offset DESC LIMIT 5`)
    .all(sourceId)
    .reverse();
}

/** Full entries of the active generation, decoding each compressed body once. */
export function listPiEntries(
  ctx: StoragePiContext,
  sourceId: string,
  after = -1,
  limit = -1,
): PiEntryRow[] {
  const readEntries = () => {
    const rows = ctx.db
      .prepare(`SELECT e.id, e.parent_id AS parentId, e.type, e.timestamp, e.offset, e.hash, b.body
      FROM pi_entries e JOIN pi_sources s ON s.id=e.source_id AND s.active_generation=e.generation
      LEFT JOIN pi_entry_bodies b ON b.source_id=e.source_id AND b.generation=e.generation AND b.id=e.id
      WHERE e.source_id = ? AND e.offset > ? ORDER BY e.offset LIMIT ?`)
      .all(sourceId, after, limit);
    const getCost = ctx.db.prepare(
      'SELECT snapshot FROM pi_costs WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
    );
    const backfill: { id: string; hash: string; snapshot: CostSnapshot }[] = [];
    const entries = rows.map((row) => {
      // 缺正文的条目不能静默跳过，否则残缺的历史会被当成完整历史展示。
      if (row.body == null) throw new PiEntryBodyMissingError(String(row.id));
      const raw = JSON.parse(ctx.content.read(Number(row.body))) as unknown;
      const hash = String(row.hash);
      let cost: CostSnapshot | null = null;
      if (row.type === 'message' && row.timestamp && raw && typeof raw === 'object') {
        const saved = getCost.get(sourceId, row.id as string, hash);
        if (saved) {
          cost = JSON.parse(String(saved.snapshot)) as CostSnapshot;
        } else {
          cost = snapshotPiReply((raw as Record<string, unknown>).message, String(row.timestamp));
          if (cost) backfill.push({ id: String(row.id), hash, snapshot: cost });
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
    });
    return { entries, backfill };
  };
  const { entries, backfill } = ctx.getPiHistoryBackfill()
    ? readEntries()
    : ctx.readTransaction(readEntries);
  if (backfill.length) {
    const costs = backfill.map((item) => ({ ...item, sourceId }));
    if (ctx.readOnly) ctx.getPiHistoryBackfill()?.costs.push(...costs);
    else ctx.transaction(() => ctx.commitPiCostBackfill(costs));
  }
  return entries;
}

/**
 * One page of full entries bounded by row count and inflated UTF-8 size. Bodies are fetched one
 * key at a time, so neither the candidate scan nor an early stop materializes every BLOB; the
 * revision is read inside the same snapshot, so an append or generation switch during a paged
 * read is reported instead of splicing two versions together.
 */
export function listPiEntriesBatch(
  ctx: StoragePiContext,
  sourceId: string,
  after = -1,
  maxRows = 32,
  maxBytes = 1024 * 1024,
  expectedRevision?: string,
): PiEntryBatch {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw new Error('Invalid pi batch row limit');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error('Invalid pi batch byte budget');
  const bodyOf = ctx.db.prepare(
    'SELECT body FROM pi_entry_bodies WHERE source_id = ? AND generation = ? AND id = ?',
  );
  const getCost = ctx.db.prepare(
    'SELECT snapshot FROM pi_costs WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
  );
  const readPage = () => {
    const revision = piHistoryRevision(ctx, sourceId);
    if (expectedRevision !== undefined && expectedRevision !== revision)
      throw new PiRevisionMismatchError(expectedRevision, revision);
    // 多取一行只用于判断后面还有没有条目，不读正文。
    const candidates = ctx.db
      .prepare(`SELECT e.id, e.parent_id AS parentId, e.type, e.timestamp, e.offset, e.hash,
          e.generation FROM pi_entries e
          JOIN pi_sources s ON s.id = e.source_id AND s.active_generation = e.generation
          WHERE e.source_id = ? AND e.offset > ? ORDER BY e.offset LIMIT ?`)
      .all(sourceId, after, maxRows + 1);
    const rows: PiEntryRow[] = [];
    const backfill: { id: string; hash: string; snapshot: CostSnapshot }[] = [];
    let bytes = 0;
    let lastExamined = after;
    let stopped = false;
    for (const candidate of candidates.slice(0, maxRows)) {
      lastExamined = Number(candidate.offset);
      // 正文逐条按键读取：提前停止时后面的 BLOB 没有被取进内存。这里仍在同一读快照里，
      // 所以条目与正文不会因为并发追加、代切换或裁剪而对不上。
      const body = bodyOf.get(sourceId, Number(candidate.generation), String(candidate.id));
      // 缺正文不能跳过：跳过会让这一页变成一段被悄悄缩短的历史。
      if (!body) throw new PiEntryBodyMissingError(String(candidate.id));
      const text = ctx.content.read(Number(body.body));
      const size = Buffer.byteLength(text, 'utf8');
      // 单条正文超过预算也必须返回，否则游标永远无法前进。
      if (rows.length > 0 && bytes + size > maxBytes) {
        stopped = true;
        break;
      }
      const raw = JSON.parse(text) as unknown;
      const hash = String(candidate.hash);
      let cost: CostSnapshot | null = null;
      if (candidate.type === 'message' && candidate.timestamp && raw && typeof raw === 'object') {
        const saved = getCost.get(sourceId, String(candidate.id), hash);
        if (saved) {
          cost = JSON.parse(String(saved.snapshot)) as CostSnapshot;
        } else {
          cost = snapshotPiReply(
            (raw as Record<string, unknown>).message,
            String(candidate.timestamp),
          );
          if (cost) backfill.push({ id: String(candidate.id), hash, snapshot: cost });
        }
      }
      bytes += size;
      rows.push({
        id: String(candidate.id),
        parentId: candidate.parentId as string | null,
        type: String(candidate.type),
        timestamp: candidate.timestamp as string | null,
        offset: Number(candidate.offset),
        raw,
        ...(cost ? { cost } : {}),
      });
    }
    const last = rows.at(-1);
    return {
      rows,
      backfill,
      revision,
      nextAfter: last ? last.offset : candidates.length ? lastExamined : after,
      done: !stopped && candidates.length <= maxRows,
    };
  };
  const page = ctx.getPiHistoryBackfill() ? readPage() : ctx.readTransaction(readPage);
  // 费用快照回填写库，不能留在只读快照里升级成写事务。
  if (page.backfill.length) {
    const costs = page.backfill.map((item) => ({ ...item, sourceId }));
    if (ctx.readOnly) ctx.getPiHistoryBackfill()?.costs.push(...costs);
    else ctx.transaction(() => ctx.commitPiCostBackfill(costs));
  }
  return { rows: page.rows, nextAfter: page.nextAfter, done: page.done, revision: page.revision };
}

export function hidePiSession(
  ctx: StoragePiContext,
  sessionId: string,
  baseline?: {
    sourceId: string;
    generation: number;
    offset: number;
    identity: string;
    hash?: string;
  },
): void {
  ctx.transaction(() => {
    if (baseline) {
      const source = ctx.db
        .prepare('SELECT session_id, identity, active_generation FROM pi_sources WHERE id = ?')
        .get(baseline.sourceId);
      const progress = getPiProgress(ctx, baseline.sourceId, baseline.generation);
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
    ctx.clearOverviewSnapshot();
    ctx.db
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

export function listHiddenPiSessions(ctx: StoragePiContext) {
  return ctx.db
    .prepare(
      'SELECT session_id AS sessionId, source_id AS sourceId, generation, baseline_offset AS baselineOffset, baseline_identity AS baselineIdentity, baseline_hash AS baselineHash FROM pi_hidden ORDER BY session_id',
    )
    .all();
}

export function restorePiSession(ctx: StoragePiContext, sessionId: string): boolean {
  return (
    Number(ctx.db.prepare('DELETE FROM pi_hidden WHERE session_id = ?').run(sessionId).changes) > 0
  );
}

export function restorePiSessionForActivity(
  ctx: StoragePiContext,
  sessionId: string,
  sourceId: string,
  generation: number,
  identity: string,
  offset: number,
): boolean {
  return (
    Number(
      ctx.db
        .prepare(`DELETE FROM pi_hidden WHERE session_id = ? AND source_id = ? AND generation = ?
      AND baseline_identity = ? AND baseline_offset IS NOT NULL AND baseline_offset <= ?
      AND EXISTS (SELECT 1 FROM pi_sources WHERE id = ? AND session_id = ? AND identity = ? AND active_generation = ? AND status = 'available')
      AND (SELECT COUNT(*) FROM pi_sources WHERE session_id = pi_hidden.session_id AND status <> 'cleaned') = 1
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

export function piCleanupRevision(ctx: StoragePiContext, sessionId: string): string {
  // Compare lightweight record metadata and immutable content references without opening bodies.
  const hash = createHash('sha256');
  for (const row of ctx.db
    .prepare(`SELECT rowid, id, status, branch_id, created_at, error, summary, request,
        forwarded_request, response, raw_response, raw_shared, question FROM records
        WHERE session_id = ? ORDER BY id`)
    .iterate(sessionId))
    hash.update(JSON.stringify(row));
  return hash.digest('hex');
}

function matchesPiCleanupDiscovery(ctx: StoragePiContext, proof: PiCleanupProof): boolean {
  try {
    for (const { path, stamp } of proof.inspected)
      if (piScanStamp(lstatSync(path, { bigint: true })) !== stamp) return false;
    for (const root of proof.roots) {
      if (
        realpathSync.native(root.path) !== root.path ||
        realpathSync.native(root.configured) !== root.path ||
        ctx.db.prepare('SELECT identity FROM pi_roots WHERE path = ?').get(root.path)?.identity !==
          root.identity
      )
        return false;
      const info = statSync(root.path, { bigint: true });
      if (!info.isDirectory() || `${info.dev}:${info.ino}` !== root.identity) return false;
    }
    return !lstatSync(proof.sourcePath, { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

function stagePiCleanup(
  ctx: StoragePiContext,
  sourceId: string,
  identity: string,
  generation: number,
  proof?: PiCleanupProof,
): boolean {
  const source = ctx.db
    .prepare(
      'SELECT session_id, identity, status, active_generation, root, path FROM pi_sources WHERE id = ?',
    )
    .get(sourceId);
  if (
    !source ||
    source.identity !== identity ||
    (source.status !== 'missing' && !(proof && source.status === 'available')) ||
    Number(source.active_generation) !== generation
  )
    return false;
  const sessionId = String(source.session_id);
  if (
    Number(
      ctx.db
        .prepare(
          "SELECT COUNT(*) AS n FROM pi_sources WHERE session_id = ? AND status <> 'cleaned'",
        )
        .get(sessionId)?.n,
    ) !== 1
  )
    return false;
  if (
    ctx.db
      .prepare("SELECT 1 FROM records WHERE session_id = ? AND status = 'in_progress'")
      .get(sessionId)
  )
    throw new Error('Pi session has requests in progress');
  if (
    proof &&
    (Atomics.load(proof.activity, 0) !== 0 ||
      source.path !== proof.sourcePath ||
      !proof.roots.some((root) => root.path === source.root) ||
      piCleanupRevision(ctx, sessionId) !== proof.revision)
  )
    return false;
  ctx.clearOverviewSnapshot(false);
  ctx.db
    .prepare('INSERT OR IGNORE INTO deleted_requests(id) SELECT id FROM records WHERE session_id=?')
    .run(sessionId);
  ctx.db
    .prepare(`INSERT OR IGNORE INTO deleted_requests(id)
    SELECT json_extract(summary,'$.piRequestId') FROM records WHERE session_id=?
    AND json_type(summary,'$.piRequestId')='text'`)
    .run(sessionId);
  ctx.db
    .prepare(`INSERT OR IGNORE INTO deleted_requests(id)
    SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
    WHERE records.session_id=? AND merged.type='text'`)
    .run(sessionId);
  ctx.db.prepare('DELETE FROM records WHERE session_id = ?').run(sessionId);
  ctx.db.prepare('DELETE FROM pi_cost_views WHERE source_id = ?').run(sourceId);
  ctx.db
    .prepare(
      `DELETE FROM session_cost_totals WHERE scope IN (?, ?, ?, ?, ?) OR scope LIKE 'clone:source:%'`,
    )
    .run(
      `source:${sourceId}`,
      `row:source:${sourceId}`,
      `session:${sessionId}`,
      'clones:global',
      'clones:group',
    );
  ctx.db.prepare('DELETE FROM pi_costs WHERE source_id = ?').run(sourceId);
  ctx.db.prepare('DELETE FROM pi_generations WHERE source_id = ?').run(sourceId);
  ctx.db.prepare('DELETE FROM pi_hidden WHERE session_id = ?').run(sessionId);
  ctx.db.prepare("UPDATE pi_sources SET status = 'cleaned' WHERE id = ?").run(sourceId);
  ctx.db
    .prepare(
      `INSERT INTO pi_cleaned_sessions(session_id, cleaned_at) VALUES(?, ?)
        ON CONFLICT(session_id) DO UPDATE SET cleaned_at = CASE
          WHEN excluded.cleaned_at > pi_cleaned_sessions.cleaned_at THEN excluded.cleaned_at
          ELSE pi_cleaned_sessions.cleaned_at
        END`,
    )
    .run(sessionId, new Date().toISOString());
  ctx.collectGarbage();
  return true;
}

async function cleanupVerifiedPiSource(
  ctx: StoragePiContext,
  sourceId: string,
  identity: string,
  generation: number,
  proof: PiCleanupProof,
): Promise<boolean> {
  const watchers: FSWatcher[] = [];
  const invalidate = () => Atomics.compareExchange(proof.activity, 0, 0, 1);
  try {
    // Subscribe before checking stamps so earlier observations stay covered during the sweep.
    try {
      for (const path of new Set(proof.inspected.map((item) => item.path))) {
        const watcher = watch(path, { persistent: false }, invalidate);
        watchers.push(watcher);
        watcher.on('error', invalidate);
      }
    } catch {
      return false;
    }
    ctx.db.exec('BEGIN IMMEDIATE');
    try {
      if (
        !stagePiCleanup(ctx, sourceId, identity, generation, proof) ||
        !matchesPiCleanupDiscovery(ctx, proof)
      )
        return false;
      // AsyncStorage keeps this writer job exclusive until its reply. Cross a poll cycle
      // while the delete is tentative so changes queued during the sweep can veto it, then
      // re-check stamps directly for platforms with asynchronous watchers (e.g. macOS FSEvents).
      await immediate();
      await immediate();
      if (
        !matchesPiCleanupDiscovery(ctx, proof) ||
        Atomics.compareExchange(proof.activity, 0, 0, 2) !== 0
      )
        return false;
      ctx.db.exec('COMMIT');
      ctx.bumpOverviewRevision();
      return true;
    } finally {
      if (ctx.db.isTransaction) ctx.db.exec('ROLLBACK');
    }
  } finally {
    for (const watcher of watchers) watcher.close();
  }
}

export function cleanupMissingPiSource(
  ctx: StoragePiContext,
  sourceId: string,
  identity: string,
  generation: number,
  proof?: PiCleanupProof,
): boolean | Promise<boolean> {
  if (proof) return cleanupVerifiedPiSource(ctx, sourceId, identity, generation, proof);
  const cleaned = ctx.transaction(() => stagePiCleanup(ctx, sourceId, identity, generation));
  if (cleaned) ctx.bumpOverviewRevision();
  return cleaned;
}

/** Only after a fresh discovery and draining work submitted before cleanup. */
export function rebindCleanedPiSource(
  ctx: StoragePiContext,
  sourceId: string,
  identity: string,
): boolean {
  return ctx.transaction(() => {
    const row = ctx.db.prepare('SELECT session_id FROM pi_sources WHERE id = ?').get(sourceId) as
      | { session_id?: unknown }
      | undefined;
    const result = ctx.db
      .prepare(
        "UPDATE pi_sources SET status = 'available', active_generation = 0 WHERE id = ? AND identity = ? AND status = 'cleaned'",
      )
      .run(sourceId, identity);
    if (Number(result.changes) === 0) return false;
    if (typeof row?.session_id === 'string') {
      ctx.db.prepare('DELETE FROM pi_cleaned_sessions WHERE session_id = ?').run(row.session_id);
    }
    ctx.db
      .prepare('INSERT OR IGNORE INTO pi_generations (source_id, generation) VALUES (?, 0)')
      .run(sourceId);
    return true;
  });
}

export function setPiSyncState(ctx: StoragePiContext, state: PiSyncState): void {
  ctx.db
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

export function getPiSyncState(ctx: StoragePiContext): PiSyncState | undefined {
  const row = ctx.db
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
