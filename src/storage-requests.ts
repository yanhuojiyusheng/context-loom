import type { DatabaseSync } from 'node:sqlite';
import { type AuditInfo, auditFingerprint, auditInfo, auditSessionId } from './audit-turns.ts';
import { effectiveCostCacheVersion, snapshotCapturedReply } from './cost.ts';
import {
  canonicalPiMessage,
  type PiRequestImport,
  recordedUsage,
  samePiRecordedReply,
} from './pi-reconstructed.ts';
import { isPiCapture, type PiReplayRecord, validPiRequestId } from './pi-request-journal.ts';
import { requestContext } from './protocol.ts';
import { compareContextText, compareRequestText, type RequestTextChange } from './request-diff.ts';
import { firstUserTitle } from './session-title.ts';
import {
  compactSummaryForStorage,
  hydrateSummaryUsage,
  projectRecordResponse,
} from './storage-codec.ts';
import type { ContentStore } from './storage-content.ts';
import { type ComparisonEntry, compareManifests } from './storage-diff.ts';
import type { SnapshotEntry, SnapshotStore } from './storage-snapshots.ts';
import {
  type Completion,
  type CostSnapshot,
  type CreateRecord,
  completePiReply,
  completePiReplySql,
  object,
  type PiReplayOutcome,
  type PrunePolicy,
  type PruneResult,
  pruneResult,
  pruneSelection,
  type RecordBodies,
  type RecordSummary,
  type RequestBody,
  type Row,
} from './storage-types.ts';

export type StorageRequestState = {
  piUnitIds: Map<string, number>;
  piUnitScope: string | undefined;
};

export function createStorageRequestState(): StorageRequestState {
  return { piUnitIds: new Map(), piUnitScope: undefined };
}

export type StorageRequestContext = {
  db: DatabaseSync;
  content: ContentStore;
  snapshots: SnapshotStore;
  readOnly: boolean;
  state: StorageRequestState;
  transaction<T>(fn: () => T, budgetMs?: number): T;
  readTransaction<T>(fn: () => T): T;
  snapshot(
    body: RequestBody,
    scope: string,
    hashes?: PiRequestImport['unitHashes'],
    known?: Map<string, number>,
  ): number;
  restore(
    snapshot: string | number,
    units?: Map<number, string>,
    snapshotCache?: Map<number, { text: string; depth: number; scope: string }>,
  ): RequestBody;
  restoreEntries(
    entries: SnapshotEntry[],
    units?: Map<number, string>,
    measureBytes?: boolean,
  ): { body: RequestBody; bytes: number };
  restoreRequestPair(
    row: Row,
    measureForwardedBytes?: boolean,
  ): {
    request: RequestBody;
    forwardedRequest: RequestBody;
    same: boolean;
    forwardedBytes: number;
  };
  clearOverviewSnapshot(invalidate?: boolean): void;
  bumpOverviewRevision(): void;
};

function requestDeleted(ctx: StorageRequestContext, id: string): boolean {
  return Boolean(ctx.db.prepare('SELECT 1 FROM deleted_requests WHERE id=?').get(id));
}

