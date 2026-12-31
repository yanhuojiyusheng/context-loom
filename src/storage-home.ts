import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentArtifactKind } from './agent-history.ts';
import { type KnownAgentId, parseAgentId } from './agent-registry.ts';
import type { ArchivedLocalMeta } from './agent-trash.ts';
import {
  type CostRecord,
  type ModelUsage,
  modelLabel,
  providerLabel,
  reconcileSessionRecords,
  reconcileSessionRecordsWithUnmatched,
  sumSessionCosts,
  sumUsage,
} from './cost-summary.ts';
import type { ArchivedDshDirMeta } from './dsh-trash.ts';
import {
  type LoomClient,
  parseDshOrigin,
  parseLoomClient,
  parseLoomParentSession,
} from './dsh-wire.ts';
import {
  type HomeIndex,
  type HomeSessionAgentFilter,
  type HomeSessionDeleteFilter,
  type HomeSessionDeleteKind,
  type HomeSessionEnvFilter,
  type HomeSessionRow,
  trashRetentionMs,
} from './home-index.ts';
import { isPiCapture } from './pi-request-journal.ts';
import type { ArchivedPiFileMeta } from './pi-trash.ts';
import { requestContext } from './protocol.ts';
import {
  firstUserTitle,
  isTitleContinuation,
  readSourceTitle,
  titlePreview,
} from './session-title.ts';
import {
  type AgentSourceRow,
  agentSourceCostRecords,
  agentSourceIdentityMatches,
  agentSourceSessionSummary,
  listAgentSources,
} from './storage-agents.ts';
import type { ContentStore } from './storage-content.ts';
import {
  type ArchivedHistoryCoverage,
  decodeArchivedHistoryCoverage,
  encodeArchivedHistoryCoverage,
  isArchivedPiHistoryRecord,
  mergeArchivedHistoryCoverage,
  mergeSessionCostTotals,
  piHistoryRecordKey,
  summarizeCostRecords,
} from './storage-costs.ts';
import {
  classifyAgentTrashOwnedRecords,
  dshTrashRecordIds,
  loomTrashOwnedRecordIds,
  loomTrashRecordIds,
  piTrashRecordIds,
  trashOwnedRecordIds,
  trashOwnedRecordIdsExceptKey,
} from './storage-requests.ts';
import {
  getPiCostViewVersion,
  type HomeSessionSort,
  type HomeSortDirection,
  object,
  type RecordBodies,
  type RecordSummary,
  type RequestBody,
  type SessionCostTotal,
} from './storage-types.ts';

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function agentSourceArtifactExists(
  row: Pick<AgentSourceRow, 'artifactKind' | 'dir' | 'path'>,
): boolean {
  try {
    return existsSync(row.artifactKind === 'dir' ? row.dir : row.path);
  } catch {
    return false;
  }
}

function pickPreferredAgentSource(
  rows: readonly AgentSourceRow[],
  preferredIds: ReadonlySet<string> = new Set(),
): AgentSourceRow | undefined {
  const available = rows.filter((row) => row.status === 'available');
  if (available.length <= 1) return available[0];
  return (
    available.find((row) => preferredIds.has(row.id)) ??
    available.find(agentSourceArtifactExists) ??
    available[0]
  );
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  if (!hasTable(db, table)) return false;
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

type PreloadedArchivedHomeState = {
  hasDeletedSessionCosts: boolean;
  hasCoverage: boolean;
  archivedHistory: ArchivedHistoryCoverage;
  archivedSourceIds: Set<string>;
};

function loadArchivedHomeState(db: DatabaseSync): PreloadedArchivedHomeState {
  const hasDeletedSessionCosts = hasTable(db, 'deleted_session_costs');
  const hasCoverage = hasDeletedSessionCosts && hasColumn(db, 'deleted_session_costs', 'coverage');
  const archivedHistory: ArchivedHistoryCoverage = new Map();
  const archivedSourceIds = new Set<string>();
  if (!hasDeletedSessionCosts) {
    return { hasDeletedSessionCosts, hasCoverage, archivedHistory, archivedSourceIds };
  }
  for (const row of db
    .prepare(
      `SELECT source_id${hasCoverage ? ', coverage' : ', NULL AS coverage'} FROM deleted_session_costs`,
    )
    .all() as Array<{ source_id?: unknown; coverage?: unknown }>) {
    mergeArchivedHistoryCoverage(archivedHistory, coverageMapForRow(row));
    if (row.source_id !== null && row.source_id !== undefined) {
      archivedSourceIds.add(String(row.source_id));
    }
  }
  for (const sourceId of archivedHistory.keys()) archivedSourceIds.add(sourceId);
  return { hasDeletedSessionCosts, hasCoverage, archivedHistory, archivedSourceIds };
}

function otherArchivedCoverage(
  ctx: StorageHomeContext,
  excludeKey: string,
): ArchivedHistoryCoverage {
  const coverage: ArchivedHistoryCoverage = new Map();
  for (const row of ctx.db
    .prepare('SELECT source_id, coverage FROM deleted_session_costs WHERE key<>?')
    .all(excludeKey) as Array<{ source_id?: unknown; coverage?: unknown }>) {
    const primary =
      row.source_id !== null && row.source_id !== undefined ? String(row.source_id) : null;
    mergeArchivedHistoryCoverage(coverage, decodeArchivedHistoryCoverage(row.coverage, primary));
  }
  return coverage;
}

function coverageMapForRow(row: {
  source_id?: unknown;
  coverage?: unknown;
}): ArchivedHistoryCoverage {
  const primary =
    row.source_id !== null && row.source_id !== undefined ? String(row.source_id) : null;
  return decodeArchivedHistoryCoverage(row.coverage, primary);
}

function otherArchivedCoversSource(
  ctx: StorageHomeContext,
  sourceId: string,
  excludeKey: string,
): boolean {
  for (const row of ctx.db
    .prepare('SELECT source_id, coverage FROM deleted_session_costs WHERE key<>?')
    .all(excludeKey) as Array<{ source_id?: unknown; coverage?: unknown }>) {
    if (coverageMapForRow(row).has(sourceId)) return true;
  }
  return false;
}

function subtractSessionCostTotals(
  total: SessionCostTotal,
  part: SessionCostTotal,
): SessionCostTotal {
  const modelUsage = new Map<string, ModelUsage>();
  for (const item of total.modelUsage ?? []) {
    modelUsage.set(JSON.stringify([item.day, item.provider, item.model]), { ...item });
  }
  for (const item of part.modelUsage ?? []) {
    const key = JSON.stringify([item.day, item.provider, item.model]);
    const bucket = modelUsage.get(key);
    if (!bucket) continue;
    bucket.tokens = Math.max(0, bucket.tokens - item.tokens);
    bucket.tokenCount = Math.max(0, bucket.tokenCount - item.tokenCount);
    bucket.amount = Math.max(0, bucket.amount - item.amount);
    bucket.costCount = Math.max(0, bucket.costCount - item.costCount);
    bucket.count = Math.max(0, bucket.count - item.count);
    if (
      bucket.tokens === 0 &&
      bucket.tokenCount === 0 &&
      bucket.amount === 0 &&
      bucket.costCount === 0 &&
      bucket.count === 0
    )
      modelUsage.delete(key);
  }
  return {
    amount: Math.max(0, total.amount - part.amount),
    covered: Math.max(0, total.covered - part.covered),
    count: Math.max(0, total.count - part.count),
    inputTokens: Math.max(0, total.inputTokens - part.inputTokens),
    outputTokens: Math.max(0, total.outputTokens - part.outputTokens),
    totalTokens: Math.max(0, total.totalTokens - part.totalTokens),
    cachedTokens: Math.max(0, total.cachedTokens - part.cachedTokens),
    pairedInputTokens: Math.max(0, total.pairedInputTokens - part.pairedInputTokens),
    inputCount: Math.max(0, total.inputCount - part.inputCount),
    outputCount: Math.max(0, total.outputCount - part.outputCount),
    totalCount: Math.max(0, total.totalCount - part.totalCount),
    cachedCount: Math.max(0, total.cachedCount - part.cachedCount),
    modelUsage: [...modelUsage.values()].sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    ),
  };
}

export type StorageHomeContext = {
  db: DatabaseSync;
  content: ContentStore;
  homeWorker: boolean;
  hasPiProvider: boolean;
  deferCostWrites: boolean;
  home(): HomeIndex;
  transaction<T>(fn: () => T, budgetMs?: number): T;
  readTransaction<T>(fn: () => T): T;
  clearOverviewSnapshot(invalidate?: boolean): void;
  bumpOverviewRevision(): void;
  releaseRecordBodies(records: readonly RecordBodies[]): void;
  snapshotSessionCostTotal(
    key: string,
    sessionId: string,
    sourceId: string | null,
    isConflictRow: boolean,
  ): SessionCostTotal;
  snapshotSessionRecordsCostTotal(
    sessionId: string,
    sourceId: string | null,
    recordIds: ReadonlySet<string>,
    providedHistory?: Array<Record<string, unknown>>,
  ): SessionCostTotal;
  sourceHistoryCoverage(sourceId: string): string[];
  listPiCostRecords(sourceId: string): Array<Record<string, unknown>>;
  list(
    sessionIds?: string[],
    persist?: boolean,
    limit?: number,
    excludeCapturedTrash?: boolean,
    includeTrashRecords?: boolean,
  ): RecordSummary[];
  listPiSources(filter?: string | string[]): Array<Record<string, unknown>>;
  restore(snapshot: string | number): RequestBody;
};

export type HomeSessionDeleteInput =
  | Array<{ sessionId: string; sourceId?: string | null; key?: string }>
  | {
      allMatching: true;
      query?: string;
      cwd?: string;
      kind?: HomeSessionDeleteKind;
      model?: string;
      provider?: string;
      filter?: HomeSessionDeleteFilter;
      agent?: HomeSessionAgentFilter;
      env?: HomeSessionEnvFilter;
    };

export interface HomeDeletePiSourceCandidate {
  key: string;
  sessionId: string;
  sourceId: string;
  path: string;
  root: string;
  identity: string | null;
  isConflictRow: boolean;
  inProgress: boolean;
}

export interface PreservedPiArchive {
  sessionId: string;
  sourceId: string;
  path: string;
  root: string;
  identity: string | null;
  archive: ArchivedPiFileMeta;
}

export interface HomeDeleteAgentSourceCandidate {
  key: string;
  agent: KnownAgentId;
  sessionId: string;
  sourceId: string;
  path: string;
  dir: string;
  root: string;
  backend: string;
  artifactKind: AgentArtifactKind;
  identity: string;
  size: number;
  mtimeMs: number;
  inProgress: boolean;
}

export interface HomeDeleteDshSourceCandidate {
  key: string;
  sessionId: string;
  sourceId: string;
  path: string;
  dir: string;
  root: string;
  backend: 'jsonl' | 'sqlite';
  identity: string;
  size: number;
  mtimeMs: number;
  inProgress: boolean;
}

export interface DeleteHomeSessionsOptions {
  archivedPiFiles?: Record<string, ArchivedPiFileMeta>;
  archivedDshFiles?: Record<string, ArchivedDshDirMeta>;
  archivedAgentFiles?: Record<string, ArchivedLocalMeta>;
  preservedPiArchives?: PreservedPiArchive[];
  skipKeys?: string[];
  skipSessions?: string[];
}

export function resolveHomeDeleteAgentSources(
  ctx: StorageHomeContext,
  input: HomeSessionDeleteInput,
): HomeDeleteAgentSourceCandidate[] {
  ctx.home();
  if (!hasTable(ctx.db, 'agent_sources')) return [];
  return ctx.readTransaction(() => {
    const targets = Array.isArray(input)
      ? input
      : ctx
          .home()
          .matchingSelectableTargets(
            input.query ?? '',
            'active',
            input.cwd ?? '',
            input.kind ?? 'all',
            input.model ?? '',
            input.provider ?? '',
            input.filter ?? '',
            input.agent ?? '',
            input.env ?? '',
          );
    const seen = new Set<string>();
    const results: HomeDeleteAgentSourceCandidate[] = [];
    for (const target of targets) {
      const sessionId = target.sessionId;
      if (!sessionId) continue;
      const agentRows = listAgentSources(ctx.db, { sessionIds: [sessionId] });
      const matched = pickPreferredAgentSource(agentRows);
      if (!matched || seen.has(matched.id)) continue;
      seen.add(matched.id);
      const inProgress = Boolean(
        ctx.db
          .prepare("SELECT 1 FROM records WHERE session_id=? AND status='in_progress'")
          .get(sessionId),
      );
      results.push({
        key: `session:${sessionId}`,
        agent: matched.agent,
        sessionId,
        sourceId: matched.id,
        path: matched.path,
        dir: matched.dir,
        root: matched.root,
        backend: matched.backend,
        artifactKind: matched.artifactKind,
        identity: matched.identity,
        size: matched.size,
        mtimeMs: matched.mtimeMs,
        inProgress,
      });
    }
    return results;
  });
}

export function resolveHomeDeleteDshSources(
  ctx: StorageHomeContext,
  input: HomeSessionDeleteInput,
): HomeDeleteDshSourceCandidate[] {
  return resolveHomeDeleteAgentSources(ctx, input)
    .filter((candidate) => candidate.agent === 'dsh')
    .map((candidate) => ({
      key: candidate.key,
      sessionId: candidate.sessionId,
      sourceId: candidate.sourceId,
      path: candidate.path,
      dir: candidate.dir,
      root: candidate.root,
      backend: candidate.backend === 'sqlite' ? 'sqlite' : 'jsonl',
      identity: candidate.identity,
      size: candidate.size,
      mtimeMs: candidate.mtimeMs,
      inProgress: candidate.inProgress,
    }));
}

export function resolveHomeDeletePiSources(
  ctx: StorageHomeContext,
  input: HomeSessionDeleteInput,
): HomeDeletePiSourceCandidate[] {
  ctx.home();
  return ctx.readTransaction(() => {
    const targets = Array.isArray(input)
      ? input
      : ctx
          .home()
          .matchingSelectableTargets(
            input.query ?? '',
            'active',
            input.cwd ?? '',
            input.kind ?? 'all',
            input.model ?? '',
            input.provider ?? '',
            input.filter ?? '',
            input.agent ?? '',
            input.env ?? '',
          );
    const seen = new Set<string>();
    const results: HomeDeletePiSourceCandidate[] = [];
    for (const target of targets) {
      const sessionId = target.sessionId;
      if (!sessionId) continue;
      const requestedSourceId =
        typeof target.sourceId === 'string' && target.sourceId ? target.sourceId : null;
      const activeSources = ctx.db
        .prepare(
          "SELECT id, session_id, path, root, identity, status FROM pi_sources WHERE session_id=? AND status<>'cleaned'",
        )
        .all(sessionId);
      const availableSources = activeSources.filter((row) => row.status === 'available');
      const matchedAvailable = requestedSourceId
        ? availableSources.find((row) => String(row.id) === requestedSourceId)
        : availableSources.length === 1
          ? availableSources[0]
          : undefined;
      if (!matchedAvailable) continue;
      const sourceId = String(matchedAvailable.id);
      if (seen.has(sourceId)) continue;
      seen.add(sourceId);
      const isConflictRow = Boolean(
        activeSources.length > 1 &&
          requestedSourceId !== null &&
          target.key === `source:${requestedSourceId}`,
      );
      const key = isConflictRow ? `source:${sourceId}` : `session:${sessionId}`;
      const inProgress =
        !isConflictRow &&
        Boolean(
          ctx.db
            .prepare("SELECT 1 FROM records WHERE session_id=? AND status='in_progress'")
            .get(sessionId),
        );
      results.push({
        key,
        sessionId,
        sourceId,
        path: String(matchedAvailable.path),
        root: String(matchedAvailable.root),
        identity: matchedAvailable.identity === null ? null : String(matchedAvailable.identity),
        isConflictRow,
        inProgress,
      });
    }
    return results;
  });
}

