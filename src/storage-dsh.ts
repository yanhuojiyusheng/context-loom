import type { DatabaseSync } from 'node:sqlite';
import { snapshotCapturedReply } from './cost.ts';
import type { DshRequestImport, DshSessionBackend } from './dsh-history.ts';
import { samePiRecordedReply } from './pi-reconstructed.ts';
import { projectRecordResponse } from './storage-codec.ts';
import { releaseRecordBodies, type StorageRequestContext } from './storage-requests.ts';
import { completePiReplySql, object, type RecordBodies } from './storage-types.ts';

export interface DshSourceRow {
  id: string;
  sessionId: string;
  path: string;
  dir: string;
  root: string;
  backend: DshSessionBackend;
  identity: string;
  size: number;
  mtimeMs: number;
  status: 'available' | 'missing' | 'cleaned';
  cwd: string | null;
  sessionName: string | null;
  firstUser: string | null;
  origin: string | null;
  parentSession: string | null;
  lastModel: string | null;
  lastProvider: string | null;
  updatedAt: string | null;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  truncated: boolean;
  warnings: string[];
}

export interface DshSyncFailure {
  root: string;
  path?: string;
  error?: string;
  status?: 'failed';
  failedAt?: string;
}

export interface DshSyncState {
  phase: string;
  completed: number;
  failed: number;
  error: string | null;
  failures?: DshSyncFailure[];
}