function hasTable(db: StorageRequestContext['db'], name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function hasColumn(db: StorageRequestContext['db'], table: string, column: string): boolean {
  if (!hasTable(db, table)) return false;
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

function parseJsonStringArray(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function classifyCleanedSessionWrite(
  ctx: StorageRequestContext,
  sessionId: string,
  createdAt: string,
): 'none' | 'suppress' | 'revive' {
  const fenced = ctx.db
    .prepare(
      `SELECT 1 FROM pi_sources WHERE session_id = ? AND status = 'cleaned'
        AND NOT EXISTS (
          SELECT 1 FROM pi_sources WHERE session_id = ? AND status <> 'cleaned'
        )`,
    )
    .get(sessionId, sessionId);
  if (!fenced) return 'none';
  const cleanedRow = hasTable(ctx.db, 'pi_cleaned_sessions')
    ? (ctx.db
        .prepare('SELECT cleaned_at FROM pi_cleaned_sessions WHERE session_id = ?')
        .get(sessionId) as { cleaned_at?: unknown } | undefined)
    : undefined;
  const cleanedAt = typeof cleanedRow?.cleaned_at === 'string' ? cleanedRow.cleaned_at : null;
  if (cleanedAt) {
    const cleanedMs = Date.parse(cleanedAt);
    const createdMs = Date.parse(createdAt);
    if (Number.isFinite(cleanedMs) && Number.isFinite(createdMs) && createdMs <= cleanedMs) {
      return 'suppress';
    }
  }
  return 'revive';
}

function archivedFileName(summaryRaw: unknown): string | undefined {
  if (typeof summaryRaw !== 'string' || !summaryRaw) return undefined;
  try {
    const parsed = JSON.parse(summaryRaw) as { piFileArchived?: { archiveName?: unknown } };
    const name = parsed.piFileArchived?.archiveName;
    return typeof name === 'string' && name.length > 0 ? name : undefined;
  } catch {
    return undefined;
  }
}

function reviveCleanedPiSession(ctx: StorageRequestContext, sessionId: string): void {
  const cleanedSources = ctx.db
    .prepare("SELECT id FROM pi_sources WHERE session_id = ? AND status = 'cleaned'")
    .all(sessionId)
    .map((row) => String(row.id));
  const hasTrashTable = hasTable(ctx.db, 'session_trash');
  const hasDeletedCostsTable = hasTable(ctx.db, 'deleted_session_costs');
  const hasCoverageColumn =
    hasDeletedCostsTable && hasColumn(ctx.db, 'deleted_session_costs', 'coverage');
  const hasRecordIdsColumn = hasTrashTable && hasColumn(ctx.db, 'session_trash', 'record_ids');
  const piTrashRows = hasTrashTable
    ? (ctx.db
        .prepare(
          `SELECT key, source_id, summary${hasRecordIdsColumn ? ', record_ids' : ', NULL AS record_ids'}
            FROM session_trash WHERE session_id = ? AND kind = 'pi'`,
        )
        .all(sessionId) as Array<{
        key?: unknown;
        source_id?: unknown;
        summary?: unknown;
        record_ids?: unknown;
      }>)
    : [];
  const archivedSourceIds = new Set<string>();
  for (const row of piTrashRows) {
    if (archivedFileName(row.summary) && row.source_id != null) {
      archivedSourceIds.add(String(row.source_id));
    }
  }
  const preservedSources = new Set<string>();
  if (cleanedSources.length > 0 && hasDeletedCostsTable && hasTrashTable) {
    const archivedRows = ctx.db
      .prepare(
        `SELECT source_id${hasCoverageColumn ? ', coverage' : ', NULL AS coverage'} FROM deleted_session_costs
          WHERE key IN (SELECT key FROM session_trash WHERE session_id = ? AND kind = 'loom')`,
      )
      .all(sessionId) as Array<{ source_id?: unknown; coverage?: unknown }>;
    const rowCovers = (
      row: { source_id?: unknown; coverage?: unknown },
      sourceId: string,
    ): boolean => {
      const primary =
        row.source_id !== null && row.source_id !== undefined ? String(row.source_id) : null;
      if (primary === sourceId) return true;
      if (row.coverage === null || row.coverage === undefined || row.coverage === '') return false;
      try {
        const parsed = JSON.parse(String(row.coverage));
        if (!Array.isArray(parsed)) return false;
        for (const entry of parsed) {
          if (typeof entry !== 'string') continue;
          let nested: unknown;
          try {
            nested = JSON.parse(entry);
          } catch {
            nested = undefined;
          }
          if (
            Array.isArray(nested) &&
            (nested.length === 1 || nested.length === 3) &&
            typeof nested[0] === 'string' &&
            nested[0] === sourceId
          )
            return true;
        }
      } catch {
        return false;
      }
      return false;
    };
    for (const sourceId of cleanedSources) {
      if (
        !archivedSourceIds.has(sourceId) &&
        archivedRows.some((row) => rowCovers(row, sourceId))
      ) {
        preservedSources.add(sourceId);
      }
    }
  }
  const piBodyIds: number[] = [];
  for (const sourceId of cleanedSources) {
    if (preservedSources.has(sourceId)) {
      ctx.db.prepare("UPDATE pi_sources SET status = 'available' WHERE id = ?").run(sourceId);
    } else {
      for (const row of ctx.db
        .prepare('SELECT body FROM pi_entry_bodies WHERE source_id = ?')
        .all(sourceId)) {
        if (row.body != null) piBodyIds.push(Number(row.body));
      }
      ctx.db.prepare('DELETE FROM pi_sources WHERE id = ?').run(sourceId);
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
  }
  if (piBodyIds.length) ctx.content.release(piBodyIds);
  if (hasTable(ctx.db, 'pi_cleaned_sessions')) {
    ctx.db.prepare('DELETE FROM pi_cleaned_sessions WHERE session_id = ?').run(sessionId);
  }
  if (hasTrashTable) {
    const piTrashKeys = piTrashRows
      .filter((row) => {
        if (row.source_id != null && preservedSources.has(String(row.source_id))) return false;
        // Preserve Pi trash entries that own an archived file or captured records so reviving
        // the session neither orphans archives nor resurrects previously trashed records.
        if (archivedFileName(row.summary)) return false;
        if (parseJsonStringArray(row.record_ids).length > 0) return false;
        return true;
      })
      .map((row) => String(row.key));
    const removeTrash = ctx.db.prepare('DELETE FROM session_trash WHERE key = ?');
    for (const key of piTrashKeys) removeTrash.run(key);
    if (hasDeletedCostsTable) {
      const removeCost = ctx.db.prepare('DELETE FROM deleted_session_costs WHERE key = ?');
      for (const key of piTrashKeys) removeCost.run(key);
    }
  }
  ctx.clearOverviewSnapshot(false);
}

export function createRecord(
  ctx: StorageRequestContext,
  input: CreateRecord,
  budgetMs?: number,
): void {
  let wrote = false;
  ctx.transaction(() => {
    if (requestDeleted(ctx, input.id)) return;
    if (input.sessionId) {
      const fence = classifyCleanedSessionWrite(ctx, input.sessionId, input.createdAt);
      if (fence === 'suppress') throw new Error('Pi session was cleaned');
      if (fence === 'revive') {
        reviveCleanedPiSession(ctx, input.sessionId);
      }
    }
    // A separate prefix prevents a session identifier from colliding with an anonymous request.
    const scope = input.sessionId == null ? `request:${input.id}` : `session:${input.sessionId}`;
    const request = ctx.snapshot(input.request, scope);
    const forwardedRequest = input.forwardedRequest ?? input.request;
    const forwarded =
      forwardedRequest === input.request ? request : ctx.snapshot(forwardedRequest, scope);
    ctx.db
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
    wrote = true;
  }, budgetMs);
  if (wrote) ctx.bumpOverviewRevision();
}

/**
 * Same recovery as `replayPiRequest`, but reports what was found or written so the caller can
 * log the real outcome instead of inferring it from `persisted: true`.
 */
export function replayPiRequestOutcome(
  ctx: StorageRequestContext,
  input: PiReplayRecord,
): PiReplayOutcome {
  if (!validPiRequestId(input.id) || typeof input.sessionId !== 'string' || !input.sessionId)
    throw new Error('Invalid Pi replay identity');
  const canWrite =
    !ctx.readOnly &&
    input.request !== undefined &&
    Array.isArray(requestContext(input.request).messages) &&
    typeof input.createdAt === 'string' &&
    Number.isFinite(Date.parse(input.createdAt));
  const run = (): PiReplayOutcome => {
    // A deletion is a durable decision, not a failed write. ACK lets the journal drop it.
    if (requestDeleted(ctx, input.id)) return { kind: 'suppressed' };
    if (typeof input.createdAt === 'string') {
      const fence = classifyCleanedSessionWrite(ctx, input.sessionId, input.createdAt);
      if (fence === 'suppress') return { kind: 'suppressed' };
      if (fence === 'revive' && canWrite) {
        reviveCleanedPiSession(ctx, input.sessionId);
      }
    }
    const row = ctx.db
      .prepare('SELECT session_id,status,summary,response FROM records WHERE id=?')
      .get(input.id);
    if (row && row.session_id !== input.sessionId) return { kind: 'pending' };
    const assistant = input.assistant;
    const responseId =
      typeof assistant?.responseId === 'string' && assistant.responseId
        ? assistant.responseId
        : null;
    const inputResponseId =
      typeof input.responseId === 'string' && input.responseId ? input.responseId : null;
    const probeId = responseId ?? inputResponseId;
    if (typeof probeId === 'string') {
      const confirmed = ctx.db
        .prepare(`SELECT id FROM records
      WHERE session_id=? AND json_extract(summary,'$.piRequestId')=?
      AND json_extract(summary,'$.responseId')=? AND ${completePiReplySql}`)
        .get(input.sessionId, input.id, probeId);
      // Report the row that actually holds the reply, not the Pi correlation ID.
      if (confirmed) return { kind: 'existing', recordId: String(confirmed.id), complete: true };
    }
    const summary = row ? object(JSON.parse(String(row.summary))) : {};
    const owned = summary.source === 'pi-offline';
    if (row && row.status !== 'in_progress' && row.response !== null) {
      const storedResponse =
        summary.complete === undefined ? JSON.parse(ctx.content.read(Number(row.response))) : {};
      const complete = completePiReply(summary.complete, row.status, storedResponse);
      // A probe alone cannot authorize dropping an archive based on an incomplete row.
      const hasFinalReply =
        assistant && assistant.stopReason !== 'error' && assistant.stopReason !== 'aborted';
      const summaryResponseId =
        typeof summary.responseId === 'string' && summary.responseId ? summary.responseId : null;
      if (
        (!complete && (!input.request || hasFinalReply)) ||
        (typeof probeId === 'string' &&
          typeof summaryResponseId === 'string' &&
          probeId !== summaryResponseId)
      )
        return { kind: 'pending' };
      return { kind: 'existing', recordId: input.id, complete };
    }
    if (!canWrite || !input.request || typeof input.createdAt !== 'string')
      return { kind: 'pending' };
    if (row && !owned && !(row.status === 'interrupted' && row.response === null))
      return { kind: 'pending' };
    const model = assistant?.responseModel ?? assistant?.model ?? null;
    const usage = recordedUsage(assistant?.usage);
    const status =
      !assistant || assistant.stopReason === 'aborted'
        ? 'interrupted'
        : assistant.stopReason === 'error'
          ? 'error'
          : 'complete';
    const response = {
      model,
      messages: assistant ? [canonicalPiMessage(assistant)] : [],
      usage,
      raw: '',
      complete: status === 'complete',
    };
    const captures = ctx.db
      .prepare(`SELECT id,response,json_extract(summary,'$.responseId') AS reply_id FROM records
        WHERE session_id=? AND json_extract(summary,'$.piRequestId')=?
        AND json_extract(summary,'$.source') IS NOT 'pi-offline' AND ${completePiReplySql}`)
      .all(input.sessionId, input.id);
    // A replay carrying no assistant reply cannot improve on an already-complete wire capture
    // for the same Pi request ID; ACK it instead of writing a duplicate interrupted record.
    if (!assistant && captures.length > 0)
      return {
        kind: 'existing',
        recordId: String(captures[0]?.id),
        complete: true,
      };
    // Only a complete copy may stand in for the archived reply. A truncated capture that kept the
    // response ID is still a real attempt, so the archive must be written next to it.
    const matching = captures.find((capture) => {
      const captureReplyId =
        typeof capture.reply_id === 'string' && capture.reply_id ? capture.reply_id : null;
      return matchesPiReply(
        ctx,
        capture,
        responseId,
        response,
        responseId === null || captureReplyId === null,
      );
    });
    if (matching)
      return {
        kind: 'existing',
        recordId: String(matching.id),
        complete: true,
      };
    const replayProvider =
      (typeof input.provider === 'string' && input.provider.trim()
        ? input.provider.trim()
        : null) ??
      (typeof assistant?.provider === 'string' && assistant.provider.trim()
        ? assistant.provider.trim()
        : null);
    if (!row)
      createRecord(ctx, {
        id: input.id,
        sessionId: input.sessionId,
        branchId: input.branchId ?? null,
        createdAt: input.createdAt,
        request: input.request,
        summary: {
          source: 'pi-offline',
          piRequestId: input.id,
          ...(replayProvider ? { provider: replayProvider } : {}),
          ...(typeof input.cwd === 'string' && input.cwd.trim() ? { cwd: input.cwd.trim() } : {}),
          model: input.request.model,
          sessionName: input.sessionName,
          firstUser: firstUserTitle(requestContext(input.request).messages),
          complete: false,
        },
      });
    else if (row.status !== 'in_progress')
      ctx.db
        .prepare(
          "UPDATE records SET status='in_progress',error=NULL WHERE id=? AND response IS NULL",
        )
        .run(input.id);
    completeRecord(ctx, input.id, {
      status,
      rawResponse: '',
      response,
      error: !assistant
        ? input.failure === undefined
          ? 'Pi exited before a final assistant message was saved'
          : `Pi request ended without a reply: ${input.failure}`
        : status === 'complete'
          ? null
          : String(assistant.errorMessage ?? 'Pi request interrupted'),
      summary: {
        source: 'pi-offline',
        ...(isPiCapture(input.piCapture) ? { piCapture: input.piCapture } : {}),
        responseModel: model,
        responseId,
        usage,
        complete: status === 'complete',
        piOffline: true,
      },
    });
    // Confirm the row and its terminal state in this same call: `saved` must name real data.
    const written = ctx.db.prepare('SELECT status,response FROM records WHERE id=?').get(input.id);
    if (!written || written.response === null)
      throw new Error('Pi replay finished without a stored reply');
    return { kind: 'saved', recordId: input.id, status };
  };
  return canWrite ? ctx.transaction(run) : ctx.readTransaction(run);
}

function matchesPiReply(
  ctx: StorageRequestContext,
  row: Row,
  responseId: string | null,
  response: unknown,
  allowFallback = true,
): boolean {
  if (responseId !== null && row.reply_id === responseId) return true;
  if (!allowFallback || row.fallback_allowed === 0 || row.response == null) return false;
  try {
    return samePiRecordedReply(JSON.parse(ctx.content.read(Number(row.response))), response);
  } catch {
    // Unreadable old data cannot establish that two calls are the same.
    return false;
  }
}

function isEmptyInterruptedOfflineArchive(ctx: StorageRequestContext, row: Row): boolean {
  if (row.status !== 'interrupted' || row.reply_id != null) return false;
  if (row.response == null) return true;
  try {
    const parsed = object(JSON.parse(ctx.content.read(Number(row.response))));
    return (
      parsed.complete !== true && (!Array.isArray(parsed.messages) || parsed.messages.length === 0)
    );
  } catch {
    return false;
  }
}

/** The importer yields between bounded batches so live writes can run first. */
export function importPiRequests(
  ctx: StorageRequestContext,
  inputs: readonly PiRequestImport[],
): Array<'imported' | 'unchanged' | 'captured'> {
  if (inputs.length > 16) throw new Error('Pi request import batch exceeds 16 calls');
  if (!inputs.length) return [];
  const scope = inputs[0]?.sessionId;
  if (scope !== ctx.state.piUnitScope) {
    ctx.state.piUnitIds.clear();
    ctx.state.piUnitScope = scope;
  }
  try {
    const results = ctx.transaction(() => {
      const replaced: RecordBodies[] = [];
      const results = inputs.map((input) =>
        importPiRequestRow(ctx, input, ctx.state.piUnitIds, replaced),
      );
      releaseRecordBodies(ctx, replaced);
      return results;
    });
    if (results.includes('imported')) ctx.bumpOverviewRevision();
    return results;
  } catch (error) {
    ctx.state.piUnitIds.clear();
    throw error;
  }
}

function importPiRequestRow(
  ctx: StorageRequestContext,
  input: PiRequestImport,
  units: Map<string, number>,
  replaced: RecordBodies[],
): 'imported' | 'unchanged' | 'captured' {
  const source = ctx.db
    .prepare("SELECT session_id FROM pi_sources WHERE id=? AND status<>'cleaned'")
    .get(input.sourceId);
  if (source?.session_id !== input.sessionId)
    throw new Error('Pi request source identity mismatch');
  const responseId = input.response.responseId;
  // Keep the exact ID lookup separate so SQLite can seek into the reply index instead of
  // scanning every capture in this session for each reconstructed request.
  // A truncated capture kept this response ID but cannot represent the whole reply, so the
  // reconstructed call is still imported and both copies stay readable.
  if (
    responseId !== null &&
    ctx.db
      .prepare(`SELECT 1 FROM records WHERE session_id=?
          AND COALESCE(json_extract(summary,'$.source'),'')<>'pi-history'
          AND json_extract(summary,'$.source') IS NOT 'pi-offline'
          AND json_extract(summary,'$.responseId')=? AND ${completePiReplySql} LIMIT 1`)
      .get(input.sessionId, responseId)
  )
    return 'captured';
  if (object(input.summary.piHistory).captureFallback !== false) {
    const createdMs = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(input.createdAt)
      ? Date.parse(input.createdAt)
      : Number.NaN;
    const candidates = Number.isFinite(createdMs)
      ? ctx.db
          .prepare(`SELECT response FROM records WHERE session_id=? AND branch_id IS ?
              AND COALESCE(json_extract(summary,'$.source'),'')<>'pi-history'
              AND json_extract(summary,'$.source') IS NOT 'pi-offline'
              ${responseId === null ? '' : "AND json_extract(summary,'$.responseId') IS NULL"}
              AND ${completePiReplySql}
              AND created_at BETWEEN ? AND ?
              AND abs(julianday(created_at)-julianday(?)) <= 30.0/86400`)
          .all(
            input.sessionId,
            input.branchId,
            new Date(createdMs - 31_000).toISOString(),
            new Date(createdMs + 31_000).toISOString(),
            input.createdAt,
          )
      : ctx.db
          .prepare(`SELECT response FROM records WHERE session_id=? AND branch_id IS ?
              AND COALESCE(json_extract(summary,'$.source'),'')<>'pi-history'
              AND json_extract(summary,'$.source') IS NOT 'pi-offline'
              ${responseId === null ? '' : "AND json_extract(summary,'$.responseId') IS NULL"}
              AND ${completePiReplySql}
              AND abs(julianday(created_at)-julianday(?)) <= 30.0/86400`)
          .all(input.sessionId, input.branchId, input.createdAt);
    if (candidates.some((row) => matchesPiReply(ctx, row, null, input.response))) return 'captured';
  }
  if (requestDeleted(ctx, input.id)) return 'unchanged';
  const existing = ctx.db
    .prepare(
      'SELECT summary,request,forwarded_request,response,raw_response FROM records WHERE id=?',
    )
    .get(input.id) as (RecordBodies & { summary: string }) | undefined;
  if (existing) {
    const summary = JSON.parse(String(existing.summary)) as Record<string, unknown>;
    if (summary.source !== 'pi-history')
      throw new Error('Pi reconstruction record identity collision');
    if (object(summary.piHistory).contentHash === input.contentHash) return 'unchanged' as const;
  }
  const request = ctx.snapshot(
    input.request,
    `session:${input.sessionId}`,
    input.unitHashes,
    units,
  );
  const projection = projectRecordResponse(input.response);
  ctx.db
    .prepare(`INSERT INTO records (id,session_id,branch_id,created_at,status,error,summary,request,forwarded_request,response,raw_response,raw_shared,response_model,response_usage)
        VALUES (?,?,?,?,?,?,?,?,?,?,NULL,0,?,?) ON CONFLICT(id) DO UPDATE SET
        branch_id=excluded.branch_id,created_at=excluded.created_at,status=excluded.status,error=excluded.error,
        summary=excluded.summary,request=excluded.request,forwarded_request=excluded.forwarded_request,
        response=excluded.response,raw_response=NULL,raw_shared=0,response_model=excluded.response_model,response_usage=excluded.response_usage`)
    .run(
      input.id,
      input.sessionId,
      input.branchId,
      input.createdAt,
      input.status,
      input.response.upstreamError,
      compactSummaryForStorage(input.summary as Record<string, unknown>, projection.usage),
      request,
      request,
      ctx.content.put(JSON.stringify(input.response), { chunk: false }),
      projection.model,
      projection.usage,
    );
  if (existing) {
    ctx.db.prepare('DELETE FROM request_costs WHERE record_id=?').run(input.id);
    replaced.push(existing);
  }
  const oldCost = ctx.db
    .prepare('SELECT snapshot FROM pi_costs WHERE source_id=? AND entry_id=? AND content_hash=?')
    .get(input.sourceId, input.entryId, input.entryHash);
  const cost = oldCost
    ? String(oldCost.snapshot)
    : (() => {
        const value = snapshotCapturedReply(
          input.summary.responseModel,
          input.summary.usage,
          input.createdAt,
          input.summary.provider,
        );
        return value ? JSON.stringify(value) : undefined;
      })();
  if (cost)
    ctx.db
      .prepare('INSERT OR IGNORE INTO request_costs(record_id,snapshot) VALUES(?,?)')
      .run(input.id, cost);
  ctx.clearOverviewSnapshot();
  return 'imported';
}

export function completeRecord(
  ctx: StorageRequestContext,
  id: string,
  completion: Completion,
  budgetMs?: number,
): void {
  const responseText = JSON.stringify(completion.response);
  if (responseText === undefined) throw new TypeError('Response must be JSON serializable');
  const rawShared =
    completion.response !== null &&
    typeof completion.response === 'object' &&
    !Array.isArray(completion.response) &&
    (completion.rawResponse === undefined
      ? typeof object(completion.response).raw === 'string'
      : object(completion.response).raw === completion.rawResponse);
  const projection = projectRecordResponse(completion.response);
  ctx.transaction(() => {
    const row = ctx.db
      .prepare('SELECT status, summary, created_at FROM records WHERE id = ?')
      .get(id);
    if (!row && requestDeleted(ctx, id)) return;
    if (row?.status !== 'in_progress') throw new Error(`Request ${id} is not in progress`);
    const summary = { ...object(JSON.parse(String(row.summary))), ...completion.summary };
    if (object(completion.response).complete === false) summary.complete = false;
    ctx.db
      .prepare(
        `UPDATE records SET status = ?, error = ?, summary = ?, response = ?, raw_response = ?,
          raw_shared = ?, response_model = ?, response_usage = ? WHERE id = ?`,
      )
      .run(
        completion.status,
        completion.error ?? null,
        compactSummaryForStorage(summary, projection.usage),
        ctx.content.put(responseText, { chunk: false }),
        rawShared ? null : ctx.content.put(completion.rawResponse ?? '', { chunk: false }),
        rawShared ? 1 : 0,
        projection.model,
        projection.usage,
        id,
      );
    const cost = snapshotCapturedReply(
      completion.summary?.responseModel,
      completion.summary?.usage,
      String(row.created_at),
      summary.provider,
    );
    if (cost)
      ctx.db
        .prepare('INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)')
        .run(id, JSON.stringify(cost));
    if (
      summary.source === 'pi-offline' ||
      !completePiReply(summary.complete, completion.status, completion.response)
    )
      return;
    const identity = ctx.db
      .prepare('SELECT session_id,branch_id,created_at FROM records WHERE id=?')
      .get(id);
    if (identity?.session_id != null) {
      const responseId =
        typeof completion.summary?.responseId === 'string' && completion.summary.responseId
          ? completion.summary.responseId
          : null;
      const replaced = ctx.db
        .prepare(`SELECT id,response,json_extract(summary,'$.responseId') AS reply_id,
            json_extract(summary,'$.piHistory.captureFallback') AS fallback_allowed FROM records WHERE session_id=?
          AND json_extract(summary,'$.source')='pi-history' AND (
            (? IS NOT NULL AND json_extract(summary,'$.responseId')=?) OR (
              (json_extract(summary,'$.responseId') IS NULL OR json_extract(summary,'$.responseId')='' OR ? IS NULL) AND branch_id IS ?
              AND abs(julianday(created_at)-julianday(?)) <= 30.0/86400))`)
        .all(
          String(identity.session_id),
          responseId,
          responseId,
          responseId,
          identity.branch_id == null ? null : String(identity.branch_id),
          String(identity.created_at),
        );
      const matching = replaced.filter((candidate) =>
        matchesPiReply(ctx, candidate, responseId, completion.response),
      );
      const redundant = matching.map((value) => String(value.id));
      if (redundant.length)
        ctx.db
          .prepare(
            "UPDATE records SET summary=json_set(summary,'$.piMergedHistoryIds',json(?)) WHERE id=?",
          )
          .run(JSON.stringify(redundant), id);
      const replacedDsh = ctx.db
        .prepare(`SELECT id,response,json_extract(summary,'$.responseId') AS reply_id
          FROM records WHERE session_id=?
          AND json_extract(summary,'$.source')='dsh-history' AND (
            (? IS NOT NULL AND json_extract(summary,'$.responseId')=?) OR (
              (json_extract(summary,'$.responseId') IS NULL OR json_extract(summary,'$.responseId')='' OR ? IS NULL)
              AND abs(julianday(created_at)-julianday(?)) <= 30.0/86400))`)
        .all(
          String(identity.session_id),
          responseId,
          responseId,
          responseId,
          String(identity.created_at),
        );
      const matchingDsh = replacedDsh
        .filter((candidate) => matchesPiReply(ctx, candidate, responseId, completion.response))
        .map((value) => String(value.id));
      if (matchingDsh.length) {
        ctx.db
          .prepare(
            "UPDATE records SET summary=json_set(summary,'$.dshMergedHistoryIds',json(?)) WHERE id=?",
          )
          .run(JSON.stringify(matchingDsh), id);
        redundant.push(...matchingDsh);
      }
      if (typeof summary.piRequestId === 'string') {
        const archived = ctx.db
          .prepare(`SELECT id,status,response,json_extract(summary,'$.responseId') AS reply_id
              FROM records WHERE id=? AND session_id=? AND json_extract(summary,'$.source')='pi-offline'`)
          .get(summary.piRequestId, String(identity.session_id));
        const archivedReplyId =
          archived && typeof archived.reply_id === 'string' && archived.reply_id
            ? archived.reply_id
            : null;
        if (
          archived &&
          (matchesPiReply(
            ctx,
            archived,
            responseId,
            completion.response,
            responseId === null || archivedReplyId === null,
          ) ||
            isEmptyInterruptedOfflineArchive(ctx, archived))
        )
          redundant.push(String(archived.id));
      }
      deleteRecordIds(ctx, redundant, false);
    }
  }, budgetMs);
  ctx.bumpOverviewRevision();
}

function summarizeRecordRow(row: Row): RecordSummary {
  const summary = JSON.parse(String(row.summary)) as Record<string, unknown>;
  hydrateSummaryUsage(summary, row.response_usage);
  if (typeof summary.complete !== 'boolean') summary.complete = row.status === 'complete';
  return {
    id: String(row.id),
    sessionId: row.session_id as string | null,
    branchId: row.branch_id as string | null,
    createdAt: String(row.created_at),
    status: String(row.status),
    error: row.error as string | null,
    // 审核请求的会话归属与目标摘要；普通请求为 null。
    question: row.question == null ? null : (JSON.parse(String(row.question)) as AuditInfo),
    summary,
  };
}

type TrashOwnershipRow = {
  key?: unknown;
  session_id?: unknown;
  source_id?: unknown;
  record_ids?: unknown;
  deleted_at?: unknown;
};

function parseTrashRecordIds(raw: unknown): string[] {
  if (raw == null) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.map((id) => String(id)) : [];
  } catch {
    return [];
  }
}

function recordSummaryObject(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return raw != null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function recordAgentSourceId(summary: Record<string, unknown>): string | null {
  const direct = summary.antigravitySourceId ?? summary.sourceId;
  if (typeof direct === 'string' && direct) return direct;
  for (const key of [
    'dshHistory',
    'agentHistory',
    'piHistory',
    'codexHistory',
    'openclawHistory',
  ]) {
    const nested = summary[key];
    if (nested == null || typeof nested !== 'object' || Array.isArray(nested)) continue;
    const sourceId = (nested as Record<string, unknown>).sourceId;
    if (typeof sourceId === 'string' && sourceId) return sourceId;
  }
  return null;
}

function inferLegacyCodexSourceId(
  id: string,
  sources: ReadonlyArray<{ id: string; agent: string }>,
): string | null {
  const match = /^(.*)_turn_\d+$/.exec(id);
  if (!match) return null;
  const sourceId = match[1];
  if (!sourceId) return null;
  if (sources.some((source) => source.id === sourceId && source.agent === 'codex')) {
    return sourceId;
  }
  // Pre-upgrade Codex source IDs start with `codex_`: even if the source row was removed,
  // treat it as an inferred Codex source so it stays hidden rather than reviving beside a sibling.
  return /^codex_[0-9a-f]+$/i.test(sourceId) ? sourceId : null;
}

function agentMarkerKind(summary: Record<string, unknown>): string {
  if (summary.source === 'codex-history' || summary.codexHistory != null) return 'codex';
  if (summary.source === 'openclaw-history' || summary.openclawHistory != null) return 'openclaw';
  if (summary.source === 'antigravity-history' || summary.antigravitySourceId != null)
    return 'antigravity';
  return '';
}

export type AgentTrashRecordAttribution = {
  hidden: string[];
  revived: string[];
  /**
   * Subset of `hidden` that is hidden solely because an active/available source replaced a legacy
   * unmarked projection. Purging these must delete the stale row without inserting its ID into
   * `deleted_requests` (so positional turn IDs like Codex `<sourceId>_turn_<n>` are not blocked).
   */
  replacedLegacy: string[];
};

/**
 * Split a DSH/agent trash snapshot's records by their own source attribution.
 * A session can hold projections from multiple roots/source ids; reviving one source must not
 * release stale projections owned by a cleaned or unavailable sibling source.
 */
export function classifyAgentTrashOwnedRecords(
  db: DatabaseSync,
  row: TrashOwnershipRow,
): AgentTrashRecordAttribution {
  const ids = parseTrashRecordIds(row.record_ids);
  if (ids.length === 0) return { hidden: [], revived: [], replacedLegacy: [] };
  if (!hasTable(db, 'agent_sources') || !hasTable(db, 'records')) {
    return { hidden: ids, revived: [], replacedLegacy: [] };
  }
  const sessionId = row.session_id == null ? '' : String(row.session_id);
  const sourceRows = db
    .prepare('SELECT id, agent, status FROM agent_sources WHERE session_id=?')
    .all(sessionId) as Array<{ id?: unknown; agent?: unknown; status?: unknown }>;
  const sources = sourceRows
    .filter((source) => typeof source.id === 'string' && source.id)
    .map((source) => ({
      id: String(source.id),
      agent: typeof source.agent === 'string' ? source.agent : '',
      status: typeof source.status === 'string' ? source.status : '',
    }));
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const trashSource = typeof row.source_id === 'string' ? sourceById.get(row.source_id) : undefined;
  const trashAgent = trashSource?.agent ?? '';
  const activeSourceExists = (agent: string): boolean =>
    sources.some((source) => source.status !== 'cleaned' && (!agent || source.agent === agent));
  // Fast path: when no non-cleaned source exists for this session (or for the known trash agent),
  // every trashed record is guaranteed hidden; avoid querying `records` and parsing summaries.
  if (!activeSourceExists(trashAgent)) {
    return { hidden: [...new Set(ids)], revived: [], replacedLegacy: [] };
  }
  const availablePeerExists = (markedId: string, agent: string): boolean =>
    sources.some(
      (source) =>
        source.id !== markedId &&
        source.status === 'available' &&
        (!agent || source.agent === agent),
    );
  const summaryRows = db
    .prepare(
      `SELECT id, summary FROM records WHERE session_id=?
        AND id IN (SELECT value FROM json_each(?))`,
    )
    .all(sessionId, JSON.stringify(ids)) as Array<{ id?: unknown; summary?: unknown }>;
  const summaryById = new Map<string, unknown>(
    summaryRows.map((record) => [String(record.id), record.summary] as [string, unknown]),
  );
  type MarkedHistoryRow = {
    agent: string;
    sourceId: string;
  };
  type MarkedAgentKind = 'codex' | 'openclaw' | 'antigravity';
  const markedHistoryByAgent = new Map<string, MarkedHistoryRow[]>();
  const markedHistoryRows = (agent: MarkedAgentKind): MarkedHistoryRow[] => {
    const cached = markedHistoryByAgent.get(agent);
    if (cached) return cached;
    let rows: Array<{ id?: unknown; summary?: unknown }>;
    if (agent === 'antigravity') {
      rows = db
        .prepare(
          `SELECT id, summary FROM records
            WHERE session_id = ?
              AND json_extract(summary, '$.source') = 'antigravity-history'
              AND (
                json_extract(summary, '$.antigravitySourceId') IS NOT NULL
                OR json_extract(summary, '$.sourceId') IS NOT NULL
              )`,
        )
        .all(sessionId) as Array<{ id?: unknown; summary?: unknown }>;
    } else {
      const historyKey = agent === 'codex' ? 'codexHistory' : 'openclawHistory';
      const source = agent === 'codex' ? 'codex-history' : 'openclaw-history';
      rows = db
        .prepare(
          `SELECT id, summary FROM records
            WHERE session_id = ?
              AND (
                json_extract(summary, '$.${historyKey}.sourceId') IS NOT NULL
                OR (
                  json_extract(summary, '$.sourceId') IS NOT NULL
                  AND (
                    json_extract(summary, '$.source') = ?2
                    OR json_extract(summary, '$.${historyKey}') IS NOT NULL
                  )
                )
              )`,
        )
        .all(sessionId, source) as Array<{ id?: unknown; summary?: unknown }>;
    }
    const markedHistory: MarkedHistoryRow[] = [];
    for (const record of rows) {
      const summary = recordSummaryObject(record.summary);
      const sourceId = recordAgentSourceId(summary);
      if (!sourceId) continue;
      const markerAgent = sourceById.get(sourceId)?.agent || agentMarkerKind(summary);
      if (markerAgent === agent) markedHistory.push({ agent: markerAgent, sourceId });
    }
    markedHistoryByAgent.set(agent, markedHistory);
    return markedHistory;
  };
  const hasValidMarkedReplacement = (
    agent: MarkedAgentKind,
    onlySourceId: string | null,
  ): boolean => {
    for (const marker of markedHistoryRows(agent)) {
      if (marker.agent !== agent) continue;
      const source = sourceById.get(marker.sourceId);
      if (!source || source.status === 'cleaned') continue;
      if (onlySourceId !== null && marker.sourceId !== onlySourceId) continue;
      if (source.status === 'missing' && availablePeerExists(marker.sourceId, agent)) continue;
      if (source.status !== 'available' && source.status !== 'missing') continue;
      return true;
    }
    return false;
  };
  const hidden: string[] = [];
  const revived: string[] = [];
  const replacedLegacy: string[] = [];
  for (const id of ids) {
    if (!summaryById.has(id)) {
      hidden.push(id);
      continue;
    }
    const summary = recordSummaryObject(summaryById.get(id));
    const markedSourceId = recordAgentSourceId(summary);
    if (markedSourceId) {
      const marked = sourceById.get(markedSourceId);
      if (!marked || marked.status === 'cleaned') {
        hidden.push(id);
        continue;
      }
      if (marked.status === 'available') {
        revived.push(id);
        continue;
      }
      // A missing projection stays hidden while an available sibling root represents the session.
      if (marked.status === 'missing' && availablePeerExists(marked.id, marked.agent)) {
        hidden.push(id);
      } else if (marked.status === 'missing') {
        revived.push(id);
      } else {
        hidden.push(id);
      }
      continue;
    }
    const recordAgent = trashAgent || agentMarkerKind(summary);
    if (recordAgent === 'codex' && summary.source === 'codex-history') {
      const codexSourceId = inferLegacyCodexSourceId(id, sources);
      if (codexSourceId !== null) {
        const inferred = sourceById.get(codexSourceId);
        if (!inferred || inferred.status === 'cleaned') {
          hidden.push(id);
          continue;
        }
        if (inferred.status === 'missing' && availablePeerExists(codexSourceId, 'codex')) {
          hidden.push(id);
          continue;
        }
        if (hasValidMarkedReplacement('codex', codexSourceId)) {
          hidden.push(id);
          if (inferred.status === 'available') replacedLegacy.push(id);
          continue;
        }
      }
    }
    if (
      (recordAgent === 'openclaw' && summary.source === 'openclaw-history') ||
      (recordAgent === 'antigravity' && summary.source === 'antigravity-history')
    ) {
      const kind: 'openclaw' | 'antigravity' =
        recordAgent === 'openclaw' ? 'openclaw' : 'antigravity';
      const hasReplacement = hasValidMarkedReplacement(kind, null);
      const unprojectedAvailableSource = sources.some(
        (source) =>
          source.agent === kind &&
          source.status === 'available' &&
          !hasValidMarkedReplacement(kind, source.id),
      );
      if (hasReplacement && !unprojectedAvailableSource) {
        hidden.push(id);
        if (sources.some((source) => source.agent === kind && source.status === 'available')) {
          replacedLegacy.push(id);
        }
        continue;
      }
    }
    if (activeSourceExists(recordAgent)) {
      revived.push(id);
    } else {
      hidden.push(id);
    }
  }
  return {
    hidden: [...new Set(hidden)],
    revived: [...new Set(revived)],
    replacedLegacy: [...new Set(replacedLegacy)],
  };
}

// A Loom trash row owns the records present when it was created (or the legacy
// snapshot before deleted_at). Records created afterwards stay active and must
// never be hidden, purged, or fenced by the old row.
export function loomTrashOwnedRecordIds(db: DatabaseSync, row: TrashOwnershipRow): string[] {
  let parsed: unknown;
  if (row.record_ids != null) {
    try {
      parsed = JSON.parse(String(row.record_ids));
    } catch {
      parsed = undefined;
    }
  }
  if (Array.isArray(parsed)) return parsed.map((id) => String(id));
  const key = typeof row.key === 'string' ? row.key : '';
  const session =
    row.session_id != null
      ? String(row.session_id)
      : key.startsWith('captured:')
        ? key.slice('captured:'.length)
        : key.startsWith('session:')
          ? key.slice('session:'.length)
          : '';
  if (!session || row.deleted_at == null) return [];
  const legacy = db
    .prepare(
      'SELECT id FROM records WHERE session_id=? AND created_at<=? ORDER BY created_at DESC, id DESC',
    )
    .all(session, String(row.deleted_at)) as Array<{ id?: unknown }>;
  return legacy.map((item) => String(item.id));
}

// Records held by any Loom-trash row stay in the database for restore/cost history,
// but the active session view must not expose them.
export function loomTrashRecordIds(db: DatabaseSync, sessionIds?: string[]): string[] {
  const schema = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='session_trash'")
    .get() as { sql?: unknown } | undefined;
  if (!schema) return [];
  const withRecordIds = String(schema.sql ?? '').includes('record_ids');
  const selectIds = withRecordIds ? 'record_ids' : 'NULL AS record_ids';
  const rows = (
    sessionIds
      ? db
          .prepare(
            `SELECT key, session_id, ${selectIds}, deleted_at FROM session_trash
              WHERE kind='loom' AND session_id IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(sessionIds))
      : db
          .prepare(
            `SELECT key, session_id, ${selectIds}, deleted_at FROM session_trash WHERE kind='loom'`,
          )
          .all()
  ) as TrashOwnershipRow[];
  const hidden: string[] = [];
  for (const row of rows) hidden.push(...loomTrashOwnedRecordIds(db, row));
  return hidden;
}

export function piTrashRecordIds(db: DatabaseSync, sessionIds?: string[]): string[] {
  const schema = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='session_trash'")
    .get() as { sql?: unknown } | undefined;
  if (!schema) return [];
  const withRecordIds = String(schema.sql ?? '').includes('record_ids');
  if (!withRecordIds) return [];
  const rows = (
    sessionIds
      ? db
          .prepare(
            `SELECT record_ids FROM session_trash
              WHERE kind='pi' AND session_id IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(sessionIds))
      : db.prepare("SELECT record_ids FROM session_trash WHERE kind='pi'").all()
  ) as Array<{ record_ids?: unknown }>;
  const hidden: string[] = [];
  for (const row of rows) {
    if (row.record_ids == null) continue;
    try {
      const parsed = JSON.parse(String(row.record_ids));
      if (Array.isArray(parsed)) for (const id of parsed) hidden.push(String(id));
    } catch {
      /* Ignore malformed legacy values. */
    }
  }
  return hidden;
}

export function dshTrashRecordIds(db: DatabaseSync, sessionIds?: string[]): string[] {
  const schema = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='session_trash'")
    .get() as { sql?: unknown } | undefined;
  if (!schema) return [];
  const withRecordIds = String(schema.sql ?? '').includes('record_ids');
  if (!withRecordIds) return [];
  const sourceSelect = hasColumn(db, 'session_trash', 'source_id')
    ? 'source_id'
    : 'NULL AS source_id';
  const rows = (
    sessionIds
      ? db
          .prepare(
            `SELECT key, kind, session_id, ${sourceSelect}, record_ids FROM session_trash
              WHERE kind IN ('dsh', 'agent') AND session_id IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(sessionIds))
      : db
          .prepare(
            `SELECT key, kind, session_id, ${sourceSelect}, record_ids FROM session_trash
              WHERE kind IN ('dsh', 'agent')`,
          )
          .all()
  ) as TrashOwnershipRow[];
  const hidden: string[] = [];
  for (const row of rows) hidden.push(...classifyAgentTrashOwnedRecords(db, row).hidden);
  return [...new Set(hidden)];
}

export function trashOwnedRecordIds(db: DatabaseSync, sessionIds?: string[]): string[] {
  return [
    ...new Set([
      ...loomTrashRecordIds(db, sessionIds),
      ...piTrashRecordIds(db, sessionIds),
      ...dshTrashRecordIds(db, sessionIds),
    ]),
  ];
}

export function capturedTrashRecordIds(db: DatabaseSync, sessionIds?: string[]): string[] {
  return trashOwnedRecordIds(db, sessionIds);
}

/** Records owned by trash rows other than the row at excludeKey. */
export function trashOwnedRecordIdsExceptKey(
  db: DatabaseSync,
  sessionIds: string[],
  excludeKey: string,
): string[] {
  const schema = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='session_trash'")
    .get() as { sql?: unknown } | undefined;
  if (!schema) return [];
  const withRecordIds = String(schema.sql ?? '').includes('record_ids');
  const sourceSelect = hasColumn(db, 'session_trash', 'source_id')
    ? 'source_id'
    : 'NULL AS source_id';
  const rows = db
    .prepare(
      `SELECT key, kind, session_id, ${sourceSelect}, ${withRecordIds ? 'record_ids' : 'NULL AS record_ids'}, deleted_at
         FROM session_trash WHERE session_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(sessionIds)) as Array<TrashOwnershipRow & { kind?: unknown }>;
  const hidden: string[] = [];
  for (const row of rows) {
    if (String(row.key) === excludeKey) continue;
    if (row.kind === 'loom') {
      hidden.push(...loomTrashOwnedRecordIds(db, row));
      continue;
    }
    if (row.kind === 'dsh' || row.kind === 'agent') {
      hidden.push(...classifyAgentTrashOwnedRecords(db, row).hidden);
      continue;
    }
    hidden.push(...parseTrashRecordIds(row.record_ids));
  }
  return [...new Set(hidden)];
}

export function listRecords(
  ctx: StorageRequestContext,
  sessionIds?: string[],
  persist = false,
  limit?: number,
  excludeCapturedTrash = false,
  includeTrashRecords = false,
): RecordSummary[] {
  const hidden = includeTrashRecords
    ? []
    : [
        ...new Set([
          ...piTrashRecordIds(ctx.db, sessionIds),
          ...dshTrashRecordIds(ctx.db, sessionIds),
          ...(excludeCapturedTrash ? loomTrashRecordIds(ctx.db, sessionIds) : []),
        ]),
      ];
  const where: string[] = [];
  const whereArgs: string[] = [];
  if (sessionIds) {
    where.push('r.session_id IN (SELECT value FROM json_each(?))');
    whereArgs.push(JSON.stringify(sessionIds));
  }
  if (hidden.length) {
    where.push('r.id NOT IN (SELECT value FROM json_each(?))');
    whereArgs.push(JSON.stringify(hidden));
  }
  const selectRows =
    ctx.db.prepare(`SELECT r.id, r.session_id, r.branch_id, r.created_at, r.status, r.error, r.summary,
        r.question, r.response_usage,
        c.snapshot AS cost_snapshot, u.version AS unavailable_version,
        CASE WHEN c.record_id IS NULL AND (u.version IS NULL OR u.version <> ?) THEN r.response_model END AS actual_model,
        CASE WHEN c.record_id IS NULL AND (u.version IS NULL OR u.version <> ?) THEN r.response_usage END AS actual_usage
        FROM records r LEFT JOIN request_costs c ON c.record_id = r.id
        LEFT JOIN request_cost_unavailable u ON u.record_id = r.id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY r.created_at DESC, r.id DESC ${limit === undefined ? '' : 'LIMIT ?'}`);
  const activeCostVersion = effectiveCostCacheVersion();
  const readRows = () =>
    selectRows.all(
      activeCostVersion,
      activeCostVersion,
      ...whereArgs,
      ...(limit === undefined ? [] : [limit]),
    );
  const insert = ctx.db.prepare(
    'INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)',
  );
  const unavailable =
    ctx.db.prepare(`INSERT INTO request_cost_unavailable (record_id,version) VALUES (?,?)
      ON CONFLICT(record_id) DO UPDATE SET version=excluded.version`);
  const mapRow = (row: ReturnType<typeof readRows>[number]) => {
    const item = summarizeRecordRow(row);
    let cost =
      row.cost_snapshot == null ? null : (JSON.parse(String(row.cost_snapshot)) as CostSnapshot);
    if (!cost && row.actual_model != null && row.actual_usage != null) {
      cost = snapshotCapturedReply(
        JSON.parse(String(row.actual_model)),
        JSON.parse(String(row.actual_usage)),
        item.createdAt,
        item.summary.provider,
      );
      if (cost && persist) insert.run(item.id, JSON.stringify(cost));
    }
    if (
      persist &&
      !cost &&
      item.status !== 'in_progress' &&
      row.unavailable_version !== activeCostVersion
    )
      unavailable.run(item.id, activeCostVersion);
    if (cost) item.summary.cost = cost;
    return item;
  };
  // 读路径不能抢写锁：列表刷新、页面加载只算不存，回填缓存留给费用汇总那条路径。
  if (!persist) return readRows().map(mapRow);
  return ctx.transaction(() => readRows().map(mapRow));
}

/**
 * 审核请求靠提示词里的 goal id 归属，同一次审核靠提示词指纹认：同 goal 的两次审核
 * 提示词几乎不会相同，而一次审核的几十上百个请求指纹一致。轮次写进 branch_id，
 * 页面因此能按「第几次审核」分开看。
 */
export function auditBranchId(
  ctx: StorageRequestContext,
  sessionId: string,
  info: AuditInfo,
  createdAt: string,
): string {
  const fingerprint = info.fingerprint ?? createdAt;
  const row = ctx.db
    .prepare(
      `SELECT branch_id AS branchId FROM records
        WHERE session_id = ? AND branch_id IS NOT NULL AND question IS NOT NULL
          AND json_extract(question, '$.fingerprint') = ?
        ORDER BY created_at LIMIT 1`,
    )
    .get(sessionId, fingerprint);
  // 首个请求尚未落盘时用指纹本身构造稳定 branch，避免并发请求按 createdAt 拆开或碰撞。
  return row ? String(row.branchId) : `${sessionId}:${fingerprint}`;
}

function assignAudit(
  ctx: StorageRequestContext,
  id: string,
  info: AuditInfo,
  createdAt: string,
): number {
  const sessionId = auditSessionId(info);
  // 先按已有记录算出轮次，再把自己写进去，否则自身会参与分组。
  const branchId = auditBranchId(ctx, sessionId, info, createdAt);
  const result = ctx.db
    .prepare('UPDATE records SET session_id = ?, branch_id = ?, question = ? WHERE id = ?')
    .run(sessionId, branchId, JSON.stringify(info), id);
  return Number(result.changes);
}

/** 已归到审核会话、但还没记提示词指纹的记录（早期按空档切轮次时写的）。 */
function listAuditsMissingFingerprint(ctx: StorageRequestContext) {
  return ctx.db
    .prepare(
      `SELECT id, created_at AS createdAt, request, question FROM records
        WHERE question IS NOT NULL AND json_extract(question, '$.fingerprint') IS NULL
        ORDER BY created_at, id`,
    )
    .all()
    .map((row) => ({
      id: String(row.id),
      createdAt: String(row.createdAt),
      request: ctx.restore(String(row.request)),
      question: true,
    }));
}

/** 没有会话头的请求；请求体在这里一并解出，只为抽出审核标记。 */
function listUnassigned(ctx: StorageRequestContext) {
  return ctx.db
    .prepare(
      `SELECT id, created_at AS createdAt, request FROM records
        WHERE session_id GLOB 'unassigned-*' ORDER BY created_at, id`,
    )
    .all()
    .map((row) => ({
      id: String(row.id),
      createdAt: String(row.createdAt),
      request: ctx.restore(String(row.request)),
      question: false,
    }));
}

/**
 * 早期版本把没有会话头的请求逐条记成 unassigned-*；这里补做归属。审核记录按提示词
 * 指纹重新认轮次，顺带修掉早期只按请求空档切轮次时并进来的多次审核。重复调用是幂等
 * 的（指纹已记下的直接跳过）；改的是会话归属，费用汇总随之失效。
 */
export function backfillAudit(ctx: StorageRequestContext): number {
  return ctx.transaction(() => {
    let changed = 0;
    const stale = listAuditsMissingFingerprint(ctx);
    for (const row of [...listUnassigned(ctx), ...stale]) {
      const messages = object(row.request).messages;
      const info = auditInfo(messages);
      if (!info) continue;
      const fingerprint = auditFingerprint(messages);
      if (!fingerprint) continue;
      info.fingerprint = fingerprint;
      const answer = assignAudit(ctx, row.id, info, row.createdAt);
      changed += row.question ? Math.max(answer, 1) : answer;
    }
    if (changed > 0) {
      ctx.clearOverviewSnapshot();
      ctx.db.exec("DELETE FROM session_cost_totals WHERE scope <> 'overview:snapshot'");
    }
    return changed;
  });
}

export function previousRecordId(ctx: StorageRequestContext, id: string): string | undefined {
  // Match the same `purpose` lane (NULL/'' for main conversation turns, or the same purpose for
  // auxiliary/subagent turns) so side calls like `session-title` or `title_generation` do not
  // break consecutive main-conversation diffs.
  const row = ctx.db
    .prepare(`SELECT p.id FROM records current
      JOIN records p ON p.session_id IS current.session_id
      WHERE current.id = ?
        AND (p.created_at, p.id) < (current.created_at, current.id)
        AND COALESCE(json_extract(p.summary, '$.purpose'), '') = COALESCE(json_extract(current.summary, '$.purpose'), '')
      ORDER BY p.created_at DESC, p.id DESC LIMIT 1`)
    .get(id);
  return row ? String(row.id) : undefined;
}

export function comparePreviousRequest(ctx: StorageRequestContext, id: string) {
  return ctx.readTransaction(() => {
    const select = ctx.db.prepare(`SELECT id, session_id, created_at, forwarded_request,
        json_extract(summary, '$.source') AS source FROM records WHERE id = ?`);
    const captured = (row: Row) =>
      row.forwarded_request != null && row.source !== 'pi-history' && row.source !== 'pi-offline';
    const current = select.get(id);
    if (!current) return undefined;
    if (!captured(current)) return { status: 'not-captured' as const };
    const previousId = current.session_id == null ? undefined : previousRecordId(ctx, id);
    const previous = previousId ? select.get(previousId) : undefined;
    if (!previous) return { status: 'no-previous' as const };
    const previousCreatedAt = String(previous.created_at);
    if (!captured(previous)) return { status: 'previous-not-captured' as const, previousCreatedAt };

    let changes: RequestTextChange[] = [];
    let contextChanges: RequestTextChange[] = [];
    if (previous.forwarded_request !== current.forwarded_request) {
      const snapshotCache = new Map<number, { text: string; depth: number; scope: string }>();
      const prevEntries = JSON.parse(
        ctx.snapshots.read(Number(previous.forwarded_request), snapshotCache),
      ) as SnapshotEntry[];
      const currEntries = JSON.parse(
        ctx.snapshots.read(Number(current.forwarded_request), snapshotCache),
      ) as SnapshotEntry[];
      const unit = ctx.db.prepare('SELECT content FROM units WHERE id=?');
      const unitCache = new Map<number, string>();
      const readUnit = (unitId: number) => {
        let text = unitCache.get(unitId);
        if (text === undefined) {
          const row = unit.get(unitId);
          if (!row) throw new Error(`Missing content unit ${unitId}`);
          text = ctx.content.read(Number(row.content));
          unitCache.set(unitId, text);
        }
        return JSON.parse(text) as unknown;
      };
      changes = compareRequestText(prevEntries, currEntries, readUnit);
      const prevBody = ctx.restoreEntries(prevEntries, unitCache).body;
      const currBody = ctx.restoreEntries(currEntries, unitCache).body;
      if (
        prevBody &&
        currBody &&
        typeof prevBody === 'object' &&
        typeof currBody === 'object' &&
        !Array.isArray(prevBody) &&
        !Array.isArray(currBody)
      ) {
        contextChanges = compareContextText(
          requestContext(prevBody as Record<string, unknown>),
          requestContext(currBody as Record<string, unknown>),
        );
      }
    }
    return {
      status: 'compared' as const,
      previousId,
      previousCreatedAt,
      changes,
      contextChanges,
    };
  });
}

export function compareRequests(
  ctx: StorageRequestContext,
  beforeId: string,
  afterId: string,
  version: 'original' | 'forwarded' = 'original',
) {
  return ctx.readTransaction(() => {
    const select = ctx.db.prepare(
      'SELECT id,session_id,request,forwarded_request FROM records WHERE id=?',
    );
    const before = select.get(beforeId),
      after = select.get(afterId);
    if (!before || !after) return undefined;
    if (
      before.session_id !== after.session_id ||
      (before.session_id === null && beforeId !== afterId)
    ) {
      const error = new Error('Request comparison requires the same session');
      error.name = 'RequestComparisonError';
      throw error;
    }
    const unit = ctx.db.prepare('SELECT hash FROM units WHERE id=?');
    const hashes = new Map<number, string>();
    const manifest = (row: Row): ComparisonEntry[] => {
      const id = Number(version === 'forwarded' ? row.forwarded_request : row.request);
      return (JSON.parse(ctx.snapshots.read(id)) as SnapshotEntry[]).map(([key, kind, value]) => {
        if (kind === 'value') return [key, kind, value];
        return [
          key,
          kind,
          value.map((unitId) => {
            const saved = hashes.get(unitId);
            if (saved) return saved;
            const body = unit.get(unitId);
            if (!body) throw new Error(`Missing content unit ${unitId}`);
            const hash = String(body.hash);
            hashes.set(unitId, hash);
            return hash;
          }),
        ];
      });
    };
    return { beforeId, afterId, version, ...compareManifests(manifest(before), manifest(after)) };
  });
}

export function getRecord(ctx: StorageRequestContext, id: string) {
  return ctx.readTransaction(() => {
    const row = ctx.db.prepare('SELECT * FROM records WHERE id = ?').get(id);
    if (!row) return undefined;
    const { request, forwardedRequest } = ctx.restoreRequestPair(row);
    return {
      ...summarizeRecordRow(row),
      request,
      forwardedRequest,
      ...decodeRecordResponse(ctx, row, true),
    };
  });
}

/** Like get(), but skips the inflated raw response that only the raw view needs. */
export function getRecordDetail(ctx: StorageRequestContext, id: string) {
  return ctx.readTransaction(() => {
    const row = ctx.db
      .prepare(
        'SELECT id, session_id, branch_id, created_at, status, error, summary, request, forwarded_request, response, raw_shared, response_usage, question FROM records WHERE id = ?',
      )
      .get(id);
    if (!row) return undefined;
    const bodies = ctx.restoreRequestPair(row, true);
    return {
      ...summarizeRecordRow(row),
      request: bodies.request,
      forwardedRequest: bodies.forwardedRequest,
      forwardedSame: bodies.same,
      requestBodyBytes: bodies.forwardedBytes,
      ...decodeRecordResponse(ctx, row, false),
    };
  });
}

/**
 * 正文只在需要完整记录时解压；`raw` 只在单独保存了原始流时读到（共享时正文里已经有）。
 */
function decodeRecordResponse(
  ctx: StorageRequestContext,
  row: Row,
  includeRaw: boolean,
): { response: unknown; rawResponse?: string | null } {
  const response =
    row.response == null ? null : (JSON.parse(ctx.content.read(Number(row.response))) as unknown);
  if (!includeRaw) return { response };
  if (Number(row.raw_shared) === 1) {
    const raw = object(response).raw;
    if (typeof raw !== 'string')
      throw new Error('Shared raw response requires a string response.raw');
    return { response, rawResponse: raw };
  }
  return {
    response,
    rawResponse: row.raw_response == null ? null : ctx.content.read(Number(row.raw_response)),
  };
}

/** Status only: detail caching needs the stored state without loading the record. */
export function recordStatus(ctx: StorageRequestContext, id: string): string | undefined {
  const row = ctx.db.prepare('SELECT status FROM records WHERE id = ?').get(id);
  return row ? String(row.status) : undefined;
}

export function deleteRecord(ctx: StorageRequestContext, id: string): boolean {
  return ctx.transaction(() => deleteRecordIds(ctx, [id]) > 0);
}

/** Delete only finished records and invalidate the affected cost snapshots. */
export function pruneRecords(ctx: StorageRequestContext, policy: PrunePolicy): PruneResult {
  const { sql, value } = pruneSelection(policy);
  return ctx.transaction(() => {
    const rows = ctx.db.prepare(sql).all(value);
    const deleted = deleteRecordIds(
      ctx,
      rows.map((row) => String(row.id)),
    );
    return pruneResult(ctx.db, deleted);
  });
}

export function deleteRecordIds(
  ctx: StorageRequestContext,
  ids: readonly string[],
  suppressReplay = true,
): number {
  if (!ids.length) return 0;
  const mark = ctx.db.prepare(
    'INSERT OR IGNORE INTO deleted_requests(id) SELECT id FROM records WHERE id=?',
  );
  // Deleting an attempt also suppresses its shared terminal archive, not other wire attempts.
  const markPi = ctx.db.prepare(`INSERT OR IGNORE INTO deleted_requests(id)
      SELECT json_extract(summary,'$.piRequestId') FROM records WHERE id=?
      AND json_type(summary,'$.piRequestId')='text'`);
  const markHistory = ctx.db.prepare(`INSERT OR IGNORE INTO deleted_requests(id)
      SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
      WHERE records.id=? AND merged.type='text'`);
  const markDshHistory = ctx.db.prepare(`INSERT OR IGNORE INTO deleted_requests(id)
      SELECT merged.value FROM records, json_each(records.summary,'$.dshMergedHistoryIds') merged
      WHERE records.id=? AND merged.type='text'`);
  const remove = ctx.db.prepare(
    'DELETE FROM records WHERE id=? RETURNING request,forwarded_request,response,raw_response',
  );
  const deleted: RecordBodies[] = [];
  for (const id of ids) {
    if (suppressReplay) {
      mark.run(id);
      markPi.run(id);
      markHistory.run(id);
      markDshHistory.run(id);
    }
    const row = remove.get(id) as RecordBodies | undefined;
    if (row) deleted.push(row);
  }
  if (deleted.length) {
    ctx.clearOverviewSnapshot();
    releaseRecordBodies(ctx, deleted);
  }
  return deleted.length;
}

export function releaseRecordBodies(
  ctx: StorageRequestContext,
  records: readonly RecordBodies[],
): void {
  if (!records.length) return;
  const { units, bodies } = ctx.snapshots.release(
    records.flatMap((row) => [row.request, row.forwarded_request]),
  );
  if (units.length) {
    const released = ctx.db
      .prepare(`DELETE FROM units WHERE id IN (SELECT value FROM json_each(?))
          AND NOT EXISTS(SELECT 1 FROM refs WHERE unit_id=units.id) RETURNING content`)
      .all(JSON.stringify(units));
    if (released.length) ctx.state.piUnitIds.clear();
    for (const row of released) bodies.push(Number(row.content));
  }
  for (const row of records) {
    if (row.response !== null) bodies.push(row.response);
    if (row.raw_response !== null) bodies.push(row.raw_response);
  }
  ctx.content.release(bodies);
}