export function deleteHomeSessions(
  ctx: StorageHomeContext,
  input: HomeSessionDeleteInput,
  options: DeleteHomeSessionsOptions = {},
): {
  deleted: string[];
  purged: Array<{ sessionId: string; sourceId: string; path: string }>;
  blocked: string[];
} {
  ctx.home();
  const skipKeySet = new Set(options.skipKeys ?? []);
  const skipSessionSet = new Set(options.skipSessions ?? []);
  const archivedPiFiles = options.archivedPiFiles ?? {};
  const archivedDshFiles = options.archivedDshFiles ?? {};
  const archivedAgentFiles = options.archivedAgentFiles ?? {};
  const archivedAgentIds = new Set([
    ...Object.keys(archivedAgentFiles),
    ...Object.keys(archivedDshFiles),
  ]);
  const preservedPiArchives = options.preservedPiArchives ?? [];
  const targets = Array.isArray(input)
    ? input
    : ctx
        .home()
        .matchingSelectableTargets(
          input.query ?? '',
          'active',
          input.cwd ?? '',
          input.kind ?? 'all',
          input.model ?? '',
          input.provider ?? '',
          input.filter ?? '',
          input.agent ?? '',
          input.env ?? '',
        );
  const deleted: string[] = [];
  const purged: Array<{ sessionId: string; sourceId: string; path: string }> = [];
  const blocked: string[] = [];
  const touchedSessions = new Set<string>();
  const now = Date.now();
  const deletedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + trashRetentionMs).toISOString();
  const compactSource = (
    source: Record<string, unknown> | undefined,
    fallback: { id: string; sessionId: string; path: string; root: string },
    conflict: boolean,
  ) => ({
    id: fallback.id,
    sessionId: fallback.sessionId,
    path: fallback.path,
    root: fallback.root,
    status: 'available',
    ...(typeof source?.replies === 'number' ? { replies: source.replies } : {}),
    ...(source?.temporary === true ? { temporary: true } : {}),
    conflict,
    hidden: false,
  });
  const recordDeletedRequests = (
    sessionId: string,
    preservePiHistory: boolean,
    excludeIds: ReadonlySet<string> = new Set(),
  ) => {
    const filter = preservePiHistory
      ? " AND COALESCE(json_extract(summary,'$.source'),'')<>'pi-history'"
      : '';
    const excluded = JSON.stringify([...excludeIds]);
    ctx.db
      .prepare(
        `INSERT OR IGNORE INTO deleted_requests(id) SELECT id FROM records WHERE session_id=? AND id NOT IN (SELECT value FROM json_each(?))${filter}`,
      )
      .run(sessionId, excluded);
    ctx.db
      .prepare(
        `INSERT OR IGNORE INTO deleted_requests(id)
          SELECT json_extract(summary,'$.piRequestId') FROM records WHERE session_id=? AND id NOT IN (SELECT value FROM json_each(?))${filter}
          AND json_type(summary,'$.piRequestId')='text'`,
      )
      .run(sessionId, excluded);
    if (!preservePiHistory) {
      ctx.db
        .prepare(
          `INSERT OR IGNORE INTO deleted_requests(id)
            SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
            WHERE records.session_id=? AND records.id NOT IN (SELECT value FROM json_each(?)) AND merged.type='text'`,
        )
        .run(sessionId, excluded);
    }
    ctx.db
      .prepare(
        `INSERT OR IGNORE INTO deleted_requests(id)
          SELECT merged.value FROM records, json_each(records.summary,'$.dshMergedHistoryIds') merged
          WHERE records.session_id=? AND records.id NOT IN (SELECT value FROM json_each(?)) AND merged.type='text'`,
      )
      .run(sessionId, excluded);
  };
  const clearCostTotals = (sessionId: string, sourceId?: string) => {
    const sourceIds = ctx.db
      .prepare('SELECT id FROM pi_sources WHERE session_id=?')
      .all(sessionId)
      .map((row) => String(row.id));
    const scopes = [
      sourceId ? `source:${sourceId}` : '',
      sourceId ? `row:source:${sourceId}` : '',
      `session:${sessionId}`,
      'clones:global',
      'clones:group',
    ];
    for (const id of sourceIds) {
      scopes.push(`source:${id}`, `row:source:${id}`);
    }
    ctx.db
      .prepare(
        `DELETE FROM session_cost_totals WHERE scope IN (SELECT value FROM json_each(?)) OR scope LIKE 'clone:source:%'`,
      )
      .run(JSON.stringify([...new Set(scopes.filter(Boolean))]));
  };
  const upsertTrash = ctx.db.prepare(
    `INSERT INTO session_trash(key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at,record_ids)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET
        kind=excluded.kind,session_id=excluded.session_id,source_id=excluded.source_id,
        path=excluded.path,root=excluded.root,identity=excluded.identity,
        summary=excluded.summary,deleted_at=excluded.deleted_at,expires_at=excluded.expires_at,
        record_ids=excluded.record_ids`,
  );
  const upsertDeletedCost = ctx.db.prepare(
    `INSERT INTO deleted_session_costs(key,session_id,source_id,summary,deleted_at,coverage)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET
        session_id=excluded.session_id,source_id=excluded.source_id,
        summary=excluded.summary,deleted_at=excluded.deleted_at,
        coverage=excluded.coverage`,
  );
  const coverageForSource = (sourceId: string | null): string | null => {
    if (!sourceId) return null;
    try {
      return JSON.stringify(ctx.sourceHistoryCoverage(sourceId));
    } catch {
      return null;
    }
  };
  let mutated = false;
  const deletedBodies: RecordBodies[] = [];
  const piBodyIds: number[] = [];
  const removeRecords = ctx.db.prepare(
    `DELETE FROM records WHERE session_id=? AND id NOT IN (SELECT value FROM json_each(?))
      RETURNING request,forwarded_request,response,raw_response`,
  );
  const readPiBodies = ctx.db.prepare('SELECT body FROM pi_entry_bodies WHERE source_id=?');
  ctx.transaction(() => {
    const sourceSnapshots = new Map<
      string,
      {
        activeSources: Array<Record<string, unknown>>;
        availableSources: Array<Record<string, unknown>>;
      }
    >();
    const readSourceSnapshot = (sessionId: string) => {
      const cached = sourceSnapshots.get(sessionId);
      if (cached) return cached;
      const activeSources = ctx.db
        .prepare(
          "SELECT id, session_id, path, root, identity, status FROM pi_sources WHERE session_id=? AND status<>'cleaned'",
        )
        .all(sessionId) as Array<Record<string, unknown>>;
      const snapshot = {
        activeSources,
        availableSources: activeSources.filter((row) => row.status === 'available'),
      };
      sourceSnapshots.set(sessionId, snapshot);
      return snapshot;
    };
    const cleanedSourceIds = new Set<string>();
    for (const target of targets) {
      const sessionId = target.sessionId;
      if (!sessionId) continue;
      if (skipSessionSet.has(sessionId)) continue;
      if (target.key && skipKeySet.has(target.key)) continue;
      const requestedSourceId =
        typeof target.sourceId === 'string' && target.sourceId ? target.sourceId : null;
      const { activeSources, availableSources } = readSourceSnapshot(sessionId);
      const matchedAvailable = requestedSourceId
        ? availableSources.find((row) => String(row.id) === requestedSourceId)
        : availableSources.length === 1
          ? availableSources[0]
          : undefined;
      const isConflictRow = Boolean(
        matchedAvailable &&
          activeSources.length > 1 &&
          requestedSourceId !== null &&
          target.key === `source:${requestedSourceId}`,
      );
      if (
        !isConflictRow &&
        ctx.db
          .prepare("SELECT 1 FROM records WHERE session_id=? AND status='in_progress'")
          .get(sessionId)
      ) {
        blocked.push(sessionId);
        continue;
      }
      if (matchedAvailable) {
        const sourceId = String(matchedAvailable.id);
        if (cleanedSourceIds.has(sourceId)) continue;
        const capturedTrashed = Boolean(
          ctx.db
            .prepare("SELECT 1 FROM session_trash WHERE session_id=? AND kind='loom' LIMIT 1")
            .get(sessionId),
        );
        let key = isConflictRow ? `source:${sourceId}` : `session:${sessionId}`;
        if (!isConflictRow && capturedTrashed) {
          const colliding = ctx.db.prepare('SELECT kind FROM session_trash WHERE key=?').get(key) as
            | { kind?: unknown }
            | undefined;
          if (colliding && String(colliding.kind) === 'loom') key = `source:${sourceId}`;
        }
        if (!isConflictRow) {
          const existingTrash = ctx.db
            .prepare('SELECT kind, source_id FROM session_trash WHERE key=?')
            .get(key) as { kind?: unknown; source_id?: unknown } | undefined;
          if (
            existingTrash &&
            String(existingTrash.kind) === 'pi' &&
            existingTrash.source_id !== null &&
            existingTrash.source_id !== undefined &&
            String(existingTrash.source_id) !== sourceId
          ) {
            renameCollidingPiTrashRow(ctx, sessionId);
            if (ctx.db.prepare('SELECT 1 FROM session_trash WHERE key=?').get(key))
              key = `source:${sourceId}`;
          }
          const existingCost = ctx.db
            .prepare('SELECT source_id FROM deleted_session_costs WHERE key=?')
            .get(key) as { source_id?: unknown } | undefined;
          if (
            existingCost &&
            (existingCost.source_id === null ||
              existingCost.source_id === undefined ||
              String(existingCost.source_id) !== sourceId)
          )
            key = `source:${sourceId}`;
        }
        if (skipKeySet.has(key)) continue;
        const archivedMeta = archivedPiFiles[sourceId];
        const existingRow = ctx.db
          .prepare('SELECT summary FROM home_session_rows WHERE key=?')
          .get(key);
        const computedRows = existingRow ? undefined : buildHomeRows(ctx, sessionId, false);
        const snapshot = existingRow
          ? (JSON.parse(String(existingRow.summary)) as HomeSessionRow)
          : (computedRows?.find((row) => row.key === key) ??
            computedRows?.find((row) => row.sourceId === sourceId));
        const fallback = {
          id: sourceId,
          sessionId,
          path: String(matchedAvailable.path),
          root: String(matchedAvailable.root),
        };
        const sourceCwdRow = ctx.db
          .prepare(
            `SELECT NULLIF(TRIM(json_extract(g.checkpoint, '$.header.cwd')), '') AS cwd
              FROM pi_sources s JOIN pi_generations g
              ON g.source_id = s.id AND g.generation = s.active_generation
              WHERE s.id = ?`,
          )
          .get(sourceId) as { cwd?: string | null } | undefined;
        const snapshotCwd =
          (typeof snapshot?.cwd === 'string' && snapshot.cwd.trim() ? snapshot.cwd.trim() : null) ??
          (typeof sourceCwdRow?.cwd === 'string' && sourceCwdRow.cwd.trim()
            ? sourceCwdRow.cwd.trim()
            : null);
        const rowConflict = isConflictRow || Boolean(snapshot?.conflict);
        const homeSnapshot: HomeSessionRow = snapshot
          ? {
              key,
              sessionId,
              sourceId,
              conflict: rowConflict,
              ...(snapshotCwd ? { cwd: snapshotCwd } : {}),
              sessionName: snapshot.sessionName ?? null,
              firstUser: snapshot.firstUser ?? null,
              ...(snapshot.titleResolved ? { titleResolved: true } : {}),
              ...(snapshot.client ? { client: snapshot.client } : {}),
              ...(snapshot.origin ? { origin: snapshot.origin } : {}),
              ...(snapshot.parentSession ? { parentSession: snapshot.parentSession } : {}),
              ...(snapshot.piCapture ? { piCapture: snapshot.piCapture } : {}),
              question: snapshot.question ?? null,
              requests: snapshot.requests,
              interrupted: snapshot.interrupted,
              tokens: snapshot.tokens,
              tokenCount: snapshot.tokenCount,
              model: snapshot.model,
              updated: snapshot.updated,
              cost: snapshot.cost,
              source: compactSource(snapshot.source, fallback, rowConflict),
              loomDeleted: true,
              trashKind: 'pi',
              deletedAt,
              expiresAt,
              ...(archivedMeta ? { piFileArchived: archivedMeta } : {}),
            }
          : {
              key,
              sessionId,
              sourceId,
              conflict: rowConflict,
              ...(snapshotCwd ? { cwd: snapshotCwd } : {}),
              sessionName: null,
              firstUser: null,
              question: null,
              requests: 0,
              interrupted: 0,
              tokens: null,
              tokenCount: 0,
              model: null,
              updated: null,
              cost: { amount: 0, covered: 0, count: 0 },
              source: compactSource(undefined, fallback, rowConflict),
              loomDeleted: true,
              trashKind: 'pi',
              deletedAt,
              expiresAt,
              ...(archivedMeta ? { piFileArchived: archivedMeta } : {}),
            };
        // Records held by a Loom trash snapshot stay in the database and remain covered by that
        // row's snapshot; only records not owned by the snapshot are removed with this source.
        let archivedSourceAlready = false;
        let archivedSourceCoverage: Set<string> | null | undefined;
        if (sourceId) {
          const archivedCoverage: ArchivedHistoryCoverage = new Map();
          for (const row of ctx.db
            .prepare(
              `SELECT source_id, coverage FROM deleted_session_costs
                WHERE key IN (SELECT key FROM session_trash WHERE session_id=? AND kind='loom')`,
            )
            .all(sessionId) as Array<{ source_id?: unknown; coverage?: unknown }>) {
            mergeArchivedHistoryCoverage(archivedCoverage, coverageMapForRow(row));
          }
          if (archivedCoverage.has(sourceId)) {
            archivedSourceAlready = true;
            archivedSourceCoverage = archivedCoverage.get(sourceId);
          }
        }
        const emptyIds = new Set<string>();
        let deletedRecordIds = emptyIds;
        if (capturedTrashed && !isConflictRow) {
          const otherOwned = new Set(trashOwnedRecordIdsExceptKey(ctx.db, [sessionId], key));
          deletedRecordIds = new Set(
            (
              ctx.db.prepare('SELECT id FROM records WHERE session_id=?').all(sessionId) as Array<{
                id?: unknown;
              }>
            )
              .map((row) => String(row.id))
              .filter((id) => !otherOwned.has(id)),
          );
        }
        let existingCostRow = ctx.db
          .prepare('SELECT source_id, coverage, summary FROM deleted_session_costs WHERE key=?')
          .get(key) as { source_id?: unknown; coverage?: unknown; summary?: unknown } | undefined;
        // A purged Pi row can leave its archived cost behind under the old trash key. Re-key that
        // orphan onto the new Pi row so the row displays the retained cost instead of a ghost row.
        if (!existingCostRow && sourceId && !isConflictRow) {
          const orphan = ctx.db
            .prepare(
              `SELECT key, source_id, coverage, summary FROM deleted_session_costs
                WHERE session_id=? AND (source_id=? OR source_id IS NULL)
                  AND key NOT IN (SELECT key FROM session_trash)
                ORDER BY (source_id IS NULL), deleted_at DESC, key LIMIT 1`,
            )
            .get(sessionId, sourceId) as
            | { key?: unknown; source_id?: unknown; coverage?: unknown; summary?: unknown }
            | undefined;
          if (orphan) {
            ctx.db
              .prepare('UPDATE deleted_session_costs SET key=? WHERE key=?')
              .run(key, String(orphan.key));
            existingCostRow = orphan;
          }
        }
        const existingTrashAtKey = Boolean(
          ctx.db.prepare('SELECT 1 FROM session_trash WHERE key=?').get(key),
        );
        const existingSourceId =
          existingCostRow?.source_id === null || existingCostRow?.source_id === undefined
            ? null
            : String(existingCostRow.source_id);
        const existingCoverageMap = existingCostRow
          ? coverageMapForRow(existingCostRow)
          : new Map<string, Set<string> | null>();
        const mergeExisting = Boolean(
          existingCostRow?.summary &&
            (!existingTrashAtKey || !capturedTrashed) &&
            (existingSourceId === null ||
              existingSourceId === sourceId ||
              existingCoverageMap.has(sourceId)),
        );
        const existingCoverageForSource = mergeExisting
          ? existingCoverageMap.get(sourceId)
          : undefined;
        let uncoveredHistory: Array<Record<string, unknown>> = [];
        let uncoveredHistoryKeys: string[] = [];
        if (capturedTrashed) {
          let piHistory: Array<Record<string, unknown>> = [];
          try {
            piHistory = ctx.listPiCostRecords(sourceId);
          } catch {
            piHistory = [];
          }
          const coverages: Array<Set<string> | null | undefined> = [];
          if (archivedSourceAlready) coverages.push(archivedSourceCoverage);
          const other = otherArchivedCoverage(ctx, key).get(sourceId);
          if (other !== undefined) coverages.push(other);
          let allCovered = false;
          const coveredKeys = new Set<string>();
          for (const coverage of coverages) {
            if (coverage === null) allCovered = true;
            else if (coverage) for (const recordKey of coverage) coveredKeys.add(recordKey);
          }
          uncoveredHistory = allCovered
            ? []
            : piHistory.filter((record) => !coveredKeys.has(piHistoryRecordKey(record)));
          if (existingCoverageForSource !== undefined) {
            uncoveredHistory =
              existingCoverageForSource === null
                ? []
                : uncoveredHistory.filter(
                    (record) => !existingCoverageForSource.has(piHistoryRecordKey(record)),
                  );
          }
          uncoveredHistoryKeys = uncoveredHistory.map(piHistoryRecordKey);
        }
        // Clear the active scope cache before taking a snapshot so a prewarmed overview cannot
        // leak into it.
        clearCostTotals(sessionId, sourceId);
        let costSnapshot: SessionCostTotal | undefined;
        let rescanSnapshot: SessionCostTotal | undefined;
        if (capturedTrashed) {
          if (archivedSourceAlready) {
            costSnapshot =
              deletedRecordIds.size > 0 || uncoveredHistory.length > 0
                ? ctx.snapshotSessionRecordsCostTotal(
                    sessionId,
                    sourceId,
                    deletedRecordIds,
                    uncoveredHistory,
                  )
                : summarizeCostRecords([]);
          } else {
            costSnapshot = ctx.snapshotSessionRecordsCostTotal(
              sessionId,
              sourceId,
              deletedRecordIds,
              uncoveredHistory,
            );
          }
        } else {
          let piHistory: Array<Record<string, unknown>> = [];
          try {
            piHistory = ctx.listPiCostRecords(sourceId);
          } catch {
            piHistory = [];
          }
          const otherCoverage = otherArchivedCoverage(ctx, key).get(sourceId);
          const allCovered = existingCoverageForSource === null || otherCoverage === null;
          const coveredKeys = new Set<string>();
          for (const coverage of [existingCoverageForSource, otherCoverage]) {
            if (coverage) for (const recordKey of coverage) coveredKeys.add(recordKey);
          }
          const providedHistory = allCovered
            ? []
            : piHistory.filter((record) => !coveredKeys.has(piHistoryRecordKey(record)));
          const otherOwned = new Set(trashOwnedRecordIdsExceptKey(ctx.db, [sessionId], key));
          const recordIds = isConflictRow
            ? new Set<string>()
            : new Set(
                (
                  ctx.db
                    .prepare('SELECT id FROM records WHERE session_id=?')
                    .all(sessionId) as Array<{
                    id?: unknown;
                  }>
                )
                  .map((row) => String(row.id))
                  .filter((id) => !otherOwned.has(id)),
              );
          costSnapshot = ctx.snapshotSessionRecordsCostTotal(
            sessionId,
            sourceId,
            recordIds,
            providedHistory,
          );
          if (archivedMeta && sourceId && (recordIds.size > 0 || providedHistory.length > 0)) {
            const historyIds = new Set<string>();
            if (recordIds.size > 0) {
              for (const row of ctx.db
                .prepare(
                  `SELECT id FROM records WHERE session_id=?
                    AND json_extract(summary,'$.source')='pi-history'
                    AND json_extract(summary,'$.piHistory.sourceId')=?`,
                )
                .all(sessionId, sourceId) as Array<{ id?: unknown }>) {
                const id = String(row.id);
                if (recordIds.has(id)) historyIds.add(id);
              }
            }
            if (historyIds.size > 0 || providedHistory.length > 0) {
              rescanSnapshot = ctx.snapshotSessionRecordsCostTotal(
                sessionId,
                sourceId,
                historyIds,
                providedHistory,
              );
            }
          }
        }
        let archivedSnapshot = costSnapshot ?? summarizeCostRecords([]);
        let archivedCoverage: string | null =
          capturedTrashed && archivedSourceAlready
            ? JSON.stringify(uncoveredHistoryKeys)
            : coverageForSource(sourceId);
        let rescanCosts: Record<string, SessionCostTotal> = {};
        if (existingCostRow?.summary) {
          try {
            const previous = JSON.parse(String(existingCostRow.summary)) as {
              rescanCosts?: unknown;
            };
            if (previous.rescanCosts && typeof previous.rescanCosts === 'object')
              rescanCosts = { ...(previous.rescanCosts as Record<string, SessionCostTotal>) };
          } catch {
            /* Keep the fresh snapshot when an archived summary cannot be parsed. */
          }
        }
        if (
          archivedMeta &&
          sourceId &&
          rescanSnapshot &&
          (rescanSnapshot.count > 0 || rescanSnapshot.amount > 0)
        )
          rescanCosts[sourceId] = rescanSnapshot;
        if (mergeExisting && existingCostRow?.summary) {
          if (
            existingSourceId === null ||
            existingSourceId === sourceId ||
            existingCoverageMap.has(sourceId)
          ) {
            try {
              const previous = JSON.parse(String(existingCostRow.summary)) as SessionCostTotal;
              archivedSnapshot = mergeSessionCostTotals(previous, archivedSnapshot);
              const mergedCoverage = new Map(existingCoverageMap);
              mergeArchivedHistoryCoverage(
                mergedCoverage,
                decodeArchivedHistoryCoverage(archivedCoverage, sourceId),
              );
              archivedCoverage = encodeArchivedHistoryCoverage(
                mergedCoverage,
                sourceId ?? existingSourceId,
              ).coverage;
            } catch {
              /* Keep the fresh snapshot when an archived summary cannot be parsed. */
            }
          }
        }
        const archivedSummaryJson = JSON.stringify(
          Object.keys(rescanCosts).length > 0
            ? { ...archivedSnapshot, rescanCosts }
            : archivedSnapshot,
        );
        if (capturedTrashed && archivedSourceAlready) {
          upsertDeletedCost.run(
            key,
            sessionId,
            sourceId,
            archivedSummaryJson,
            deletedAt,
            archivedCoverage,
          );
          homeSnapshot.cost = {
            amount: archivedSnapshot.amount,
            covered: archivedSnapshot.covered,
            count: archivedSnapshot.count,
          };
        } else if (archivedSnapshot.count > 0 || archivedSnapshot.amount > 0) {
          upsertDeletedCost.run(
            key,
            sessionId,
            sourceId,
            archivedSummaryJson,
            deletedAt,
            archivedCoverage,
          );
          homeSnapshot.cost = {
            amount: archivedSnapshot.amount,
            covered: archivedSnapshot.covered,
            count: archivedSnapshot.count,
          };
        } else if (existingCostRow?.summary) {
          try {
            const preserved = JSON.parse(String(existingCostRow.summary)) as SessionCostTotal;
            homeSnapshot.cost = {
              amount: preserved.amount,
              covered: preserved.covered,
              count: preserved.count,
            };
          } catch {
            homeSnapshot.cost = { amount: 0, covered: 0, count: 0 };
          }
        }
        if (
          !existingCostRow?.summary &&
          archivedSnapshot.count === 0 &&
          archivedSnapshot.amount === 0
        ) {
          homeSnapshot.cost = { amount: 0, covered: 0, count: 0 };
        }
        // Keep Pi history rows with archived trash entries until restore/purge so an
        // identity-changing archive restore can distinguish covered history cost from retained
        // record cost. Plain deletes keep purging Pi history immediately.
        const retainPiHistory = capturedTrashed || Boolean(archivedMeta);
        if (capturedTrashed && !isConflictRow) {
          homeSnapshot.requests = Number(
            ctx.db
              .prepare(
                `SELECT COUNT(*) AS n FROM records WHERE session_id=?
                  AND id IN (SELECT value FROM json_each(?))`,
              )
              .get(sessionId, JSON.stringify([...deletedRecordIds]))?.n ?? 0,
          );
        }
        if (!isConflictRow) {
          if (!capturedTrashed) {
            const otherOwned = new Set(trashOwnedRecordIdsExceptKey(ctx.db, [sessionId], key));
            recordDeletedRequests(sessionId, true, otherOwned);
            for (const row of removeRecords.all(
              sessionId,
              JSON.stringify([...otherOwned]),
            ) as unknown as RecordBodies[])
              deletedBodies.push(row);
          }
          ctx.db.prepare('DELETE FROM pi_hidden WHERE session_id=?').run(sessionId);
        }
        if (!retainPiHistory) {
          for (const row of readPiBodies.all(sourceId)) {
            if (row.body != null) piBodyIds.push(Number(row.body));
          }
        }
        ctx.db.prepare('DELETE FROM pi_cost_views WHERE source_id=?').run(sourceId);
        ctx.db.prepare('DELETE FROM pi_costs WHERE source_id=?').run(sourceId);
        if (!retainPiHistory) {
          ctx.db.prepare('DELETE FROM pi_generations WHERE source_id=?').run(sourceId);
        }
        ctx.db.prepare("UPDATE pi_sources SET status='cleaned' WHERE id=?").run(sourceId);
        cleanedSourceIds.add(sourceId);
        if (!isConflictRow) {
          ctx.db
            .prepare(
              `INSERT INTO pi_cleaned_sessions(session_id, cleaned_at) VALUES(?, ?)
                ON CONFLICT(session_id) DO UPDATE SET cleaned_at = CASE
                  WHEN excluded.cleaned_at > pi_cleaned_sessions.cleaned_at THEN excluded.cleaned_at
                  ELSE pi_cleaned_sessions.cleaned_at
                END`,
            )
            .run(sessionId, deletedAt);
        }
        upsertTrash.run(
          key,
          'pi',
          sessionId,
          sourceId,
          String(matchedAvailable.path),
          String(matchedAvailable.root),
          String(matchedAvailable.identity),
          JSON.stringify(homeSnapshot),
          deletedAt,
          expiresAt,
          capturedTrashed && deletedRecordIds.size > 0
            ? JSON.stringify([...deletedRecordIds])
            : null,
        );
        purged.push({ sessionId, sourceId, path: String(matchedAvailable.path) });
        touchedSessions.add(sessionId);
        mutated = true;
        continue;
      }
      // Local agent disk-backed session (DSH, Claude Code, Codex CLI, etc.): move into the 7-day
      // Trash, fence disk sync with agent_cleaned_sessions, and either archive/remove local files
      // or leave them intact on disk.
      const matchedAgent = hasTable(ctx.db, 'agent_sources')
        ? pickPreferredAgentSource(
            listAgentSources(ctx.db, { sessionIds: [sessionId] }),
            archivedAgentIds,
          )
        : undefined;
      if (matchedAgent) {
        const agentKey = `session:${sessionId}`;
        if (skipKeySet.has(agentKey)) continue;
        const isDsh = matchedAgent.agent === 'dsh';
        const legacyArchivedDsh = archivedDshFiles[matchedAgent.id];
        const archivedLocalMeta: ArchivedLocalMeta | undefined =
          archivedAgentFiles[matchedAgent.id] ??
          (legacyArchivedDsh ? { kind: 'dir', ...legacyArchivedDsh } : undefined);
        const archivedDshMeta: ArchivedDshDirMeta | undefined = isDsh
          ? (archivedDshFiles[matchedAgent.id] ??
            (archivedLocalMeta
              ? {
                  archiveName: archivedLocalMeta.archiveName,
                  sha256: archivedLocalMeta.sha256,
                  fileCount: archivedLocalMeta.fileCount,
                  originalBytes: archivedLocalMeta.originalBytes,
                  compressedBytes: archivedLocalMeta.compressedBytes,
                }
              : undefined))
          : undefined;
        const existingRow = ctx.db
          .prepare('SELECT summary FROM home_session_rows WHERE key=?')
          .get(agentKey);
        const computedRows = existingRow ? undefined : buildHomeRows(ctx, sessionId, false);
        const snapshot = existingRow
          ? (JSON.parse(String(existingRow.summary)) as HomeSessionRow)
          : computedRows?.find((row) => row.key === agentKey);
        const agentSourceSummary = {
          agent: matchedAgent.agent,
          id: matchedAgent.id,
          path: matchedAgent.path,
          dir: matchedAgent.dir,
          root: matchedAgent.root,
          backend: matchedAgent.backend,
          artifactKind: matchedAgent.artifactKind,
          status: 'available',
          replies: matchedAgent.replies,
          ...(matchedAgent.truncated ? { truncated: true } : {}),
        };
        const dshSourceSummary = isDsh
          ? {
              id: matchedAgent.id,
              path: matchedAgent.path,
              dir: matchedAgent.dir,
              root: matchedAgent.root,
              backend: (matchedAgent.backend === 'sqlite' ? 'sqlite' : 'jsonl') as
                | 'jsonl'
                | 'sqlite',
              status: 'available',
              replies: matchedAgent.replies,
              ...(matchedAgent.truncated ? { truncated: true } : {}),
            }
          : undefined;
        const trashKind: 'dsh' | 'agent' = isDsh ? 'dsh' : 'agent';
        const dshOrigin = parseDshOrigin(matchedAgent.origin);
        const dshParent = parseLoomParentSession(matchedAgent.parentSession);
        const homeSnapshot: HomeSessionRow = snapshot
          ? {
              ...snapshot,
              key: agentKey,
              sessionId,
              client: matchedAgent.agent,
              agentSource: agentSourceSummary,
              ...(dshSourceSummary ? { dshSource: dshSourceSummary } : {}),
              loomDeleted: true,
              trashKind,
              deletedAt,
              expiresAt,
              ...(archivedDshMeta ? { dshFileArchived: archivedDshMeta } : {}),
              ...(archivedLocalMeta ? { localFileArchived: archivedLocalMeta } : {}),
            }
          : {
              key: agentKey,
              sessionId,
              sourceId: null,
              conflict: false,
              ...(matchedAgent.cwd ? { cwd: matchedAgent.cwd } : {}),
              sessionName: matchedAgent.sessionName,
              firstUser: matchedAgent.firstUser,
              client: matchedAgent.agent,
              ...(dshOrigin ? { origin: dshOrigin } : {}),
              ...(dshParent ? { parentSession: dshParent } : {}),
              question: null,
              requests: 0,
              interrupted: 0,
              tokens: matchedAgent.totalTokens,
              tokenCount: matchedAgent.totalTokens ? matchedAgent.replies : 0,
              model: matchedAgent.lastModel,
              updated: matchedAgent.updatedAt,
              cost: { amount: 0, covered: 0, count: 0 },
              agentSource: agentSourceSummary,
              ...(dshSourceSummary ? { dshSource: dshSourceSummary } : {}),
              loomDeleted: true,
              trashKind,
              deletedAt,
              expiresAt,
              ...(archivedDshMeta ? { dshFileArchived: archivedDshMeta } : {}),
              ...(archivedLocalMeta ? { localFileArchived: archivedLocalMeta } : {}),
            };
        const otherOwned = new Set(trashOwnedRecordIdsExceptKey(ctx.db, [sessionId], agentKey));
        const ownedRecordIds = (
          ctx.db
            .prepare('SELECT id FROM records WHERE session_id=? ORDER BY created_at DESC, id DESC')
            .all(sessionId) as Array<{ id?: unknown }>
        )
          .map((row) => String(row.id))
          .filter((id) => !otherOwned.has(id));
        clearCostTotals(sessionId);
        const costSnapshot = ctx.snapshotSessionRecordsCostTotal(
          sessionId,
          null,
          new Set(ownedRecordIds),
          [],
        );
        if (costSnapshot.count > 0 || costSnapshot.amount > 0) {
          upsertDeletedCost.run(
            agentKey,
            sessionId,
            null,
            JSON.stringify(costSnapshot),
            deletedAt,
            null,
          );
          homeSnapshot.cost = {
            amount: costSnapshot.amount,
            covered: costSnapshot.covered,
            count: costSnapshot.count,
          };
        }
        const removedLocalNow = Boolean(archivedLocalMeta && archivedLocalMeta.kind !== 'deferred');
        if (removedLocalNow) {
          // Local session file/dir was archived and removed: delete records while keeping
          // reconstructed *-history IDs out of deleted_requests so restoring re-imports cleanly.
          const excluded = JSON.stringify([...otherOwned]);
          ctx.db
            .prepare(
              `INSERT OR IGNORE INTO deleted_requests(id)
                SELECT id FROM records WHERE session_id=?
                AND id NOT IN (SELECT value FROM json_each(?))
                AND COALESCE(json_extract(summary,'$.source'),'') NOT LIKE '%-history'`,
            )
            .run(sessionId, excluded);
          for (const row of removeRecords.all(sessionId, excluded) as unknown as RecordBodies[]) {
            deletedBodies.push(row);
          }
        }
        if (hasTable(ctx.db, 'agent_sources')) {
          ctx.db
            .prepare(
              "UPDATE agent_sources SET status='cleaned' WHERE agent=? AND session_id=? AND status<>'cleaned'",
            )
            .run(matchedAgent.agent, sessionId);
        }
        if (isDsh && hasTable(ctx.db, 'dsh_sources')) {
          ctx.db
            .prepare(
              "UPDATE dsh_sources SET status='cleaned' WHERE session_id=? AND status<>'cleaned'",
            )
            .run(sessionId);
        }
        if (hasTable(ctx.db, 'agent_cleaned_sessions')) {
          ctx.db
            .prepare(
              `INSERT INTO agent_cleaned_sessions(agent, session_id, cleaned_at, cleaned_identity, cleaned_size, cleaned_mtime_ms)
                VALUES(?, ?, ?, ?, ?, ?)
                ON CONFLICT(agent, session_id) DO UPDATE SET
                  cleaned_at=excluded.cleaned_at,
                  cleaned_identity=excluded.cleaned_identity,
                  cleaned_size=excluded.cleaned_size,
                  cleaned_mtime_ms=excluded.cleaned_mtime_ms`,
            )
            .run(
              matchedAgent.agent,
              sessionId,
              deletedAt,
              matchedAgent.identity,
              matchedAgent.size,
              matchedAgent.mtimeMs,
            );
        }
        if (isDsh && hasTable(ctx.db, 'dsh_cleaned_sessions')) {
          ctx.db
            .prepare(
              `INSERT INTO dsh_cleaned_sessions(session_id, cleaned_at, cleaned_identity, cleaned_size, cleaned_mtime_ms)
                VALUES(?, ?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                  cleaned_at=excluded.cleaned_at,
                  cleaned_identity=excluded.cleaned_identity,
                  cleaned_size=excluded.cleaned_size,
                  cleaned_mtime_ms=excluded.cleaned_mtime_ms`,
            )
            .run(
              sessionId,
              deletedAt,
              matchedAgent.identity,
              matchedAgent.size,
              matchedAgent.mtimeMs,
            );
        }
        const trashTargetPath =
          matchedAgent.artifactKind === 'dir' ? matchedAgent.dir : matchedAgent.path;
        upsertTrash.run(
          agentKey,
          trashKind,
          sessionId,
          matchedAgent.id,
          trashTargetPath,
          matchedAgent.root,
          matchedAgent.identity,
          JSON.stringify(homeSnapshot),
          deletedAt,
          expiresAt,
          removedLocalNow ? null : JSON.stringify(ownedRecordIds),
        );
        deleted.push(sessionId);
        touchedSessions.add(sessionId);
        mutated = true;
        continue;
      }
      // Loom-only session: move into the 7-day recycle bin so it can be restored before expiry.
      const sessionKey = `session:${sessionId}`;
      const desiredKey = availableSources.length > 0 ? `captured:${sessionId}` : sessionKey;
      const loomRows = ctx.db
        .prepare(
          `SELECT key, record_ids, deleted_at, path, root, identity, summary
             FROM session_trash WHERE session_id=? AND kind='loom'
             ORDER BY deleted_at DESC, key`,
        )
        .all(sessionId) as Array<{
        key?: unknown;
        record_ids?: unknown;
        deleted_at?: unknown;
        path?: unknown;
        root?: unknown;
        identity?: unknown;
        summary?: unknown;
      }>;
      // A session owns at most one Loom snapshot. Reuse its existing key (session:<id> or
      // captured:<id>) instead of creating a second overlapping trash row.
      const key = loomRows.length > 0 ? String(loomRows[0]?.key) : desiredKey;
      const existingTrash = ctx.db
        .prepare('SELECT kind, source_id FROM session_trash WHERE key=?')
        .get(key) as { kind?: unknown; source_id?: unknown } | undefined;
      if (existingTrash) {
        if (
          key === sessionKey &&
          String(existingTrash.kind) === 'pi' &&
          existingTrash.source_id !== null
        ) {
          renameCollidingPiTrashRow(ctx, sessionId);
        }
        const stillThere = ctx.db
          .prepare(
            'SELECT key, kind, record_ids, deleted_at, path, root, identity, summary FROM session_trash WHERE key=?',
          )
          .get(key) as
          | {
              key?: unknown;
              kind?: unknown;
              record_ids?: unknown;
              deleted_at?: unknown;
              path?: unknown;
              root?: unknown;
              identity?: unknown;
              summary?: unknown;
            }
          | undefined;
        if (stillThere) {
          if (String(stillThere.kind) === 'loom') {
            const piOwned = new Set(piTrashRecordIds(ctx.db, [sessionId]));
            const currentIds = (
              ctx.db
                .prepare(
                  'SELECT id FROM records WHERE session_id=? ORDER BY created_at DESC, id DESC',
                )
                .all(sessionId) as Array<{ id?: unknown }>
            )
              .map((row) => String(row.id))
              .filter((id) => !piOwned.has(id));
            const owned = new Set<string>();
            const ownedRows = loomRows.some((row) => String(row.key) === key)
              ? loomRows
              : [...loomRows, stillThere];
            for (const row of ownedRows) {
              for (const id of loomTrashOwnedRecordIds(ctx.db, {
                key: String(row.key),
                session_id: sessionId,
                record_ids: row.record_ids,
                deleted_at: row.deleted_at,
              }))
                if (!piOwned.has(id)) owned.add(id);
            }
            const existingOwned = new Set(owned);
            const newOwned = new Set<string>();
            for (const id of currentIds) {
              owned.add(id);
              if (!existingOwned.has(id)) newOwned.add(id);
            }
            const existingSummary = stillThere.summary
              ? (JSON.parse(String(stillThere.summary)) as HomeSessionRow)
              : undefined;
            const rawRows = buildHomeRows(ctx, sessionId, false, true);
            const snapshot =
              rawRows.find((row) => row.key === sessionKey) ??
              rawRows.find((row) => row.key === key) ??
              existingSummary;
            if (snapshot) {
              const homeSnapshot: HomeSessionRow = {
                ...snapshot,
                key,
                sessionId,
                loomDeleted: true,
                trashKind: 'loom',
                deletedAt,
                expiresAt,
              };
              const missingSources = activeSources.filter((row) => row.status === 'missing');
              const missingSourceId =
                missingSources.length === 1 ? String(missingSources[0]?.id) : null;
              const existingCost = ctx.db
                .prepare(
                  'SELECT source_id, coverage, summary FROM deleted_session_costs WHERE key=?',
                )
                .get(key) as
                | { source_id?: unknown; coverage?: unknown; summary?: unknown }
                | undefined;
              const existingPrimary =
                existingCost?.source_id != null ? String(existingCost.source_id) : null;
              let previousSummary: SessionCostTotal | undefined;
              if (existingCost?.summary) {
                try {
                  const parsed = JSON.parse(String(existingCost.summary)) as SessionCostTotal;
                  if (
                    parsed &&
                    typeof parsed.amount === 'number' &&
                    Number.isFinite(parsed.amount) &&
                    typeof parsed.covered === 'number' &&
                    Number.isFinite(parsed.covered) &&
                    typeof parsed.count === 'number' &&
                    Number.isFinite(parsed.count)
                  )
                    previousSummary = parsed;
                } catch {
                  // Fall back to recomputing when a legacy archived summary cannot be parsed.
                }
              }
              const coverageMap = decodeArchivedHistoryCoverage(
                existingCost?.coverage,
                existingPrimary,
              );
              const sourcesToSnapshot = new Set<string>(coverageMap.keys());
              if (existingPrimary) sourcesToSnapshot.add(existingPrimary);
              if (missingSourceId) sourcesToSnapshot.add(missingSourceId);
              const otherCoverage = otherArchivedCoverage(ctx, key);
              const providedHistory: Array<Record<string, unknown>> = [];
              for (const sourceId of [...sourcesToSnapshot].sort()) {
                const existingCoverage = coverageMap.get(sourceId);
                let history: Array<Record<string, unknown>> = [];
                try {
                  history = ctx.listPiCostRecords(sourceId);
                } catch {
                  history = [];
                }
                if (existingCoverage === null) {
                  // A null coverage already accounts for every history entry of this source in
                  // the previous summary; only a full recomputation may include it again.
                  if (!previousSummary) providedHistory.push(...history);
                  continue;
                }
                const nextKeys = new Set<string>(existingCoverage ?? []);
                const other = otherCoverage.get(sourceId);
                const otherAll = other === null;
                for (const record of history) {
                  const recordKey = piHistoryRecordKey(record);
                  if (nextKeys.has(recordKey)) {
                    // Keep the old snapshot as the owner of already covered history keys.
                    if (!previousSummary) providedHistory.push(record);
                    continue;
                  }
                  if (otherAll || other?.has(recordKey)) continue;
                  nextKeys.add(recordKey);
                  providedHistory.push(record);
                }
                if (
                  existingCoverage !== undefined ||
                  nextKeys.size > 0 ||
                  sourceId === missingSourceId
                )
                  coverageMap.set(sourceId, nextKeys);
              }
              const encodedCoverage = encodeArchivedHistoryCoverage(
                coverageMap,
                existingPrimary ?? missingSourceId,
              );
              const effectiveSourceId = encodedCoverage.sourceId ?? missingSourceId;
              const nextCoverage = encodedCoverage.coverage;
              let historyForSnapshot = providedHistory;
              if (previousSummary && providedHistory.length > 0 && existingOwned.size > 0) {
                const oldActual = ctx
                  .list([sessionId], !ctx.deferCostWrites, undefined, false, true)
                  .filter((record) => existingOwned.has(String(record.id)))
                  .map((record) => ({
                    ...record.summary,
                    branchId: record.branchId,
                    createdAt: record.createdAt,
                  }));
                if (oldActual.length > 0) {
                  historyForSnapshot = reconcileSessionRecordsWithUnmatched(
                    providedHistory,
                    oldActual,
                  ).unmatchedHistory as Array<Record<string, unknown>>;
                }
              }
              clearCostTotals(sessionId);
              let costSnapshot = ctx.snapshotSessionRecordsCostTotal(
                sessionId,
                effectiveSourceId,
                previousSummary ? newOwned : owned,
                historyForSnapshot,
              );
              if (previousSummary) {
                costSnapshot = mergeSessionCostTotals(previousSummary, costSnapshot);
              }
              if (costSnapshot.count > 0 || costSnapshot.amount > 0) {
                upsertDeletedCost.run(
                  key,
                  sessionId,
                  effectiveSourceId,
                  JSON.stringify(costSnapshot),
                  deletedAt,
                  nextCoverage,
                );
                homeSnapshot.cost = {
                  amount: costSnapshot.amount,
                  covered: costSnapshot.covered,
                  count: costSnapshot.count,
                };
              } else if (existingCost?.summary) {
                try {
                  const preserved = JSON.parse(String(existingCost.summary)) as SessionCostTotal;
                  homeSnapshot.cost = {
                    amount: preserved.amount,
                    covered: preserved.covered,
                    count: preserved.count,
                  };
                } catch {
                  homeSnapshot.cost = { amount: 0, covered: 0, count: 0 };
                }
              } else {
                homeSnapshot.cost = { amount: 0, covered: 0, count: 0 };
              }
              upsertTrash.run(
                key,
                'loom',
                sessionId,
                null,
                stillThere.path == null ? null : String(stillThere.path),
                stillThere.root == null ? null : String(stillThere.root),
                stillThere.identity == null ? null : String(stillThere.identity),
                JSON.stringify(homeSnapshot),
                deletedAt,
                expiresAt,
                JSON.stringify([...owned]),
              );
              for (const duplicate of loomRows) {
                const duplicateKey = String(duplicate.key);
                if (duplicateKey === key) continue;
                ctx.db.prepare('DELETE FROM session_trash WHERE key=?').run(duplicateKey);
                ctx.db.prepare('DELETE FROM deleted_session_costs WHERE key=?').run(duplicateKey);
              }
              touchedSessions.add(sessionId);
              if (!deleted.includes(sessionId)) deleted.push(sessionId);
              mutated = true;
            }
          }
          continue;
        }
      }
      const hasRecords = Boolean(
        ctx.db.prepare('SELECT 1 FROM records WHERE session_id=? LIMIT 1').get(sessionId),
      );
      const missingSources = activeSources.filter((row) => row.status === 'missing');
      const hasMissingAgentSource =
        hasTable(ctx.db, 'agent_sources') &&
        Boolean(
          ctx.db
            .prepare("SELECT 1 FROM agent_sources WHERE session_id=? AND status='missing' LIMIT 1")
            .get(sessionId),
        );
      if (!hasRecords && !missingSources.length && !hasMissingAgentSource) continue;
      const existingRow = ctx.db
        .prepare('SELECT summary FROM home_session_rows WHERE key=?')
        .get(sessionKey);
      const computedRows = existingRow ? undefined : buildHomeRows(ctx, sessionId, false);
      const snapshot = existingRow
        ? (JSON.parse(String(existingRow.summary)) as HomeSessionRow)
        : (computedRows?.find((row) => row.key === sessionKey) ??
          computedRows?.find((row) => row.key === key));
      const homeSnapshot: HomeSessionRow = snapshot
        ? {
            ...snapshot,
            key,
            sessionId,
            loomDeleted: true,
            trashKind: 'loom',
            deletedAt,
            expiresAt,
          }
        : {
            key,
            sessionId,
            sourceId: null,
            conflict: false,
            sessionName: null,
            firstUser: null,
            question: null,
            requests: 0,
            interrupted: 0,
            tokens: null,
            tokenCount: 0,
            model: null,
            updated: null,
            cost: { amount: 0, covered: 0, count: 0 },
            loomDeleted: true,
            trashKind: 'loom',
            deletedAt,
            expiresAt,
          };
      const missingSourceId = missingSources.length === 1 ? String(missingSources[0]?.id) : null;
      const existingCost = ctx.db
        .prepare('SELECT source_id, coverage, summary FROM deleted_session_costs WHERE key=?')
        .get(key) as { source_id?: unknown; coverage?: unknown; summary?: unknown } | undefined;
      const piOwned = new Set(piTrashRecordIds(ctx.db, [sessionId]));
      const ownedRecordIds = (
        ctx.db
          .prepare('SELECT id FROM records WHERE session_id=? ORDER BY created_at DESC, id DESC')
          .all(sessionId) as Array<{ id?: unknown }>
      )
        .map((row) => String(row.id))
        .filter((id) => !piOwned.has(id));
      const existingPrimary =
        existingCost?.source_id != null ? String(existingCost.source_id) : null;
      const coverageMap = decodeArchivedHistoryCoverage(existingCost?.coverage, existingPrimary);
      const sourcesToSnapshot = new Set<string>(coverageMap.keys());
      if (existingPrimary) sourcesToSnapshot.add(existingPrimary);
      if (missingSourceId) sourcesToSnapshot.add(missingSourceId);
      const otherCoverage = otherArchivedCoverage(ctx, key);
      const providedHistory: Array<Record<string, unknown>> = [];
      for (const sourceId of [...sourcesToSnapshot].sort()) {
        if (sourceId !== missingSourceId) continue;
        const existingCoverage = coverageMap.get(sourceId);
        if (existingCoverage === null) continue;
        let history: Array<Record<string, unknown>> = [];
        try {
          history = ctx.listPiCostRecords(sourceId);
        } catch {
          history = [];
        }
        const nextKeys = new Set<string>(existingCoverage ?? []);
        const other = otherCoverage.get(sourceId);
        const otherAll = other === null;
        for (const record of history) {
          const recordKey = piHistoryRecordKey(record);
          if (nextKeys.has(recordKey)) continue;
          if (otherAll || other?.has(recordKey)) continue;
          nextKeys.add(recordKey);
          providedHistory.push(record);
        }
        if (existingCoverage !== undefined || nextKeys.size > 0 || sourceId === missingSourceId)
          coverageMap.set(sourceId, nextKeys);
      }
      const encodedCoverage = encodeArchivedHistoryCoverage(
        coverageMap,
        existingPrimary ?? missingSourceId,
      );
      const costSourceId = encodedCoverage.sourceId;
      const costCoverage = encodedCoverage.coverage;
      clearCostTotals(sessionId);
      let costSnapshot = ctx.snapshotSessionRecordsCostTotal(
        sessionId,
        costSourceId ?? missingSourceId,
        new Set(ownedRecordIds),
        providedHistory,
      );
      if (existingCost?.summary) {
        try {
          const previous = JSON.parse(String(existingCost.summary)) as SessionCostTotal;
          costSnapshot = mergeSessionCostTotals(previous, costSnapshot);
        } catch {
          // Keep the fresh snapshot when a legacy archived summary cannot be parsed.
        }
      }
      if (costSnapshot.count > 0 || costSnapshot.amount > 0) {
        upsertDeletedCost.run(
          key,
          sessionId,
          costSourceId,
          JSON.stringify(costSnapshot),
          deletedAt,
          costCoverage,
        );
        homeSnapshot.cost = {
          amount: costSnapshot.amount,
          covered: costSnapshot.covered,
          count: costSnapshot.count,
        };
      }
      upsertTrash.run(
        key,
        'loom',
        sessionId,
        null,
        null,
        null,
        null,
        JSON.stringify(homeSnapshot),
        deletedAt,
        expiresAt,
        JSON.stringify(ownedRecordIds),
      );
      deleted.push(sessionId);
      touchedSessions.add(sessionId);
      mutated = true;
    }
    for (const preserved of preservedPiArchives) {
      const { sessionId, sourceId, archive } = preserved;
      if (!sessionId || !sourceId || !archive?.archiveName) continue;
      const key = `archive:${archive.archiveName}`;
      const existingRow = ctx.db
        .prepare('SELECT summary FROM home_session_rows WHERE key=?')
        .get(`session:${sessionId}`);
      const existingConflictRow = existingRow
        ? undefined
        : ctx.db
            .prepare('SELECT summary FROM home_session_rows WHERE key=?')
            .get(`source:${sourceId}`);
      const computedRows =
        existingRow || existingConflictRow ? undefined : buildHomeRows(ctx, sessionId, false);
      const snapshot = existingRow
        ? (JSON.parse(String(existingRow.summary)) as HomeSessionRow)
        : existingConflictRow
          ? (JSON.parse(String(existingConflictRow.summary)) as HomeSessionRow)
          : (computedRows?.find((row) => row.sourceId === sourceId) ??
            computedRows?.find((row) => row.sessionId === sessionId));
      const fallback = {
        id: sourceId,
        sessionId,
        path: preserved.path,
        root: preserved.root,
      };
      const homeSnapshot: HomeSessionRow = snapshot
        ? {
            key,
            sessionId,
            sourceId,
            conflict: Boolean(snapshot.conflict),
            ...(typeof snapshot.cwd === 'string' && snapshot.cwd.trim()
              ? { cwd: snapshot.cwd.trim() }
              : {}),
            sessionName: snapshot.sessionName ?? null,
            firstUser: snapshot.firstUser ?? null,
            ...(snapshot.titleResolved ? { titleResolved: true } : {}),
            ...(snapshot.client ? { client: snapshot.client } : {}),
            ...(snapshot.origin ? { origin: snapshot.origin } : {}),
            ...(snapshot.parentSession ? { parentSession: snapshot.parentSession } : {}),
            ...(snapshot.piCapture ? { piCapture: snapshot.piCapture } : {}),
            question: snapshot.question ?? null,
            requests: snapshot.requests,
            interrupted: snapshot.interrupted,
            tokens: snapshot.tokens,
            tokenCount: snapshot.tokenCount,
            model: snapshot.model,
            updated: snapshot.updated,
            cost: snapshot.cost,
            source: compactSource(snapshot.source, fallback, Boolean(snapshot.conflict)),
            loomDeleted: true,
            trashKind: 'pi',
            deletedAt,
            expiresAt,
            piFileArchived: archive,
          }
        : {
            key,
            sessionId,
            sourceId,
            conflict: false,
            sessionName: null,
            firstUser: null,
            question: null,
            requests: 0,
            interrupted: 0,
            tokens: null,
            tokenCount: 0,
            model: null,
            updated: null,
            cost: { amount: 0, covered: 0, count: 0 },
            source: compactSource(undefined, fallback, false),
            loomDeleted: true,
            trashKind: 'pi',
            deletedAt,
            expiresAt,
            piFileArchived: archive,
          };
      upsertTrash.run(
        key,
        'pi',
        sessionId,
        sourceId,
        preserved.path,
        preserved.root,
        preserved.identity,
        JSON.stringify(homeSnapshot),
        deletedAt,
        expiresAt,
        null,
      );
      touchedSessions.add(sessionId);
      mutated = true;
    }
    if (mutated) {
      ctx.clearOverviewSnapshot(false);
      if (deletedBodies.length) ctx.releaseRecordBodies(deletedBodies);
      if (piBodyIds.length) ctx.content.release(piBodyIds);
      ctx.home().refreshSessions([...touchedSessions]);
    }
  });
  if (mutated) ctx.bumpOverviewRevision();
  return { deleted, purged, blocked };
}