export interface UpsertDshSourceInput {
  id: string;
  sessionId: string;
  path: string;
  dir: string;
  root: string;
  backend: DshSessionBackend;
  identity: string;
  size: number;
  mtimeMs: number;
  cwd: string | null;
  sessionName: string | null;
  firstUser: string | null;
  origin: string | null;
  parentSession: string | null;
  lastModel: string | null;
  lastProvider: string | null;
  updatedAt: string | null;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  truncated: boolean;
  warnings: string[];
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function parseWarnings(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function mapDshSourceRow(row: Record<string, unknown>): DshSourceRow {
  const rawStatus = String(row.status ?? 'available');
  const status: DshSourceRow['status'] =
    rawStatus === 'missing' || rawStatus === 'cleaned' ? rawStatus : 'available';
  const backend: DshSessionBackend = row.backend === 'sqlite' ? 'sqlite' : 'jsonl';
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    path: String(row.path),
    dir: String(row.dir),
    root: String(row.root),
    backend,
    identity: String(row.identity),
    size: Number(row.size ?? 0),
    mtimeMs: Number(row.mtime_ms ?? 0),
    status,
    cwd: row.cwd == null ? null : String(row.cwd),
    sessionName: row.session_name == null ? null : String(row.session_name),
    firstUser: row.first_user == null ? null : String(row.first_user),
    origin: row.origin == null ? null : String(row.origin),
    parentSession: row.parent_session == null ? null : String(row.parent_session),
    lastModel: row.last_model == null ? null : String(row.last_model),
    lastProvider: row.last_provider == null ? null : String(row.last_provider),
    updatedAt: row.updated_at == null ? null : String(row.updated_at),
    replies: Number(row.replies ?? 0),
    inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
    cacheReadTokens: row.cache_read_tokens == null ? null : Number(row.cache_read_tokens),
    cacheWriteTokens: row.cache_write_tokens == null ? null : Number(row.cache_write_tokens),
    totalTokens: row.total_tokens == null ? null : Number(row.total_tokens),
    truncated: Number(row.truncated ?? 0) === 1,
    warnings: parseWarnings(row.warnings),
  };
}

export function listDshSources(
  db: DatabaseSync,
  options: { includeCleaned?: boolean; sessionIds?: readonly string[] } = {},
): DshSourceRow[] {
  if (!hasTable(db, 'dsh_sources')) return [];
  const clauses: string[] = [];
  const params: Array<string> = [];
  if (!options.includeCleaned) {
    clauses.push("status <> 'cleaned'");
  }
  if (options.sessionIds && options.sessionIds.length > 0) {
    clauses.push('session_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify([...options.sessionIds]));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM dsh_sources ${where} ORDER BY COALESCE(updated_at, '') DESC, id ASC`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(mapDshSourceRow);
}

export function getDshSyncState(db: DatabaseSync): DshSyncState {
  if (!hasTable(db, 'dsh_sync_state')) {
    return { phase: 'idle', completed: 0, failed: 0, error: null, failures: [] };
  }
  const row = db
    .prepare('SELECT phase, completed, failed, error, failures FROM dsh_sync_state WHERE id = 1')
    .get() as Record<string, unknown> | undefined;
  if (!row) {
    return { phase: 'idle', completed: 0, failed: 0, error: null, failures: [] };
  }
  let failures: DshSyncFailure[] = [];
  if (typeof row.failures === 'string' && row.failures) {
    try {
      const parsed = JSON.parse(row.failures);
      if (Array.isArray(parsed)) failures = parsed as DshSyncFailure[];
    } catch {
      failures = [];
    }
  }
  return {
    phase: String(row.phase ?? 'idle'),
    completed: Number(row.completed ?? 0),
    failed: Number(row.failed ?? 0),
    error: row.error == null ? null : String(row.error),
    failures,
  };
}

export function setDshSyncState(
  db: DatabaseSync,
  state: DshSyncState,
  transaction: <T>(fn: () => T) => T,
): void {
  if (!hasTable(db, 'dsh_sync_state')) return;
  transaction(() => {
    db.prepare(
      `INSERT INTO dsh_sync_state(id, phase, completed, failed, error, failures)
        VALUES(1, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          phase=excluded.phase,
          completed=excluded.completed,
          failed=excluded.failed,
          error=excluded.error,
          failures=excluded.failures`,
    ).run(
      state.phase,
      state.completed,
      state.failed,
      state.error,
      JSON.stringify(state.failures ?? []),
    );
  });
}

export function allowCleanedDshSession(ctx: StorageRequestContext, sessionId: string): void {
  if (!hasTable(ctx.db, 'dsh_cleaned_sessions')) return;
  ctx.transaction(() => {
    ctx.db.prepare('DELETE FROM dsh_cleaned_sessions WHERE session_id = ?').run(sessionId);
    if (hasTable(ctx.db, 'dsh_sources')) {
      ctx.db
        .prepare("DELETE FROM dsh_sources WHERE session_id = ? AND status = 'cleaned'")
        .run(sessionId);
    }
  });
}

/**
 * Upsert one DSH disk source row.
 * If the session was previously cleaned via Loom Trash and the underlying file has not changed
 * since deletion, returns `'skipped-cleaned'` without resurrecting it.
 * If the file grew or changed (e.g., user reopened the session in DSH or restored it from Trash),
 * clears the cleaned marker and accepts the source cleanly.
 */
export function upsertDshSource(
  ctx: StorageRequestContext,
  input: UpsertDshSourceInput,
): 'ready' | 'skipped-cleaned' {
  let outcome: 'ready' | 'skipped-cleaned' = 'ready';
  ctx.transaction(() => {
    if (hasTable(ctx.db, 'dsh_cleaned_sessions')) {
      const cleaned = ctx.db
        .prepare(
          'SELECT cleaned_identity, cleaned_size, cleaned_mtime_ms FROM dsh_cleaned_sessions WHERE session_id = ?',
        )
        .get(input.sessionId) as
        | {
            cleaned_identity?: unknown;
            cleaned_size?: unknown;
            cleaned_mtime_ms?: unknown;
          }
        | undefined;
      if (cleaned) {
        const sameIdentity =
          cleaned.cleaned_identity != null && String(cleaned.cleaned_identity) === input.identity;
        const sameSize =
          cleaned.cleaned_size != null && Number(cleaned.cleaned_size) === input.size;
        const sameMtime =
          cleaned.cleaned_mtime_ms != null &&
          Math.abs(Number(cleaned.cleaned_mtime_ms) - input.mtimeMs) < 1;
        if (sameIdentity && sameSize && sameMtime) {
          outcome = 'skipped-cleaned';
          return;
        }
        // Session grew, changed, or was recreated/restored: automatically lift the cleaned fence.
        ctx.db
          .prepare('DELETE FROM dsh_cleaned_sessions WHERE session_id = ?')
          .run(input.sessionId);
        // Clear any per-turn deleted_requests markers for turns that were only suppressed when the
        // session was cleaned, only when this session has no active trash snapshot owning records.
        if (hasTable(ctx.db, 'session_trash')) {
          const remainingTrash = ctx.db
            .prepare("SELECT 1 FROM session_trash WHERE session_id = ? AND kind = 'dsh' LIMIT 1")
            .get(input.sessionId);
          if (!remainingTrash) {
            ctx.db
              .prepare("DELETE FROM dsh_sources WHERE session_id = ? AND status = 'cleaned'")
              .run(input.sessionId);
          }
        }
      }
    }

    ctx.db
      .prepare(
        `INSERT INTO dsh_sources (
          id, session_id, path, dir, root, backend, identity, size, mtime_ms, status,
          cwd, session_name, first_user, origin, parent_session, last_model, last_provider,
          updated_at, replies, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          total_tokens, truncated, warnings
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          session_id=excluded.session_id,
          path=excluded.path,
          dir=excluded.dir,
          root=excluded.root,
          backend=excluded.backend,
          identity=excluded.identity,
          size=excluded.size,
          mtime_ms=excluded.mtime_ms,
          status='available',
          cwd=excluded.cwd,
          session_name=excluded.session_name,
          first_user=excluded.first_user,
          origin=excluded.origin,
          parent_session=excluded.parent_session,
          last_model=excluded.last_model,
          last_provider=excluded.last_provider,
          updated_at=excluded.updated_at,
          replies=excluded.replies,
          input_tokens=excluded.input_tokens,
          output_tokens=excluded.output_tokens,
          cache_read_tokens=excluded.cache_read_tokens,
          cache_write_tokens=excluded.cache_write_tokens,
          total_tokens=excluded.total_tokens,
          truncated=excluded.truncated,
          warnings=excluded.warnings`,
      )
      .run(
        input.id,
        input.sessionId,
        input.path,
        input.dir,
        input.root,
        input.backend,
        input.identity,
        input.size,
        input.mtimeMs,
        input.cwd,
        input.sessionName,
        input.firstUser,
        input.origin,
        input.parentSession,
        input.lastModel,
        input.lastProvider,
        input.updatedAt,
        input.replies,
        input.inputTokens,
        input.outputTokens,
        input.cacheReadTokens,
        input.cacheWriteTokens,
        input.totalTokens,
        input.truncated ? 1 : 0,
        JSON.stringify(input.warnings),
      );
  });
  return outcome;
}

function usageSignature(usageValue: unknown): string | null {
  const usage = object(usageValue);
  const details = object(usage.prompt_tokens_details);
  const intVal = (v: unknown): number | null =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
  const prompt = intVal(usage.prompt_tokens);
  const output = intVal(usage.completion_tokens);
  if (prompt === null || output === null) return null;
  const cached =
    intVal(details.cached_tokens) ??
    intVal(usage.prompt_cache_hit_tokens) ??
    intVal(usage.cached_read_tokens) ??
    intVal(usage.cached_tokens) ??
    0;
  return `${prompt}:${output}:${cached}`;
}

function matchesCapturedDshTurn(
  ctx: StorageRequestContext,
  row: Record<string, unknown>,
  turn: DshRequestImport,
): boolean {
  if (row.response == null) return false;
  try {
    const parsed = JSON.parse(ctx.content.read(Number(row.response)));
    if (samePiRecordedReply(parsed, turn.response)) return true;
  } catch {
    // Fall through to usage signature comparison.
  }
  const turnSig = usageSignature(turn.summary.usage);
  if (!turnSig) return false;
  let capturedUsage: unknown = null;
  if (typeof row.response_usage === 'string' && row.response_usage) {
    try {
      capturedUsage = JSON.parse(row.response_usage);
    } catch {
      capturedUsage = null;
    }
  }
  if (!capturedUsage && typeof row.summary === 'string') {
    try {
      capturedUsage = object(JSON.parse(row.summary)).usage;
    } catch {
      capturedUsage = null;
    }
  }
  return usageSignature(capturedUsage) === turnSig;
}

function importDshRequestRow(
  ctx: StorageRequestContext,
  input: DshRequestImport,
  units: Map<string, number>,
  replaced: RecordBodies[],
): 'imported' | 'unchanged' | 'captured' {
  const source = ctx.db
    .prepare("SELECT session_id FROM dsh_sources WHERE id = ? AND status <> 'cleaned'")
    .get(input.sourceId);
  if (source?.session_id !== input.sessionId) {
    throw new Error('DSH request source identity mismatch');
  }

  const responseId = input.response.responseId;
  // 1. Exact responseId match against a complete real-time proxy capture.
  if (
    responseId !== null &&
    ctx.db
      .prepare(
        `SELECT 1 FROM records WHERE session_id = ?
          AND COALESCE(json_extract(summary, '$.source'), '') <> 'dsh-history'
          AND json_extract(summary, '$.responseId') = ?
          AND ${completePiReplySql} LIMIT 1`,
      )
      .get(input.sessionId, responseId)
  ) {
    return 'captured';
  }

  // 2. Time-window + reply/usage match against complete real-time proxy captures of the same session.
  const createdMs = Date.parse(input.createdAt);
  if (Number.isFinite(createdMs)) {
    const candidates = ctx.db
      .prepare(
        `SELECT response, response_usage, summary FROM records
          WHERE session_id = ?
            AND COALESCE(json_extract(summary, '$.source'), '') <> 'dsh-history'
            AND ${completePiReplySql}
            AND created_at BETWEEN ? AND ?
            AND abs(julianday(created_at) - julianday(?)) <= 30.0 / 86400`,
      )
      .all(
        input.sessionId,
        new Date(createdMs - 31_000).toISOString(),
        new Date(createdMs + 31_000).toISOString(),
        input.createdAt,
      ) as Array<Record<string, unknown>>;
    if (candidates.some((row) => matchesCapturedDshTurn(ctx, row, input))) {
      return 'captured';
    }
  }

  // Respect explicit request deletions.
  if (ctx.db.prepare('SELECT 1 FROM deleted_requests WHERE id = ?').get(input.id)) {
    return 'unchanged';
  }

  const existing = ctx.db
    .prepare(
      'SELECT summary, request, forwarded_request, response, raw_response FROM records WHERE id = ?',
    )
    .get(input.id) as (RecordBodies & { summary: string }) | undefined;
  if (existing) {
    const summary = JSON.parse(String(existing.summary)) as Record<string, unknown>;
    if (summary.source !== 'dsh-history') {
      throw new Error('DSH reconstruction record identity collision');
    }
    if (object(summary.dshHistory).contentHash === input.contentHash) {
      return 'unchanged';
    }
  }

  const requestSnapshot = ctx.snapshot(
    input.request,
    `session:${input.sessionId}`,
    input.unitHashes,
    units,
  );
  const projection = projectRecordResponse(input.response);
  ctx.db
    .prepare(
      `INSERT INTO records (
        id, session_id, branch_id, created_at, status, error, summary,
        request, forwarded_request, response, raw_response, raw_shared,
        response_model, response_usage
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        created_at=excluded.created_at,
        status=excluded.status,
        error=excluded.error,
        summary=excluded.summary,
        request=excluded.request,
        forwarded_request=excluded.forwarded_request,
        response=excluded.response,
        raw_response=NULL,
        raw_shared=0,
        response_model=excluded.response_model,
        response_usage=excluded.response_usage`,
    )
    .run(
      input.id,
      input.sessionId,
      input.createdAt,
      input.status,
      input.response.upstreamError,
      JSON.stringify(input.summary),
      requestSnapshot,
      requestSnapshot,
      ctx.content.put(JSON.stringify(input.response)),
      projection.model,
      projection.usage,
    );

  if (existing) {
    ctx.db.prepare('DELETE FROM request_costs WHERE record_id = ?').run(input.id);
    replaced.push(existing);
  }

  const cost = snapshotCapturedReply(
    input.summary.responseModel,
    input.summary.usage,
    input.createdAt,
    input.summary.provider,
  );
  if (cost) {
    ctx.db
      .prepare('INSERT OR IGNORE INTO request_costs(record_id, snapshot) VALUES (?, ?)')
      .run(input.id, JSON.stringify(cost));
  }
  ctx.clearOverviewSnapshot();
  return 'imported';
}

/**
 * Import a bounded batch (max 16) of reconstructed DSH turns in a single transaction so live proxy
 * writes are never starved by large historical DSH sessions.
 */
export function importDshRequests(
  ctx: StorageRequestContext,
  inputs: readonly DshRequestImport[],
): Array<'imported' | 'unchanged' | 'captured'> {
  if (inputs.length > 16) throw new Error('DSH request import batch exceeds 16 calls');
  if (!inputs.length) return [];
  const units = new Map<string, number>();
  const results = ctx.transaction(() => {
    const replaced: RecordBodies[] = [];
    const outcomes = inputs.map((input) => importDshRequestRow(ctx, input, units, replaced));
    releaseRecordBodies(ctx, replaced);
    return outcomes;
  });
  if (results.includes('imported')) ctx.bumpOverviewRevision();
  return results;
}

/**
 * Mark previously available `dsh_sources` under scanned roots that were not observed in the
 * latest full scan as `'missing'`, preserving any already-imported history and cost records.
 */
export function markDshSourcesMissing(
  ctx: StorageRequestContext,
  seenSourceIds: readonly string[],
  scannedRoots: readonly string[],
): number {
  if (!hasTable(ctx.db, 'dsh_sources') || !scannedRoots.length) return 0;
  let changed = 0;
  ctx.transaction(() => {
    const seenJson = JSON.stringify([...seenSourceIds]);
    const rootsJson = JSON.stringify([...scannedRoots]);
    const result = ctx.db
      .prepare(
        `UPDATE dsh_sources
            SET status = 'missing'
          WHERE status = 'available'
            AND root IN (SELECT value FROM json_each(?))
            AND id NOT IN (SELECT value FROM json_each(?))`,
      )
      .run(rootsJson, seenJson);
    changed = Number(result.changes ?? 0);
  });
  return changed;
}