export interface TrashedSessionRecord {
  key: string;
  kind: 'loom' | 'pi' | 'dsh' | 'agent';
  sessionId: string;
  sourceId: string | null;
  path: string | null;
  root: string | null;
  identity: string | null;
  summary: HomeSessionRow;
  deletedAt: string;
  expiresAt: string;
}

function parseTrashKind(raw: unknown): 'loom' | 'pi' | 'dsh' | 'agent' {
  if (raw === 'pi' || raw === 'dsh' || raw === 'agent') return raw;
  return 'loom';
}

function parseTrashedRow(row: Record<string, unknown>): TrashedSessionRecord {
  return {
    key: String(row.key),
    kind: parseTrashKind(row.kind),
    sessionId: String(row.session_id),
    sourceId: row.source_id === null ? null : String(row.source_id),
    path: row.path === null ? null : String(row.path),
    root: row.root === null ? null : String(row.root),
    identity: row.identity === null ? null : String(row.identity),
    summary: JSON.parse(String(row.summary)) as HomeSessionRow,
    deletedAt: String(row.deleted_at),
    expiresAt: String(row.expires_at),
  };
}

type TrashTargetLookup = { key?: string; sessionId?: string; sourceId?: string | null };
type TrashLookupStatements = {
  byKey: { get(key: string): unknown };
  bySource: { all(sourceId: string): unknown[] };
  bySession: { all(sessionId: string): unknown[] };
};

function lookupTrashRow(
  target: TrashTargetLookup,
  statements: TrashLookupStatements,
): Record<string, unknown> | undefined {
  const key = typeof target.key === 'string' ? target.key.trim() : '';
  if (key) return statements.byKey.get(key) as Record<string, unknown> | undefined;
  const sourceId = typeof target.sourceId === 'string' ? target.sourceId.trim() : '';
  if (sourceId) {
    const rows = statements.bySource.all(sourceId);
    return rows.length === 1 ? (rows[0] as Record<string, unknown>) : undefined;
  }
  const sessionId = typeof target.sessionId === 'string' ? target.sessionId.trim() : '';
  if (!sessionId) return undefined;
  const rows = statements.bySession.all(sessionId);
  return rows.length === 1 ? (rows[0] as Record<string, unknown>) : undefined;
}

export function getTrashedSession(
  ctx: StorageHomeContext,
  lookup: { key?: string; sessionId?: string; sourceId?: string | null },
): TrashedSessionRecord | undefined {
  const table = ctx.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_trash'")
    .get();
  if (!table) return undefined;
  const row = lookupTrashRow(lookup, {
    byKey: ctx.db.prepare(
      'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE key=?',
    ),
    bySource: ctx.db.prepare(
      'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE source_id=? LIMIT 2',
    ),
    bySession: ctx.db.prepare(
      'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE session_id = ? LIMIT 2',
    ),
  });
  return row ? parseTrashedRow(row) : undefined;
}

export function listTrashedSessions(
  ctx: StorageHomeContext,
  input: HomeSessionDeleteInput,
): TrashedSessionRecord[] {
  const table = ctx.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_trash'")
    .get();
  if (!table) return [];
  ctx.home();
  return ctx.readTransaction(() => {
    const targets = Array.isArray(input)
      ? input
      : ctx
          .home()
          .matchingSelectableTargets(
            input.query ?? '',
            'trash',
            input.cwd ?? '',
            input.kind ?? 'all',
            input.model ?? '',
            input.provider ?? '',
            '',
            input.agent ?? '',
            input.env ?? '',
          );
    const seen = new Set<string>();
    const results: TrashedSessionRecord[] = [];
    const byKey = ctx.db.prepare(
      'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE key=?',
    );
    const bySource = ctx.db.prepare(
      'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE source_id=? LIMIT 2',
    );
    const bySession = ctx.db.prepare(
      'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE session_id = ? LIMIT 2',
    );
    for (const target of targets) {
      const row = lookupTrashRow(target, { byKey, bySource, bySession });
      if (!row) continue;
      const key = String(row.key);
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(parseTrashedRow(row));
    }
    return results;
  });
}

function renameCollidingPiTrashRow(ctx: StorageHomeContext, sessionId: string): void {
  const sessionKey = `session:${sessionId}`;
  const row = ctx.db
    .prepare(
      "SELECT key, source_id, summary FROM session_trash WHERE key=? AND kind='pi' AND session_id=?",
    )
    .get(sessionKey, sessionId) as
    | { key?: unknown; source_id?: unknown; summary?: unknown }
    | undefined;
  if (!row || row.source_id === null || row.source_id === undefined) return;
  const sourceKey = `source:${String(row.source_id)}`;
  if (ctx.db.prepare('SELECT 1 FROM session_trash WHERE key=?').get(sourceKey)) return;
  let summary = row.summary === null || row.summary === undefined ? null : String(row.summary);
  if (summary) {
    try {
      const parsed = JSON.parse(summary) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        parsed.key = sourceKey;
        summary = JSON.stringify(parsed);
      }
    } catch {
      // Keep the stored summary untouched when it is not valid JSON.
    }
  }
  ctx.db
    .prepare('UPDATE session_trash SET key=?, summary=? WHERE key=?')
    .run(sourceKey, summary, sessionKey);
  const sessionCost = ctx.db
    .prepare('SELECT source_id, coverage, summary FROM deleted_session_costs WHERE key=?')
    .get(sessionKey) as { source_id?: unknown; coverage?: unknown; summary?: unknown } | undefined;
  if (!sessionCost) return;
  const sourceCost = ctx.db
    .prepare('SELECT source_id, coverage, summary FROM deleted_session_costs WHERE key=?')
    .get(sourceKey) as { source_id?: unknown; coverage?: unknown; summary?: unknown } | undefined;
  if (!sourceCost) {
    ctx.db.prepare('UPDATE deleted_session_costs SET key=? WHERE key=?').run(sourceKey, sessionKey);
    return;
  }
  let mergedSummary = sessionCost.summary ? String(sessionCost.summary) : null;
  try {
    const left = sourceCost.summary
      ? (JSON.parse(String(sourceCost.summary)) as SessionCostTotal)
      : summarizeCostRecords([]);
    const right = sessionCost.summary
      ? (JSON.parse(String(sessionCost.summary)) as SessionCostTotal)
      : summarizeCostRecords([]);
    mergedSummary = JSON.stringify(mergeSessionCostTotals(left, right));
  } catch {
    /* Keep the session-row summary when either archived summary cannot be parsed. */
  }
  const mergedCoverage = coverageMapForRow(sourceCost);
  mergeArchivedHistoryCoverage(mergedCoverage, coverageMapForRow(sessionCost));
  const preferredPrimary: string | null =
    sourceCost.source_id !== null && sourceCost.source_id !== undefined
      ? String(sourceCost.source_id)
      : sessionCost.source_id !== null && sessionCost.source_id !== undefined
        ? String(sessionCost.source_id)
        : null;
  const encoded = encodeArchivedHistoryCoverage(mergedCoverage, preferredPrimary);
  ctx.db
    .prepare('UPDATE deleted_session_costs SET source_id=?, summary=?, coverage=? WHERE key=?')
    .run(encoded.sourceId, mergedSummary, encoded.coverage, sourceKey);
  ctx.db.prepare('DELETE FROM deleted_session_costs WHERE key=?').run(sessionKey);
}

export function restoreTrashedSession(
  ctx: StorageHomeContext,
  key: string,
  currentIdentity?: string,
): boolean {
  ctx.home();
  const piBodyIds: number[] = [];
  const restored = ctx.transaction(() => {
    const trashed = ctx.db
      .prepare(
        'SELECT kind, session_id, source_id, identity, record_ids, summary FROM session_trash WHERE key=?',
      )
      .get(key);
    if (!trashed) return false;
    const sessionId = String(trashed.session_id);
    const archivedCost = ctx.db
      .prepare('SELECT source_id, summary, coverage FROM deleted_session_costs WHERE key=?')
      .get(key) as { source_id?: unknown; summary?: unknown; coverage?: unknown } | undefined;
    ctx.clearOverviewSnapshot(false);
    ctx.db.prepare('DELETE FROM session_trash WHERE key=?').run(key);
    ctx.db
      .prepare(
        `DELETE FROM session_cost_totals WHERE scope IN (?, 'clones:global', 'clones:group')
          OR scope IN (SELECT 'source:' || id FROM pi_sources WHERE session_id=?)
          OR scope IN (SELECT 'row:source:' || id FROM pi_sources WHERE session_id=?)
          OR scope LIKE 'clone:source:%'`,
      )
      .run(`session:${sessionId}`, sessionId, sessionId);
    if (trashed.kind === 'dsh' || trashed.kind === 'agent') {
      const summaryRaw = trashed.summary == null ? null : String(trashed.summary);
      const archivedLocal = extractArchivedAgentFile(summaryRaw, trashed.kind);
      const restoredAgent = archivedLocal?.agent ?? extractTrashAgent(summaryRaw, trashed.kind);
      if (hasTable(ctx.db, 'agent_cleaned_sessions')) {
        if (restoredAgent) {
          ctx.db
            .prepare('DELETE FROM agent_cleaned_sessions WHERE agent=? AND session_id=?')
            .run(restoredAgent, sessionId);
        } else {
          ctx.db.prepare('DELETE FROM agent_cleaned_sessions WHERE session_id=?').run(sessionId);
        }
      }
      if (trashed.kind === 'dsh' && hasTable(ctx.db, 'dsh_cleaned_sessions')) {
        ctx.db.prepare('DELETE FROM dsh_cleaned_sessions WHERE session_id=?').run(sessionId);
      }
      if (trashed.source_id !== null) {
        const sourceId = String(trashed.source_id);
        if (hasTable(ctx.db, 'agent_sources')) {
          if (archivedLocal) {
            ctx.db.prepare('DELETE FROM agent_sources WHERE id=?').run(sourceId);
          }
          if (restoredAgent) {
            const rows = listAgentSources(ctx.db, {
              sessionIds: [sessionId],
              includeCleaned: true,
            }).filter((row) => row.agent === restoredAgent && row.status === 'cleaned');
            for (const row of rows) {
              const status = agentSourceArtifactExists(row) ? 'available' : 'missing';
              ctx.db.prepare('UPDATE agent_sources SET status=? WHERE id=?').run(status, row.id);
            }
          } else if (!archivedLocal) {
            ctx.db
              .prepare(
                "UPDATE agent_sources SET status='available' WHERE id=? AND status='cleaned'",
              )
              .run(sourceId);
          }
        }
        if (trashed.kind === 'dsh' && hasTable(ctx.db, 'dsh_sources')) {
          if (archivedLocal) {
            ctx.db.prepare('DELETE FROM dsh_sources WHERE id=?').run(sourceId);
          }
          ctx.db
            .prepare(
              "UPDATE dsh_sources SET status='available' WHERE session_id=? AND status='cleaned'",
            )
            .run(sessionId);
        }
      }
      if (archivedCost) {
        ctx.db.prepare('DELETE FROM deleted_session_costs WHERE key=?').run(key);
      }
      ctx.home().refreshSessions([sessionId]);
      return true;
    }
    const transferredKeysBySource = new Map<string, Set<string>>();
    if (trashed.kind !== 'pi' && archivedCost) {
      const restoredSessionRecords = ctx.list([sessionId], false, undefined, false, true);
      let loomOwnedIds: Set<string> | null = null;
      if (trashed.record_ids != null) {
        loomOwnedIds = new Set<string>();
        try {
          const parsed = JSON.parse(String(trashed.record_ids));
          if (Array.isArray(parsed)) for (const id of parsed) loomOwnedIds.add(String(id));
        } catch {
          // Ignore malformed legacy record_ids.
        }
      }
      const restoredOwnedRecords = restoredSessionRecords
        .filter((record) => loomOwnedIds === null || loomOwnedIds.has(String(record.id)))
        .map((record) => ({
          ...record.summary,
          branchId: record.branchId,
          createdAt: record.createdAt,
        }));
      const archivedCoverageMap = coverageMapForRow(archivedCost);
      for (const [sourceId, coverage] of archivedCoverageMap) {
        const target = (
          ctx.db
            .prepare(
              'SELECT key, source_id, summary, coverage FROM deleted_session_costs WHERE key<>? ORDER BY key',
            )
            .all(key) as Array<{
            key?: unknown;
            source_id?: unknown;
            summary?: unknown;
            coverage?: unknown;
          }>
        ).find((row) => coverageMapForRow(row).has(sourceId));
        if (!target) continue;
        const targetCoverage = coverageMapForRow(target);
        const existingTargetCoverage = targetCoverage.get(sourceId);
        // If the target row already covers the entire source, transferring again would double-count.
        if (existingTargetCoverage === null) continue;
        let history: Array<Record<string, unknown>> = [];
        try {
          history = ctx.listPiCostRecords(sourceId);
        } catch {
          history = [];
        }
        const uncoveredByTarget = (
          coverage === null
            ? history
            : history.filter((record) => coverage.has(piHistoryRecordKey(record)))
        ).filter(
          (record) =>
            !(existingTargetCoverage instanceof Set) ||
            !existingTargetCoverage.has(piHistoryRecordKey(record)),
        );
        if (uncoveredByTarget.length === 0) continue;
        // Exclude history entries that reconcile against the active captured records being restored.
        const candidateSet = new Set<unknown>(uncoveredByTarget);
        const transferable = (
          restoredOwnedRecords.length > 0
            ? reconcileSessionRecords(uncoveredByTarget, restoredOwnedRecords).filter((record) =>
                candidateSet.has(record),
              )
            : uncoveredByTarget
        ) as Array<Record<string, unknown>>;
        if (transferable.length === 0) continue;
        const transferredKeys = new Set(transferable.map((record) => piHistoryRecordKey(record)));
        transferredKeysBySource.set(sourceId, transferredKeys);
        const extra = summarizeCostRecords(transferable);
        let previous: SessionCostTotal;
        try {
          previous = JSON.parse(String(target.summary)) as SessionCostTotal;
        } catch {
          previous = summarizeCostRecords([]);
        }
        const merged = mergeSessionCostTotals(previous, extra);
        mergeArchivedHistoryCoverage(targetCoverage, new Map([[sourceId, transferredKeys]]));
        const targetPrimary =
          target.source_id !== null && target.source_id !== undefined
            ? String(target.source_id)
            : sourceId;
        const encoded = encodeArchivedHistoryCoverage(targetCoverage, targetPrimary);
        ctx.db
          .prepare(
            'UPDATE deleted_session_costs SET source_id=?, summary=?, coverage=? WHERE key=?',
          )
          .run(encoded.sourceId, JSON.stringify(merged), encoded.coverage, String(target.key));
        const targetTrash = ctx.db
          .prepare('SELECT summary FROM session_trash WHERE key=?')
          .get(String(target.key)) as { summary?: unknown } | undefined;
        if (targetTrash?.summary) {
          try {
            const row = JSON.parse(String(targetTrash.summary)) as HomeSessionRow;
            row.cost = {
              amount: Number(row.cost?.amount ?? 0) + extra.amount,
              covered: Number(row.cost?.covered ?? 0) + extra.covered,
              count: Number(row.cost?.count ?? 0) + extra.count,
            };
            ctx.db
              .prepare('UPDATE session_trash SET summary=? WHERE key=?')
              .run(JSON.stringify(row), String(target.key));
          } catch {
            /* Ignore malformed legacy summaries. */
          }
        }
      }
    }
    let mismatchDeletedSource: string | null = null;
    let mismatchOldCovered: Array<Record<string, unknown>> = [];
    if (trashed.kind === 'pi' && trashed.source_id !== null) {
      const sourceId = String(trashed.source_id);
      // Archiving purged the request records/costs that the restore rescan has to rebuild. The
      // restored file is a new file, but the filesystem can hand back the just-freed inode, so a
      // matching dev:ino must not keep the retained generation and skip the re-import.
      const archiveRestore = Boolean(
        extractArchivedFileName(trashed.summary == null ? null : String(trashed.summary)),
      );
      const sameIdentity =
        !archiveRestore && (!currentIdentity || currentIdentity === String(trashed.identity));
      if (sameIdentity) {
        const retained = Boolean(
          ctx.db
            .prepare(
              `SELECT 1 FROM pi_generations WHERE source_id=?
                AND generation=(SELECT active_generation FROM pi_sources WHERE id=?)`,
            )
            .get(sourceId, sourceId),
        );
        const updated = ctx.db
          .prepare(
            retained
              ? "UPDATE pi_sources SET status='available' WHERE id=? AND status='cleaned'"
              : "UPDATE pi_sources SET status='available', active_generation=0 WHERE id=? AND status='cleaned'",
          )
          .run(sourceId);
        if (Number(updated.changes) > 0 && !retained) {
          ctx.db
            .prepare('INSERT OR IGNORE INTO pi_generations (source_id, generation) VALUES (?, 0)')
            .run(sourceId);
        }
      } else {
        mismatchDeletedSource = sourceId;
        if (archivedCost) {
          const oldCoverage = coverageMapForRow(archivedCost).get(sourceId);
          if (oldCoverage !== undefined) {
            let oldHistory: Array<Record<string, unknown>> = [];
            try {
              oldHistory = ctx.listPiCostRecords(sourceId);
            } catch {
              oldHistory = [];
            }
            mismatchOldCovered =
              oldCoverage === null
                ? oldHistory
                : oldHistory.filter((record) => oldCoverage.has(piHistoryRecordKey(record)));
          }
        }
        for (const row of ctx.db
          .prepare('SELECT body FROM pi_entry_bodies WHERE source_id=?')
          .all(sourceId)) {
          if (row.body != null) piBodyIds.push(Number(row.body));
        }
        ctx.db.prepare('DELETE FROM pi_sources WHERE id=?').run(sourceId);
        ctx.db
          .prepare(
            `DELETE FROM pi_hidden WHERE session_id=?
              AND (source_id=? OR NOT EXISTS (
                SELECT 1 FROM pi_sources WHERE session_id=? AND status<>'cleaned'
              ))`,
          )
          .run(sessionId, sourceId, sessionId);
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
      }
    } else {
      renameCollidingPiTrashRow(ctx, sessionId);
    }
    if (archivedCost) {
      let residual: SessionCostTotal | undefined;
      let restorableCount = 0;
      let allRebuildable = false;
      const remainingCoverage: ArchivedHistoryCoverage = new Map();
      for (const [sourceId, coverage] of coverageMapForRow(archivedCost)) {
        remainingCoverage.set(sourceId, coverage === null ? null : new Set(coverage));
      }
      if (archivedCost.summary) {
        try {
          const archivedSummary = JSON.parse(String(archivedCost.summary)) as SessionCostTotal & {
            rescanCosts?: Record<string, SessionCostTotal>;
          };
          let archiveRestore = false;
          if (trashed.kind === 'pi') {
            try {
              archiveRestore = Boolean(
                (JSON.parse(String(trashed.summary ?? '{}')) as { piFileArchived?: unknown })
                  .piFileArchived,
              );
            } catch {
              archiveRestore = false;
            }
          }
          const rescanSourceId =
            trashed.kind === 'pi' && trashed.source_id !== null ? String(trashed.source_id) : null;
          const archiveRescanCost =
            archiveRestore &&
            rescanSourceId &&
            archivedSummary.rescanCosts &&
            typeof archivedSummary.rescanCosts === 'object'
              ? archivedSummary.rescanCosts[rescanSourceId]
              : undefined;
          if (archiveRestore && rescanSourceId) remainingCoverage.delete(rescanSourceId);
          const sessionRecords = ctx.list([sessionId], false, undefined, false, true);
          const owned = new Set<string>();
          if (trashed.kind !== 'pi' && trashed.record_ids == null) {
            for (const record of sessionRecords) owned.add(String(record.id));
          } else if (trashed.record_ids) {
            const parsed = JSON.parse(String(trashed.record_ids));
            if (Array.isArray(parsed)) for (const id of parsed) owned.add(String(id));
          } else if (trashed.kind === 'pi') {
            // Conflict rows retain their records without record_ids. Only pi-history-backed
            // records belong to the archived source snapshot; ordinary retained records stay
            // active and must not offset the archived cost.
            const otherOwned = new Set(trashOwnedRecordIds(ctx.db, [sessionId]));
            for (const record of sessionRecords) {
              const meta = (record.summary as Record<string, unknown>).piHistory;
              if (!otherOwned.has(String(record.id)) && meta && typeof meta === 'object')
                owned.add(String(record.id));
            }
          }
          const ownedRecords = owned.size
            ? sessionRecords
                .filter((record) => owned.has(String(record.id)))
                .map((record) => ({
                  ...record.summary,
                  branchId: record.branchId,
                  createdAt: record.createdAt,
                }))
            : [];
          const consumeCoverageKey = (sourceId: string, recordKey: string) => {
            const keys = remainingCoverage.get(sourceId);
            if (!(keys instanceof Set)) return;
            keys.delete(recordKey);
            if (keys.size === 0) remainingCoverage.delete(sourceId);
          };
          for (const record of ownedRecords) {
            const meta = (record as Record<string, unknown>).piHistory;
            if (!meta || typeof meta !== 'object') continue;
            const { sourceId, entryId, contentHash } = meta as Record<string, unknown>;
            if (
              typeof sourceId !== 'string' ||
              typeof entryId !== 'string' ||
              typeof contentHash !== 'string'
            )
              continue;
            consumeCoverageKey(sourceId, piHistoryRecordKey({ id: entryId, contentHash }));
          }
          const covered: Array<Record<string, unknown>> = [];
          const seenHistory = new Set<string>();
          for (const [sourceId, coverage] of coverageMapForRow(archivedCost)) {
            if (sourceId === mismatchDeletedSource) {
              for (const record of mismatchOldCovered) {
                const recordKey = piHistoryRecordKey(record);
                if (seenHistory.has(recordKey)) continue;
                seenHistory.add(recordKey);
                covered.push(record);
              }
              remainingCoverage.delete(sourceId);
              continue;
            }
            const liveSource = Boolean(
              ctx.db
                .prepare("SELECT 1 FROM pi_sources WHERE id=? AND status<>'cleaned'")
                .get(sourceId),
            );
            const transferredKeys = transferredKeysBySource.get(sourceId);
            if (!liveSource && !transferredKeys) continue;
            let history: Array<Record<string, unknown>> = [];
            try {
              history = ctx.listPiCostRecords(sourceId);
            } catch {
              history = [];
            }
            for (const record of history) {
              const recordKey = piHistoryRecordKey(record);
              if (!liveSource && transferredKeys && !transferredKeys.has(recordKey)) continue;
              if (coverage !== null && !coverage.has(recordKey)) continue;
              if (coverage !== null) consumeCoverageKey(sourceId, recordKey);
              if (seenHistory.has(recordKey)) continue;
              seenHistory.add(recordKey);
              covered.push(record);
            }
            if (coverage === null && history.length > 0 && liveSource)
              remainingCoverage.delete(sourceId);
          }
          // Plain (non-archive) Pi delete cleared pi_entries, so an identity-changing restore
          // yields mismatchOldCovered=[] and will recreate the whole source on rescan.
          if (
            mismatchDeletedSource &&
            !archiveRestore &&
            mismatchOldCovered.length === 0 &&
            ownedRecords.length === 0 &&
            remainingCoverage.size === 0
          ) {
            allRebuildable = true;
          }
          if (!mismatchDeletedSource && trashed.kind === 'pi' && trashed.source_id !== null) {
            const restoredSourceId = String(trashed.source_id);
            const sourceLive = Boolean(
              ctx.db
                .prepare("SELECT 1 FROM pi_sources WHERE id=? AND status<>'cleaned'")
                .get(restoredSourceId),
            );
            const coverageEntries = [...coverageMapForRow(archivedCost)];
            let storedReplies: unknown;
            try {
              storedReplies = (
                JSON.parse(String(trashed.summary ?? '{}')) as {
                  source?: { replies?: unknown };
                }
              ).source?.replies;
            } catch {
              storedReplies = undefined;
            }
            if (sourceLive && coverageEntries.length === 1) {
              const [sourceEntry] = coverageEntries;
              const [coverageSourceId, coverage] = sourceEntry ?? [];
              // Requests storage has no pi_entries (replies) when archived, so the covered
              // history keys are the only record of what the rescan will recreate.
              if (
                ownedRecords.length === 0 &&
                sessionRecords.length === 0 &&
                coverageSourceId === restoredSourceId &&
                coverage instanceof Set &&
                coverage.size > 0 &&
                Number(storedReplies) === 0 &&
                Number(archivedSummary.count ?? 0) === coverage.size &&
                Number(archivedSummary.covered ?? 0) <= coverage.size
              )
                allRebuildable = true;
            }
          }
          const restorable = summarizeCostRecords(reconcileSessionRecords(covered, ownedRecords));
          restorableCount = restorable.count;
          const remainder = subtractSessionCostTotals(
            archivedSummary,
            archiveRescanCost ?? restorable,
          );
          if (archiveRescanCost && archiveRescanCost.count > 0)
            restorableCount = Math.max(restorableCount, archiveRescanCost.count);
          if (remainder.count > 0 || remainder.amount > 0 || remainder.totalTokens > 0)
            residual = remainder;
        } catch {
          residual = undefined;
        }
      }
      if (allRebuildable) {
        ctx.db.prepare('DELETE FROM deleted_session_costs WHERE key=?').run(key);
      } else if (residual && restorableCount > 0) {
        let residualSourceId: string | null = null;
        let residualCoverage: string | null = null;
        if (remainingCoverage.size > 0) {
          const encoded = encodeArchivedHistoryCoverage(
            remainingCoverage,
            trashed.source_id === null ? null : String(trashed.source_id),
            true,
          );
          residualSourceId = encoded.sourceId;
          residualCoverage = encoded.coverage;
        }
        ctx.db
          .prepare(
            'UPDATE deleted_session_costs SET source_id=?, summary=?, coverage=? WHERE key=?',
          )
          .run(residualSourceId, JSON.stringify(residual), residualCoverage, key);
      } else if (restorableCount > 0) {
        ctx.db.prepare('DELETE FROM deleted_session_costs WHERE key=?').run(key);
      }
    }
    if (trashed.kind !== 'pi') ctx.home().refreshSessions([sessionId]);
    ctx.db
      .prepare(
        `DELETE FROM pi_cleaned_sessions WHERE session_id=?
          AND NOT EXISTS (SELECT 1 FROM pi_sources WHERE session_id=? AND status='cleaned')`,
      )
      .run(sessionId, sessionId);
    return true;
  });
  if (restored) {
    if (piBodyIds.length) ctx.content.release(piBodyIds);
    ctx.bumpOverviewRevision();
  }
  return restored;
}

function extractArchivedFileName(summaryRaw: string | null | undefined): string | undefined {
  if (!summaryRaw) return undefined;
  try {
    const parsed = JSON.parse(summaryRaw) as { piFileArchived?: { archiveName?: unknown } };
    const name = parsed.piFileArchived?.archiveName;
    return typeof name === 'string' && name ? name : undefined;
  } catch {
    return undefined;
  }
}

function extractTrashAgent(
  summaryRaw: string | null | undefined,
  kind?: string,
): KnownAgentId | undefined {
  if (summaryRaw) {
    try {
      const parsed = JSON.parse(summaryRaw) as {
        agentSource?: { agent?: unknown };
        client?: unknown;
      };
      const fromSource = parseAgentId(parsed.agentSource?.agent);
      if (fromSource) return fromSource;
      const fromClient = parseAgentId(parsed.client);
      if (fromClient) return fromClient;
    } catch {
      // Ignore malformed summary JSON.
    }
  }
  return kind === 'dsh' ? 'dsh' : undefined;
}

function extractArchivedAgentFile(
  summaryRaw: string | null | undefined,
  kind?: string,
): { agent: KnownAgentId; archiveName: string } | undefined {
  if (!summaryRaw) return undefined;
  try {
    const parsed = JSON.parse(summaryRaw) as {
      localFileArchived?: { archiveName?: unknown };
      dshFileArchived?: { archiveName?: unknown };
      agentSource?: { agent?: unknown };
      client?: unknown;
    };
    const localName = parsed.localFileArchived?.archiveName;
    if (typeof localName === 'string' && localName) {
      const agent =
        parseAgentId(parsed.agentSource?.agent) ??
        parseAgentId(parsed.client) ??
        (kind === 'dsh' ? 'dsh' : undefined);
      if (agent) return { agent, archiveName: localName };
    }
    const dshName = parsed.dshFileArchived?.archiveName;
    if (typeof dshName === 'string' && dshName) {
      return { agent: 'dsh', archiveName: dshName };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function purgeTrashEntriesInTransaction(
  ctx: StorageHomeContext,
  items: Array<{
    key: string;
    kind: string;
    sessionId: string;
    sourceId?: string | null;
    summary?: string | null;
    recordIds?: string | null;
    deletedAt?: string | null;
  }>,
  nowIso: string,
): {
  purged: string[];
  blocked: string[];
  activeBlocked: string[];
  archivedFiles: string[];
  dshArchivedFiles: string[];
  agentArchivedFiles: Array<{ agent: KnownAgentId; archiveName: string }>;
} {
  const deletedBodies: RecordBodies[] = [];
  const piBodyIds: number[] = [];
  const touchedSessions = new Set<string>();
  const purged: string[] = [];
  const blocked: string[] = [];
  const activeBlocked: string[] = [];
  const archivedFiles: string[] = [];
  const dshArchivedFiles: string[] = [];
  const agentArchivedFiles: Array<{ agent: KnownAgentId; archiveName: string }> = [];
  const deleteOwnedRecords = ctx.db.prepare(
    `DELETE FROM records WHERE session_id=? AND id IN (SELECT value FROM json_each(?))
      RETURNING request,forwarded_request,response,raw_response`,
  );
  const readPiBodies = ctx.db.prepare('SELECT body FROM pi_entry_bodies WHERE source_id=?');
  const coverageForSource = (sourceId: string | null): string | null => {
    if (!sourceId) return null;
    try {
      return JSON.stringify(ctx.sourceHistoryCoverage(sourceId));
    } catch {
      return null;
    }
  };
  const cleanMissingAgentSources = (
    sessionId: string,
    sourceId: string | null,
    agent?: KnownAgentId,
  ): void => {
    if (agent) {
      const markOldRowsCleaned = (
        table: 'agent_sources' | 'dsh_sources',
        filterByAgent: boolean,
      ): void => {
        if (!hasTable(ctx.db, table)) return;
        const rows = ctx.db
          .prepare(
            `SELECT id, status, identity, size, mtime_ms FROM ${table}
             WHERE session_id=? ${filterByAgent ? 'AND agent=?' : ''}`,
          )
          .all(...(filterByAgent ? [sessionId, agent] : [sessionId])) as Array<{
          id?: unknown;
          status?: unknown;
          identity?: unknown;
          size?: unknown;
          mtime_ms?: unknown;
        }>;
        const contentKey = (row: { identity?: unknown; size?: unknown; mtime_ms?: unknown }) =>
          `${String(row.identity ?? '')}\u0000${Number(row.size ?? 0)}\u0000${Number(row.mtime_ms ?? 0)}`;
        const oldContent = new Set(
          rows
            .filter((row) => String(row.status ?? '') === 'cleaned')
            .map((row) => contentKey(row)),
        );
        const markCleaned = ctx.db.prepare(`UPDATE ${table} SET status='cleaned' WHERE id=?`);
        for (const row of rows) {
          const status = String(row.status ?? '');
          if (status === 'cleaned') continue;
          if (oldContent.has(contentKey(row))) {
            markCleaned.run(String(row.id ?? ''));
          }
        }
      };
      markOldRowsCleaned('agent_sources', true);
      if (agent === 'dsh') markOldRowsCleaned('dsh_sources', false);
      return;
    }
    const scope = sourceId
      ? "session_id=? AND id=? AND status='missing'"
      : "session_id=? AND status='missing'";
    if (hasTable(ctx.db, 'agent_sources')) {
      ctx.db
        .prepare(`UPDATE agent_sources SET status='cleaned' WHERE ${scope}`)
        .run(...(sourceId ? [sessionId, sourceId] : [sessionId]));
    }
    if (hasTable(ctx.db, 'dsh_sources')) {
      ctx.db
        .prepare(`UPDATE dsh_sources SET status='cleaned' WHERE ${scope}`)
        .run(...(sourceId ? [sessionId, sourceId] : [sessionId]));
    }
  };
  const fencePurgedAgentSession = (
    agent: KnownAgentId,
    sessionId: string,
    sourceId: string | null,
  ): void => {
    if (!hasTable(ctx.db, 'agent_sources')) return;
    const cleaned = ctx.db
      .prepare(
        `SELECT identity, size, mtime_ms FROM agent_sources
         WHERE agent=? AND session_id=? AND status='cleaned'
         ORDER BY CASE WHEN id=? THEN 0 ELSE 1 END, id
         LIMIT 1`,
      )
      .get(agent, sessionId, sourceId ?? '') as
      | { identity?: unknown; size?: unknown; mtime_ms?: unknown }
      | undefined;
    if (!cleaned) return;
    const identity = String(cleaned.identity ?? '');
    const size = Number(cleaned.size ?? 0);
    const mtimeMs = Number(cleaned.mtime_ms ?? 0);
    if (hasTable(ctx.db, 'agent_cleaned_sessions')) {
      ctx.db
        .prepare(
          `INSERT INTO agent_cleaned_sessions(agent, session_id, cleaned_at, cleaned_identity, cleaned_size, cleaned_mtime_ms)
            VALUES(?, ?, ?, ?, ?, ?)
            ON CONFLICT(agent, session_id) DO UPDATE SET
              cleaned_at=excluded.cleaned_at,
              cleaned_identity=excluded.cleaned_identity,
              cleaned_size=excluded.cleaned_size,
              cleaned_mtime_ms=excluded.cleaned_mtime_ms`,
        )
        .run(agent, sessionId, nowIso, identity, size, mtimeMs);
    }
    if (agent === 'dsh' && hasTable(ctx.db, 'dsh_cleaned_sessions')) {
      ctx.db
        .prepare(
          `INSERT INTO dsh_cleaned_sessions(session_id, cleaned_at, cleaned_identity, cleaned_size, cleaned_mtime_ms)
            VALUES(?, ?, ?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET
              cleaned_at=excluded.cleaned_at,
              cleaned_identity=excluded.cleaned_identity,
              cleaned_size=excluded.cleaned_size,
              cleaned_mtime_ms=excluded.cleaned_mtime_ms`,
        )
        .run(sessionId, nowIso, identity, size, mtimeMs);
    }
  };
  for (const item of items) {
    const { key, kind, sessionId, sourceId } = item;
    const purgeAgent =
      kind === 'agent' || kind === 'dsh' ? extractTrashAgent(item.summary, kind) : undefined;
    const agentKind = kind === 'dsh' || kind === 'agent';
    const activeSourceSql = purgeAgent
      ? "SELECT 1 FROM agent_sources WHERE agent=? AND session_id IN (?) AND status<>'cleaned' LIMIT 1"
      : "SELECT 1 FROM agent_sources WHERE session_id IN (?) AND status<>'cleaned' LIMIT 1";
    const sourceRevived =
      agentKind &&
      hasTable(ctx.db, 'agent_sources') &&
      Boolean(
        ctx.db
          .prepare(activeSourceSql)
          .get(...(purgeAgent ? [purgeAgent, sessionId] : [sessionId])),
      );
    if (kind === 'loom') {
      const owned = new Set(
        loomTrashOwnedRecordIds(ctx.db, {
          key,
          session_id: sessionId,
          record_ids: item.recordIds,
          deleted_at: item.deletedAt,
        }),
      );
      const ownedJson = JSON.stringify([...owned]);
      if (
        owned.size > 0 &&
        ctx.db
          .prepare(
            `SELECT 1 FROM records WHERE session_id=? AND status='in_progress'
              AND id IN (SELECT value FROM json_each(?))`,
          )
          .get(sessionId, ownedJson)
      ) {
        blocked.push(sessionId);
        continue;
      }
      // A captured row can be purged while active Pi sources still own this session. Their
      // owned records must not be deleted (or fenced with deleted_requests) from under them.
      if (
        key === `captured:${sessionId}` &&
        owned.size > 0 &&
        ctx.db
          .prepare("SELECT 1 FROM pi_sources WHERE session_id=? AND status<>'cleaned' LIMIT 1")
          .get(sessionId) &&
        ctx.db
          .prepare(
            `SELECT 1 FROM records WHERE session_id=? AND id IN (SELECT value FROM json_each(?)) LIMIT 1`,
          )
          .get(sessionId, ownedJson)
      ) {
        blocked.push(sessionId);
        activeBlocked.push(sessionId);
        continue;
      }
      const remainingAfter = Number(
        ctx.db
          .prepare(
            `SELECT COUNT(*) AS n FROM records WHERE session_id=?
              AND id NOT IN (SELECT value FROM json_each(?))`,
          )
          .get(sessionId, ownedJson)?.n ?? 0,
      );
      const fullRemoval = remainingAfter === 0;
      if (fullRemoval) {
        const hasArchivedCost = Boolean(
          ctx.db.prepare('SELECT 1 FROM deleted_session_costs WHERE key=?').get(key),
        );
        if (!hasArchivedCost) {
          const missingForCost = ctx.db
            .prepare("SELECT id FROM pi_sources WHERE session_id=? AND status='missing'")
            .all(sessionId);
          const missingSourceId =
            missingForCost.length === 1 ? String(missingForCost[0]?.id) : null;
          const costSnapshot = ctx.snapshotSessionCostTotal(key, sessionId, missingSourceId, false);
          if (costSnapshot.count > 0 || costSnapshot.amount > 0) {
            ctx.db
              .prepare(
                `INSERT INTO deleted_session_costs(key,session_id,source_id,summary,deleted_at,coverage)
                  VALUES(?,?,?,?,?,?)
                  ON CONFLICT(key) DO UPDATE SET
                    session_id=excluded.session_id,source_id=excluded.source_id,
                    summary=excluded.summary,deleted_at=excluded.deleted_at,
                    coverage=excluded.coverage`,
              )
              .run(
                key,
                sessionId,
                missingSourceId,
                JSON.stringify(costSnapshot),
                nowIso,
                coverageForSource(missingSourceId),
              );
          }
        }
      }
      if (owned.size > 0) {
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
              SELECT id FROM records WHERE session_id=?
              AND id IN (SELECT value FROM json_each(?))`,
          )
          .run(sessionId, ownedJson);
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
              SELECT json_extract(summary,'$.piRequestId') FROM records WHERE session_id=?
              AND id IN (SELECT value FROM json_each(?))
              AND json_type(summary,'$.piRequestId')='text'`,
          )
          .run(sessionId, ownedJson);
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
              SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
              WHERE records.session_id=? AND records.id IN (SELECT value FROM json_each(?))
              AND merged.type='text'`,
          )
          .run(sessionId, ownedJson);
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
              SELECT merged.value FROM records, json_each(records.summary,'$.dshMergedHistoryIds') merged
              WHERE records.session_id=? AND records.id IN (SELECT value FROM json_each(?))
              AND merged.type='text'`,
          )
          .run(sessionId, ownedJson);
        for (const row of deleteOwnedRecords.all(sessionId, ownedJson) as unknown as RecordBodies[])
          deletedBodies.push(row);
      }
      if (fullRemoval) {
        const missingSources = ctx.db
          .prepare("SELECT id FROM pi_sources WHERE session_id=? AND status='missing'")
          .all(sessionId);
        for (const src of missingSources) {
          const sourceId = String(src.id);
          if (!otherArchivedCoversSource(ctx, sourceId, key)) {
            for (const row of readPiBodies.all(sourceId)) {
              if (row.body != null) piBodyIds.push(Number(row.body));
            }
            ctx.db.prepare('DELETE FROM pi_cost_views WHERE source_id=?').run(sourceId);
            ctx.db.prepare('DELETE FROM pi_costs WHERE source_id=?').run(sourceId);
            ctx.db.prepare('DELETE FROM pi_generations WHERE source_id=?').run(sourceId);
          }
          ctx.db.prepare("UPDATE pi_sources SET status='cleaned' WHERE id=?").run(sourceId);
        }
        if (missingSources.length > 0) {
          ctx.db
            .prepare(
              `INSERT INTO pi_cleaned_sessions(session_id, cleaned_at) VALUES(?, ?)
                ON CONFLICT(session_id) DO UPDATE SET cleaned_at = CASE
                  WHEN excluded.cleaned_at > pi_cleaned_sessions.cleaned_at THEN excluded.cleaned_at
                  ELSE pi_cleaned_sessions.cleaned_at
                END`,
            )
            .run(sessionId, nowIso);
        }
        ctx.db
          .prepare(
            `DELETE FROM pi_hidden WHERE session_id=?
              AND NOT EXISTS (
                SELECT 1 FROM pi_sources WHERE session_id=? AND status<>'cleaned'
              )`,
          )
          .run(sessionId, sessionId);
      }
    } else if (kind === 'pi') {
      const owned = new Set<string>();
      if (item.recordIds) {
        try {
          const parsed = JSON.parse(item.recordIds);
          if (Array.isArray(parsed)) for (const id of parsed) owned.add(String(id));
        } catch {
          /* Ignore malformed legacy values. */
        }
      }
      if (owned.size > 0) {
        const ownedJson = JSON.stringify([...owned]);
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
              SELECT id FROM records WHERE session_id=?
              AND id IN (SELECT value FROM json_each(?))`,
          )
          .run(sessionId, ownedJson);
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
              SELECT json_extract(summary,'$.piRequestId') FROM records WHERE session_id=?
              AND id IN (SELECT value FROM json_each(?))
              AND json_type(summary,'$.piRequestId')='text'`,
          )
          .run(sessionId, ownedJson);
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
              SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
              WHERE records.session_id=? AND records.id IN (SELECT value FROM json_each(?))
              AND merged.type='text'`,
          )
          .run(sessionId, ownedJson);
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
              SELECT merged.value FROM records, json_each(records.summary,'$.dshMergedHistoryIds') merged
              WHERE records.session_id=? AND records.id IN (SELECT value FROM json_each(?))
              AND merged.type='text'`,
          )
          .run(sessionId, ownedJson);
        for (const row of deleteOwnedRecords.all(sessionId, ownedJson) as unknown as RecordBodies[])
          deletedBodies.push(row);
      }
      const sourceId = item.sourceId ?? null;
      const liveSource = sourceId
        ? Boolean(
            ctx.db
              .prepare("SELECT 1 FROM pi_sources WHERE id=? AND status<>'cleaned'")
              .get(sourceId),
          )
        : false;
      if (sourceId && !liveSource && !otherArchivedCoversSource(ctx, sourceId, key)) {
        for (const row of readPiBodies.all(sourceId)) {
          if (row.body != null) piBodyIds.push(Number(row.body));
        }
        ctx.db.prepare('DELETE FROM pi_cost_views WHERE source_id=?').run(sourceId);
        ctx.db.prepare('DELETE FROM pi_costs WHERE source_id=?').run(sourceId);
        ctx.db.prepare('DELETE FROM pi_generations WHERE source_id=?').run(sourceId);
      }
    } else if (kind === 'dsh' || kind === 'agent') {
      const attribution = classifyAgentTrashOwnedRecords(ctx.db, {
        key,
        session_id: sessionId,
        source_id: sourceId ?? null,
        record_ids: item.recordIds,
        deleted_at: item.deletedAt,
      });
      const owned = new Set(attribution.hidden);
      const replacedLegacy = new Set(attribution.replacedLegacy);
      if (owned.size > 0) {
        const ownedJson = JSON.stringify([...owned]);
        const suppressIds = [...owned].filter((id) => !replacedLegacy.has(id));
        if (suppressIds.length > 0) {
          const suppressJson = JSON.stringify(suppressIds);
          ctx.db
            .prepare(
              `INSERT OR IGNORE INTO deleted_requests(id)
                SELECT id FROM records WHERE session_id=?
                AND id IN (SELECT value FROM json_each(?))`,
            )
            .run(sessionId, suppressJson);
          ctx.db
            .prepare(
              `INSERT OR IGNORE INTO deleted_requests(id)
                SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
                WHERE records.session_id=? AND records.id IN (SELECT value FROM json_each(?))
                AND merged.type='text'`,
            )
            .run(sessionId, suppressJson);
          ctx.db
            .prepare(
              `INSERT OR IGNORE INTO deleted_requests(id)
                SELECT merged.value FROM records, json_each(records.summary,'$.dshMergedHistoryIds') merged
                WHERE records.session_id=? AND records.id IN (SELECT value FROM json_each(?))
                AND merged.type='text'`,
            )
            .run(sessionId, suppressJson);
        }
        for (const row of deleteOwnedRecords.all(sessionId, ownedJson) as unknown as RecordBodies[])
          deletedBodies.push(row);
      }
    }
    const remainingRecords = Number(
      ctx.db.prepare('SELECT COUNT(*) AS n FROM records WHERE session_id=?').get(sessionId)?.n ?? 0,
    );
    const shouldCleanSources =
      kind === 'agent' || kind === 'dsh' ? !sourceRevived : remainingRecords === 0;
    if (agentKind && sourceRevived && (item.recordIds !== null || remainingRecords > 0)) {
      ctx.db.prepare('DELETE FROM deleted_session_costs WHERE key=?').run(key);
    }
    if (shouldCleanSources) {
      cleanMissingAgentSources(sessionId, kind === 'loom' ? null : (sourceId ?? null), purgeAgent);
      if (purgeAgent) {
        fencePurgedAgentSession(purgeAgent, sessionId, sourceId ?? null);
      }
    }
    ctx.db.prepare('DELETE FROM session_trash WHERE key=?').run(key);
    ctx.db
      .prepare(
        `DELETE FROM session_cost_totals WHERE scope IN (?, 'clones:global', 'clones:group')
          OR scope IN (SELECT 'source:' || id FROM pi_sources WHERE session_id=?)
          OR scope IN (SELECT 'row:source:' || id FROM pi_sources WHERE session_id=?)
          OR scope LIKE 'clone:source:%'`,
      )
      .run(`session:${sessionId}`, sessionId, sessionId);
    const archivedName = extractArchivedFileName(item.summary);
    if (archivedName) archivedFiles.push(archivedName);
    const archivedAgent = extractArchivedAgentFile(item.summary, kind);
    if (archivedAgent) {
      agentArchivedFiles.push(archivedAgent);
      if (archivedAgent.agent === 'dsh') dshArchivedFiles.push(archivedAgent.archiveName);
    }
    touchedSessions.add(sessionId);
    purged.push(key);
  }
  if (purged.length > 0) {
    ctx.clearOverviewSnapshot(false);
    if (deletedBodies.length) ctx.releaseRecordBodies(deletedBodies);
    if (piBodyIds.length) ctx.content.release(piBodyIds);
    ctx.home().refreshSessions([...touchedSessions]);
  }
  return { purged, blocked, activeBlocked, archivedFiles, dshArchivedFiles, agentArchivedFiles };
}

export function purgeTrashedSessions(
  ctx: StorageHomeContext,
  input: HomeSessionDeleteInput,
): {
  purged: string[];
  blocked: string[];
  activeBlocked: string[];
  archivedFiles: string[];
  dshArchivedFiles: string[];
  agentArchivedFiles: Array<{ agent: KnownAgentId; archiveName: string }>;
} {
  ctx.home();
  const nowIso = new Date().toISOString();
  const result = ctx.transaction(() => {
    const targets = Array.isArray(input)
      ? input
      : ctx
          .home()
          .matchingSelectableTargets(
            input.query ?? '',
            'trash',
            input.cwd ?? '',
            input.kind ?? 'all',
            input.model ?? '',
            input.provider ?? '',
            '',
            input.agent ?? '',
            input.env ?? '',
          );
    const seen = new Set<string>();
    const items: Array<{
      key: string;
      kind: string;
      sessionId: string;
      sourceId: string | null;
      summary: string | null;
      recordIds: string | null;
      deletedAt: string | null;
    }> = [];
    const byKey = ctx.db.prepare(
      'SELECT key, kind, session_id, source_id, summary, record_ids, deleted_at FROM session_trash WHERE key=?',
    );
    const bySource = ctx.db.prepare(
      'SELECT key, kind, session_id, source_id, summary, record_ids, deleted_at FROM session_trash WHERE source_id=? LIMIT 2',
    );
    const bySession = ctx.db.prepare(
      'SELECT key, kind, session_id, source_id, summary, record_ids, deleted_at FROM session_trash WHERE session_id = ? LIMIT 2',
    );
    for (const target of targets) {
      const row = lookupTrashRow(target, { byKey, bySource, bySession });
      if (!row) continue;
      const key = String(row.key);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        key,
        kind: String(row.kind),
        sessionId: String(row.session_id),
        sourceId:
          row.source_id === null || row.source_id === undefined ? null : String(row.source_id),
        summary: row.summary === null ? null : String(row.summary),
        recordIds: row.record_ids === null ? null : String(row.record_ids),
        deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
      });
    }
    return purgeTrashEntriesInTransaction(ctx, items, nowIso);
  });
  if (result.purged.length > 0) ctx.bumpOverviewRevision();
  return result;
}

export function listExpiredTrashedSessions(
  ctx: StorageHomeContext,
  nowIso = new Date().toISOString(),
  limit = 50,
  after?: { expiresAt: string; key: string } | null,
): TrashedSessionRecord[] {
  const table = ctx.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_trash'")
    .get();
  if (!table) return [];
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new Error('Invalid trash list limit');
  }
  const rows = (
    after
      ? ctx.db
          .prepare(
            'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE expires_at <= ? AND (expires_at > ? OR (expires_at = ? AND key > ?)) ORDER BY expires_at ASC, key ASC LIMIT ?',
          )
          .all(nowIso, after.expiresAt, after.expiresAt, after.key, limit)
      : ctx.db
          .prepare(
            'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE expires_at <= ? ORDER BY expires_at ASC, key ASC LIMIT ?',
          )
          .all(nowIso, limit)
  ) as Array<Record<string, unknown>>;
  return rows.map(parseTrashedRow);
}

export interface DeferredPurgeArtifact {
  identity: string;
  size: number;
  mtimeMs: number;
}

export type DeferredPurgeGuard =
  | 'proceed'
  | 'revived'
  | 'fence-mismatch'
  | 'missing-fence'
  | 'missing-artifact';

export function getDeferredPurgeGuard(
  ctx: StorageHomeContext,
  input: {
    agent: KnownAgentId;
    sessionId: string;
    sourceId?: string | null;
    artifact?: DeferredPurgeArtifact | null;
  },
): DeferredPurgeGuard {
  return ctx.readTransaction(() => {
    if (hasTable(ctx.db, 'agent_sources')) {
      const active = ctx.db
        .prepare(
          "SELECT 1 FROM agent_sources WHERE agent = ? AND session_id = ? AND status <> 'cleaned' LIMIT 1",
        )
        .get(input.agent, input.sessionId);
      if (active) return 'revived';
    }

    const toFence = (
      identity: unknown,
      size: unknown,
      mtimeMs: unknown,
    ): DeferredPurgeArtifact | undefined => {
      if (identity == null || size == null || mtimeMs == null) return undefined;
      const parsedIdentity = String(identity);
      const parsedSize = Number(size);
      const parsedMtimeMs = Number(mtimeMs);
      if (!parsedIdentity || !Number.isFinite(parsedSize) || !Number.isFinite(parsedMtimeMs)) {
        return undefined;
      }
      return { identity: parsedIdentity, size: parsedSize, mtimeMs: parsedMtimeMs };
    };

    let fence: DeferredPurgeArtifact | undefined;
    if (hasTable(ctx.db, 'agent_cleaned_sessions')) {
      const row = ctx.db
        .prepare(
          'SELECT cleaned_identity, cleaned_size, cleaned_mtime_ms FROM agent_cleaned_sessions WHERE agent = ? AND session_id = ?',
        )
        .get(input.agent, input.sessionId) as
        | {
            cleaned_identity?: unknown;
            cleaned_size?: unknown;
            cleaned_mtime_ms?: unknown;
          }
        | undefined;
      if (row) fence = toFence(row.cleaned_identity, row.cleaned_size, row.cleaned_mtime_ms);
    }
    if (!fence && hasTable(ctx.db, 'agent_sources')) {
      const row = ctx.db
        .prepare(
          `SELECT identity, size, mtime_ms FROM agent_sources
         WHERE agent = ? AND session_id = ? AND status = 'cleaned'
         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, id
         LIMIT 1`,
        )
        .get(input.agent, input.sessionId, input.sourceId ?? '') as
        | { identity?: unknown; size?: unknown; mtime_ms?: unknown }
        | undefined;
      if (row) fence = toFence(row.identity, row.size, row.mtime_ms);
    }
    if (!fence) return 'missing-fence';
    const artifact = input.artifact;
    if (
      !artifact?.identity ||
      !Number.isFinite(artifact.size) ||
      !Number.isFinite(artifact.mtimeMs)
    ) {
      return 'missing-artifact';
    }
    if (
      !agentSourceIdentityMatches(input.agent, fence.identity, artifact.identity) ||
      fence.size !== artifact.size ||
      Math.abs(fence.mtimeMs - artifact.mtimeMs) >= 1
    ) {
      return 'fence-mismatch';
    }
    return 'proceed';
  });
}

export function purgeExpiredTrash(
  ctx: StorageHomeContext,
  nowIso = new Date().toISOString(),
  limit = 50,
  skipKeys: readonly string[] = [],
  onlyKeys?: readonly string[],
): {
  purged: number;
  remaining: number;
  archivedFiles: string[];
  dshArchivedFiles: string[];
  agentArchivedFiles: Array<{ agent: KnownAgentId; archiveName: string }>;
} {
  ctx.home();
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new Error('Invalid trash purge limit');
  const skipped = new Set(skipKeys);
  let purgedCount = 0;
  const archivedFiles: string[] = [];
  const dshArchivedFiles: string[] = [];
  const agentArchivedFiles: Array<{ agent: KnownAgentId; archiveName: string }> = [];
  type ExpiredTrashRow = {
    key: unknown;
    kind: unknown;
    session_id: unknown;
    source_id: unknown;
    summary: unknown;
    record_ids: unknown;
    deleted_at: unknown;
  };
  const remaining = ctx.transaction(() => {
    const toExpiredItem = (row: ExpiredTrashRow) => ({
      key: String(row.key),
      kind: String(row.kind),
      sessionId: String(row.session_id),
      sourceId:
        row.source_id === null || row.source_id === undefined ? null : String(row.source_id),
      summary: row.summary === null ? null : String(row.summary),
      recordIds: row.record_ids === null ? null : String(row.record_ids),
      deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
    });
    const purgeRows = (rows: ExpiredTrashRow[]): void => {
      const expired = rows.filter((row) => !skipped.has(String(row.key))).map(toExpiredItem);
      if (expired.length === 0) return;
      const purgedResult = purgeTrashEntriesInTransaction(ctx, expired, nowIso);
      purgedCount += purgedResult.purged.length;
      archivedFiles.push(...purgedResult.archivedFiles);
      dshArchivedFiles.push(...purgedResult.dshArchivedFiles);
      agentArchivedFiles.push(...purgedResult.agentArchivedFiles);
    };
    if (onlyKeys !== undefined) {
      const keys = [...new Set(onlyKeys)].filter((key) => !skipped.has(key));
      if (keys.length > 0) {
        const rows = ctx.db
          .prepare(
            'SELECT key, kind, session_id, source_id, summary, record_ids, deleted_at, expires_at FROM session_trash WHERE expires_at <= ? AND key IN (SELECT value FROM json_each(?)) ORDER BY expires_at ASC, key ASC LIMIT ?',
          )
          .all(nowIso, JSON.stringify(keys), limit) as ExpiredTrashRow[];
        purgeRows(rows);
      }
    } else {
      const firstPage = ctx.db.prepare(
        'SELECT key, kind, session_id, source_id, summary, record_ids, deleted_at, expires_at FROM session_trash WHERE expires_at <= ? ORDER BY expires_at ASC, key ASC LIMIT ?',
      );
      const nextPage = ctx.db.prepare(
        'SELECT key, kind, session_id, source_id, summary, record_ids, deleted_at, expires_at FROM session_trash WHERE expires_at <= ? AND (expires_at > ? OR (expires_at = ? AND key > ?)) ORDER BY expires_at ASC, key ASC LIMIT ?',
      );
      let cursorExpires: string | null = null;
      let cursorKey: string | null = null;
      while (purgedCount < limit) {
        const batchSize = limit - purgedCount;
        const rows = (
          cursorExpires === null
            ? firstPage.all(nowIso, batchSize)
            : nextPage.all(nowIso, cursorExpires, cursorExpires, cursorKey, batchSize)
        ) as Array<ExpiredTrashRow & { expires_at: unknown }>;
        if (rows.length === 0) break;
        const last = rows[rows.length - 1] as { key: unknown; expires_at: unknown };
        cursorExpires = String(last.expires_at);
        cursorKey = String(last.key);
        purgeRows(rows);
      }
    }
    if (skipped.size > 0) {
      return Number(
        ctx.db
          .prepare(
            'SELECT COUNT(*) AS n FROM session_trash WHERE expires_at <= ? AND key NOT IN (SELECT value FROM json_each(?))',
          )
          .get(nowIso, JSON.stringify([...skipped]))?.n ?? 0,
      );
    }
    return Number(
      ctx.db.prepare('SELECT COUNT(*) AS n FROM session_trash WHERE expires_at <= ?').get(nowIso)
        ?.n ?? 0,
    );
  });
  if (purgedCount > 0) ctx.bumpOverviewRevision();
  return { purged: purgedCount, remaining, archivedFiles, dshArchivedFiles, agentArchivedFiles };
}

export function sessionRecordPage(
  ctx: StorageHomeContext,
  session: string,
  limit = 100,
  since?: string,
) {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000)
    throw new Error('Invalid record page limit');
  return ctx.readTransaction(() => {
    const revision = ctx.home().revision(session);
    const hidden = trashOwnedRecordIds(ctx.db, [session]);
    const total = Number(
      ctx.db
        .prepare(
          `SELECT COUNT(*) AS n FROM records WHERE session_id=?
            AND id NOT IN (SELECT value FROM json_each(?))`,
        )
        .get(session, JSON.stringify(hidden))?.n ?? 0,
    );
    const cached = ctx.db
      .prepare('SELECT summary FROM home_session_rows WHERE session_id=?')
      .all(session)
      .map((row) => object(JSON.parse(String(row.summary))));
    const active = cached.filter((row) => row.loomDeleted !== true);
    const home =
      active.length === 1
        ? (active[0] ?? {})
        : active.length === 0 && cached.length === 1
          ? (cached[0] ?? {})
          : {};
    const firstUser = home.conflict === true ? null : titlePreview(home.firstUser);
    const nonblankText = (value: unknown): string | null =>
      typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
    const primaryAgentSource = hasTable(ctx.db, 'agent_sources')
      ? (() => {
          const agentSources = listAgentSources(ctx.db, { sessionIds: [session] });
          return agentSources.find((item) => item.status === 'available') ?? agentSources[0];
        })()
      : undefined;
    const unchanged = since === revision;
    const records = unchanged ? [] : ctx.list([session], false, limit || undefined, true);
    let cwd =
      (home.conflict === true
        ? null
        : (nonblankText(home.cwd) ?? nonblankText(object(home.source).cwd))) ??
      nonblankText(primaryAgentSource?.cwd) ??
      records.map((row) => nonblankText(row.summary.cwd)).find((v) => v !== null) ??
      null;
    if (!cwd) {
      const piCwdRow = ctx.db
        .prepare(
          `SELECT NULLIF(TRIM(json_extract(g.checkpoint, '$.header.cwd')), '') AS cwd
           FROM pi_sources s
           JOIN pi_generations g ON g.source_id = s.id AND g.generation = s.active_generation
           WHERE s.session_id = ? AND s.status <> 'cleaned'
           ORDER BY s.id ASC
           LIMIT 1`,
        )
        .get(session) as { cwd?: unknown } | undefined;
      cwd = nonblankText(piCwdRow?.cwd);
    }
    const prioritizeHistory =
      since === undefined &&
      Boolean(
        ctx.db
          .prepare(`SELECT 1 FROM records WHERE session_id=?
            AND id NOT IN (SELECT value FROM json_each(?))
            AND COALESCE(json_extract(summary,'$.piCapture'), '') NOT IN ('memory', 'standalone')
            AND COALESCE(json_extract(summary,'$.client'), '') IN ('', 'pi')
            UNION ALL SELECT 1 FROM pi_sources WHERE session_id=? AND status<>'cleaned' LIMIT 1`)
          .get(session, JSON.stringify(hidden), session),
      );
    const agentUsage = unchanged
      ? undefined
      : primaryAgentSource
        ? agentSourceSessionSummary(primaryAgentSource)
        : null;
    return {
      firstUser,
      cwd,
      ...(agentUsage !== undefined ? { agentUsage } : {}),
      prioritizeHistory,
      revision,
      total,
      unchanged,
      limited: limit > 0 && total > limit,
      records,
    };
  });
}

export function buildHomeRows(
  ctx: StorageHomeContext,
  session: string,
  resolveTitle: boolean,
  includeTrashRecords = false,
  preloadedArchived?: PreloadedArchivedHomeState,
): HomeSessionRow[] {
  const compute = (): HomeSessionRow[] => {
    // On read-only or auxiliary connections, avoid persisting cost rows while building home rows.
    const records = ctx.list([session], !ctx.deferCostWrites);
    const ids = ctx.db
      .prepare("SELECT id FROM pi_sources WHERE session_id=? AND status<>'cleaned'")
      .all(session)
      .map((row) => String(row.id));
    const sources = ids.length ? ctx.listPiSources(ids) : [];
    const agentSources = hasTable(ctx.db, 'agent_sources')
      ? listAgentSources(ctx.db, { sessionIds: [session] })
      : [];
    const primaryAgentSource: AgentSourceRow | undefined =
      agentSources.find((item) => item.status === 'available') ?? agentSources[0];
    const archivedState = preloadedArchived ?? loadArchivedHomeState(ctx.db);
    const { archivedHistory, archivedSourceIds } = archivedState;
    const archivedCosts = new Map<
      string,
      { summary: SessionCostTotal; sourceId: string | null; historyOnly: boolean }
    >();
    if (archivedState.hasDeletedSessionCosts) {
      for (const row of ctx.db
        .prepare(
          `SELECT key, source_id${archivedState.hasCoverage ? ', coverage' : ', NULL AS coverage'}, summary FROM deleted_session_costs WHERE session_id=?`,
        )
        .all(session) as Array<{
        key?: unknown;
        source_id?: unknown;
        coverage?: unknown;
        summary?: unknown;
      }>) {
        if (!row.summary) continue;
        try {
          const sourceId =
            row.source_id === null || row.source_id === undefined ? null : String(row.source_id);
          const summary = JSON.parse(String(row.summary)) as SessionCostTotal;
          const sourceCoverage = sourceId ? coverageMapForRow(row).get(sourceId) : undefined;
          const historyOnly =
            sourceCoverage instanceof Set &&
            sourceCoverage.size > 0 &&
            Number(summary.count ?? 0) === sourceCoverage.size &&
            Number(summary.covered ?? 0) <= sourceCoverage.size;
          archivedCosts.set(String(row.key), { summary, sourceId, historyOnly });
        } catch {
          // Ignore malformed archived summaries; the overview query handles them separately.
        }
      }
    }
    const previousTitles = hasTable(ctx.db, 'home_session_rows')
      ? ctx.db.prepare('SELECT key,summary FROM home_session_rows WHERE session_id=?').all(session)
      : [];
    const deletedRows = hasTable(ctx.db, 'session_trash')
      ? ctx.db
          .prepare(
            'SELECT key,kind,source_id,summary,deleted_at,expires_at FROM session_trash WHERE session_id=?',
          )
          .all(session)
          .map((row) => {
            const kind = parseTrashKind(row.kind);
            return {
              key: String(row.key),
              kind,
              sourceId:
                row.source_id === null || row.source_id === undefined
                  ? null
                  : String(row.source_id),
              row: {
                ...(JSON.parse(String(row.summary)) as HomeSessionRow),
                loomDeleted: true,
                trashKind: kind,
                deletedAt: String(row.deleted_at),
                expiresAt: String(row.expires_at),
              },
            };
          })
      : [];
    if (
      sources.length === 1 &&
      ctx.db.prepare('SELECT 1 FROM pi_hidden WHERE session_id=?').get(session)
    )
      return [];
    const activeExtraCosts = new Map<string, SessionCostTotal>();
    const trashExtraCosts = new Map<string, SessionCostTotal>();
    const orphanSourceCosts = new Map<string, SessionCostTotal>();
    const orphanHistorySourceCosts = new Map<string, SessionCostTotal>();
    const mergeExtraCost = (
      map: Map<string, SessionCostTotal>,
      key: string,
      extra: SessionCostTotal,
    ) => {
      const current = map.get(key);
      map.set(key, current ? mergeSessionCostTotals(current, extra) : extra);
    };
    const make = (
      items: typeof records,
      source: (typeof sources)[number] | undefined,
      conflict: boolean,
      agentSource?: AgentSourceRow,
    ): HomeSessionRow => {
      const actual: Record<string, unknown>[] = items
        .map((item) => ({
          ...item.summary,
          branchId: item.branchId,
          createdAt: item.createdAt,
        }))
        .filter((item) => !isArchivedPiHistoryRecord(item, archivedHistory));
      const usage = sumUsage(actual);
      const sourceTokens =
        typeof source?.totalTokens === 'number' && source.totalTokens > 0
          ? source.totalTokens
          : typeof agentSource?.totalTokens === 'number' && agentSource.totalTokens > 0
            ? agentSource.totalTokens
            : null;
      const nonblank = (value: unknown): value is string =>
        typeof value === 'string' && value.trim().length > 0;
      const model =
        actual.map((item) => item.responseModel).find(nonblank) ??
        actual.map((item) => item.model).find(nonblank) ??
        (nonblank(source?.lastModel) ? source.lastModel : null) ??
        (nonblank(agentSource?.lastModel) ? agentSource.lastModel : null);
      const usedModelMap = new Map<string, { model: string; provider: string }>();
      const recordUsedModel = (entry: CostRecord) => {
        const entryModel = modelLabel(entry);
        const entryProvider = providerLabel(entry);
        const pairKey = `${entryProvider}\0${entryModel}`;
        if (!usedModelMap.has(pairKey)) {
          usedModelMap.set(pairKey, { model: entryModel, provider: entryProvider });
        }
      };
      for (const item of actual) recordUsedModel(item);
      if (source && typeof source.id === 'string' && source.id) {
        const sourceMeta = ctx.db
          .prepare(
            `SELECT s.active_generation AS generation, g.offset
              FROM pi_sources s LEFT JOIN pi_generations g
              ON g.source_id = s.id AND g.generation = s.active_generation
              WHERE s.id = ?`,
          )
          .get(source.id) as { generation?: number; offset?: number } | undefined;
        const cachedView = sourceMeta
          ? (ctx.db
              .prepare(
                'SELECT generation, offset, version, records FROM pi_cost_views WHERE source_id = ?',
              )
              .get(source.id) as
              | { generation?: number; offset?: number; version?: string; records?: string }
              | undefined)
          : undefined;
        if (
          cachedView &&
          cachedView.generation === sourceMeta?.generation &&
          cachedView.offset === sourceMeta?.offset &&
          cachedView.version === getPiCostViewVersion() &&
          typeof cachedView.records === 'string'
        ) {
          const viewRecords = JSON.parse(cachedView.records) as CostRecord[];
          for (const entry of viewRecords) recordUsedModel(entry);
        } else if (sourceMeta && typeof sourceMeta.generation === 'number') {
          const providerCol = ctx.hasPiProvider ? ', provider' : '';
          const piEntries = ctx.db
            .prepare(
              `SELECT type, model, response_model${providerCol}
                FROM pi_entries
                WHERE source_id = ? AND generation = ?
                  AND (type = 'model_change' OR (type = 'message' AND role = 'assistant'))
                ORDER BY offset ASC`,
            )
            .all(source.id, sourceMeta.generation) as Array<{
            type?: string;
            model?: unknown;
            response_model?: unknown;
            provider?: unknown;
          }>;
          let activeProvider: string | undefined;
          for (const entry of piEntries) {
            const explicitProvider =
              typeof entry.provider === 'string' && entry.provider.trim()
                ? entry.provider.trim()
                : undefined;
            if (entry.type === 'model_change') {
              if (explicitProvider) activeProvider = explicitProvider;
              continue;
            }
            const provider = explicitProvider ?? activeProvider;
            if (explicitProvider) activeProvider = explicitProvider;
            recordUsedModel({
              ...(provider ? { provider } : {}),
              model:
                typeof entry.response_model === 'string' && entry.response_model.trim()
                  ? entry.response_model
                  : entry.model,
            });
          }
        }
      }
      if (agentSource?.modelUsage?.length) {
        for (const entry of agentSource.modelUsage) {
          recordUsedModel({
            ...(entry.provider ? { provider: entry.provider } : {}),
            model: entry.model,
          });
        }
      }
      if (!usedModelMap.size && model) recordUsedModel({ model });
      const usedModels = [...usedModelMap.values()].sort(
        (a, b) => a.model.localeCompare(b.model) || a.provider.localeCompare(b.provider),
      );
      const updated =
        [items[0]?.createdAt, source?.updatedAt, agentSource?.updatedAt]
          .filter(nonblank)
          .sort()
          .at(-1) ?? null;
      const key = conflict ? `source:${String(source?.id)}` : `session:${session}`;
      const liveCosts = (() => {
        if (!source) {
          const recordCosts = sumSessionCosts([], actual);
          if (usage.totalCount === 0 && agentSource) {
            const fallbacks = agentSourceCostRecords(agentSource);
            if (fallbacks.length > 0) return sumSessionCosts([], fallbacks);
          }
          return recordCosts;
        }
        const sourceId = String(source.id);
        if (!archivedSourceIds.has(sourceId)) return object(source.sessionCosts);
        const coverage = archivedHistory.get(sourceId);
        let history: Array<Record<string, unknown>> = [];
        if (coverage !== null && coverage !== undefined) {
          try {
            history = ctx
              .listPiCostRecords(sourceId)
              .filter((record) => !coverage.has(piHistoryRecordKey(record)));
          } catch {
            history = [];
          }
        }
        return sumSessionCosts(history, actual);
      })();
      const attributedArchivedCost = activeExtraCosts.get(key);
      const sourceOrphan = source ? orphanSourceCosts.get(String(source.id)) : undefined;
      const sourceOrphanHistory = source
        ? orphanHistorySourceCosts.get(String(source.id))
        : undefined;
      const liveCostsEmpty =
        Number(liveCosts.amount ?? 0) === 0 && Number(liveCosts.count ?? 0) === 0;
      const sourceOrphanToAdd = liveCostsEmpty ? sourceOrphan : sourceOrphanHistory;
      const archivedAttribution =
        attributedArchivedCost && sourceOrphanToAdd
          ? mergeSessionCostTotals(attributedArchivedCost, sourceOrphanToAdd)
          : (attributedArchivedCost ?? sourceOrphanToAdd);
      const costs = archivedAttribution
        ? mergeSessionCostTotals(liveCosts as SessionCostTotal, archivedAttribution)
        : liveCosts;
      const previousRow =
        previousTitles.find((row) => row.key === key) ??
        previousTitles.find((row) => row.key === `trash:${key}`);
      const previous = object(previousRow ? JSON.parse(String(previousRow.summary)) : undefined);
      const candidates = actual.map((item) => titlePreview(item.firstUser)).filter(nonblank);
      const sourceTitle = titlePreview(source?.firstUser);
      if (sourceTitle) candidates.push(sourceTitle);
      const agentTitle = titlePreview(agentSource?.firstUser);
      if (agentTitle) candidates.push(agentTitle);
      const previousTitle = titlePreview(previous.firstUser);
      let firstUser =
        candidates.find((text) => !isTitleContinuation(text)) ??
        previousTitle ??
        candidates[0] ??
        null;
      let titleResolved =
        previous.titleResolved === true && (!previous.firstUser || previousTitle !== null);
      // Only sessions on a viewed page may open one request; a global metadata refresh must not scan bodies.
      if (!firstUser && !titleResolved && resolveTitle) {
        firstUser = readSourceTitle(source);
        if (!firstUser || isTitleContinuation(firstUser)) {
          const latest = items[0];
          const row =
            latest && ctx.db.prepare('SELECT request FROM records WHERE id=?').get(latest.id);
          const requestTitle = row
            ? firstUserTitle(requestContext(ctx.restore(String(row.request))).messages)
            : null;
          if (requestTitle && (!isTitleContinuation(requestTitle) || !firstUser))
            firstUser = requestTitle;
        }
        titleResolved = true;
      }
      const rowCwd =
        (nonblank(source?.cwd) ? source.cwd.trim() : null) ??
        (nonblank(agentSource?.cwd) ? agentSource.cwd.trim() : null) ??
        actual
          .map((item) => item.cwd)
          .find(nonblank)
          ?.trim() ??
        (nonblank(previous.cwd) ? previous.cwd.trim() : null);
      const rowClient =
        actual
          .map((item) => parseLoomClient(item.client))
          .find((value): value is LoomClient => value !== undefined) ??
        agentSource?.agent ??
        parseLoomClient(previous.client);
      const rowOrigin =
        actual
          .map((item) => parseDshOrigin(item.origin))
          .find((value): value is 'subagent' | 'side' | 'rewind' => value !== undefined) ??
        parseDshOrigin(agentSource?.origin) ??
        parseDshOrigin(previous.origin);
      const rowParentSession =
        actual
          .map((item) => parseLoomParentSession(item.parentSession))
          .find((value): value is string => value !== undefined) ??
        parseLoomParentSession(agentSource?.parentSession) ??
        parseLoomParentSession(previous.parentSession);
      return {
        key,
        sessionId: session,
        sourceId: source ? String(source.id) : null,
        conflict,
        ...(rowCwd ? { cwd: rowCwd } : {}),
        sessionName:
          actual.map((item) => item.sessionName).find(nonblank) ??
          (nonblank(source?.sessionName) ? source.sessionName : null) ??
          (nonblank(agentSource?.sessionName) ? agentSource.sessionName : null),
        firstUser,
        ...(titleResolved ? { titleResolved: true } : {}),
        ...(!firstUser && !titleResolved && (items.length || source)
          ? { titleNeedsContext: true }
          : {}),
        ...(rowClient ? { client: rowClient } : {}),
        ...(rowOrigin ? { origin: rowOrigin } : {}),
        ...(rowParentSession ? { parentSession: rowParentSession } : {}),
        question: items.find((item) => item.question)?.question ?? null,
        ...(isPiCapture(actual[0]?.piCapture) ? { piCapture: actual[0].piCapture } : {}),
        requests: items.length,
        interrupted: items.filter(
          (item) => item.status === 'interrupted' || item.status === 'error',
        ).length,
        tokens: usage.totalCount ? usage.totalTokens : sourceTokens,
        tokenCount: usage.totalCount,
        model,
        usedModels,
        updated,
        cost: {
          amount: Number(costs.amount ?? 0),
          covered: Number(costs.covered ?? 0),
          count: Number(costs.count ?? 0),
        },
        ...(source ? { source: { ...source, conflict, hidden: false } } : {}),
        ...(agentSource
          ? {
              agentSource: {
                agent: agentSource.agent,
                id: agentSource.id,
                path: agentSource.path,
                dir: agentSource.dir,
                root: agentSource.root,
                backend: agentSource.backend,
                artifactKind: agentSource.artifactKind,
                status: agentSource.status,
                replies: agentSource.replies,
                ...(agentSource.truncated ? { truncated: true } : {}),
              },
              ...(agentSource.agent === 'dsh'
                ? {
                    dshSource: {
                      id: agentSource.id,
                      path: agentSource.path,
                      dir: agentSource.dir,
                      root: agentSource.root,
                      backend: (agentSource.backend === 'sqlite' ? 'sqlite' : 'jsonl') as
                        | 'jsonl'
                        | 'sqlite',
                      status: agentSource.status,
                      replies: agentSource.replies,
                      ...(agentSource.truncated ? { truncated: true } : {}),
                    },
                  }
                : {}),
            }
          : {}),
      };
    };
    const hidden = includeTrashRecords
      ? new Set<string>()
      : new Set([
          ...loomTrashRecordIds(ctx.db, [session]),
          ...dshTrashRecordIds(ctx.db, [session]),
        ]);
    const visibleRecords = records.filter((record) => !hidden.has(record.id));
    const activeRowKeys = new Set<string>();
    const activeRowSources = new Map<string, string | null>();
    if (sources.length <= 1) {
      if (visibleRecords.length || sources.length || primaryAgentSource) {
        const key = `session:${session}`;
        activeRowKeys.add(key);
        activeRowSources.set(key, sources[0] ? String(sources[0].id) : null);
      }
    } else {
      if (visibleRecords.length || primaryAgentSource) {
        activeRowKeys.add(`session:${session}`);
        activeRowSources.set(`session:${session}`, null);
      }
      for (const source of sources) {
        const key = `source:${String(source.id)}`;
        activeRowKeys.add(key);
        activeRowSources.set(key, String(source.id));
      }
    }
    for (const [archivedKey, archived] of archivedCosts) {
      if (deletedRows.some((row) => row.key === archivedKey)) continue;
      if (activeRowKeys.has(archivedKey)) {
        mergeExtraCost(activeExtraCosts, archivedKey, archived.summary);
        continue;
      }
      const unattributedResidual = archived.sourceId === null;
      if (archivedKey.startsWith('source:') && !unattributedResidual) {
        if (archived.sourceId !== null && archivedKey === `source:${archived.sourceId}`) {
          mergeExtraCost(orphanSourceCosts, archived.sourceId, archived.summary);
          if (archived.historyOnly) {
            mergeExtraCost(orphanHistorySourceCosts, archived.sourceId, archived.summary);
          }
        }
        continue;
      }
      if (archivedKey !== `session:${session}` && !unattributedResidual) continue;
      let target: string | undefined;
      if (unattributedResidual) {
        target = activeRowKeys.has(`session:${session}`)
          ? `session:${session}`
          : sources.length > 1
            ? [...activeRowKeys].find((key) => key.startsWith('source:'))
            : undefined;
      } else if (sources.length > 1) {
        target =
          [...activeRowKeys].find(
            (key) => key.startsWith('source:') && activeRowSources.get(key) === archived.sourceId,
          ) ?? [...activeRowKeys].find((key) => key.startsWith('source:'));
      }
      if (target) {
        mergeExtraCost(activeExtraCosts, target, archived.summary);
        continue;
      }
      const trashTarget = deletedRows.find(
        (row) => archived.sourceId !== null && row.sourceId === archived.sourceId,
      );
      if (trashTarget) mergeExtraCost(trashExtraCosts, trashTarget.key, archived.summary);
    }
    const activeRows =
      sources.length <= 1
        ? visibleRecords.length || sources.length || primaryAgentSource
          ? [make(visibleRecords, sources[0], false, primaryAgentSource)]
          : []
        : [
            ...(visibleRecords.length || primaryAgentSource
              ? [make(visibleRecords, undefined, false, primaryAgentSource)]
              : []),
            ...sources.map((source) => make([], source, true)),
          ];
    if (includeTrashRecords || !deletedRows.length) return activeRows;
    // Active rows and recycle-bin rows share the same public key, but live in separate
    // home_session_rows entries. Only suppress an active row when the snapshot hides every
    // record; requests created after the snapshot keep both rows visible.
    const suppressedActiveKeys = new Set<string>();
    if (visibleRecords.length === 0) {
      const sourcesById = new Map(sources.map((source) => [String(source.id), source]));
      for (const item of deletedRows) {
        const active = activeRows.find((row) => row.key === item.key);
        if (!active) continue;
        const missingAgentSource = active.agentSource?.status === 'missing';
        if (item.kind !== 'loom') {
          if (item.kind !== 'agent' && item.kind !== 'dsh') continue;
          suppressedActiveKeys.add(item.key);
          continue;
        }
        const activeSource = active.sourceId ? sourcesById.get(String(active.sourceId)) : undefined;
        if (activeSource && String(activeSource.status) === 'available') continue;
        if (active.agentSource?.status === 'available' || active.dshSource?.status === 'available')
          continue;
        if (
          !missingAgentSource &&
          (Number(active.cost?.amount ?? 0) !== 0 || Number(active.cost?.count ?? 0) !== 0)
        )
          continue;
        suppressedActiveKeys.add(item.key);
      }
    }
    return [
      ...activeRows.filter((row) => !suppressedActiveKeys.has(row.key)),
      ...deletedRows.map((item) => {
        const extra = trashExtraCosts.get(item.key);
        if (!extra) return item.row;
        return {
          ...item.row,
          cost: {
            amount: Number(item.row.cost?.amount ?? 0) + Number(extra.amount ?? 0),
            covered: Number(item.row.cost?.covered ?? 0) + Number(extra.covered ?? 0),
            count: Number(item.row.cost?.count ?? 0) + Number(extra.count ?? 0),
          },
        };
      }),
    ];
  };
  return ctx.deferCostWrites ? ctx.readTransaction(compute) : compute();
}

export function homeSessionPage(
  ctx: StorageHomeContext,
  page: number,
  limit: number,
  sort: HomeSessionSort = 'updated',
  direction: HomeSortDirection = 'desc',
) {
  const tokenColumns =
    sort === 'tokens'
      ? `,
        SUM(CASE WHEN json_type(COALESCE(response_usage, json_extract(summary, '$.usage')), '$.prompt_tokens') IN ('integer', 'real')
          AND json_type(COALESCE(response_usage, json_extract(summary, '$.usage')), '$.completion_tokens') IN ('integer', 'real')
          THEN json_extract(COALESCE(response_usage, json_extract(summary, '$.usage')), '$.prompt_tokens') + json_extract(COALESCE(response_usage, json_extract(summary, '$.usage')), '$.completion_tokens')
          ELSE 0 END) AS tokens,
        SUM(CASE WHEN json_type(COALESCE(response_usage, json_extract(summary, '$.usage')), '$.prompt_tokens') IN ('integer', 'real')
          AND json_type(COALESCE(response_usage, json_extract(summary, '$.usage')), '$.completion_tokens') IN ('integer', 'real')
          THEN 1 ELSE 0 END) AS tokenCount`
      : '';
  const latestModel = (
    field: 'responseModel' | 'model',
  ) => `(SELECT json_extract(r.summary, '$.${field}') FROM records r
      WHERE r.session_id = records.session_id
        AND r.id NOT IN (SELECT id FROM hidden_records)
        AND json_type(r.summary, '$.${field}') = 'text'
        AND trim(json_extract(r.summary, '$.${field}')) <> ''
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1)`;
  const modelColumn =
    sort === 'model'
      ? `, COALESCE(${latestModel('responseModel')}, ${latestModel('model')}) AS model`
      : '';
  const hiddenTrashIds = JSON.stringify(trashOwnedRecordIds(ctx.db));
  const suppressedSessions: string[] = [];
  if (hasTable(ctx.db, 'session_trash')) {
    const loomTrashSessions = ctx.db
      .prepare("SELECT DISTINCT session_id FROM session_trash WHERE kind='loom'")
      .all() as Array<{ session_id?: unknown }>;
    if (loomTrashSessions.length > 0) {
      const preloadedArchived = loadArchivedHomeState(ctx.db);
      const hasVisibleRecord = ctx.db.prepare(
        `SELECT 1 FROM records WHERE session_id=? AND id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
      );
      for (const row of loomTrashSessions) {
        const sessionId = String(row.session_id);
        const hiddenForSession = JSON.stringify(loomTrashRecordIds(ctx.db, [sessionId]));
        if (hasVisibleRecord.get(sessionId, hiddenForSession)) continue;
        const rows = buildHomeRows(ctx, sessionId, false, false, preloadedArchived);
        if (rows.length && rows.every((item) => item.loomDeleted))
          suppressedSessions.push(sessionId);
      }
    }
  }
  const suppressedIds = JSON.stringify(suppressedSessions);
  const cte = `WITH hidden_records AS (
      SELECT value AS id FROM json_each(?)
    ), suppressed_sessions AS (
      SELECT value AS id FROM json_each(?)
    ), source_counts AS (
      SELECT session_id, COUNT(*) AS n FROM pi_sources WHERE status <> 'cleaned' GROUP BY session_id
    ), source_rows AS (
      SELECT s.id, s.session_id, s.path, c.n, s.active_generation AS generation,
        g.offset AS offset,
        json_extract(g.checkpoint, '$.header.parentSession') AS parentPath
      FROM pi_sources s JOIN source_counts c ON c.session_id=s.session_id
      LEFT JOIN pi_generations g
        ON g.source_id = s.id AND g.generation = s.active_generation
      WHERE s.status <> 'cleaned'
        AND s.session_id NOT IN (SELECT id FROM suppressed_sessions)
    ), captured AS (
      SELECT session_id, MAX(created_at) AS updated, COUNT(*) AS requests${tokenColumns}${modelColumn}
      FROM records WHERE session_id IS NOT NULL
        AND id NOT IN (SELECT id FROM hidden_records)
        AND session_id NOT IN (SELECT id FROM suppressed_sessions)
      GROUP BY session_id
    ), normal_ids AS (
      SELECT session_id FROM captured UNION SELECT session_id FROM source_rows WHERE n=1
    ), rows AS (
      SELECT n.session_id AS sessionId, s.id AS sourceId, 0 AS conflict,
        COALESCE(c.updated, '') AS updated,
        COALESCE(s.generation, '') AS generation, COALESCE(s.offset, '') AS offset,
        COALESCE(c.requests, 0) AS requests,
        CASE WHEN s.id IS NOT NULL AND (
          s.parentPath IS NOT NULL
          OR EXISTS (SELECT 1 FROM source_rows cs WHERE cs.parentPath = s.path)
        ) THEN 1 ELSE 0 END AS cloneParticipant
      FROM normal_ids n LEFT JOIN source_rows s ON s.session_id=n.session_id AND s.n=1
      LEFT JOIN captured c ON c.session_id=n.session_id
      WHERE NOT (s.id IS NOT NULL AND EXISTS (SELECT 1 FROM pi_hidden h WHERE h.session_id=n.session_id))
      UNION ALL
      SELECT s.session_id, s.id, 1, '', s.generation, s.offset, 0,
        CASE WHEN s.parentPath IS NOT NULL
          OR EXISTS (SELECT 1 FROM source_rows cs WHERE cs.parentPath = s.path)
        THEN 1 ELSE 0 END
      FROM source_rows s WHERE s.n>1
    )`;
  const sourceUpdated = `(SELECT MAX(e.timestamp) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND e.role = 'assistant')`;
  const sourceReplies = `(SELECT COUNT(*) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND e.role = 'assistant')`;
  const sourceTokens = `(SELECT SUM(e.total_tokens) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND e.role = 'assistant')`;
  const sourceModel = `(SELECT COALESCE(NULLIF(e.response_model, ''),
        NULLIF(e.model, '')) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND e.role = 'assistant'
        AND (NULLIF(e.response_model, '') IS NOT NULL OR NULLIF(e.model, '') IS NOT NULL)
      ORDER BY e.offset DESC LIMIT 1)`;
  const costRevisionExpr = `rows.generation || ':' || rows.offset || ':' || rows.requests || ':' ||
          CASE WHEN rows.conflict = 1 OR rows.requests = 0 THEN '' ELSE rows.updated END`;
  const hasAgentSources = hasTable(ctx.db, 'agent_sources');
  const agentTokensExpr = hasAgentSources
    ? `(SELECT a.total_tokens FROM agent_sources a WHERE a.session_id = rows.sessionId AND a.status <> 'cleaned' AND a.total_tokens > 0 ORDER BY (a.status = 'available') DESC, COALESCE(a.updated_at, '') DESC LIMIT 1)`
    : 'NULL';
  const sortKeys: Record<HomeSessionSort, string> = {
    updated: `NULLIF(MAX(COALESCE(c.updated, ''), COALESCE(${sourceUpdated}, '')), '')`,
    requests: `MAX(COALESCE(c.requests, 0), COALESCE(${sourceReplies}, 0))`,
    tokens: `CASE WHEN COALESCE(c.tokenCount, 0) > 0 THEN c.tokens ELSE COALESCE(NULLIF(${sourceTokens}, 0), ${agentTokensExpr}) END`,
    // 缓存总额只在算它的输入没变时可信：source 看 generation/offset，session 再看条数与最后时间。
    cost: `CASE WHEN t.revision = ${costRevisionExpr}
        AND COALESCE(json_extract(t.summary, '$.covered'), 0) > 0
        THEN json_extract(t.summary, '$.amount') ELSE NULL END`,
    model: `COALESCE(c.model, ${sourceModel})`,
  };
  const order = direction === 'asc' ? 'ASC' : 'DESC';
  const pageQuery = (tail: string) =>
    ctx.db.prepare(
      `${cte} SELECT * FROM (
          SELECT rows.sessionId, rows.sourceId, rows.conflict, rows.requests AS capturedRequests,
            rows.cloneParticipant AS cloneParticipant,
            c.updated AS capturedUpdated, ${sortKeys[sort]} AS sortKey,
            t.scope AS costScope,
            COUNT(*) OVER () AS total
          FROM rows
          LEFT JOIN captured c ON rows.conflict = 0 AND c.session_id = rows.sessionId
          LEFT JOIN session_cost_totals t ON t.scope = CASE
            WHEN rows.conflict = 1 OR rows.requests = 0 THEN 'source:' || rows.sourceId
            ELSE 'session:' || rows.sessionId END
        ) ORDER BY (sortKey IS NULL) ASC, sortKey ${order}, capturedUpdated DESC, sessionId, sourceId
        ${tail}`,
    );
  type PageRow = {
    sessionId: string;
    sourceId: string | null;
    conflict: number;
    capturedRequests: number;
    cloneParticipant: number;
    capturedUpdated: string | null;
    sortKey: number | string | null;
    costScope: string | null;
    total: number;
  };
  let sorted: PageRow[];
  let total: number;
  if (sort === 'cost') {
    const rows = pageQuery('').all(hiddenTrashIds, suppressedIds) as unknown as PageRow[];
    const fallback = new Map<string, number | null>();
    const hiddenSessions = new Set(
      (
        ctx.db
          .prepare(
            `SELECT DISTINCT session_id FROM records
              WHERE session_id IS NOT NULL AND id IN (SELECT value FROM json_each(?))`,
          )
          .all(hiddenTrashIds) as Array<{ session_id?: unknown }>
      ).map((row) => String(row.session_id)),
    );
    const visibleActual = (sessionId: string) =>
      ctx.list([sessionId], false, undefined, true).map((record) => ({
        ...record.summary,
        branchId: record.branchId,
        createdAt: record.createdAt,
      }));
    for (const row of rows) {
      if (row.sortKey !== null) continue;
      const sessionId = String(row.sessionId);
      const sourceId = typeof row.sourceId === 'string' ? row.sourceId : null;
      const conflict = Number(row.conflict) === 1;
      const useSourceScope = conflict || (sourceId !== null && Number(row.capturedRequests) === 0);
      const key = useSourceScope ? `source:${String(sourceId)}` : `session:${sessionId}`;
      let amount = fallback.get(key);
      if (amount === undefined) {
        if (hiddenSessions.has(sessionId) && !conflict) {
          const source = sourceId
            ? ctx.listPiSources(sourceId).find((item) => item.id === sourceId)
            : undefined;
          const sessionCosts = source?.sessionCosts as
            | { amount?: unknown; covered?: unknown }
            | undefined;
          if (sessionCosts) {
            amount =
              typeof sessionCosts.amount === 'number' && Number(sessionCosts.covered) > 0
                ? sessionCosts.amount
                : null;
          } else {
            const snapshot = sumSessionCosts([], visibleActual(sessionId) as CostRecord[]);
            amount = snapshot.covered > 0 ? snapshot.amount : null;
          }
        } else {
          // clone 参与来源只写 clones:group 缓存，或原有单行缓存失效时，按行只读回退计算。
          // 首页排序可能跑在只读 read worker 上，快照按 deferCostWrites 走只读计算。
          const snapshot = ctx.snapshotSessionCostTotal(key, sessionId, sourceId, conflict);
          amount = snapshot.covered > 0 ? snapshot.amount : null;
        }
        fallback.set(key, amount);
      }
      row.sortKey = amount;
    }
    rows.sort((a, b) => {
      const aNull = a.sortKey === null;
      const bNull = b.sortKey === null;
      if (aNull !== bNull) return aNull ? 1 : -1;
      if (!aNull) {
        const diff = Number(a.sortKey) - Number(b.sortKey);
        if (diff !== 0) return direction === 'asc' ? diff : -diff;
      }
      const aUpdated = typeof a.capturedUpdated === 'string' ? a.capturedUpdated : null;
      const bUpdated = typeof b.capturedUpdated === 'string' ? b.capturedUpdated : null;
      if (aUpdated !== bUpdated) {
        if (aUpdated === null) return 1;
        if (bUpdated === null) return -1;
        return aUpdated < bUpdated ? 1 : -1;
      }
      const aSession = String(a.sessionId);
      const bSession = String(b.sessionId);
      if (aSession !== bSession) return aSession < bSession ? -1 : 1;
      const aSource = typeof a.sourceId === 'string' ? a.sourceId : null;
      const bSource = typeof b.sourceId === 'string' ? b.sourceId : null;
      if (aSource === bSource) return 0;
      if (aSource === null) return -1;
      if (bSource === null) return 1;
      return aSource < bSource ? -1 : 1;
    });
    total = rows.length;
    sorted = rows.slice(page * limit, page * limit + limit);
  } else {
    sorted = pageQuery('LIMIT ? OFFSET ?').all(
      hiddenTrashIds,
      suppressedIds,
      limit,
      page * limit,
    ) as unknown as PageRow[];
    const first = sorted[0];
    total = first
      ? Number(first.total)
      : Number(
          ctx.db
            .prepare(`${cte} SELECT COUNT(*) AS total FROM rows`)
            .get(hiddenTrashIds, suppressedIds)?.total ?? 0,
        );
  }
  // 只有分页出现的少量行需要合并来源的最近回复时间。
  const sourceIds = sorted.flatMap((row) =>
    typeof row.sourceId === 'string' ? [row.sourceId] : [],
  );
  const updatedBySource = new Map<string, string>();
  if (sourceIds.length) {
    const placeholders = sourceIds.map(() => '?').join(',');
    const updated = ctx.db
      .prepare(
        `SELECT e.source_id AS sourceId, MAX(e.timestamp) AS updated FROM pi_entries e
          WHERE e.source_id IN (${placeholders})
            AND e.generation = (SELECT active_generation FROM pi_sources s WHERE s.id = e.source_id)
            AND e.type = 'message' AND e.role = 'assistant'
          GROUP BY e.source_id`,
      )
      .all(...sourceIds);
    for (const row of updated)
      if (typeof row.sourceId === 'string' && typeof row.updated === 'string')
        updatedBySource.set(row.sourceId, row.updated);
  }
  const hidden = ctx.db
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
